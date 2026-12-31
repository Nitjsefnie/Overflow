import { readEnv } from "@/lib/env";
import { PostgresSweepPassStore } from "@/lib/fold/sweep-pass-store";
import {
  isParticipationEligible,
  participationEligibleEnforcementStates,
  type EnforcementState,
  type SqlClient,
} from "@/lib/db/types";
import type { DifficultyScheme } from "@/lib/domain/difficulty-scheme";
import type {
  AbandonedWebhookCleanup, NewRegisteredRepository, RegisteredRepository, RepositoryCatalogChange,
  RepositoryRegistrationState, RepositoryRegistrationStore, RepositoryUnregisterOutcome,
} from "@/lib/repositories/register";
import {
  RepositoryOwnerNameConflictError, RepositoryProviderConflictError, RepositoryRegistrationEnforcementError,
  RepositorySchemeChangeForbiddenError, RepositorySchemeChangeOrderError, RepositoryWebhookIdConflictError,
} from "@/lib/repositories/register";
import { getCoordinationSql, getSql } from "@/lib/db/client";
import { scrubRepositoryFreeText } from "@/lib/repositories/unregister-scrub";
import { credentialBinding, decryptToken, encryptToken, tokenKeySetFrom, type TokenKeySet } from "@/lib/security/token-cipher";
import { normalizeInstanceUrl } from "@/lib/forge/identities";
import { generateWebhookCredential, type WebhookCredentialRecord, type WebhookCredentialTarget } from "@/lib/webhooks/credentials";

type RepositoryRow = {
  id: string;
  github_repository_id: number | string;
  owner_name: string;
  sponsor_id: string;
  visibility: "PUBLIC" | "PRIVATE";
  registration_method: "oauth_hook" | "app";
  github_webhook_id: number | string | null;
};

type RepositoryStateRow = RepositoryRow & {
  unregistered_at: Date | null;
};

type UnregisterLockRow = RepositoryStateRow & {
  provider: string;
};

type OAuthTokenRow = {
  github_user_id: string | number;
  encrypted_oauth_token: Buffer | null;
};

type AbandonedWebhookCleanupRow = {
  github_repository_id: number | string;
  owner_name: string;
  webhook_id: number | string;
  created_at: Date | string;
  provider: string;
  instance_url: string | null;
};

type EnforcementStateRow = {
  enforcement_state: EnforcementState;
};

type WebhookCredentialRow = {
  id: string; webhook_credential_id: string | null; encrypted_webhook_secret: Buffer | null;
  provider: "github" | "gitlab"; instance_url: string | null;
  project_id: string | number; github_webhook_id: string | number; webhook_configured_at: Date | null;
};

export class PostgresRepositoryStore implements RepositoryRegistrationStore {
  private readonly sql: SqlClient;
  private readonly tokenEncryptionKey: string | undefined;
  private readonly previousTokenEncryptionKey: string | undefined;

  public constructor(sql: SqlClient = getSql(), tokenEncryptionKey: string | undefined = readEnv("TOKEN_ENCRYPTION_KEY"), previousTokenEncryptionKey: string | undefined = readEnv("TOKEN_ENCRYPTION_KEY_PREVIOUS")) {
    this.sql = sql;
    this.tokenEncryptionKey = tokenEncryptionKey;
    this.previousTokenEncryptionKey = previousTokenEncryptionKey;
  }

  private tokenKeys(): TokenKeySet {
    return tokenKeySetFrom(this.tokenEncryptionKey, this.previousTokenEncryptionKey);
  }

  /** A GitLab row's own `github_repository_id` is Overflow's; readers get the instance's. */
  private columns() {
    return this.sql`id, coalesce(forge_project_id, github_repository_id) as github_repository_id, owner_name, sponsor_id,
      visibility, github_webhook_id, registration_method`;
  }

  private numbered(id: number, instanceUrl: string | null) {
    return instanceUrl === null ? this.sql`github_repository_id = ${id}`
      : this.sql`provider = 'gitlab' and instance_url = ${instanceUrl} and forge_project_id = ${id}`;
  }

