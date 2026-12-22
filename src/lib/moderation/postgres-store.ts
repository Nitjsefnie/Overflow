import { readEnv } from "@/lib/env";
import type { JSONValue } from "postgres";
import type { CalibrationPair } from "@/lib/calibration/statistics";
import { getSql } from "@/lib/db/client";
import type { EnforcementState, SqlClient, TransactionClient } from "@/lib/db/types";
import { isParticipationEligible } from "@/lib/db/types";
import {
  type AccountAudit,
  type BanReversal,
  type CalibrationCohortSnapshot,
  type LoadedCalibrationCohort,
  type ModerationStore,
  type ModerationStoreResult,
  type OpenAccountAuditStoreInput,
  type OpenCitedAccountAuditStoreInput,
  type OwnerSanction,
  type OwnerSanctionStoreInput,
  type RecalibrationClosure,
  type ModeratorRoleChange,
  type ModeratorSummary,
} from "@/lib/moderation/service";
import { findMissingCitedRecord, type CitedRecord } from "@/lib/moderation/cited-records";
import { applyOwnerSanction } from "@/lib/moderation/owner-sanction";
import { normalizeModeratorGitHubUserIds } from "@/lib/moderation/roles";
import { deactivateSanctionedRepositories, liftOwnerDerivedSanctionsInTransaction, liftSanctionInTransaction, lockLift } from "@/lib/moderation/sanction-lift";
import { deriveSubstantiatedState } from "@/lib/moderation/transitions";
import { credentialKind, credentialTokenId } from "@/lib/moderation/writer-credential";
import type { RouteCredentialReference } from "@/lib/security/route-credential";

type UserRow = {
  id: string;
  enforcement_state: EnforcementState;
  confirmed_miscalibration_count: number | string;
};

type AuditRow = {
  id: string;
  account_id: string;
  repository_id: string | null;
  state: "OPEN" | "DISMISSED" | "SUBSTANTIATED";
  prior_enforcement_state: EnforcementState;
  cohort_definition: unknown;
  cohort_statistics: unknown;
  cited_records: CitedRecord[] | null;
};

type CalibrationPairRow = {
  github_repository_id: number | string;
  github_issue_id: number | string;
  github_pull_request_id: number | string;
  merged_at: string | Date;
  proof_sha256: string | null;
  offered_difficulty: number | string;
  settled_difficulty: number | string;
};

export class PostgresModerationStore implements ModerationStore {
  public constructor(private readonly sql: SqlClient = getSql()) {}

  public async loadCalibrationCohort(input: {
    targetAccountId: string;
    repositoryId: string | null;
    sampleStartedAt: string;
    sampleEndedAt: string;
  }): Promise<LoadedCalibrationCohort | null> {
    const [target] = await this.sql<{ id: string }[]>`
      select id from users where id = ${input.targetAccountId} and deleted_at is null limit 1
    `;
    if (target === undefined) {
      return null;
    }

    const [selfWorkRows, outsiderRows] = await Promise.all([
      this.listSelfWorkPairs(input),
      this.listOutsiderSettlementPairs(input),
    ]);
    return {
      selfWorkPairs: selfWorkRows.map(toCalibrationPair),
      outsiderSettlementPairs: outsiderRows.map(toCalibrationPair),
    };
  }

  public async openAccountAudit(
    input: OpenAccountAuditStoreInput,
  ): Promise<ModerationStoreResult<AccountAudit>> {
    return this.openAudit(input, input.cohort, (transaction, priorState) => transaction<AuditRow[]>`
      insert into calibration_audits (
        account_id,
        repository_id,
        reporter_id,
        moderator_id,
        state,
        rationale,
        sample_started_at,
        sample_ended_at,
        settled_sample_size,
        prior_enforcement_state,
        cohort_definition,
        cohort_statistics
      )
      values (
        ${input.targetAccountId},
        ${input.repositoryId},
        ${input.actorId},
        ${input.actorId},
        ${"OPEN"},
        ${input.reason},
        ${input.cohort.sampleStartedAt},
        ${input.cohort.sampleEndedAt},
        ${input.cohort.outsiderSettlementPairs.length},
        ${priorState},
        ${transaction.json(input.cohort as unknown as JSONValue)},
        ${transaction.json(input.cohort.comparison as unknown as JSONValue)}
      )
      returning id, account_id, repository_id, state, prior_enforcement_state, cohort_definition, cohort_statistics, cited_records
    `);
  }

