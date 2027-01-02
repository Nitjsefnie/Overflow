import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import postgres, { type Sql } from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { runMigrations } from "../../scripts/migrate";
import { closeSql, getSql } from "@/lib/db/client";
import { PostgresRepositorySizeStore } from "@/lib/fold/repository-size";
import { PostgresFoldStore } from "@/lib/fold/postgres-store";
import { PostgresReconciliationJobStore } from "@/lib/fold/reconciliation-job-store";
import { PostgresSweepCatchupStore } from "@/lib/fold/sweep-catchup-store";
import { PostgresSponsorSweepRoundStore } from "@/lib/fold/sponsor-sweep-round-store";
import { sweepReconciliations } from "@/lib/fold/sweep";
import {
  sweepReconciliationCatchups,
  type ReconciliationCatchupDependencies,
} from "@/lib/fold/sweep-catchup";
import { RECONCILIATION_EVIDENCE_FORMAT } from "@/lib/fold/reconciliation-evidence";
import { FOLD_REVISION } from "@/lib/fold/fold-revision";
import { RECONCILIATION_LEASE_MAX_RENEWAL_MS, RECONCILIATION_RETRY_DELAYS_MS, runNextReconciliationJob } from "@/lib/fold/reconciliation-worker";
import { startPostgresContainer } from "../support/postgres-container";
import { explainNodes } from "../support/explain-plan";
import { validDifficultyScheme } from "../support/difficulty-scheme";

let sql: Sql;
let container: StartedTestContainer;
const original = process.env.OVERFLOW_DATABASE_URL;
// Every read site resolves the prefixed name first and falls back to the bare
// name (repository-size.ts via readEnv): the sweep's rotation filter, this
// catch-up tick, and the fold's own diff-only computation all read it so.
const originalThreshold = process.env.RECONCILIATION_DIFF_ONLY_BACKLOG;
const originalPrefixedThreshold = process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG;
const at = new Date("2030-01-01T00:00:00Z");
let externalId = 9_000_000;

beforeAll(async () => {
  const started = await startPostgresContainer({ database: "catchup", user: "catchup", password: randomUUID() });
  container = started.container;
  process.env.OVERFLOW_DATABASE_URL = started.databaseUrl;
  // The threshold read resolves the prefixed name first (readEnv), so a value
  // exported in the shell would replace this suite's 10: clear it here and
  // restore it below so the outcome is independent of the environment.
  delete process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG;
  process.env.RECONCILIATION_DIFF_ONLY_BACKLOG = "10";
  sql = getSql();
  await runMigrations();
});
beforeEach(async () => {
  await sql`delete from repository_reconciliation_jobs`; await sql`delete from reconciliation_sweep_catchups`; await sql`delete from repository_reconciliation_sizes`;
  await sql`delete from settlements`; await sql`delete from self_work_calibrations`; await sql`delete from pull_request_issues`; await sql`delete from pull_requests`;
  await sql`delete from unwritable_closures`; await sql`delete from issues`; await sql`delete from registered_repositories`; await sql`delete from users`;
});
afterAll(async () => {
  await closeSql(); await container?.stop();
  if (original === undefined) delete process.env.OVERFLOW_DATABASE_URL; else process.env.OVERFLOW_DATABASE_URL = original;
  if (originalThreshold === undefined) delete process.env.RECONCILIATION_DIFF_ONLY_BACKLOG; else process.env.RECONCILIATION_DIFF_ONLY_BACKLOG = originalThreshold;
  if (originalPrefixedThreshold === undefined) delete process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG; else process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG = originalPrefixedThreshold;
});

async function insertSponsor(): Promise<string> {
  const githubUserId = 7_000_000 + (externalId += 1);
  const [row] = await sql<{ id: string }[]>`
    insert into users (github_user_id, github_login)
    values (${githubUserId}, ${`sponsor-${externalId}`}) returning id`;
  return row.id;
}

async function insertRepository(sponsorId: string, repositoryId?: string): Promise<string> {
  const key = externalId += 1;
  const [row] = await sql<{ id: string }[]>`insert into registered_repositories
    (id, github_repository_id, owner_name, sponsor_id, visibility, github_webhook_id, difficulty_scheme)
    values (${repositoryId ?? randomUUID()}, ${key}, ${`owner/repo-${key}`}, ${sponsorId}, 'PUBLIC', ${key},
      ${sql.json(validDifficultyScheme())}) returning id`;
  await storeEvidence(row.id);
  return row.id;
}

