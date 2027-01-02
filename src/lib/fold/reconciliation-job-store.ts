import { randomUUID } from "node:crypto";
import type { SqlClient, TransactionClient } from "@/lib/db/types";
import type {
  ClaimedReconciliationJob,
  ReconciliationJobReason,
} from "@/lib/fold/reconciliation-jobs";
import { RECONCILIATION_LEASE_MS } from "@/lib/fold/reconciliation-worker";
import type { GitHubWebhookDelivery } from "@/lib/github/webhook-schema";

type ReconciliationJobLeaseRow = {
  id: string;
  repository_id: string;
  reason: ReconciliationJobReason;
  attempt_count: number;
  lease_token: string;
  rederivation_requested_at: Date | null;
  rederivation_generation: string;
  claimed_sweep_generation: string | null;
};

/** Gives a lost lease's attempt back while the row is released at the count that claim left. */
async function refundLostLeaseAttempt(sql: SqlClient | TransactionClient, jobId: string, attemptCount: number): Promise<void> {
  // shortcut: also refunds a count reset and climbed back; key on a claim generation if it bites.
  await sql`update repository_reconciliation_jobs set attempt_count = attempt_count - 1
    where id = ${jobId} and state <> ${"RUNNING"} and attempt_count = ${attemptCount}`;
}

/** Queues the repository's run on the caller's connection, so it commits with the caller's transaction. */
export async function enqueueReconciliationJob(sql: SqlClient | TransactionClient, repositoryId: string, reason: ReconciliationJobReason): Promise<void> {
  // A repository owns exactly one row, so a burst of events collapses onto it
  // rather than queueing one fold per event. A job that is merely backing off
  // keeps its `run_after`, which is what stops a webhook storm from walking a
  // failing repository's backoff forward and hammering GitHub past it; a FAILED job is revived as due now with its attempts
  // reset, which is what makes the sweep an autonomous repair path, and
  // `last_failure_at` survives that revival as the visible evidence that this
  // repository has been failing. An event arriving mid-fold leaves the RUNNING
  // job alone and records `follow_up_requested` instead, because the fold in
  // flight may have read GitHub before the event happened. The update never
  // touches the lease columns. A sweep upgrades the reason so the queued
  // job can repair a missing cache; later events preserve that authority.
  // The state arm needs its cast: a `case` of bare literals is text, which
  // will not assign to an enum column.
  await sql`
    insert into repository_reconciliation_jobs (repository_id, reason)
    values (${repositoryId}, ${reason})
    on conflict (repository_id) do update
    set ${reconciliationJobConflictUpdate(sql)}
  `;
}

/**
 * Shared lifecycle policy for ordinary events and explicit re-derivation requests. A delivery that meets a full pass
 * held for its request budget is folded now; `sweep_held_until` keeps the pass owed.
 */
function reconciliationJobConflictUpdate(sql: SqlClient | TransactionClient) {
  const foldsBeforeHeldPass = sql`repository_reconciliation_jobs.state = 'PENDING' and repository_reconciliation_jobs.sweep_held_until > now()
    and repository_reconciliation_jobs.reason in ('SWEEP', 'REDERIVATION') and excluded.reason in ('WEBHOOK', 'OVERRIDE')`;
  return sql`
    sweep_generation = repository_reconciliation_jobs.sweep_generation + case when excluded.reason = 'SWEEP' then 1 else 0 end,
    reason = case when excluded.reason = 'SWEEP' and repository_reconciliation_jobs.sweep_held_until is null or ${foldsBeforeHeldPass}
      then excluded.reason else repository_reconciliation_jobs.reason end,
    state = case when repository_reconciliation_jobs.state = 'RUNNING' then 'RUNNING' else 'PENDING' end::repository_reconciliation_job_state,
        follow_up_requested = case when repository_reconciliation_jobs.state = 'RUNNING' then true else repository_reconciliation_jobs.follow_up_requested end,
        attempt_count = case when repository_reconciliation_jobs.state = 'FAILED' then 0 else repository_reconciliation_jobs.attempt_count end,
        run_after = case when repository_reconciliation_jobs.state = 'FAILED' or ${foldsBeforeHeldPass}
          then now() else repository_reconciliation_jobs.run_after end
  `;
}

