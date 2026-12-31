import { getSql } from "@/lib/db/client";
import type { SqlClient } from "@/lib/db/types";
import { mustRecuse } from "@/lib/moderation/roles";
import type {
  OpenSettlementOverrideRequest,
  SelfWorkCalibrationOverrideEvidence,
  SettlementOverrideDecisionInput,
  SettlementOverrideEvidence,
  SettlementOverrideRequest,
  SettlementOverrideState,
  SettlementOverrideStore,
  SettlementOverrideStoreResult,
  SettlementOverrideTarget,
} from "@/lib/overrides/service";

type RequestRow = {
  id: string;
  issue_id: string;
  requester_id: string;
  reason: string;
  state: SettlementOverrideState;
  settled_points: number | string | null;
  decided_by_id: string | null;
  decision_reason: string | null;
  created_at: string | Date;
  decided_at: string | Date | null;
};

type OpenRequestRow = RequestRow & {
  requester_login: string;
  repository_name: string;
  issue_number: number | string;
  issue_title: string;
  issue_url: string;
  settlement_id: string | null;
  settlement_status: "SETTLED" | "UNSETTLED" | "UNCLAIMED" | "DONATED" | null;
  opening_comparison_points: number | string | null;
  settled_label: string | null;
  settlement_settled_points: number | string | null;
  review_rounds: number | string | null;
  credits: number | string | null;
  pull_request_number: number | string | null;
  pull_request_title: string | null;
  pull_request_url: string | null;
  calibration_id: string | null;
  calibration_owner_login: string | null;
  calibration_opening_comparison_points: number | string | null;
  calibration_actual_points: number | string | null;
  calibration_pull_request_number: number | string | null;
  calibration_pull_request_title: string | null;
  calibration_pull_request_url: string | null;
};

/**
 * Reads and writes settlement correction requests.
 *
 * Every authorization here is a database read rather than a claim carried in
 * from the caller: a request may only be raised by the account the settlement
 * names as creditor or debtor, or by the account a self-work calibration
 * belongs to, and a row's requests are only listed for those same accounts.
 */
export class PostgresSettlementOverrideStore implements SettlementOverrideStore {
  private readonly sql: SqlClient;

  public constructor(sql: SqlClient = getSql()) {
    this.sql = sql;
  }

  public async createRequest(input: {
    requesterId: string;
    target: SettlementOverrideTarget;
    reason: string;
  }): Promise<SettlementOverrideStoreResult<SettlementOverrideRequest>> {
    const issue = await this.authorizedIssue(input.target, input.requesterId);
    if (issue.kind !== "ok") {
      return issue;
    }

    try {
      const rows = await this.sql<RequestRow[]>`
        insert into settlement_override_requests (issue_id, requester_id, reason)
        select ${issue.value}, ${input.requesterId}, ${input.reason}
        where not exists (
          select 1
          from settlement_override_requests
          where issue_id = ${issue.value} and state = 'OPEN'
        )
        returning
          id, issue_id, requester_id, reason, state::text as state, settled_points,
          decided_by_id, decision_reason, created_at, decided_at
      `;
      const row = rows[0];
      return row === undefined ? { kind: "conflict" } : { kind: "ok", value: toRequest(row) };
    } catch (error) {
      // Two requests raised at once both pass the guard above; the partial
      // unique index is what actually holds the one-open-request rule, so its
      // violation is the same conflict rather than an unexplained failure.
      if (isUniqueViolation(error)) {
        return { kind: "conflict" };
      }
      throw error;
    }
  }