  /**
   * Opens an audit on records the moderator cites rather than on a calibration
   * cohort, so it reaches an account with no settled pairs. Every cited id must
   * name a row: one that does not answers not_found and nothing is written.
   */
  public async openCitedAccountAudit(
    input: OpenCitedAccountAuditStoreInput,
  ): Promise<ModerationStoreResult<AccountAudit>> {
    return this.openAudit(input, null, async (transaction, priorState) => (
      await findMissingCitedRecord(transaction, input.citedRecords) !== undefined ? null : transaction<AuditRow[]>`
        insert into calibration_audits (
          account_id, reporter_id, moderator_id, state, rationale, prior_enforcement_state, cited_records
        )
        values (
          ${input.targetAccountId}, ${input.actorId}, ${input.actorId}, ${"OPEN"}, ${input.reason},
          ${priorState},
          ${transaction.json(input.citedRecords as unknown as JSONValue)}
        )
        returning id, account_id, repository_id, state, prior_enforcement_state, cohort_definition, cohort_statistics, cited_records
      `
    ));
  }

  private async openAudit(
    input: { actorId: string; targetAccountId: string; reason: string; credential: RouteCredentialReference | null },
    cohort: CalibrationCohortSnapshot | null,
    insertAudit: (transaction: TransactionClient, priorState: EnforcementState) => Promise<AuditRow[] | null>,
  ): Promise<ModerationStoreResult<AccountAudit>> {
    return this.sql.begin(async (transaction) => {
      const [target] = await transaction<UserRow[]>`
        select id, enforcement_state, confirmed_miscalibration_count
        from users
        where id = ${input.targetAccountId} and deleted_at is null
        for no key update
      `;
      if (target === undefined) {
        return { kind: "not_found" };
      }

      const [existingAudit] = await transaction<{ id: string }[]>`
        select id
        from calibration_audits
        where account_id = ${input.targetAccountId} and state = ${"OPEN"}
        for update
      `;
      if (existingAudit !== undefined) {
        return { kind: "conflict" };
      }

      const inserted = await insertAudit(transaction, target.enforcement_state);
      if (inserted === null) {
        return { kind: "not_found" };
      }
      const [audit] = inserted;
      if (audit === undefined) {
        throw new Error("Calibration audit insert returned no row.");
      }

      const newState = enforcementStateForOpenAudit(target.enforcement_state);
      await transaction`
        update users
        set enforcement_state = ${newState}, updated_at = now()
        where id = ${input.targetAccountId}
      `;
      await insertModerationEvent(transaction, {
        targetUserId: input.targetAccountId,
        actorId: input.actorId,
        auditId: audit.id,
        priorState: target.enforcement_state,
        newState,
        reason: input.reason,
        cohort,
        recalibrationPlan: null,
        credential: input.credential,
      });
      return {
        kind: "ok",
        value: toAccountAudit(audit, newState, toSafeInteger(target.confirmed_miscalibration_count)),
      };
    }) as Promise<ModerationStoreResult<AccountAudit>>;
  }

