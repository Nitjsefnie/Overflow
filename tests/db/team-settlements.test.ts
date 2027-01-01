import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Sql } from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { runMigrations } from "../../scripts/migrate";
import { DELETED_ACCOUNT_LOGIN, deleteAccount } from "@/lib/accounts/deletion";
import { distributeDeletedLeadTeam, listDeletedLeadTeams } from "@/lib/accounts/led-teams";
import { removeForgePerson } from "@/lib/accounts/forge-person";
import { upsertGitHubAccount } from "@/lib/auth/account-store";
import { closeSql, getSql } from "@/lib/db/client";
import { getSettlementProof, listSettlementHistory } from "@/lib/dashboard/settlement-calibration";
import { claimForgeIdentity, claimGitHubIdentity, reResolveIdentityClaims } from "@/lib/fold/identity-claims";
import { PostgresFoldStore } from "@/lib/fold/postgres-store";
import { reconcileRepository } from "@/lib/fold/reconcile";
import type { FoldResult, FoldSettlement } from "@/lib/fold/repository-fold";
import type { GitHubIssue, GitHubPullRequest } from "@/lib/github/types";
import { PostgresModerationStore } from "@/lib/moderation/postgres-store";
import { PostgresSettlementOverrideStore } from "@/lib/overrides/postgres-store";
import { PostgresTeamStore } from "@/lib/teams/store";
import { validDifficultyScheme } from "../support/difficulty-scheme";
import { startPostgresContainer } from "../support/postgres-container";
import { balancesOf, finishedUnblocked, holding, insertSettlement, joinTeam, lockWaiters } from "../support/team-fixtures";
import { verifiedRepositoryAt } from "../support/verified-repository";

let container: StartedTestContainer | undefined;
let sql: Sql;
let externalId = 17_195_000;
const originalDatabaseUrl = process.env.OVERFLOW_DATABASE_URL;
const mergedAt = "2026-09-01T12:00:00Z";
const INSTANCE = "https://gitlab.team.example";

beforeAll(async () => {
  const started = await startPostgresContainer({ database: "team_settlements", user: "team_settlements" });
  container = started.container;
  process.env.OVERFLOW_DATABASE_URL = started.databaseUrl;
  sql = getSql();
  await runMigrations();
});

afterAll(async () => {
  await closeSql();
  await container?.stop();
  if (originalDatabaseUrl === undefined) delete process.env.OVERFLOW_DATABASE_URL;
  else process.env.OVERFLOW_DATABASE_URL = originalDatabaseUrl;
});

type Account = { id: string; githubId: number; login: string };
type Repository = { id: string; ownerName: string; githubId: number; sponsor: Account };

async function account(): Promise<Account> {
  const githubId = externalId++;
  const login = `teamwork-${githubId}`;
  const [row] = await sql<{ id: string }[]>`insert into users (github_user_id, github_login) values (${githubId}, ${login}) returning id`;
  return { id: row.id, githubId, login };
}

async function repository(sponsor: Account, provider: "github" | "gitlab" = "github"): Promise<Repository> {
  const githubId = externalId++;
  const ownerName = `team-owner/repo-${githubId}`;
  const [row] = await sql<{ id: string }[]>`insert into registered_repositories
    (github_repository_id, owner_name, sponsor_id, visibility, github_webhook_id, difficulty_scheme, provider, instance_url, forge_project_id)
    values (${githubId}, ${ownerName}, ${sponsor.id}, 'PUBLIC', ${githubId}, ${sql.json(validDifficultyScheme())}, ${provider},
      ${provider === "gitlab" ? INSTANCE : null}, ${provider === "gitlab" ? githubId : null}) returning id`;
  return { id: row.id, ownerName, githubId, sponsor };
}

/** A team led by `lead` since January, with each member's membership history written as given. */
async function team(lead: Account, ...members: [Account, string, string?][]): Promise<string> {
  const [row] = await sql<{ id: string }[]>`insert into teams (lead_id, name, created_at)
    values (${lead.id}, ${`team ${externalId++}`}, '2026-01-01T00:00:00Z') returning id`;
  for (const [member, joinedAt, leftAt] of [[lead, "2026-01-01T00:00:00Z"], ...members] as [Account, string, string?][]) {
    await sql`insert into team_memberships (team_id, user_id, joined_at, left_at) values (${row.id}, ${member.id}, ${joinedAt}, ${leftAt ?? null})`;
  }
  return row.id;
}

function pullRequest(repo: Repository, author: { login: string; githubId: number }): GitHubPullRequest {
  const id = externalId++;
  return { id, number: id, title: "Team work", body: "", url: `https://github.com/${repo.ownerName}/pull/${id}`, state: "MERGED",
    mergedAt, mergeCommitOid: "a".repeat(40), finalCommitAt: "2026-09-01T11:00:00Z", authorLogin: author.login,
    authorGitHubUserId: author.githubId, repositoryGitHubId: repo.githubId, repositoryNameWithOwner: repo.ownerName };
}

/** A closed issue the sponsor priced at delivered/6, closed by `pr`. */
function closedIssue(repo: Repository, pr: GitHubPullRequest): GitHubIssue {
  const id = externalId++;
  const sponsor = { actorLogin: repo.sponsor.login, actorGitHubUserId: repo.sponsor.githubId };
  return { id, number: id, title: "Sponsored work", body: "", url: `https://github.com/${repo.ownerName}/issues/${id}`, state: "CLOSED",
    stateReason: "COMPLETED", updatedAt: "2026-09-01T12:05:00Z", createdAt: "2026-08-30T09:00:00Z", closedAt: "2026-09-01T12:05:00Z",
    authorLogin: repo.sponsor.login, authorGitHubUserId: repo.sponsor.githubId, claimAssigneeGitHubLogin: null,
    claimAssigneeGitHubUserId: null, labels: ["M", "delivered/6"], closingPullRequests: [pr],
    history: [
      { kind: "LABELED", id: `opening-${id}`, ...sponsor, label: "M", createdAt: "2026-08-30T10:00:00Z" },
      { kind: "LABELED", id: `actual-${id}`, ...sponsor, label: "delivered/6", createdAt: "2026-09-01T11:30:00Z" },
    ],
    comments: [{ id: `rationale-${id}`, databaseId: id, authorLogin: repo.sponsor.login, authorGitHubUserId: repo.sponsor.githubId,
      body: "Settled after reading the diff.", createdAt: "2026-09-01T11:40:00Z", lastEditedAt: null }] };
}

/** One real reconciliation of `repo` from `issues`, each pull request in `reviewed` carrying one review round. */
async function reconcile(repo: Repository, issues: GitHubIssue[], reviewed: GitHubPullRequest[] = []): Promise<void> {
  const store = new PostgresFoldStore(sql);
  vi.spyOn(store, "getGitHubAccessToken").mockResolvedValue("test-auth");
  await store.withRepositoryReconciliation(repo.id, () => store.setReconciliationCooldown(repo.id, null));
  const reviewedNumbers = new Set(reviewed.map((pr) => pr.number));
  const github = {
    getRepositoryById: verifiedRepositoryAt(repo.ownerName), listIssues: async () => issues, listOpenIssueIds: async () => issues.filter(({ state }) => state === "OPEN").map(({ id }) => id), getIssue: async () => null,
    getPullRequestClosingIssues: async () => [], getPullRequestDiff: async (_repo: unknown, number: number) => `diff ${number}`,
    getPullRequestReviews: async (_repo: unknown, number: number) => reviewedNumbers.has(number)
      ? [{ id: number, state: "CHANGES_REQUESTED" as const, submittedAt: "2026-09-01T10:00:00Z", dismissal: null }] : [],
  };
  expect(await reconcileRepository({ store, github }, repo.id, { reason: "SWEEP" })).toMatchObject({ skipped: false });
}

