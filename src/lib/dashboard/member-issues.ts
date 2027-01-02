import { NOT_PRICED, outsideGitlabClaims, SETTLES } from "@/lib/dashboard/gitlab-sponsor-claims";
import { readNumber, readText } from "@/lib/dashboard/queries";

/** An open issue in another member's active repository that the forge assigns to this member. */
export type ClaimedIssueProjection = {
  id: string;
  repositoryName: string;
  issueNumber: number;
  title: string;
  url: string;
  openingName: string;
  openingLabel: string;
  /** Reopened after earlier work on it was settled, so further work earns nothing. */
  alreadySettled: boolean;
};

/** A claim on which work earns nothing for now. SWITCHED_OFF is a sanction on the sponsor, which is not the claimant's to read. */
export type HaltedClaimProjection = ClaimedIssueProjection & { halt: "UNREGISTERED" | "SWITCHED_OFF" | "UNREACHABLE" };

/** An open issue of an active repository that has no opening label that counts, so work on it earns nothing. */
export type UnpricedIssueProjection = {
  repositoryName: string;
  issueNumber: number;
  title: string;
  url: string;
};

/** This sponsor's open issues without an opening label: how many, and the newest of them. */
export type UnpricedIssuesProjection = {
  total: number;
  newest: (UnpricedIssueProjection & { assigneeGitHubLogin: string | null })[];
};

/** How many of a sponsor's unpriced issues are named; the newest are the ones not assigned yet. */
export const UNPRICED_ISSUES_LISTED = 10;

/** An open issue of this sponsor that stays off the board because its opening label was refused. */
export type RefusedOpeningLabelProjection = {
  repositoryName: string;
  forgeIssueId: number;
  /** The issue as last read from the forge; null together when no read of it is stored. */
  issueNumber: number | null;
  issueTitle: string | null;
  issueUrl: string | null;
  /** Null where the repository's own sponsor record is what prevents any label from counting. */
  openingLabel: string | null;
  /** The account that applied it, where that account is the reason. */
  openingLabelActorLogin: string | null;
  reason: string;
};

export type ClaimedIssueRow = {
  id: string;
  repository_name: string;
  issue_number: number;
  title: string;
  url: string;
  opening_name: string;
  opening_label: string;
  already_settled: boolean;
  repository_url: string | null;
  identity_urls: string[] | null;
};

export type UnpricedIssueRow = {
  repository_name: string;
  issue_number: string;
  title: string;
  url: string;
  assignee_login: string | null;
  repository_url: string | null;
  identity_urls: string[] | null;
  total: number | string;
};

export type RefusedOpeningLabelRow = {
  repository_name: string;
  forge_issue_id: string;
  issue_number: string | null;
  issue_title: string | null;
  issue_url: string | null;
  opening_label: string | null;
  actor_login: string | null;
  reason: string;
};

// A GitLab id names a member only on the instance the link names; `toClaimedIssues` compares the two addresses.
const claimedIssues = (repositories: string, columns = "") => `
  select issues.id, repositories.owner_name as repository_name, issues.issue_number, issues.title, issues.url,
    repositories.difficulty_scheme ->> 'openingName' as opening_name, issues.opening_label, not (${NOT_PRICED}) as already_settled, issues.created_at,
    repositories.instance_url as repository_url, links.identity_urls${columns}
  from issues
  join registered_repositories as repositories on repositories.id = issues.repository_id
  left join lateral (
    select array_agg(identities.instance_url) as identity_urls from user_forge_identities as identities
    where identities.user_id = $1 and identities.provider = 'gitlab' and identities.forge_user_id = issues.claim_assignee_github_user_id
  ) as links on repositories.provider = 'gitlab'
  where issues.state = 'OPEN' and issues.claim_assignee_github_login is not null
    and ${repositories} and repositories.sponsor_id <> $1
    and (links.identity_urls is not null or repositories.provider = 'github'
      and issues.claim_assignee_github_user_id = (select github_user_id from users where id = $1))
`;

export const CLAIMED_ISSUES = claimedIssues("repositories.active");

const HALT = `case when repositories.active then 'UNREACHABLE' when repositories.unregistered_at is null then 'SWITCHED_OFF' else 'UNREGISTERED' end as halt`;

// Overflow reads an inactive repository no more, so a claim given up since then would stay listed for good.
export const HALTED_CLAIMS = claimedIssues(`case when repositories.active then repositories.unavailable_reason is not null
    else coalesce(repositories.unregistered_at, repositories.sanction_deactivated_at) > now() - interval '30 days' end`,
  `, ${HALT}`);

/** Why each claim on this sponsor's issues that cannot be settled is halted. */
export const HALTED_OPEN_CLAIMS = `
  select issues.id, ${HALT}
  from issues
  join registered_repositories as repositories on repositories.id = issues.repository_id
  where repositories.sponsor_id = $1 and issues.state = 'OPEN' and issues.claim_assignee_github_login is not null and not (${SETTLES})
`;