  public async dismissAccountAudit(input: {
    actorId: string;
    auditId: string;
    reason: string;
    credential: RouteCredentialReference | null;
  }): Promise<ModerationStoreResult<AccountAudit>> {
    return this.sql.begin(async (transaction) => {
      const locked = await lockTargetAndAudit(transaction, input.auditId);
      if (locked === null) {
        return { kind: "not_found" };
      }
      const { audit, target } = locked;
      if (audit.state !== "OPEN") {
        return { kind: "conflict" };
      }

      const newState = target.enforcement_state === enforcementStateForOpenAudit(audit.prior_enforcement_state)
        ? audit.prior_enforcement_state
        : target.enforcement_state;
      await transaction`
        update calibration_audits
        set state = ${"DISMISSED"}, decision = ${input.reason}, moderator_id = ${input.actorId}, decided_at = now()
        where id = ${audit.id}
      `;
      await transaction`
        update users
        set enforcement_state = ${newState}, updated_at = now()
        where id = ${target.id}
      `;
      const cohort = toCohortSnapshot(audit);
      await insertModerationEvent(transaction, {
        targetUserId: target.id,
        actorId: input.actorId,
        auditId: audit.id,
        priorState: target.enforcement_state,
        newState,
        reason: input.reason,
        cohort,
        recalibrationPlan: null,
        credential: input.credential,
      });
      return {
        kind: "ok",
        value: toAccountAudit(
          { ...audit, state: "DISMISSED" },
          newState,
          toSafeInteger(target.confirmed_miscalibration_count),
        ),
      };
    }) as Promise<ModerationStoreResult<AccountAudit>>;
  }

  public async substantiateAccountAudit(input: {
    actorId: string;
    auditId: string;
    reason: string;
    credential: RouteCredentialReference | null;
  }): Promise<ModerationStoreResult<AccountAudit>> {
    return this.sql.begin(async (transaction) => {
      const locked = await lockTargetAndAudit(transaction, input.auditId);
      if (locked === null) {
        return { kind: "not_found" };
      }
      const { audit, target } = locked;
      if (audit.state !== "OPEN") {
        return { kind: "conflict" };
      }

      const confirmedPatternCount = toSafeInteger(target.confirmed_miscalibration_count) + 1;
      const newState = deriveSubstantiatedState(confirmedPatternCount);
      await transaction`
        update users
        set
          confirmed_miscalibration_count = ${confirmedPatternCount},
          enforcement_state = ${newState},
          updated_at = now()
        where id = ${target.id}
      `;
      await transaction`
        update calibration_audits
        set state = ${"SUBSTANTIATED"}, decision = ${input.reason}, moderator_id = ${input.actorId}, decided_at = now()
        where id = ${audit.id}
      `;
      if (newState === "RECALIBRATING" || newState === "BANNED") {
        await deactivateSanctionedRepositories(transaction, target.id);
      }
      const cohort = toCohortSnapshot(audit);
      await insertModerationEvent(transaction, {
        targetUserId: target.id,
        actorId: input.actorId,
        auditId: audit.id,
        priorState: target.enforcement_state,
        newState,
        reason: input.reason,
        cohort,
        recalibrationPlan: null,
        credential: input.credential,
      });
      return {
        kind: "ok",
        value: toAccountAudit(
          { ...audit, state: "SUBSTANTIATED" },
          newState,
          confirmedPatternCount,
        ),
      };
    }) as Promise<ModerationStoreResult<AccountAudit>>;
  }