async function settlementOf(pr: { id: number }) {
  const [row] = await sql<{ id: string; issue_id: string; pull_request_id: string; status: string; creditor_id: string | null;
    team_id: string | null; credits: number }[]>`
    select settlements.id, settlements.issue_id, settlements.pull_request_id, settlements.status::text as status,
      settlements.creditor_id, settlements.team_id, settlements.credits
    from settlements join pull_requests on pull_requests.id = settlements.pull_request_id
    where pull_requests.github_pull_request_id = ${pr.id}`;
  return row;
}

async function calibrationUsersOf(pr: { id: number }) {
  return (await sql<{ user_id: string }[]>`select self_work_calibrations.user_id from self_work_calibrations
    join pull_requests on pull_requests.id = self_work_calibrations.pull_request_id
    where pull_requests.github_pull_request_id = ${pr.id}`).map((row) => row.user_id);
}

describe("a reconciled settlement of a team member's merged closing pull request", () => {
  it("credits the merge-time team, and every other author as today, through overrides, distributions and disputes", async () => {
    const [sponsor, lead, member, joinedLater, departed, outsider, moderator] = await Promise.all(Array.from({ length: 7 }, account));
    const teamId = await team(lead, [member, "2026-08-01T00:00:00Z"], [joinedLater, "2026-09-02T00:00:00Z"],
      [departed, "2026-07-01T00:00:00Z", "2026-08-15T00:00:00Z"]);
    const repo = await repository(sponsor);
    const prs = [member, joinedLater, departed, outsider].map((author) => pullRequest(repo, author));
    const issues = prs.map((pr) => closedIssue(repo, pr));
    await reconcile(repo, issues, [prs[0]!]);

    expect(await Promise.all(prs.map(settlementOf))).toEqual([
      expect.objectContaining({ status: "SETTLED", creditor_id: member.id, team_id: teamId, credits: 5 }),
      expect.objectContaining({ status: "SETTLED", creditor_id: joinedLater.id, team_id: null, credits: 6 }),
      expect.objectContaining({ status: "SETTLED", creditor_id: departed.id, team_id: null, credits: 6 }),
      expect.objectContaining({ status: "SETTLED", creditor_id: outsider.id, team_id: null, credits: 6 }),
    ]);
    expect(await balancesOf(sql, teamId, member.id, joinedLater.id, departed.id, outsider.id, sponsor.id)).toEqual([5, 0, 6, 6, 6, -23]);

    // An unchanged team settlement records no change; a team change alone is one, restored and recorded.
    const teamSettlement = (await settlementOf(prs[0]!))!;
    const changes = () => sql`select before_state->'teamId' as before, after_state->>'teamId' as after from reconciliation_changes
      where pull_request_id = ${teamSettlement.pull_request_id} and change_kind = 'CHANGE'`;
    await reconcile(repo, issues, [prs[0]!]);
    expect(await changes()).toEqual([]);
    await sql`update settlements set team_id = null where id = ${teamSettlement.id}`;
    await reconcile(repo, issues, [prs[0]!]);
    expect(await settlementOf(prs[0]!)).toMatchObject({ team_id: teamId, credits: 5 });
    expect(await changes()).toEqual([{ before: null, after: teamId }]);

    // A moderator's correction changes the credits, never the merge-time team.
    const overrides = new PostgresSettlementOverrideStore(sql);
    const request = await overrides.createRequest({ requesterId: member.id, target: { kind: "settlement", settlementId: teamSettlement.id },
      reason: "Delivered less than labelled." });
    if (request.kind !== "ok") throw new Error(`override refused: ${request.kind}`);
    await overrides.decideRequest({ actorId: moderator.id, requestId: request.value.id, decision: "GRANT", settledPoints: 3, reason: "Three." });
    await reconcile(repo, issues, [prs[0]!]);
    expect(await settlementOf(prs[0]!)).toMatchObject({ status: "SETTLED", team_id: teamId, credits: 2 });
    expect(await balancesOf(sql, teamId, member.id)).toEqual([2, 0]);

    // Distributed points stay with the member when a granted dispute then reverses the team's landing.
    expect(await new PostgresTeamStore(sql).distributeTeamPoints(lead.id, member.id, 2)).toMatchObject({ kind: "ok" });
    const [closed] = await sql<{ id: string }[]>`insert into pull_requests (github_pull_request_id, repository_id, issue_id,
      pull_request_number, url, title, body, author_id, state) values (${externalId}, ${repo.id}, ${teamSettlement.issue_id}, ${externalId++},
      'https://example.test/closed', 'original', '', ${outsider.id}, 'CLOSED') returning id`;
    await sql`insert into closed_pr_dispute_requests (contributor_id, pull_request_id, issue_id, landed_pull_request_id, request_reason,
      state, decision, decided_by, decided_reason, decided_at, moderator_figure, awarded_points)
      values (${outsider.id}, ${closed.id}, ${teamSettlement.issue_id}, ${teamSettlement.pull_request_id}, 'My work landed.',
        'DECIDED', 'GRANTED', ${moderator.id}, 'Copied.', '2026-10-01T00:00:00Z', 6, 6)`;
    expect(await balancesOf(sql, teamId, member.id)).toEqual([-2, 2]);
  });

  it("shows a team settlement to its author and the team's lead with the team's name, and no other row to the lead", async () => {
    const [sponsor, lead, member, outsider] = await Promise.all(Array.from({ length: 4 }, account));
    const teamId = await team(lead, [member, "2026-08-01T00:00:00Z"]);
    const repo = await repository(sponsor);
    const prs = [member, outsider].map((author) => pullRequest(repo, author));
    await reconcile(repo, prs.map((pr) => closedIssue(repo, pr)));

    expect(await balancesOf(sql, teamId, member.id, outsider.id)).toEqual([6, 0, 6]);
    for (const [author, pr, effect] of [[member, prs[0]!, 0], [outsider, prs[1]!, 6]] as const) {
      const settlement = (await settlementOf(pr))!;
      const shown = { balanceEffect: effect, teamName: effect === 0 ? expect.stringMatching(/^team /) : null };
      expect(await listSettlementHistory(author.id)).toEqual([expect.objectContaining(shown)]);
      expect(await getSettlementProof(author.id, settlement.id)).toMatchObject({ ...shown, viewerCanRequestCorrection: true });
      expect(await getSettlementProof(sponsor.id, settlement.id)).toMatchObject({ balanceEffect: -6, teamName: null, viewerCanRequestCorrection: true });
    }
    const [own, other] = [(await settlementOf(prs[0]!))!, (await settlementOf(prs[1]!))!];
    expect(await listSettlementHistory(lead.id)).toEqual([expect.objectContaining({ id: own.id, balanceEffect: 0, teamName: expect.stringMatching(/^team /) })]);
    expect(await getSettlementProof(lead.id, own.id)).toMatchObject({ teamName: expect.stringMatching(/^team /), viewerCanRequestCorrection: false });
    expect(await getSettlementProof(lead.id, other.id)).toBeNull();
  });

  it("settles as self-work in a teammate's repository, and to the team in any other sponsor's", async () => {
    const [lead, author, teammate, otherTeamLead, otherTeamSponsor, formerTeammate] = await Promise.all(Array.from({ length: 6 }, account));
    const teamId = await team(lead, [author, "2026-08-01T00:00:00Z"], [teammate, "2026-07-01T00:00:00Z"],
      [formerTeammate, "2026-07-01T00:00:00Z", "2026-08-31T00:00:00Z"]);
    await team(otherTeamLead, [otherTeamSponsor, "2026-07-01T00:00:00Z"]);
    const [own, other, former] = [await repository(teammate), await repository(otherTeamSponsor), await repository(formerTeammate)];
    const [ownPr, otherPr, formerPr] = [own, other, former].map((repo) => pullRequest(repo, author));
    await reconcile(own, [closedIssue(own, ownPr!)]);
    await reconcile(other, [closedIssue(other, otherPr!)]);
    await reconcile(former, [closedIssue(former, formerPr!)]);

    expect(await settlementOf(ownPr!)).toBeUndefined();
    expect(await calibrationUsersOf(ownPr!)).toEqual([teammate.id]);
    expect(await settlementOf(otherPr!)).toMatchObject({ creditor_id: author.id, team_id: teamId, credits: 6 });
    expect(await settlementOf(formerPr!)).toMatchObject({ creditor_id: author.id, team_id: teamId, credits: 6 });
    expect(await balancesOf(sql, teamId, author.id, teammate.id)).toEqual([12, 0, 0]);
  });
});