/** Evidence with one fact, the shape a completed fold leaves; current format and no omissions are safe. */
async function storeEvidence(repositoryId: string, formatVersion = RECONCILIATION_EVIDENCE_FORMAT, omittedOversizedFacts = 0): Promise<void> {
  await sql`insert into repository_reconciliation_evidence (repository_id, version, format_version, checkpoint, last_full_pass_at, omitted_oversized_facts)
    values (${repositoryId}, 1, ${formatVersion}, ${at}, ${at}, ${omittedOversizedFacts}) on conflict (repository_id) do update
    set format_version = excluded.format_version, omitted_oversized_facts = excluded.omitted_oversized_facts`;
  await sql`insert into repository_reconciliation_evidence_facts (repository_id, kind, subject_key, payload)
    values (${repositoryId}, 'issue', '1', ${sql.json({})}) on conflict do nothing`;
}

function catchupStates(repositoryId: string) { return sql`select state from reconciliation_sweep_catchups where repository_id = ${repositoryId}`; }

async function storeSize(repositoryId: string, totalCount: number): Promise<void> { await new PostgresRepositorySizeStore(sql).store(repositoryId, totalCount, at); }

type Harness = {
  deps: ReconciliationCatchupDependencies;
  offered: string[];
  now: { value: Date };
};

function harness(overrides?: Partial<ReconciliationCatchupDependencies>): Harness {
  const offered: string[] = [];
  const now = { value: at };
  const deps: ReconciliationCatchupDependencies = {
    listActiveRepositorySponsors: async () => {
      const rows = await sql<{ id: string; sponsor_id: string }[]>`
        select id::text, sponsor_id::text from registered_repositories where active`;
      return rows.map((row) => ({ repositoryId: row.id, sponsorId: row.sponsor_id }));
    },
    backlog: new PostgresRepositorySizeStore(sql),
    catchups: new PostgresSweepCatchupStore(sql),
    enqueue: async (repositoryId) => { offered.push(repositoryId); },
    now: () => now.value,
    ...overrides,
  };
  return { deps, offered, now };
}

/** Enqueues the catch-up the way production does: the real job store, on the transaction. */
function productionEnqueue(record: string[]) {
  return async (repositoryId: string, transaction: Parameters<ReconciliationCatchupDependencies["enqueue"]>[1]) => {
    record.push(repositoryId);
    await new PostgresReconciliationJobStore(transaction as unknown as Sql)
      .enqueueReconciliationJob(repositoryId, "SWEEP");
  };
}

/**
 * Starts a fold that outlives the lease renewal cap: the lease lapses (set in SQL
 * rather than waited out) and the capped heartbeat no longer renews it, so the
 * same store's next drain reclaims the job and defers it behind the running fold.
 */
async function foldPastLeaseCap(jobs: PostgresFoldStore, result?: { skipped: boolean; sweepHeldUntil: Date }) {
  const clock = { value: new Date() };
  let renew: (() => Promise<void>) | undefined;
  let finishFold!: () => void;
  const fold = new Promise<void>((resolve) => { finishFold = resolve; });
  const folding = runNextReconciliationJob({ store: jobs, now: () => clock.value, reconcile: async () => { await fold; return result; },
    scheduleLeaseRenewal: (callback) => { renew = callback; return () => {}; } });
  await vi.waitFor(() => expect(renew).toBeDefined(), 30_000);
  clock.value = new Date(clock.value.getTime() + RECONCILIATION_LEASE_MAX_RENEWAL_MS);
  await sql`update repository_reconciliation_jobs set lease_expires_at = now() - interval '1 second' where state = 'RUNNING'`;
  await renew!();
  expect(await runNextReconciliationJob({ store: jobs, reconcile: async () => { throw new Error("The reclaim folded."); } })).toBe("DEFERRED");
  return { finishFold, folding };
}

