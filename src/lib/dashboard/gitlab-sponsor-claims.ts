import { suppressionScope } from "@/lib/fold/data-subject-suppression";
import { ForgeIdentityError, normalizeInstanceUrl } from "@/lib/forge/identities";

// Later work on a reopened issue is paid only while no earlier work on it has a price.
export const NOT_PRICED = `not exists (
    select from settlements where settlements.issue_id = issues.id and settlements.status <> 'UNSETTLED'
  )`;

// Work in any other repository cannot be settled, so a claim there earns and reserves nothing.
export const SETTLES = "repositories.active and repositories.unavailable_reason is null";

// One link set per sponsor and immutable actor id: multiple spellings of an
// origin, or links on different instances, must never multiply an issue's price.
export function reservingClaims(scope: "member" | "all"): string {
  return `
  with links as materialized (
    select user_id, forge_user_id, array_agg(instance_url order by instance_url) as identity_urls
    from user_forge_identities where provider = 'gitlab' ${scope === "member" ? "and user_id = $1" : ""}
    group by user_id, forge_user_id
  )
  select issues.id, repositories.sponsor_id,
    case when links.identity_urls is not null then repositories.instance_url end as repository_url,
    links.identity_urls, issues.opening_reserve_points
  from issues
  join registered_repositories as repositories on repositories.id = issues.repository_id
  join users as sponsors on sponsors.id = repositories.sponsor_id
  left join links on repositories.provider = 'gitlab' and links.user_id = sponsors.id
    and links.forge_user_id = issues.claim_assignee_github_user_id
  where issues.state = 'OPEN' and issues.claim_assignee_github_login is not null
    and (repositories.provider = 'gitlab' or issues.claim_assignee_github_user_id is distinct from sponsors.github_user_id)
    and ${SETTLES} and ${NOT_PRICED}
  ${scope === "member" ? "and repositories.sponsor_id = $1" : ""}
  `;
}

export function reservationGroups(scope: "member" | "all"): string {
  return `
  select sponsor_id, repository_url, identity_urls, sum(opening_reserve_points) as points, count(*) as issue_count
  from (${reservingClaims(scope)}) as claims
  group by sponsor_id, repository_url, identity_urls
  `;
}

// Only linked GitLab groups need the application URL parser. These raw values stay in the server projection.
export const RESERVATION_TOTALS = `
  coalesce(sum(points) filter (where identity_urls is null), 0) as reserved_points,
  coalesce(sum(issue_count) filter (where identity_urls is null), 0) as outside_assigned_issue_count,
  jsonb_agg(jsonb_build_array(repository_url, identity_urls, points, issue_count))
    filter (where identity_urls is not null) as gitlab_claims`;

export type GitlabClaimGroup = [repositoryUrl: string | null, identityUrls: string[], points: number, count: number];

export function outsideGitlabClaims(groups: GitlabClaimGroup[] | null | undefined) {
  let points = 0;
  let count = 0;
  for (const [repositoryUrl, identityUrls, price, issues] of groups ?? []) {
    try {
      const origin = suppressionScope("gitlab", repositoryUrl).instanceUrl;
      if (identityUrls.some((url) => normalizeInstanceUrl(url) === origin)) continue;
    } catch (error) {
      if (!(error instanceof ForgeIdentityError) || error.code !== "INVALID_INPUT") throw error;
    }
    points += price;
    count += issues;
  }
  return { points, count };
}