describe("an identity claim of a team member's UNCLAIMED settlement", () => {
  it("lands the claimed GitHub work on the merge-time team, and a teammate-sponsored one as the sponsor's self-work", async () => {
    const [sponsor, lead, claimant, teammate] = await Promise.all(Array.from({ length: 4 }, account));
    const teamId = await team(lead, [claimant, "2026-08-01T00:00:00Z"], [teammate, "2026-07-01T00:00:00Z"]);
    const [repo, own] = [await repository(sponsor), await repository(teammate)];
    // GitHub reports an id no account carries yet, so both settlements fold UNCLAIMED.
    const unbound = { login: claimant.login, githubId: externalId++ };
    const [pr, ownPr] = [pullRequest(repo, unbound), pullRequest(own, unbound)];
    await reconcile(repo, [closedIssue(repo, pr)]);
    await reconcile(own, [closedIssue(own, ownPr)]);
    expect(await settlementOf(pr)).toMatchObject({ status: "UNCLAIMED", creditor_id: null, team_id: null });
    expect(await settlementOf(ownPr)).toMatchObject({ status: "UNCLAIMED", team_id: null });

    await sql`update users set github_user_id = ${unbound.githubId} where id = ${claimant.id}`;
    await claimGitHubIdentity(sql, claimant.id, unbound.githubId);
    expect(await settlementOf(pr)).toMatchObject({ status: "SETTLED", creditor_id: claimant.id, team_id: teamId, credits: 6 });
    expect(await settlementOf(ownPr)).toBeUndefined();
    expect(await calibrationUsersOf(ownPr)).toEqual([teammate.id]);
    expect(await balancesOf(sql, teamId, claimant.id)).toEqual([6, 0]);
  });

  it("re-resolves a stale fold the same way before it is published", async () => {
    const [sponsor, lead, claimant, teammate, departed, joinedLater, formerTeammate, joinedAtMerge, sponsorJoinedAtMerge,
      sponsorLeftAtMerge, sponsorJoinedLater, tied, otherLead, tiedReversed] = await Promise.all(Array.from({ length: 14 }, account));
    // Each SQL bound has a near miss at the merge instant, for the claimant's team and for the sponsor's membership of it.
    const teamId = await team(lead, [claimant, "2026-08-01T00:00:00Z"], [teammate, "2026-07-01T00:00:00Z"],
      [departed, "2026-07-01T00:00:00Z", mergedAt], [joinedLater, "2026-09-01T12:00:01Z"],
      [formerTeammate, "2026-07-01T00:00:00Z", "2026-09-01T11:59:59Z"], [joinedAtMerge, mergedAt],
      [sponsorJoinedAtMerge, mergedAt], [sponsorLeftAtMerge, "2026-07-01T00:00:00Z", mergedAt], [sponsorJoinedLater, "2026-09-01T12:00:01Z"],
      [tied, "2026-08-10T00:00:00Z", "2026-09-02T00:00:00Z"]);
    // Two rows joined at one instant both cover the merge: the greater team id decides, as in the fold.
    const otherTeamId = await team(otherLead, [tied, "2026-08-10T00:00:00Z"]);
    // The same tie written the other way round, so no row order, first or last, can pass for the tie-break.
    await sql`insert into team_memberships (team_id, user_id, joined_at) values (${otherTeamId}, ${tiedReversed.id}, '2026-08-10T00:00:00Z')`;
    await sql`insert into team_memberships (team_id, user_id, joined_at, left_at)
      values (${teamId}, ${tiedReversed.id}, '2026-08-10T00:00:00Z', '2026-09-02T00:00:00Z')`;
    const unclaimed = (githubIssueId: number, debtorId: string, author = claimant): FoldSettlement => ({
      githubIssueId, githubPullRequestId: githubIssueId + 1, provider: "github", instanceUrl: null, creditorId: null,
      creditorGitHubLogin: author.login, creditorGitHubUserId: author.githubId, debtorId, openingComparisonPoints: 5,
      settledLabel: "delivered/6", settledPoints: 6, settledLabelEventId: "label", settledLabelActorLogin: "sponsor",
      settledLabelAppliedAt: mergedAt, settledRationaleCommentId: "comment", settledRationaleActorLogin: "sponsor",
      settledRationaleCommentedAt: mergedAt, mergeCommitOid: "a".repeat(40), mergedAt, reviewRounds: 1, credits: 5,
      proofSha256: "b".repeat(64), status: "UNCLAIMED",
    });
    const stale: FoldResult = { issues: [], pullRequests: [], selfWorkCalibrations: [], unwritableClosures: [], policyViolations: [],
      ledgerEntries: [], settlements: [unclaimed(1, sponsor.id), unclaimed(3, teammate.id), unclaimed(5, sponsor.id, departed),
        unclaimed(7, sponsor.id, joinedLater), unclaimed(9, formerTeammate.id), unclaimed(11, sponsor.id, joinedAtMerge),
        unclaimed(13, sponsorJoinedAtMerge.id), unclaimed(15, sponsorLeftAtMerge.id), unclaimed(17, sponsorJoinedLater.id),
        unclaimed(19, sponsor.id, tied), unclaimed(21, sponsor.id, tiedReversed)] };

    const repo = await repository(sponsor);
    const resolved = await sql.begin((transaction) => reResolveIdentityClaims(transaction, repo.id, stale)) as FoldResult;
    await expect(sql.begin((transaction) => reResolveIdentityClaims(transaction, randomUUID(), stale))).rejects.toThrow("no registration");
    expect(resolved.settlements).toEqual([
      { ...unclaimed(1, sponsor.id), creditorId: claimant.id, teamId, status: "SETTLED", credits: 5 },
      { ...unclaimed(5, sponsor.id, departed), creditorId: departed.id, status: "SETTLED", credits: 5 },
      { ...unclaimed(7, sponsor.id, joinedLater), creditorId: joinedLater.id, status: "SETTLED", credits: 5 },
      { ...unclaimed(9, formerTeammate.id), creditorId: claimant.id, teamId, status: "SETTLED", credits: 5 },
      { ...unclaimed(11, sponsor.id, joinedAtMerge), creditorId: joinedAtMerge.id, teamId, status: "SETTLED", credits: 5 },
      { ...unclaimed(15, sponsorLeftAtMerge.id), creditorId: claimant.id, teamId, status: "SETTLED", credits: 5 },
      { ...unclaimed(17, sponsorJoinedLater.id), creditorId: claimant.id, teamId, status: "SETTLED", credits: 5 },
      { ...unclaimed(19, sponsor.id, tied), creditorId: tied.id, teamId: [teamId, otherTeamId].sort()[1], status: "SETTLED", credits: 5 },
      { ...unclaimed(21, sponsor.id, tiedReversed), creditorId: tiedReversed.id, teamId: [teamId, otherTeamId].sort()[1], status: "SETTLED", credits: 5 },
    ]);
    expect(resolved.selfWorkCalibrations).toEqual([
      expect.objectContaining({ githubIssueId: 3, userId: teammate.id, actualPoints: 6 }),
      expect.objectContaining({ githubIssueId: 13, userId: sponsorJoinedAtMerge.id, actualPoints: 6 }),
    ]);
  });

  it("lands a linked GitLab identity's claimed work on the team, which the fold's lookup also reads", async () => {
    const [sponsor, lead, claimant] = await Promise.all(Array.from({ length: 3 }, account));
    const teamId = await team(lead, [claimant, "2026-08-01T00:00:00Z"]);
    const repo = await repository(sponsor, "gitlab");
    const forgeUserId = externalId++;
    const [issue] = await sql<{ id: string }[]>`insert into issues (github_issue_id, repository_id, issue_number, title, body, url, state,
      opening_label, opening_comparison_points, opening_reserve_points)
      values (${externalId}, ${repo.id}, ${externalId++}, 'GitLab work', '', 'https://example.test/i', 'CLOSED', 'M', 5, 5) returning id`;
    const [mr] = await sql<{ id: string }[]>`insert into pull_requests (github_pull_request_id, repository_id, issue_id, pull_request_number,
      url, title, body, state, merged_at) values (${externalId}, ${repo.id}, ${issue.id}, ${externalId++}, 'https://example.test/mr', 'mr', '',
      'MERGED', ${mergedAt}) returning id`;
    await sql`insert into pull_request_issues (pull_request_id, issue_id, repository_id) values (${mr.id}, ${issue.id}, ${repo.id})`;
    await sql`insert into settlements (pull_request_id, issue_id, creditor_github_login, creditor_github_user_id, debtor_id,
      opening_comparison_points, settled_points, review_rounds, credits, proof_sha256, status, provider, instance_url)
      values (${mr.id}, ${issue.id}, 'gitlabber', ${forgeUserId}, ${sponsor.id}, 5, 6, 0, 6, ${"c".repeat(64)}, 'UNCLAIMED', 'gitlab', ${INSTANCE})`;

    await claimForgeIdentity(sql, { userId: claimant.id, instanceUrl: INSTANCE, forgeUserId });
    expect(await sql`select status::text as status, creditor_id, team_id from settlements where pull_request_id = ${mr.id}`)
      .toEqual([{ status: "SETTLED", creditor_id: claimant.id, team_id: teamId }]);

    await sql`insert into user_forge_identities (user_id, provider, instance_url, forge_user_id, forge_login, encrypted_token, verified_at)
      values (${claimant.id}, 'gitlab', ${INSTANCE}, ${forgeUserId}, 'gitlabber', 'v1.test.envelope', now())`;
    const [identity] = await new PostgresFoldStore(sql).findForgeIdentitiesByForgeUserIds(repo.id, [forgeUserId]);
    expect(identity?.user.teamMemberships).toEqual([{ teamId, joinedAt: "2026-08-01T00:00:00.000000Z", leftAt: null }]);
  });
});

