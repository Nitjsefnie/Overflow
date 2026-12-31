import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Sql } from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { runMigrations } from "../../scripts/migrate";
import { validDifficultyScheme } from "../support/difficulty-scheme";
import { startPostgresContainer } from "../support/postgres-container";
import { closeSql, getSql } from "@/lib/db/client";
import { getDashboard } from "@/lib/dashboard/queries";
import { listEligibleIssues } from "@/lib/dashboard/eligible-issues";
import { listPickup } from "@/lib/dashboard/ledger-panels";
import { PostgresFoldStore } from "@/lib/fold/postgres-store";
import { isRepositorySponsor } from "@/lib/fold/repository-fold";
import { stripNamePrefix } from "@/lib/strip-name-prefix";

// GitHub logins can change or be reused. Reservations follow the immutable account id.
// On GitLab the sponsor must have linked the id on this repository's provider and origin.
const SPONSOR_GITHUB_USER_ID = 101;
const SPONSOR_STORED_LOGIN = "sponsor-old";
const OUTSIDER_GITHUB_USER_ID = 202;
const INSTANCE = "https://gitlab.reserves.example";
const SPONSOR_GITLAB_USER_ID = 7777;
const INVALID_INSTANCE = "http://gitlab.reserves.example";

let container: StartedTestContainer | undefined;
let sql: Sql;
const originalDatabaseUrl = process.env.OVERFLOW_DATABASE_URL;