/**
 * Makes the sponsor's failed and backing-off jobs on one forge due now, once a credential replaced
 * the one those runs may have failed for. `instanceUrl` is null for GitHub.
 */
export async function restartFailedReconciliationJobs(
  sql: SqlClient | TransactionClient,
  { sponsorId, provider, instanceUrl }: { sponsorId: string; provider: string; instanceUrl: string | null },
): Promise<void> {
  await sql`
    update repository_reconciliation_jobs as jobs
    set state = 'PENDING', attempt_count = 0, run_after = now()
    from registered_repositories as repositories
    where repositories.id = jobs.repository_id and repositories.active
      and repositories.sponsor_id = ${sponsorId} and repositories.provider = ${provider}
      and repositories.instance_url is not distinct from ${instanceUrl}
      and jobs.state <> 'RUNNING' and jobs.last_failure_at is not null
  `;
}

export class PostgresReconciliationJobStore {
  private readonly sql: SqlClient;

  public constructor(sql: SqlClient) {
    this.sql = sql;
  }

  public async enqueueReconciliationJob(
    repositoryId: string,
    reason: ReconciliationJobReason,
  ): Promise<void> {
    await enqueueReconciliationJob(this.sql, repositoryId, reason);
  }

  public async enqueueWebhookReconciliation(repositoryId: string, delivery: GitHubWebhookDelivery): Promise<void> {
    await this.sql.begin(async (transaction) => {
      const [repository] = await transaction`select id from registered_repositories
        where id = ${repositoryId} and coalesce(forge_project_id, github_repository_id) = ${delivery.repositoryGitHubId}`;
      if (repository === undefined) throw new Error("Webhook repository identity did not match.");
      const subject = delivery.subject;
      await transaction`insert into repository_reconciliation_dirty_subjects
        (repository_id, kind, github_subject_id, subject_number)
        values (${repositoryId}, ${subject.kind}, ${subject.id}, ${subject.number})
        on conflict (repository_id, kind, github_subject_id) do update
        set subject_number = excluded.subject_number, generation = excluded.generation`;
      await transaction`insert into repository_reconciliation_jobs (repository_id, reason)
        values (${repositoryId}, 'WEBHOOK') on conflict (repository_id) do update
        set ${reconciliationJobConflictUpdate(transaction)}`;
    });
  }

  public async requestRepositoryRederivation(repositoryId: string, at: Date): Promise<void> {
    // The generation names each request even when its informational timestamp
    // is equal to or earlier than an existing request's.
    await this.sql`
      insert into repository_reconciliation_jobs (repository_id, reason, rederivation_requested_at, rederivation_generation)
      values (${repositoryId}, 'REDERIVATION', ${at}, 1)
      on conflict (repository_id) do update
      set ${reconciliationJobConflictUpdate(this.sql)},
          rederivation_requested_at = greatest(coalesce(repository_reconciliation_jobs.rederivation_requested_at, ${at}), ${at}),
          rederivation_generation = repository_reconciliation_jobs.rederivation_generation + 1
    `;
  }