describe("an invited account's credit", () => {
  it("lands on its own balance until it accepts, on the team's while it is a member, and on its own again once it leaves", async () => {
    const [sponsor, lead, invited] = await Promise.all(Array.from({ length: 3 }, account));
    const teamId = await team(lead);
    const store = new PostgresTeamStore(sql);
    const [{ day }] = await sql<{ day: string }[]>`select (now() + interval '1 day')::date::text as day`;
    const settleWork = async () => {
      const repo = await repository(sponsor);
      const pr = pullRequest(repo, invited);
      await reconcile(repo, [JSON.parse(JSON.stringify(closedIssue(repo, pr)).replaceAll("2026-09-01", day)) as GitHubIssue]);
      return settlementOf(pr);
    };
    expect(await store.inviteTeamMember(lead.id, invited.login)).toMatchObject({ kind: "ok" });
    expect(await settleWork()).toMatchObject({ creditor_id: invited.id, team_id: null, credits: 6 });
    await joinTeam(store, lead, teamId, invited);
    expect(await settleWork()).toMatchObject({ creditor_id: invited.id, team_id: teamId, credits: 6 });
    expect(await store.removeTeamMember(invited.id, invited.id)).toMatchObject({ kind: "ok" });
    expect(await settleWork()).toMatchObject({ creditor_id: invited.id, team_id: null, credits: 6 });
    expect(await balancesOf(sql, teamId, invited.id)).toEqual([6, 12]);
  });
});

