import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Sql } from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { runMigrations } from "../../scripts/migrate";
import { credentialBinding, encryptToken } from "@/lib/security/token-cipher";
import { closeSql, getSql } from "@/lib/db/client";
import { PostgresApiTokenStore } from "@/lib/tokens/postgres-store";
import { PostgresFoldStore } from "@/lib/fold/postgres-store";
import { PostgresForgeIdentityStore } from "@/lib/forge/postgres-identities-store";
import { validDifficultyScheme } from "../support/difficulty-scheme";
import { materializeRepositoryFixture } from "../support/materialized-repository";
import { startPostgresContainer } from "../support/postgres-container";
import { DELETED_ACCOUNT_LOGIN, deleteAccount } from "@/lib/accounts/deletion";
import { operatorUnregister, type OperatorUnregisterStore } from "@/lib/accounts/operator-unregister";
import { PostgresRepositoryStore } from "@/lib/repositories/postgres-store";
import { exportAccount, userForeignKeyExports, type AccountExport } from "@/lib/accounts/export";

let sql: Sql;
// 32 raw bytes, base64url: a real key so the forge credential round-trips.
const TEST_ENCRYPTION_KEY = Buffer.from("0123456789abcdef0123456789abcdef").toString("base64url");
let container: StartedTestContainer;
const originalDatabaseUrl = process.env.OVERFLOW_DATABASE_URL;

