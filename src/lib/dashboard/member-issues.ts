import { NOT_PRICED, outsideGitlabClaims } from "@/lib/dashboard/gitlab-sponsor-claims";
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
export const CLAIMED_ISSUES = `
  select issues.id, repositories.owner_name as repository_name, issues.issue_number, issues.title, issues.url,
    repositories.difficulty_scheme ->> 'openingName' as opening_name, issues.opening_label, not (${NOT_PRICED}) as already_settled, issues.created_at,
    repositories.instance_url as repository_url, links.identity_urls
  from issues
  join registered_repositories as repositories on repositories.id = issues.repository_id
  left join lateral (
    select array_agg(identities.instance_url) as identity_urls from user_forge_identities as identities
    where identities.user_id = $1 and identities.provider = 'gitlab' and identities.forge_user_id = issues.claim_assignee_github_user_id
  ) as links on repositories.provider = 'gitlab'
  where issues.state = 'OPEN' and issues.claim_assignee_github_login is not null
    and repositories.active and repositories.sponsor_id <> $1
    and (links.identity_urls is not null or repositories.provider = 'github'
      and issues.claim_assignee_github_user_id = (select github_user_id from users where id = $1))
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

export function toClaimedIssues(rows: ClaimedIssueRow[] | null | undefined): ClaimedIssueProjection[] {
  return (rows ?? [])
    .filter((row) => row.identity_urls === null || outsideGitlabClaims([[row.repository_url, row.identity_urls, 0, 1]]).count === 0)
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