describe("a team lead's account deletion", () => {
  it.each([["deletion", "lead"], ["data-subject removal", "lead"], ["deletion", "invited"], ["data-subject removal", "invited"]] as const)(
    "%s of the %s account removes the open invitations naming it, and refuses an acceptance and an invitation that waited on it",
    async (path, erasedRole) => {
    const [lead, invited, otherLead, bystander] = await Promise.all(Array.from({ length: 4 }, account));
    const [teamId, otherTeamId] = [await team(lead), await team(otherLead)];
    const store = new PostgresTeamStore(sql);
    for (const [from, to] of [[lead, invited], [lead, bystander], [otherLead, invited]] as const) {
      expect(await store.inviteTeamMember(from.id, to.login)).toMatchObject({ kind: "ok" });
    }
    const erased = erasedRole === "lead" ? lead : invited;
    const person = { provider: "github", forgeId: erased.githubId } as const;
    expect(await removeForgePerson(sql, person, { confirm: false })).toMatchObject({ kind: "PLANNED", perStore: { teamInvitations: 2 } });
    await sql`insert into api_tokens (user_id, token_hash) values (${erased.id}, ${createHash("sha256").update(erased.login).digest()})`;
    // Parks the erasure at its token write, which holds the team's and the account's locks.
    const release = await holding(sql, (tx) => tx`select 1 from api_tokens where user_id = ${erased.id} for update`);
    let settled = 0;
    const count = () => { settled += 1; };
    const erasure = (path === "deletion" ? deleteAccount(sql, erased.githubId, { confirm: true })
      : removeForgePerson(sql, person, { confirm: true })).finally(count);
    await lockWaiters(sql, 1, () => settled > 0);
    const acceptance = store.acceptInvitation(invited.id, teamId).finally(count);
    await lockWaiters(sql, 2, () => settled > 0);
    const invitation = store.inviteTeamMember(erasedRole === "lead" ? lead.id : otherLead.id, invited.login).finally(count);
    await lockWaiters(sql, 3, () => settled > 0);
    await release();
    expect(await erasure).toMatchObject(path === "deletion" ? { kind: "DELETED" } : { kind: "REMOVED", perStore: { teamInvitations: 2 } });
    expect(await acceptance).toEqual({ kind: "not_invited" });
    expect(await invitation).toEqual({ kind: erasedRole === "lead" ? "not_lead" : "not_found" });
    const open = await sql`select team_id, user_id from team_invitations where team_id in (${teamId}, ${otherTeamId})`;
    expect([...open]).toEqual([erasedRole === "lead" ? { team_id: otherTeamId, user_id: invited.id } : { team_id: teamId, user_id: bystander.id }]);
  });

  it("is refused while the team holds another member or credit, and once cleared leaves the member's later work its own", async () => {
    const [sponsor, lead, member] = await Promise.all(Array.from({ length: 3 }, account));
    const teamId = await team(lead, [member, "2026-08-01T00:00:00Z"]);
    const [{ name }] = await sql<{ name: string }[]>`select name from teams where id = ${teamId}`;
    const repo = await repository(sponsor);
    const store = new PostgresTeamStore(sql);
    const issues = [closedIssue(repo, pullRequest(repo, member))];
    await reconcile(repo, issues);
    expect(await balancesOf(sql, teamId, member.id)).toEqual([6, 0]);
    const leadRow = () => sql`select github_login, deleted_at from users where id = ${lead.id}`;
    const before = await leadRow();
    const blocked = { kind: "TEAM_LEAD_BLOCKED", githubUserId: lead.githubId, team: { id: teamId, name } };
    expect(await deleteAccount(sql, lead.githubId, { confirm: true })).toEqual(blocked);
    // The member alone still blocks once the balance is distributed.
    expect(await store.distributeTeamPoints(lead.id, member.id, 6)).toMatchObject({ kind: "ok" });
    expect(await deleteAccount(sql, lead.githubId, { confirm: true })).toEqual(blocked);
    expect(await leadRow()).toEqual(before);
    expect(await store.removeTeamMember(lead.id, member.id)).toMatchObject({ kind: "ok" });

    // An invitation that waits on the deletion's team lock reads the lead deleted once it gets the lock.
    const release = await holding(sql, (tx) => tx`select 1 from users where id = ${lead.id} for key share`);
    let settled = 0;
    const deletion = deleteAccount(sql, lead.githubId, { confirm: true }).finally(() => { settled += 1; });
    await lockWaiters(sql, 1, () => settled > 0);
    const add = store.inviteTeamMember(lead.id, member.login).finally(() => { settled += 1; });
    await lockWaiters(sql, 2, () => settled > 0);
    await release();
    expect(await deletion).toMatchObject({ kind: "DELETED" });
    expect(await add).toEqual({ kind: "not_lead" });
    expect(await store.getTeamForAccount(member.id)).toBeNull();

    // A merge after the removal settles to the member, never to the deleted lead's team.
    const [{ day }] = await sql<{ day: string }[]>`select (now() + interval '1 day')::date::text as day`;
    const later = closedIssue(repo, pullRequest(repo, member));
    issues.push(JSON.parse(JSON.stringify(later).replaceAll("2026-09-01", day)) as GitHubIssue);
    await reconcile(repo, issues);
    expect(await settlementOf(later.closingPullRequests[0]!)).toMatchObject({ creditor_id: member.id, team_id: null, credits: 6 });
    expect(await balancesOf(sql, teamId, member.id)).toEqual([0, 12]);
  });

  it.each([["deletion", "createTeam"], ["data-subject removal", "createTeam"], ["deletion", "sign-in"], ["data-subject removal", "sign-in"]])(
    "%s waits out a %s holding the lead's row and locks the team, so a member invited meanwhile is refused", async (path, race) => {
    const [lead, member] = await Promise.all([account(), account()]);
    // A deleted lead re-deleted while it signs in again: only a lock over every matched account, live or not, sees the team.
    if (race === "sign-in") {
      await team(lead);
      expect(await deleteAccount(sql, lead.githubId, { confirm: true })).toMatchObject({ kind: "DELETED" });
    }
    await sql`insert into api_tokens (user_id, token_hash) values (${lead.id}, ${createHash("sha256").update(lead.login).digest()})`;
    // Parks the deletion at its token write, after its blocking read, so the invitation can only run while it is open.
    const releaseToken = await holding(sql, (tx) => tx`select 1 from api_tokens where user_id = ${lead.id} for update`);
    // Stands in for the sign-in's upsert, or for createTeam creating a team the deletion's first team lock cannot see.
    const releaseTeam = await holding(sql, async (tx) => {
      if (race === "sign-in") return tx`update users set deleted_at = null where id = ${lead.id}`;
      await tx`select 1 from users where id = ${lead.id} for update`;
      const [created] = await tx<{ id: string }[]>`insert into teams (lead_id, name) values (${lead.id}, ${`late ${lead.githubId}`}) returning id`;
      await tx`insert into team_memberships (team_id, user_id) values (${created!.id}, ${lead.id})`;
    });
    let settled = 0;
    const deletion = (path === "deletion" ? deleteAccount(sql, lead.githubId, { confirm: true })
      : removeForgePerson(sql, { provider: "github", forgeId: lead.githubId }, { confirm: true })).finally(() => { settled += 1; });
    await lockWaiters(sql, 1, () => settled > 0);
    await releaseTeam();
    await lockWaiters(sql, 1, () => settled > 0, "%delete from api_tokens%");
    const add = new PostgresTeamStore(sql).inviteTeamMember(lead.id, member.login).finally(() => { settled += 1; });
    await lockWaiters(sql, 2, () => settled > 0);
    await releaseToken();
    expect(await deletion).toMatchObject({ kind: path === "deletion" ? "DELETED" : "REMOVED" });
    expect(await add).toEqual({ kind: "not_lead" });
  });

  it.each([["deletion", false], ["data-subject removal", false], ["deletion", true], ["data-subject removal", true]] as const)(
    "%s of a deleted lead whose team a late merge credited, signing in meanwhile: %s", async (path, signsIn) => {
    const [sponsor, lead, member] = await Promise.all(Array.from({ length: 3 }, account));
    const teamId = await team(lead, [member, "2026-08-01T00:00:00Z", "2026-09-02T00:00:00Z"]);
    expect(await deleteAccount(sql, lead.githubId, { confirm: true })).toMatchObject({ kind: "DELETED" });
    const repo = await repository(sponsor);
    await reconcile(repo, [closedIssue(repo, pullRequest(repo, member))]);
    expect(await balancesOf(sql, teamId)).toEqual([6]);
    // Stands in for the sign-in's upsert; a key-share account lock would read the lead still deleted and let it through.
    const releaseSignIn = signsIn ? await holding(sql, (tx) => tx`update users set deleted_at = null where id = ${lead.id}`) : async () => undefined;
    let settled = 0;
    const deletion = (path === "deletion" ? deleteAccount(sql, lead.githubId, { confirm: true })
      : removeForgePerson(sql, { provider: "github", forgeId: lead.githubId }, { confirm: true })).finally(() => { settled += 1; });
    if (signsIn) await lockWaiters(sql, 1, () => settled > 0);
    await releaseSignIn();
    // A deleted lead's account is erased as before; one the sign-in made live is refused.
    expect(await deletion).toMatchObject(signsIn ? { kind: "TEAM_LEAD_BLOCKED" }
      : path === "deletion" ? { kind: "DELETED", alreadyDeleted: true } : { kind: "REMOVED" });
    // A release takes only a live lead's team, so a deleted lead's credited team needs no allocation.
    if (!signsIn) expect(await erase(path, lead, false, [])).toMatchObject({ kind: "PLANNED", teamRelease: [] });
  });

  it("locks the led team before the account row, so the lead's distribution to itself cannot deadlock it", async () => {
    const [sponsor, lead] = await Promise.all(Array.from({ length: 2 }, account));
    const teamId = await team(lead);
    const repo = await repository(sponsor);
    await reconcile(repo, [closedIssue(repo, pullRequest(repo, lead))]);
    // Both queue on a held team lock, the distribution first: it takes the team row, then key-shares the lead's row.
    const release = await holding(sql, (tx) => tx`select 1 from teams where id = ${teamId} for no key update`);
    let settled = 0;
    const distribution = new PostgresTeamStore(sql).distributeTeamPoints(lead.id, lead.id, 6).finally(() => { settled += 1; });
    await lockWaiters(sql, 1, () => settled > 0);
    const deletion = deleteAccount(sql, lead.githubId, { confirm: true }).finally(() => { settled += 1; });
    await lockWaiters(sql, 2, () => settled > 0);
    await release();
    expect(await distribution).toMatchObject({ kind: "ok" });
    expect(await deletion).toMatchObject({ kind: "DELETED" });
    expect(await balancesOf(sql, teamId, lead.id)).toEqual([0, 6]);
  });

  type Arrange = (lead: Account, teamId: string, sponsor: Account) => Promise<unknown>;
  const balanceOfOne: Arrange = async (lead, teamId, sponsor) => {
    const repo = await repository(sponsor);
    await reconcile(repo, [closedIssue(repo, pullRequest(repo, lead))]);
    expect(await new PostgresTeamStore(sql).distributeTeamPoints(lead.id, lead.id, 5)).toMatchObject({ kind: "ok" });
  };
  // The released column: a confirmed erasure releasing the team with the whole positive balance stated for the lead.
  it.each<[string, string, Arrange, number, string]>([
    // No lead action drives a team negative (a granted dispute can): an over-distribution stands in for it.
    ["a negative balance", "PLANNED", (lead, teamId) => sql`insert into team_distributions (team_id, member_id, points) values (${teamId}, ${lead.id}, 1)`, 0, "DELETED"],
    ["a zero balance", "PLANNED", async () => undefined, 0, "DELETED"],
    ["a balance of one", "TEAM_LEAD_BLOCKED", balanceOfOne, 1, "DELETED"],
    ["a deleted member's open membership", "TEAM_LEAD_BLOCKED", async (_lead, teamId) => {
      const member = await account();
      await sql`insert into team_memberships (team_id, user_id) values (${teamId}, ${member.id})`;
      expect(await deleteAccount(sql, member.githubId, { confirm: true })).toMatchObject({ kind: "DELETED" });
    }, 0, "DELETED"],
    ["a balance of one beside a live registration it sponsors", "SPONSOR_BLOCKED", async (lead, teamId, sponsor) => {
      await balanceOfOne(lead, teamId, sponsor);
      await repository(lead);
    }, 1, "SPONSOR_BLOCKED"],
  ])("answers a lead's deletion with %s as %s", async (_label, kind, arrange, points, released) => {
    const [sponsor, lead] = await Promise.all(Array.from({ length: 2 }, account));
    const teamId = await team(lead);
    await arrange(lead, teamId, sponsor);
    expect(await deleteAccount(sql, lead.githubId, { confirm: false })).toMatchObject({ kind });
    const before = await stateOf(teamId, lead);
    for (const path of released === "SPONSOR_BLOCKED" ? ["data-subject removal", "deletion"] : ["deletion"]) {
      expect(await erase(path, lead, true, [[lead, points]])).toMatchObject({ kind: released });
    }
    if (released === "SPONSOR_BLOCKED") expect(await stateOf(teamId, lead)).toEqual(before);
    else expect(await sql`select count(*)::int as open from team_memberships where team_id = ${teamId} and left_at is null`).toEqual([{ open: 1 }]);
  });
});

