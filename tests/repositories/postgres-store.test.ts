import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { Sql } from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { runMigrations } from "../../scripts/migrate";
import { startPostgresContainer } from "../support/postgres-container";
import { finishedUnblocked, holding } from "../support/team-fixtures";
import { closeSql, getSql } from "@/lib/db/client";
import type { DifficultyScheme } from "@/lib/domain/difficulty-scheme";
import type { EnforcementState, SqlClient } from "@/lib/db/types";
import type { NewRegisteredRepository } from "@/lib/repositories/register";
import {
  changeRepositoryCatalog,
  RepositoryOwnerNameConflictError,
  RepositoryRegistrationEnforcementError,
  RepositorySchemeChangeForbiddenError,
  RepositorySchemeChangeOrderError,
  RepositoryWebhookIdConflictError,
} from "@/lib/repositories/register";
import { PostgresRepositoryStore } from "@/lib/repositories/postgres-store";
import { credentialBinding, decryptToken } from "@/lib/security/token-cipher";

// The real store, migrations, and pool teardown must share this file's module
// graph, not consumers that captured another file's database mock.
vi.hoisted(() => { vi.resetModules(); });
afterAll(() => { vi.resetModules(); });

let container: StartedTestContainer | undefined;
let sql: Sql;
let store: PostgresRepositoryStore;
let externalId = 8_600_000;
const originalDatabaseUrl = process.env.OVERFLOW_DATABASE_URL;
const tokenEncryptionKey = Buffer.alloc(32, 19).toString("base64url");
const DAY_MS = 24 * 60 * 60 * 1000;