  public async listOpenRequests(): Promise<OpenSettlementOverrideRequest[]> {
    const rows = await this.sql<OpenRequestRow[]>`
      select
        requests.id, requests.issue_id, requests.requester_id, requests.reason,
        requests.state::text as state, requests.settled_points, requests.decided_by_id,
        requests.decision_reason, requests.created_at, requests.decided_at,
        requesters.github_login as requester_login,
        repositories.owner_name as repository_name,
        issues.issue_number, issues.title as issue_title, issues.url as issue_url,
        settlements.id as settlement_id,
        settlements.status::text as settlement_status,
        settlements.opening_comparison_points,
        issues.settled_label,
        settlements.settled_points as settlement_settled_points,
        settlements.review_rounds,
        settlements.credits,
        pull_requests.pull_request_number,
        pull_requests.title as pull_request_title,
        pull_requests.url as pull_request_url,
        calibrations.id as calibration_id,
        calibration_owners.github_login as calibration_owner_login,
        calibrations.opening_comparison_points as calibration_opening_comparison_points,
        calibrations.actual_points as calibration_actual_points,
        calibration_pull_requests.pull_request_number as calibration_pull_request_number,
        calibration_pull_requests.title as calibration_pull_request_title,
        calibration_pull_requests.url as calibration_pull_request_url
      from settlement_override_requests as requests
      join users as requesters on requesters.id = requests.requester_id
      join issues on issues.id = requests.issue_id
      join registered_repositories as repositories on repositories.id = issues.repository_id
      left join settlements on settlements.issue_id = requests.issue_id
      left join pull_requests on pull_requests.id = settlements.pull_request_id
      left join self_work_calibrations as calibrations on calibrations.issue_id = requests.issue_id
      left join users as calibration_owners on calibration_owners.id = calibrations.user_id
      left join pull_requests as calibration_pull_requests
        on calibration_pull_requests.id = calibrations.pull_request_id
      where requests.state = 'OPEN'
      order by requests.created_at asc, requests.id asc
    `;
    return rows.map((row) => ({
      id: row.id,
      reason: row.reason,
      requestedAt: toIso(row.created_at),
      requesterLogin: row.requester_login,
      repositoryName: row.repository_name,
      issueNumber: toInteger(row.issue_number),
      issueTitle: row.issue_title,
      issueUrl: row.issue_url,
      settlement: toEvidence(row),
      calibration: toCalibrationEvidence(row),
    }));
  }

  public async listRequestsForSettlement(
    settlementId: string,
    viewerId: string,
  ): Promise<SettlementOverrideRequest[]> {
    const rows = await this.sql<RequestRow[]>`
      select
        requests.id, requests.issue_id, requests.requester_id, requests.reason,
        requests.state::text as state, requests.settled_points, requests.decided_by_id,
        requests.decision_reason, requests.created_at, requests.decided_at
      from settlement_override_requests as requests
      join settlements on settlements.issue_id = requests.issue_id
      where settlements.id = ${settlementId}
        and (settlements.creditor_id = ${viewerId} or settlements.debtor_id = ${viewerId})
      order by requests.created_at desc, requests.id desc
    `;
    return rows.map(toRequest);
  }

  public async listRequestsForCalibration(
    calibrationId: string,
    viewerId: string,
  ): Promise<SettlementOverrideRequest[]> {
    const rows = await this.sql<RequestRow[]>`
      select
        requests.id, requests.issue_id, requests.requester_id, requests.reason,
        requests.state::text as state, requests.settled_points, requests.decided_by_id,
        requests.decision_reason, requests.created_at, requests.decided_at
      from settlement_override_requests as requests
      join self_work_calibrations as calibrations on calibrations.issue_id = requests.issue_id
      where calibrations.id = ${calibrationId}
        and calibrations.user_id = ${viewerId}
      order by requests.created_at desc, requests.id desc
    `;
    return rows.map(toRequest);
  }