export const REFUSED_OPENING_LABELS = `
  select repositories.owner_name as repository_name, violations.violation ->> 'githubIssueId' as forge_issue_id,
    facts.payload ->> 'number' as issue_number, facts.payload ->> 'title' as issue_title, facts.payload ->> 'url' as issue_url,
    violations.violation ->> 'openingLabel' as opening_label, violations.violation ->> 'openingSourceActorLogin' as actor_login,
    violations.violation ->> 'reason' as reason
  from repository_policy_violations as violations
  join registered_repositories as repositories on repositories.id = violations.repository_id
  left join repository_reconciliation_evidence_facts as facts on facts.repository_id = violations.repository_id
    and facts.kind = 'issue' and facts.subject_key = violations.violation ->> 'githubIssueId'
  where repositories.sponsor_id = $1 and repositories.active
    and violations.violation ->> 'code' in ('OPENING_LABEL_UNAUTHORIZED', 'OPENING_LABEL_UNATTRIBUTABLE', 'OPENING_LABEL_LATE')
    and coalesce(facts.payload ->> 'state', 'OPEN') = 'OPEN'
`;

// The fold drops an issue without a counted opening label; the violation it records and its last read remain.
const unpricedOpenIssues = (links: string) => `
  select repositories.owner_name as repository_name, facts.payload ->> 'number' as issue_number, facts.payload ->> 'title' as title,
    facts.payload ->> 'url' as url, facts.payload ->> 'claimAssigneeGitHubLogin' as assignee_login,
    (facts.payload ->> 'id')::bigint as forge_issue_id, repositories.instance_url as repository_url, links.identity_urls
  from repository_policy_violations as violations
  join registered_repositories as repositories on repositories.id = violations.repository_id and repositories.active
  join repository_reconciliation_evidence_facts as facts on facts.repository_id = violations.repository_id
    and facts.kind = 'issue' and facts.subject_key = violations.violation ->> 'githubIssueId'
  left join lateral (
    select array_agg(identities.instance_url) as identity_urls from user_forge_identities as identities
    where identities.user_id = $1 and identities.provider = 'gitlab'
      and identities.forge_user_id = (facts.payload ->> 'claimAssigneeGitHubUserId')::bigint
  ) as links on repositories.provider = 'gitlab'
  where facts.payload ->> 'state' = 'OPEN' and ${links}`;

const ASSIGNED_TO_MEMBER = `(links.identity_urls is not null or repositories.provider = 'github'
      and (facts.payload ->> 'claimAssigneeGitHubUserId')::bigint = (select github_user_id from users where id = $1))`;

export const UNPRICED_CLAIMS = unpricedOpenIssues(`repositories.sponsor_id <> $1 and ${ASSIGNED_TO_MEMBER}
    and violations.violation ->> 'code' in
      ('OPENING_LABEL_MISSING', 'OPENING_LABEL_LATE', 'OPENING_LABEL_UNAUTHORIZED', 'OPENING_LABEL_UNATTRIBUTABLE')`);

export const UNPRICED_ISSUES = `
  select unpriced.*, count(*) over () as total from (${unpricedOpenIssues(`repositories.sponsor_id = $1
    and ${ASSIGNED_TO_MEMBER} is not true and violations.violation ->> 'code' = 'OPENING_LABEL_MISSING'`)}) as unpriced
  order by unpriced.forge_issue_id desc limit ${UNPRICED_ISSUES_LISTED}
`;

/** A GitLab id names a member only on the instance the link names. */
function assignedToMember(row: Pick<ClaimedIssueRow, "repository_url" | "identity_urls">): boolean {
  return row.identity_urls === null || outsideGitlabClaims([[row.repository_url, row.identity_urls, 0, 1]]).count === 0;
}

function toUnpricedIssue(row: UnpricedIssueRow): UnpricedIssueProjection {
  return {
    repositoryName: readText(row.repository_name, "Unpriced issue repository"),
    issueNumber: readNumber(row.issue_number, "Unpriced issue number"),
    title: readText(row.title, "Unpriced issue title"),
    url: readText(row.url, "Unpriced issue URL"),
  };
}

export function toUnpricedClaims(rows: UnpricedIssueRow[] | null | undefined): UnpricedIssueProjection[] {
  return (rows ?? []).filter(assignedToMember).map(toUnpricedIssue);
}

export function toUnpricedIssues(rows: UnpricedIssueRow[] | null | undefined): UnpricedIssuesProjection {
  return {
    total: rows?.[0] === undefined ? 0 : readNumber(rows[0].total, "Unpriced issue count"),
    newest: (rows ?? []).map((row) => ({ ...toUnpricedIssue(row), assigneeGitHubLogin: row.assignee_login })),
  };
}

export function toClaimedIssues(rows: ClaimedIssueRow[] | null | undefined): ClaimedIssueProjection[] {
  return (rows ?? [])
    .filter(assignedToMember)
    .map((row) => ({
      id: readText(row.id, "Claimed issue identifier"),
      repositoryName: readText(row.repository_name, "Claimed issue repository"),
      issueNumber: readNumber(row.issue_number, "Claimed issue number"),
      title: readText(row.title, "Claimed issue title"),
      url: readText(row.url, "Claimed issue URL"),
      openingName: readText(row.opening_name, "Claimed issue opening catalog name"),
      openingLabel: readText(row.opening_label, "Claimed issue opening label"),
      alreadySettled: row.already_settled,
    }));
}

export function toRefusedOpeningLabel(row: RefusedOpeningLabelRow): RefusedOpeningLabelProjection {
  return {
    repositoryName: readText(row.repository_name, "Refused label repository"),
    forgeIssueId: readNumber(row.forge_issue_id, "Refused label issue identifier"),
    issueNumber: row.issue_number === null ? null : readNumber(row.issue_number, "Refused label issue number"),
    issueTitle: row.issue_title,
    issueUrl: row.issue_url,
    openingLabel: row.opening_label,
    openingLabelActorLogin: row.actor_login,
    reason: readText(row.reason, "Refused label reason"),
  };
}