describe("registering a repository against the real registered_repositories constraints", () => {
  beforeAll(async () => {
    const started = await startPostgresContainer({
      database: "registration",
      user: "registration",
      password: "registration",
    });
    container = started.container;
    process.env.OVERFLOW_DATABASE_URL = started.databaseUrl;
    sql = getSql();
    await runMigrations();
    store = new PostgresRepositoryStore(sql, tokenEncryptionKey);
  });

  afterAll(async () => {
    await closeSql();
    await container?.stop();
    if (originalDatabaseUrl === undefined) {
      delete process.env.OVERFLOW_DATABASE_URL;
    } else {
      process.env.OVERFLOW_DATABASE_URL = originalDatabaseUrl;
    }
  });

  it.each(["oauth_hook", "app"] as const)("stores a %s registration with its webhook state", async (registrationMethod) => {
    const credential = { id: randomUUID(), secret: "registration-method-test-secret" };
    const submission = newRepository({ sponsorId: await sponsor(), registrationMethod,
      ...(registrationMethod === "app" ? { githubWebhookId: null, webhookCredential: null } : { webhookCredential: credential }),
    });
    const created = (await store.createRepository(submission))!;
    const [row] = await sql`
      select registration_method, github_webhook_id, webhook_credential_id, encrypted_webhook_secret, webhook_configured_at
      from registered_repositories where id = ${created.id}
    `;
    expect(row.registration_method).toBe(registrationMethod);
    expect(row.github_webhook_id === null ? null : Number(row.github_webhook_id)).toBe(submission.githubWebhookId);
    if (registrationMethod === "app") {
      expect(row).toMatchObject({ webhook_credential_id: null, encrypted_webhook_secret: null, webhook_configured_at: null });
      expect(await store.findWebhookCredential(credential.id, "github")).toBeNull();
    } else {
      expect(row.webhook_credential_id).toBe(credential.id);
      expect(row.encrypted_webhook_secret).toBeInstanceOf(Buffer);
      expect(row.webhook_configured_at).toBeInstanceOf(Date);
      expect(await store.findWebhookCredential(credential.id, "github")).toMatchObject({ secret: credential.secret });
    }
    for (const repository of [created, await store.findRepositoryByGitHubId(submission.githubRepositoryId),
      await store.findActiveRepositoryById(created.id),
      (await store.findRepositoryRegistrationState(submission.githubRepositoryId))?.repository,
      (await store.findRepositoryRegistrationStateByOwnerName(submission.ownerName))?.repository]) {
      expect(repository).toMatchObject({ id: created.id, registrationMethod });
    }
  });

  it("rejects an invalid registration method at the database constraint", async () => {
    const created = (await store.createRepository(newRepository({ sponsorId: await sponsor() })))!;
    await expect(sql`
      update registered_repositories set registration_method = 'invalid' where id = ${created.id}
    `).rejects.toMatchObject({ code: "23514", constraint_name: "registered_repositories_registration_method_check" });
    const [row] = await sql`select registration_method from registered_repositories where id = ${created.id}`;
    expect(row.registration_method).toBe("oauth_hook");
  });

  it.each(["app", "oauth_hook"] as const)("moves the registration method to %s on reactivation", async (registrationMethod) => {
    const submission = newRepository({ sponsorId: await sponsor(),
      registrationMethod: registrationMethod === "app" ? "oauth_hook" : "app", githubWebhookId: null,
    });
    const created = (await store.createRepository(submission))!;
    expect(await store.unregisterRepository({ ...submission, provider: "github" })).toMatchObject({
      kind: "UNREGISTERED", repository: { registrationMethod: submission.registrationMethod },
    });
    await sql`update registered_repositories set webhook_rederivation_owed_at = now() where id = ${created.id}`; // as a release that never clears it leaves the row
    const revived = await store.createRepository({ ...submission, registrationMethod });
    expect(revived).toMatchObject({ id: created.id, registrationMethod });
    const [row] = await sql`select registration_method, webhook_rederivation_owed_at from registered_repositories where id = ${created.id}`;
    expect(row).toEqual({ registration_method: registrationMethod, webhook_rederivation_owed_at: null });
  });

  it.each(["active", "unregistered", "oauth_hook", "gitlab", "inactive"] as const)("finds only an active GitHub App registration: %s", async (state) => {
    const submission = newRepository({ sponsorId: await sponsor(), registrationMethod: "app", githubWebhookId: null });
    const created = (await store.createRepository(submission))!;
    if (state === "unregistered") await store.unregisterRepository({ ...submission, provider: "github" });
    if (state === "oauth_hook") await sql`update registered_repositories set registration_method = 'oauth_hook' where id = ${created.id}`;
    // Deliberately inconsistent row: prove provider filtering independently of the method filter.
    if (state === "gitlab") await sql`update registered_repositories set provider = 'gitlab' where id = ${created.id}`;
    if (state === "inactive") await sql`update registered_repositories set active = false where id = ${created.id}`;
    expect(await store.findActiveAppRegistrationByGitHubRepositoryId(submission.githubRepositoryId))
      .toEqual(state === "active" ? { repositoryId: created.id } : null);
    expect(await store.findActiveAppRegistrationByGitHubRepositoryId(externalId++)).toBeNull();
  });

  it("reads the persisted webhook and sponsor only for an active registration", async () => {
    const created = await store.createRepository(newRepository({ sponsorId: await sponsor() }));
    expect(created).not.toBeNull();
    expect(await store.findActiveRepositoryById(created!.id)).toEqual(created);
    await sql`update registered_repositories set active = false where id = ${created!.id}`;
    expect(await store.findActiveRepositoryById(created!.id)).toBeNull();
    expect(await store.findActiveRepositoryById("00000000-0000-0000-0000-000000000000")).toBeNull();
  });

  it("encrypts scoped webhook material while keeping repository responses secret-free", async () => {
    const submission = {
      ...newRepository({ sponsorId: await sponsor() }),
      webhookCredential: {
        id: "181a4fbb-64d1-44fd-82da-cd191613798c",
        secret: "synthetic-scoped-webhook-secret",
      },
    };
    const created = await store.createRepository(submission);
    const [row] = await sql<{
      webhook_credential_id: string | null;
      encrypted_webhook_secret: Buffer | null;
      webhook_configured_at: Date | null;
    }[]>`
      select webhook_credential_id, encrypted_webhook_secret, webhook_configured_at
      from registered_repositories where id = ${created!.id}
    `;
    expect(row.webhook_credential_id).toBe(submission.webhookCredential.id);
    expect(row.encrypted_webhook_secret).not.toEqual(Buffer.from(submission.webhookCredential.secret));
    expect(decryptToken(row.encrypted_webhook_secret!.toString("utf8"), tokenEncryptionKey,
      credentialBinding.webhookSecret(submission.webhookCredential.id)))
      .toBe(submission.webhookCredential.secret);
    expect(row.webhook_configured_at).toBeInstanceOf(Date);
    for (const value of [created, await store.findActiveRepositoryById(created!.id)]) {
      expect(Object.keys(value!)).toEqual([
        "id", "githubRepositoryId", "ownerName", "sponsorId", "visibility", "registrationMethod", "githubWebhookId",
      ]);
      expect(JSON.stringify(value)).not.toContain(submission.webhookCredential.secret);
    }
  });

  it("names the held owner/name path when a new numeric identity is submitted under a claimed path", async () => {
    const held = await registeredRepository();
    const submission = newRepository({ sponsorId: await sponsor(), ownerName: held.ownerName });

    await expect(store.createRepository(submission)).rejects.toThrow(RepositoryOwnerNameConflictError);
    await expect(countOf(submission.githubRepositoryId)).resolves.toBe(0);
  });

  it.each(["github", "gitlab"] as const)("privately looks up only an active %s scoped credential", async (provider) => {
    const credential = { id: randomUUID(), secret: "independent-synthetic-credential" };
    const submission = newRepository({ sponsorId: await sponsor(), webhookCredential: credential,
      provider, ...(provider === "gitlab" ? { instanceUrl: "https://GITLAB.example/", forgeProjectId: 999 } : {}),
    });
    const created = (await store.createRepository(submission))!;
    expect(await store.findWebhookCredential(credential.id, provider)).toMatchObject({
      repositoryId: created.id, credentialId: credential.id, secret: credential.secret, provider,
      projectId: provider === "github" ? submission.githubRepositoryId : 999,
      instanceUrl: provider === "github" ? null : "https://gitlab.example",
      webhookId: submission.githubWebhookId,
    });
    expect(await store.findWebhookCredential(credential.id, provider === "github" ? "gitlab" : "github")).toBeNull();
    expect(await store.findWebhookCredential(randomUUID(), provider)).toBeNull();
    await sql`update registered_repositories set active = false where id = ${created.id}`;
    expect(await store.findWebhookCredential(credential.id, provider)).toBeNull();
    await sql`update registered_repositories set unregistered_at = now() where id = ${created.id}`;
    expect(await store.findWebhookCredential(credential.id, provider)).toBeNull();
  });

  it("replaces credentials on reactivation and invalidates the old selector", async () => {
    const first = { id: randomUUID(), secret: "first-synthetic-secret" };
    const second = { id: randomUUID(), secret: "second-synthetic-secret" };
    const submission = newRepository({ sponsorId: await sponsor(), webhookCredential: first });
    const created = (await store.createRepository(submission))!;
    await sql`update registered_repositories set active = false, unregistered_at = now() where id = ${created.id}`;
    expect(await store.createRepository({ ...submission, githubWebhookId: externalId++, webhookCredential: second }))
      .toMatchObject({ id: created.id });
    expect(await store.findWebhookCredential(first.id, "github")).toBeNull();
    expect(await store.findWebhookCredential(second.id, "github")).toMatchObject({ secret: second.secret });
  });

  // A sanction-deactivated row the sponsor then unregistered carries the flag.
  // The revival is a reactivation: the row comes back active,
  // and no closure can clear a flag on an active row (both closures filter
  // active = false), so the revival itself must clear it — a stale flag on a
  // live row would make a later reversal reactivate a row the sanction never
  // held.
  it("clears a stale sanction-deactivation flag when a resubmission revives the row", async () => {
    const submission = newRepository({ sponsorId: await sponsor() });
    const created = (await store.createRepository(submission))!;
    // The sanction's stamp and the sponsor's departure, exactly as the two
    // owners leave them: moderation owns active and the flag, unregistration
    // owns unregistered_at.
    await sql`
      update registered_repositories
      set active = false, sanction_deactivated_at = now(), unregistered_at = now()
      where id = ${created.id}
    `;
    const [stamped] = await sql<{ sanction_deactivated_at: Date | null }[]>`
      select sanction_deactivated_at from registered_repositories where id = ${created.id}
    `;
    expect(stamped.sanction_deactivated_at).not.toBeNull();

    const revived = (await store.createRepository(submission))!;
    expect(revived.id).toBe(created.id);
    expect(await store.findActiveRepositoryById(created.id)).toEqual(revived);
    const [revivedRow] = await sql<{ sanction_deactivated_at: Date | null }[]>`
      select sanction_deactivated_at from registered_repositories where id = ${created.id}
    `;
    expect(revivedRow.sanction_deactivated_at).toBeNull();
  });

  it("fails closed when scoped ciphertext or the encryption key is unusable", async () => {
    const credential = { id: randomUUID(), secret: "synthetic-secret" };
    const created = (await store.createRepository(newRepository({ sponsorId: await sponsor(), webhookCredential: credential })))!;
    await expect(new PostgresRepositoryStore(sql, "").findWebhookCredential(credential.id, "github")).rejects.toThrow();
    await sql`update registered_repositories set encrypted_webhook_secret = ${Buffer.from("corrupt")} where id = ${created.id}`;
    await expect(store.findWebhookCredential(credential.id, "github")).rejects.toThrow();
  });

  it("durably stages one credential for concurrent legacy upgrade attempts", async () => {
    const submission = newRepository({ sponsorId: await sponsor() });
    const created = (await store.createRepository(submission))!;
    const target = { repositoryId: created.id, provider: "github" as const, instanceUrl: null,
      projectId: submission.githubRepositoryId, webhookId: submission.githubWebhookId!,
    };
    const [first, second] = await Promise.all([
      store.stageWebhookCredential?.(target), store.stageWebhookCredential?.(target),
    ]);
    expect(first).toMatchObject({ ...target, credentialId: expect.any(String), secret: expect.any(String), configuredAt: null });
    expect(second).toEqual(first);
    expect(await new PostgresRepositoryStore(sql, tokenEncryptionKey).stageWebhookCredential(target)).toEqual(first);
    expect(await store.findWebhookCredential(first!.credentialId, "github")).toEqual(first);
    const [row] = await sql<{ encrypted_webhook_secret: Buffer; webhook_configured_at: Date | null }[]>`
      select encrypted_webhook_secret, webhook_configured_at from registered_repositories where id = ${created.id}
    `;
    expect(row.encrypted_webhook_secret.toString("utf8")).not.toBe(first!.secret);
    expect(row.webhook_configured_at).toBeNull();
  });

  it("holds and releases the cross-process registration upgrade lock", async () => {
    const id = randomUUID();
    const tryLock = async () => {
      const [row] = await sql<{ locked: boolean }[]>`
        select pg_try_advisory_xact_lock(hashtextextended(${`webhook-upgrade:${id}`}, 0)) as locked
      `;
      return row.locked;
    };
    expect(await store.withWebhookUpgradeLock(id, tryLock)).toBe(false);
    expect(await tryLock()).toBe(true);
    await expect(store.withWebhookUpgradeLock(id, async () => { throw new Error("synthetic failure"); })).rejects.toThrow("synthetic failure");
    expect(await tryLock()).toBe(true);
  });

  it("finalizes only the staged credential and immutable registration generation", async () => {
    const submission = newRepository({ sponsorId: await sponsor() });
    const created = (await store.createRepository(submission))!;
    const target = { repositoryId: created.id, provider: "github" as const, instanceUrl: null,
      projectId: submission.githubRepositoryId, webhookId: submission.githubWebhookId!,
    };
    const staged = await store.stageWebhookCredential?.(target);
    expect(staged).not.toBeUndefined();
    expect(await store.finalizeWebhookCredential?.(staged!)).toBe(true);
    expect((await store.findWebhookCredential(staged!.credentialId, "github"))!.configuredAt).toBeInstanceOf(Date);
    expect(await store.finalizeWebhookCredential({ ...staged!, credentialId: randomUUID() })).toBe(false);
    expect(await store.finalizeWebhookCredential({ ...staged!, projectId: target.projectId + 1 })).toBe(false);
    expect(await store.finalizeWebhookCredential({ ...staged!, webhookId: target.webhookId + 1 })).toBe(false);
    await sql`update registered_repositories set active = false, unregistered_at = now() where id = ${created.id}`;
    expect(await store.finalizeWebhookCredential(staged!)).toBe(false);
    expect(await store.stageWebhookCredential(target)).toBeNull();
    const replacement = { id: randomUUID(), secret: "reactivated-synthetic-secret" };
    await store.createRepository({ ...submission, webhookCredential: replacement });
    expect(await store.finalizeWebhookCredential(staged!)).toBe(false);
    expect(await store.stageWebhookCredential(target)).toMatchObject({ credentialId: replacement.id, secret: replacement.secret });
  });

  it("keeps a credential pending if its verified repair cannot be queued", async () => {
    const submission = newRepository({ sponsorId: await sponsor() });
    const created = (await store.createRepository(submission))!;
    const staged = (await store.stageWebhookCredential({ repositoryId: created.id, provider: "github", instanceUrl: null,
      projectId: submission.githubRepositoryId, webhookId: submission.githubWebhookId! }))!;
    let attempts = 0;
    expect(await store.finalizeWebhookCredential({ ...staged, credentialId: randomUUID() }, async () => { attempts++; })).toBe(false);
    expect(attempts).toBe(0);
    await expect(store.finalizeWebhookCredential(staged, async () => { attempts++; throw new Error("queue failed"); }))
      .rejects.toThrow("queue failed");
    expect(attempts).toBe(1);
    expect((await store.findWebhookCredential(staged.credentialId, "github"))!.configuredAt).toBeNull();
    expect(await store.finalizeWebhookCredential(staged, async () => { attempts++; })).toBe(true);
    expect(attempts).toBe(2);
    expect((await store.findWebhookCredential(staged.credentialId, "github"))!.configuredAt).toBeInstanceOf(Date);
  });

  it("carries the claimed path on the owner/name conflict it raises", async () => {
    const held = await registeredRepository();
    const submission = newRepository({ sponsorId: await sponsor(), ownerName: held.ownerName });

    await expect(store.createRepository(submission)).rejects.toMatchObject({
      name: "RepositoryOwnerNameConflictError",
      ownerName: held.ownerName,
      message: `The GitHub path ${held.ownerName} is already claimed by a registration.`,
    });
  });

  it("reports a duplicate numeric GitHub identity as an absent row whatever path it was submitted under", async () => {
    const existing = await registeredRepository();
    const submission = newRepository({
      sponsorId: await sponsor(),
      githubRepositoryId: existing.githubRepositoryId,
    });

    await expect(store.createRepository(submission)).resolves.toBeNull();
  });

  it("stores a registration whose numeric identity and path are both unclaimed", async () => {
    const submission = newRepository({ sponsorId: await sponsor() });

    await expect(store.createRepository(submission)).resolves.toMatchObject({
      githubRepositoryId: submission.githubRepositoryId,
      ownerName: submission.ownerName,
      githubWebhookId: submission.githubWebhookId,
      sponsorId: submission.sponsorId,
      visibility: "PUBLIC",
    });
  });

  it("names the held GitHub webhook id when a new numeric identity is submitted under a claimed webhook id", async () => {
    const held = await registeredRepository();
    const submission = newRepository({
      sponsorId: await sponsor(),
      githubWebhookId: held.githubWebhookId,
    });

    await expect(store.createRepository(submission)).rejects.toThrow(RepositoryWebhookIdConflictError);
    await expect(countOf(submission.githubRepositoryId)).resolves.toBe(0);
  });

  it("carries the claimed webhook id on the webhook conflict it raises", async () => {
    const held = await registeredRepository();
    const submission = newRepository({
      sponsorId: await sponsor(),
      githubWebhookId: held.githubWebhookId,
    });

    await expect(store.createRepository(submission)).rejects.toMatchObject({
      name: "RepositoryWebhookIdConflictError",
      githubWebhookId: held.githubWebhookId,
      message: `The GitHub webhook id ${held.githubWebhookId} is already claimed by a registration.`,
    });
  });

  // Both conflict messages promise the sponsor that the submitted repository is not
  // registered. That holds only because PostgreSQL consults the on-conflict arbiter index
  // before the table's other unique indexes, so a submission that collides on the numeric
  // identity as well resolves to an absent row instead of raising. Which index arbitrates is
  // part of the property, not a detail of it: the two webhook-id cases submit an unclaimed
  // path, so they answer an absent row only while github_repository_id is the arbiter.
  it("reports a submission whose numeric identity and path are both held by one registration as an absent row", async () => {
    const held = await registeredRepository();
    const submission = newRepository({
      sponsorId: await sponsor(),
      githubRepositoryId: held.githubRepositoryId,
      ownerName: held.ownerName,
    });

    await expect(store.createRepository(submission)).resolves.toBeNull();
  });

  it("reports a submission whose numeric identity and path are held by different registrations as an absent row", async () => {
    const holdsIdentity = await registeredRepository();
    const holdsPath = await registeredRepository();
    const submission = newRepository({
      sponsorId: await sponsor(),
      githubRepositoryId: holdsIdentity.githubRepositoryId,
      ownerName: holdsPath.ownerName,
    });

    await expect(store.createRepository(submission)).resolves.toBeNull();
  });

  it("reports a submission whose numeric identity and webhook id are both held by one registration as an absent row", async () => {
    const held = await registeredRepository();
    const submission = newRepository({
      sponsorId: await sponsor(),
      githubRepositoryId: held.githubRepositoryId,
      githubWebhookId: held.githubWebhookId,
    });

    await expect(store.createRepository(submission)).resolves.toBeNull();
  });

  it("reports a submission whose numeric identity and webhook id are held by different registrations as an absent row", async () => {
    const holdsIdentity = await registeredRepository();
    const holdsWebhookId = await registeredRepository();
    const submission = newRepository({
      sponsorId: await sponsor(),
      githubRepositoryId: holdsIdentity.githubRepositoryId,
      githubWebhookId: holdsWebhookId.githubWebhookId,
    });

    await expect(store.createRepository(submission)).resolves.toBeNull();
  });

  it("rethrows a check-constraint violation, which names a constraint without being a unique violation", async () => {
    const submission = newRepository({ sponsorId: await sponsor(), ownerName: "   " });

    await expect(store.createRepository(submission)).rejects.toMatchObject({
      code: "23514",
      constraint_name: "registered_repositories_owner_name_check",
    });
    await expect(countOf(submission.githubRepositoryId)).resolves.toBe(0);
  });

  // The store recognises a collision by the constraint name PostgreSQL generates, so a
  // migration that renames one silently retires a conflict branch. Read the names back.
  it("declares the unique indexes the conflict branches are named after", async () => {
    const rows = await sql<{ name: string }[]>`
      select indexrelid::regclass::text as name from pg_index
      where indrelid = 'registered_repositories'::regclass and indisunique and not indisprimary order by name`;
    expect(rows.map(({ name }) => name)).toEqual(["registered_repositories_forge_identity_unique", "registered_repositories_github_repository_id_key",
      "registered_repositories_owner_name_key", "registered_repositories_webhook_unique", "repository_webhook_credential_selector"]);
  });

  it("keeps the projects of two instances and a GitHub repository apart when all have one number and one hook number", async () => {
    const [github, hook] = [newRepository({ sponsorId: await sponsor() }), externalId++];
    const [number, instanceUrl] = [github.githubRepositoryId, "https://code.example.org"];
    await store.createRepository({ ...github, githubWebhookId: hook });
    const first = await registeredGitLabViaStore({ githubRepositoryId: number, forgeProjectId: number, githubWebhookId: hook });
    await store.unregisterRepository({ ownerName: first.ownerName, sponsorId: first.sponsorId, provider: "gitlab" });
    const second = await registeredGitLabViaStore({ githubRepositoryId: number, forgeProjectId: number, githubWebhookId: hook, instanceUrl });

    expect(await sql`select owner_name, sponsor_id, instance_url, active, (select count(*)::int from repository_difficulty_scheme_versions as versions
        where versions.github_repository_id = repositories.github_repository_id) as versions
      from registered_repositories as repositories where github_webhook_id = ${hook} order by created_at`).toEqual([
      { owner_name: github.ownerName, sponsor_id: github.sponsorId, instance_url: null, active: true, versions: 1 },
      { owner_name: first.ownerName, sponsor_id: first.sponsorId, instance_url: first.instanceUrl, active: false, versions: 1 },
      { owner_name: second.ownerName, sponsor_id: second.sponsorId, instance_url: instanceUrl, active: true, versions: 1 },
    ]);
    await expect(store.findRepositoryRegistrationState(number, instanceUrl)).resolves.toMatchObject({ repository: { ownerName: second.ownerName } });
    await expect(store.appendDifficultySchemeVersion({ githubRepositoryId: number, instanceUrl, sponsorId: second.sponsorId, provider: "gitlab",
      scheme: changedScheme(), effectiveFrom: new Date(Date.now() + DAY_MS) })).resolves.toMatchObject({ versionNumber: 2 });
  });

  it("refuses a sponsor whose enforcement state makes it ineligible", async () => {
    const submission = newRepository({ sponsorId: await sponsor("BANNED") });

    await expect(store.createRepository(submission)).rejects.toThrow(RepositoryRegistrationEnforcementError);
    await expect(countOf(submission.githubRepositoryId)).resolves.toBe(0);
  });

  it("refuses a deleted sponsor whose enforcement state is still eligible", async () => {
    const sponsorId = await sponsor();
    await sql`update users set deleted_at = now() where id = ${sponsorId}`;
    const submission = newRepository({ sponsorId });

    await expect(store.createRepository(submission)).rejects.toThrow(RepositoryRegistrationEnforcementError);
    await expect(countOf(submission.githubRepositoryId)).resolves.toBe(0);
  });

  it("refuses a submission whose sponsor matches no users row", async () => {
    // The CTE's third refusal, distinct from deletion: an absent sponsor row
    // is not a living, eligible sponsor, so the zero-row branch must answer
    // the enforcement error — not the already-registered CONFLICT that
    // treating the miss as eligible would produce.
    const submission = newRepository({ sponsorId: randomUUID() });

    await expect(store.createRepository(submission)).rejects.toThrow(RepositoryRegistrationEnforcementError);
    await expect(countOf(submission.githubRepositoryId)).resolves.toBe(0);
  });

  it("refuses a deleted sponsor reactivating a held unregistered row", async () => {
    // The on-conflict re-activation leg draws from the same sponsor CTE, so
    // the deleted_at filter gates it too: a deleted account must not bring a
    // held row back, and the held row must stay unregistered.
    const submission = newRepository({ sponsorId: await sponsor() });
    await expect(store.createRepository(submission)).resolves.toMatchObject({
      githubRepositoryId: submission.githubRepositoryId,
    });
    await expect(store.unregisterRepository({
      ownerName: submission.ownerName,
      sponsorId: submission.sponsorId,
      provider: "github",
    })).resolves.toMatchObject({ kind: "UNREGISTERED" });
    await sql`update users set deleted_at = now() where id = ${submission.sponsorId}`;

    await expect(store.createRepository(submission)).rejects.toThrow(RepositoryRegistrationEnforcementError);
    const [held] = await sql<{ active: boolean; unregistered_at: Date | null }[]>`
      select active, unregistered_at
      from registered_repositories
      where github_repository_id = ${submission.githubRepositoryId}
    `;
    expect(held!.active).toBe(false);
    expect(held!.unregistered_at).not.toBeNull();
  });

  it.each([
    ["deleted", { deleted_at: new Date() }], ["banned", { enforcement_state: "BANNED" }],
  ])("refuses a registration that waited while its sponsor was being %s", async (_change, columns) => {
    const submission = newRepository({ sponsorId: await sponsor() });
    const release = await holding(sql, (tx) => tx`update users set ${tx(columns)} where id = ${submission.sponsorId}`);
    const registration = store.createRepository(submission);
    expect(await finishedUnblocked(sql, registration, 1)).toBe(false);
    await release();

    await expect(registration).rejects.toThrow(RepositoryRegistrationEnforcementError);
    await expect(countOf(submission.githubRepositoryId)).resolves.toBe(0);
  });

  it("seeds the registered catalog as the repository's first version row", async () => {
    const submission = newRepository({ sponsorId: await sponsor() });

    await expect(store.createRepository(submission)).resolves.toMatchObject({
      githubRepositoryId: submission.githubRepositoryId,
    });

    const rows = await sql<VersionRow[]>`
      select version_number, scheme, effective_from
      from repository_difficulty_scheme_versions
      where github_repository_id = ${submission.githubRepositoryId}
      order by version_number
    `;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.scheme).toEqual(difficultyScheme());
    expect(Number(rows[0]!.effective_from)).toBeGreaterThan(0);
  });
});