  public async findRepositoryProviderById(githubRepositoryId: number): Promise<string | null> {
    const [row] = await this.sql<{ provider: string | null }[]>`
      select provider
      from registered_repositories
      where github_repository_id = ${githubRepositoryId}
      limit 1
    `;
    // No row holds the id: no provider to collide with. Rows that predate
    // migration 038 carry the default 'github'.
    return row === undefined ? null : row.provider;
  }

  public async findWebhookCredential(selector: string, provider: "github" | "gitlab"): Promise<WebhookCredentialRecord | null> {
    const [row] = await this.sql<WebhookCredentialRow[]>`
      select id, webhook_credential_id, encrypted_webhook_secret, provider, instance_url,
        case when provider = 'github' then github_repository_id else forge_project_id end as project_id,
        github_webhook_id, webhook_configured_at
      from registered_repositories
      where webhook_credential_id = ${selector} and provider = ${provider}
        and active = true and unregistered_at is null
        and github_webhook_id is not null and encrypted_webhook_secret is not null
    `;
    if (row === undefined) return null;
    return this.toWebhookCredential(row);
  }

  /** A row lock mints once; the transaction commits pending material before any remote update. */
  public async stageWebhookCredential(target: WebhookCredentialTarget): Promise<WebhookCredentialRecord | null> {
    return await this.sql.begin(async (transaction) => {
      const [row] = await transaction<WebhookCredentialRow[]>`
        select id, webhook_credential_id, encrypted_webhook_secret, provider, instance_url,
          case when provider = 'github' then github_repository_id else forge_project_id end as project_id,
          github_webhook_id, webhook_configured_at
        from registered_repositories where ${this.webhookRow(target)}
        for update
      `;
      if (row === undefined) return null;
      if (row.webhook_credential_id !== null) return this.toWebhookCredential(row);
      const credential = generateWebhookCredential();
      const encrypted = Buffer.from(encryptToken(
        credential.secret, this.tokenKeys().current, credentialBinding.webhookSecret(credential.id),
      ), "utf8");
      await transaction`
        update registered_repositories set webhook_credential_id = ${credential.id},
          encrypted_webhook_secret = ${encrypted}, webhook_configured_at = null
        where id = ${row.id}
      `;
      return this.toWebhookCredential({ ...row, webhook_credential_id: credential.id, encrypted_webhook_secret: encrypted });
    });
  }

  public async finalizeWebhookCredential(credential: WebhookCredentialRecord, beforeCommit?: () => Promise<void>): Promise<boolean> {
    return this.sql.begin(async (transaction) => {
      const [row] = await transaction<{ id: string }[]>`
        update registered_repositories set webhook_configured_at = coalesce(webhook_configured_at, now()),
          webhook_rederivation_owed_at = case when webhook_configured_at is null then null else webhook_rederivation_owed_at end
        where ${this.webhookRow(credential)}
        returning id
      `;
      if (row === undefined) return false;
      await beforeCommit?.();
      return true;
    }) as Promise<boolean>;
  }

  /** Answers whether a re-derivation was owed already; null once the row moved on. */
  public async markWebhookRederivationOwed(credential: WebhookCredentialRecord): Promise<boolean | null> {
    const [row] = await this.sql<{ owed: boolean }[]>`
      with previous as (select id, webhook_rederivation_owed_at as owed_at from registered_repositories where ${this.webhookRow(credential)} for update)
      update registered_repositories as repository set webhook_rederivation_owed_at = coalesce(previous.owed_at, now())
      from previous where repository.id = previous.id returning previous.owed_at is not null as owed
    `;
    return row === undefined ? null : row.owed;
  }

  public async clearWebhookRederivationOwed(credential: WebhookCredentialRecord): Promise<void> {
    await this.sql`update registered_repositories set webhook_rederivation_owed_at = null where ${this.webhookRow(credential)}`;
  }

