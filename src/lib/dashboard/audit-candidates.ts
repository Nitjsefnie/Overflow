import { readNumber, readText, resolveSql, type DashboardQueryDependencies } from "@/lib/dashboard/queries";

/** The pair counts cover all time, so they are an upper bound on what one sample window yields. */
export type AuditCandidateProjection = {
  id: string;
  githubLogin: string;
  githubUserId: number;
  enforcementState: string;
  selfWorkPairCount: number;
  outsiderPairCount: number;
  openAuditId: string | null;
};

type AuditCandidateRow = {
  id: string;
  github_login: string;
  github_user_id: number | string;
  enforcement_state: string;
  self_work_pair_count: number | string;
  outsider_pair_count: number | string;
  open_audit_id: string | null;
};

export async function listAuditCandidates(
  dependencies: Pick<DashboardQueryDependencies, "sql"> = {},
): Promise<AuditCandidateProjection[]> {
  const sql = resolveSql(dependencies);
  // Pair predicates match loadCalibrationCohorts and the moderation store's pair readers; change all three together.
  // Aggregate each side once: neither self_work_calibrations.user_id nor settlements.debtor_id is indexed.
  // Comparing creditor_id <> debtor_id binds the outsider group to users.id through the join.
  const rows = await sql<AuditCandidateRow[]>`
    select
      users.id, users.github_user_id,
      users.github_login,
      users.enforcement_state::text,
      coalesce(self_work.pair_count, 0) as self_work_pair_count,
      coalesce(outsider.pair_count, 0) as outsider_pair_count,
      calibration_audits.id as open_audit_id
    from users
    left join (
      select self_work_calibrations.user_id, count(*) as pair_count
      from self_work_calibrations
      join pull_requests on pull_requests.id = self_work_calibrations.pull_request_id
      where self_work_calibrations.actual_points is not null
        and pull_requests.proof_sha256 is not null
      group by self_work_calibrations.user_id
    ) as self_work on self_work.user_id = users.id
    left join (
      select settlements.debtor_id, count(*) as pair_count
      from settlements
      where settlements.creditor_id is not null
        and settlements.creditor_id <> settlements.debtor_id
        and settlements.status = 'SETTLED'
        and settlements.settled_points is not null
      group by settlements.debtor_id
    ) as outsider on outsider.debtor_id = users.id
    left join calibration_audits
      on calibration_audits.account_id = users.id
      and calibration_audits.state = 'OPEN'
    where users.deleted_at is null order by users.github_login, users.id
  `;
  return rows.map((row) => ({
    id: readText(row.id, "Audit candidate identifier"),
    githubLogin: readText(row.github_login, "Audit candidate login"),
    githubUserId: readNumber(row.github_user_id, "Audit candidate GitHub user identifier"),
    enforcementState: readText(row.enforcement_state, "Audit candidate enforcement state"),
    selfWorkPairCount: readNumber(row.self_work_pair_count, "Self-work pair count"),
    outsiderPairCount: readNumber(row.outsider_pair_count, "Outsider pair count"),
    openAuditId: row.open_audit_id === null ? null : readText(row.open_audit_id, "Open audit identifier"),
  }));
}