describe("changing a registered repository's difficulty catalog", () => {
  let container: StartedTestContainer | undefined;
  const originalDatabaseUrl = process.env.OVERFLOW_DATABASE_URL;

  beforeAll(async () => {
    const started = await startPostgresContainer({
      database: "registration_catalog",
      user: "registration_catalog",
      password: "registration_catalog",
    });
    container = started.container;
    process.env.OVERFLOW_DATABASE_URL = started.databaseUrl;
    sql = getSql();
    await runMigrations();
    store = new PostgresRepositoryStore(sql, tokenEncryptionKey);
  });

  afterAll(async () => {
    await closeSql();
    await container?.stop();
    if (originalDatabaseUrl === undefined) {
      delete process.env.OVERFLOW_DATABASE_URL;
    } else {
      process.env.OVERFLOW_DATABASE_URL = originalDatabaseUrl;
    }
  });

  it("appends a version and moves the current catalog when the sponsor changes it", async () => {
    const submission = await registeredViaStore();
    const effectiveFrom = new Date(Date.now() + DAY_MS);

    const result = await store.appendDifficultySchemeVersion({
      githubRepositoryId: submission.githubRepositoryId,
      sponsorId: submission.sponsorId,
      provider: "github",
      scheme: changedScheme(),
      effectiveFrom,
    });

    expect(result).toMatchObject({ changed: true, versionNumber: 2 });
    const [current] = await sql<{ scheme: unknown }[]>`
      select difficulty_scheme as scheme from registered_repositories
      where github_repository_id = ${submission.githubRepositoryId}
    `;
    expect(current?.scheme).toEqual(changedScheme());
    const versions = await sql<VersionRow[]>`
      select version_number, scheme, effective_from
      from repository_difficulty_scheme_versions
      where github_repository_id = ${submission.githubRepositoryId}
      order by version_number
    `;
    expect(versions.map((version) => version.scheme)).toEqual([difficultyScheme(), changedScheme()]);
    expect(Number(versions[1]!.effective_from)).toBe(effectiveFrom.getTime());
  });

  it("reports an identical catalog as unchanged and appends no version", async () => {
    const submission = await registeredViaStore();

    await expect(store.appendDifficultySchemeVersion({
      githubRepositoryId: submission.githubRepositoryId,
      sponsorId: submission.sponsorId,
      provider: "github",
      scheme: difficultyScheme(),
      effectiveFrom: new Date(Date.now() + DAY_MS),
    })).resolves.toMatchObject({ changed: false, versionNumber: null, effectiveFrom: null });

    const count = await sql<{ count: number | string }[]>`
      select count(*) as count from repository_difficulty_scheme_versions
      where github_repository_id = ${submission.githubRepositoryId}
    `;
    expect(Number(count[0]!.count)).toBe(1);
  });

  it("refuses a catalog change from anyone but the repository's sponsor", async () => {
    const submission = await registeredViaStore();
    const outsider = await sponsor();

    await expect(store.appendDifficultySchemeVersion({
      githubRepositoryId: submission.githubRepositoryId,
      sponsorId: outsider,
      provider: "github",
      scheme: changedScheme(),
      effectiveFrom: new Date(Date.now() + DAY_MS),
    })).rejects.toThrow(RepositorySchemeChangeForbiddenError);

    const versions = await sql<{ count: number | string }[]>`
      select count(*) as count from repository_difficulty_scheme_versions
      where github_repository_id = ${submission.githubRepositoryId}
    `;
    expect(Number(versions[0]!.count)).toBe(1);
  });

  it("answers null when no registration holds the submitted GitHub identity", async () => {
    await expect(store.appendDifficultySchemeVersion({
      githubRepositoryId: externalId++,
      sponsorId: await sponsor(),
      provider: "github",
      scheme: changedScheme(),
      effectiveFrom: new Date(Date.now() + DAY_MS),
    })).resolves.toBeNull();
  });

  it("leaves a scheme the validity check refuses to the database constraint", async () => {
    const submission = await registeredViaStore();
    const incomplete = difficultyScheme();
    incomplete.actualLabels = incomplete.actualLabels.slice(0, 9);

    await expect(store.appendDifficultySchemeVersion({
      githubRepositoryId: submission.githubRepositoryId,
      sponsorId: submission.sponsorId,
      provider: "github",
      scheme: incomplete,
      effectiveFrom: new Date(Date.now() + DAY_MS),
    })).rejects.toMatchObject({ code: "23514" });

    const versions = await sql<{ count: number | string }[]>`
      select count(*) as count from repository_difficulty_scheme_versions
      where github_repository_id = ${submission.githubRepositoryId}
    `;
    expect(Number(versions[0]!.count)).toBe(1);
  });

  it("reads a merely reordered resubmission as the unchanged catalog", async () => {
    const submission = await registeredViaStore(twoOpeningLabelScheme());
    const reordered = reorderedScheme();

    await expect(store.appendDifficultySchemeVersion({
      githubRepositoryId: submission.githubRepositoryId,
      sponsorId: submission.sponsorId,
      provider: "github",
      scheme: reordered,
      effectiveFrom: new Date(Date.now() + DAY_MS),
    })).resolves.toMatchObject({ changed: false, versionNumber: null, effectiveFrom: null });

    const versions = await sql<{ count: number | string }[]>`
      select count(*) as count from repository_difficulty_scheme_versions
      where github_repository_id = ${submission.githubRepositoryId}
    `;
    expect(Number(versions[0]!.count)).toBe(1);
  });

  it("refuses a version whose effective instant predates the latest version's", async () => {
    const submission = await registeredViaStore();

    await store.appendDifficultySchemeVersion({
      githubRepositoryId: submission.githubRepositoryId,
      sponsorId: submission.sponsorId,
      provider: "github",
      scheme: changedScheme(),
      effectiveFrom: new Date(Date.now() + 2 * DAY_MS),
    });

    await expect(store.appendDifficultySchemeVersion({
      githubRepositoryId: submission.githubRepositoryId,
      sponsorId: submission.sponsorId,
      provider: "github",
      scheme: difficultyScheme(),
      effectiveFrom: new Date(Date.now() + DAY_MS),
    })).rejects.toThrow(RepositorySchemeChangeOrderError);

    const versions = await sql<VersionRow[]>`
      select version_number, effective_from
      from repository_difficulty_scheme_versions
      where github_repository_id = ${submission.githubRepositoryId}
      order by version_number
    `;
    expect(versions).toHaveLength(2);
    expect(Number(versions[1]!.effective_from)).toBeGreaterThan(Date.now());
  });

  it("answers a GitHub-shaped change that no GitHub registration holds its number, whatever a GitLab project's is", async () => {
    const { forgeProjectId, sponsorId } = await registeredGitLabViaStore();
    await expect(store.appendDifficultySchemeVersion({ githubRepositoryId: forgeProjectId!, sponsorId, provider: "github",
      scheme: changedScheme(), effectiveFrom: new Date(Date.now() + DAY_MS) })).resolves.toBeNull();
  });

  it("refuses a GitLab-shaped change on a row a GitHub registration holds, inside the write transaction", async () => {
    const submission = await registeredViaStore();

    await expect(store.appendDifficultySchemeVersion({
      githubRepositoryId: submission.githubRepositoryId,
      sponsorId: submission.sponsorId,
      provider: "gitlab",
      scheme: changedScheme(),
      effectiveFrom: new Date(Date.now() + DAY_MS),
    })).rejects.toMatchObject({
      name: "RepositoryProviderConflictError",
      githubRepositoryId: submission.githubRepositoryId,
      expectedProvider: "gitlab",
      storedProvider: "github",
    });

    await expectCatalogUnchanged(submission.githubRepositoryId);
  });

  async function expectCatalogUnchanged(githubRepositoryId: number): Promise<void> {
    const [current] = await sql<{ scheme: unknown }[]>`
      select difficulty_scheme as scheme from registered_repositories
      where github_repository_id = ${githubRepositoryId}
    `;
    expect(current?.scheme).toEqual(difficultyScheme());
    const versions = await sql<{ count: number | string }[]>`
      select count(*) as count from repository_difficulty_scheme_versions
      where github_repository_id = ${githubRepositoryId}
    `;
    expect(Number(versions[0]!.count)).toBe(1);
  }

  // The catalog-change tests register through the store rather than the direct
  // insert above: a registration that never passed through createRepository
  // carries no catalog version history for the append to continue.
  async function registeredViaStore(scheme: DifficultyScheme = difficultyScheme()): Promise<NewRegisteredRepository> {
    const submission = newRepository({ sponsorId: await sponsor(), difficultyScheme: scheme });
    await expect(store.createRepository(submission)).resolves.toMatchObject({
      githubRepositoryId: submission.githubRepositoryId,
    });
    return submission;
  }
});