  public async claimNextReconciliationJob(): Promise<ClaimedReconciliationJob | null> {
    const leaseToken = randomUUID();
    // The claim increments `attempt_count` so that a worker which dies mid-fold
    // still burns an attempt and the reclaim path cannot loop forever. Nothing
    // further is needed to keep two workers off one repository: a repository owns
    // one row, so a repository already being folded has no second row to claim.
    const rows = await this.sql<ReconciliationJobLeaseRow[]>`
      with due as (
        select job.id
        from repository_reconciliation_jobs as job
        where (
            (job.state = ${"PENDING"} and job.run_after <= now())
            or (job.state = ${"RUNNING"} and job.lease_expires_at <= now())
            -- A NULL duration identifies the current lease as an old build's,
            -- including after a rollback or mixed-version takeover. Claims bind
            -- their marker to the lease token; releases clear it, and the database
            -- clears an inherited marker when an old writer changes that token.
            or (job.state = ${"RUNNING"} and job.lease_duration_ms is null)
          )
        order by job.run_after, job.created_at
        limit 1
        for update skip locked
      )
      update repository_reconciliation_jobs
      set reason = case when sweep_held_until <= now() then 'SWEEP' else reason end,
          claimed_sweep_generation = case when reason = 'SWEEP' or sweep_held_until <= now() then sweep_generation else null end,
          sweep_held_until = case when reason in ('SWEEP', 'REDERIVATION') or sweep_held_until <= now() then null else sweep_held_until end,
          state = ${"RUNNING"},
          lease_token = ${leaseToken},
          lease_duration_ms = ${RECONCILIATION_LEASE_MS},
          lease_duration_token = ${leaseToken},
          lease_expires_at = now() + make_interval(secs => ${RECONCILIATION_LEASE_MS / 1000}),
          attempt_count = repository_reconciliation_jobs.attempt_count + 1
      from due
      where repository_reconciliation_jobs.id = due.id
      returning
        repository_reconciliation_jobs.id::text as id,
        repository_reconciliation_jobs.repository_id::text as repository_id,
        repository_reconciliation_jobs.reason,
        repository_reconciliation_jobs.attempt_count,
        repository_reconciliation_jobs.lease_token::text as lease_token,
        repository_reconciliation_jobs.rederivation_requested_at,
        repository_reconciliation_jobs.rederivation_generation,
        repository_reconciliation_jobs.claimed_sweep_generation
    `;
    const [row] = rows;
    return row === undefined
      ? null
      : {
          id: row.id,
          repositoryId: row.repository_id,
          reason: row.reason,
          attemptCount: row.attempt_count,
          leaseToken: row.lease_token,
          rederivationRequestedAt: row.rederivation_requested_at,
          rederivationGeneration: Number(row.rederivation_generation),
          sweepGeneration: row.claimed_sweep_generation === null ? null : Number(row.claimed_sweep_generation),
        };
  }

  public async renewReconciliationJobLease(jobId: string, leaseToken: string, renewalDeadline: Date): Promise<boolean> {
    // State is deliberate defence in depth: the lease check makes non-RUNNING
    // tokens null, so removing only the state predicate is unobservable under
    // the current schema; the token equality already excludes those rows.
    const rows = await this.sql<{ id: string }[]>`
      update repository_reconciliation_jobs
      set lease_expires_at = now() + make_interval(secs => ${RECONCILIATION_LEASE_MS / 1000})
      where id = ${jobId}
        and state = ${"RUNNING"}
        and lease_token = ${leaseToken}
        and now() < ${renewalDeadline}
      returning id
    `;
    return rows.length === 1;
  }

  public async completeReconciliationJob(
    jobId: string,
    leaseToken: string,
    rederivationGeneration: number,
    sweepGeneration: number | null,
    attemptCount: number,
  ): Promise<boolean> {
    // An event that arrived during the fold may not be reflected in it, so a job
    // that took a follow-up becomes a fresh PENDING job instead of disappearing.
    // The row is locked for the decision so that an enqueue cannot set the flag
    // between reading it and acting on it, which would drop that event silently.
    // Consume only this lease's sweep generation; a newer sweep stays armed.
    // Compare request generations under that same lock; timestamps are only
    // informational. Uncaptured work must survive both update and delete paths.
    return this.sql.begin(async (transaction) => {
      const [row] = await transaction<{ follow_up_requested: boolean; request_matches: boolean; pass_owed: boolean }[]>`
        select follow_up_requested, sweep_held_until is not null as pass_owed,
               rederivation_generation = ${rederivationGeneration} as request_matches
        from repository_reconciliation_jobs
        where id = ${jobId}
          and state = ${"RUNNING"}
          and lease_token = ${leaseToken}
        for update
      `;
      if (row === undefined) {
        // The lease was lost but the fold finished: consume the sweep it captured
        // unless a newer one arrived, so a catch-up can end.
        if (sweepGeneration !== null) {
          await transaction`update repository_reconciliation_jobs set reason = 'WEBHOOK', sweep_held_until = null
            where id = ${jobId} and (reason = 'SWEEP' or sweep_held_until is not null) and sweep_generation = ${sweepGeneration}`;
        }
        await refundLostLeaseAttempt(transaction, jobId, attemptCount);
        return false;
      }
      const followUp = row.follow_up_requested || !row.request_matches;
      if (followUp || row.pass_owed) {
        await transaction`
          update repository_reconciliation_jobs
          set reason = case when not ${followUp} then 'SWEEP'
                when reason = 'SWEEP' and claimed_sweep_generation = sweep_generation then 'WEBHOOK' else reason end,
              state = ${"PENDING"},
              attempt_count = 0,
              run_after = case when ${followUp} then now() else sweep_held_until end,
              last_failure_at = null,
              follow_up_requested = false,
              rederivation_requested_at = case when ${row.request_matches && !row.pass_owed} then null else rederivation_requested_at end,
              claimed_sweep_generation = null,
              lease_token = null,
              lease_duration_ms = null,
              lease_expires_at = null
          where id = ${jobId}
        `;
        return true;
      }
      await transaction`
        delete from repository_reconciliation_jobs where id = ${jobId}
      `;
      return true;
      // The driver types `begin` as returning its callback's result widened by the
      // transaction's own row type, so the boolean needs saying again here.
    }) as Promise<boolean>;
  }

