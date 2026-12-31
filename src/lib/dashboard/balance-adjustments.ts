import { readNumber, readText } from "@/lib/dashboard/queries";

/** What a moderator's decision did to the member's balance outside a settlement: a granted dispute's net effect, or a moderator's credit adjustment. */
export type BalanceAdjustmentProjection = {
  id: string;
  kind: "DISPUTE" | "MODERATION";
  /** Signed: what the member's balance gained or lost. */
  points: number;
  /** The moderator's reason; null on a credit adjustment of another account, whose sanction it explains. */
  reason: string | null;
  /** The disputed pull request; null for a credit adjustment, which covers many. */
  pullRequest: { repositoryName: string; number: number; url: string } | null;
  createdAt: string;
};

export type BalanceAdjustmentRow = {
  id: string;
  kind: "DISPUTE" | "MODERATION";
  points: number;
  reason: string | null;
  repository_name: string | null;
  pull_request_number: number | null;
  pull_request_url: string | null;
  created_at: string;
};

// The adjustment legs of the ledger_entries view (migration 097) by what caused them. A leg booked to a team is the team's.
export const BALANCE_ADJUSTMENTS = `
  select adjusted.id, adjusted.kind, adjusted.points, adjusted.reason, adjusted.created_at,
    repositories.owner_name as repository_name, pull_requests.pull_request_number, pull_requests.url as pull_request_url
  from (
    select disputes.id, 'DISPUTE' as kind, sum(legs.points) as points, disputes.decided_reason as reason,
      disputes.pull_request_id, disputes.decided_at as created_at
    from closed_pr_dispute_requests as disputes
    cross join lateral (
      select unnest(array[lines.creditor_id, adjustments.target_account_id]) as account_id, unnest(array[lines.amount, -lines.amount]) as points
      from dispute_credit_adjustments as adjustments
      join dispute_credit_adjustment_lines as lines on lines.adjustment_id = adjustments.id
      where adjustments.dispute_id = disputes.id and lines.settlement_id is null
      union all
      select unnest(array[coalesce(settlements.team_id, settlements.creditor_id), settlements.debtor_id]), unnest(array[-settlements.credits, settlements.credits])
      from settlements
      where settlements.pull_request_id = disputes.landed_pull_request_id and settlements.issue_id = disputes.issue_id
        and settlements.status = 'SETTLED' and settlements.credits > 0 and settlements.creditor_id <> settlements.debtor_id
    ) as legs
    where disputes.decision = 'GRANTED' and legs.account_id = $1
    group by disputes.id
    having sum(legs.points) <> 0
    union all
    select adjustments.id, 'MODERATION',
      sum(case when coalesce(lines.team_id, lines.creditor_id) = $1 then lines.amount else 0 end
        - case when adjustments.target_account_id = $1 then lines.amount else 0 end),
      case when adjustments.target_account_id = $1 then adjustments.reason end, null, adjustments.created_at
    from moderation_credit_adjustments as adjustments
    join moderation_credit_adjustment_lines as lines on lines.adjustment_id = adjustments.id
    where adjustments.target_account_id = $1 or coalesce(lines.team_id, lines.creditor_id) = $1
    group by adjustments.id
  ) as adjusted
  left join pull_requests on pull_requests.id = adjusted.pull_request_id
  left join registered_repositories as repositories on repositories.id = pull_requests.repository_id
`;

export function toBalanceAdjustment(adjustment: BalanceAdjustmentRow): BalanceAdjustmentProjection {
  return {
    id: readText(adjustment.id, "Balance adjustment identifier"),
    kind: adjustment.kind,
    points: readNumber(adjustment.points, "Balance adjustment points"),
    reason: adjustment.reason,
    pullRequest: adjustment.pull_request_url === null ? null : {
      repositoryName: readText(adjustment.repository_name, "Balance adjustment repository"),
      number: readNumber(adjustment.pull_request_number ?? 0, "Balance adjustment pull request number"),
      url: adjustment.pull_request_url,
    },
    createdAt: new Date(adjustment.created_at).toISOString(),
  };
}
