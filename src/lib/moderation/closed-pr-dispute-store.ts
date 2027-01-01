import { resolveDisputeTarget, landedPullRequestNumber } from "@/lib/moderation/closed-pr-dispute-target";
import { resolveLandedCommitAuthor, type CommitAuthorResult } from "@/lib/moderation/closed-pr-dispute-commit";
import { getSql } from "@/lib/db/client";
import type { EnforcementState, SqlClient, TransactionClient } from "@/lib/db/types";
import { disputeComparisons, reviewEvidence, storedPullRequestEvidence } from "@/lib/moderation/closed-pr-dispute-evidence";
import { countReviewRoundsAsOf } from "@/lib/fold/review-rounds";
import { closedPrDisputeDecisionSchema } from "@/lib/moderation/closed-pr-dispute-service";
import type {
  ClosedPrDisputeDecision,
  ClosedPrDisputeDecisionInput,
  ClosedPrDisputeFilingInput,
  ClosedPrDisputeRequest,
  ClosedPrDisputeState,
  ClosedPrDisputeStore,
  ClosedPrDisputeStoreResult,
} from "@/lib/moderation/closed-pr-dispute-service";

type RequestRow = {
  id: string;
  contributor_id: string;
  contributor_login: string;
  repository_name: string;
  pull_request_id: string;
  pull_request_number: number;
  pull_request_url: string;
  issue_id: string;
  issue_number: number;
  issue_url: string;
  landed_pull_request_id: string | null;
  landed_pull_request_number: number | null;
  landed_pull_request_url: string | null;
  landed_commit_url: string | null;
  landed_commit_author_id: string | null;
  landed_commit_author_login: string | null;
  request_reason: string;
  state: ClosedPrDisputeState;
  decision: ClosedPrDisputeDecision | null;
  decided_by: string | null;
  decided_by_sole_moderator: boolean;
  decided_reason: string | null;
  decided_at: string | Date | null;
  moderator_figure: number | null;
  awarded_points: number | null;
  created_at: string | Date;
};

/** The dispute columns every answer carries, with what a reader calls the rows it names. The caller adds the rest. */
function selectRequests(sql: SqlClient | TransactionClient) {
  return sql`
    select disputes.id, disputes.contributor_id, contributors.github_login as contributor_login, repositories.owner_name as repository_name,
      disputes.pull_request_id, closed.pull_request_number, closed.url as pull_request_url,
      disputes.issue_id, issues.issue_number, issues.url as issue_url,
      disputes.landed_pull_request_id, landing.pull_request_number as landed_pull_request_number,
      landing.url as landed_pull_request_url, disputes.landed_commit_url, disputes.landed_commit_author_id,
      landing_authors.github_login as landed_commit_author_login,
      disputes.request_reason, disputes.state, disputes.decision, disputes.decided_by,
      disputes.decided_by_sole_moderator, disputes.decided_reason, disputes.decided_at,
      disputes.moderator_figure, disputes.awarded_points, disputes.created_at
    from closed_pr_dispute_requests as disputes
    join users as contributors on contributors.id = disputes.contributor_id
    left join users as landing_authors on landing_authors.id = disputes.landed_commit_author_id
    join pull_requests as closed on closed.id = disputes.pull_request_id
    join registered_repositories as repositories on repositories.id = closed.repository_id
    join issues on issues.id = disputes.issue_id
    left join pull_requests as landing on landing.id = disputes.landed_pull_request_id
  `;
}

async function readRequest(transaction: TransactionClient, id: string): Promise<ClosedPrDisputeRequest> {
  const [row] = await transaction<RequestRow[]>`${selectRequests(transaction)} where disputes.id = ${id}`;
  if (row === undefined) throw new Error("Closed PR dispute was not readable after its write.");
  return toRequest(row);
}

export class PostgresClosedPrDisputeStore implements ClosedPrDisputeStore {
  private readonly sql: SqlClient;
  private readonly resolveCommitAuthor: (url: string, transaction: TransactionClient) => Promise<CommitAuthorResult>;

  public constructor(
    sql: SqlClient = getSql(),
    resolveCommitAuthor: (url: string, transaction: TransactionClient) => Promise<CommitAuthorResult> =
      (url, transaction) => resolveLandedCommitAuthor(transaction, url),
  ) {
    this.sql = sql;
    this.resolveCommitAuthor = resolveCommitAuthor;
  }