/** The release's whole footprint on one team and its lead: distributions, memberships, the lead and whether it is live. */
const stateOf = (teamId: string, lead: Account) => sql`select
  (select json_agg(json_build_array(member_id, points) order by points) from team_distributions where team_id = ${teamId}) as distributions,
  (select json_agg(json_build_array(user_id, left_at is null) order by joined_at) from team_memberships where team_id = ${teamId}) as memberships,
  (select lead_id from teams where id = ${teamId}) as lead, (select deleted_at is null from users where id = ${lead.id}) as live`;

/** An allocation of `points` to each account, given as an Account or a bare id. */
const allot = (...entries: [Account | string, number][]) => ({ allocation: entries.map(([who, points]) => ({ accountId: typeof who === "string" ? who : who.id, points })) });

/** `who` as a settlement fixture's party, its work in `repo`. */
const holderOf = (who: Account, repo: Repository) => ({ id: who.id, login: who.login, repositoryId: repo.id, ownerName: repo.ownerName });

/** The operator's erasure of `lead` through either path, releasing its team by `allocation` when one is given. */
function erase(path: string, lead: Account, confirm: boolean, allocation?: [Account | string, number][]) {
  const options = { confirm, ...allocation && { releaseTeams: allot(...allocation) } };
  return path === "deletion" ? deleteAccount(sql, lead.githubId, options) : removeForgePerson(sql, { provider: "github", forgeId: lead.githubId }, options);
}