  public async withWebhookUpgradeLock<T>(repositoryId: string, operation: () => Promise<T>): Promise<T> {
    return getCoordinationSql().begin(async (transaction) => {
      await transaction`select pg_advisory_xact_lock(hashtextextended(${`webhook-upgrade:${repositoryId}`}, 0))`;
      return operation();
    }) as Promise<T>;
  }

  /** The identity every webhook-credential write is held to. */
  private webhookRow(target: WebhookCredentialTarget & { credentialId?: string }) {
    return this.sql`id = ${target.repositoryId} and provider = ${target.provider} and instance_url is not distinct from ${target.instanceUrl}
      and (case when provider = 'github' then github_repository_id else forge_project_id end) = ${target.projectId}
      and github_webhook_id = ${target.webhookId} and active = true and unregistered_at is null
      ${target.credentialId === undefined ? this.sql`` : this.sql`and webhook_credential_id = ${target.credentialId}`}`;
  }

  private toWebhookCredential(row: WebhookCredentialRow): WebhookCredentialRecord {
    if (row.webhook_credential_id === null || row.encrypted_webhook_secret === null) {
      throw new Error("Webhook credential material is incomplete.");
    }
    return {
      repositoryId: row.id, credentialId: row.webhook_credential_id,
      secret: decryptToken(
        Buffer.from(row.encrypted_webhook_secret).toString("utf8"),
        this.tokenKeys(),
        credentialBinding.webhookSecret(row.webhook_credential_id),
      ),
      provider: row.provider,
      instanceUrl: row.instance_url === null ? null : normalizeInstanceUrl(row.instance_url),
      projectId: toSafeInteger(row.project_id), webhookId: toSafeInteger(row.github_webhook_id),
      configuredAt: row.webhook_configured_at,
    };
  }

  public async findActiveAppRegistrationByGitHubRepositoryId(githubRepositoryId: number): Promise<{ repositoryId: string } | null> {
    const [row] = await this.sql<{ id: string }[]>`
      select id from registered_repositories
      where github_repository_id = ${githubRepositoryId}
        and active = true and unregistered_at is null
        and registration_method = 'app' and provider = 'github'
      limit 1
    `;
    return row === undefined ? null : { repositoryId: row.id };
  }

  public async findRepositoryByGitHubId(githubRepositoryId: number, instanceUrl: string | null = null): Promise<RegisteredRepository | null> {
    const [row] = await this.sql<RepositoryRow[]>`
      select ${this.columns()} from registered_repositories
      where ${this.numbered(githubRepositoryId, instanceUrl)}
      limit 1
    `;
    return row === undefined ? null : toRegisteredRepository(row);
  }

  public async findRepositoryRegistrationStateByOwnerName(ownerName: string): Promise<RepositoryRegistrationState | null> {
    const [row] = await this.sql<RepositoryStateRow[]>`
      select ${this.columns()}, unregistered_at from registered_repositories
      where owner_name = ${ownerName}
      limit 1
    `;
    return row === undefined ? null : toRegistrationState(row);
  }

  /**
   * The GitLab registration holding this owner/name path, with the hook
   * target fields the unregistration's forge-first deletion needs (issue
   * 547). Null when no row holds the path AND when a GitHub registration
   * holds it — the GitHub flow owns those rows' hook deletion.
   */
  public async findGitLabWebhookTargetByOwnerName(ownerName: string): Promise<{
    sponsorId: string;
    githubWebhookId: number | null;
    instanceUrl: string | null;
  } | null> {
    const [row] = await this.sql<{ sponsor_id: string; github_webhook_id: number | string | null; instance_url: string | null }[]>`
      select sponsor_id, github_webhook_id, instance_url
      from registered_repositories
      where owner_name = ${ownerName} and provider = 'gitlab'
      limit 1
    `;
    if (row === undefined) {
      return null;
    }
    return {
      sponsorId: row.sponsor_id,
      githubWebhookId: row.github_webhook_id === null ? null : toSafeInteger(row.github_webhook_id),
      instanceUrl: row.instance_url,
    };
  }