describe("unregistering a repository against the real registered_repositories constraints", () => {
  let container: StartedTestContainer | undefined;
  const originalDatabaseUrl = process.env.OVERFLOW_DATABASE_URL;

  beforeAll(async () => {
    const started = await startPostgresContainer({
      database: "registration_unregistration",
      user: "registration_unregistration",
      password: "registration_unregistration",
    });
    container = started.container;
    process.env.OVERFLOW_DATABASE_URL = started.databaseUrl;
    sql = getSql();
    await runMigrations();
    store = new PostgresRepositoryStore(sql, tokenEncryptionKey);
  });

  afterAll(async () => {
    await closeSql();
    await container?.stop();
    if (originalDatabaseUrl === undefined) {
      delete process.env.OVERFLOW_DATABASE_URL;
    } else {
      process.env.OVERFLOW_DATABASE_URL = originalDatabaseUrl;
    }
  });

  it("unregisters the sponsor's own active repository and deactivates the row", async () => {
    const submission = await registeredViaStore();

    await expect(store.unregisterRepository({
      ownerName: submission.ownerName,
      sponsorId: submission.sponsorId,
      provider: "github",
    })).resolves.toMatchObject({
      kind: "UNREGISTERED",
      repository: {
        githubRepositoryId: submission.githubRepositoryId,
        ownerName: submission.ownerName,
        sponsorId: submission.sponsorId,
        visibility: "PUBLIC",
        githubWebhookId: submission.githubWebhookId,
      },
    });

    const [row] = await sql<UnregistrationRow[]>`
      select active, unregistered_at
      from registered_repositories
      where owner_name = ${submission.ownerName}
    `;
    expect(row.active).toBe(false);
    expect(row.unregistered_at).not.toBeNull();
  });

  it("refuses a non-sponsor and leaves the active row untouched", async () => {
    const submission = await registeredViaStore();

    await expect(store.unregisterRepository({
      ownerName: submission.ownerName,
      sponsorId: await sponsor(),
      provider: "github",
    })).resolves.toEqual({ kind: "FORBIDDEN" });

    const [row] = await sql<UnregistrationRow[]>`
      select active, unregistered_at
      from registered_repositories
      where owner_name = ${submission.ownerName}
    `;
    expect(row.active).toBe(true);
    expect(row.unregistered_at).toBeNull();
  });

  it("answers NOT_REGISTERED for an owner name no registration holds", async () => {
    await expect(store.unregisterRepository({
      ownerName: `registration/nobody-${externalId++}`,
      sponsorId: await sponsor(),
      provider: "github",
    })).resolves.toEqual({ kind: "NOT_REGISTERED" });
  });

  it("reads a repeat unregister as already unregistered without writing", async () => {
    const submission = await registeredViaStore();
    await expect(store.unregisterRepository({
      ownerName: submission.ownerName,
      sponsorId: submission.sponsorId,
      provider: "github",
    })).resolves.toMatchObject({ kind: "UNREGISTERED" });

    const [afterFirst] = await sql<UnregistrationRow[]>`
      select active, unregistered_at, updated_at
      from registered_repositories
      where owner_name = ${submission.ownerName}
    `;
    await expect(store.unregisterRepository({
      ownerName: submission.ownerName,
      sponsorId: submission.sponsorId,
      provider: "github",
    })).resolves.toMatchObject({
      kind: "ALREADY_UNREGISTERED",
      repository: { githubRepositoryId: submission.githubRepositoryId },
    });

    const [afterSecond] = await sql<UnregistrationRow[]>`
      select active, unregistered_at, updated_at
      from registered_repositories
      where owner_name = ${submission.ownerName}
    `;
    expect(afterSecond.active).toBe(false);
    expect(afterSecond.unregistered_at).toEqual(afterFirst.unregistered_at);
    expect(afterSecond.updated_at).toEqual(afterFirst.updated_at);
  });

  // The invariant the migration's check constraint pins: a still-active row was never
  // unregistered. Unregistering satisfies it because the write deactivates in the same
  // statement; a write that flips unregistered_at alone must be refused by the database.
  it("refuses an unregistration instant on a still-active row", async () => {
    const held = await registeredRepository();

    await expect(sql`
      update registered_repositories
      set unregistered_at = ${new Date()}
      where owner_name = ${held.ownerName}
    `).rejects.toMatchObject({
      code: "23514",
      constraint_name: "registered_repositories_unregister_state_check",
    });
  });

  it("refuses a catalog change for a repository its sponsor unregistered", async () => {
    const submission = await registeredViaStore();
    await store.unregisterRepository({ ownerName: submission.ownerName, sponsorId: submission.sponsorId, provider: "github" });
    const [owner = "", name = ""] = submission.ownerName.split("/");
    const scheme = changedScheme();
    const github = {
      getRepository: async () => ({ id: submission.githubRepositoryId, owner, name, ownerType: "USER" as const, fullName: submission.ownerName,
        visibility: "PUBLIC" as const, url: `https://github.com/${submission.ownerName}`, canAdminister: true }),
      listRepositoryLabels: async () => new Set([...scheme.openingLabels, ...scheme.actualLabels].map(({ label }) => label)),
    } as unknown as Parameters<typeof changeRepositoryCatalog>[0]["github"];

    await expect(changeRepositoryCatalog({ actor: { id: submission.sponsorId, role: "MEMBER", enforcementState: "ACTIVE" }, github, store },
      { repositoryUrl: submission.ownerName, ...scheme })).rejects.toMatchObject({ code: "CONFLICT" });
    const [row] = await sql<{ difficulty_scheme: unknown }[]>`
      select difficulty_scheme from registered_repositories where github_repository_id = ${submission.githubRepositoryId}`;
    expect(row!.difficulty_scheme).toEqual(difficultyScheme());
  });

  it("reactivates a sponsor-unregistered registration with the submitted catalog as the next version", async () => {
    const submission = await registeredViaStore();
    await expect(store.unregisterRepository({
      ownerName: submission.ownerName,
      sponsorId: submission.sponsorId,
      provider: "github",
    })).resolves.toMatchObject({ kind: "UNREGISTERED" });

    const resubmission = newRepository({
      sponsorId: submission.sponsorId,
      githubRepositoryId: submission.githubRepositoryId,
      ownerName: submission.ownerName,
      difficultyScheme: changedScheme(),
    });
    expect(resubmission.githubWebhookId).not.toBe(submission.githubWebhookId);

    await expect(store.createRepository(resubmission)).resolves.toMatchObject({
      githubRepositoryId: submission.githubRepositoryId,
      ownerName: submission.ownerName,
      sponsorId: submission.sponsorId,
      githubWebhookId: resubmission.githubWebhookId,
    });

    const [row] = await sql<{ active: boolean; unregistered_at: Date | string | null; difficulty_scheme: unknown }[]>`
      select active, unregistered_at, difficulty_scheme
      from registered_repositories
      where github_repository_id = ${submission.githubRepositoryId}
    `;
    expect(row.active).toBe(true);
    expect(row.unregistered_at).toBeNull();
    expect(row.difficulty_scheme).toEqual(changedScheme());

    const versions = await sql<VersionRow[]>`
      select version_number, scheme
      from repository_difficulty_scheme_versions
      where github_repository_id = ${submission.githubRepositoryId}
      order by version_number
    `;
    expect(versions.map((version) => version.scheme)).toEqual([difficultyScheme(), changedScheme()]);
    expect(Number(versions[1]!.version_number)).toBe(2);
  });

  it("appends a version on reactivation even when the resubmitted catalog is identical", async () => {
    const submission = await registeredViaStore();
    await expect(store.unregisterRepository({
      ownerName: submission.ownerName,
      sponsorId: submission.sponsorId,
      provider: "github",
    })).resolves.toMatchObject({ kind: "UNREGISTERED" });

    const resubmission = newRepository({
      sponsorId: submission.sponsorId,
      githubRepositoryId: submission.githubRepositoryId,
      ownerName: submission.ownerName,
    });

    await expect(store.createRepository(resubmission)).resolves.toMatchObject({
      githubRepositoryId: submission.githubRepositoryId,
    });

    const versions = await sql<VersionRow[]>`
      select version_number, scheme
      from repository_difficulty_scheme_versions
      where github_repository_id = ${submission.githubRepositoryId}
      order by version_number
    `;
    expect(versions.map((version) => version.scheme)).toEqual([difficultyScheme(), difficultyScheme()]);
    expect(Number(versions[1]!.version_number)).toBe(2);
  });

  it("answers null when the held identity belongs to a moderation-deactivated registration", async () => {
    const submission = await registeredViaStore();
    await sql`
      update registered_repositories
      set active = false
      where github_repository_id = ${submission.githubRepositoryId}
    `;

    const resubmission = newRepository({
      sponsorId: submission.sponsorId,
      githubRepositoryId: submission.githubRepositoryId,
      ownerName: submission.ownerName,
    });
    await expect(store.createRepository(resubmission)).resolves.toBeNull();

    const [row] = await sql<{ active: boolean; unregistered_at: Date | string | null }[]>`
      select active, unregistered_at
      from registered_repositories
      where github_repository_id = ${submission.githubRepositoryId}
    `;
    expect(row.active).toBe(false);
    expect(row.unregistered_at).toBeNull();
    const versions = await sql<{ count: number | string }[]>`
      select count(*) as count
      from repository_difficulty_scheme_versions
      where github_repository_id = ${submission.githubRepositoryId}
    `;
    expect(Number(versions[0]!.count)).toBe(1);
  });

  // The cross-forge check holds at write time: the guard in
  // register.ts reads the stored provider outside this transaction, so a row
  // that changed forge between that read and the write must still be refused
  // here, leaving it active.
  it("refuses a GitHub-shaped unregistration of a row a GitLab registration holds, inside the write transaction", async () => {
    const submission = await registeredGitLabViaStore();

    await expect(store.unregisterRepository({
      ownerName: submission.ownerName,
      sponsorId: submission.sponsorId,
      provider: "github",
    })).resolves.toEqual({
      kind: "PROVIDER_CONFLICT",
      githubRepositoryId: submission.githubRepositoryId,
      storedProvider: "gitlab",
    });

    await expectStillActive(submission.ownerName);
  });

  it("refuses a GitLab-shaped unregistration of a row a GitHub registration holds, inside the write transaction", async () => {
    const submission = await registeredViaStore();

    await expect(store.unregisterRepository({
      ownerName: submission.ownerName,
      sponsorId: submission.sponsorId,
      provider: "gitlab",
    })).resolves.toEqual({
      kind: "PROVIDER_CONFLICT",
      githubRepositoryId: submission.githubRepositoryId,
      storedProvider: "github",
    });

    await expectStillActive(submission.ownerName);
  });

  it("refuses the cross-forge collision before the sponsor check inside the transaction", async () => {
    // Same order as the guard: a non-sponsor asking to unregister a row
    // another forge holds learns the collision, not the sponsor refusal.
    const submission = await registeredGitLabViaStore();

    await expect(store.unregisterRepository({
      ownerName: submission.ownerName,
      sponsorId: await sponsor(),
      provider: "github",
    })).resolves.toMatchObject({ kind: "PROVIDER_CONFLICT", storedProvider: "gitlab" });

    await expectStillActive(submission.ownerName);
  });

  it.each(["github", "gitlab"] as const)("drops the stored %s webhook credential on unregistration", async (provider) => {
    const credential = { id: randomUUID(), secret: "unregistered-synthetic-secret" };
    const submission = newRepository({ sponsorId: await sponsor(), webhookCredential: credential, provider,
      ...(provider === "gitlab" ? { instanceUrl: "https://gitlab.example.com", forgeProjectId: externalId++ } : {}),
    });
    await store.createRepository(submission);
    expect(await credentialColumns(submission.ownerName)).toEqual({ credential_id: credential.id, secret_set: true, configured_set: true });

    await expect(store.unregisterRepository({ ownerName: submission.ownerName, sponsorId: submission.sponsorId, provider }))
      .resolves.toMatchObject({ kind: "UNREGISTERED" });

    expect(await credentialColumns(submission.ownerName)).toEqual({ credential_id: null, secret_set: false, configured_set: false });
    expect(await store.findWebhookCredential(credential.id, provider)).toBeNull();
  });

  it("mints a fresh credential when an unregistered repository is registered again", async () => {
    const first = { id: randomUUID(), secret: "first-registration-secret" };
    const second = { id: randomUUID(), secret: "second-registration-secret" };
    const submission = newRepository({ sponsorId: await sponsor(), webhookCredential: first });
    const created = (await store.createRepository(submission))!;
    await store.unregisterRepository({ ownerName: submission.ownerName, sponsorId: submission.sponsorId, provider: "github" });

    const resubmission = { ...submission, githubWebhookId: externalId++, webhookCredential: second };
    await expect(store.createRepository(resubmission)).resolves.toMatchObject({ id: created.id });
    expect(await store.findActiveRepositoryById(created.id)).toMatchObject({ githubWebhookId: resubmission.githubWebhookId });
    expect(await store.findWebhookCredential(first.id, "github")).toBeNull();
    expect(await store.findWebhookCredential(second.id, "github")).toMatchObject({
      repositoryId: created.id, secret: second.secret, configuredAt: expect.any(Date),
    });
  });

  // Presence only, so a failure prints no ciphertext.
  async function credentialColumns(ownerName: string) {
    const [row] = await sql<{ credential_id: string | null; secret_set: boolean; configured_set: boolean }[]>`
      select webhook_credential_id as credential_id, encrypted_webhook_secret is not null as secret_set,
        webhook_configured_at is not null as configured_set
      from registered_repositories where owner_name = ${ownerName}
    `;
    return row;
  }

  async function expectStillActive(ownerName: string): Promise<void> {
    const [row] = await sql<UnregistrationRow[]>`
      select active, unregistered_at
      from registered_repositories
      where owner_name = ${ownerName}
    `;
    expect(row.active).toBe(true);
    expect(row.unregistered_at).toBeNull();
  }

  // The catalog-change tests register through the store rather than the direct insert
  // above: a registration that never passed through createRepository carries no catalog
  // version history for a reactivation's append to continue.
  async function registeredViaStore(scheme: DifficultyScheme = difficultyScheme()): Promise<NewRegisteredRepository> {
    const submission = newRepository({ sponsorId: await sponsor(), difficultyScheme: scheme });

    await expect(store.createRepository(submission)).resolves.toMatchObject({
      githubRepositoryId: submission.githubRepositoryId,
    });
    return submission;
  }

  describe("the abandoned webhook cleanup records the drain reads", () => {
    // The cleanup table is shared across the file's tests, so every assertion here scopes
    // to the rows its own repository ids produced and every test leaves its rows cleared.
    it("stores, lists oldest first, and clears a cleanup record against the migrated schema", async () => {
      const githubRepositoryId = externalId++;
      const webhookId = externalId++;
      await store.saveAbandonedWebhookCleanup({
        githubRepositoryId,
        ownerName: "drain/repo",
        webhookId,
        createdAt: "2020-01-02T03:04:05.000Z",
        provider: "github",
        instanceUrl: null,
      });
      await store.saveAbandonedWebhookCleanup({
        githubRepositoryId: githubRepositoryId + 1,
        ownerName: "drain/repo-2",
        webhookId,
        createdAt: "2020-01-01T00:00:00.000Z",
        provider: "github",
        instanceUrl: null,
      });

      const records = await store.listAbandonedWebhookCleanups();
      expect(records.filter(({ githubRepositoryId: id }) => id >= githubRepositoryId)).toEqual([
        {
          githubRepositoryId: githubRepositoryId + 1,
          ownerName: "drain/repo-2",
          webhookId,
          createdAt: "2020-01-01T00:00:00.000Z",
          provider: "github",
          instanceUrl: null,
        },
        {
          githubRepositoryId,
          ownerName: "drain/repo",
          webhookId,
          createdAt: "2020-01-02T03:04:05.000Z",
          provider: "github",
          instanceUrl: null,
        },
      ]);

      await store.clearAbandonedWebhookCleanup(githubRepositoryId, "github", webhookId);
      const remaining = await store.listAbandonedWebhookCleanups();
      expect(remaining.filter(({ githubRepositoryId: id }) => id >= githubRepositoryId)).toEqual([
        {
          githubRepositoryId: githubRepositoryId + 1,
          ownerName: "drain/repo-2",
          webhookId,
          createdAt: "2020-01-01T00:00:00.000Z",
          provider: "github",
          instanceUrl: null,
        },
      ]);
      await store.clearAbandonedWebhookCleanup(githubRepositoryId + 1, "github", webhookId);
    });

    it("upserts on the same repository and webhook id and tolerates clearing an absent record", async () => {
      const githubRepositoryId = externalId++;
      const webhookId = externalId++;
      const record = {
        githubRepositoryId,
        ownerName: "drain/repo",
        webhookId,
        createdAt: "2020-01-02T03:04:05.000Z",
        provider: "github" as const,
        instanceUrl: null,
      };
      await store.saveAbandonedWebhookCleanup(record);
      await store.saveAbandonedWebhookCleanup({
        ...record,
        ownerName: "drain/renamed",
        createdAt: "2021-02-03T04:05:06.000Z",
      });

      const records = await store.listAbandonedWebhookCleanups();
      expect(records.filter(({ githubRepositoryId: id }) => id === githubRepositoryId)).toEqual([
        {
          githubRepositoryId,
          ownerName: "drain/renamed",
          webhookId,
          createdAt: "2021-02-03T04:05:06.000Z",
          provider: "github",
          instanceUrl: null,
        },
      ]);

      await store.clearAbandonedWebhookCleanup(githubRepositoryId, "github", webhookId);
      const remaining = await store.listAbandonedWebhookCleanups();
      expect(remaining.filter(({ githubRepositoryId: id }) => id === githubRepositoryId)).toEqual([]);
      await expect(store.clearAbandonedWebhookCleanup(githubRepositoryId, "github", webhookId)).resolves.toBeUndefined();
    });

    it("stores a GitLab record with its instance URL and round-trips it", async () => {
      const githubRepositoryId = externalId++;
      const webhookId = externalId++;
      await store.saveAbandonedWebhookCleanup({
        githubRepositoryId,
        ownerName: "gitlab-group/project",
        webhookId,
        createdAt: "2020-01-02T03:04:05.000Z",
        provider: "gitlab",
        instanceUrl: "https://gitlab.example.com",
      });

      const records = await store.listAbandonedWebhookCleanups();
      expect(records.filter(({ githubRepositoryId: id }) => id === githubRepositoryId)).toEqual([
        {
          githubRepositoryId,
          ownerName: "gitlab-group/project",
          webhookId,
          createdAt: "2020-01-02T03:04:05.000Z",
          provider: "gitlab",
          instanceUrl: "https://gitlab.example.com",
        },
      ]);
      await store.clearAbandonedWebhookCleanup(githubRepositoryId, "gitlab", webhookId);
    });

    it("holds a GitLab and a GitHub record under the same repository and webhook ids, and clearing one provider leaves the other", async () => {
      // The primary key is (repository, provider, webhook): a GitLab orphan and
      // a GitHub orphan can share both numeric ids, and the compensating cleanup
      // of one forge must never retire the other forge's record.
      const githubRepositoryId = externalId++;
      const webhookId = externalId++;
      await store.saveAbandonedWebhookCleanup({
        githubRepositoryId,
        ownerName: "octo/repo",
        webhookId,
        createdAt: "2020-01-02T03:04:05.000Z",
        provider: "github",
        instanceUrl: null,
      });
      await store.saveAbandonedWebhookCleanup({
        githubRepositoryId,
        ownerName: "gitlab-group/project",
        webhookId,
        createdAt: "2020-01-03T03:04:05.000Z",
        provider: "gitlab",
        instanceUrl: "https://gitlab.example.com",
      });

      await store.clearAbandonedWebhookCleanup(githubRepositoryId, "github", webhookId);
      expect(
        (await store.listAbandonedWebhookCleanups())
          .filter(({ githubRepositoryId: id }) => id === githubRepositoryId)
          .map(({ provider, instanceUrl }) => ({ provider, instanceUrl })),
      ).toEqual([{ provider: "gitlab", instanceUrl: "https://gitlab.example.com" }]);

      await store.clearAbandonedWebhookCleanup(githubRepositoryId, "gitlab", webhookId);
      expect(
        (await store.listAbandonedWebhookCleanups()).filter(({ githubRepositoryId: id }) => id === githubRepositoryId),
      ).toEqual([]);
    });
  });

  describe("finding a registration state by forge identity", () => {
    it("returns the registration holding the provider, instance, and numeric forge project id", async () => {
      const submission = await registeredGitLabViaStore();
      expect(submission.forgeProjectId).not.toBeNull();

      await expect(store.findRepositoryRegistrationStateByForgeIdentity({
        provider: "gitlab",
        instanceUrl: submission.instanceUrl!,
        forgeProjectId: submission.forgeProjectId!,
      })).resolves.toMatchObject({
        repository: {
          githubRepositoryId: submission.githubRepositoryId,
          ownerName: submission.ownerName,
          sponsorId: submission.sponsorId,
          visibility: "PUBLIC",
          githubWebhookId: null,
        },
        unregisteredAt: null,
      });
    });

    it("returns the registration holding the provider, instance, and the project's path with namespace", async () => {
      const submission = await registeredGitLabViaStore({ ownerName: `group/subgroup/project-${externalId}` });

      await expect(store.findRepositoryRegistrationStateByForgeIdentity({
        provider: "gitlab",
        instanceUrl: submission.instanceUrl!,
        ownerName: submission.ownerName,
      })).resolves.toMatchObject({
        repository: {
          githubRepositoryId: submission.githubRepositoryId,
          ownerName: submission.ownerName,
          sponsorId: submission.sponsorId,
          githubWebhookId: null,
        },
        unregisteredAt: null,
      });
    });

    it("answers null when no registration holds the instance", async () => {
      const submission = await registeredGitLabViaStore();
      expect(submission.forgeProjectId).not.toBeNull();

      await expect(store.findRepositoryRegistrationStateByForgeIdentity({
        provider: "gitlab",
        instanceUrl: "https://other.example.com",
        forgeProjectId: submission.forgeProjectId!,
      })).resolves.toBeNull();
    });

    // The forge-identity finder reads the row regardless of registration state: an
    // unregistered row resolves so the same flow can answer its idempotent repeat.
    it("reads an unregistered GitLab row with its unregistration instant", async () => {
      const submission = await registeredGitLabViaStore();
      await expect(store.unregisterRepository({
        ownerName: submission.ownerName,
        sponsorId: submission.sponsorId,
        provider: "gitlab",
      })).resolves.toMatchObject({ kind: "UNREGISTERED" });

      await expect(store.findRepositoryRegistrationStateByForgeIdentity({
        provider: "gitlab",
        instanceUrl: submission.instanceUrl!,
        forgeProjectId: submission.forgeProjectId!,
      })).resolves.toMatchObject({
        repository: { githubRepositoryId: submission.githubRepositoryId },
        unregisteredAt: expect.any(String),
      });
    });
  });
});

