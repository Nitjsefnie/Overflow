import type { ParameterOrFragment } from "postgres";
import type { SqlClient, TransactionClient } from "@/lib/db/types";

/**
 * Identifies the fold logic that produced a derived row.
 * Bump when a change alters what the fold would write for input that did not
 * change; do not bump for refactors, comments, or unrelated edits. This is a
 * deliberately bumped integer rather than a hash of the fold source, because
 * a hash churns on every unrelated edit. Any fold re-derives from the cached
 * evidence; a change that needs more than the cache holds bumps
 * RECONCILIATION_EVIDENCE_FORMAT, which a full pass alone satisfies.
 */
export const FOLD_REVISION = 10;

/**
 * True when the repository holds a derived row stamped below the revision: one
 * predicate for the per-repository check and the catch-up tick's batched read,
 * so the two cannot drift. `repository` is an id or a column fragment.
 */
export function derivedRowsBelowFoldRevision(sql: SqlClient | TransactionClient, repository: ParameterOrFragment<never>, revision: number) {
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error(`Invalid fold revision: ${revision}.`);
  // A literal: a generic plan cannot estimate a bound revision and probes every issue.
  const below = sql.unsafe(String(revision));
  return sql`(exists (
    select 1 from settlements
    join issues on issues.id = settlements.issue_id
    where issues.repository_id = ${repository} and settlements.fold_revision < ${below}
  ) or exists (
    select 1 from self_work_calibrations
    join issues on issues.id = self_work_calibrations.issue_id
    where issues.repository_id = ${repository} and self_work_calibrations.fold_revision < ${below}
  ) or exists (
    select 1 from unwritable_closures
    join issues on issues.id = unwritable_closures.issue_id
    where issues.repository_id = ${repository} and unwritable_closures.fold_revision < ${below}
  ))`;
}