  public async closeRecalibration(input: {
    actorId: string;
    targetAccountId: string;
    plan: string;
    credential: RouteCredentialReference | null;
  }): Promise<ModerationStoreResult<RecalibrationClosure>> {
    return this.sql.begin(async (transaction) => {
      const [target] = await transaction<UserRow[]>`
        select id, enforcement_state, confirmed_miscalibration_count
        from users
        where id = ${input.targetAccountId}
        for no key update
      `;
      if (target === undefined) {
        return { kind: "not_found" };
      }
      if (target.enforcement_state !== "RECALIBRATING") {
        return { kind: "invalid_state" };
      }

      const [audit] = await transaction<AuditRow[]>`
        select id, account_id, repository_id, state, prior_enforcement_state, cohort_definition, cohort_statistics, cited_records
        from calibration_audits
        where account_id = ${target.id} and state = ${"SUBSTANTIATED"}
        order by decided_at desc nulls last, id desc
        limit 1
        for update
      `;
      if (audit === undefined) {
        return { kind: "not_found" };
      }
      const derived = await lockLift(transaction, target.id);

      await transaction`
        update users
        set enforcement_state = ${"ACTIVE"}, updated_at = now()
        where id = ${target.id}
      `;
      // Clearing the flag here keeps the invariant two-sided: a row the
      // closure reactivates leaves with no sanction flag, so a later ban
      // reversal re-stamps it fresh at the next deactivation.
      const reactivatedRepositories = await transaction<{ id: string }[]>`
        update registered_repositories
        set active = true, sanction_deactivated_at = null, updated_at = now()
        where sponsor_id = ${target.id} and active = false and unregistered_at is null
        returning id
      `;
      const cohort = toCohortSnapshot(audit);
      await insertModerationEvent(transaction, {
        targetUserId: target.id,
        actorId: input.actorId,
        auditId: audit.id,
        priorState: "RECALIBRATING",
        newState: "ACTIVE",
        reason: input.plan,
        cohort,
        recalibrationPlan: input.plan,
        credential: input.credential,
      });
      await liftOwnerDerivedSanctionsInTransaction(transaction, derived, { ...input, reason: input.plan, contestRequestId: null });
      return {
        kind: "ok",
        value: {
          targetAccountId: target.id,
          priorState: "RECALIBRATING",
          targetState: "ACTIVE",
          confirmedPatternCount: toSafeInteger(target.confirmed_miscalibration_count),
          reactivatedRepositoryCount: reactivatedRepositories.length,
        },
      };
    }) as Promise<ModerationStoreResult<RecalibrationClosure>>;
  }

  public async reverseBan(input: {
    actorId: string;
    targetAccountId: string;
    reason: string;
    credential: RouteCredentialReference | null;
  }): Promise<ModerationStoreResult<BanReversal>> {
    return this.sql.begin(async (transaction) => {
      const [target] = await transaction<UserRow[]>`
        select id, enforcement_state, confirmed_miscalibration_count
        from users
        where id = ${input.targetAccountId}
        for no key update
      `;
      if (target === undefined) {
        return { kind: "not_found" };
      }
      if (target.enforcement_state !== "BANNED") {
        return { kind: "invalid_state" };
      }

      // A BANNED account always has a SUBSTANTIATED audit — the ban requires a
      // third substantiation — so the event anchors on the latest one, locked
      // like closeRecalibration locks its closure's audit. Its absence is an
      // impossible shape the store refuses rather than writes without an
      // anchor.
      const [audit] = await transaction<AuditRow[]>`
        select id, account_id, repository_id, state, prior_enforcement_state, cohort_definition, cohort_statistics, cited_records
        from calibration_audits
        where account_id = ${target.id} and state = ${"SUBSTANTIATED"}
        order by decided_at desc nulls last, id desc
        limit 1
        for update
      `;
      if (audit === undefined) {
        return { kind: "not_found" };
      }
      const derived = await lockLift(transaction, target.id);

      // The lift itself is the shared reversal core (sanction-lift.ts): the
      // state flip, the flag-scoped reactivation — only the rows the sanction
      // flagged come back, so a row inactive for any other reason, and a row
      // the sponsor left after the sanction, stay exactly as they were — and
      // the BANNED → ACTIVE event. The grant path of a sanction contest runs
      // the same core inside its own decision transaction.
      const reactivatedRepositories = await liftSanctionInTransaction(transaction, {
        targetAccountId: target.id,
        priorState: "BANNED",
        reason: input.reason,
        actorId: input.actorId,
        auditId: audit.id,
        cohort: toCohortSnapshot(audit),
        credential: input.credential,
        contestRequestId: null,
        ownerSanctionEventId: null,
      });
      await liftOwnerDerivedSanctionsInTransaction(transaction, derived, { ...input, contestRequestId: null });
      return {
        kind: "ok",
        value: {
          targetAccountId: target.id,
          priorState: "BANNED",
          targetState: "ACTIVE",
          confirmedPatternCount: toSafeInteger(target.confirmed_miscalibration_count),
          reactivatedRepositories,
        },
      };
    }) as Promise<ModerationStoreResult<BanReversal>>;
  }