  public async findRepositoryRegistrationState(githubRepositoryId: number, instanceUrl: string | null = null): Promise<RepositoryRegistrationState | null> {
    const [row] = await this.sql<RepositoryStateRow[]>`
      select ${this.columns()}, unregistered_at from registered_repositories
      where ${this.numbered(githubRepositoryId, instanceUrl)}
      limit 1
    `;
    return row === undefined ? null : toRegistrationState(row);
  }

  // Exactly one of forgeProjectId and ownerName is set by the caller. The
  // partial index on (provider, instance_url, forge_project_id) serves the id
  // form; the path form matches the stored owner_name, which carries the
  // path_with_namespace.
  public async findRepositoryRegistrationStateByForgeIdentity(
    input: { provider: string; instanceUrl: string; forgeProjectId?: number; ownerName?: string },
  ): Promise<RepositoryRegistrationState | null> {
    if (input.forgeProjectId !== undefined) {
      const [row] = await this.sql<RepositoryStateRow[]>`
        select ${this.columns()}, unregistered_at from registered_repositories
        where provider = ${input.provider}
          and instance_url = ${input.instanceUrl}
          and forge_project_id = ${input.forgeProjectId}
        limit 1
      `;
      return row === undefined ? null : toRegistrationState(row);
    }

    // An input with neither key is a caller bug.
    const ownerName = input.ownerName;
    if (ownerName === undefined) {
      throw new Error("The forge identity names neither a project id nor a project path.");
    }

    const [row] = await this.sql<RepositoryStateRow[]>`
      select ${this.columns()}, unregistered_at from registered_repositories
      where provider = ${input.provider}
        and instance_url = ${input.instanceUrl}
        and owner_name = ${ownerName}
      limit 1
    `;
    return row === undefined ? null : toRegistrationState(row);
  }

  public async unregisterRepository(input: {
    ownerName: string;
    sponsorId: string;
    provider: "github" | "gitlab";
  }): Promise<RepositoryUnregisterOutcome> {
    return await this.sql.begin(async (transaction) => {
      // The row lock holds to the end of the transaction, so the provider
      // check, the sponsor check, the unregistered_at check and the write all
      // see one committed state: two racing unregister calls resolve
      // sequentially, and a concurrent createRepository reactivation cannot
      // interleave between them.
      const [row] = await transaction<UnregisterLockRow[]>`
        select ${this.columns()}, unregistered_at, provider from registered_repositories
        where owner_name = ${input.ownerName}
        limit 1
        for update
      `;
      if (row === undefined) {
        return { kind: "NOT_REGISTERED" };
      }
      // Before the sponsor check, in the order the register.ts guard pins: a
      // row another forge holds is a collision whoever asks.
      if (row.provider !== input.provider) {
        return {
          kind: "PROVIDER_CONFLICT",
          githubRepositoryId: toSafeInteger(row.github_repository_id),
          storedProvider: row.provider,
        };
      }
      if (row.sponsor_id !== input.sponsorId) {
        return { kind: "FORBIDDEN" };
      }
      if (row.unregistered_at !== null) {
        await new PostgresSweepPassStore().discardIfIdle(row.id, transaction);
        return { kind: "ALREADY_UNREGISTERED", repository: toRegisteredRepository(row) };
      }

      // active and unregistered_at move in one statement so the check
      // constraint's invariant — an active row was never unregistered —
      // holds in every committed state. The webhook credential goes with
      // them; re-registration mints a fresh one.
      const [updated] = await transaction<RepositoryRow[]>`
        update registered_repositories
        set active = false, unregistered_at = now(), updated_at = now(),
          webhook_credential_id = null, encrypted_webhook_secret = null, webhook_configured_at = null, webhook_rederivation_owed_at = null
        where id = ${row.id} and sponsor_id = ${input.sponsorId}
        returning ${this.columns()}
      `;
      // Unreachable through the flow above — the lock guarantees the row —
      // but a zero-row write after a passed sponsor lock must not read as
      // success.
      if (updated === undefined) {
        return { kind: "NOT_REGISTERED" };
      }
      // The unregistered repository's free text leaves in the same transaction:
      // the materialized body columns unconditionally, the
      // evidence cache only when no fold can still run — see
      // scrubRepositoryFreeText for the gate.
      await new PostgresSweepPassStore().discardIfIdle(updated.id, transaction);
      await scrubRepositoryFreeText(transaction, updated.id);
      return { kind: "UNREGISTERED", repository: toRegisteredRepository(updated) };
    });
  }