describe("sponsor reservations against PostgreSQL", () => {
  beforeAll(async () => {
    const database = "sponsor_reservation_identity_test";
    const started = await startPostgresContainer({ database, user: database });
    container = started.container;
    process.env.OVERFLOW_DATABASE_URL = started.databaseUrl;
    sql = getSql();
    await runMigrations();
    await seedReservationWorld();
  });

  afterAll(async () => {
    await closeSql();
    await container?.stop();
    if (originalDatabaseUrl === undefined) delete process.env.OVERFLOW_DATABASE_URL;
    else process.env.OVERFLOW_DATABASE_URL = originalDatabaseUrl;
  });

  async function reservedPointsFor({ id, login, provider, instance = INSTANCE }: { id: number | null; login: string | null; provider?: string; instance?: string | null }) {
    const gitlab = provider === "gitlab";
    await sql`update registered_repositories set provider = ${gitlab ? "gitlab" : "github"},
      instance_url = ${gitlab ? instance : null}, forge_project_id = ${gitlab ? 1 : null} where id = ${seeded.repositoryId}`;
    await sql`update issues set claim_assignee_github_login = ${login}, claim_assignee_github_user_id = ${id}
      where repository_id = ${seeded.repositoryId}`;
    const dashboard = await getDashboard(seeded.sponsorId);
    const repository = new PostgresFoldStore(sql).getRepository(seeded.repositoryId);
    if (instance === INVALID_INSTANCE) {
      await expect(repository).rejects.toMatchObject({ code: "INVALID_INPUT" });
    } else {
      const self = isRepositorySponsor({ login, githubUserId: id }, (await repository)!);
      if (gitlab) expect(dashboard.reservedPoints).toBe(login !== null && !self ? 5 : 0);
    }
    expect(dashboard.openClaims.map(({ reservePoints }) => reservePoints)).toEqual(login === null ? [] : [dashboard.reservedPoints]);
    const eligible = await listEligibleIssues(seeded.viewerId, { claimState: "ALL" });
    expect(eligible).toHaveLength(1);
    expect(dashboard.settledBalance).toBe(0);
    expect(await listPickup()).toMatchObject({ outsideAssignedPostedPrice: dashboard.reservedPoints, outsideAssignedIssueCount: dashboard.reservedPoints ? 1 : 0 });
    return { dashboardReserved: dashboard.reservedPoints, eligibleHeadroom: eligible[0]!.availableHeadroom! };
  }

  it.each([
    { name: "an unclaimed issue reserves nothing", id: null, login: null, expected: 0 },
    { name: "the sponsor under their stored login reserves nothing", id: SPONSOR_GITHUB_USER_ID, login: SPONSOR_STORED_LOGIN, expected: 0 },
    { name: "the sponsor under a case-different login reserves nothing", id: SPONSOR_GITHUB_USER_ID, login: "SPONSOR-OLD", expected: 0 },
    { name: "an ordinary outsider reserves in full", id: OUTSIDER_GITHUB_USER_ID, login: "outsider", expected: 5 },
    { name: "the renamed sponsor under their new login reserves nothing", id: SPONSOR_GITHUB_USER_ID, login: "sponsor-new", expected: 0 },
    { name: "an outsider holding the sponsor's old login reserves in full", id: OUTSIDER_GITHUB_USER_ID, login: SPONSOR_STORED_LOGIN, expected: 5 },
    { name: "a legacy claimed issue with a null id still reserves in full", id: null, login: "sponsor-new", expected: 5 },
    { name: "an outsider whose GitHub id is the sponsor's linked GitLab id reserves in full", id: SPONSOR_GITLAB_USER_ID, login: "outsider", expected: 5 },
    { name: "a GitLab link at github.com cannot identify a GitHub sponsor", id: 7779, login: "outsider", expected: 5 },
    { name: "the first of two linked origins matches", id: 8888, login: "sponsor-gl", provider: "gitlab", instance: "https://gitlab.other.example", expected: 0 },
    { name: "the last of two linked origins matches", id: 8888, login: "sponsor-gl", provider: "gitlab", instance: "https://third.example", expected: 0 },
    { name: "an invalid repository origin keeps the claim reserved", id: SPONSOR_GITLAB_USER_ID, login: "sponsor-gl", provider: "gitlab", instance: INVALID_INSTANCE, expected: 5 },
    { name: "the sponsor under their linked GitLab id reserves nothing on GitLab", id: SPONSOR_GITLAB_USER_ID, login: "sponsor-gl", provider: "gitlab", expected: 0 },
    { name: "the sponsor on a repository with a mixed-case origin", id: SPONSOR_GITLAB_USER_ID, login: "sponsor-gl", provider: "gitlab", instance: INSTANCE.toUpperCase(), expected: 0 },
    { name: "the sponsor on a repository with a trailing slash", id: SPONSOR_GITLAB_USER_ID, login: "sponsor-gl", provider: "gitlab", instance: INSTANCE + "/", expected: 0 },
    { name: "the sponsor linked with a mixed-case origin", id: 7778, login: "second-gl", provider: "gitlab", expected: 0 },
    { name: "a GitLab account whose id is the sponsor's GitHub id reserves in full", id: SPONSOR_GITHUB_USER_ID, login: "sponsor-old", provider: "gitlab", expected: 5 },
    { name: "the sponsor's linked id on another GitLab instance reserves in full", id: 8888, login: "sponsor-gl", provider: "gitlab", expected: 5 },
    { name: "the sponsor's linked id on another provider at the same host reserves in full", id: 9999, login: "sponsor-gl", provider: "gitlab", expected: 5 },
    { name: "another member's linked GitLab id reserves in full", id: 303, login: "viewer-gl", provider: "gitlab", expected: 5 },
    { name: "a claimed GitLab issue with a null id still reserves in full", id: null, login: "sponsor-gl", provider: "gitlab", expected: 5 },
  ])("$name", async ({ id, login, provider, instance, expected }) => {
    const reservation = await reservedPointsFor({ id, login, provider, instance });
    expect(reservation.dashboardReserved).toBe(expected);
    // Both query paths price the same reservation, so headroom is its negation against a zero balance.
    expect(reservation.eligibleHeadroom).toBe(0 - expected);
  });

  it.each<[string, string | null, number]>([
    ...[":443", "?query", "#fragment", " ", "\\", "\t"].map((suffix): [string, string, number] => [INSTANCE + suffix, INSTANCE, 0]),
    ["https://user:pass@gitlab.reserves.example", INSTANCE, 0], ["https://git\tlab.reserves.example", INSTANCE, 0],
    ...[":443", "/group", "/?", "/#fragment"].map((suffix): [string, string, number] => [INSTANCE, INSTANCE + suffix, 0]),
    [INSTANCE, " \t" + INSTANCE + " ", 0], [INSTANCE, "https:gitlab.reserves.example", 0],
    ["https://bücher.example", "https://xn--bcher-kva.example", 0], ["https://github.com", null, 0], [INSTANCE, "https:\\gitlab.reserves.example\\group", 0],
    [INSTANCE, null, 5], [INSTANCE + ":8443", INSTANCE, 5], [INSTANCE, "https://gitlab.reserves.example@other.example", 5],
  ])("prices the linked origin %j against repository origin %j", async (identity, instance, expected) => {
    await sql`update user_forge_identities set instance_url = ${identity} where forge_user_id = 7778`;
    try {
      const result = await reservedPointsFor({ id: 7778, login: "second-gl", provider: "gitlab", instance });
      expect(result).toEqual({ dashboardReserved: expected, eligibleHeadroom: 0 - expected });
    } finally {
      await sql`update user_forge_identities set instance_url = ${INSTANCE.toUpperCase()} where forge_user_id = 7778`;
    }
  });

  it("keeps pricing by identity after only the stored sponsor login is refreshed", async () => {
    await sql`update users set github_login = ${"sponsor-new"} where id = ${seeded.sponsorId}`;
    try {
      const renamedSelf = await reservedPointsFor({ id: SPONSOR_GITHUB_USER_ID, login: "sponsor-new" });
      expect(renamedSelf.dashboardReserved).toBe(0);
      expect(renamedSelf.eligibleHeadroom).toBe(0);

      const outsiderOnOldLogin = await reservedPointsFor({ id: OUTSIDER_GITHUB_USER_ID, login: SPONSOR_STORED_LOGIN });
      expect(outsiderOnOldLogin.dashboardReserved).toBe(5);
      expect(outsiderOnOldLogin.eligibleHeadroom).toBe(-5);
    } finally {
      await sql`update users set github_login = ${SPONSOR_STORED_LOGIN} where id = ${seeded.sponsorId}`;
    }
  });

  it("finds an issue on the board by what its card shows, in any case", async () => {
    await sql`update registered_repositories set difficulty_scheme = ${sql.json({ ...validDifficultyScheme(), openingName: "offered",
      openingLabels: [{ label: "offered: small", comparisonPoints: 3, reservePoints: 3 }] })} where id = ${seeded.repositoryId}`;
    const [issue] = await sql<{ id: string }[]>`
      insert into issues (github_issue_id, repository_id, issue_number, title, body, url, state,
        opening_label, opening_comparison_points, opening_reserve_points)
      values (${nextExternalId()}, ${seeded.repositoryId}, 2, 'Prefixed label', '',
        'https://github.com/fixture/reserves/issues/2', 'OPEN', 'offered: small', 3, 3) returning id`;
    const found = async (filters: { repository?: string; openingLabel?: string }) =>
      (await listEligibleIssues(seeded.viewerId, { claimState: "ALL", ...filters })).filter(({ id }) => id === issue!.id);
    try {
      const [card] = await found({});
      const shown = stripNamePrefix(card!.openingLabel, card!.openingName);
      expect(shown).toBe("small");
      for (const openingLabel of [shown, "SMALL", "Offered: Small"]) expect(await found({ openingLabel })).toEqual([card]);
      expect(await found({ repository: card!.repositoryName.toUpperCase() })).toEqual([card]);
      expect(await found({ openingLabel: "offered" })).toEqual([]);
    } finally {
      await sql`delete from issues where id = ${issue!.id}`;
      await sql`update registered_repositories set difficulty_scheme = ${sql.json(validDifficultyScheme())} where id = ${seeded.repositoryId}`;
    }
  });

  it("neither offers nor reserves a reopened issue that already has a priced settlement", async () => {
    await reservedPointsFor({ id: null, login: null });
    const board = async () => (await listEligibleIssues(seeded.viewerId, { claimState: "ALL" })).length;
    const [settlement] = await sql<{ id: string; pull_request_id: string }[]>`
      with issue as (select id, repository_id from issues where repository_id = ${seeded.repositoryId}),
      pull_request as (
        insert into pull_requests (github_pull_request_id, repository_id, issue_id, pull_request_number, url, title, state, merged_at)
        select ${nextExternalId()}, repository_id, id, 3, 'https://github.com/fixture/reserves/pull/3', 'First fix', 'MERGED', now() from issue
        returning id, issue_id, repository_id
      ), link as (insert into pull_request_issues (pull_request_id, issue_id, repository_id) select id, issue_id, repository_id from pull_request)
      insert into settlements (pull_request_id, issue_id, creditor_id, debtor_id, opening_comparison_points, settled_points,
        review_rounds, credits, proof_sha256, status)
      select id, issue_id, ${seeded.viewerId}, ${seeded.sponsorId}, 5, 5, 0, 5, ${"a".repeat(64)}, 'SETTLED' from pull_request
      returning id, pull_request_id`;
    try {
      expect([await board(), (await listPickup()).unassignedIssueCount]).toEqual([0, 0]);
      await sql`update issues set claim_assignee_github_login = 'outsider', claim_assignee_github_user_id = ${OUTSIDER_GITHUB_USER_ID}
        where repository_id = ${seeded.repositoryId}`;
      expect(await getDashboard(seeded.sponsorId)).toMatchObject({ reservedPoints: 0, openClaims: [] });
      expect([await board(), (await listPickup()).outsideAssignedIssueCount]).toEqual([0, 0]);
      await sql`update settlements set status = 'UNSETTLED', settled_points = null, credits = 0 where id = ${settlement!.id}`;
      expect(await board()).toBe(1);
    } finally {
      await sql`delete from settlements where id = ${settlement!.id}`;
      await sql`delete from pull_request_issues where pull_request_id = ${settlement!.pull_request_id}`;
      await sql`delete from pull_requests where id = ${settlement!.pull_request_id}`;
    }
  });

  it("rejects a nonpositive assignee id", async () => {
    await expect(sql`
      update issues set claim_assignee_github_user_id = 0 where repository_id = ${seeded.repositoryId}
    `).rejects.toThrow(/issues_claim_assignee_github_user_id_check/);
  });
});