  public async applyOwnerSanction(input: OwnerSanctionStoreInput): Promise<ModerationStoreResult<OwnerSanction>> {
    return applyOwnerSanction(this.sql, input);
  }

  public async listModerators(): Promise<ModeratorSummary[]> {
    const configured = normalizeModeratorGitHubUserIds(readEnv("MODERATOR_GITHUB_USER_IDS"));
    const rows = await this.sql<{ id: string; github_user_id: number | string; github_login: string }[]>`
      select id, github_user_id, github_login from users
      where role = 'MODERATOR' and deleted_at is null
      order by github_login asc, id asc
    `;
    return rows.map((row) => ({
      accountId: row.id,
      githubLogin: row.github_login,
      isConfigured: configured.has(toSafeInteger(row.github_user_id)),
    }));
  }

  public async setModeratorRole(input: {
    actorId: string;
    targetAccountId: string;
    moderator: boolean;
    credential: RouteCredentialReference | null;
  }): Promise<ModerationStoreResult<ModeratorRoleChange>> {
    return this.sql.begin(async (transaction) => {
      // Serialization boundary, taken before any row lock: every moderator role
      // change queues on one transaction-scoped advisory lock, so two mutual
      // revocations cannot each hold the other's actor row FOR UPDATE while
      // their audit inserts wait for a KEY SHARE on it (a 40P01 deadlock that
      // surfaces as a 502), and the survivor count below is evaluated against a
      // settled predecessor rather than an uncommitted one.
      await transaction`select pg_advisory_xact_lock(hashtext('overflow:moderator-role-changes'))`;
      const [target] = await transaction<{ id: string; github_login: string; role: "MEMBER" | "MODERATOR"; deleted_at: Date | null }[]>`
        select id, github_login, role, deleted_at from users where id = ${input.targetAccountId} for update
      `;
      // A deleted account answers not_found on both paths: a grant onto its
      // row would re-create the retired shape (a deleted row carrying
      // MODERATOR, invisible in the roster), and a revoke would only rewrite
      // a row no live session or token can act through.
      if (target === undefined || target.deleted_at !== null) {
        return { kind: "not_found" };
      }

      // Counted inside the transaction, under the advisory boundary above: the
      // target row is locked, and every competing role change is either fully
      // committed or still queued on the advisory lock, so the count cannot
      // pass twice while the other revocation is uncommitted.
      if (!input.moderator) {
        const [remaining] = await transaction<{ count: string }[]>`
          select count(*)::text as count from users
          where role = 'MODERATOR' and deleted_at is null and id <> ${input.targetAccountId}
        `;
        if (toSafeInteger(remaining?.count ?? "0") === 0) {
          return { kind: "invalid_state" };
        }
      }

      const newRole = input.moderator ? "MODERATOR" : "MEMBER";
      const [changed] = await transaction<{ updated_at: string }[]>`
        update users set role = ${newRole}, updated_at = now()
        where id = ${input.targetAccountId}
        returning updated_at
      `;
      await transaction`
        insert into moderator_role_changes (
          target_account_id,
          actor_id,
          new_role,
          credential_kind,
          credential_token_id
        )
        values (
          ${input.targetAccountId},
          ${input.actorId},
          ${newRole},
          ${credentialKind(input.credential)},
          ${credentialTokenId(input.credential)}
        )
      `;

      return {
        kind: "ok",
        value: {
          targetAccountId: target.id,
          targetGitHubLogin: target.github_login,
          role: newRole,
          actorId: input.actorId,
          changedAt: toTimestamp(changed?.updated_at ?? new Date()),
        },
      };
    }) as Promise<ModerationStoreResult<ModeratorRoleChange>>;
  }