  public async createRepository(repository: NewRegisteredRepository): Promise<RegisteredRepository | null> {
    const credential = repository.webhookCredential;
    const encryptedSecret = credential == null ? null : Buffer.from(
      encryptToken(credential.secret, this.tokenKeys().current, credentialBinding.webhookSecret(credential.id)), "utf8",
    );
    try {
      // The registration and its first catalog version are one statement, so a
      // repository row never exists without the version that governs from its
      // registration instant. `now()` is transaction time, the same instant
      // created_at records. An on-conflict insert fires its update only when
      // the held row carries an unregistration instant — the sponsor left, so
      // the resubmission reactivates that same row, moving the stored catalog
      // and appending the submitted one as the next version (the versions
      // table's key is (github_repository_id, version_number), so a second
      // version 1 would fail every re-registration). The revival is a reactivation:
      // it clears the sanction-deactivation flag too. On a where-clause skip
      // `inserted` is empty, so a still-registered resubmission seeds no version either.
      const [row] = await this.sql<RepositoryRow[]>`
        with eligible_sponsor as (
          select id
          from users
          where id = ${repository.sponsorId}
            and enforcement_state::text = any(${this.sql.array([...participationEligibleEnforcementStates])})
            and deleted_at is null
          -- Not for update: a publication holding the repository row takes a key-share lock on the sponsor.
          for no key update
        ),
        inserted as (
          insert into registered_repositories (
            github_repository_id,
            owner_name,
            sponsor_id,
            visibility,
            github_webhook_id,
            registration_method,
            difficulty_scheme,
            provider,
            instance_url,
            forge_project_id,
            webhook_credential_id,
            encrypted_webhook_secret,
            webhook_configured_at
          )
          select
            ${repository.provider === "gitlab" ? this.sql`nextval('gitlab_repository_ids')` : repository.githubRepositoryId},
            ${repository.ownerName},
            eligible_sponsor.id,
            ${repository.visibility},
            ${repository.githubWebhookId},
            ${repository.registrationMethod},
            ${this.sql.json(repository.difficultyScheme)},
            ${repository.provider ?? "github"},
            ${repository.instanceUrl ?? null},
            ${repository.forgeProjectId ?? null},
            ${credential?.id ?? null},
            ${encryptedSecret},
            ${credential == null ? null : new Date()}
          from eligible_sponsor
          on conflict ${repository.provider === "gitlab"
            ? this.sql`(provider, instance_url, forge_project_id) where provider <> 'github'` : this.sql`(github_repository_id)`}
          do update set
            owner_name = excluded.owner_name,
            sponsor_id = excluded.sponsor_id,
            visibility = excluded.visibility,
            github_webhook_id = excluded.github_webhook_id,
            registration_method = excluded.registration_method,
            difficulty_scheme = excluded.difficulty_scheme,
            provider = excluded.provider,
            instance_url = excluded.instance_url,
            forge_project_id = excluded.forge_project_id,
            webhook_credential_id = excluded.webhook_credential_id,
            encrypted_webhook_secret = excluded.encrypted_webhook_secret,
            webhook_configured_at = excluded.webhook_configured_at, webhook_rederivation_owed_at = null,
            active = true,
            unregistered_at = null,
            sanction_deactivated_at = null,
            updated_at = now()
          where registered_repositories.unregistered_at is not null
          returning *
        ),
        first_version as (
          insert into repository_difficulty_scheme_versions (
            github_repository_id,
            version_number,
            scheme,
            effective_from
          )
          select
            inserted.github_repository_id,
            coalesce((
              select max(version_number)
              from repository_difficulty_scheme_versions
              where github_repository_id = inserted.github_repository_id
            ), 0) + 1,
            ${this.sql.json(repository.difficultyScheme)},
            now()
          from inserted
        )
        select ${this.columns()} from inserted
      `;
      if (row === undefined) {
        // The CTE rejects the write three ways: absent, deleted or ineligible
        // sponsor — all three refuse with the enforcement error (register.ts
        // maps it to FORBIDDEN with webhook compensation); only a living,
        // eligible sponsor's miss stays the already-registered CONFLICT.
        const [sponsor] = await this.sql<{ enforcement_state: EnforcementState; deleted_at: Date | null }[]>`
          select enforcement_state, deleted_at
          from users
          where id = ${repository.sponsorId}
          limit 1
        `;
        if (sponsor === undefined || sponsor.deleted_at !== null || !isParticipationEligible(sponsor.enforcement_state)) {
          throw new RepositoryRegistrationEnforcementError();
        }
        return null;
      }

      return toRegisteredRepository(row);
    } catch (error) {
      // A duplicate github_repository_id never lands here: the on-conflict clause above absorbs
      // it and the caller reads the missing row as "already registered". Every other unique
      // constraint on the table describes a different collision, so answering "already
      // registered" for one of those names a repository the sponsor did not submit.
      const constraint = uniqueViolationConstraint(error);
      if (constraint === ownerNameConstraint) {
        throw new RepositoryOwnerNameConflictError(repository.ownerName);
      }
      // A null id cannot collide: Postgres unique indexes let NULLs
      // coexist, so this conflict always names a claimed non-null id.
      if (constraint === webhookIdConstraint && repository.githubWebhookId !== null) {
        throw new RepositoryWebhookIdConflictError(repository.githubWebhookId);
      }
      throw error;
    }
  }

