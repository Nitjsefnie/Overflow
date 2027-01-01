import { ON_OFFER, REPAYMENT_ORDER } from "@/lib/dashboard/eligible-issues";
import { NOT_PRICED } from "@/lib/dashboard/gitlab-sponsor-claims";
import { readNullableTimestamp, readNumber, readText, type DashboardSql } from "@/lib/dashboard/queries";
import { isParticipationEligible, type EnforcementState } from "@/lib/db/types";
import type { ReconciliationJobState } from "@/lib/fold/reconciliation-jobs";

export type RegisteredRepositoryProjection = {
  id: string;
  ownerName: string;
  /** The GitLab instance that holds the project; null for a GitHub repository. */
  instanceUrl: string | null;
  visibility: string;
  active: boolean;
  /** When its sponsor unregistered it; an inactive repository without it was switched off by a sanction. */
  unregisteredAt: string | null;
  /** Open issues that nobody has claimed and no earlier work has priced. */
  openUnclaimedIssues: number;
  /** How many of them the other members see on the board. */
  issuesOnBoard: number;
  openingName: string;
  actualName: string;
  /** The repository's opening label names in stored order — the listing rule's labels. */
  openingLabels: string[];
  unavailableReason: string | null;
  /** `IDLE` is the no-row case: a job deletes its own row on success, so nothing outstanding is nothing to say. */
  reconciliationState: "IDLE" | ReconciliationJobState;
  reconciliationLastFailureAt: Date | null;
};

type RegisteredRepositoryRow = {
  id: string;
  owner_name: string;
  instance_url: string | null;
  visibility: string;
  active: boolean;
  unregistered_at: string | Date | null;
  open_unclaimed_issues: number | string;
  repayment_repository: boolean;
  opening_name: string;
  actual_name: string;
  opening_labels: unknown;
  unavailable_reason: string | null;
  reconciliation_state: string | null;
  reconciliation_last_failure_at: Date | string | null;
};

type SponsorStanding = { enforcementState: string | undefined; atLimit: boolean };

const UNCLAIMED = `issues.state = 'OPEN' and issues.claim_assignee_github_login is null and ${NOT_PRICED}`;

// The board's own pick for a sponsor at the limit.
const REPAYMENT_REPOSITORY = `
  select repositories.id from issues join registered_repositories as repositories on repositories.id = issues.repository_id
  where repositories.sponsor_id = $1 and ${ON_OFFER} and ${UNCLAIMED}
  order by ${REPAYMENT_ORDER} limit 1`;

export async function listRegisteredRepositories(
  sql: DashboardSql,
  accountId: string,
  standing: SponsorStanding,
): Promise<RegisteredRepositoryProjection[]> {
  // A repository owns at most one reconciliation job, enforced by a unique constraint, so a plain
  // left join cannot multiply the repository rows and needs no precedence ordering to pick a job.
  const rows = await sql.unsafe<RegisteredRepositoryRow[]>(`
    select
      repositories.id,
      repositories.owner_name,
      repositories.instance_url,
      repositories.visibility::text,
      repositories.active,
      repositories.unregistered_at,
      (select count(*) from issues where issues.repository_id = repositories.id and ${UNCLAIMED}) as open_unclaimed_issues,
      coalesce(repositories.id = (${REPAYMENT_REPOSITORY}), false) as repayment_repository,
      repositories.difficulty_scheme ->> 'openingName' as opening_name,
      repositories.difficulty_scheme ->> 'actualName' as actual_name,
      repositories.difficulty_scheme -> 'openingLabels' as opening_labels,
      repositories.unavailable_reason,
      jobs.state::text as reconciliation_state,
      jobs.last_failure_at as reconciliation_last_failure_at
    from registered_repositories as repositories
    left join repository_reconciliation_jobs as jobs on jobs.repository_id = repositories.id
    where repositories.sponsor_id = $1
    order by repositories.owner_name, repositories.id
  `, [accountId]);
  return rows.map((repository) => ({
    id: readText(repository.id, "Repository identifier"),
    ownerName: readText(repository.owner_name, "Repository name"),
    instanceUrl: repository.instance_url,
    visibility: readText(repository.visibility, "Repository visibility"),
    active: repository.active,
    unregisteredAt: readNullableTimestamp(repository.unregistered_at, "Repository unregistration time"),
    openUnclaimedIssues: readNumber(repository.open_unclaimed_issues, "Repository open issues"),
    issuesOnBoard: issuesOnBoard(repository, standing),
    openingName: readText(repository.opening_name, "Repository opening catalog name"),
    actualName: readText(repository.actual_name, "Repository actual catalog name"),
    openingLabels: readOpeningLabelNames(repository.opening_labels, "Repository opening labels"),
    unavailableReason: repository.unavailable_reason === null
      ? null
      : readText(repository.unavailable_reason, "Repository unavailability reason"),
    reconciliationState: readReconciliationState(repository.reconciliation_state, "Repository reconciliation state"),
    reconciliationLastFailureAt: readNullableDate(repository.reconciliation_last_failure_at, "Repository reconciliation failure time"),
  }));
}

function issuesOnBoard(repository: RegisteredRepositoryRow, { enforcementState, atLimit }: SponsorStanding): number {
  if (!repository.active || repository.unavailable_reason !== null || !isParticipationEligible(enforcementState as EnforcementState)) {
    return 0;
  }
  return atLimit ? Number(repository.repayment_repository) : readNumber(repository.open_unclaimed_issues, "Repository open issues");
}

/** The opening label names one stored scheme carries, in stored order. */
function readOpeningLabelNames(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`${label} was not a list of label entries.`);
  }
  return value.map((entry) => readText((entry as { label?: unknown } | null)?.label, label));
}

/**
 * Keyed by the shared union, so the compiler is what notices a state added to `ReconciliationJobState`:
 * a missing key fails this build, where a hand-kept list would instead throw on the dashboard of
 * every sponsor who owns a repository in that state.
 */
const reconciliationJobStates: { [State in ReconciliationJobState]: State } = {
  PENDING: "PENDING",
  RUNNING: "RUNNING",
  FAILED: "FAILED",
};

/**
 * The queue's state for one repository, where no row at all is the settled answer.
 * A job deletes its own row when it succeeds, so a missing row means the repository agrees with
 * GitHub rather than that its state is unknown. A state the queue cannot hold is a projection
 * reading the wrong column and says so.
 */
function readReconciliationState(value: unknown, label: string): "IDLE" | ReconciliationJobState {
  if (value === null) {
    return "IDLE";
  }
  const state = readText(value, label);
  for (const candidate of Object.values(reconciliationJobStates)) {
    if (state === candidate) {
      return candidate;
    }
  }
  throw new Error(`${label} was not a known job state.`);
}

/**
 * A timestamp the page renders rather than compares, kept as a `Date` because the driver hands
 * `timestamp with time zone` back as one and a string form would only be parsed again to format it.
 */
function readNullableDate(value: unknown, label: string): Date | null {
  if (value === null) {
    return null;
  }
  const parsed = value instanceof Date ? value : new Date(readText(value, label));
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`${label} was not a timestamp.`);
  }
  return parsed;
}