type UnregistrationRow = {
  active: boolean;
  unregistered_at: Date | string | null;
  updated_at: Date | string | null;
};

describe("raising a database error the registration store must not convert", () => {
  it("rethrows a unique violation on a constraint neither conflict branch recognises", async () => {
    const reported = { code: "23505", constraint_name: "registered_repositories_pkey" };

    await expect(storeOverFailingSql(reported).createRepository(submissionShape())).rejects.toEqual(reported);
  });

  it("rethrows an error naming a constraint a conflict branch recognises when its SQLSTATE is not a unique violation", async () => {
    const reported = { code: "23514", constraint_name: "registered_repositories_owner_name_key" };

    await expect(storeOverFailingSql(reported).createRepository(submissionShape())).rejects.toEqual(reported);
  });
});

// The store reads the failing constraint off whatever the driver threw, so the guard is
// exercised by handing it a query that throws that shape. `sql.array` and `sql.json` are
// evaluated while building the statement, before the tagged template call raises.
function storeOverFailingSql(error: unknown): PostgresRepositoryStore {
  const failingSql = (() => {
    throw error;
  }) as unknown as Record<string, unknown>;
  failingSql.array = (value: unknown) => value;
  failingSql.json = (value: unknown) => value;
  return new PostgresRepositoryStore(failingSql as unknown as SqlClient, tokenEncryptionKey);
}