  public async appendDifficultySchemeVersion(input: {
    githubRepositoryId: number;
    sponsorId: string;
    provider: "github" | "gitlab";
    instanceUrl?: string;
    scheme: DifficultyScheme;
    effectiveFrom: Date;
  }): Promise<RepositoryCatalogChange | null> {
    return await this.sql.begin(async (transaction) => {
        // The row lock serializes appends for one repository, so two racing
        // sponsors' versions number themselves off the same committed history,
        // and the provider check below holds at write time.
        const [row] = await transaction<{
          id: string;
          github_repository_id: string;
          sponsor_id: string;
          provider: string;
          difficulty_scheme: DifficultyScheme;
          unregistered_at: Date | null;
        }[]>`
          select id, github_repository_id, sponsor_id, provider, difficulty_scheme, unregistered_at
          from registered_repositories
          where ${this.numbered(input.githubRepositoryId, input.instanceUrl ?? null)}
          limit 1
          for update
        `;
        if (row === undefined) {
          return null;
        }
        // Before the sponsor check, in the order the register.ts guard pins: a
        // row another forge holds is a collision whoever asks.
        if (row.provider !== input.provider) {
          throw new RepositoryProviderConflictError(input.githubRepositoryId, input.provider, row.provider);
        }
        if (row.sponsor_id !== input.sponsorId) {
          throw new RepositorySchemeChangeForbiddenError(input.githubRepositoryId);
        }
        if (row.unregistered_at !== null) return null;
        if (sameDifficultyScheme(row.difficulty_scheme, input.scheme)) {
          return { changed: false, versionNumber: null, effectiveFrom: null };
        }

        // Windows are assigned once and never rewritten, so an append may begin
        // governing at or after the version before it. A backdated append would
        // silently re-assign which catalog governs closures that already
        // settled — exactly the destructive write versioning exists to prevent.
        const [history] = await transaction<{ latest_effective_from: Date | string | null }[]>`
          select max(effective_from) as latest_effective_from
          from repository_difficulty_scheme_versions
          where github_repository_id = ${row.github_repository_id}
        `;
        const latestEffectiveFrom = history?.latest_effective_from;
        if (
          latestEffectiveFrom !== null &&
          latestEffectiveFrom !== undefined &&
          new Date(latestEffectiveFrom).getTime() > input.effectiveFrom.getTime()
        ) {
          throw new RepositorySchemeChangeOrderError(input.githubRepositoryId);
        }

        const [version] = await transaction<{
          version_number: number | string;
          effective_from: Date | string;
        }[]>`
          insert into repository_difficulty_scheme_versions (
            github_repository_id,
            version_number,
            scheme,
            effective_from
          )
          values (
            ${row.github_repository_id},
            (
              select coalesce(max(version_number), 0) + 1
              from repository_difficulty_scheme_versions
              where github_repository_id = ${row.github_repository_id}
            ),
            ${this.sql.json(input.scheme)},
            ${input.effectiveFrom}
          )
          returning version_number, effective_from
        `;
        if (version === undefined) {
          throw new Error("Appending a difficulty catalog version produced no row.");
        }

        await transaction`
          update registered_repositories
          set difficulty_scheme = ${this.sql.json(input.scheme)}
          where id = ${row.id}
        `;

        return {
          changed: true,
          versionNumber: toSafeInteger(version.version_number),
          effectiveFrom: timestampToIso(version.effective_from),
        };
      });
  }

