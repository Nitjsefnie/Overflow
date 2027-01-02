import { HALTED_CLAIMS, HALTED_OPEN_CLAIMS, toClaimedIssues, type ClaimedIssueRow, type HaltedClaimProjection } from "@/lib/dashboard/member-issues";
import { readNumber, readText, type DashboardSql } from "@/lib/dashboard/queries";
import { settleableUntil } from "@/lib/dashboard/unsettled-status";
import { getSql } from "@/lib/db/client";
import { EVIDENCE_ORDERING_GRACE_MS } from "@/lib/fold/repository-fold";

/** Merged work whose points its sponsor can still set. */
export type AwaitingPoints = {
  settlementId: string;
  repositoryName: string;
  issueNumber: number;
  issueUrl: string;
  until: string;
  /** Whether the reader is the one who sets them. */
  sponsor: boolean;
};

type AwaitingRow = {
  id: string; repository_name: string; issue_number: number; issue_url: string; merged_at: Date | string; sponsor: boolean;
};

export type PageNotices = {
  awaitingPoints: AwaitingPoints[];
  /** The member's own claims whose repository is off or out of reach. */
  haltedClaims: HaltedClaimProjection[];
  /** The same for the claims of others on the member's issues, by issue. */
  haltedOpenClaims: Record<string, HaltedClaimProjection["halt"]>;
  /** Whether merged work of the member, or on an issue of the member, got no points in time. */
  scoredZero: boolean;
};

/** What only the dashboard page says. */
export async function readPageNotices(accountId: string): Promise<PageNotices> {
  const sql = getSql() as unknown as DashboardSql;
  const awaiting = await sql<AwaitingRow[]>`
    select settlements.id, repositories.owner_name as repository_name, issues.issue_number, issues.url as issue_url,
      pull_requests.merged_at, settlements.debtor_id = ${accountId} as sponsor
    from settlements
    join issues on issues.id = settlements.issue_id
    join pull_requests on pull_requests.id = settlements.pull_request_id
    join registered_repositories as repositories on repositories.id = issues.repository_id
    where settlements.status = 'UNSETTLED' and (settlements.creditor_id = ${accountId} or settlements.debtor_id = ${accountId})
      and pull_requests.merged_at >= now() - ${EVIDENCE_ORDERING_GRACE_MS} * interval '1 millisecond'
    order by pull_requests.merged_at, settlements.id
  `;
  const claims = await sql.unsafe<(ClaimedIssueRow & Pick<HaltedClaimProjection, "halt">)[]>(`${HALTED_CLAIMS} order by issues.created_at, issues.id`, [accountId]);
  const openClaims = await sql.unsafe<{ id: string; halt: HaltedClaimProjection["halt"] }[]>(HALTED_OPEN_CLAIMS, [accountId]);
  const [unsettled] = await sql<{ scored_zero: boolean }[]>`
    select exists (
      select from settlements join pull_requests on pull_requests.id = settlements.pull_request_id
      where settlements.status = 'UNSETTLED' and (settlements.creditor_id = ${accountId} or settlements.debtor_id = ${accountId})
        and pull_requests.merged_at < now() - ${EVIDENCE_ORDERING_GRACE_MS} * interval '1 millisecond'
    ) as scored_zero
  `;
  const halts = new Map(claims.map(({ id, halt }) => [id, halt]));
  return {
    awaitingPoints: awaiting.flatMap((row) => {
      const until = settleableUntil(new Date(row.merged_at).toISOString());
      return until === null ? [] : [{
        settlementId: readText(row.id, "Settlement identifier"),
        repositoryName: readText(row.repository_name, "Repository name"),
        issueNumber: readNumber(row.issue_number, "Issue number"),
        issueUrl: readText(row.issue_url, "Issue URL"),
        until,
        sponsor: row.sponsor === true,
      }];
    }),
    haltedClaims: toClaimedIssues(claims).map((claim) => ({ ...claim, halt: halts.get(claim.id)! })),
    haltedOpenClaims: Object.fromEntries(openClaims.map(({ id, halt }) => [id, halt])),
    scoredZero: unsettled?.scored_zero === true,
  };
}
