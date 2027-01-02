import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import postgres, { type Sql } from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { runMigrations } from "../../scripts/migrate";
import { startPostgresContainer } from "../support/postgres-container";
import { validDifficultyScheme } from "../support/difficulty-scheme";
import { closeSql, getSql } from "@/lib/db/client";
import { PostgresFoldStore } from "@/lib/fold/postgres-store";
import type { ClaimedReconciliationJob } from "@/lib/fold/reconciliation-jobs";
import { drainReconciliationJobs, RECONCILIATION_LEASE_MS } from "@/lib/fold/reconciliation-worker";
import { reconcileRepository, type ReconciliationGateway } from "@/lib/fold/reconcile";
import { createReconciliationBudgetGate } from "@/lib/fold/reconciliation-budget";
import { createGitHubGraphqlBudgetStore } from "@/lib/github/rate-limit-budget";
import { recordGraphqlResponseCost } from "@/lib/github/graphql-cost";
import { credentialBinding, encryptToken } from "@/lib/security/token-cipher";

let container: StartedTestContainer | undefined;
let sql: Sql;
let store: PostgresFoldStore;
let externalId = 70_000;
const originalDatabaseUrl = process.env.OVERFLOW_DATABASE_URL;

type JobSnapshot = {
  id: string;
  repository_id: string;
  reason: string;
  state: string;
  attempt_count: number;
  run_after: Date;
  lease_token: string | null;
  lease_expires_at: Date | null;
  lease_duration_ms: number | null;
  last_failure_at: Date | null;
  follow_up_requested: boolean;
  rederivation_requested_at: Date | null;
  rederivation_generation: number;
  /** Computed in the database so the assertion never compares two machines' clocks. */
  due_now: boolean;
};

function nextExternalId(): number { externalId += 1; return externalId; }

async function insertRepository(): Promise<string> {
  const githubUserId = nextExternalId();
  const [sponsor] = await sql<{ id: string }[]>`
    insert into users (github_user_id, github_login)
    values (${githubUserId}, ${`member-${githubUserId}`})
    returning id
  `;
  const githubRepositoryId = nextExternalId();
  const [repository] = await sql<{ id: string }[]>`
    insert into registered_repositories (
      github_repository_id, owner_name, sponsor_id, visibility, github_webhook_id, difficulty_scheme
    )
    values (
      ${githubRepositoryId}, ${`example/repository-${githubRepositoryId}`}, ${sponsor.id}, ${"PUBLIC"},
      ${nextExternalId()}, ${sql.json(validDifficultyScheme())}
    )
    returning id
  `;
  return repository.id;
}

function signal(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => { resolve = settle; });
  return { promise, resolve };
}

/**
 * Waits until some transaction is queued behind a row lock in this database.
 *
 * Bound to a lock the database reports rather than to a stretch of clock, and it
 * throws rather than spinning forever: a completion that never reaches the row
 * is a defect this case has to name, not a wait to sit through.
 */
async function waitUntilBlockedOnJobRow(): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const [waiter] = await sql<{ waiting: boolean }[]>`
      select exists (
        select 1 from pg_stat_activity
        where datname = current_database()
          and pid <> pg_backend_pid()
          and wait_event_type = 'Lock'
      ) as waiting
    `;
    if (waiter.waiting) { return; }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("No transaction ever queued behind the reconciliation job row lock.");
}

async function jobsFor(repositoryId: string): Promise<JobSnapshot[]> {
  return sql<JobSnapshot[]>`
    select id, repository_id, reason, state::text as state, attempt_count, run_after,
           lease_token::text as lease_token, lease_expires_at, lease_duration_ms, last_failure_at,
           follow_up_requested, rederivation_requested_at, rederivation_generation::float8 as rederivation_generation,
           run_after <= now() as due_now
    from repository_reconciliation_jobs
    where repository_id = ${repositoryId}
    order by created_at
  `;
}

async function onlyJobFor(repositoryId: string): Promise<JobSnapshot> {
  const rows = await jobsFor(repositoryId);
  expect(rows).toHaveLength(1);
  return rows[0];
}

async function jobById(jobId: string): Promise<JobSnapshot | undefined> {
  const [row] = await sql<JobSnapshot[]>`
    select id, repository_id, reason, state::text as state, attempt_count, run_after,
           lease_token::text as lease_token, lease_expires_at, lease_duration_ms, last_failure_at,
           follow_up_requested, rederivation_requested_at, rederivation_generation::float8 as rederivation_generation,
           run_after <= now() as due_now
    from repository_reconciliation_jobs
    where id = ${jobId}
  `;
  return row;
}

async function claimOrFail(): Promise<ClaimedReconciliationJob> {
  const claimed = await store.claimNextReconciliationJob();
  if (claimed === null) { throw new Error("Expected a reconciliation job to be claimable."); }
  return claimed;
}

async function expireLease(jobId: string): Promise<void> {
  await sql`
    update repository_reconciliation_jobs
    set lease_expires_at = now() - interval '1 minute'
    where id = ${jobId}
  `;
}