beforeAll(async () => {
  const started = await startPostgresContainer({ database: "account_deletion_test", user: "account_deletion_test", password: "account_deletion_test" });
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

// ---------------------------------------------------------------------------
// Seeding. Every case seeds its own rows through a counter, so the cases stay
// order-independent inside the one file database: forge identity triples and
// API token hashes are unique-constrained across the whole schema, and each
// case must never collide with another case's rows.
// ---------------------------------------------------------------------------

let seedCounter = 0;

function nextSeedNumber(): number {
  seedCounter += 1;
  return seedCounter;
}

function tokenHash(seed: number): Buffer {
  return createHash("sha256").update(`api-token-${seed}`).digest();
}

async function insertUser(login: string): Promise<{ id: string; githubUserId: number }> {
  const githubUserId = 9_500_000 + nextSeedNumber();
  const [row] = await sql<{ id: string; github_user_id: string }[]>`
    insert into users (github_user_id, github_login)
    values (${githubUserId}, ${login}) returning id, github_user_id
  `;
  return { id: row!.id, githubUserId: Number(row!.github_user_id) };
}

async function userById(id: string): Promise<{ id: string; githubUserId: number }> {
  const [row] = await sql<{ id: string; github_user_id: string }[]>`
    select id, github_user_id from users where id = ${id}
  `;
  return { id: row!.id, githubUserId: Number(row!.github_user_id) };
}

type FixtureAccounts = {
  contributor: { id: string; githubUserId: number };
  sponsor: { id: string; githubUserId: number };
  settlementId: string;
  ownerName: string;
  contributorPullRequestGithubId: string;
};

/**
 * The fixture users (verified fact 20): the contributor is the settlement's
 * creditor, the sponsor its debtor; the contributor authored one of the two
 * fixture pull requests.
 */
async function fixtureAccounts(repositoryId: string): Promise<FixtureAccounts> {
  const [row] = await sql<{ settlement_id: string; creditor_id: string; debtor_id: string; owner_name: string }[]>`
    select settlements.id as settlement_id, settlements.creditor_id, settlements.debtor_id,
           repositories.owner_name
    from settlements
    join pull_requests on pull_requests.id = settlements.pull_request_id
    join registered_repositories as repositories on repositories.id = pull_requests.repository_id
    where pull_requests.repository_id = ${repositoryId}
  `;
  const [pullRequest] = await sql<{ github_pull_request_id: string }[]>`
    select github_pull_request_id from pull_requests
    where repository_id = ${repositoryId} and author_id = ${row!.creditor_id}
  `;
  return {
    contributor: await userById(row!.creditor_id),
    sponsor: await userById(row!.debtor_id),
    settlementId: row!.settlement_id,
    ownerName: row!.owner_name,
    contributorPullRequestGithubId: pullRequest!.github_pull_request_id,
  };
}

/**
 * A forge identity row for one user on its own instance, so the unique
 * (provider, instance_url, forge_user_id) triple never collides across cases.
 */
async function insertForgeIdentity(
  userId: string,
  options: { forgeUserId?: number } = {},
): Promise<{ instanceUrl: string; forgeUserId: number }> {
  const forgeUserId = options.forgeUserId ?? 7000 + nextSeedNumber();
  const instanceUrl = `https://gitlab-${nextSeedNumber()}-${forgeUserId}.example.com`;
  await sql`
    insert into user_forge_identities
      (user_id, provider, instance_url, forge_user_id, forge_login, encrypted_token)
    values (
      ${userId}, 'gitlab', ${instanceUrl}, ${forgeUserId}, 'gl-user',
      ${Buffer.from(encryptToken("gitlab-pat-bytes", TEST_ENCRYPTION_KEY,
        credentialBinding.forgeToken({ provider: "gitlab", instanceUrl, forgeUserId })), "utf8")}
    )
  `;
  return { instanceUrl, forgeUserId };
}

async function insertApiToken(userId: string, seed: number): Promise<Buffer> {
  const hash = tokenHash(seed);
  await sql`insert into api_tokens (user_id, token_hash) values (${userId}, ${hash})`;
  return hash;
}

/**
 * The full deletion candidate: a fixture contributor carrying an avatar and
 * OAuth token, an API token, a GitLab identity, and one moderation event on
 * each side of the contributor/sponsor pair.
 */
async function seedDeletionCandidate(options: { forgeUserId?: number } = {}) {
  const fixture = await materializeRepositoryFixture(sql);
  const accounts = await fixtureAccounts(fixture.repositoryId);
  const contributor = accounts.contributor;
  await sql`
    update users
    set avatar_url = ${`https://avatars.example/${contributor.githubUserId}`},
        encrypted_oauth_token = ${Buffer.from("github-oauth-token-bytes", "utf8")}
    where id = ${contributor.id}
  `;
  const apiTokenHash = await insertApiToken(contributor.id, nextSeedNumber());
  const forge = await insertForgeIdentity(contributor.id, options);
  await sql`
    insert into moderation_events (target_user_id, actor_id, prior_state, new_state, reason)
    values (${contributor.id}, ${accounts.sponsor.id}, 'ACTIVE', 'UNDER_AUDIT', 'audit opened'),
           (${accounts.sponsor.id}, ${contributor.id}, 'UNDER_AUDIT', 'ACTIVE', 'audit reversed')
  `;
  return { ...accounts, apiTokenHash, ...forge, repositoryId: fixture.repositoryId };
}

/** One table row as jsonb, by primary key. */
async function rowJson(table: string, id: string): Promise<Record<string, unknown>> {
  const [row] = await sql.unsafe<Record<string, unknown>[]>(`select to_jsonb(t) as row from ${table} as t where t.id = $1`, [id]);
  return row!.row as Record<string, unknown>;
}

async function usersRow(userId: string): Promise<Record<string, unknown>> {
  return rowJson("users", userId);
}

/** Collects every key in a JSON document, for the secret-key scan. */
function collectKeys(value: unknown, into: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, into);
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      into.push(key);
      collectKeys(item, into);
    }
  }
  return into;
}

function sectionAt(document: AccountExport, path: string): unknown {
  return path.split(".").reduce<unknown>((accumulator, key) => (accumulator as Record<string, unknown>)[key], document);
}

/**
 * A sponsor who cannot sign in (the fixture sponsor holds no OAuth token) with
 * five live registrations, in the order the operator command lists them: a
 * hooked GitHub one, a moderation-deactivated hooked GitLab one, an App one
 * carrying a stale hook id, a hookless GitLab one, and the fixture's own hooked
 * GitHub row. Only the hooked non-App rows queue a webhook cleanup.
 */
async function seedOperatorSponsor() {
  const { sponsor, repositoryId } = await seedDeletionCandidate();
  const add = async (o: { gitlab?: boolean; active?: boolean; hook?: boolean; app?: boolean }) => {
    const n = 9_800_000 + nextSeedNumber();
    const hook = o.hook ?? true;
    const instanceUrl = o.gitlab ? `https://gitlab-${n}.example.com` : null;
    await sql`
      insert into registered_repositories (
        github_repository_id, owner_name, sponsor_id, visibility, github_webhook_id, difficulty_scheme, active,
        provider, instance_url, forge_project_id, registration_method,
        webhook_credential_id, encrypted_webhook_secret, webhook_configured_at
      ) values (
        ${n}, ${`ops-${n}/repo`}, ${sponsor.id}, 'PUBLIC', ${hook ? n : null}, ${sql.json(validDifficultyScheme())}, ${o.active ?? true},
        ${o.gitlab ? "gitlab" : "github"}, ${instanceUrl}, ${o.gitlab ? n : null}, ${o.app ? "app" : "oauth_hook"},
        ${hook ? randomUUID() : null}, ${hook ? randomBytes(48) : null}, ${hook ? new Date() : null}
      )
    `;
    return { ownerName: `ops-${n}/repo`, provider: o.gitlab ? "gitlab" : "github", instanceUrl, queuesWebhookCleanup: hook && !o.app };
  };
  const listed = [await add({}), await add({ gitlab: true, active: false }), await add({ app: true }), await add({ gitlab: true, hook: false })];
  const [fixtureRow] = await sql<{ owner_name: string }[]>`select owner_name from registered_repositories where id = ${repositoryId}`;
  return { sponsor, repositories: [...listed, { ownerName: fixtureRow!.owner_name, provider: "github", instanceUrl: null, queuesWebhookCleanup: true }] };
}

async function sponsorRegistrations(sponsorId: string) {
  return await sql<Record<string, unknown>[]>`
    select to_jsonb(t) as row from registered_repositories as t where t.sponsor_id = ${sponsorId} order by t.owner_name
  `;
}

async function queuedCleanups(sponsorId: string) {
  const owned = new Set((await sponsorRegistrations(sponsorId)).map((row) => (row.row as { owner_name: string }).owner_name));
  return (await new PostgresRepositoryStore(sql).listAbandonedWebhookCleanups()).filter((record) => owned.has(record.ownerName))
    .map(({ githubRepositoryId, ownerName, webhookId, provider, instanceUrl }) => ({ githubRepositoryId, ownerName, webhookId, provider, instanceUrl }))
    .sort((left, right) => left.ownerName.localeCompare(right.ownerName));
}

async function ledgerTotals() {
  const [row] = await sql<{ count: number; total: string }[]>`select count(*)::int as count, coalesce(sum(amount), 0)::text as total from ledger_entries`;
  return row!;
}

describe("account deletion as pseudonymisation", () => {
  it("case 1: deleting scrubs the secrets and keeps the ledger, events and identity triple", async () => {
    const seed = await seedDeletionCandidate();
    const contributor = seed.contributor;
    const settlementBefore = await rowJson("settlements", seed.settlementId);
    const eventsBefore = await sql<Record<string, unknown>[]>`
      select to_jsonb(t) as row from moderation_events as t
      where t.target_user_id = ${contributor.id} or t.actor_id = ${contributor.id}
      order by t.created_at, t.id
    `;

    const outcome = await deleteAccount(sql, contributor.githubUserId, { confirm: true });

    expect(outcome).toStrictEqual({
      kind: "DELETED",
      githubUserId: contributor.githubUserId,
      accountId: contributor.id,
      alreadyDeleted: false,
      deletedAt: expect.any(String),
      removedApiTokens: 1,
      scrubbedForgeIdentities: 1,
      leftNoLiveModerator: false,
    });

    // The users row survives under its keys; its identity fields do not.
    const [user] = await sql<{
      id: string;
      github_user_id: string;
      github_login: string;
      avatar_url: string | null;
      encrypted_oauth_token: Buffer | null;
      deleted_at: Date | null;
    }[]>`
      select id, github_user_id, github_login, avatar_url, encrypted_oauth_token, deleted_at
      from users where id = ${contributor.id}
    `;
    expect(user!.id).toBe(contributor.id);
    expect(Number(user!.github_user_id)).toBe(contributor.githubUserId);
    expect(user!.github_login).toBe(DELETED_ACCOUNT_LOGIN);
    expect(user!.avatar_url).toBeNull();
    expect(user!.encrypted_oauth_token).toBeNull();
    expect(user!.deleted_at).not.toBeNull();

    // The API token is gone, and its hash no longer authenticates anything.
    const [tokenCount] = await sql<{ count: number }[]>`
      select count(*)::int as count from api_tokens where user_id = ${contributor.id}
    `;
    expect(tokenCount!.count).toBe(0);
    expect(await new PostgresApiTokenStore(sql).findAccountByTokenHash(seed.apiTokenHash)).toBeNull();

    // The forge row keeps its triple and loses its credential.
    const [identity] = await sql<{
      forge_user_id: string;
      instance_url: string;
      provider: string;
      encrypted_token: Buffer | null;
      forge_login: string;
      token_failed_at: Date | null;
    }[]>`
      select forge_user_id, instance_url, provider, encrypted_token, forge_login, token_failed_at
      from user_forge_identities where user_id = ${contributor.id}
    `;
    expect(identity).toBeDefined();
    expect(Number(identity!.forge_user_id)).toBe(seed.forgeUserId);
    expect(identity!.instance_url).toBe(seed.instanceUrl);
    expect(identity!.provider).toBe("gitlab");
    expect(identity!.encrypted_token).toBeNull();
    expect(identity!.forge_login).toBe(DELETED_ACCOUNT_LOGIN);
    expect(identity!.token_failed_at).not.toBeNull();

    // The settlement the contributor is credited on is untouched, byte for byte.
    expect(await rowJson("settlements", seed.settlementId)).toEqual(settlementBefore);

    // Both moderation events survive unchanged, and no others appeared.
    const eventsAfter = await sql<Record<string, unknown>[]>`
      select to_jsonb(t) as row from moderation_events as t
      where t.target_user_id = ${contributor.id} or t.actor_id = ${contributor.id}
      order by t.created_at, t.id
    `;
    expect(eventsAfter).toEqual(eventsBefore);
    const [eventCount] = await sql<{ count: number }[]>`
      select count(*)::int as count from moderation_events
      where target_user_id = ${contributor.id} or actor_id = ${contributor.id}
    `;
    expect(eventCount!.count).toBe(2);
  });

  it("case 2: keeps GitLab authorship resolvable through the identity triple", async () => {
    const sponsor = await insertUser("gl-repo-sponsor");
    const contributor = await insertUser("gl-contributor");
    const { instanceUrl } = await insertForgeIdentity(contributor.id, { forgeUserId: 777 });
    const [repository] = await sql<{ id: string }[]>`
      insert into registered_repositories (
        github_repository_id, owner_name, sponsor_id, visibility, github_webhook_id,
        difficulty_scheme, provider, instance_url, forge_project_id
      ) values (
        ${9_600_000 + nextSeedNumber()}, ${`gl-owner/gl-repo-${seedCounter}`}, ${sponsor.id}, 'PUBLIC',
        null, ${sql.json(validDifficultyScheme())}, 'gitlab', ${instanceUrl}, 888
      ) returning id
    `;

    const outcome = await deleteAccount(sql, contributor.githubUserId, { confirm: true });
    expect(outcome.kind).toBe("DELETED");

    const identities = await new PostgresFoldStore(sql).findForgeIdentitiesByForgeUserIds(repository!.id, [777]);
    expect(identities).toHaveLength(1);
    expect(identities[0]!.user.id).toBe(contributor.id);
    expect(identities[0]!.forgeUserId).toBe(777);
  });

  it("case 3: leaves no usable forge credential behind", async () => {
    const seed = await seedDeletionCandidate();
    const store = new PostgresForgeIdentityStore(sql, TEST_ENCRYPTION_KEY);
    // The credential resolves before deletion, so the null afterwards is the
    // scrub's work and not an absent identity.
    expect(await store.getForgeToken(seed.contributor.id, seed.instanceUrl)).not.toBeNull();

    await deleteAccount(sql, seed.contributor.githubUserId, { confirm: true });

    // A scrubbed (null) token must resolve as null, not throw.
    await expect(store.getForgeToken(seed.contributor.id, seed.instanceUrl)).resolves.toBeNull();
  });

  it("case 4: is idempotent — a second deletion keeps the original stamps", async () => {
    const seed = await seedDeletionCandidate();
    const first = await deleteAccount(sql, seed.contributor.githubUserId, { confirm: true });
    expect(first.kind).toBe("DELETED");

    // Replace both kept stamps with fixed past timestamps, so the second run
    // proves it preserves them rather than merely being later than them.
    await sql`
      update users set deleted_at = '2020-06-01T12:00:00+00:00' where id = ${seed.contributor.id}
    `;
    await sql`
      update user_forge_identities set token_failed_at = '2021-01-01T00:00:00+00:00'
      where user_id = ${seed.contributor.id}
    `;

    const second = await deleteAccount(sql, seed.contributor.githubUserId, { confirm: true });
    expect(second).toStrictEqual({
      kind: "DELETED",
      githubUserId: seed.contributor.githubUserId,
      accountId: seed.contributor.id,
      alreadyDeleted: true,
      deletedAt: "2020-06-01T12:00:00.000Z",
      removedApiTokens: 0,
      scrubbedForgeIdentities: 1,
      leftNoLiveModerator: false,
    });
    const [identity] = await sql<{ token_failed_at: Date }[]>`
      select token_failed_at from user_forge_identities where user_id = ${seed.contributor.id}
    `;
    expect(identity!.token_failed_at.toISOString()).toBe("2021-01-01T00:00:00.000Z");
  });

  it("case 5: a dry run returns PLANNED and writes nothing", async () => {
    const user = await insertUser("dry-run-contributor");
    await sql`
      update users set avatar_url = 'https://avatars.example/dry', encrypted_oauth_token = ${Buffer.from("dry-run-token")}
      where id = ${user.id}
    `;
    await insertApiToken(user.id, nextSeedNumber());
    await insertForgeIdentity(user.id);
    const before = {
      user: await usersRow(user.id),
      tokens: await sql<Record<string, unknown>[]>`
        select to_jsonb(t) as row from api_tokens as t where t.user_id = ${user.id} order by t.created_at
      `,
      identities: await sql<Record<string, unknown>[]>`
        select to_jsonb(t) as row from user_forge_identities as t where t.user_id = ${user.id} order by t.created_at, t.id
      `,
    };

    const outcome = await deleteAccount(sql, user.githubUserId, { confirm: false });

    expect(outcome).toStrictEqual({
      kind: "PLANNED",
      githubUserId: user.githubUserId,
      accountId: user.id,
      alreadyDeleted: false,
      wouldRemoveApiToken: true,
      wouldScrubForgeIdentities: 1,
      wouldClear: ["github_login", "avatar_url", "encrypted_oauth_token"],
    });
    expect(await usersRow(user.id)).toEqual(before.user);
    expect(
      await sql<Record<string, unknown>[]>`
        select to_jsonb(t) as row from api_tokens as t where t.user_id = ${user.id} order by t.created_at
      `,
    ).toEqual(before.tokens);
    expect(
      await sql<Record<string, unknown>[]>`
        select to_jsonb(t) as row from user_forge_identities as t where t.user_id = ${user.id} order by t.created_at, t.id
      `,
    ).toEqual(before.identities);
  });

  it("case 6: refuses a sponsor until the operator's unregister releases every registration, so deletion completes", async () => {
    const { sponsor, repositories } = await seedOperatorSponsor();
    const before = { user: await usersRow(sponsor.id), registrations: await sponsorRegistrations(sponsor.id), ledger: await ledgerTotals() };
    const blocked = await deleteAccount(sql, sponsor.githubUserId, { confirm: true });
    expect(blocked).toMatchObject({ kind: "SPONSOR_BLOCKED", repositories: repositories.map(({ ownerName, provider, instanceUrl }) => ({ ownerName, provider, instanceUrl })) });
    expect(await deleteAccount(sql, sponsor.githubUserId, { confirm: false })).toMatchObject({ kind: "SPONSOR_BLOCKED" });

    // The dry run lists what would happen and writes nothing.
    const planned = await operatorUnregister(sql, sponsor.githubUserId, { confirm: false });
    expect(planned).toStrictEqual({ kind: "PLANNED", githubUserId: sponsor.githubUserId, accountId: sponsor.id, repositories });
    expect({ user: await usersRow(sponsor.id), registrations: await sponsorRegistrations(sponsor.id) }).toEqual({ user: before.user, registrations: before.registrations });
    expect(await queuedCleanups(sponsor.id)).toEqual([]);

    const done = await operatorUnregister(sql, sponsor.githubUserId, { confirm: true });
    expect(done).toStrictEqual({
      kind: "UNREGISTERED", githubUserId: sponsor.githubUserId, accountId: sponsor.id,
      repositories: repositories.map((row) => ({ ...row, outcome: "UNREGISTERED" })),
    });
    for (const { row } of await sponsorRegistrations(sponsor.id)) {
      expect(row).toMatchObject({ active: false, webhook_credential_id: null, encrypted_webhook_secret: null, webhook_configured_at: null });
      expect((row as { unregistered_at: unknown }).unregistered_at).not.toBeNull();
    }
    // Exactly the hooked non-App rows queued their hook, as the row held it; no credit moved.
    const queued = new Set(repositories.filter((row) => row.queuesWebhookCleanup).map((row) => row.ownerName));
    type StoredRow = { github_repository_id: number; owner_name: string; github_webhook_id: number; provider: string; instance_url: string | null };
    expect(await queuedCleanups(sponsor.id)).toEqual(before.registrations.map(({ row }) => row as StoredRow).filter((row) => queued.has(row.owner_name)).map((row) => ({
      githubRepositoryId: row.github_repository_id, ownerName: row.owner_name, webhookId: row.github_webhook_id, provider: row.provider, instanceUrl: row.instance_url,
    })));
    expect(await ledgerTotals()).toEqual(before.ledger);

    expect(await deleteAccount(sql, sponsor.githubUserId, { confirm: true })).toMatchObject({ kind: "DELETED", alreadyDeleted: false, removedApiTokens: 0, scrubbedForgeIdentities: 0 });
    expect(await operatorUnregister(sql, sponsor.githubUserId, { confirm: true })).toMatchObject({ kind: "UNREGISTERED", repositories: [] });
    expect(await operatorUnregister(sql, 9_876_543_211, { confirm: true })).toStrictEqual({ kind: "UNKNOWN_ACCOUNT", githubUserId: 9_876_543_211 });
  });

  it("case 6a: queues each hook before its unregister write and reports a row the store does not unregister", async () => {
    const { sponsor, repositories } = await seedOperatorSponsor();
    const real = new PostgresRepositoryStore(sql);
    const calls: string[] = [];
    const faulty = (ownerName: string, fault: () => ReturnType<OperatorUnregisterStore["unregisterRepository"]>): OperatorUnregisterStore => ({
      saveAbandonedWebhookCleanup: (record) => real.saveAbandonedWebhookCleanup(record),
      unregisterRepository: (input) => { calls.push(input.ownerName); return input.ownerName === ownerName ? fault() : real.unregisterRepository(input); },
    });
    const live = async () => (await sponsorRegistrations(sponsor.id)).filter(({ row }) => (row as { unregistered_at: unknown }).unregistered_at === null)
      .map(({ row }) => (row as { owner_name: string }).owner_name);
    const [first, second] = repositories.map((row) => row.ownerName);

    // The first row's write throws after its hook was queued: the record outlives the failure, nothing after it ran.
    await expect(operatorUnregister(sql, sponsor.githubUserId, { confirm: true }, faulty(first!, () => Promise.reject(new Error("write failed"))))).rejects.toThrow("write failed");
    expect(calls).toEqual([first]);
    expect(await queuedCleanups(sponsor.id)).toMatchObject([{ ownerName: first }]);
    expect(await live()).toHaveLength(repositories.length);

    // A refusal on the second row is reported beside the rows that did unregister.
    calls.length = 0;
    const incomplete = await operatorUnregister(sql, sponsor.githubUserId, { confirm: true }, faulty(second!, async () => ({ kind: "FORBIDDEN" })));
    expect(calls).toEqual(repositories.map((row) => row.ownerName));
    expect(incomplete).toMatchObject({
      kind: "UNREGISTER_INCOMPLETE",
      repositories: repositories.map((row) => ({ ownerName: row.ownerName, outcome: row.ownerName === second ? "FORBIDDEN" : "UNREGISTERED" })),
    });
    expect(await live()).toEqual([second]);

    // ALREADY_UNREGISTERED, which a concurrent unregistration answers, is not a failure.
    const already = await operatorUnregister(sql, sponsor.githubUserId, { confirm: true }, faulty(second!, async () => ({ kind: "ALREADY_UNREGISTERED", repository: {} as never })));
    expect(already).toMatchObject({ kind: "UNREGISTERED", repositories: [{ ownerName: second, outcome: "ALREADY_UNREGISTERED" }] });

    // A rerun with the real store converges on the one row left.
    expect(await operatorUnregister(sql, sponsor.githubUserId, { confirm: true })).toMatchObject({ kind: "UNREGISTERED", repositories: [{ ownerName: second, outcome: "UNREGISTERED" }] });
    expect(await live()).toEqual([]);
  });

  it("case 7: an unknown account is reported and left alone", async () => {
    expect(await deleteAccount(sql, 9_876_543_210, { confirm: true })).toStrictEqual({ kind: "UNKNOWN_ACCOUNT", githubUserId: 9_876_543_210 });
  });

  it("case 8: exports the account before and after deletion without any secret material", async () => {
    const seed = await seedDeletionCandidate({ forgeUserId: 777 });
    const contributor = seed.contributor;

    const document = await exportAccount(sql, contributor.githubUserId);
    expect(document).not.toBeNull();
    const exported = document!;
    expect(exported.formatVersion).toBe(2);
    expect(new Date(exported.exportedAt).toISOString()).toEqual(exported.exportedAt);
    expect(exported.account.githubLogin).toBe(`contributor-${contributor.githubUserId}`);
    expect(exported.account.githubUserId).toBe(contributor.githubUserId);
    expect(exported.account.hasStoredGitHubToken).toBe(true);

    expect(exported.apiToken).not.toBeNull();
    expect(new Date(exported.apiToken!.createdAt).toISOString()).toEqual(exported.apiToken!.createdAt);
    // Every token has a bounded lifetime (migration 046); the export
    // carries the expiry alongside the creation instant, never the hash.
    expect(new Date(exported.apiToken!.expiresAt).toISOString()).toEqual(exported.apiToken!.expiresAt);
    expect(Object.keys(exported.apiToken!).sort()).toEqual(["confirmedAt", "createdAt", "expiresAt", "lastUsedAt"]);
    // The expiry must be the stored instant, not a stand-in: the export
    // reports the token as the database holds it.
    const [storedToken] = await sql<{ created_at: Date; expires_at: Date }[]>`
      select created_at, expires_at from api_tokens where user_id = ${contributor.id}
    `;
    expect(new Date(exported.apiToken!.expiresAt).toISOString()).toEqual(storedToken!.expires_at.toISOString());

    expect(exported.forgeIdentities).toHaveLength(1);
    expect(exported.forgeIdentities[0]!.forgeUserId).toBe(777);
    expect(exported.forgeIdentities[0]!.hasStoredToken).toBe(true);
    expect(typeof exported.forgeIdentities[0]!.forgeUserId).toBe("number");

    expect(exported.settlements.asCreditor).toHaveLength(1);
    expect(exported.moderationEvents.asTarget).toHaveLength(1);
    expect(exported.authoredPullRequests).toHaveLength(1);
    expect(Number(exported.authoredPullRequests[0]!.github_pull_request_id)).toBe(Number(seed.contributorPullRequestGithubId));

    // No stored secret bytes anywhere, in either encoding. The forge token is
    // read back as stored: a fresh encryption has a fresh IV and could never match.
    const serialized = JSON.stringify(exported);
    const [storedForgeToken] = await sql<{ encrypted_token: Buffer }[]>`
      select encrypted_token from user_forge_identities where user_id = ${contributor.id}
    `;
    const secretBytes = [Buffer.from("github-oauth-token-bytes", "utf8"), seed.apiTokenHash, Buffer.from(storedForgeToken!.encrypted_token)];
    for (const bytes of secretBytes) {
      expect(serialized).not.toContain(bytes.toString("utf8"));
      expect(serialized.toLowerCase()).not.toContain(bytes.toString("hex"));
    }
    // And no secret-bearing key of any shape.
    expect(collectKeys(exported).join(" ")).not.toMatch(/encrypted|token_hash|secret/i);

    // The sponsor's export lists its registration with the explicit,
    // secret-free column set.
    const sponsorDocument = await exportAccount(sql, seed.sponsor.githubUserId);
    expect(sponsorDocument).not.toBeNull();
    expect(sponsorDocument!.sponsoredRepositories).toHaveLength(1);
    expect(Object.keys(sponsorDocument!.sponsoredRepositories[0]!).sort()).toEqual([
      "active", "createdAt", "id", "instanceUrl", "ownerName", "provider", "unregisteredAt",
    ]);
    expect(sponsorDocument!.sponsoredRepositories[0]!.ownerName).toBe(seed.ownerName);

    // After deletion the export still works, with the secrets gone.
    await deleteAccount(sql, contributor.githubUserId, { confirm: true });
    const afterDeletion = await exportAccount(sql, contributor.githubUserId);
    expect(afterDeletion).not.toBeNull();
    expect(afterDeletion!.account.deletedAt).not.toBeNull();
    expect(afterDeletion!.account.hasStoredGitHubToken).toBe(false);
    expect(afterDeletion!.apiToken).toBeNull();

    expect(await exportAccount(sql, 9_876_543_210)).toBeNull();
  });

  it("case 9: the export covers every foreign key to users", async () => {
    // One user seeded against every referencing table, one row per (table,
    // column) pair wherever the constraints allow.
    const exporter = await insertUser("export-user");
    const other = await insertUser("export-other");
    const [repository] = await sql<{ id: string }[]>`
      insert into registered_repositories (
        github_repository_id, owner_name, sponsor_id, visibility, github_webhook_id, difficulty_scheme
      ) values (
        ${9_700_000 + nextSeedNumber()}, ${`export-owner/repo-${seedCounter}`}, ${exporter.id}, 'PUBLIC',
        ${9_700_100 + nextSeedNumber()}, ${sql.json(validDifficultyScheme())}
      ) returning id
    `;
    const repositoryId = repository!.id;
    const [issue] = await sql<{ id: string }[]>`
      insert into issues (github_issue_id, repository_id, issue_number, title, body, url, state,
                          opening_label, opening_comparison_points, opening_reserve_points)
      values (${9_700_200 + nextSeedNumber()}, ${repositoryId}, 1, 'Export fixture', '',
              'https://example.test/issue', 'CLOSED', 'M', 5, 5)
      returning id
    `;
    const issueId = issue!.id;
    const [pullRequest] = await sql<{ id: string }[]>`
      insert into pull_requests (github_pull_request_id, repository_id, issue_id, pull_request_number,
                                 url, title, body, author_id, state, merged_at)
      values (${9_700_300 + nextSeedNumber()}, ${repositoryId}, ${issueId}, 1,
              'https://example.test/pr', 'Export fixture', '', ${exporter.id}, 'MERGED', now())
      returning id
    `;
    const pullRequestId = pullRequest!.id;
    // Settlements and self-work calibrations reference the (pull request,
    // issue) pair through pull_request_issues, which also carries the
    // repository for its own composite foreign keys.
    await sql`
      insert into pull_request_issues (pull_request_id, issue_id, repository_id)
      values (${pullRequestId}, ${issueId}, ${repositoryId})
    `;
    const [settlement] = await sql<{ id: string }[]>`
      insert into settlements (pull_request_id, issue_id, creditor_id, debtor_id,
                               opening_comparison_points, settled_points, review_rounds, credits,
                               proof_sha256, status)
      values (${pullRequestId}, ${issueId}, ${exporter.id}, ${other.id}, 5, 6, 0, 6,
              ${createHash("sha256").update(`proof-${seedCounter}`).digest("hex")}, 'SETTLED')
      returning id
    `;
    const settlementId = settlement!.id;
    // A second settlement on its own pull request puts the export user on the
    // DEBTOR side too, so the settlements.asDebtor section is seeded.
    const [issue2] = await sql<{ id: string }[]>`
      insert into issues (github_issue_id, repository_id, issue_number, title, body, url, state,
                          opening_label, opening_comparison_points, opening_reserve_points)
      values (${9_700_400 + nextSeedNumber()}, ${repositoryId}, 2, 'Export fixture two', '',
              'https://example.test/issue-2', 'CLOSED', 'M', 5, 5)
      returning id
    `;
    const issue2Id = issue2!.id;
    const [pullRequest2] = await sql<{ id: string }[]>`
      insert into pull_requests (github_pull_request_id, repository_id, issue_id, pull_request_number,
                                 url, title, body, author_id, state, merged_at)
      values (${9_700_500 + nextSeedNumber()}, ${repositoryId}, ${issue2Id}, 2,
              'https://example.test/pr-2', 'Export fixture two', '', ${other.id}, 'MERGED', now())
      returning id
    `;
    await sql`
      insert into pull_request_issues (pull_request_id, issue_id, repository_id)
      values (${pullRequest2!.id}, ${issue2Id}, ${repositoryId})
    `;
    await sql`
      insert into settlements (pull_request_id, issue_id, creditor_id, debtor_id,
                               opening_comparison_points, settled_points, review_rounds, credits,
                               proof_sha256, status)
      values (${pullRequest2!.id}, ${issue2Id}, ${other.id}, ${exporter.id}, 5, 6, 0, 6,
              ${createHash("sha256").update(`proof-2-${seedCounter}`).digest("hex")}, 'SETTLED')
    `;
    await sql`
      insert into self_work_calibrations (pull_request_id, issue_id, user_id, opening_comparison_points, actual_points)
      values (${pullRequestId}, ${issueId}, ${exporter.id}, 5, 6)
    `;
    await insertApiToken(exporter.id, nextSeedNumber());
    await insertForgeIdentity(exporter.id);
    const [audit] = await sql<{ id: string }[]>`
      insert into calibration_audits (account_id, reporter_id, moderator_id, rationale,
                                      sample_started_at, sample_ended_at, settled_sample_size)
      values (${exporter.id}, ${other.id}, ${exporter.id}, 'export fixture audit',
              '2026-09-01', '2026-09-02', 3)
      returning id
    `;
    const auditId = audit!.id;
    // The reversed roles cover the reporter pair with a row of the export
    // user's own: the exporter reported an audit on the other account.
    await sql`
      insert into calibration_audits (account_id, reporter_id, rationale,
                                      sample_started_at, sample_ended_at, settled_sample_size)
      values (${other.id}, ${exporter.id}, 'export fixture reverse audit',
              '2026-09-03', '2026-09-04', 2)
    `;
    const [targetEvent] = await sql<{ id: string }[]>`
      insert into moderation_events (target_user_id, actor_id, prior_state, new_state, reason)
      values (${exporter.id}, ${other.id}, 'ACTIVE', 'UNDER_AUDIT', 'export fixture target')
      returning id
    `;
    await sql`
      insert into moderation_events (target_user_id, actor_id, prior_state, new_state, reason)
      values (${other.id}, ${exporter.id}, 'UNDER_AUDIT', 'ACTIVE', 'export fixture actor')
    `;
    await sql`
      insert into moderator_role_changes (target_account_id, actor_id, new_role)
      values (${exporter.id}, ${other.id}, 'MEMBER'), (${other.id}, ${exporter.id}, 'MEMBER')
    `;
    await sql`
      insert into settlement_override_requests (issue_id, requester_id, reason)
      values (${issueId}, ${exporter.id}, 'export fixture open')
    `;
    await sql`
      insert into settlement_override_requests (issue_id, requester_id, reason, state, decided_by_id,
                                                decision_reason, decided_at)
      values (${issueId}, ${other.id}, 'export fixture declined', 'DECLINED', ${exporter.id},
              'declined by fixture', now())
    `;
    await sql`
      insert into sanction_contest_requests (account_id, sanction_event_id, request_reason)
      values (${exporter.id}, ${targetEvent!.id}, 'export fixture contest open')
    `;
    await sql`
      insert into sanction_contest_requests (account_id, sanction_event_id, request_reason, state,
                                             decision, decided_by, decided_reason, decided_at)
      values (${other.id}, ${targetEvent!.id}, 'export fixture contest decided', 'DECIDED', 'DENIED',
              ${exporter.id}, 'declined by fixture', now())
    `;
    await sql`
      insert into reconciliation_runs (requested_by_user_id, status, started_at)
      values (${exporter.id}, 'COMPLETED', '2026-09-01T00:00:00Z')
    `;
    await sql`
      insert into reconciliation_runs (requested_by_user_id, status, started_at, graphql_cost,
                                       graphql_cost_sponsor_id, graphql_observed_responses,
                                       graphql_unmeasured_responses)
      values (null, 'COMPLETED', '2026-09-02T00:00:00Z', 5, ${exporter.id}, 2, 0)
    `;
    await sql`
      insert into repository_reconciliation_usage (sponsor_id, repository_id, debt, measured_at, rate_per_second)
      values (${exporter.id}, ${repositoryId}, 1.5, '2026-09-01T00:00:00Z', 0.5)
    `;
    await sql`
      insert into reconciliation_sweep_rounds (sponsor_id, window_start, next_enqueue_at)
      values (${exporter.id}, '2026-09-01T00:00:00Z', '2026-09-01T06:00:00Z')
    `;
    await sql`
      insert into reconciliation_sweep_catchups (repository_id, sponsor_id, created_at, updated_at)
      values (${repositoryId}, ${exporter.id}, '2026-09-01T00:00:00Z', '2026-09-01T00:30:00Z')
    `;
    const [adjustment] = await sql<{ id: string }[]>`
      insert into moderation_credit_adjustments (moderation_event_id, calibration_audit_id,
                                                 target_account_id, gap_per_pair, pair_count,
                                                 total_amount, reason)
      values (${targetEvent!.id}, ${auditId}, ${exporter.id}, 0.5, 1, 2, 'export fixture adjustment')
      returning id
    `;
    await sql`
      insert into moderation_credit_adjustment_lines (adjustment_id, settlement_id, creditor_id, amount)
      values (${adjustment!.id}, ${settlementId}, ${exporter.id}, 2)
    `;
    const [disputedPr] = await sql<{ id: string }[]>`
      insert into pull_requests (github_pull_request_id, repository_id, issue_id, pull_request_number,
                                 url, title, body, author_id, state)
      values (${9_700_600 + nextSeedNumber()}, ${repositoryId}, ${issueId}, 3,
              'https://example.test/pr-3', 'Disputed contribution', '', ${exporter.id}, 'CLOSED')
      returning id
    `;
    const [dispute] = await sql<{ id: string }[]>`
      insert into closed_pr_dispute_requests (
        contributor_id, pull_request_id, issue_id, landed_commit_url, landed_commit_author_id, request_reason,
        state, decision, decided_by, decided_reason, decided_at, moderator_figure, awarded_points
      ) values (
        ${exporter.id}, ${disputedPr!.id}, ${issueId}, 'https://example.test/commit/landed', ${exporter.id}, 'Export fixture dispute',
        'DECIDED', 'GRANTED', ${exporter.id}, 'Contribution landed elsewhere', now(), 4, 2
      ) returning id
    `;
    const [disputeAdjustment] = await sql<{ id: string }[]>`
      insert into dispute_credit_adjustments (moderation_event_id, dispute_id, target_account_id, reason)
      values (${targetEvent!.id}, ${dispute!.id}, ${exporter.id}, 'Export fixture dispute award')
      returning id
    `;
    await sql`
      insert into dispute_credit_adjustment_lines (adjustment_id, creditor_id, amount)
      values (${disputeAdjustment!.id}, ${exporter.id}, 2)
    `;
    const [team] = await sql<{ id: string }[]>`insert into teams (lead_id, name) values (${exporter.id}, 'Export fixture team') returning id`;
    await sql`insert into team_memberships (team_id, user_id) values (${team!.id}, ${exporter.id})`;
    await sql`insert into team_invitations (team_id, user_id) values (${team!.id}, ${exporter.id})`;
    await sql`insert into team_distributions (team_id, member_id, points) values (${team!.id}, ${exporter.id}, 1)`;

    await sql`
      insert into contributor_work_mail_subscriptions (user_id, address, confirm_token_hash, confirm_expires_at,
                                                       confirmed_at, last_notified_at, last_digest_at, created_at)
      values (${exporter.id}, 'exporter@example.test', ${randomBytes(32)}, now() + interval '1 day',
              now() - interval '3 days', now() - interval '2 days', now() - interval '36 hours', now() - interval '4 days')
    `;
    await sql`
      insert into contributor_work_mail_confirmations (user_id, address_digest) values (${exporter.id}, ${randomBytes(32)})
    `;

    const document = await exportAccount(sql, exporter.githubUserId);
    expect(document).not.toBeNull();
    const exported = document!;

    // The declared coverage equals the catalogue's foreign keys to users.
    const catalogPairs = (await sql<{ pair: string }[]>`
      select c.conrelid::regclass::text || '.' || a.attname as pair
      from pg_constraint c
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
      where c.contype = 'f' and c.confrelid = 'users'::regclass
      order by 1
    `).map((row) => row.pair).sort();
    const declaredPairs = userForeignKeyExports.map((entry) => `${entry.table}.${entry.column}`).sort();
    expect(declaredPairs).toEqual(catalogPairs);
    const [{ columns }] = await sql<{ columns: string[] }[]>`select array_agg(a.attname::text) as columns from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey) where i.indrelid = 'reconciliation_sweep_rounds'::regclass and i.indisprimary`;
    expect(userForeignKeyExports.find((entry) => entry.table === "reconciliation_sweep_rounds")).toMatchObject({ orderBy: columns });

    // Every seeded row appears in its declared section, complete and in order.
    for (const entry of userForeignKeyExports) {
      if (entry.kind !== "jsonb") continue;
      const expected = await sql.unsafe<Record<string, unknown>[]>(
        // Same constant identifiers the export module itself interpolates.
        `select to_jsonb(t) as row from ${entry.table} as t` +
        ` where t.${entry.column} = $1` +
        ` order by ${entry.orderBy.map((column) => `"${column}"`).join(", ")}`,
        [exporter.id],
      );
      // An empty seed could only ever match an empty expectation, so each
      // section must hold at least the row this case planted.
      expect(expected.length, `section ${entry.path} is seeded`).toBeGreaterThan(0);
      expect(sectionAt(exported, entry.path), `section ${entry.path}`).toEqual(expected.map((row) => row.row));
    }

    // The explicit sections carry their seeded rows too, secrets as booleans.
    expect(exported.sponsoredRepositories).toHaveLength(1);
    expect(exported.sponsoredRepositories[0]!.id).toBe(repositoryId);
    expect(exported.forgeIdentities).toHaveLength(1);
    expect(exported.forgeIdentities[0]!.hasStoredToken).toBe(true);
    expect(exported.apiToken).not.toBeNull();
    const [workMail] = await sql<{ created_at: Date; confirm_expires_at: Date; confirmed_at: Date; last_notified_at: Date; last_digest_at: Date }[]>`
      select created_at, confirm_expires_at, confirmed_at, last_notified_at, last_digest_at
      from contributor_work_mail_subscriptions where user_id = ${exporter.id}
    `;
    // Five distinct instants, so a swapped field fails; the token hash is never exported, not even as a flag.
    expect(exported.workMail).toEqual({
      address: "exporter@example.test", confirmedAt: workMail!.confirmed_at.toISOString(),
      lastNotifiedAt: workMail!.last_notified_at.toISOString(), lastDigestAt: workMail!.last_digest_at.toISOString(),
      createdAt: workMail!.created_at.toISOString(), confirmExpiresAt: workMail!.confirm_expires_at.toISOString(),
    });
  });

  it("case 10: resolves no account for a token row that outlives its deleted account", async () => {
    const user = await insertUser("deleted-token-resolver");
    const store = new PostgresApiTokenStore(sql);
    const hash = tokenHash(nextSeedNumber());
    await store.issueToken(user.id, hash);

    // Sanity, live case: the token resolves its account before deletion.
    await expect(store.findAccountByTokenHash(hash)).resolves.toEqual({ id: user.id, tokenId: expect.any(String), role: "MEMBER", enforcementState: "ACTIVE" });

    await deleteAccount(sql, user.githubUserId, { confirm: true });

    // The deletion removed the token row itself (case 1 pins that), so one is
    // replanted behind the deleted row: a mint by a release still serving the
    // previous code, or any path the route gates do not cover. The store must
    // refuse on the account row's deleted_at alone.
    await sql`insert into api_tokens (user_id, token_hash) values (${user.id}, ${hash})`;
    await expect(store.findAccountByTokenHash(hash)).resolves.toBeNull();
  });

  it("case 11: deleting a moderator resets the role, so authority does not survive deletion", async () => {
    const moderator = await insertUser("deletion-role-reset");
    await sql`update users set role = 'MODERATOR' where id = ${moderator.id}`;

    const outcome = await deleteAccount(sql, moderator.githubUserId, { confirm: true });
    expect(outcome.kind).toBe("DELETED");

    const [row] = await sql<{ role: string; deleted_at: Date | null }[]>`
      select role, deleted_at from users where id = ${moderator.id}
    `;
    expect(row!.deleted_at).not.toBeNull();
    expect(row!.role).toBe("MEMBER");
  });

  // The last-live-moderator flag: "live" is
  // `role = 'MODERATOR' and deleted_at is null`, and the deleting account is
  // the last one only when no OTHER live moderator exists. Each case cleans up
  // after itself — every moderator it seeds ends the case deleted — so the
  // shared file database carries no live moderator into the next case.

  it("case 12: flags the deletion of the instance's last live moderator", async () => {
    const moderator = await insertUser("sole-live-moderator");
    await sql`update users set role = 'MODERATOR' where id = ${moderator.id}`;

    const outcome = await deleteAccount(sql, moderator.githubUserId, { confirm: true });

    expect(outcome).toStrictEqual({
      kind: "DELETED",
      githubUserId: moderator.githubUserId,
      accountId: moderator.id,
      alreadyDeleted: false,
      deletedAt: expect.any(String),
      removedApiTokens: 0,
      scrubbedForgeIdentities: 0,
      leftNoLiveModerator: true,
    });
  });

  it("case 13: a second live moderator keeps the flag down, and is the last one once the first is gone", async () => {
    const first = await insertUser("two-live-moderators-first");
    const second = await insertUser("two-live-moderators-second");
    await sql`update users set role = 'MODERATOR' where id in (${first.id}, ${second.id})`;

    const firstOutcome = await deleteAccount(sql, first.githubUserId, { confirm: true });
    expect(firstOutcome).toMatchObject({ kind: "DELETED", leftNoLiveModerator: false });

    const secondOutcome = await deleteAccount(sql, second.githubUserId, { confirm: true });
    expect(secondOutcome).toMatchObject({ kind: "DELETED", leftNoLiveModerator: true });
  });

  it("case 14: a deleted moderator row does not count as a survivor", async () => {
    const survivorCandidate = await insertUser("deleted-moderator-survivor-candidate");
    const gone = await insertUser("deleted-moderator-already-gone");
    await sql`update users set role = 'MODERATOR' where id in (${survivorCandidate.id}, ${gone.id})`;

    // The real deletion scrubs the row into the shape the schema demands of a
    // deleted account, and leaves one live moderator behind (the candidate).
    const goneOutcome = await deleteAccount(sql, gone.githubUserId, { confirm: true });
    expect(goneOutcome).toMatchObject({ kind: "DELETED", leftNoLiveModerator: false });

    // The candidate is the only LIVE moderator: the deleted row is no
    // survivor, so this deletion still leaves no live moderator.
    const outcome = await deleteAccount(sql, survivorCandidate.githubUserId, { confirm: true });
    expect(outcome).toStrictEqual({
      kind: "DELETED",
      githubUserId: survivorCandidate.githubUserId,
      accountId: survivorCandidate.id,
      alreadyDeleted: false,
      deletedAt: expect.any(String),
      removedApiTokens: 0,
      scrubbedForgeIdentities: 0,
      leftNoLiveModerator: true,
    });
  });

  it("case 15: removes the account's work-mail address and confirmation history, and no one else's", async () => {
    const leaving = await insertUser("work-mail-leaving");
    const staying = await insertUser("work-mail-staying");
    for (const user of [leaving, staying]) {
      await sql`
        insert into contributor_work_mail_subscriptions (user_id, address, confirmed_at)
        values (${user.id}, ${`user-${user.githubUserId}@example.test`}, now())
      `;
      await sql`
        insert into contributor_work_mail_confirmations (user_id, address_digest)
        values (${user.id}, ${randomBytes(32)}), (${user.id}, ${randomBytes(32)})
      `;
    }
    const workMailRows = async (userId: string) => {
      const [row] = await sql<{ subscriptions: number; confirmations: number }[]>`
        select (select count(*)::int from contributor_work_mail_subscriptions where user_id = ${userId}) as subscriptions,
               (select count(*)::int from contributor_work_mail_confirmations where user_id = ${userId}) as confirmations
      `;
      return row;
    };

    expect((await deleteAccount(sql, leaving.githubUserId, { confirm: false })).kind).toBe("PLANNED");
    expect(await workMailRows(leaving.id)).toEqual({ subscriptions: 1, confirmations: 2 });

    // A failure later in the deletion rolls the work-mail erasure back with it: one transaction.
    await sql`create function refuse_account_scrub() returns trigger language plpgsql as $$
      begin raise exception 'test refuses the scrub'; end $$`;
    await sql`create trigger refuse_account_scrub before update on users
      for each row execute function refuse_account_scrub()`;
    try {
      await expect(deleteAccount(sql, leaving.githubUserId, { confirm: true })).rejects.toThrow("test refuses the scrub");
    } finally {
      await sql`drop trigger refuse_account_scrub on users`;
      await sql`drop function refuse_account_scrub()`;
    }
    expect(await workMailRows(leaving.id)).toEqual({ subscriptions: 1, confirmations: 2 });

    expect((await deleteAccount(sql, leaving.githubUserId, { confirm: true })).kind).toBe("DELETED");
    expect(await workMailRows(leaving.id)).toEqual({ subscriptions: 0, confirmations: 0 });
    expect(await workMailRows(staying.id)).toEqual({ subscriptions: 1, confirmations: 2 });
  });
});