  public async deferReconciliationJob(
    jobId: string,
    leaseToken: string,
    runAfter: Date,
    attemptCount: number,
    passHeld = false,
  ): Promise<boolean> {
    // A pass held for its request budget lets what arrived before or during it be folded first.
    const foldsFirst = this.sql`${passHeld} and (follow_up_requested or exists (select from repository_reconciliation_dirty_subjects as dirty
      where dirty.repository_id = repository_reconciliation_jobs.repository_id))`;
    // Nothing failed, so a deferral refunds its attempt; after a lost lease, only if released at its count.
    // This path and the two below clear `follow_up_requested`: each returns the
    // row to a state that will be worked again, so a mid-fold event is already
    // accounted for by that future run, and the flag keeps its single meaning —
    // a fold is in flight and an event arrived after it started.
    const rows = await this.sql<{ id: string }[]>`
      update repository_reconciliation_jobs
      set state = ${"PENDING"},
          reason = case when ${foldsFirst} then 'WEBHOOK' else reason end,
          run_after = case when ${foldsFirst} then now() else ${runAfter} end,
          sweep_held_until = case when ${passHeld} then ${runAfter} else sweep_held_until end,
          attempt_count = greatest(attempt_count - 1, 0),
          follow_up_requested = false,
          claimed_sweep_generation = null,
          lease_token = null,
          lease_duration_ms = null,
          lease_expires_at = null
      where id = ${jobId}
        and state = ${"RUNNING"}
        and lease_token = ${leaseToken}
      returning id
    `;
    if (rows.length === 1) return true;
    await refundLostLeaseAttempt(this.sql, jobId, attemptCount);
    return false;
  }

  public async retryReconciliationJob(
    jobId: string,
    leaseToken: string,
    runAfter: Date,
  ): Promise<boolean> {
    const rows = await this.sql<{ id: string }[]>`
      update repository_reconciliation_jobs
      set state = ${"PENDING"},
          run_after = ${runAfter},
          last_failure_at = now(),
          follow_up_requested = false,
          claimed_sweep_generation = null,
          lease_token = null,
          lease_duration_ms = null,
          lease_expires_at = null
      where id = ${jobId}
        and state = ${"RUNNING"}
        and lease_token = ${leaseToken}
      returning id
    `;
    return rows.length === 1;
  }

  public async failReconciliationJob(jobId: string, leaseToken: string): Promise<boolean> {
    const rows = await this.sql<{ id: string }[]>`
      update repository_reconciliation_jobs
      set state = ${"FAILED"},
          last_failure_at = now(),
          follow_up_requested = false,
          claimed_sweep_generation = null,
          lease_token = null,
          lease_duration_ms = null,
          lease_expires_at = null
      where id = ${jobId}
        and state = ${"RUNNING"}
        and lease_token = ${leaseToken}
      returning id
    `;
    return rows.length === 1;
  }
}