describe("an operator's erasure that releases the lead's team", () => {
  it.each([["deletion", true, 4, 2], ["data-subject removal", true, 1, 5], ["deletion", false, 6, 0], ["data-subject removal", true, 6, 0]] as const)(
    "%s (another member: %s) distributes %s to the lead and %s to the member, ends every other membership and erases the lead", async (path, withMember, leadPoints, memberPoints) => {
    const [sponsor, lead, member] = await Promise.all(Array.from({ length: 3 }, account));
    const teamId = await team(lead, ...withMember ? [[member, "2026-08-01T00:00:00Z"] as [Account, string]] : []);
    const repo = await repository(sponsor);
    await reconcile(repo, [closedIssue(repo, pullRequest(repo, withMember ? member : lead))]);
    const allocation: [Account, number][] = withMember ? [[lead, leadPoints], [member, memberPoints]] : [[lead, leadPoints]];
    const distributions = allocation.filter(([, points]) => points > 0).map(([who, points]) => ({ accountId: who.id, points }));
    const plan = [{ id: teamId, balance: 6, distributions, endedMemberships: withMember ? [member.id] : [] }];
    expect(await erase(path, lead, true)).toMatchObject({ kind: "TEAM_LEAD_BLOCKED" });
    const before = await stateOf(teamId, lead);
    expect(await erase(path, lead, false, allocation)).toMatchObject({ kind: "PLANNED", teamRelease: plan });
    expect(await stateOf(teamId, lead)).toEqual(before);
    expect(await erase(path, lead, true, allocation)).toMatchObject({ kind: path === "deletion" ? "DELETED" : "REMOVED", teamRelease: plan });
    expect(await stateOf(teamId, lead)).toEqual([{ distributions: distributions.map(({ accountId, points }) => [accountId, points]).sort((a, b) => Number(a[1]) - Number(b[1])),
      memberships: [[lead.id, true], ...withMember ? [[member.id, false]] : []], lead: lead.id, live: false }]);
    expect(await balancesOf(sql, teamId, lead.id, member.id)).toEqual([0, leadPoints, memberPoints]);
  });

  it.each<[string, (lead: Account, member: Account, departed: Account) => [Account | string, number][], string]>([
    ["a short sum", (lead, member) => [[lead, 4], [member, 1]], "SUM_MISMATCH"],
    ["a sum over the balance", (lead, member) => [[lead, 4], [member, 3]], "SUM_MISMATCH"],
    ["a negative amount", (lead, member) => [[lead, 7], [member, -1]], "INVALID_POINTS"],
    ["a non-integer amount", (lead, member) => [[lead, 5.5], [member, 0.5]], "INVALID_POINTS"],
    ["an unknown account", (lead) => [[lead, 6], [randomUUID(), 0]], "NOT_AN_OPEN_MEMBER"],
    ["a departed member", (lead, _member, departed) => [[lead, 6], [departed, 0]], "NOT_AN_OPEN_MEMBER"],
    ["a duplicate entry", (lead) => [[lead, 3], [lead, 3]], "DUPLICATE_ACCOUNT"],
  ])("refuses an allocation with %s through either path, dry run or not, writing nothing", async (_label, allocate, reason) => {
    const [sponsor, lead, member, departed] = await Promise.all(Array.from({ length: 4 }, account));
    const teamId = await team(lead, [member, "2026-08-01T00:00:00Z"], [departed, "2026-07-01T00:00:00Z", "2026-07-15T00:00:00Z"]);
    const repo = await repository(sponsor);
    await reconcile(repo, [closedIssue(repo, pullRequest(repo, member))]);
    const [{ name }] = await sql<{ name: string }[]>`select name from teams where id = ${teamId}`;
    const teams = [{ id: teamId, name, leadId: lead.id, balance: 6, members: [lead, member].map((who) => ({ accountId: who.id, login: who.login })) }];
    const before = await stateOf(teamId, lead);
    for (const [path, confirm] of [["deletion", false], ["deletion", true], ["data-subject removal", false], ["data-subject removal", true]] as const) {
      expect(await erase(path, lead, confirm, allocate(lead, member, departed))).toEqual({ kind: "ALLOCATION_REFUSED", ...path === "deletion"
        ? { githubUserId: lead.githubId } : { provider: "github", instanceUrl: "https://github.com", forgeId: lead.githubId }, reason, teams });
    }
    expect(await stateOf(teamId, lead)).toEqual(before);
  });

  it("releases the team to a member whose moderator role the lead is changing", async () => {
    const [sponsor, lead, member] = await Promise.all(Array.from({ length: 3 }, account));
    const teamId = await team(lead, [member, "2026-08-01T00:00:00Z"]);
    const repo = await repository(sponsor);
    await reconcile(repo, [closedIssue(repo, pullRequest(repo, lead))]);
    await sql`update users set role = 'MODERATOR' where id = ${lead.id}`;
    // Stops the role change at its insert, holding the member's row, until the deletion holds the lead's and names the member.
    const release = await holding(sql, (tx) => tx`lock table moderator_role_changes in share mode`);
    const change = new PostgresModerationStore(sql).setModeratorRole({ actorId: lead.id, targetAccountId: member.id, moderator: true, credential: null });
    expect(await finishedUnblocked(sql, change, 1)).toBe(false);
    const deletion = erase("deletion", lead, true, [[member, 6]]);
    await finishedUnblocked(sql, deletion);
    await release();
    expect(await Promise.allSettled([change, deletion])).toMatchObject([{ value: { kind: "ok" } }, { value: { kind: "DELETED" } }]);
    expect(await balancesOf(sql, teamId, member.id)).toEqual([0, 6]);
    expect(await sql`select role from users where id = ${member.id}`).toEqual([{ role: "MODERATOR" }]);
  });

  it("rolls the release back whole when a credit lands on the team after its balance read", async () => {
    const [sponsor, lead, member, author] = await Promise.all(Array.from({ length: 4 }, account));
    const teamId = await team(lead, [member, "2026-08-01T00:00:00Z"], [author, "2026-08-01T00:00:00Z"]);
    const repo = await repository(sponsor);
    await reconcile(repo, [closedIssue(repo, pullRequest(repo, author))]);
    const before = await stateOf(teamId, lead);
    // Parks the release at its distribution to the member, after the balance read, while a settlement credits the team.
    const release = await holding(sql, (tx) => tx`select 1 from users where id = ${member.id} for update`);
    let settled = 0;
    const deletion = erase("deletion", lead, true, [[member, 6]]).finally(() => { settled += 1; });
    await lockWaiters(sql, 1, () => settled > 0, "%insert into team_distributions%");
    await insertSettlement(sql, { author: holderOf(author, repo), debtor: holderOf(sponsor, repo), credits: 2, teamId });
    await release();
    await expect(deletion).rejects.toThrow("A released team still blocks the erasure.");
    expect(await stateOf(teamId, lead)).toEqual(before);
    expect(await balancesOf(sql, teamId)).toEqual([8]);
  });
});

/** What distribute-team reads of a deleted lead's team: its balance and every account ever in it, the deleted lead first. */
async function deletedLeadView(teamId: string, lead: Account, balance: number, ...members: Account[]) {
  const [{ name }] = await sql<{ name: string }[]>`select name from teams where id = ${teamId}`;
  return { id: teamId, name, leadId: lead.id, balance, recipients: [{ accountId: lead.id, login: DELETED_ACCOUNT_LOGIN, deleted: true },
    ...members.map((member) => ({ accountId: member.id, login: member.login, deleted: false }))] };
}

/** A team its lead left alone and erased, then credited 6 by the lead's own work; `departed` was a member in August. */
async function deletedLeadTeam() {
  const [sponsor, lead, departed] = await Promise.all(Array.from({ length: 3 }, account));
  const teamId = await team(lead, [departed, "2026-08-01T00:00:00Z", "2026-08-15T00:00:00Z"]);
  expect(await deleteAccount(sql, lead.githubId, { confirm: true })).toMatchObject({ kind: "DELETED" });
  const repo = await repository(sponsor);
  await insertSettlement(sql, { author: holderOf(lead, repo), debtor: holderOf(sponsor, repo), credits: 6, teamId });
  return { sponsor, lead, departed, teamId, repo, view: await deletedLeadView(teamId, lead, 6, departed) };
}

describe("a credit for work merged during a membership, settled after the operator erased the lead", () => {
  const uncommitted = "a team settlement still uncommitted while the erasure runs";
  it.each(["--release-teams", "lone-lead"].flatMap((erasure) => ["the fold", "an identity claim", uncommitted].map((route) => [erasure, route])))(
    "after a %s erasure, through %s, lands on the team, which distribute-team, or a lead the claim's sign-in revived, distributes", async (erasure, route) => {
    const [sponsor, lead, member] = await Promise.all(Array.from({ length: 3 }, account));
    // The release ends the member's membership and keeps the lead's; the lone lead's own work is the credit.
    const release = erasure === "--release-teams";
    const author = release ? member : lead;
    const teamId = await team(lead, ...release ? [[member, "2026-08-01T00:00:00Z"] as [Account, string]] : []);
    const repo = await repository(sponsor);
    const unbound = { login: author.login, githubId: externalId++ };
    if (route === "an identity claim") await reconcile(repo, [closedIssue(repo, pullRequest(repo, unbound))]);
    const commit = route === uncommitted ? await holding(sql, (tx) => insertSettlement(tx, { author: holderOf(author, repo),
      debtor: holderOf(sponsor, repo), credits: 6, mergedAt, teamId })) : async () => undefined;
    let settled = 0;
    const erasing = erase("deletion", lead, true, release ? [] : undefined).finally(() => { settled += 1; });
    // The release never waits on the open settlement; the lone lead's erasure waits on its key share after the blocking read.
    if (route === uncommitted) { await lockWaiters(sql, 1, () => settled > 0); expect(settled).toBe(release ? 1 : 0); }
    await commit();
    expect(await erasing).toMatchObject({ kind: "DELETED" });
    if (route === "the fold") await reconcile(repo, [closedIssue(repo, pullRequest(repo, author))]);
    // A claim runs after the sign-in upsert (src/auth.ts), which makes an erased lone lead live again.
    const revived = !release && route === "an identity claim";
    if (route === "an identity claim") {
      await sql`update users set github_user_id = ${unbound.githubId} where id = ${author.id}`;
      if (revived) await upsertGitHubAccount({ githubUserId: unbound.githubId, login: lead.login, role: "MEMBER", encryptedAccessToken: Buffer.from(lead.login) }, sql);
      await claimGitHubIdentity(sql, author.id, unbound.githubId);
    }

    const listed = async () => (await listDeletedLeadTeams(sql)).filter(({ id }) => id === teamId);
    const { allocation } = allot([author, 6]);
    if (revived) {
      expect(await balancesOf(sql, teamId)).toEqual([6]);
      expect(await listed()).toEqual([]);
      expect(await distributeDeletedLeadTeam(sql, teamId, { allocation }, true)).toEqual({ kind: "LEAD_NOT_DELETED", teamId });
      expect(await new PostgresTeamStore(sql).distributeTeamPoints(lead.id, lead.id, 6)).toMatchObject({ kind: "ok" });
    } else {
      const view = await deletedLeadView(teamId, lead, 6, ...release ? [member] : []);
      expect(await listed()).toEqual([view]);
      const [before] = await stateOf(teamId, lead);
      expect(await distributeDeletedLeadTeam(sql, teamId, { allocation }, true)).toEqual({ kind: "DISTRIBUTED", team: view, distributions: allocation });
      expect(await stateOf(teamId, lead), "ends no membership, hands over no leadership").toMatchObject([{ memberships: before!.memberships, lead: lead.id }]);
    }
    expect(await balancesOf(sql, teamId, author.id)).toEqual([0, 6]);
    expect(await listed()).toEqual([]);
  });
});