  public async decideRequest(
    input: { actorId: string; requestId: string } & SettlementOverrideDecisionInput,
  ): Promise<SettlementOverrideStoreResult<SettlementOverrideRequest>> {
    const settledPoints = input.decision === "GRANT" ? input.settledPoints : null;
    const state: SettlementOverrideState = input.decision === "GRANT" ? "GRANTED" : "DECLINED";
    // The grant and the materialization it owes belong to one atomic unit: a
    // decision that flips a request to GRANTED but never reaches the queue
    // leaves the settlement at its old points until unrelated traffic or the
    // sweep happens to converge it, while the UI already reports the corrected
    // figure. The queue already carries pending, follow-up and retry semantics,
    // and the materializer already applies granted overrides on every run, so
    // the grant's only missing link is this enqueue — scheduled in the same
    // transaction as the decision, never apart from it.
    return this.sql.begin(async (transaction) => {
      const [parties] = await transaction<{ ids: (string | null)[] }[]>`
        select array[requests.requester_id, repositories.sponsor_id, settlements.creditor_id, calibrations.user_id] as ids
        from settlement_override_requests as requests
        join issues on issues.id = requests.issue_id
        join registered_repositories as repositories on repositories.id = issues.repository_id
        left join settlements on settlements.issue_id = issues.id
        left join self_work_calibrations as calibrations on calibrations.issue_id = issues.id
        where requests.id = ${input.requestId} and requests.state = 'OPEN'
      `;
      if (await mustRecuse(transaction, input.actorId, parties?.ids ?? [])) return { kind: "forbidden_party" };
      const rows = await transaction<RequestRow[]>`
        update settlement_override_requests
        set state = ${state}::settlement_override_state,
            settled_points = ${settledPoints},
            decided_by_id = ${input.actorId},
            decision_reason = ${input.reason},
            decided_at = now()
        where id = ${input.requestId} and state = 'OPEN'
        returning
          id, issue_id, requester_id, reason, state::text as state, settled_points,
          decided_by_id, decision_reason, created_at, decided_at
      `;
      const row = rows[0];
      if (row !== undefined && input.decision === "GRANT") {
        // The request is keyed on the issue, and the issue names the repository
        // whose ledger needs folding; one statement resolves it and upserts the
        // repository's single queue row. The arms are the shared enqueue policy
        // (see PostgresFoldStore.reconciliationJobConflictUpdate): a RUNNING
        // job keeps its lease and records the follow-up instead, a FAILED job
        // is revived due now with its attempts reset. `reason` is left as first
        // recorded. The select-based insert enqueues nothing if the issue has
        // meanwhile been deleted out from under the request by unregistration.
        await transaction`
          insert into repository_reconciliation_jobs (repository_id, reason)
          select repository_id, 'OVERRIDE' from issues where id = ${row.issue_id}
          on conflict (repository_id) do update set
            state = case when repository_reconciliation_jobs.state = 'RUNNING' then 'RUNNING' else 'PENDING' end::repository_reconciliation_job_state,
                follow_up_requested = case when repository_reconciliation_jobs.state = 'RUNNING' then true else repository_reconciliation_jobs.follow_up_requested end,
                attempt_count = case when repository_reconciliation_jobs.state = 'FAILED' then 0 else repository_reconciliation_jobs.attempt_count end,
                run_after = case when repository_reconciliation_jobs.state = 'FAILED' then now() else repository_reconciliation_jobs.run_after end
        `;
      }
      if (row !== undefined) {
        return { kind: "ok", value: toRequest(row) };
      }

      const [existing] = await transaction<{ id: string }[]>`
        select id from settlement_override_requests where id = ${input.requestId} limit 1
      `;
      return existing === undefined ? { kind: "not_found" } : { kind: "conflict" };
    }) as Promise<SettlementOverrideStoreResult<SettlementOverrideRequest>>;
  }