  public async findActiveRepositoryById(repositoryId: string): Promise<RegisteredRepository | null> {
    const [row] = await this.sql<RepositoryRow[]>`
      select ${this.columns()} from registered_repositories
      where id = ${repositoryId} and active = true
      limit 1
    `;
    return row === undefined ? null : toRegisteredRepository(row);
  }

  /**
   * The active registration's forge columns — the pair the webhook upgrade
   * drain branches on. Null when the row is gone or no longer active; the
   * drain answers REGISTRATION_FAILED for that.
   */
  public async findActiveRepositoryForgeById(
    repositoryId: string,
  ): Promise<{ provider: string; instanceUrl: string | null } | null> {
    const [row] = await this.sql<{ provider: string; instance_url: string | null }[]>`
      select provider, instance_url
      from registered_repositories
      where id = ${repositoryId} and active = true
      limit 1
    `;
    return row === undefined ? null : { provider: row.provider, instanceUrl: row.instance_url };
  }

  public async getEnforcementState(userId: string): Promise<EnforcementState | null> {
    const [row] = await this.sql<EnforcementStateRow[]>`
      select enforcement_state
      from users
      where id = ${userId}
      limit 1
    `;
    return row?.enforcement_state ?? null;
  }

  public async getGitHubAccessToken(userId: string): Promise<string | null> {
    const [row] = await this.sql<OAuthTokenRow[]>`
      select github_user_id, encrypted_oauth_token
      from users
      where id = ${userId}
      limit 1
    `;
    if (row?.encrypted_oauth_token === null || row === undefined) {
      return null;
    }

    return decryptToken(
      Buffer.from(row.encrypted_oauth_token).toString("utf8"),
      this.tokenKeys(),
      credentialBinding.userOAuthToken(row.github_user_id),
    );
  }

  // The abandoned-webhook cleanup surface: the record written before the
  // compensating delete is attempted, the queue the drain reads, and the
  // removal once the hook is proven gone. Kept as one contiguous block so a
  // concurrent edit of this file lands beside it, not inside it.

  public async saveAbandonedWebhookCleanup(record: AbandonedWebhookCleanup): Promise<void> {
    // No conflict target: the next release's key also holds the instance.
    await this.sql`
      with rewritten as (
        update abandoned_webhook_cleanups
        set owner_name = ${record.ownerName}, created_at = ${record.createdAt}::timestamptz
        where github_repository_id = ${record.githubRepositoryId} and provider = ${record.provider}
          and instance_url is not distinct from ${record.instanceUrl}::text and webhook_id = ${record.webhookId}
        returning 1
      )
      insert into abandoned_webhook_cleanups
        (github_repository_id, owner_name, webhook_id, created_at, provider, instance_url)
      select ${record.githubRepositoryId}::bigint, ${record.ownerName}::text, ${record.webhookId}::bigint,
        ${record.createdAt}::timestamptz, ${record.provider}::text, ${record.instanceUrl}::text
      where not exists (select from rewritten)
    `;
  }