function submissionShape(): NewRegisteredRepository {
  return newRepository({ sponsorId: "00000000-0000-0000-0000-000000000000" });
}

async function countOf(githubRepositoryId: number): Promise<number> {
  const [row] = await sql<{ count: string }[]>`
    select count(*)::text as count
    from registered_repositories
    where github_repository_id = ${githubRepositoryId}
  `;
  if (row === undefined) {
    throw new Error("Counting registered repositories returned no row.");
  }
  return Number(row.count);
}

async function sponsor(enforcementState: EnforcementState = "ACTIVE"): Promise<string> {
  const githubUserId = externalId++;
  const [row] = await sql<{ id: string }[]>`
    insert into users (github_user_id, github_login, enforcement_state)
    values (${githubUserId}, ${`sponsor-${githubUserId}`}, ${enforcementState})
    returning id
  `;
  if (row === undefined) {
    throw new Error("Sponsor fixture was missing.");
  }
  return row.id;
}

function difficultyScheme(): DifficultyScheme {
  return {
    openingName: "Size",
    actualName: "Delivered",
    openingLabels: [{ label: "size/M", comparisonPoints: 5, reservePoints: 5 }],
    actualLabels: Array.from({ length: 10 }, (_, index) => ({
      label: `delivered/${index + 1}`,
      points: index + 1,
    })),
  };
}