  /**
   * Resolves the issue behind the named row, refusing a requester the row does
   * not belong to. Both branches end at an issue identifier because the request
   * is keyed on the issue: the settlement and the calibration are the two ways
   * one issue's priced outcome is materialized, and either can be rebuilt away.
   */
  private async authorizedIssue(
    target: SettlementOverrideTarget,
    requesterId: string,
  ): Promise<SettlementOverrideStoreResult<string>> {
    if (target.kind === "settlement") {
      const [settlement] = await this.sql<{ issue_id: string; creditor_id: string | null; debtor_id: string }[]>`
        select issue_id, creditor_id, debtor_id
        from settlements
        where id = ${target.settlementId}
        limit 1
      `;
      if (settlement === undefined) {
        return { kind: "not_found" };
      }
      if (settlement.creditor_id !== requesterId && settlement.debtor_id !== requesterId) {
        return { kind: "forbidden" };
      }
      return { kind: "ok", value: settlement.issue_id };
    }

    const [calibration] = await this.sql<{ issue_id: string; user_id: string }[]>`
      select issue_id, user_id
      from self_work_calibrations
      where id = ${target.calibrationId}
      limit 1
    `;
    if (calibration === undefined) {
      return { kind: "not_found" };
    }
    if (calibration.user_id !== requesterId) {
      return { kind: "forbidden" };
    }
    return { kind: "ok", value: calibration.issue_id };
  }
}

function toRequest(row: RequestRow): SettlementOverrideRequest {
  return {
    id: row.id,
    issueId: row.issue_id,
    requesterId: row.requester_id,
    reason: row.reason,
    state: row.state,
    settledPoints: row.settled_points === null ? null : toInteger(row.settled_points),
    decidedById: row.decided_by_id,
    decisionReason: row.decision_reason,
    createdAt: toIso(row.created_at),
    decidedAt: row.decided_at === null ? null : toIso(row.decided_at),
  };
}

function toEvidence(row: OpenRequestRow): SettlementOverrideEvidence | null {
  if (
    row.settlement_id === null ||
    row.settlement_status === null ||
    row.opening_comparison_points === null ||
    row.review_rounds === null ||
    row.credits === null ||
    row.pull_request_number === null ||
    row.pull_request_title === null ||
    row.pull_request_url === null
  ) {
    return null;
  }
  return {
    settlementId: row.settlement_id,
    status: row.settlement_status,
    openingComparisonPoints: toInteger(row.opening_comparison_points),
    settledLabel: row.settled_label,
    settledPoints: row.settlement_settled_points === null ? null : toInteger(row.settlement_settled_points),
    reviewRounds: toInteger(row.review_rounds),
    credits: toInteger(row.credits),
    pullRequestNumber: toInteger(row.pull_request_number),
    pullRequestTitle: row.pull_request_title,
    pullRequestUrl: row.pull_request_url,
  };
}

/**
 * The calibration evidence, or null when the issue was not self-worked.
 *
 * `actual_points` and the issue's settled label are read separately because a
 * calibration is recorded even when the closure's settled evidence was
 * rejected: the figures are then absent, but the row a correction names is not.
 */
function toCalibrationEvidence(row: OpenRequestRow): SelfWorkCalibrationOverrideEvidence | null {
  if (
    row.calibration_id === null ||
    row.calibration_owner_login === null ||
    row.calibration_opening_comparison_points === null ||
    row.calibration_pull_request_number === null ||
    row.calibration_pull_request_title === null ||
    row.calibration_pull_request_url === null
  ) {
    return null;
  }
  return {
    calibrationId: row.calibration_id,
    ownerLogin: row.calibration_owner_login,
    openingComparisonPoints: toInteger(row.calibration_opening_comparison_points),
    actualLabel: row.settled_label,
    actualPoints: row.calibration_actual_points === null ? null : toInteger(row.calibration_actual_points),
    pullRequestNumber: toInteger(row.calibration_pull_request_number),
    pullRequestTitle: row.calibration_pull_request_title,
    pullRequestUrl: row.calibration_pull_request_url,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "23505";
}

function toInteger(value: number | string): number {
  const parsed = typeof value === "number" ? value : Number.parseInt(value, 10);
  if (!Number.isInteger(parsed)) {
    throw new Error("A settlement override record carried a non-integer value.");
  }
  return parsed;
}

function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}