/** Claim shape of a build without lease-duration tracking. */
async function claimAsOldBuild(): Promise<{ id: string; lease_token: string; attempt_count: number } | undefined> {
  const [row] = await sql<{ id: string; lease_token: string; attempt_count: number }[]>`
    with due as (
      select id from repository_reconciliation_jobs
      where (state = 'PENDING' and run_after <= now())
         or (state = 'RUNNING' and lease_expires_at <= now())
      order by run_after, created_at
      limit 1
      for update skip locked
    )
    update repository_reconciliation_jobs as job
    set state = 'RUNNING', lease_token = gen_random_uuid(),
        lease_expires_at = now() + interval '30 minutes',
        attempt_count = job.attempt_count + 1
    from due where job.id = due.id
    returning job.id, job.lease_token, job.attempt_count
  `;
  return row;
}

describe("PostgreSQL reconciliation job queue", () => {
  it("upgrades a queued webhook to sweep authority without moving its place or backoff", async () => {
    const id = await insertRepository();
    await store.enqueueReconciliationJob(id, "WEBHOOK");
    const [before] = await sql`select id, run_after, created_at from repository_reconciliation_jobs where repository_id = ${id}`;
    await store.enqueueReconciliationJob(id, "SWEEP");
    await store.enqueueReconciliationJob(id, "WEBHOOK");
    const [after] = await sql`select id, run_after, created_at, reason from repository_reconciliation_jobs where repository_id = ${id}`;
    expect(after).toEqual({ ...before, reason: "SWEEP" });
    expect((await store.claimNextReconciliationJob())?.reason).toBe("SWEEP");
  });

  beforeAll(async () => {
    const started = await startPostgresContainer({
      database: "overflow_reconciliation_jobs_test",
      user: "overflow_reconciliation_jobs_test",
      password: "overflow_reconciliation_jobs_test",
    });
    container = started.container;
    process.env.OVERFLOW_DATABASE_URL = started.databaseUrl;
    sql = getSql();
    await runMigrations();
    store = new PostgresFoldStore(sql);
  });

  afterAll(async () => {
    await closeSql();
    await container?.stop();
    if (originalDatabaseUrl === undefined) delete process.env.OVERFLOW_DATABASE_URL; else process.env.OVERFLOW_DATABASE_URL = originalDatabaseUrl;
  });

  beforeEach(async () => {
    // Claims read the whole queue, so a job left behind by an earlier case would
    // be picked up by a later one and decide its verdict.
    await sql`delete from repository_reconciliation_jobs`;
  });

  it("allows an old build to claim a pending job after migration 021", async () => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const claimed = await claimAsOldBuild();
    expect(claimed).toBeDefined();
    expect(await onlyJobFor(repositoryId)).toMatchObject({ state: "RUNNING", lease_duration_ms: null });
  });

  it("recognizes an old build taking over an expired current lease", async () => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const current = await claimOrFail();
    expect((await onlyJobFor(repositoryId)).lease_duration_ms).toBe(20_000);
    await expireLease(current.id);
    const legacy = await claimAsOldBuild();
    expect(legacy?.id).toBe(current.id);
    expect(legacy?.lease_token).not.toBe(current.leaseToken);
    expect((await onlyJobFor(repositoryId)).lease_duration_ms).toBeNull();
    const reclaimed = await claimOrFail();
    expect(reclaimed.id).toBe(current.id);
    expect(reclaimed.leaseToken).not.toBe(legacy?.lease_token);
    expect(reclaimed.attemptCount).toBe(3);
    expect((await onlyJobFor(repositoryId)).lease_duration_ms).toBe(20_000);
  });

  it("collapses a burst of enqueues for one repository onto a single job", async () => {
    const repositoryId = await insertRepository();

    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");

    expect(await onlyJobFor(repositoryId)).toMatchObject({ state: "PENDING", attempt_count: 0 });
    expect(await claimOrFail()).toMatchObject({ repositoryId });
    expect(await store.claimNextReconciliationJob()).toBeNull();
  });

  it("leaves a backing-off job's run_after where the retry put it", async () => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const claimed = await claimOrFail();
    const backoffUntil = new Date(Date.now() + 3_600_000);
    expect(await store.retryReconciliationJob(claimed.id, claimed.leaseToken, backoffUntil)).toBe(true);

    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");

    expect(await onlyJobFor(repositoryId)).toMatchObject({ state: "PENDING", run_after: backoffUntil, due_now: false, attempt_count: 1 });
    expect(await store.claimNextReconciliationJob()).toBeNull();
  });

  it("revives a FAILED job as a due PENDING job with attempts reset, keeping the failure evidence", async () => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const claimed = await claimOrFail();
    expect(await store.failReconciliationJob(claimed.id, claimed.leaseToken)).toBe(true);
    // A job that backed off before its last attempt keeps that future run_after
    // through the failure, so a revive that does not reset it leaves the sweep's
    // repair waiting an hour. Without this the row is already due and the reset
    // is indistinguishable from its absence.
    await sql`
      update repository_reconciliation_jobs
      set run_after = now() + interval '1 hour'
      where repository_id = ${repositoryId}
    `;
    const failed = await onlyJobFor(repositoryId);
    expect(failed).toMatchObject({ state: "FAILED", last_failure_at: expect.any(Date), due_now: false });

    await store.enqueueReconciliationJob(repositoryId, "SWEEP");

    const revived = await onlyJobFor(repositoryId);
    expect(revived).toMatchObject({ id: failed.id, state: "PENDING", attempt_count: 0, due_now: true, last_failure_at: failed.last_failure_at });
    expect(revived.run_after.toISOString()).not.toBe(failed.run_after.toISOString());
  });

  it("records an enqueue that arrives mid-fold on the running job, lease intact", async () => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const claimed = await claimOrFail();
    const running = await onlyJobFor(repositoryId);

    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");

    expect(await onlyJobFor(repositoryId)).toMatchObject({ state: "RUNNING", follow_up_requested: true, lease_token: claimed.leaseToken,
      lease_expires_at: running.lease_expires_at, attempt_count: running.attempt_count });
  });

  it("keeps the reason the repository first entered the queue with", async () => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "REGISTRATION");

    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");

    expect((await onlyJobFor(repositoryId)).reason).toBe("REGISTRATION");
  });

  it("returns null when the queue is empty", async () => {
    expect(await store.claimNextReconciliationJob()).toBeNull();
  });

  it("returns null when the only job is not due yet", async () => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const claimed = await claimOrFail();
    await store.deferReconciliationJob(claimed.id, claimed.leaseToken, new Date(Date.now() + 3_600_000), claimed.attemptCount);

    expect(await store.claimNextReconciliationJob()).toBeNull();
  });

  it("leases the oldest due job, counting the attempt it starts", async () => {
    const olderRepositoryId = await insertRepository();
    const newerRepositoryId = await insertRepository();
    await store.enqueueReconciliationJob(olderRepositoryId, "REGISTRATION");
    await sql`
      update repository_reconciliation_jobs
      set run_after = now() - interval '1 hour'
      where repository_id = ${olderRepositoryId}
    `;
    await store.enqueueReconciliationJob(newerRepositoryId, "WEBHOOK");

    const claimed = await claimOrFail();

    expect(claimed).toMatchObject({ repositoryId: olderRepositoryId, reason: "REGISTRATION", attemptCount: 1 });
    expect(await onlyJobFor(olderRepositoryId)).toMatchObject({ state: "RUNNING", lease_token: claimed.leaseToken, lease_expires_at: expect.any(Date), attempt_count: 1 });
    expect((await claimOrFail()).repositoryId).toBe(newerRepositoryId);
  });

  it("leases a claimed job for the window the worker documents", async () => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");

    // now() is fixed throughout this transaction: assert the written window,
    // without a wall-clock margin between the claim and the read.
    await sql.begin(async (transaction) => {
      await new PostgresFoldStore(transaction as unknown as Sql).claimNextReconciliationJob();
      const [row] = await transaction<{ milliseconds: number }[]>`
        select (extract(epoch from (lease_expires_at - now())) * 1000)::float8 as milliseconds
        from repository_reconciliation_jobs
        where repository_id = ${repositoryId}
      `;
      expect(row.milliseconds).toBe(20_000);
      expect(row.milliseconds).toBe(RECONCILIATION_LEASE_MS);
    });
  });

  it.each(["fresh", "renewed"])("preserves a current %s lease", async (kind) => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const claimed = await claimOrFail();
    if (kind === "renewed") {
      expect(await store.renewReconciliationJobLease(claimed.id, claimed.leaseToken, new Date("2100-01-01"))).toBe(true);
    }
    const before = await onlyJobFor(repositoryId);
    expect(await store.claimNextReconciliationJob()).toBeNull();
    expect(await onlyJobFor(repositoryId)).toEqual(before);
    const [row] = await sql<{ lease_duration_ms: number }[]>`
      select lease_duration_ms from repository_reconciliation_jobs where id = ${claimed.id}
    `;
    expect(row.lease_duration_ms).toBe(20_000);
  });

  it("refuses a renewal queued before its deadline but executed after it", async () => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const claimed = await claimOrFail();
    await expireLease(claimed.id);
    const before = await onlyJobFor(repositoryId);
    const pool = postgres(process.env.OVERFLOW_DATABASE_URL ?? "", { max: 1 });
    const held = await pool.reserve();
    let released = false;
    const release = () => {
      if (!released) { released = true; held.release(); }
    };
    let renewal: Promise<boolean> | undefined;
    try {
      const [clock] = await held<{ deadline: Date }[]>`
        select clock_timestamp() + interval '1 second' as deadline
      `;
      const queue = new PostgresFoldStore(pool);
      renewal = queue.renewReconciliationJobLease(claimed.id, claimed.leaseToken, clock.deadline);
      // Observe the database crossing the deadline while the sole pool connection
      // is reserved. No sleep or elapsed-duration assertion determines completion.
      let crossed = false;
      while (!crossed) {
        const [observed] = await held<{ crossed: boolean }[]>`
          select clock_timestamp() >= ${clock.deadline} as crossed
        `;
        crossed = observed.crossed;
      }
      release();
      const renewed = await renewal;
      expect(await onlyJobFor(repositoryId)).toEqual(before);
      expect(renewed).toBe(false);
      const reclaimed = await store.claimNextReconciliationJob();
      expect(reclaimed?.id).toBe(claimed.id);
      expect(reclaimed?.leaseToken).not.toBe(claimed.leaseToken);
    } finally {
      release();
      await renewal;
      await pool.end();
    }
  });

  it("renews the matching running lease for the documented window", async () => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const claimed = await claimOrFail();
    // A different claiming build's recorded window must survive renewal.
    await sql`update repository_reconciliation_jobs set lease_duration_ms = 30000 where id = ${claimed.id}`;
    await expireLease(claimed.id);
    const before = await onlyJobFor(repositoryId);

    await sql.begin(async (transaction) => {
      const renewingStore = new PostgresFoldStore(transaction as unknown as Sql);
      expect(await renewingStore.renewReconciliationJobLease(claimed.id, claimed.leaseToken, new Date("2100-01-01"))).toBe(true);
      const [row] = await transaction<{ milliseconds: number }[]>`
        select (extract(epoch from (lease_expires_at - now())) * 1000)::float8 as milliseconds
        from repository_reconciliation_jobs where id = ${claimed.id}
      `;
      expect(row.milliseconds).toBe(20_000);
      expect(row.milliseconds).toBe(RECONCILIATION_LEASE_MS);
      expect(await renewingStore.claimNextReconciliationJob()).toBeNull();
    });
    const after = await onlyJobFor(repositoryId);
    expect(after.lease_expires_at!.getTime()).toBeGreaterThan(before.lease_expires_at!.getTime());
    expect(after).toEqual({ ...before, lease_expires_at: after.lease_expires_at });
  });

  it("does not renew a different job or a stale lease token", async () => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const claimed = await claimOrFail();
    const before = await jobById(claimed.id);

    expect(await store.renewReconciliationJobLease(randomUUID(), claimed.leaseToken, new Date("2100-01-01"))).toBe(false);
    expect(await store.renewReconciliationJobLease(claimed.id, randomUUID(), new Date("2100-01-01"))).toBe(false);
    expect(await jobById(claimed.id)).toEqual(before);
  });

  it.each(["PENDING", "FAILED"])("does not renew a %s job", async (state) => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const claimed = await claimOrFail();
    if (state === "FAILED") {
      await store.failReconciliationJob(claimed.id, claimed.leaseToken);
    } else {
      await store.deferReconciliationJob(claimed.id, claimed.leaseToken, new Date(), claimed.attemptCount);
    }
    const before = await jobById(claimed.id);

    expect(await store.renewReconciliationJobLease(claimed.id, claimed.leaseToken, new Date("2100-01-01"))).toBe(false);
    expect(await jobById(claimed.id)).toEqual(before);
  });

  it("keeps a mid-fold event whose enqueue is still uncommitted when the fold completes", async () => {
    // The interleaving this queue exists to survive: a delivery arrives while the
    // fold is running and its enqueue has not committed yet when the worker asks
    // whether a follow-up is needed. Reading the row without locking it answers
    // from before the enqueue, and the delete that follows then drops the event.
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const claimed = await claimOrFail();

    // A second connection, so the enqueue is genuinely concurrent rather than
    // nested inside the completion's own transaction.
    const other = postgres(process.env.OVERFLOW_DATABASE_URL ?? "", { max: 1 });
    const enqueued = signal();
    const release = signal();
    const enqueueing = other.begin(async (transaction) => {
      await new PostgresFoldStore(transaction as unknown as Sql).enqueueReconciliationJob(repositoryId, "WEBHOOK");
      enqueued.resolve();
      await release.promise;
    });

    try {
      await enqueued.promise;
      const completing = store.completeReconciliationJob(claimed.id, claimed.leaseToken, claimed.rederivationGeneration, claimed.sweepGeneration, claimed.attemptCount);
      // The completion must reach the row and wait there rather than decide from
      // a snapshot taken before the enqueue. Waited on as a lock the database
      // reports, not as an interval.
      await waitUntilBlockedOnJobRow();
      release.resolve();
      await enqueueing;

      await expect(completing).resolves.toBe(true);
      const job = await onlyJobFor(repositoryId);
      expect(job.state).toBe("PENDING");
      expect(job.follow_up_requested).toBe(false);
      expect(job.attempt_count).toBe(0);
      expect(job.due_now).toBe(true);
    } finally {
      release.resolve();
      await enqueueing.catch(() => undefined);
      await other.end();
    }
  });

  it("claims a job whose row another transaction holds by skipping over it", async () => {
    // Two workers poll the same queue. The claim skips a row somebody else has
    // locked instead of queueing behind it, so one slow claim cannot stall every
    // other repository's fold.
    const lockedRepositoryId = await insertRepository();
    const freeRepositoryId = await insertRepository();
    await store.enqueueReconciliationJob(lockedRepositoryId, "WEBHOOK");
    // Older, so an unskipped claim would take this row first and wait on it.
    await sql`
      update repository_reconciliation_jobs
      set run_after = now() - interval '1 hour'
      where repository_id = ${lockedRepositoryId}
    `;
    await store.enqueueReconciliationJob(freeRepositoryId, "WEBHOOK");

    const other = postgres(process.env.OVERFLOW_DATABASE_URL ?? "", { max: 1 });
    const locked = signal();
    const release = signal();
    const holding = other.begin(async (transaction) => {
      await transaction`
        select id from repository_reconciliation_jobs
        where repository_id = ${lockedRepositoryId}
        for update
      `;
      locked.resolve();
      await release.promise;
    });

    try {
      await locked.promise;
      const claimed = await claimOrFail();
      expect(claimed.repositoryId).toBe(freeRepositoryId);
    } finally {
      release.resolve();
      await holding.catch(() => undefined);
      await other.end();
    }
  });

  it("breaks a run_after tie on the job that entered the queue first", async () => {
    const firstInsertedId = await insertRepository();
    const secondInsertedId = await insertRepository();
    await store.enqueueReconciliationJob(firstInsertedId, "WEBHOOK");
    await store.enqueueReconciliationJob(secondInsertedId, "SWEEP");
    // One statement, so both rows land on the same run_after and only the
    // tiebreak can order them.
    await sql`
      update repository_reconciliation_jobs
      set run_after = now() - interval '5 minutes'
      where repository_id in (${firstInsertedId}, ${secondInsertedId})
    `;
    // The row enqueued second is made the older one, so insertion order alone
    // cannot produce the expected answer.
    await sql`
      update repository_reconciliation_jobs
      set created_at = now() - interval '1 hour'
      where repository_id = ${secondInsertedId}
    `;

    expect((await claimOrFail()).repositoryId).toBe(secondInsertedId);
    expect((await claimOrFail()).repositoryId).toBe(firstInsertedId);
  });

  it("reclaims a RUNNING job whose lease has expired", async () => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const first = await claimOrFail();
    expect(await store.claimNextReconciliationJob()).toBeNull();

    await expireLease(first.id);
    const second = await claimOrFail();

    expect(second.id).toBe(first.id);
    expect(second.leaseToken).not.toBe(first.leaseToken);
    expect(second.attemptCount).toBe(2);
    expect(await store.completeReconciliationJob(first.id, first.leaseToken, first.rederivationGeneration, first.sweepGeneration, first.attemptCount)).toBe(false);
  });

  it("lets a superseded fold's completion consume its sweep and nothing else, leaving the reclaimer's live lease", async () => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "SWEEP");
    await sql`update repository_reconciliation_jobs set sweep_generation = 7 where repository_id = ${repositoryId}`;
    const first = await claimOrFail();
    await expireLease(first.id);
    const second = await claimOrFail();
    const [before] = await sql`select * from repository_reconciliation_jobs where id = ${first.id}`;
    expect(first.sweepGeneration).toBe(7);
    expect(await store.completeReconciliationJob(first.id, first.leaseToken, first.rederivationGeneration, first.sweepGeneration, first.attemptCount)).toBe(false);
    expect(await sql`select * from repository_reconciliation_jobs where id = ${first.id}`).toEqual([{ ...before, reason: "WEBHOOK" }]);
    expect(await store.completeReconciliationJob(second.id, second.leaseToken, second.rederivationGeneration, second.sweepGeneration, second.attemptCount)).toBe(true);
  });

  it("keeps a mid-fold enqueue's follow-up across a reclaimed lease", async () => {
    // The event arrived while the first worker held the job and that worker then
    // died. Clearing the flag on the reclaim would lose the event outright: the
    // fold it belongs to never finished, and the reclaimed attempt is the run
    // that has to answer for it.
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const first = await claimOrFail();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");

    await expireLease(first.id);
    const second = await claimOrFail();

    expect(second.id).toBe(first.id);
    expect((await onlyJobFor(repositoryId)).follow_up_requested).toBe(true);

    expect(await store.completeReconciliationJob(second.id, second.leaseToken, second.rederivationGeneration, second.sweepGeneration, second.attemptCount)).toBe(true);

    const job = await onlyJobFor(repositoryId);
    expect(job).toMatchObject({ state: "PENDING", follow_up_requested: false, due_now: true });
    expect((await claimOrFail()).id).toBe(job.id);
  });

  it("deletes the row a completed job leaves behind", async () => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const claimed = await claimOrFail();

    expect(await store.completeReconciliationJob(claimed.id, claimed.leaseToken, claimed.rederivationGeneration, claimed.sweepGeneration, claimed.attemptCount)).toBe(true);

    expect(await jobsFor(repositoryId)).toHaveLength(0);
  });

  it("leaves a fresh PENDING job behind when the completed fold took a follow-up", async () => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const claimed = await claimOrFail();
    await store.retryReconciliationJob(claimed.id, claimed.leaseToken, new Date(Date.now() - 1_000));
    const reclaimed = await claimOrFail();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");

    expect(await store.completeReconciliationJob(reclaimed.id, reclaimed.leaseToken, reclaimed.rederivationGeneration, reclaimed.sweepGeneration, reclaimed.attemptCount)).toBe(true);

    const job = await onlyJobFor(repositoryId);
    expect(job).toMatchObject({ state: "PENDING", attempt_count: 0, due_now: true, last_failure_at: null, follow_up_requested: false,
      lease_token: null, lease_expires_at: null, lease_duration_ms: null });
    expect((await claimOrFail()).id).toBe(job.id);
  });

  it("defers a same-store reclaim without spending an attempt while its original fold is held", async () => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const held = signal();
    const entered = signal();
    const folded: string[] = [];
    let heartbeats = 0;
    const dependencies = {
      store,
      now: () => new Date("2030-01-02T03:04:05.000Z"),
      reconcile: async (id: string) => {
        folded.push(id);
        if (folded.length === 1) { entered.resolve(); await held.promise; }
      },
      scheduleLeaseRenewal: () => { heartbeats += 1; return () => {}; },
    };
    const first = drainReconciliationJobs(dependencies, { maxJobs: 1 });
    try {
      await entered.promise;
      const original = await onlyJobFor(repositoryId);
      expect(original.attempt_count).toBe(1);
      await expireLease(original.id);
      await expect(drainReconciliationJobs(dependencies, { maxJobs: 1 })).resolves.toEqual(["DEFERRED"]);
      const deferred = await onlyJobFor(repositoryId);
      expect(deferred).toMatchObject({ state: "PENDING", attempt_count: 1, run_after: new Date("2030-01-02T03:04:10.000Z"), due_now: false });
      expect(heartbeats).toBe(1);
      const unrelated = await insertRepository();
      await store.enqueueReconciliationJob(unrelated, "WEBHOOK");
      await expect(drainReconciliationJobs(dependencies, { maxJobs: 1 })).resolves.toEqual(["RECONCILED"]);
      expect(folded).toEqual([repositoryId, unrelated]);
      held.resolve();
      await first;
      await sql`update repository_reconciliation_jobs set run_after = now() - interval '1 second' where id = ${original.id}`;
      await expect(drainReconciliationJobs(dependencies, { maxJobs: 1 })).resolves.toEqual(["RECONCILED"]);
      expect(folded).toEqual([repositoryId, unrelated, repositoryId]);
    } finally {
      held.resolve();
      await first;
    }
  });

  it("returns a deferred job to PENDING at the given time and gives back the claim's attempt", async () => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const claimed = await claimOrFail();
    const runAfter = new Date(Date.now() + 600_000);

    expect(await store.deferReconciliationJob(claimed.id, claimed.leaseToken, runAfter, claimed.attemptCount)).toBe(true);

    expect(await onlyJobFor(repositoryId)).toMatchObject({ state: "PENDING", run_after: runAfter, attempt_count: 0,
      lease_token: null, lease_expires_at: null, lease_duration_ms: null, last_failure_at: null });
  });

  // A pass held for its request budget stays owed while the delivery is folded, whenever the delivery arrived.
  it.each((["SWEEP", "REDERIVATION"] as const).flatMap((reason) => (["before the pass ran", "while the pass ran", "while the pass was held"] as const)
    .map((arrival) => ({ reason, arrival }))))("folds a delivery that arrived $arrival ($reason) and then resumes the held pass", async ({ reason, arrival }) => {
    const repositoryId = await insertRepository();
    const requestedAt = new Date();
    if (reason === "SWEEP") await store.enqueueReconciliationJob(repositoryId, "SWEEP");
    else await store.requestRepositoryRederivation(repositoryId, requestedAt);
    const deliver = () => sql`insert into repository_reconciliation_dirty_subjects (repository_id, kind, github_subject_id, subject_number)
      values (${repositoryId}, 'ISSUE', 99, 9)`;
    if (arrival === "before the pass ran") await deliver();
    const pass = await claimOrFail();
    if (arrival === "while the pass ran") await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const resetAt = new Date(Date.now() + 90 * 60_000);
    expect(await store.deferReconciliationJob(pass.id, pass.leaseToken, resetAt, pass.attemptCount, true)).toBe(true);
    if (arrival === "while the pass was held") {
      expect(await store.claimNextReconciliationJob()).toBeNull();
      await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    }
    await store.enqueueReconciliationJob(repositoryId, "SWEEP"); // the owed pass answers it; the delivery keeps its turn

    const complete = (job: ClaimedReconciliationJob) =>
      store.completeReconciliationJob(job.id, job.leaseToken, job.rederivationGeneration, job.sweepGeneration, job.attemptCount);
    const delivery = await claimOrFail();
    expect(delivery).toMatchObject({ repositoryId, reason: "WEBHOOK", sweepGeneration: null, attemptCount: 1 });
    expect(await complete(delivery)).toBe(true);
    expect(await onlyJobFor(repositoryId)).toMatchObject({ reason: "SWEEP", state: "PENDING", run_after: resetAt, attempt_count: 0,
      rederivation_requested_at: reason === "SWEEP" ? null : requestedAt });
    expect(await store.claimNextReconciliationJob()).toBeNull();

    // Deliveries that keep coming do not push the pass past the reset.
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    await sql`update repository_reconciliation_jobs set sweep_held_until = now() where repository_id = ${repositoryId}`;
    const resumed = await claimOrFail();
    expect(resumed.reason).toBe("SWEEP");
    expect(resumed.sweepGeneration).not.toBeNull();
    expect(await complete(resumed)).toBe(true);
    expect(await jobsFor(repositoryId)).toEqual([]);
  });

  // The stale claim's outcome write matches no row after a reclaim; its refund applies only to the count that claim left.
  it.each(([
    { later: "a reclaim deferred itself", start: 2, refunded: 2,
      act: async (job: ClaimedReconciliationJob) => { await store.deferReconciliationJob(job.id, job.leaseToken, new Date(), job.attemptCount); } },
    { later: "a reclaim kept its attempt in a retry", start: 0, refunded: 2,
      act: async (job: ClaimedReconciliationJob) => { await store.retryReconciliationJob(job.id, job.leaseToken, new Date()); } },
    { later: "a reclaim reset the count and a retry climbed it", start: 2, refunded: 1, act: async (job: ClaimedReconciliationJob) => {
      await store.enqueueReconciliationJob(job.repositoryId, "WEBHOOK");
      await store.completeReconciliationJob(job.id, job.leaseToken, job.rederivationGeneration, job.sweepGeneration, job.attemptCount);
      const next = await claimOrFail(); await store.retryReconciliationJob(next.id, next.leaseToken, new Date()); } },
    { later: "a reset count climbed back under a live lease", start: 0, refunded: 1, act: async (job: ClaimedReconciliationJob) => {
      await store.enqueueReconciliationJob(job.repositoryId, "WEBHOOK");
      await store.completeReconciliationJob(job.id, job.leaseToken, job.rederivationGeneration, job.sweepGeneration, job.attemptCount);
      await claimOrFail(); } },
  ]).flatMap((row) => (["defer", "complete"] as const).map((writer) => ({ ...row, writer }))))(
    "refunds a lost lease's $writer only while its count is at rest: $later", async ({ start, refunded, act, writer }) => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "SWEEP");
    await sql`update repository_reconciliation_jobs set attempt_count = ${start} where repository_id = ${repositoryId}`;
    const stale = await claimOrFail();
    await expireLease(stale.id);
    await act(await claimOrFail());
    // A released job of another repository at the stale count: the refund is keyed on the job, not the count.
    const bystander = await insertRepository();
    await sql`insert into repository_reconciliation_jobs (repository_id, reason, attempt_count, run_after)
      values (${bystander}, 'WEBHOOK', ${stale.attemptCount}, now() + interval '1 hour')`;
    const [before, bystanderBefore] = [await jobById(stale.id), await onlyJobFor(bystander)];
    expect(await (writer === "defer" ? store.deferReconciliationJob(stale.id, stale.leaseToken, new Date(Date.now() + 600_000), stale.attemptCount)
      : store.completeReconciliationJob(stale.id, stale.leaseToken, stale.rederivationGeneration, stale.sweepGeneration, stale.attemptCount))).toBe(false);
    // A completion also consumes the sweep it captured, as it did before any refund.
    const after = { ...before, attempt_count: refunded, ...(writer === "complete" ? { reason: "WEBHOOK" } : {}) };
    expect([await jobById(stale.id), await onlyJobFor(bystander)]).toEqual([after, bystanderBefore]);
  });

  it("preserves a fairness deadline and rederivation through webhook coalescing", async () => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "SWEEP");
    const requestedAt = new Date();
    await store.requestRepositoryRederivation(repositoryId, requestedAt);
    const claimed = await claimOrFail();
    expect(claimed.rederivationRequestedAt).toEqual(requestedAt);
    expect(claimed.rederivationGeneration).toBe(1);
    const held = new Date(Date.now() + 30_000);
    expect(await store.deferReconciliationJob(claimed.id, claimed.leaseToken, held, claimed.attemptCount)).toBe(true);
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    expect(await onlyJobFor(repositoryId)).toMatchObject({
      state: "PENDING", attempt_count: 0, run_after: held,
      rederivation_requested_at: requestedAt, rederivation_generation: 1,
      lease_token: null, lease_expires_at: null, lease_duration_ms: null, last_failure_at: null,
    });
    const before = await jobById(claimed.id);
    const fullRow = await sql`select * from repository_reconciliation_jobs where id = ${claimed.id}`;
    expect(await store.deferReconciliationJob(claimed.id, randomUUID(), new Date(held.getTime() + 30_000), claimed.attemptCount)).toBe(false);
    expect(await jobById(claimed.id)).toEqual(before);
    expect(await sql`select * from repository_reconciliation_jobs where id = ${claimed.id}`).toEqual(fullRow);
  });

  it("drains a cheap sponsor peer through the durable fairness policy after holding a costly repository", async () => {
    const expensive = await insertRepository();
    const cheap = await insertRepository();
    const sponsorId = (await store.getRepository(expensive))!.sponsor.id;
    const encryptionKey = Buffer.alloc(32, 32).toString("base64url");
    await sql`update registered_repositories set sponsor_id = ${sponsorId} where id = ${cheap}`;
    const [{ github_user_id: sponsorGitHubUserId }] = await sql<{ github_user_id: string }[]>`
      select github_user_id from users where id = ${sponsorId}`;
    await sql`update users set encrypted_oauth_token = ${Buffer.from(
      encryptToken("test-token", encryptionKey, credentialBinding.userOAuthToken(sponsorGitHubUserId)), "utf8",
    )}
      where id = ${sponsorId}`;
    const foldingStore = new PostgresFoldStore(sql, encryptionKey);
    const admissionAt = new Date();
    const held = new Date(admissionAt.getTime() + 30_000);
    await sql`insert into repository_reconciliation_usage (repository_id, sponsor_id, debt, measured_at, rate_per_second)
      values (${expensive}, ${sponsorId}, 50, ${admissionAt}, 0), (${cheap}, ${sponsorId}, 0, ${admissionAt}, 0)`;
    const budgetStore = createGitHubGraphqlBudgetStore();
    budgetStore.record(sponsorId, { remaining: 6500, limit: 10000, cost: 1, observedAt: admissionAt,
      resetAt: new Date(admissionAt.getTime() + 3_600_000) });
    await store.enqueueReconciliationJob(expensive, "SWEEP");
    await sql`update repository_reconciliation_jobs set run_after = now() - interval '1 minute' where repository_id = ${expensive}`;
    await store.enqueueReconciliationJob(cheap, "SWEEP");
    const cheapRepository = (await foldingStore.getRepository(cheap))!;
    const getRepositoryById = vi.fn<ReconciliationGateway["getRepositoryById"]>(async (id) => ({
      id, owner: "example", name: `repository-${id}`, fullName: `example/repository-${id}`,
      visibility: "PUBLIC", ownerType: "USER", canAdminister: true, url: `https://github.com/example/repository-${id}`,
    }));
    const github: ReconciliationGateway = { getRepositoryById,
      listIssues: async () => { recordGraphqlResponseCost({ cost: 1 }); return []; }, listOpenIssueIds: async () => [],
      getIssue: async () => null, getPullRequestClosingIssues: async () => [],
      getPullRequestReviews: async () => [], getPullRequestDiff: async () => "",
    };
    await expect(drainReconciliationJobs({
      store: foldingStore, now: () => admissionAt, scheduleLeaseRenewal: () => () => {},
      reconcile: (id, options) => reconcileRepository({ store: foldingStore, github, now: () => admissionAt,
        budget: createReconciliationBudgetGate({ store: budgetStore, reserve: 500 }), onBudgetChange: () => {},
      }, id, options),
    }, { maxJobs: 3 })).resolves.toEqual(["DEFERRED", "RECONCILED"]);
    expect(getRepositoryById).toHaveBeenCalledExactlyOnceWith(cheapRepository.githubRepositoryId);
    expect(await onlyJobFor(expensive)).toMatchObject({ state: "PENDING", run_after: held, attempt_count: 0,
      lease_token: null, last_failure_at: null });
    expect(await jobsFor(cheap)).toEqual([]);
    expect(await sql`select repository_id, status, graphql_cost::int as cost from reconciliation_runs
      where repository_id in (${expensive}, ${cheap})`).toEqual([{ repository_id: cheap, status: "COMPLETED", cost: 1 }]);
    // (6500 - 500) / 3600 / 2 gives each active registration a 25-point allowance over 30 seconds.
    expect(await sql`select debt, rate_per_second from repository_reconciliation_usage where repository_id = ${expensive}`)
      .toEqual([{ debt: 50, rate_per_second: 5 / 6 }]);
    expect(await sql`select debt, rate_per_second from repository_reconciliation_usage where repository_id = ${cheap}`)
      .toEqual([{ debt: 1, rate_per_second: 5 / 6 }]);
  });

  it("returns a retried job to PENDING at the given time, keeping the attempt and recording the failure", async () => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const claimed = await claimOrFail();
    const runAfter = new Date(Date.now() + 600_000);

    expect(await store.retryReconciliationJob(claimed.id, claimed.leaseToken, runAfter)).toBe(true);

    expect(await onlyJobFor(repositoryId)).toMatchObject({ state: "PENDING", run_after: runAfter, attempt_count: 1,
      lease_token: null, lease_expires_at: null, lease_duration_ms: null, last_failure_at: expect.any(Date) });
  });

  it("marks a failed job FAILED, clears its lease and records the failure", async () => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const claimed = await claimOrFail();

    expect(await store.failReconciliationJob(claimed.id, claimed.leaseToken)).toBe(true);

    expect(await onlyJobFor(repositoryId)).toMatchObject({ state: "FAILED", attempt_count: 1,
      lease_token: null, lease_expires_at: null, lease_duration_ms: null, last_failure_at: expect.any(Date) });
    expect(await store.claimNextReconciliationJob()).toBeNull();
  });

  it("releases a job whose fold took a mid-flight enqueue, on every path out of RUNNING", async () => {
    const runAfter = new Date(Date.now() + 600_000);
    const releases = [
      { name: "defer", release: (job: ClaimedReconciliationJob) => store.deferReconciliationJob(job.id, job.leaseToken, runAfter, job.attemptCount) },
      { name: "retry", release: (job: ClaimedReconciliationJob) => store.retryReconciliationJob(job.id, job.leaseToken, runAfter) },
      { name: "fail", release: (job: ClaimedReconciliationJob) => store.failReconciliationJob(job.id, job.leaseToken) },
    ];

    for (const { name, release } of releases) {
      const repositoryId = await insertRepository();
      await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
      const claimed = await claimOrFail();
      await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");

      expect(await release(claimed), name).toBe(true);

      const job = await onlyJobFor(repositoryId);
      expect(job.follow_up_requested, name).toBe(false);
    }
  });

  it("changes nothing under a stale lease token, for every outcome writer", async () => {
    const repositoryId = await insertRepository();
    await store.enqueueReconciliationJob(repositoryId, "WEBHOOK");
    const claimed = await claimOrFail();
    const before = await jobById(claimed.id);
    const staleToken = randomUUID();
    const runAfter = new Date(Date.now() + 600_000);

    expect(await store.completeReconciliationJob(claimed.id, staleToken, claimed.rederivationGeneration, claimed.sweepGeneration, claimed.attemptCount)).toBe(false);
    expect(await store.deferReconciliationJob(claimed.id, staleToken, runAfter, claimed.attemptCount)).toBe(false);
    expect(await store.retryReconciliationJob(claimed.id, staleToken, runAfter)).toBe(false);
    expect(await store.failReconciliationJob(claimed.id, staleToken)).toBe(false);

    expect(await jobById(claimed.id)).toEqual(before);
  });
});