// One opening label added and one point mapping traded: a catalog change a
// dashboard can see and a re-priced label the fold must not apply backwards.
function changedScheme(): DifficultyScheme {
  const scheme = difficultyScheme();
  return {
    ...scheme,
    openingLabels: [...scheme.openingLabels, { label: "size/XL", comparisonPoints: 9, reservePoints: 9 }],
    actualLabels: scheme.actualLabels.map((label) => {
      if (label.label === "delivered/6") return { ...label, points: 7 };
      if (label.label === "delivered/7") return { ...label, points: 6 };
      return label;
    }),
  };
}

type VersionRow = {
  version_number: number | string;
  scheme: unknown;
  effective_from: Date | string;
};

// The same catalog as difficultyScheme() with both label orders reversed: a
// resubmission that reordered its labels changed nothing the validation or the
// fold reads, so it must read as the unchanged catalog.
// Two opening labels, so the reordered fixture below genuinely differs from
// canonical order in BOTH arrays — reversing a one-label array is the identity
// and would pin nothing about the opening-label comparator.
function twoOpeningLabelScheme(): DifficultyScheme {
  const scheme = difficultyScheme();
  return {
    ...scheme,
    openingLabels: [...scheme.openingLabels, { label: "size/XL", comparisonPoints: 9, reservePoints: 9 }],
  };
}