  public async fileDispute(
    input: ClosedPrDisputeFilingInput & { accountId: string },
  ): Promise<ClosedPrDisputeStoreResult<ClosedPrDisputeRequest>> {
    // Catch outside begin: postgres.js rethrows query failures after rollback.
    return this.fileDisputeInTransaction(input).catch((error: unknown) => {
      if (typeof error === "object" && error !== null && "code" in error) {
        if (error.code === "23505"
          && "constraint_name" in error && error.constraint_name === "closed_pr_dispute_requests_one_open_per_pull_request") {
          return { kind: "dispute_already_open" };
        }
        if (error.code === "55P03") return { kind: "repository_updating" };
      }
      throw error;
    });
  }

  private async fileDisputeInTransaction(
    input: ClosedPrDisputeFilingInput & { accountId: string },
  ): Promise<ClosedPrDisputeStoreResult<ClosedPrDisputeRequest>> {
    return this.sql.begin(async (transaction): Promise<ClosedPrDisputeStoreResult<ClosedPrDisputeRequest>> => {
      // A publication holds the rows a filing needs until it commits. The account and one of pull request or registration
      // can wait, 5 s each or twice that behind another waiter; with two 10 s forge requests that is below the proxy's 60 s.
      await transaction`set local lock_timeout = '5s'`;
      // Match contest filing's lock order: account first, then the target. Not `for update`: the publication this
      // filing may wait for takes a key-share lock on every account it names.
      const [account] = await transaction<{ id: string; enforcement_state: EnforcementState }[]>`
        select id, enforcement_state from users where id = ${input.accountId} for no key update
      `;
      if (account === undefined) return { kind: "not_found" };

      const target = await resolveDisputeTarget(transaction, input);
      if (target.kind !== "ok") return target;
      const { pullRequest, declaredLandingId } = target.value;
      if (pullRequest.author_id !== input.accountId) return { kind: "not_pull_request_author" };
      if (pullRequest.state === "MERGED") return { kind: "pull_request_merged" };
      if (pullRequest.state !== "CLOSED") return { kind: "pull_request_not_closed" };
      if (pullRequest.issue_id === null) return { kind: "pull_request_issue_missing" };
      const [open] = await transaction`select id from closed_pr_dispute_requests
        where pull_request_id = ${pullRequest.id} and state = 'OPEN' limit 1`;
      if (open !== undefined) return { kind: "dispute_already_open" };

      const [credited] = await transaction<{ id: string }[]>`
        select id from closed_pr_dispute_requests
        where issue_id = ${pullRequest.issue_id} and decision = 'GRANTED'
        limit 1
      `;
      if (credited !== undefined) return { kind: "issue_already_credited" };

      const [automaticLanding] = declaredLandingId !== null ? [{ id: declaredLandingId }] : await transaction<{ id: string }[]>`
        select id from pull_requests
        where issue_id = ${pullRequest.issue_id} and state = 'MERGED'
        order by merged_at asc nulls last, id asc
        limit 1
      `;
      const hasPullRequestUrl = input.landedPullRequestUrl !== undefined;
      const hasCommitUrl = input.landedCommitUrl !== undefined;
      if (hasPullRequestUrl && hasCommitUrl) return { kind: "conflicting_landing_evidence" };
      if (declaredLandingId === null && automaticLanding !== undefined && (hasPullRequestUrl || hasCommitUrl)) {
        return { kind: "automatic_landing_exists" };
      }

      let landedPullRequestId = automaticLanding?.id ?? null;
      let landedCommitUrl: string | null = null;
      let landedCommitAuthorId: string | null = null;
      if (automaticLanding === undefined) {
        if (hasPullRequestUrl) {
          const number = landedPullRequestNumber(input.landedPullRequestUrl!, pullRequest);
          if (number === null) return { kind: URL.canParse(input.landedPullRequestUrl!) ? "landing_not_recorded" : "invalid_input" };
          const [landing] = await transaction<{ id: string }[]>`
            select id from pull_requests
            where repository_id = ${pullRequest.repository_id}
              and pull_request_number = ${number} and state = 'MERGED'
          `;
          if (landing === undefined) return { kind: "landing_not_recorded" };
          landedPullRequestId = landing.id;
        } else if (hasCommitUrl && input.landedCommitUrl!.trim().length > 0) {
          landedCommitUrl = input.landedCommitUrl!.trim();
          const author = await this.resolveCommitAuthor(landedCommitUrl, transaction);
          if (author.kind === "unresolved_commit_author") return author;
          landedCommitAuthorId = author.kind === "ok" ? author.accountId : null;
        } else {
          return { kind: "landing_required" };
        }
      }

      const [row] = await transaction<{ id: string }[]>`
        insert into closed_pr_dispute_requests (
          contributor_id, pull_request_id, issue_id, landed_pull_request_id, landed_commit_url, landed_commit_author_id, request_reason
        ) values (
          ${input.accountId}, ${pullRequest.id}, ${pullRequest.issue_id},
          ${landedPullRequestId}, ${landedCommitUrl}, ${landedCommitAuthorId}, ${input.reason}
        )
        returning id
      `;
      if (row === undefined) throw new Error("Closed PR dispute insert returned no row.");

      // Filing records history without changing participation eligibility: use
      // the locked account's live state on both sides, with no audit behind it.
      await transaction`
        insert into moderation_events (
          target_user_id, actor_id, audit_id, prior_state, new_state, reason, dispute_request_id, created_at
        ) values (
          ${input.accountId}, ${input.accountId}, null, ${account.enforcement_state},
          ${account.enforcement_state}, ${input.reason}, ${row.id}, clock_timestamp()
        )
      `;
      return { kind: "ok", value: await readRequest(transaction, row.id) };
    });
  }