  private async listSelfWorkPairs(input: {
    targetAccountId: string;
    repositoryId: string | null;
    sampleStartedAt: string;
    sampleEndedAt: string;
  }): Promise<CalibrationPairRow[]> {
    const repositoryPredicate = this.repositoryPredicate(input.repositoryId);
    return this.sql<CalibrationPairRow[]>`
      select
        repositories.github_repository_id,
        issues.github_issue_id,
        pull_requests.github_pull_request_id,
        pull_requests.merged_at,
        pull_requests.proof_sha256,
        self_work_calibrations.opening_comparison_points as offered_difficulty,
        self_work_calibrations.actual_points as settled_difficulty
      from self_work_calibrations
      join pull_requests on pull_requests.id = self_work_calibrations.pull_request_id
      join issues on issues.id = self_work_calibrations.issue_id
      join registered_repositories as repositories on repositories.id = issues.repository_id
      where self_work_calibrations.user_id = ${input.targetAccountId}
        ${repositoryPredicate}
        and self_work_calibrations.actual_points is not null
        and pull_requests.proof_sha256 is not null
        and pull_requests.merged_at >= ${input.sampleStartedAt}
        and pull_requests.merged_at < ${input.sampleEndedAt}
      order by repositories.github_repository_id, issues.github_issue_id, pull_requests.github_pull_request_id
    `;
  }

  private async listOutsiderSettlementPairs(input: {
    targetAccountId: string;
    repositoryId: string | null;
    sampleStartedAt: string;
    sampleEndedAt: string;
  }): Promise<CalibrationPairRow[]> {
    const repositoryPredicate = this.repositoryPredicate(input.repositoryId);
    return this.sql<CalibrationPairRow[]>`
      select
        repositories.github_repository_id,
        issues.github_issue_id,
        pull_requests.github_pull_request_id,
        pull_requests.merged_at,
        settlements.proof_sha256,
        settlements.opening_comparison_points as offered_difficulty,
        settlements.settled_points as settled_difficulty
      from settlements
      join pull_requests on pull_requests.id = settlements.pull_request_id
      join issues on issues.id = settlements.issue_id
      join registered_repositories as repositories on repositories.id = issues.repository_id
      where settlements.debtor_id = ${input.targetAccountId}
        ${repositoryPredicate}
        and settlements.creditor_id is not null
        and settlements.creditor_id <> ${input.targetAccountId}
        and settlements.status = ${"SETTLED"}
        and settlements.settled_points is not null
        and pull_requests.merged_at >= ${input.sampleStartedAt}
        and pull_requests.merged_at < ${input.sampleEndedAt}
      order by repositories.github_repository_id, issues.github_issue_id, pull_requests.github_pull_request_id
    `;
  }

  private repositoryPredicate(repositoryId: string | null) {
    return repositoryId === null ? this.sql`` : this.sql`and repositories.id = ${repositoryId}`;
  }
}

function enforcementStateForOpenAudit(priorState: EnforcementState): EnforcementState {
  return isParticipationEligible(priorState) ? "UNDER_AUDIT" : priorState;
}