function reorderedScheme(): DifficultyScheme {
  const scheme = twoOpeningLabelScheme();
  return {
    ...scheme,
    openingLabels: [...scheme.openingLabels].reverse(),
    actualLabels: [...scheme.actualLabels].reverse(),
  };
}

function newRepository(
  overrides: Partial<NewRegisteredRepository> & Pick<NewRegisteredRepository, "sponsorId">,
): NewRegisteredRepository {
  const githubRepositoryId = externalId++;
  return {
    githubRepositoryId,
    ownerName: `registration/repo-${githubRepositoryId}`,
    visibility: "PUBLIC",
    githubWebhookId: externalId++,
    registrationMethod: "oauth_hook",
    webhookCredential: null,
    difficultyScheme: difficultyScheme(),
    ...overrides,
  };
}

// A GitLab registration carries no webhook and stores the forge identity the
// forge-identity finder matches on: provider 'gitlab', the normalized instance
// URL, and the numeric project id, with the path-with-namespace owner name.
// Registered through the store so the row carries the catalog version history
// a reactivation's or a catalog change's append continues.
async function registeredGitLabViaStore(
  overrides: Partial<NewRegisteredRepository> = {},
): Promise<NewRegisteredRepository> {
  const projectId = externalId++;
  const submission = newRepository({
    sponsorId: await sponsor(), githubWebhookId: null, provider: "gitlab", instanceUrl: "https://gitlab.example.com",
    githubRepositoryId: projectId, forgeProjectId: projectId, ...overrides,
  });

  await expect(store.createRepository(submission)).resolves.toMatchObject({
    githubRepositoryId: submission.githubRepositoryId,
  });
  return submission;
}

async function registeredRepository(): Promise<NewRegisteredRepository> {
  const submission = newRepository({ sponsorId: await sponsor() });
  await sql`
    insert into registered_repositories
      (github_repository_id, owner_name, sponsor_id, visibility, github_webhook_id, difficulty_scheme)
    values (
      ${submission.githubRepositoryId},
      ${submission.ownerName},
      ${submission.sponsorId},
      ${submission.visibility},
      ${submission.githubWebhookId},
      ${sql.json(submission.difficultyScheme)}
    )
  `;
  return submission;
}