  public async decideDispute(input: ClosedPrDisputeDecisionInput & {
    requestId: string; moderatorAccountId: string;
  }): Promise<ClosedPrDisputeStoreResult<ClosedPrDisputeRequest>> {
    const parsed = closedPrDisputeDecisionSchema.safeParse(input);
    if (!parsed.success) return { kind: "invalid_input" };
    const { decision, figure, decidedReason } = parsed.data;
    return this.sql.begin(async (transaction): Promise<ClosedPrDisputeStoreResult<ClosedPrDisputeRequest>> => {
      const [request] = await transaction<(Pick<RequestRow, "id" | "contributor_id" | "pull_request_id" | "issue_id"
        | "landed_pull_request_id" | "landed_commit_author_id" | "state"> & { decision_time: Date })[]>`
        select id, contributor_id, pull_request_id, issue_id, landed_pull_request_id, landed_commit_author_id,
          state, now() as decision_time
        from closed_pr_dispute_requests where id = ${input.requestId} for update
      `;
      if (request === undefined) return { kind: "not_found" };
      if (request.state !== "OPEN") return { kind: "already_decided" };

      // Read PRs without locks: filing locks contributor then PR; taking a PR
      // lock before the contributor here would invert that order.
      const [related] = await transaction<{
        sponsor_id: string; repository_id: string; github_pull_request_id: string; landing_author_id: string | null;
      }[]>`
        select repositories.sponsor_id, closed.repository_id, closed.github_pull_request_id::text,
          landing.author_id as landing_author_id
        from issues
        join registered_repositories repositories on repositories.id = issues.repository_id
        join pull_requests closed on closed.id = ${request.pull_request_id}
        left join pull_requests landing on landing.id = ${request.landed_pull_request_id}
        where issues.id = ${request.issue_id}
      `;
      if (related === undefined) return { kind: "not_found" };
      const liveModerators = await transaction<{ id: string }[]>`
        select id from users where role = 'MODERATOR' and deleted_at is null order by id
      `;
      if (!liveModerators.some((moderator) => moderator.id === input.moderatorAccountId)) return { kind: "forbidden" };
      // Both PR and commit evidence attribute the landing to an account.
      const conflicted = [related.sponsor_id, request.contributor_id, related.landing_author_id, request.landed_commit_author_id]
        .includes(input.moderatorAccountId);
      if (conflicted && liveModerators.length > 1) return { kind: "forbidden_imposer" };
      const soleModerator = liveModerators.length === 1;

      // Serialize the same-state history event with enforcement changes.
      const [account] = await transaction<{ enforcement_state: EnforcementState }[]>`
        select enforcement_state from users where id = ${request.contributor_id} for no key update
      `;
      if (account === undefined) return { kind: "not_found" };
      let awardedPoints: number | null = null;
      if (decision === "GRANTED") {
        const [evidence] = await transaction<{ payload: unknown }[]>`
          select payload || jsonb_strip_nulls(jsonb_build_object('rawDiff', raw_diff)) as payload from repository_reconciliation_evidence_facts
          where repository_id = ${related.repository_id} and kind = 'pull_request'
            and subject_key = ${related.github_pull_request_id}
        `;
        const reviews = reviewEvidence.safeParse(storedPullRequestEvidence(evidence?.payload));
        if (!reviews.success) return { kind: "insufficient_evidence" };
        awardedPoints = Math.max(0, figure! - countReviewRoundsAsOf(reviews.data.reviews, request.decision_time.valueOf()).length);
      }

      const [row] = await transaction<{ id: string }[]>`
        update closed_pr_dispute_requests set state = 'DECIDED', decision = ${decision},
          decided_by = ${input.moderatorAccountId}, decided_by_sole_moderator = ${soleModerator},
          decided_reason = ${decidedReason}, decided_at = now(),
          moderator_figure = ${decision === "GRANTED" ? figure! : null}, awarded_points = ${awardedPoints}
        where id = ${request.id}
        returning id
      `;
      if (row === undefined) throw new Error("Closed PR dispute decision returned no row.");
      // Stamp history after the user lock: transaction start may predate a sanction we waited for.
      const [event] = await transaction<{ id: string }[]>`
        insert into moderation_events (target_user_id, actor_id, audit_id, prior_state, new_state, reason, dispute_request_id, created_at)
        values (${request.contributor_id}, ${input.moderatorAccountId}, null, ${account.enforcement_state},
          ${account.enforcement_state}, ${decidedReason}, ${request.id}, clock_timestamp()) returning id
      `;
      if (event === undefined) throw new Error("Closed PR dispute decision event returned no row.");

      // Only the award is stored: the ledger views derive the landing's reversal from the grant
      // and the landing settlement's live status (migration 090).
      if (awardedPoints !== null && awardedPoints > 0) {
        const [adjustment] = await transaction<{ id: string }[]>`
          insert into dispute_credit_adjustments (moderation_event_id, dispute_id, target_account_id, reason)
          values (${event.id}, ${request.id}, ${related.sponsor_id}, ${decidedReason}) returning id
        `;
        if (adjustment === undefined) throw new Error("Dispute credit adjustment returned no row.");
        await transaction`
          insert into dispute_credit_adjustment_lines (adjustment_id, settlement_id, creditor_id, amount)
          values (${adjustment.id}, null, ${request.contributor_id}, ${awardedPoints})
        `;
      }
      return { kind: "ok", value: await readRequest(transaction, row.id) };
    }).catch((error: unknown): ClosedPrDisputeStoreResult<ClosedPrDisputeRequest> => {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "23505"
        && "constraint_name" in error && (error.constraint_name === "closed_pr_dispute_requests_one_grant_per_pull_request"
          || error.constraint_name === "closed_pr_dispute_requests_one_grant_per_issue")) {
        return { kind: "already_granted" };
      }
      throw error;
    });
  }

  public async listRequestsForModeration(): Promise<ClosedPrDisputeRequest[]> {
    const rows = await this.sql<RequestRow[]>`
      ${selectRequests(this.sql)}
      order by (disputes.state = 'OPEN') desc,
        case when disputes.state = 'OPEN' then disputes.created_at end asc,
        case when disputes.state = 'OPEN' then disputes.id end asc,
        disputes.decided_at desc, disputes.id desc
    `;
    const comparisons = await disputeComparisons(this.sql, rows.map((row) => row.id));
    return rows.map((row) => ({ ...toRequest(row), comparison: comparisons.get(row.id) }));
  }

  public async listRequestsForAccount(accountId: string): Promise<ClosedPrDisputeRequest[]> {
    const rows = await this.sql<RequestRow[]>`
      ${selectRequests(this.sql)} where disputes.contributor_id = ${accountId}
      order by disputes.created_at desc, disputes.id desc
    `;
    return rows.map(toRequest);
  }
}