  public async listAbandonedWebhookCleanups(): Promise<AbandonedWebhookCleanup[]> {
    const rows = await this.sql<AbandonedWebhookCleanupRow[]>`
      select
        github_repository_id,
        owner_name,
        webhook_id,
        created_at,
        provider,
        instance_url
      from abandoned_webhook_cleanups
      order by created_at asc, github_repository_id asc, provider asc, webhook_id asc
    `;
    return rows.map(toAbandonedWebhookCleanup);
  }

  public async clearAbandonedWebhookCleanup(githubRepositoryId: number, provider: "github" | "gitlab", webhookId: number): Promise<void> {
    await this.sql`
      delete from abandoned_webhook_cleanups
      where github_repository_id = ${githubRepositoryId} and provider = ${provider} and webhook_id = ${webhookId}
    `;
  }
}

function toRegisteredRepository(row: RepositoryRow): RegisteredRepository {
  return {
    id: row.id,
    githubRepositoryId: toSafeInteger(row.github_repository_id),
    ownerName: row.owner_name,
    sponsorId: row.sponsor_id,
    visibility: row.visibility,
    registrationMethod: row.registration_method,
    githubWebhookId: row.github_webhook_id === null ? null : toSafeInteger(row.github_webhook_id),
  };
}

function toRegistrationState(row: RepositoryStateRow): RepositoryRegistrationState {
  return {
    repository: toRegisteredRepository(row),
    unregisteredAt: row.unregistered_at === null ? null : timestampToIso(row.unregistered_at),
  };
}

function toAbandonedWebhookCleanup(row: AbandonedWebhookCleanupRow): AbandonedWebhookCleanup {
  return {
    githubRepositoryId: toSafeInteger(row.github_repository_id),
    ownerName: row.owner_name,
    webhookId: toSafeInteger(row.webhook_id),
    createdAt: timestampToIso(row.created_at),
    provider: row.provider === "gitlab" ? "gitlab" : "github",
    instanceUrl: row.instance_url,
  };
}

function toSafeInteger(value: number | string): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error("Repository record was invalid.");
  }
  return parsed;
}

function timestampToIso(value: string | Date): string {
  const parsed = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new Error("Repository record was invalid.");
  }
  return parsed.toISOString();
}

/**
 * Whether two catalogs are the same catalog, compared on their content rather
 * than their shape: label order carries no meaning the validation or the fold
 * reads, so a resubmission that merely reorders its labels is the unchanged
 * catalog, not a new version.
 */
function sameDifficultyScheme(left: DifficultyScheme, right: DifficultyScheme): boolean {
  return JSON.stringify(canonicalDifficultyScheme(left)) === JSON.stringify(canonicalDifficultyScheme(right));
}

function canonicalDifficultyScheme(scheme: DifficultyScheme): unknown {
  return {
    openingName: scheme.openingName,
    actualName: scheme.actualName,
    openingLabels: scheme.openingLabels
      .map((label) => ({ label: label.label, comparisonPoints: label.comparisonPoints, reservePoints: label.reservePoints }))
      .sort((left, right) => left.label.localeCompare(right.label)),
    actualLabels: scheme.actualLabels
      .map((label) => ({ label: label.label, points: label.points }))
      .sort((left, right) => left.points - right.points),
  };
}

// PostgreSQL names an inline column `unique` after its table and column, and the postgres
// driver copies the server's error fields onto the thrown error verbatim, so the failing
// constraint arrives as the snake_case `constraint_name`.
const ownerNameConstraint = "registered_repositories_owner_name_key";
const webhookIdConstraint = "registered_repositories_webhook_unique";

function uniqueViolationConstraint(error: unknown): string | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }
  const reported = error as { code?: unknown; constraint_name?: unknown };
  if (reported.code !== "23505" || typeof reported.constraint_name !== "string") {
    return null;
  }
  return reported.constraint_name;
}