describe("distribute-team", () => {
  type Fixture = Awaited<ReturnType<typeof deletedLeadTeam>>;
  it.each<[string, (f: Fixture) => [Account | string, number][], string]>([
    ["a negative amount", ({ lead, departed }) => [[lead, 7], [departed, -1]], "INVALID_POINTS"],
    ["a non-integer amount", ({ lead, departed }) => [[lead, 5.5], [departed, 0.5]], "INVALID_POINTS"],
    ["a duplicate entry", ({ lead }) => [[lead, 3], [lead, 3]], "DUPLICATE_ACCOUNT"],
    ["an account never in the team", ({ lead, sponsor }) => [[lead, 6], [sponsor, 0]], "NOT_A_MEMBER"],
    ["a short sum", ({ lead, departed }) => [[lead, 4], [departed, 1]], "SUM_MISMATCH"],
    ["a sum over the balance", ({ lead, departed }) => [[lead, 4], [departed, 3]], "SUM_MISMATCH"],
    ["no entry", () => [], "SUM_MISMATCH"],
  ])("refuses an allocation with %s, dry run or not, writing nothing", async (_label, allocate, reason) => {
    const f = await deletedLeadTeam();
    const before = await stateOf(f.teamId, f.lead);
    for (const confirm of [false, true]) {
      expect(await distributeDeletedLeadTeam(sql, f.teamId, allot(...allocate(f)), confirm)).toEqual({ kind: "ALLOCATION_REFUSED", reason, team: f.view });
    }
    expect(await stateOf(f.teamId, f.lead)).toEqual(before);
  });

  it("plans a dry run writing nothing, and refuses an unknown team and a live lead's team, which it never lists", async () => {
    const f = await deletedLeadTeam();
    const before = await stateOf(f.teamId, f.lead);
    expect(await distributeDeletedLeadTeam(sql, f.teamId, allot([f.lead, 6], [f.departed, 0]), false))
      .toEqual({ kind: "PLANNED", team: f.view, distributions: [{ accountId: f.lead.id, points: 6 }] });
    expect(await stateOf(f.teamId, f.lead)).toEqual(before);
    const unknown = randomUUID();
    expect(await distributeDeletedLeadTeam(sql, unknown, allot(), true)).toEqual({ kind: "UNKNOWN_TEAM", teamId: unknown });
    const liveTeamId = await team(f.departed);
    await insertSettlement(sql, { author: holderOf(f.departed, f.repo), debtor: holderOf(f.sponsor, f.repo), credits: 6, teamId: liveTeamId });
    expect(await distributeDeletedLeadTeam(sql, liveTeamId, allot([f.departed, 6]), true)).toEqual({ kind: "LEAD_NOT_DELETED", teamId: liveTeamId });
    expect(await balancesOf(sql, liveTeamId, f.departed.id)).toEqual([6, 0]);
    const listedIds = async () => (await listDeletedLeadTeams(sql)).map(({ id }) => id).filter((id) => [f.teamId, liveTeamId].includes(id));
    expect(await listedIds()).toEqual([f.teamId]);
    // Cleared, erased and credited again, the later team lists first: its name sorts before the earlier team's.
    expect(await new PostgresTeamStore(sql).distributeTeamPoints(f.departed.id, f.departed.id, 6)).toMatchObject({ kind: "ok" });
    expect(await deleteAccount(sql, f.departed.githubId, { confirm: true })).toMatchObject({ kind: "DELETED" });
    await sql`update teams set name = ${`!${f.departed.login}`} where id = ${liveTeamId}`;
    await insertSettlement(sql, { author: holderOf(f.departed, f.repo), debtor: holderOf(f.sponsor, f.repo), credits: 6, teamId: liveTeamId });
    expect(await listedIds()).toEqual([liveTeamId, f.teamId]);
    // A negative balance (an over-distribution stands in for a granted dispute) wants no entry.
    await sql`insert into team_distributions (team_id, member_id, points) values (${f.teamId}, ${f.lead.id}, 7)`;
    expect(await distributeDeletedLeadTeam(sql, f.teamId, allot(), false)).toMatchObject({ kind: "PLANNED", distributions: [] });
  });

  it("lists from one snapshot, so a distribution committing between its reads cannot show the team at balance 0", async () => {
    const f = await deletedLeadTeam();
    let raced = false;
    // The whole balance is distributed right after the listing's first statement, before its per-team balance read.
    const racing = new Proxy(sql, { get: (target, key) => key !== "begin" ? Reflect.get(target, key) : (...args: unknown[]) => {
      const body = args.pop() as (tx: Sql) => unknown;
      return target.begin(...(args as [string]), (tx) => body(new Proxy(tx as unknown as Sql, { apply: async (inner, self, call) => {
        const rows = await Reflect.apply(inner, self, call);
        if (!raced) { raced = true; await sql`insert into team_distributions (team_id, member_id, points) values (${f.teamId}, ${f.lead.id}, 6)`; }
        return rows;
      } })));
    } });
    expect((await listDeletedLeadTeams(racing)).filter(({ id }) => id === f.teamId)).toEqual([f.view]);
    expect(raced).toBe(true);
  });

  it.each<[string, (tx: Sql, f: Fixture) => Promise<unknown>, object]>([
    ["the lead's sign-in", (tx, f) => tx`update users set deleted_at = null where id = ${f.lead.id}`, { kind: "LEAD_NOT_DELETED" }],
    ["another distribution of the balance", async (tx, f) => {
      await tx`select 1 from teams where id = ${f.teamId} for no key update`;
      await tx`insert into team_distributions (team_id, member_id, points) values (${f.teamId}, ${f.lead.id}, 6)`;
    }, { kind: "ALLOCATION_REFUSED", reason: "SUM_MISMATCH" }],
  ])("waits out %s holding the lead's row or the team, then refuses the confirm", async (_label, hold, outcome) => {
    const f = await deletedLeadTeam();
    const release = await holding(sql, (tx) => hold(tx, f));
    let settled = 0;
    const distribution = distributeDeletedLeadTeam(sql, f.teamId, allot([f.departed, 6]), true).finally(() => { settled += 1; });
    await lockWaiters(sql, 1, () => settled > 0);
    await release();
    expect(await distribution).toMatchObject(outcome);
    expect(await balancesOf(sql, f.departed.id)).toEqual([0]);
  });
});
