import type { TransactionClient } from "@/lib/db/types";
import { applyGrantedSettlementOverride } from "@/lib/overrides/apply";
import { nullableTimestampToIso, timestampToIso, toSafeInteger, type SettlementRow } from "@/lib/fold/postgres-row-mapping";
import { EVIDENCE_ORDERING_GRACE_MS, type FoldResult, type FoldSettlement } from "@/lib/fold/repository-fold";

/**
 * Keeps each priced settlement whose evidence window has closed when the fold no longer derives it. GitHub
 * dates neither a reopening, an unlinked pull request nor a deleted comment or issue, so what is first seen
 * after the close counts as after it, a donation mark that disappears included. Dated evidence still decides:
 * a label the history shows withdrawn inside the window, and any price the fold derives for the same pull request.
 */
export function keepClosedSettlements(
  fold: FoldResult,
  stored: readonly SettlementRow[],
  grantedOverrides: ReadonlyMap<number, number>,
  now: number,
): { fold: FoldResult; kept: SettlementRow[] } {
  const foldedByIssue = new Map(fold.settlements.map((settlement) => [settlement.githubIssueId, settlement]));
  const kept = new Map<number, SettlementRow>();
  const donated = new Map<number, string>();
  for (const row of stored) {
    if (row.status === "UNSETTLED" || row.merged_at === null) continue;
    if (Date.parse(timestampToIso(row.merged_at)) + EVIDENCE_ORDERING_GRACE_MS >= now) continue;
    const issueId = toSafeInteger(row.github_issue_id);
    const folded = foldedByIssue.get(issueId);
    if (!supersedes(folded, row, grantedOverrides.get(issueId))) kept.set(issueId, row);
    else if (row.donation_comment_id !== null && folded?.donationCommentId === null) donated.set(issueId, row.donation_comment_id);
  }
  if (kept.size === 0 && donated.size === 0) return { fold, kept: [] };
  const dropped = <Row extends { githubIssueId: number }>(rows: Row[]) => rows.filter((row) => !kept.has(row.githubIssueId));
  return {
    kept: [...kept.values()],
    fold: {
      ...fold,
      issues: fold.issues.map((issue) => {
        const row = kept.get(issue.githubIssueId);
        return row === undefined ? issue : { ...issue, ...storedEvidence(row), settledPoints: row.issue_settled_points };
      }),
      settlements: [...dropped(fold.settlements).map((settlement) => {
        const donationCommentId = donated.get(settlement.githubIssueId);
        return donationCommentId === undefined ? settlement : { ...settlement, donationCommentId };
      }), ...[...kept.values()].map(storedSettlement)],
      selfWorkCalibrations: dropped(fold.selfWorkCalibrations),
      unwritableClosures: dropped(fold.unwritableClosures),
    },
  };
}

/** An issue deleted while it was open must not stay on offer; one this pass could not read keeps its state. */
export async function closeKeptIssuesGoneUpstream(
  sql: TransactionClient, kept: readonly SettlementRow[], fold: FoldResult, unreadIssueIds: readonly number[] = [],
): Promise<void> {
  const present = new Set([...fold.issues.map(({ githubIssueId }) => githubIssueId), ...unreadIssueIds]);
  const gone = kept.filter((row) => !present.has(toSafeInteger(row.github_issue_id))).map((row) => row.issue_id);
  if (gone.length === 0) return;
  await sql`
    update issues set state = 'CLOSED', updated_at = now() where id = any(${sql.array(gone)}::uuid[]) and state = 'OPEN'
  `;
}

/** Whether the fold's own settlement may replace the stored priced one. */
function supersedes(folded: FoldSettlement | undefined, row: SettlementRow, grantedPoints: number | undefined): boolean {
  if (folded === undefined || folded.githubPullRequestId !== toSafeInteger(row.github_pull_request_id)) return false;
  const priced = grantedPoints === undefined ? folded : applyGrantedSettlementOverride(folded, grantedPoints);
  return priced.status !== "UNSETTLED"
    || (row.settled_label_event_id !== null && folded.withdrawnLabelEventIds?.includes(row.settled_label_event_id) === true);
}

function storedEvidence(row: SettlementRow) {
  return {
    settledLabel: row.settled_label,
    settledLabelEventId: row.settled_label_event_id,
    settledLabelActorLogin: row.settled_label_actor_login,
    settledLabelAppliedAt: nullableTimestampToIso(row.settled_label_applied_at),
    settledRationaleCommentId: row.settled_rationale_comment_id,
    settledRationaleActorLogin: row.settled_rationale_actor_login,
    settledRationaleCommentedAt: nullableTimestampToIso(row.settled_rationale_commented_at),
  };
}

export function storedSettlement(row: SettlementRow): FoldSettlement {
  return {
    githubIssueId: toSafeInteger(row.github_issue_id),
    githubPullRequestId: toSafeInteger(row.github_pull_request_id),
    provider: row.provider,
    instanceUrl: row.instance_url,
    creditorId: row.creditor_id,
    creditorGitHubLogin: row.creditor_github_login,
    creditorGitHubUserId: row.creditor_github_user_id === null ? null : toSafeInteger(row.creditor_github_user_id),
    ...(row.team_id !== null && { teamId: row.team_id }),
    debtorId: row.debtor_id,
    openingComparisonPoints: row.opening_comparison_points,
    settledPoints: row.settled_points,
    ...storedEvidence(row),
    mergeCommitOid: row.merge_commit_oid ?? "",
    mergedAt: timestampToIso(row.merged_at),
    reviewRounds: row.review_rounds,
    credits: row.credits,
    proofSha256: row.proof_sha256,
    // Materialization marks a donation again from the stored comment id.
    status: row.status !== "DONATED" ? row.status : row.creditor_id === null ? "UNCLAIMED" : "SETTLED",
    donationCommentId: row.donation_comment_id,
  };
}