const seeded = { sponsorId: "", viewerId: "", repositoryId: "" };

async function seedReservationWorld(): Promise<void> {
  const [sponsor] = await sql<{ id: string }[]>`
    insert into users (github_user_id, github_login) values (${SPONSOR_GITHUB_USER_ID}, ${SPONSOR_STORED_LOGIN}) returning id
  `;
  const [viewer] = await sql<{ id: string }[]>`
    insert into users (github_user_id, github_login) values (${nextExternalId()}, ${"viewer"}) returning id
  `;
  const [repository] = await sql<{ id: string }[]>`
    insert into registered_repositories (github_repository_id, owner_name, sponsor_id, visibility, github_webhook_id, difficulty_scheme)
    values (${nextExternalId()}, 'fixture/reserves', ${sponsor.id}, 'PUBLIC', ${nextExternalId()}, ${sql.json(validDifficultyScheme())})
    returning id
  `;
  await sql`
    insert into issues (github_issue_id, repository_id, issue_number, title, body, url, state,
      opening_label, opening_comparison_points, opening_reserve_points)
    values (${nextExternalId()}, ${repository.id}, 1, 'Five-point open issue', '',
      'https://github.com/fixture/reserves/issues/1', 'OPEN', 'M', 5, 5)
  `;
  // Models the future provider migration 038 anticipates, so a same-host identity on another provider can exist.
  await sql`alter table user_forge_identities drop constraint user_forge_identities_provider_check`;
  await sql`insert into user_forge_identities (user_id, provider, instance_url, forge_user_id, forge_login) values
    (${sponsor.id}, 'gitlab', ${INSTANCE}, ${SPONSOR_GITLAB_USER_ID}, 'sponsor-gl'), (${sponsor.id}, 'gitlab', 'https://gitlab.other.example', 8888, 'sponsor-gl'),
    (${sponsor.id}, 'gitlab', 'https://github.com', 7779, 'outsider'),
    (${sponsor.id}, 'gitlab', ${INSTANCE.toUpperCase()}, 7778, 'second-gl'),
    (${sponsor.id}, 'gitlab', ${INSTANCE + ':443'}, ${SPONSOR_GITLAB_USER_ID}, 'sponsor-gl'), (${sponsor.id}, 'gitlab', 'https://third.example', 8888, 'sponsor-gl'),
    (${sponsor.id}, 'gitea', ${INSTANCE}, 9999, 'sponsor-gl'), (${viewer.id}, 'gitlab', ${INSTANCE}, 303, 'viewer-gl')`;
  seeded.sponsorId = sponsor.id;
  seeded.viewerId = viewer.id;
  seeded.repositoryId = repository.id;
}

let externalId = 70_000;
function nextExternalId(): number { return ++externalId; }