function toRequest(row: RequestRow): ClosedPrDisputeRequest {
  return {
    id: row.id,
    contributorId: row.contributor_id,
    contributorLogin: row.contributor_login,
    repositoryName: row.repository_name,
    pullRequestId: row.pull_request_id,
    pullRequestNumber: row.pull_request_number,
    pullRequestUrl: row.pull_request_url,
    issueId: row.issue_id,
    issueNumber: row.issue_number,
    issueUrl: row.issue_url,
    landedPullRequestId: row.landed_pull_request_id,
    landedPullRequestNumber: row.landed_pull_request_number,
    landedPullRequestUrl: row.landed_pull_request_url,
    landedCommitUrl: row.landed_commit_url,
    landedCommitAuthorId: row.landed_commit_author_id,
    landedCommitAuthorLogin: row.landed_commit_author_login,
    requestReason: row.request_reason,
    state: row.state,
    decision: row.decision,
    decidedBy: row.decided_by,
    decidedBySoleModerator: row.decided_by_sole_moderator,
    decidedReason: row.decided_reason,
    decidedAt: row.decided_at === null ? null : toTimestamp(row.decided_at),
    moderatorFigure: row.moderator_figure,
    awardedPoints: row.awarded_points,
    createdAt: toTimestamp(row.created_at),
  };
}

function toTimestamp(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.valueOf())) throw new Error("Database record timestamp was invalid.");
  return date.toISOString();
}