describe("reconciliation sweep catch-ups", () => {
  it("creates pending rows the first tick a sponsor is over the threshold and none while under it", async () => {
    const sponsorId = await insertSponsor();
    const small = await insertRepository(sponsorId); const large = await insertRepository(sponsorId);
    await storeSize(small, 5); await storeSize(large, 5);
    const { deps } = harness();

    await sweepReconciliationCatchups(deps);
    let rows = await sql`select repository_id::text, state from reconciliation_sweep_catchups`;
    expect(rows).toEqual([]);

    await storeSize(large, 20);
    await sweepReconciliationCatchups(deps);
    rows = await sql`select repository_id::text as repository_id, state from reconciliation_sweep_catchups order by repository_id`;
    // Both rows are created and the smallest catch-up is claimed in the same tick.
    expect(rows.map((row) => row.repository_id).sort()).toEqual([small, large].sort());
    expect(rows.filter((row) => row.state === "in_flight").map((row) => row.repository_id)).toEqual([small]);
    expect(rows.filter((row) => row.state === "pending").map((row) => row.repository_id)).toEqual([large]);
  });

  it("runs one sponsor's catch-ups in ascending size order (ties by repository id), one at a time", async () => {
    const sponsorId = await insertSponsor();
    const [smallerTieId, largerTieId] = [randomUUID(), randomUUID()].sort();
    const tieLow = await insertRepository(sponsorId, smallerTieId); const tieHigh = await insertRepository(sponsorId, largerTieId); const smallest = await insertRepository(sponsorId);
    await storeSize(tieLow, 5); await storeSize(tieHigh, 5); await storeSize(smallest, 3);
    const h = harness();
    h.deps.enqueue = productionEnqueue(h.offered);

    // The smallest repository is enqueued as a SWEEP job and claimed in flight.
    await sweepReconciliationCatchups(h.deps);
    expect(h.offered).toEqual([smallest]);
    const jobs = await sql`select repository_id::text as repository_id, reason, state from repository_reconciliation_jobs`;
    expect(jobs).toEqual([{ repository_id: smallest, reason: "SWEEP", state: "PENDING" }]);

    // A restart (a new store over the same database) finds the job queued and waits.
    await sweepReconciliationCatchups(harness({ enqueue: productionEnqueue(h.offered) }).deps);
    expect(h.offered).toEqual([smallest]);

    // The fold completed: the worker deleted the job row (no follow-up).
    await sql`delete from repository_reconciliation_jobs`;
    await sweepReconciliationCatchups(h.deps);
    expect(h.offered).toEqual([smallest, tieLow]);

    await sql`delete from repository_reconciliation_jobs`;
    await sweepReconciliationCatchups(h.deps);
    expect(h.offered).toEqual([smallest, tieLow, tieHigh]);
    expect(await catchupStates(tieLow)).toEqual([{ state: "completed" }]);
  });

  it("never re-enqueues a completed or failed catch-up across a window rollover or a later measurement", async () => {
    const sponsorId = await insertSponsor();
    const done = await insertRepository(sponsorId); const failing = await insertRepository(sponsorId);
    await storeSize(done, 3); await storeSize(failing, 9);
    const h = harness();

    // The first catch-up completes (the recorder enqueue leaves no job row,
    // which is exactly the fold-completed shape the tracker reads); the tick
    // then claims the second repository.
    await sweepReconciliationCatchups(h.deps);
    expect(h.offered).toEqual([done]);
    await sweepReconciliationCatchups(h.deps);
    expect(h.offered).toEqual([done, failing]);
    expect(await catchupStates(done)).toEqual([{ state: "completed" }]);

    // The second catch-up was claimed by that tick; its fold then fails after retries.
    await sql`insert into repository_reconciliation_jobs (repository_id, reason, state)
      values (${failing}, 'SWEEP', 'FAILED')`;
    await sweepReconciliationCatchups(h.deps);
    expect(await catchupStates(failing)).toEqual([{ state: "failed" }]);

    // Rollovers and re-measurements never re-enqueue either terminal state.
    h.now.value = new Date(at.getTime() + 6 * 60 * 60_000 + 1);
    await storeSize(done, 1); await storeSize(failing, 1);
    await sweepReconciliationCatchups(h.deps);
    h.now.value = new Date(at.getTime() + 30 * 24 * 60 * 60_000);
    await sweepReconciliationCatchups(h.deps);
    expect(h.offered).toEqual([done, failing]);
  });

  // Each unsafe shape re-queues a terminal catch-up; oversized-fact omissions or a window rollover alone leave it terminal.
  const requeueCases: [string, (repositoryId: string, h: Harness) => Promise<unknown>, boolean][] = [
    ["missing evidence", (id) => sql`delete from repository_reconciliation_evidence where repository_id = ${id}`, true],
    ["a stale evidence format", (id) => storeEvidence(id, RECONCILIATION_EVIDENCE_FORMAT + 1), true],
    ["derived rows below the fold revision", async (id) => {
      // A cross-repository closure is the one derived row that needs no pull request.
      const [issue] = await sql<{ id: string }[]>`insert into issues (github_issue_id, repository_id, issue_number, title, body, url, state,
        opening_label, opening_comparison_points, opening_reserve_points)
        values (${externalId += 1}, ${id}, 1, 'Stale', '', 'https://example.test/issue', 'CLOSED', 'M', 5, 5) returning id`;
      await sql`insert into unwritable_closures (issue_id, kind, reason, fold_revision)
        values (${issue.id}, 'CROSS_REPOSITORY_CLOSING_PULL_REQUEST', 'Stale', ${FOLD_REVISION - 1})`;
    }, true],
    ["oversized-fact omissions alone", (id) => storeEvidence(id, RECONCILIATION_EVIDENCE_FORMAT, 2), false],
    ["a window rollover alone", async (_, h) => { h.now.value = new Date(at.getTime() + 6 * 60 * 60_000 + 1); }, false],
  ];
  it.each(["completed", "failed"].flatMap((terminal) => requeueCases.map(([name, change, requeued]) => [terminal, name, requeued, change] as const)))(
    "a %s catch-up after %s is re-queued: %s", async (terminal, _, requeued, change) => {
    const sponsorId = await insertSponsor();
    const repositoryId = await insertRepository(sponsorId);
    await storeSize(repositoryId, 30);
    const h = harness();

    // The claimed fold completes (the recorder enqueue leaves no job row) or fails after retries.
    await sweepReconciliationCatchups(h.deps);
    if (terminal === "failed") await sql`insert into repository_reconciliation_jobs (repository_id, reason, state) values (${repositoryId}, 'SWEEP', 'FAILED')`;
    await sweepReconciliationCatchups(h.deps);
    expect(h.offered).toEqual([repositoryId]);
    expect(await catchupStates(repositoryId)).toEqual([{ state: terminal }]);
    await change(repositoryId, h);
    await sweepReconciliationCatchups(h.deps);
    expect(h.offered).toEqual(requeued ? [repositoryId, repositoryId] : [repositoryId]);
    expect(await catchupStates(repositoryId)).toEqual([{ state: requeued ? "in_flight" : terminal }]);
  });

  it("takes a re-queued repository off the queue once incremental folds have brought it up to date, and leaves a first pass on it", async () => {
    const sponsorId = await insertSponsor();
    const [small, current, unlisted] = [await insertRepository(sponsorId), await insertRepository(sponsorId), await insertRepository(sponsorId)];
    await storeSize(small, 1); await storeSize(current, 5); await storeSize(unlisted, 9);
    for (const repositoryId of [small, current]) {
      await sql`insert into reconciliation_sweep_catchups (repository_id, sponsor_id, state) values (${repositoryId}, ${sponsorId}, 'completed')`;
      await storeEvidence(repositoryId, RECONCILIATION_EVIDENCE_FORMAT + 1);
    }
    const h = harness();
    await sweepReconciliationCatchups(h.deps);
    expect(h.offered).toEqual([small]);
    await storeEvidence(current);
    await sweepReconciliationCatchups(h.deps);
    expect(h.offered).toEqual([small, unlisted]);
    expect(await catchupStates(current)).toEqual([{ state: "completed" }]);
  });

  it("an idle tick over over-threshold sponsors stays within a fixed statement count, never reads facts, and enqueues nothing", async () => {
    for (let sponsor = 0; sponsor < 2; sponsor += 1) {
      const sponsorId = await insertSponsor();
      // The rotation's next slot is an hour away, so the sweep half has nothing due either.
      await sql`insert into reconciliation_sweep_rounds (sponsor_id, window_start, next_enqueue_at) values (${sponsorId}, ${at}, ${new Date(at.getTime() + 60 * 60_000)})`;
      for (const repositoryId of [await insertRepository(sponsorId), await insertRepository(sponsorId), await insertRepository(sponsorId), await insertRepository(sponsorId)]) {
        await storeSize(repositoryId, 5);
        await sql`insert into reconciliation_sweep_catchups (repository_id, sponsor_id, state) values (${repositoryId}, ${sponsorId}, 'completed')`;
      }
    }
    const statements: string[] = [];
    const counted = postgres(process.env.OVERFLOW_DATABASE_URL!, { max: 1, onnotice: () => {}, debug: (_, query) => { statements.push(query); } });
    try {
      await counted`select 1`; // the connection's own startup reads are not the tick's
      statements.length = 0;
      // Composed as src/instrumentation-node.ts composes one tick: the sweep, then the catch-ups, on the real stores.
      const store = new PostgresFoldStore(counted); const sizes = new PostgresRepositorySizeStore(counted); const touched: string[] = [];
      const enqueue = async (repositoryId: string) => { touched.push(repositoryId); };
      await sweepReconciliations({ round: new PostgresSponsorSweepRoundStore(counted), listActiveRepositorySponsors: () => store.listActiveRepositorySponsors(),
        sizeStore: sizes, measureSize: async (repositoryId) => { touched.push(repositoryId); return null; }, enqueue, now: () => at });
      await sweepReconciliationCatchups({ listActiveRepositorySponsors: () => store.listActiveRepositorySponsors(), backlog: sizes,
        catchups: new PostgresSweepCatchupStore(counted), enqueue, now: () => at });
      expect(touched).toEqual([]);
      expect(await sql`select distinct state from reconciliation_sweep_catchups`).toEqual([{ state: "completed" }]);
      expect(statements.length).toBeLessThanOrEqual(36);
      expect(statements.filter((statement) => statement.includes("repository_reconciliation_evidence_facts"))).toEqual([]);
    } finally {
      await counted.end();
    }
  });

  it("the re-queue read's generic plan reads no issue or calibration while no derived row is stale; with the revision bound it did", async () => {
    const sponsorId = await insertSponsor();
    for (let repository = 0; repository < 6; repository += 1) {
      await sql`insert into reconciliation_sweep_catchups (repository_id, sponsor_id, state) values (${await insertRepository(sponsorId)}, ${sponsorId}, 'completed')`;
    }
    // A few thousand closed issues, each settled, calibrated and closed unwritably at the current revision: every leg of the predicate has rows to probe.
    await sql`with i as (insert into issues (github_issue_id, repository_id, issue_number, title, body, url, state, opening_label, opening_comparison_points, opening_reserve_points)
        select ${externalId} + row_number() over (), c.repository_id, n, 'Done', '', 'https://example.test/issue', 'CLOSED', 'M', 5, 5
        from reconciliation_sweep_catchups as c, generate_series(1, 600) as n returning id, repository_id, github_issue_id, issue_number),
      p as (insert into pull_requests (github_pull_request_id, repository_id, issue_id, pull_request_number, url, title, body, state, merged_at)
        select github_issue_id, repository_id, id, issue_number, 'https://example.test/pull', 'Work', '', 'MERGED', ${at} from i returning id, issue_id, repository_id),
      l as (insert into pull_request_issues (pull_request_id, issue_id, repository_id) select id, issue_id, repository_id from p),
      s as (insert into settlements (pull_request_id, issue_id, creditor_id, debtor_id, opening_comparison_points, settled_points, review_rounds, credits, proof_sha256, status, fold_revision)
        select id, issue_id, ${await insertSponsor()}, ${sponsorId}, 5, 5, 0, 5, md5(id::text) || md5(issue_id::text), 'SETTLED', ${FOLD_REVISION} from p),
      u as (insert into unwritable_closures (issue_id, kind, reason, fold_revision) select issue_id, 'CROSS_REPOSITORY_CLOSING_PULL_REQUEST', 'Current', ${FOLD_REVISION} from p)
      insert into self_work_calibrations (pull_request_id, issue_id, user_id, opening_comparison_points, actual_points, fold_revision)
      select id, issue_id, ${sponsorId}, 5, 5, ${FOLD_REVISION} from p`;
    externalId += 3_600;
    await sql`analyze`;
    const sent: { query: string; parameters: unknown[] }[] = [];
    const probe = postgres(process.env.OVERFLOW_DATABASE_URL!, { max: 1, onnotice: () => {}, debug: (_, query, parameters) => { sent.push({ query, parameters }); } });
    // Rows each issues or calibrations node read, kept or filtered, over every loop: the generic plan a named statement runs from its sixth execution.
    const rowsRead = async (query: string, parameters: unknown[]) => {
      await probe.unsafe(`prepare requeue as ${query}`);
      const nodes = explainNodes(await probe.unsafe(`explain (analyze, format json) execute requeue(${parameters.map((value) => `'${String(value)}'`).join(", ")})`));
      await probe.unsafe("deallocate requeue");
      return nodes.filter((node) => node["Relation Name"] === "issues" || node["Relation Name"] === "self_work_calibrations")
        .map((node) => [node["Relation Name"], (node["Actual Rows"]! + (node["Rows Removed by Filter"] ?? 0)) * node["Actual Loops"]!] as const);
    };
    try {
      expect(await new PostgresSweepCatchupStore(probe).requeueRepositoryIds(sponsorId, { formatVersion: RECONCILIATION_EVIDENCE_FORMAT, foldRevision: FOLD_REVISION })).toEqual([]);
      const { query, parameters } = sent.at(-1)!;
      await probe.unsafe("set plan_cache_mode = force_generic_plan");
      expect((await rowsRead(query, parameters)).filter(([, rows]) => rows > 0)).toEqual([]);
      // Control: the same statement with the revision a bind parameter probes calibrations once per issue.
      const bound = await rowsRead(query.replaceAll(`fold_revision < ${FOLD_REVISION}`, `fold_revision < $${parameters.length + 1}`), [...parameters, FOLD_REVISION]);
      for (const relation of ["issues", "self_work_calibrations"]) expect(bound.filter(([name]) => name === relation).reduce((sum, [, rows]) => sum + rows, 0), `${relation}: ${JSON.stringify(bound)}`).toBeGreaterThanOrEqual(3_600);
      for (const foldRevision of [-1, 0.5]) await expect(new PostgresSweepCatchupStore(probe).requeueRepositoryIds(sponsorId, { formatVersion: 1, foldRevision })).rejects.toThrow("fold revision");
    } finally {
      await probe.end();
    }
  });

  it("a restart over the same database resumes the in-flight repository's own job and enqueues no other first", async () => {
    const sponsorId = await insertSponsor();
    const [smallerTieId, largerTieId] = [randomUUID(), randomUUID()].sort();
    const first = await insertRepository(sponsorId, smallerTieId); const second = await insertRepository(sponsorId, largerTieId);
    await storeSize(first, 6); await storeSize(second, 6);
    const h = harness();
    h.deps.enqueue = productionEnqueue(h.offered);

    await sweepReconciliationCatchups(h.deps);
    expect(h.offered).toEqual([first]);
    const [queued] = await sql<{ id: string; state: string; reason: string; created_at: Date }[]>`
      select id::text, state, reason, created_at from repository_reconciliation_jobs
      where repository_id = ${first}`;

    // The restart: fresh store and tick over the same database.
    const restarted = harness();
    restarted.deps.enqueue = productionEnqueue(h.offered);
    await sweepReconciliationCatchups(restarted.deps);
    expect(h.offered).toEqual([first]);
    expect(await sql`select id::text, state, reason, created_at from repository_reconciliation_jobs where repository_id = ${first}`)
      .toEqual([{ id: queued.id, state: "PENDING", reason: "SWEEP", created_at: queued.created_at }]);
    expect(await catchupStates(first)).toEqual([{ state: "in_flight" }]);

    // The resumed pass finishes: the job row disappears and only then does the
    // next catch-up of the sponsor start.
    await sql`delete from repository_reconciliation_jobs where repository_id = ${first}`;
    await sweepReconciliationCatchups(h.deps);
    expect(h.offered).toEqual([first, second]);
  });

  it("re-enqueues the same repository after a claim transaction fails before any job existed", async () => {
    const sponsorId = await insertSponsor();
    const repositoryId = await insertRepository(sponsorId);
    await storeSize(repositoryId, 30);
    let failing = true;
    const h = harness();
    h.deps.enqueue = async (repositoryId) => {
      if (failing) throw new Error("The queue write failed.");
      h.offered.push(repositoryId);
    };

    // The claim and its job insert are one transaction (creation rides in it
    // too), so the failure rolls everything back: no row at all, nothing in
    // flight, no job.
    await sweepReconciliationCatchups(h.deps);
    expect(h.offered).toEqual([]);
    expect(await sql`select 1 from reconciliation_sweep_catchups`).toEqual([]);

    failing = false;
    await sweepReconciliationCatchups(h.deps);
    expect(h.offered).toEqual([repositoryId]);
    expect(await sql`select repository_id::text as repository_id, state from reconciliation_sweep_catchups`).toEqual([{ repository_id: repositoryId, state: "in_flight" }]);
  });

  it("resolves the documented OVERFLOW_-prefixed threshold variable through the production path", async () => {
    const sponsorId = await insertSponsor();
    const repositoryId = await insertRepository(sponsorId);
    await storeSize(repositoryId, 6);
    const originalPrefixed = process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG;
    const originalUnprefixed = process.env.RECONCILIATION_DIFF_ONLY_BACKLOG;
    process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG = "5";
    delete process.env.RECONCILIATION_DIFF_ONLY_BACKLOG;
    try {
      const { deps, offered } = harness();
      await sweepReconciliationCatchups(deps);
      // The prefixed knob is the documented one: a backlog of 6 is over a
      // threshold of 5, so the row is created and the catch-up claimed.
      expect(offered).toEqual([repositoryId]);
      expect(await catchupStates(repositoryId)).toEqual([{ state: "in_flight" }]);
    } finally {
      if (originalPrefixed === undefined) delete process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG; else process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG = originalPrefixed;
      if (originalUnprefixed === undefined) delete process.env.RECONCILIATION_DIFF_ONLY_BACKLOG; else process.env.RECONCILIATION_DIFF_ONLY_BACKLOG = originalUnprefixed;
    }
  });

  it("ends an in-flight catch-up whose job was re-queued as a follow-up, and waits while the job is running or queued", async () => {
    const sponsorId = await insertSponsor();
    const first = await insertRepository(sponsorId); const second = await insertRepository(sponsorId);
    await storeSize(first, 3); await storeSize(second, 9);
    const h = harness();

    await sweepReconciliationCatchups(h.deps);
    expect(h.offered).toEqual([first]);

    // The fold is mid-run: a lease holds its job RUNNING, so the tick waits.
    await sql`insert into repository_reconciliation_jobs
      (repository_id, reason, state, lease_token, lease_expires_at)
      values (${first}, 'SWEEP', 'RUNNING', gen_random_uuid(), now() + interval '5 minutes')`;
    await sweepReconciliationCatchups(h.deps);
    expect(h.offered).toEqual([first]);

    // The fold returned the job to the queue as a SWEEP re-run: still waiting.
    await sql`update repository_reconciliation_jobs
      set state = 'PENDING', lease_token = null, lease_expires_at = null
      where repository_id = ${first}`;
    await sweepReconciliationCatchups(h.deps);
    expect(h.offered).toEqual([first]);

    // A delivery is folded while the pass is held, which the job still owes: still waiting.
    await sql`update repository_reconciliation_jobs set reason = 'WEBHOOK', sweep_held_until = now() + interval '1 hour' where repository_id = ${first}`;
    await sweepReconciliationCatchups(h.deps);
    expect(h.offered).toEqual([first]);

    // The finished SWEEP fold re-queued the job as a follow-up (WEBHOOK): the
    // catch-up is completed and only then does the sponsor's next one start.
    await sql`update repository_reconciliation_jobs set sweep_held_until = null where repository_id = ${first}`;
    await sweepReconciliationCatchups(h.deps);
    expect(h.offered).toEqual([first, second]);
    expect(await catchupStates(first)).toEqual([{ state: "completed" }]);
  });

  it.each([false, true])("ends a catch-up whose fold outlived the lease renewal cap unless a newer sweep arrived mid-fold (newer sweep: %s)", async (newerSweep) => {
    const sponsorId = await insertSponsor();
    const [first, second] = [await insertRepository(sponsorId), await insertRepository(sponsorId)];
    await storeSize(first, 5); await storeSize(second, 6);
    const h = harness();
    h.deps.enqueue = productionEnqueue(h.offered);
    await sweepReconciliationCatchups(h.deps);
    await sql`update repository_reconciliation_jobs set sweep_generation = 7 where repository_id = ${first}`; // distinct from the row's rederivation generation
    const jobs = new PostgresFoldStore(sql);
    const { finishFold, folding } = await foldPastLeaseCap(jobs);
    if (newerSweep) await jobs.enqueueReconciliationJob(first, "SWEEP");
    finishFold();
    expect(await folding).toBe("LEASE_LOST");

    await sweepReconciliationCatchups(h.deps);
    expect(await sql`select repository_id::text as repository_id, reason from repository_reconciliation_jobs order by reason`)
      .toEqual(newerSweep ? [{ repository_id: first, reason: "SWEEP" }] : [{ repository_id: second, reason: "SWEEP" }, { repository_id: first, reason: "WEBHOOK" }]);
    expect(await sql`select repository_id::text as repository_id, state from reconciliation_sweep_catchups order by state`).toEqual(newerSweep
      ? [{ repository_id: first, state: "in_flight" }, { repository_id: second, state: "pending" }]
      : [{ repository_id: first, state: "completed" }, { repository_id: second, state: "in_flight" }]);
  });

  const held = { skipped: true, sweepHeldUntil: new Date(Date.now() + 90 * 60_000) };
  // A held fold leaves the catch-up in flight; a completed one consumes its captured sweep, so the catch-up ends.
  it.each([{ fold: "held", result: held, catchup: "in_flight" }, { fold: "completed", result: undefined, catchup: "completed" }])(
    "gives back the attempt of a fold $fold after losing its lease, so a later thrown error is retried", async ({ result, catchup }) => {
    const sponsorId = await insertSponsor();
    const [first, second] = [await insertRepository(sponsorId), await insertRepository(sponsorId)];
    await storeSize(first, 5); await storeSize(second, 6);
    const h = harness();
    h.deps.enqueue = productionEnqueue(h.offered);
    await sweepReconciliationCatchups(h.deps);
    const jobs = new PostgresFoldStore(sql);
    const job = async () => (await sql<{ attempt_count: number; run_after: Date }[]>`
      select attempt_count, run_after from repository_reconciliation_jobs where repository_id = ${first}`)[0];
    const makeDue = () => sql`update repository_reconciliation_jobs set run_after = now() - interval '1 second' where repository_id = ${first}`;
    // A released job of the second repository at the count each stale claim leaves: no refund may reach it.
    await sql`insert into repository_reconciliation_jobs (repository_id, reason, attempt_count, run_after) values (${second}, 'WEBHOOK', 1, now() + interval '1 hour')`;

    // Control: a hold that keeps its lease gives its attempt back.
    expect(await runNextReconciliationJob({ store: jobs, scheduleLeaseRenewal: () => () => {}, reconcile: async () => held })).toBe("BUDGET_HELD");
    expect((await job()).attempt_count).toBe(0);
    // One pass per retry delay: each fold ends after a same-store reclaim
    // deferred itself, and the deferral is made due by hand.
    for (const pass of RECONCILIATION_RETRY_DELAYS_MS.keys()) {
      await makeDue();
      const { finishFold, folding } = await foldPastLeaseCap(jobs, result);
      finishFold();
      expect(await folding).toBe("LEASE_LOST");
      expect((await job()).attempt_count, `attempt_count at rest after pass ${pass + 1}`).toBe(0);
    }

    await makeDue();
    const failedAt = new Date();
    expect(await runNextReconciliationJob({ store: jobs, now: () => failedAt, scheduleLeaseRenewal: () => () => {}, onFailure: () => {},
      reconcile: async () => { throw new Error("upstream 502"); } })).toBe("RETRY_SCHEDULED");
    expect(await job()).toEqual({ attempt_count: 1, run_after: new Date(failedAt.getTime() + RECONCILIATION_RETRY_DELAYS_MS[0]) });
    expect((await sql`select attempt_count from repository_reconciliation_jobs where repository_id = ${second}`)[0].attempt_count, "bystander").toBe(1);
    await sweepReconciliationCatchups(h.deps);
    expect(await catchupStates(first)).toEqual([{ state: catchup }]);
  });

  it("serializes two concurrent advances per sponsor: the second blocks on the sponsor's own row", async () => {
    const sponsorId = await insertSponsor();
    const [lowerId, higherId] = [randomUUID(), randomUUID()].sort();
    const first = await insertRepository(sponsorId, lowerId); const second = await insertRepository(sponsorId, higherId);
    await storeSize(first, 6); await storeSize(second, 6);
    const store = new PostgresSweepCatchupStore(sql);
    const enqueued: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });

    // The first advance claims the smallest catch-up; its enqueue inserts the
    // job on the claim's transaction and then parks on the gate, holding the
    // transaction — and every lock it took — open.
    const advanceA = store.advance({
      sponsorId,
      activeRepositoryIds: [first, second],
      requeueRepositoryIds: [],
      now: at,
      enqueue: async (repositoryId, transaction) => {
        enqueued.push(repositoryId);
        await new PostgresReconciliationJobStore(transaction as unknown as Sql)
          .enqueueReconciliationJob(repositoryId, "SWEEP");
        await gate;
      },
    });
    await vi.waitFor(() => expect(enqueued).toEqual([first]), 30_000);

    // The second advance starts while the first's transaction is open. The
    // sponsor's row is the first thing it locks, so the wait it lands in names
    // the serialization: the sponsor's row itself, not the claimed catch-up's.
    const advanceB = store.advance({
      sponsorId,
      activeRepositoryIds: [first, second],
      requeueRepositoryIds: [],
      now: at,
      enqueue: async (repositoryId) => { enqueued.push(repositoryId); },
    });
    let waitsOnSponsor = false;
    try {
      for (let poll = 0; poll < 600 && !waitsOnSponsor; poll += 1) {
        const rows = await sql<{ query: string }[]>`
          select activity.query as query
          from pg_stat_activity as activity
          join pg_locks as lock on lock.pid = activity.pid and not lock.granted
          where activity.wait_event_type = 'Lock'
            and activity.query like '%select from users where id = %for update%'
            and activity.pid <> pg_backend_pid()`;
        if (rows.length > 0) { waitsOnSponsor = true; break; }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(waitsOnSponsor).toBe(true);
    } finally {
      // The first advance parks on the gate with its transaction open; release
      // it even when the wait observation fails, or teardown hangs on the
      // connection it holds.
      release();
    }
    await advanceA;
    await advanceB;
    // The first catch-up is still in flight with its queued job, and the
    // second advance waited for it instead of claiming the next repository.
    expect(enqueued).toEqual([first]);
    expect(await sql`select repository_id::text as repository_id, state
      from reconciliation_sweep_catchups order by repository_id`).toEqual([
        { repository_id: first, state: "in_flight" },
        { repository_id: second, state: "pending" },
      ]);
  }, 30_000);

  it("pins the catch-up table shape: check constraint, timestamps and repository cascade", async () => {
    const sponsorId = await insertSponsor();
    const repositoryId = await insertRepository(sponsorId);

    await expect(sql`insert into reconciliation_sweep_catchups (repository_id, sponsor_id, state)
      values (${repositoryId}, ${sponsorId}, 'queued')`).rejects.toThrow();

    await sql`insert into reconciliation_sweep_catchups (repository_id, sponsor_id) values (${repositoryId}, ${sponsorId})`;
    const [row] = await sql<{ state: string; created_at: Date; updated_at: Date }[]>`
      select state, created_at, updated_at from reconciliation_sweep_catchups where repository_id = ${repositoryId}`;
    expect(row.state).toBe("pending");
    expect(Number.isFinite(row.created_at.getTime())).toBe(true);
    expect(Number.isFinite(row.updated_at.getTime())).toBe(true);

    await sql`delete from registered_repositories where id = ${repositoryId}`;
    expect(await sql`select 1 from reconciliation_sweep_catchups`).toEqual([]);
  });
});
