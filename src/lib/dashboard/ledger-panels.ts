import { NOT_PRICED, outsideGitlabClaims, reservationGroups, RESERVATION_TOTALS, type GitlabClaimGroup } from "@/lib/dashboard/gitlab-sponsor-claims";
import { getSql } from "@/lib/db/client";
import { readNumber, readText, type DashboardSql } from "@/lib/dashboard/queries";

export type PickupProjection = {
  outsideAssignedPostedPrice: number;
  unassignedPostedPrice: number;
  outsideAssignedIssueCount: number;
  unassignedIssueCount: number;
};

type PickupRow = {
  gitlab_claims: GitlabClaimGroup[] | null;
  outside_assigned_posted_price: number | string;
  unassigned_posted_price: number | string;
  outside_assigned_issue_count: number | string;
  unassigned_issue_count: number | string;
};

export async function listPickup(
  dependencies: { sql?: DashboardSql } = {},
): Promise<PickupProjection> {
  const sql = dependencies.sql ?? (getSql() as unknown as DashboardSql);
  const [row] = await sql.unsafe<PickupRow[]>(`
    select reservations.reserved_points as outside_assigned_posted_price, reservations.outside_assigned_issue_count,
      reservations.gitlab_claims, unassigned.*
    from (select ${RESERVATION_TOTALS} from (${reservationGroups("all")}) as claim_groups) as reservations
    cross join (
      select coalesce(sum(opening_reserve_points), 0) as unassigned_posted_price, count(*) as unassigned_issue_count
      from issues where state = 'OPEN' and claim_assignee_github_login is null and ${NOT_PRICED}
    ) as unassigned
  `);
  const outside = outsideGitlabClaims(row.gitlab_claims);
  return {
    outsideAssignedPostedPrice: readNumber(row.outside_assigned_posted_price, "Outside-assigned posted price") + outside.points,
    unassignedPostedPrice: readNumber(row.unassigned_posted_price, "Unassigned posted price"),
    outsideAssignedIssueCount: readNumber(row.outside_assigned_issue_count, "Outside-assigned issue count") + outside.count,
    unassignedIssueCount: readNumber(row.unassigned_issue_count, "Unassigned issue count"),
  };
}

export type CreditIssuedProjection = {
  bucketStartedAt: string;
  issuedTotal: number;
};

type CreditIssuedRow = {
  bucket_started_at: string;
  issued_total: number | string;
};

export async function listCreditIssued(
  dependencies: { sql?: DashboardSql } = {},
): Promise<CreditIssuedProjection[]> {
  const sql = dependencies.sql ?? (getSql() as unknown as DashboardSql);
  const rows = await sql<CreditIssuedRow[]>`
    with creditor_legs as (
      select pull_requests.merged_at at time zone 'UTC' as issued_at, settlements.credits as amount
      from settlements
      join pull_requests on pull_requests.id = settlements.pull_request_id
      where settlements.status = 'SETTLED'
        and settlements.credits > 0
        and settlements.creditor_id <> settlements.debtor_id
        and pull_requests.merged_at is not null
      union all
      select adjustments.created_at at time zone 'UTC', lines.amount
      from moderation_credit_adjustment_lines as lines
      join moderation_credit_adjustments as adjustments on adjustments.id = lines.adjustment_id
      where lines.amount > 0
      union all
      select adjustments.created_at at time zone 'UTC', lines.amount
      from dispute_credit_adjustment_lines as lines
      join dispute_credit_adjustments as adjustments on adjustments.id = lines.adjustment_id
      where lines.amount > 0
    ), hourly as (
      select date_bin('1 hour', issued_at, timestamp '2000-01-01') as bucket_start,
        sum(amount) as issued_total
      from creditor_legs
      group by bucket_start
    )
    select to_char(bucket_start, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as bucket_started_at, issued_total
    from hourly
    order by bucket_start desc
    limit 100
  `;
  return rows.map((row) => ({
    bucketStartedAt: readText(row.bucket_started_at, "Credit-issued bucket start"),
    issuedTotal: readNumber(row.issued_total, "Credit issued"),
  }));
}
