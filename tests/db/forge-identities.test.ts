import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres, { type Sql } from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { runMigrations } from "../../scripts/migrate";
import { credentialBinding, encryptToken } from "@/lib/security/token-cipher";
import { closeSql, getSql } from "@/lib/db/client";
import { DELETED_ACCOUNT_LOGIN } from "@/lib/accounts/deletion";
import { PostgresForgeIdentityStore } from "@/lib/forge/postgres-identities-store";
import { PostgresRepositoryStore } from "@/lib/repositories/postgres-store";
import { upgradeRepositoryWebhooks, type WebhookUpgradeDependencies } from "@/lib/repositories/upgrade-webhooks";
import { validDifficultyScheme } from "../support/difficulty-scheme";
import { materializeRepositoryFixture } from "../support/materialized-repository";
import { startPostgresContainer } from "../support/postgres-container";

let sql: Sql;
// 32 raw bytes, base64url: a real key for the real cipher round-trips these tests exercise.
const TEST_ENCRYPTION_KEY = Buffer.from("0123456789abcdef0123456789abcdef").toString("base64url");
let container: StartedTestContainer;
let databaseUrl: string;
const originalDatabaseUrl = process.env.OVERFLOW_DATABASE_URL;

beforeAll(async () => {
  const started = await startPostgresContainer({ database: "forge", user: "forge", password: "forge" });
  container = started.container;
  databaseUrl = started.databaseUrl;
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

/** A linked identity row for one user, with the fields the caller wants to vary. */
async function insertIdentity(
  userId: string,
  overrides: { instanceUrl?: string; provider?: string; forgeUserId?: number } = {},
): Promise<void> {
  await sql`
    insert into user_forge_identities
      (user_id, provider, instance_url, forge_user_id, forge_login, encrypted_token, verified_at)
    values (
      ${userId}, ${overrides.provider ?? "gitlab"}, ${overrides.instanceUrl ?? "https://gitlab.com"},
      ${overrides.forgeUserId ?? 4242}, 'tester', ${Buffer.from("token-bytes")}, now()
    )
  `;
}

describe("migration 038: forge identities and provider columns", () => {
  it("creates user_forge_identities keyed on the exact provider, instance and forge-user triple", async () => {
    const constraints = await sql<{ conname: string }[]>`
      select conname from pg_constraint
      where conrelid = 'user_forge_identities'::regclass and contype = 'u'
    `;
    expect(constraints).toHaveLength(1);
    const triple = await sql<{ attname: string }[]>`
      select a.attname from pg_index i
      join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
      where i.indrelid = 'user_forge_identities'::regclass and i.indisunique and not i.indisprimary
      order by a.attname
    `;
    expect(triple.map((row) => row.attname)).toEqual(["forge_user_id", "instance_url", "provider"]);
  });

  it("accepts two identities differing only in instance_url and rejects a duplicate triple", async () => {
    const [user] = await sql<{ id: string }[]>`
      insert into users (github_user_id, github_login) values (910001, 'forge-tester') returning id
    `;
    // gitlab.com and a self-hosted instance are distinct namespaces: the same
    // forge user id under both is two identities, not one.
    await insertIdentity(user.id);
    await insertIdentity(user.id, { instanceUrl: "https://gitlab.example.com" });
    await expect(insertIdentity(user.id)).rejects.toThrow();
  });

  it("rejects a provider outside the accepted set and a malformed instance_url", async () => {
    const [user] = await sql<{ id: string }[]>`
      insert into users (github_user_id, github_login) values (910002, 'forge-typo') returning id
    `;
    // The partial message names the violated CHECK constraint, so the case
    // cannot pass vacuously on some other rejection the insert could hit.
    await expect(insertIdentity(user.id, { provider: "gitea" })).rejects.toThrow(
      /user_forge_identities_provider_check/,
    );
    await expect(insertIdentity(user.id, { instanceUrl: "https://gitlab.com/group/project" })).rejects.toThrow(
      /user_forge_identities_instance_url_check/,
    );
  });

  it("keeps the identity foreign key on the house convention: no on-delete cascade", async () => {
    // Migration 011's rule, the reason this table shape carries a bare
    // `references users`: an account that still holds a credential is not
    // deleted out from under it. `confdeltype` 'a' is NO ACTION; a cascade
    // ('c') here is the regression this pin exists to catch.
    const [foreignKey] = await sql<{ confdeltype: string }[]>`
      select confdeltype from pg_constraint
      where conrelid = 'user_forge_identities'::regclass and contype = 'f'
        and conname = 'user_forge_identities_user_id_fkey'
    `;
    expect(foreignKey, "the user_id foreign key constraint exists").toBeDefined();
    expect(foreignKey!.confdeltype).toBe("a");
  });

  it("defaults fresh GitHub-shaped registered_repositories and settlements rows to github and null", async () => {
    const fixture = await materializeRepositoryFixture(sql);
    const [repository] = await sql<{ provider: string; instance_url: string | null; forge_project_id: number | null }[]>`
      select provider, instance_url, forge_project_id from registered_repositories where id = ${fixture.repositoryId}
    `;
    expect(repository).toEqual({ provider: "github", instance_url: null, forge_project_id: null });
    // Filtered to the fixture's own settlement by its pull request, not the
    // first settlements row, so the case reads the row it created.
    const fixturePullRequestId = fixture.fold.settlements[0]!.githubPullRequestId;
    const [settlement] = await sql<{ provider: string; instance_url: string | null }[]>`
      select settlements.provider, settlements.instance_url
      from settlements
      join pull_requests on pull_requests.id = settlements.pull_request_id
      where pull_requests.github_pull_request_id = ${fixturePullRequestId}
    `;
    expect(settlement).toEqual({ provider: "github", instance_url: null });
  });

  it("keeps the partial unique index off GitHub rows, so they never collide on the null forge key", async () => {
    const index = await sql<{ indexdef: string }[]>`
      select indexdef from pg_indexes
      where tablename = 'registered_repositories' and indexdef like '%forge_project_id%'
    `;
    expect(index).toHaveLength(1);
    expect(index[0]!.indexdef).toContain("WHERE (provider <> 'github'::text)");
  });

  it("stores a GitLab-shaped registration row whose webhook id is null, and reads it back", async () => {
    const fixture = await materializeRepositoryFixture(sql);
    const [row] = await sql<{ sponsor_id: string }[]>`
      select sponsor_id from registered_repositories where id = ${fixture.repositoryId}
    `;
    const store = new PostgresRepositoryStore();
    const created = await store.createRepository({
      githubRepositoryId: 920_001,
      webhookCredential: null,
      ownerName: "gitlab-group/gitlab-project",
      sponsorId: row!.sponsor_id,
      visibility: "PUBLIC",
      githubWebhookId: null,
      registrationMethod: "oauth_hook" as const,
      difficultyScheme: validDifficultyScheme(),
    });
    expect(created).not.toBeNull();
    expect(created!.githubWebhookId).toBeNull();
    const reread = await store.findRepositoryByGitHubId(920_001);
    expect(reread).not.toBeNull();
    expect(reread!.githubWebhookId).toBeNull();
  });

  it("skips a null-webhook-id registration in the webhook upgrade drain before any credential or gateway work", async () => {
    // A repository registered without a webhook has nothing to drain. The
    // drain's skip is load-bearing: with it removed the run would reach for
    // the sponsor's GitHub credentials and build a gateway, so this case
    // kills that mutant three ways — the reported outcome shape, the summary
    // counts, and the credential-read log.
    const fixture = await materializeRepositoryFixture(sql);
    const [row] = await sql<{ sponsor_id: string }[]>`
      select sponsor_id from registered_repositories where id = ${fixture.repositoryId}
    `;
    const store = new PostgresRepositoryStore();
    const created = await store.createRepository({
      githubRepositoryId: 920_002,
      webhookCredential: null,
      ownerName: "gitlab-group/another-project",
      sponsorId: row!.sponsor_id,
      visibility: "PUBLIC",
      githubWebhookId: null,
      registrationMethod: "oauth_hook" as const,
      difficultyScheme: validDifficultyScheme(),
    });
    expect(created).not.toBeNull();

    const outcomes: unknown[] = [];
    const credentialReads: string[] = [];
    const dependencies: WebhookUpgradeDependencies = {
      store: {
        withWebhookUpgradeLock: async (_id, operation) => operation(),
        stageWebhookCredential: async () => { throw new Error("must not stage a hookless registration"); },
        finalizeWebhookCredential: async () => false, markWebhookRederivationOwed: async () => null, clearWebhookRederivationOwed: async () => {},
        listActiveRepositoryIds: async () => [created!.id],
        findActiveRepositoryById: async (id) => (created!.id === id ? { ...created! } : null),
        findActiveRepositoryForgeById: async () => ({ provider: "gitlab", instanceUrl: "https://gitlab.example.com" }),
        getGitHubAccessToken: async (sponsorId) => {
          credentialReads.push(sponsorId);
          return `token-${sponsorId}`;
        },
        getForgeToken: async () => { throw new Error("must not read a forge identity for a webhook-less registration"); },
        requestRepositoryRederivation: async () => {
          throw new Error("no queue work may be requested for a webhook-less repository");
        },
      },
      webhookUrls: { github: "", gitlab: "" },
      createGateway: () => {
        throw new Error("no gateway may be built for a webhook-less repository");
      },
      createGitLabGateway: () => {
        throw new Error("no GitLab gateway may be built for a webhook-less repository");
      },
      report: (outcome) => {
        outcomes.push(outcome);
      },
      writeError: (line) => { outcomes.push(line); },
    };

    expect(await upgradeRepositoryWebhooks(dependencies)).toEqual({ succeeded: 1, failed: 0, gone: 0 });
    expect(outcomes).toEqual([
      { repositoryId: created!.id, subscription: "NOT_APPLICABLE", queue: "NOT_ATTEMPTED", failure: null },
    ]);
    expect(credentialReads).toEqual([]);
  });

  it("refreshes the owner's re-link on the same row and refuses the same triple for another account", async () => {
    const store = new PostgresForgeIdentityStore(sql, TEST_ENCRYPTION_KEY);
    const [owner] = await sql<{ id: string }[]>`
      insert into users (github_user_id, github_login) values (930001, 'forge-owner') returning id
    `;
    const [outsider] = await sql<{ id: string }[]>`
      insert into users (github_user_id, github_login) values (930002, 'forge-outsider') returning id
    `;
    const link = {
      provider: "gitlab",
      instanceUrl: "https://gitlab.example.com",
      forgeUserId: 7007,
      encryptedToken: "v1.test.envelope",
    };
    const first = await store.upsertIdentity({
      userId: owner!.id, forgeLogin: "tester-v1", ...link,
    });
    expect(first).not.toBeNull();

    // The owner's re-link refreshes login and verification on the SAME row.
    const refreshed = await store.upsertIdentity({
      userId: owner!.id, forgeLogin: "tester-v2", ...link,
    });
    expect(refreshed).not.toBeNull();
    expect(refreshed!.id).toBe(first!.id);
    expect(refreshed!.forgeLogin).toBe("tester-v2");

    // Another account presenting the same triple must not take the row over:
    // the conditional upsert inserts nothing and answers null.
    const stolen = await store.upsertIdentity({
      userId: outsider!.id, forgeLogin: "outsider", ...link,
    });
    expect(stolen).toBeNull();
    const after = await sql<{ forge_login: string; user_id: string }[]>`
      select forge_login, user_id::text as user_id from user_forge_identities
      where provider = 'gitlab' and instance_url = 'https://gitlab.example.com' and forge_user_id = 7007
    `;
    expect(after).toEqual([{ forge_login: "tester-v2", user_id: owner!.id }]);
  });

  it("deletes only the owner's identity: a foreign user's delete is a no-op", async () => {
    const store = new PostgresForgeIdentityStore(sql, TEST_ENCRYPTION_KEY);
    const [owner] = await sql<{ id: string }[]>`
      insert into users (github_user_id, github_login) values (930003, 'delete-owner') returning id
    `;
    const [foreign] = await sql<{ id: string }[]>`
      insert into users (github_user_id, github_login) values (930004, 'delete-foreign') returning id
    `;
    const identity = await store.upsertIdentity({
      userId: owner!.id,
      provider: "gitlab",
      instanceUrl: "https://delete-test.example.com",
      forgeUserId: 7008,
      forgeLogin: "deletable",
      encryptedToken: "v1.test.envelope",
    });
    expect(identity).not.toBeNull();

    // A foreign id deletes nothing and reports it.
    expect(await store.deleteForUser({ identityId: identity!.id, userId: foreign!.id })).toBe(false);
    // The owner's delete removes the row.
    expect(await store.deleteForUser({ identityId: identity!.id, userId: owner!.id })).toBe(true);
  });

  it("lists exactly the identity view fields and never the encrypted token", async () => {
    const store = new PostgresForgeIdentityStore(sql, TEST_ENCRYPTION_KEY);
    const [user] = await sql<{ id: string }[]>`
      insert into users (github_user_id, github_login) values (930005, 'list-owner') returning id
    `;
    await store.upsertIdentity({
      userId: user!.id,
      provider: "gitlab",
      instanceUrl: "https://list-test.example.com",
      forgeUserId: 7009,
      forgeLogin: "lister",
      encryptedToken: "v1.secret.never-leak",
    });
    const listed = await store.listForUser(user!.id);
    const mine = listed.filter((identity) => identity.instanceUrl === "https://list-test.example.com");
    expect(mine).toHaveLength(1);
    // The view's exact field set: no encrypted_token, no user_id, no envelope.
    expect(Object.keys(mine[0]!).sort()).toEqual([
      "forgeLogin", "id", "instanceUrl", "provider", "tokenFailedAt", "verifiedAt",
    ]);
    expect(JSON.stringify(mine[0])).not.toContain("never-leak");
  });

  it("keeps the token column out of the list query itself, not just out of the view mapping", async () => {
    // The view mapping already projects the token away; this pin holds the
    // QUERY to the same containment, so a secret is never fetched to be
    // dropped. The mutant it kills: re-adding encrypted_token to the select.
    const { readFile } = await import("node:fs/promises");
    const { fileURLToPath } = await import("node:url");
    const storeSource = await readFile(
      fileURLToPath(new URL("../../src/lib/forge/postgres-identities-store.ts", import.meta.url)),
      "utf8",
    );
    const listSelect = storeSource.slice(
      storeSource.indexOf("async listForUser"),
      storeSource.indexOf("upsertIdentity(input"),
    );
    expect(listSelect).toContain("select id, provider, instance_url, forge_login, verified_at");
    expect(listSelect).not.toContain("encrypted_token");
  });

  it("refuses a deleted account's identity link and leaves the scrubbed row scrubbed", async () => {
    const store = new PostgresForgeIdentityStore(sql, TEST_ENCRYPTION_KEY);
    const [user] = await sql<{ id: string }[]>`
      insert into users (github_user_id, github_login) values (930010, 'scrub-owner') returning id
    `;
    const link = {
      provider: "gitlab",
      instanceUrl: "https://scrub-test.example.com",
      forgeUserId: 7015,
    };
    const linked = await store.upsertIdentity({
      userId: user!.id, forgeLogin: "scrubbed", encryptedToken: "v1.envelope", ...link,
    });
    expect(linked).not.toBeNull();
    // Stand in for the deletion scrub: token dropped, tombstone login, failure stamp.
    await sql`
      update user_forge_identities
      set encrypted_token = null, forge_login = ${DELETED_ACCOUNT_LOGIN}, token_failed_at = now()
      where id = ${linked!.id}
    `;
    await sql`update users set deleted_at = now() where id = ${user!.id}`;

    // The re-link must write nothing — no fresh insert and no conflict
    // re-store over the scrub — so the scrubbed row stays scrubbed.
    await expect(store.upsertIdentity({
      userId: user!.id, forgeLogin: "came-back", encryptedToken: "v1.fresh.envelope", ...link,
    })).resolves.toBeNull();
    const [row] = await sql<{ encrypted_token: Buffer | null; forge_login: string }[]>`
      select encrypted_token, forge_login from user_forge_identities where id = ${linked!.id}
    `;
    expect(row!.encrypted_token).toBeNull();
    expect(row!.forge_login).toBe(DELETED_ACCOUNT_LOGIN);
  });

  it("refuses an identity link whose account is deleted while the link waits on the account lock", async () => {
    // The deterministic interleaving: the deletion's transaction is PROVEN to
    // hold the users row lock before the link starts, so the link's
    // `eligible_account` CTE queues behind it and its `for update` re-check
    // reads the row post-commit. The link must answer null and the scrubbed
    // row must stay scrubbed.
    const store = new PostgresForgeIdentityStore(sql, TEST_ENCRYPTION_KEY);
    const [user] = await sql<{ id: string }[]>`
      insert into users (github_user_id, github_login) values (930011, 'race-owner') returning id
    `;
    const link = {
      provider: "gitlab",
      instanceUrl: "https://race-scrub.example.com",
      forgeUserId: 7016,
    };
    const linked = await store.upsertIdentity({
      userId: user!.id, forgeLogin: "racer", encryptedToken: "v1.envelope", ...link,
    });
    expect(linked).not.toBeNull();
    await sql`
      update user_forge_identities
      set encrypted_token = null, forge_login = ${DELETED_ACCOUNT_LOGIN}, token_failed_at = now()
      where id = ${linked!.id}
    `;

    const deleter = postgres(databaseUrl, { max: 1, onnotice: () => undefined });
    try {
      let lockProven: () => void = () => {};
      const lockHeld = new Promise<void>((resolve) => { lockProven = resolve; });
      let releaseDeletion: () => void = () => {};
      const released = new Promise<void>((resolve) => { releaseDeletion = resolve; });
      const deletion = (async () => deleter.begin(async (tx) => {
        await tx`select id from users where id = ${user!.id} for update`;
        lockProven();
        await released;
        await tx`update users set deleted_at = now() where id = ${user!.id}`;
      }))();
      await lockHeld;

      const relink = store.upsertIdentity({
        userId: user!.id, forgeLogin: "came-back", encryptedToken: "v1.fresh.envelope", ...link,
      });
      releaseDeletion();
      await deletion;

      await expect(relink).resolves.toBeNull();
      const [row] = await sql<{ encrypted_token: Buffer | null; forge_login: string }[]>`
        select encrypted_token, forge_login from user_forge_identities where id = ${linked!.id}
      `;
      expect(row!.encrypted_token).toBeNull();
      expect(row!.forge_login).toBe(DELETED_ACCOUNT_LOGIN);
    } finally {
      await deleter.end({ timeout: 0 });
    }
  });

  it("gates the identity write on a live account under the account lock in one statement", async () => {
    // Guard-shape pin, matching the repository store's sponsor-CTE pin: the
    // deleted_at filter and the `for update` are one guard — either half
    // alone closes only one arrival order, and the lock-less mutant can
    // survive the two-client case on arrival order. The pin holds both
    // halves of the single gating statement on the source.
    const { readFile } = await import("node:fs/promises");
    const { fileURLToPath } = await import("node:url");
    const storeSource = await readFile(
      fileURLToPath(new URL("../../src/lib/forge/postgres-identities-store.ts", import.meta.url)),
      "utf8",
    );
    const gatingStatement = storeSource.slice(
      storeSource.indexOf("eligible_account as ("),
      storeSource.indexOf("returning id, provider, instance_url, forge_login, verified_at, token_failed_at"),
    );
    expect(gatingStatement).toContain("deleted_at is null");
    expect(gatingStatement).toContain("for update");
  });
});

describe("migration 051: https-only forge identity instances", () => {
  it("rejects an http instance_url on the instance CHECK and accepts the https form of it", async () => {
    const [user] = await sql<{ id: string }[]>`
      insert into users (github_user_id, github_login) values (910051, 'forge-cleartext') returning id
    `;
    // A forge user id no other case stores, so only the CHECK can refuse
    // these inserts; the named constraint in the match pins which one did.
    const forgeUserId = 5151;
    await expect(insertIdentity(user.id, { instanceUrl: "http://gitlab.example.com", forgeUserId })).rejects.toThrow(
      /user_forge_identities_instance_url_check/,
    );
    await expect(insertIdentity(user.id, { instanceUrl: "HTTP://gitlab.example.com", forgeUserId })).rejects.toThrow(
      /user_forge_identities_instance_url_check/,
    );
    await insertIdentity(user.id, { instanceUrl: "https://gitlab.example.com", forgeUserId });
    const stored = await sql<{ instance_url: string }[]>`
      select instance_url from user_forge_identities where user_id = ${user.id}
    `;
    expect(stored).toEqual([{ instance_url: "https://gitlab.example.com" }]);
  });

  it("validates the https CHECK against existing rows rather than adding it NOT VALID", async () => {
    const constraints = await sql<{ convalidated: boolean }[]>`
      select convalidated from pg_constraint
      where conrelid = 'user_forge_identities'::regclass
        and conname = 'user_forge_identities_instance_url_check'
    `;
    expect(constraints).toEqual([{ convalidated: true }]);
  });
});

describe("migration 041: token re-verification marking", () => {
  it("normalizes credential lookup and stamps only the supplied identity", async () => {
    const store = new PostgresForgeIdentityStore(sql, TEST_ENCRYPTION_KEY);
    const [user] = await sql<{ id: string }[]>`
      insert into users (github_user_id, github_login) values (930006, 'mark-owner') returning id
    `;
    const marked = await store.upsertIdentity({
      userId: user!.id,
      provider: "gitlab",
      instanceUrl: "https://mark-test.example.com",
      forgeUserId: 7010,
      forgeLogin: "marker",
      encryptedToken: encryptToken("normalized-token", TEST_ENCRYPTION_KEY, credentialBinding.forgeToken({
        provider: "gitlab", instanceUrl: "https://mark-test.example.com", forgeUserId: 7010,
      })),
    });
    const elsewhere = await store.upsertIdentity({
      userId: user!.id,
      provider: "gitlab",
      instanceUrl: "https://mark-other.example.com",
      forgeUserId: 7011,
      forgeLogin: "elsewhere",
      encryptedToken: "v1.test.envelope",
    });
    expect(marked).not.toBeNull();
    expect(elsewhere).not.toBeNull();

    expect(await store.getForgeToken(user!.id, "https://Mark-Test.Example.com/overspecified"))
      .toEqual({ token: "normalized-token", identityId: marked!.id });
    await store.markTokenRejected(user!.id, marked!.id);

    const listed = await store.listForUser(user!.id);
    expect(listed.find((identity) => identity.instanceUrl === "https://mark-test.example.com")!.tokenFailedAt).not.toBeNull();
    expect(listed.find((identity) => identity.instanceUrl === "https://mark-other.example.com")!.tokenFailedAt).toBeNull();
  });

  it("re-stamps the marker on a repeated failure, overwriting a stale stamp", async () => {
    const store = new PostgresForgeIdentityStore(sql, TEST_ENCRYPTION_KEY);
    const [user] = await sql<{ id: string }[]>`
      insert into users (github_user_id, github_login) values (930007, 'restamp-owner') returning id
    `;
    const identity = await store.upsertIdentity({
      userId: user!.id,
      provider: "gitlab",
      instanceUrl: "https://restamp-test.example.com",
      forgeUserId: 7012,
      forgeLogin: "restamper",
      encryptedToken: "v1.test.envelope",
    });
    expect(identity).not.toBeNull();
    await store.markTokenRejected(user!.id, identity!.id);
    // Backdate the stamp to stand in for an older failure, then let the next
    // rejection overwrite it. The assertion reads the record — the new stamp
    // is strictly later than the stale one — and never a wall-clock margin.
    await sql`
      update user_forge_identities set token_failed_at = now() - interval '2 hours'
      where id = ${identity!.id}
    `;
    const [before] = await sql<{ token_failed_at: Date }[]>`
      select token_failed_at from user_forge_identities where id = ${identity!.id}
    `;
    await store.markTokenRejected(user!.id, identity!.id);
    const [after] = await sql<{ token_failed_at: Date }[]>`
      select token_failed_at from user_forge_identities where id = ${identity!.id}
    `;
    expect(after!.token_failed_at.getTime()).toBeGreaterThan(before!.token_failed_at.getTime());
  });

  it("marks nothing and refuses nothing for an absent identity", async () => {
    const store = new PostgresForgeIdentityStore(sql, TEST_ENCRYPTION_KEY);
    await expect(store.markTokenRejected("00000000-0000-0000-0000-000000000000", "00000000-0000-0000-0000-000000000000")).resolves.toBeUndefined();
  });

  it("clears the marker and restarts the failed projects of the instance when the owner re-links the identity", async () => {
    const store = new PostgresForgeIdentityStore(sql, TEST_ENCRYPTION_KEY);
    const [user] = await sql<{ id: string }[]>`
      insert into users (github_user_id, github_login) values (930008, 'relink-owner') returning id
    `;
    const link = {
      provider: "gitlab" as const,
      instanceUrl: "https://relink-test.example.com",
      forgeUserId: 7013,
    };
    const first = await store.upsertIdentity({
      userId: user!.id, forgeLogin: "before", encryptedToken: "v1.old.envelope", ...link,
    });
    expect(first).not.toBeNull();
    const sibling = await store.upsertIdentity({
      ...link, userId: user!.id, forgeUserId: 7014, forgeLogin: "sibling", encryptedToken: "v1.sibling.envelope",
    });
    await store.markTokenRejected(user!.id, sibling!.id);
    await store.markTokenRejected(user!.id, first!.id);
    expect((await store.listForUser(user!.id)).find((identity) => identity.id === first!.id)!.tokenFailedAt).not.toBeNull();

    const project = async (id: number, state: string, failed: boolean, instanceUrl = link.instanceUrl, active = true) => {
      const [row] = await sql<{ id: string }[]>`
        insert into registered_repositories (github_repository_id, owner_name, sponsor_id, visibility, difficulty_scheme, provider, instance_url, forge_project_id, active)
        values (${id}, ${`relink/${id}`}, ${user!.id}, 'PUBLIC', ${sql.json(validDifficultyScheme())}, 'gitlab', ${instanceUrl}, ${id}, ${active}) returning id`;
      await sql`insert into repository_reconciliation_jobs (repository_id, reason, state, attempt_count, run_after, last_failure_at)
        values (${row!.id}, 'SWEEP', ${state}, 5, now() + interval '1 hour', ${failed ? new Date() : null})`;
    };
    await project(7101, "FAILED", true);
    await project(7102, "PENDING", true);
    await project(7103, "PENDING", false);
    await project(7104, "FAILED", true, "https://other-relink.example.com");
    await project(7105, "FAILED", true, link.instanceUrl, false);
    const refreshed = await store.upsertIdentity({
      userId: user!.id, forgeLogin: "after", encryptedToken: "v1.new.envelope", ...link,
    });
    expect(refreshed).not.toBeNull();
    expect(refreshed!.tokenFailedAt).toBeNull();
    expect(refreshed!.verifiedAt).not.toBeNull();
    const listed = await store.listForUser(user!.id);
    expect(listed.find((identity) => identity.id === first!.id)!.tokenFailedAt).toBeNull();
    expect(listed.find((identity) => identity.id === sibling!.id)!.tokenFailedAt).not.toBeNull();
    const due = await sql<{ id: number }[]>`select forge_project_id::int as id from repository_reconciliation_jobs as jobs
      join registered_repositories as repositories on repositories.id = jobs.repository_id
      where repositories.sponsor_id = ${user!.id} and jobs.state = 'PENDING' and jobs.run_after <= now() and jobs.attempt_count = 0 order by 1`;
    expect(due.map(({ id }) => id)).toEqual([7101, 7102]);
  });
});

describe("identity-scoped credentials", () => {
  let nextUserId = 940000;

  async function linkedPair() {
    const store = new PostgresForgeIdentityStore(sql, TEST_ENCRYPTION_KEY);
    const [user] = await sql<{ id: string }[]>`
      insert into users (github_user_id, github_login)
      values (${nextUserId++}, 'credential-owner') returning id
    `;
    const instanceUrl = `https://credentials-${nextUserId}.example.com`;
    const link = { userId: user!.id, provider: "gitlab", instanceUrl, forgeLogin: "tester" };
    const a = await store.upsertIdentity({
      ...link, forgeUserId: 1,
      encryptedToken: encryptToken("token-a", TEST_ENCRYPTION_KEY, credentialBinding.forgeToken({ ...link, forgeUserId: 1 })),
    });
    const b = await store.upsertIdentity({
      ...link, forgeUserId: 2,
      encryptedToken: encryptToken("token-b", TEST_ENCRYPTION_KEY, credentialBinding.forgeToken({ ...link, forgeUserId: 2 })),
    });
    await sql`update user_forge_identities set verified_at = '2026-09-01' where id = ${a!.id}`;
    await sql`update user_forge_identities set verified_at = '2026-09-02' where id = ${b!.id}`;
    return { store, userId: user!.id, instanceUrl, a: a!, b: b! };
  }

  it("marks only the supplied identity on a shared instance", async () => {
    const { store, userId, a, b } = await linkedPair();
    await store.markTokenRejected(userId, a.id);
    const identities = await store.listForUser(userId);
    expect(identities.find((identity) => identity.id === a.id)!.tokenFailedAt).not.toBeNull();
    expect(identities.find((identity) => identity.id === b.id)!.tokenFailedAt).toBeNull();
  });

  it("does not mark an identity belonging to another user", async () => {
    const owner = await linkedPair();
    const foreign = await linkedPair();
    await owner.store.markTokenRejected(foreign.userId, owner.a.id);
    expect((await owner.store.listForUser(owner.userId)).every((identity) => identity.tokenFailedAt === null)).toBe(true);
  });

  it("returns null when no identity exists on the requested instance", async () => {
    const { store, userId } = await linkedPair();
    expect(await store.getForgeToken(userId, "https://unlinked.example.com")).toBeNull();
  });

  it("returns the un-failed credential and identity even when the failed one is newer", async () => {
    const { store, userId, instanceUrl, a, b } = await linkedPair();
    await sql`update user_forge_identities set token_failed_at = now() where id = ${b.id}`;
    expect(await store.getForgeToken(userId, instanceUrl)).toEqual({ token: "token-a", identityId: a.id });
  });

  it("still resolves the most recently verified credential when all share a failure stamp", async () => {
    const { store, userId, instanceUrl, b } = await linkedPair();
    await sql`update user_forge_identities set token_failed_at = '2026-09-03' where user_id = ${userId}`;
    expect(await store.getForgeToken(userId, instanceUrl)).toEqual({ token: "token-b", identityId: b.id });
  });

  it("prefers the oldest failure even when another failed identity was verified more recently", async () => {
    const { store, userId, instanceUrl, a, b } = await linkedPair();
    // A was verified first; B's newer verification must not outrank A's older failure.
    await sql`update user_forge_identities set token_failed_at = '2026-09-03' where id = ${a.id}`;
    await sql`update user_forge_identities set token_failed_at = '2026-09-04' where id = ${b.id}`;
    expect(await store.getForgeToken(userId, instanceUrl)).toEqual({ token: "token-a", identityId: a.id });
  });

  it("prefers the most recently verified un-failed identity", async () => {
    const { store, userId, instanceUrl, b } = await linkedPair();
    expect(await store.getForgeToken(userId, instanceUrl)).toEqual({ token: "token-b", identityId: b.id });
  });
});