/** The caller holds the target's account lock; sanction-lift.ts says why the stamp is taken under it. */
async function insertModerationEvent(
  sql: TransactionClient,
  input: {
    targetUserId: string;
    actorId: string;
    auditId: string;
    priorState: EnforcementState;
    newState: EnforcementState;
    reason: string;
    cohort: CalibrationCohortSnapshot | null;
    recalibrationPlan: string | null;
    credential: RouteCredentialReference | null;
  },
): Promise<void> {
  await sql`
    insert into moderation_events (
      target_user_id,
      actor_id,
      audit_id,
      prior_state,
      new_state,
      reason,
      cohort_definition,
      cohort_statistics,
      recalibration_plan,
      credential_kind,
      credential_token_id,
      created_at
    )
    values (
      ${input.targetUserId},
      ${input.actorId},
      ${input.auditId},
      ${input.priorState},
      ${input.newState},
      ${input.reason},
      ${input.cohort === null ? sql`default` : sql.json(input.cohort as unknown as JSONValue)},
      ${input.cohort === null ? sql`default` : sql.json(input.cohort.comparison as unknown as JSONValue)},
      ${input.recalibrationPlan},
      ${credentialKind(input.credential)},
      ${credentialTokenId(input.credential)},
      clock_timestamp()
    )
  `;
}

async function lockTargetAndAudit(
  sql: TransactionClient,
  auditId: string,
): Promise<{ target: UserRow; audit: AuditRow } | null> {
  const [reference] = await sql<{ account_id: string }[]>`
    select account_id
    from calibration_audits
    where id = ${auditId}
    limit 1
  `;
  if (reference === undefined) {
    return null;
  }

  const [target] = await sql<UserRow[]>`
    select id, enforcement_state, confirmed_miscalibration_count
    from users
    where id = ${reference.account_id}
    for no key update
  `;
  if (target === undefined) {
    return null;
  }

  const [audit] = await sql<AuditRow[]>`
    select id, account_id, repository_id, state, prior_enforcement_state, cohort_definition, cohort_statistics, cited_records
    from calibration_audits
    where id = ${auditId}
    for update
  `;
  if (audit === undefined) {
    return null;
  }
  return { target, audit };
}

function toAccountAudit(
  row: AuditRow,
  targetState: EnforcementState,
  confirmedPatternCount: number,
): AccountAudit {
  return {
    id: row.id,
    targetAccountId: row.account_id,
    repositoryId: row.repository_id,
    state: row.state,
    priorState: row.prior_enforcement_state,
    targetState,
    confirmedPatternCount,
    cohort: toCohortSnapshot(row),
    citedRecords: row.cited_records,
  };
}

/** A cited audit has no cohort: its snapshot columns hold the '{}' the evidence check requires. */
function toCohortSnapshot(row: Pick<AuditRow, "cohort_definition" | "cohort_statistics" | "cited_records">): CalibrationCohortSnapshot | null {
  if (row.cited_records !== null) {
    return null;
  }
  if (typeof row.cohort_definition !== "object" || row.cohort_definition === null) {
    throw new Error("Calibration audit cohort definition was invalid.");
  }
  if (typeof row.cohort_statistics !== "object" || row.cohort_statistics === null) {
    throw new Error("Calibration audit cohort statistics were invalid.");
  }
  return {
    ...(row.cohort_definition as Omit<CalibrationCohortSnapshot, "comparison">),
    comparison: row.cohort_statistics as CalibrationCohortSnapshot["comparison"],
  };
}

function toCalibrationPair(row: CalibrationPairRow): CalibrationPair {
  return {
    githubRepositoryId: toSafeInteger(row.github_repository_id),
    githubIssueId: toSafeInteger(row.github_issue_id),
    githubPullRequestId: toSafeInteger(row.github_pull_request_id),
    mergedAt: toTimestamp(row.merged_at),
    proofSha256: toProofSha256(row.proof_sha256),
    offeredDifficulty: toSafeInteger(row.offered_difficulty),
    settledDifficulty: toSafeInteger(row.settled_difficulty),
  };
}

function toTimestamp(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.valueOf())) {
    throw new Error("Database merge time was invalid.");
  }
  return date.toISOString();
}

function toProofSha256(value: string | null): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    throw new Error("Database proof fingerprint was invalid.");
  }
  return value;
}

function toSafeInteger(value: number | string): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error("Database record was invalid.");
  }
  return parsed;
}
