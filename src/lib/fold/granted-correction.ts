import type { TransactionClient } from "@/lib/db/types";
import { storedSettlement } from "@/lib/fold/closed-settlements";
import {
  loadExistingSelfWorkCalibrations, loadExistingSettlements, materializeSelfWorkCalibrations, materializeSettlements, storedSelfWorkCalibration,
} from "@/lib/fold/derived-row-materialization";
import { toSafeInteger } from "@/lib/fold/postgres-row-mapping";

/**
 * Writes a granted correction into the issue's stored outcome, so it counts at once: no run is waited for, and a
 * repository that is unregistered or down for a sanction gets none. Every later fold applies the grant again.
 *
 * The registration is locked first, as a publication does, so the two never wait for each other and neither reads
 * the outcome without the other's grant.
 */
export async function applyGrantedCorrection(transaction: TransactionClient, issueId: string, settledPoints: number): Promise<void> {
  const [repository] = await transaction<{ id: string }[]>`
    select id from registered_repositories where id = (select repository_id from issues where id = ${issueId}) for no key update
  `;
  if (repository === undefined) return;
  const ofIssue = <Row extends { issue_id: string; merged_at: string | Date | null }>(rows: Row[]) =>
    rows.filter((row) => row.issue_id === issueId && row.merged_at !== null);
  const settlements = ofIssue(await loadExistingSettlements(transaction, repository.id));
  const calibrations = ofIssue(await loadExistingSelfWorkCalibrations(transaction, repository.id));
  const rows = [...settlements, ...calibrations];
  if (rows.length === 0) return;

  const [run] = await transaction<{ id: string }[]>`
    insert into reconciliation_runs (repository_id, status, completed_at) values (${repository.id}, 'COMPLETED', now()) returning id
  `;
  if (run === undefined) throw new Error("Correction run insert returned no row.");
  const input = { runId: run.id, fold: { settlements: settlements.map(storedSettlement), selfWorkCalibrations: calibrations.map(storedSelfWorkCalibration) } };
  const issueIds = new Map(rows.map((row) => [toSafeInteger(row.github_issue_id), row.issue_id]));
  const pullRequestIds = new Map(rows.map((row) => [toSafeInteger(row.github_pull_request_id), row.pull_request_id]));
  const grants = new Map([...issueIds.keys()].map((githubIssueId) => [githubIssueId, settledPoints]));
  await materializeSettlements(transaction, input, issueIds, pullRequestIds, settlements, grants);
  await materializeSelfWorkCalibrations(transaction, input, issueIds, pullRequestIds, calibrations, grants);
  // The fold did not derive these rows again, so they keep the revision that did.
  for (const row of settlements) await transaction`update settlements set fold_revision = ${row.fold_revision} where id = ${row.id}`;
  for (const row of calibrations) await transaction`update self_work_calibrations set fold_revision = ${row.fold_revision} where id = ${row.id}`;
}
