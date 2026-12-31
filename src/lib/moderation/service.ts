import {
  CalibrationStatisticsError,
  compareCalibration,
  MINIMUM_CALIBRATION_SAMPLE_SIZE,
  type CalibrationComparison,
  type CalibrationPair,
} from "@/lib/calibration/statistics";
import type {
  AdjustmentTotal,
  CalibrationActionability,
  CalibrationCohortTotals,
} from "@/lib/moderation/adjustment";
import type {
  CreditAdjustmentLineRecord,
  CreditAdjustmentRecord,
  RecalibrationCreditConflict,
  RecalibrationCreditFailure,
  RecalibrationCreditStore,
  RecalibrationPreviewFailure,
} from "@/lib/moderation/credit-adjustment-store";
import type { EnforcementState, UserRole } from "@/lib/db/types";
import { citedRecordSchema, type CitedRecord } from "@/lib/moderation/cited-records";
import { normalizeRecalibrationPlan } from "@/lib/moderation/transitions";
import type { RouteCredentialReference } from "@/lib/security/route-credential";

export type ModerationActor = {
  id: string;
  role: UserRole;
};

export type AccountAuditState = "OPEN" | "DISMISSED" | "SUBSTANTIATED";

export type LoadedCalibrationCohort = {
  selfWorkPairs: readonly CalibrationPair[];
  outsiderSettlementPairs: readonly CalibrationPair[];
};

export type CalibrationCohortSnapshot = {
  targetAccountId: string;
  repositoryId: string | null;
  sampleStartedAt: string;
  sampleEndedAt: string;
  selfWorkPairs: readonly CalibrationPair[];
  outsiderSettlementPairs: readonly CalibrationPair[];
  comparison: CalibrationComparison;
};

export type AccountAudit = {
  id: string;
  targetAccountId: string;
  repositoryId: string | null;
  state: AccountAuditState;
  priorState: EnforcementState;
  targetState: EnforcementState;
  confirmedPatternCount: number;
  /** Null for an audit opened on cited records, which carries them instead. */
  cohort: CalibrationCohortSnapshot | null;
  citedRecords: readonly CitedRecord[] | null;
};

export type RecalibrationClosure = {
  targetAccountId: string;
  priorState: "RECALIBRATING";
  targetState: EnforcementState;
  confirmedPatternCount: number;
  reactivatedRepositoryCount: number;
};

/**
 * The result of a moderator reversing a ban; `targetState` is the highest
 * sanction left, or ACTIVE. The closure payload mirrors `RecalibrationClosure`
 * with two differences: the prior state is BANNED, and the reactivated
 * repositories are returned as ids rather than a count — the reversal's scope is
 * narrower (only rows the sanction flagged), so the caller sees which
 * came back. `confirmedPatternCount` is reported, never reset: a
 * later substantiated audit re-bans on its own figures.
 */
export type BanReversal = {
  targetAccountId: string;
  priorState: "BANNED";
  targetState: EnforcementState;
  confirmedPatternCount: number;
  reactivatedRepositories: readonly string[];
};

/** A team member set to its owner's own standing sanction; the count is the member's own, untouched. */
export type OwnerSanction = {
  memberAccountId: string;
  ownerAccountId: string;
  ownerSanctionEventId: string;
  priorState: EnforcementState;
  targetState: EnforcementState;
  confirmedPatternCount: number;
};

/** The moderator names the member and the owner's substantiated sanction event. */
export type OwnerSanctionInput = {
  memberAccountId: string;
  ownerSanctionEventId: string;
  reason: string;
};

export type OwnerSanctionStoreInput = OwnerSanctionInput & {
  actorId: string;
  credential: RouteCredentialReference | null;
};

export type OpenAccountAuditInput = {
  targetAccountId: string;
  repositoryId?: string;
  sampleStartedAt: string;
  sampleEndedAt: string;
  reason: string;
};

/** An audit on stated evidence: no sample window, so no sample-size floor. */
export type OpenCitedAccountAuditInput = {
  targetAccountId: string;
  reason: string;
  citedRecords: readonly CitedRecord[];
};

export type CalibrationCohortPreview = {
  targetAccountId: string;
  repositoryId: string | null;
  sampleStartedAt: string;
  sampleEndedAt: string;
  comparison: CalibrationComparison;
  meetsMinimumSampleSize: boolean;
};

export type OpenAccountAuditStoreInput = {
  actorId: string;
  targetAccountId: string;
  repositoryId: string | null;
  reason: string;
  cohort: CalibrationCohortSnapshot;
  /**
   * The credential reference behind the action, persisted on the moderation
   * event. Absent for a writer with no HTTP request behind it, which the store
   * records as NULL for both columns.
   */
  credential: RouteCredentialReference | null;
};

export type OpenCitedAccountAuditStoreInput = {
  actorId: string;
  targetAccountId: string;
  reason: string;
  citedRecords: readonly CitedRecord[];
  credential: RouteCredentialReference | null;
};

export type ModerationStoreResult<T> =
  | { kind: "ok"; value: T }
  | { kind: "not_found" }
  | { kind: "conflict" }
  | { kind: "forbidden" }
  | { kind: "invalid_state" };

export type ModeratorSummary = {
  accountId: string;
  githubLogin: string;
  isConfigured: boolean;
};

export type ModeratorRoleChange = {
  targetAccountId: string;
  targetGitHubLogin: string;
  role: "MEMBER" | "MODERATOR";
  actorId: string;
  changedAt: string;
};

/**
 * The moderator-facing recalibration figure (decision 7): the trigger verdict
 * over the latest SUBSTANTIATED audit's stored snapshot, the exact cohort sums
 * it was computed from, and — when actionable — the proposed integer figure
 * with its per-creditor line preview, beside every adjustment already applied
 * to the account. The stored snapshot's raw pairs stay in the store layer; the
 * figure is what a moderator decides on, not the evidence dump.
 */
export type RecalibrationCreditPreview = {
  audit: { id: string; decidedAt: string | null };
  actionability: CalibrationActionability;
  totals: CalibrationCohortTotals;
  /** Null when the stored comparison is not actionable: there is no figure to act on. */
  figure: AdjustmentTotal | null;
  /** Empty unless a positive figure distributes across the resolved settlements. */
  lines: readonly CreditAdjustmentLineRecord[];
  adjustments: readonly CreditAdjustmentRecord[];
};

export type ModerationStore = {
  loadCalibrationCohort(input: {
    targetAccountId: string;
    repositoryId: string | null;
    sampleStartedAt: string;
    sampleEndedAt: string;
  }): Promise<LoadedCalibrationCohort | null>;
  openAccountAudit(input: OpenAccountAuditStoreInput): Promise<ModerationStoreResult<AccountAudit>>;
  openCitedAccountAudit(input: OpenCitedAccountAuditStoreInput): Promise<ModerationStoreResult<AccountAudit>>;
  dismissAccountAudit(input: {
    actorId: string;
    auditId: string;
    reason: string;
    credential: RouteCredentialReference | null;
  }): Promise<ModerationStoreResult<AccountAudit>>;
  substantiateAccountAudit(input: {
    actorId: string;
    auditId: string;
    reason: string;
    credential: RouteCredentialReference | null;
  }): Promise<ModerationStoreResult<AccountAudit>>;
  closeRecalibration(input: {
    actorId: string;
    targetAccountId: string;
    plan: string;
    credential: RouteCredentialReference | null;
  }): Promise<ModerationStoreResult<RecalibrationClosure>>;
  reverseBan(input: {
    actorId: string;
    targetAccountId: string;
    reason: string;
    credential: RouteCredentialReference | null;
  }): Promise<ModerationStoreResult<BanReversal>>;
  applyOwnerSanction(input: OwnerSanctionStoreInput): Promise<ModerationStoreResult<OwnerSanction>>;
  listModerators(): Promise<ModeratorSummary[]>;
  setModeratorRole(input: {
    actorId: string;
    targetAccountId: string;
    moderator: boolean;
    credential: RouteCredentialReference | null;
  }): Promise<ModerationStoreResult<ModeratorRoleChange>>;
};

export type ModerationServiceErrorCode =
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "INVALID_INPUT"
  | "INSUFFICIENT_SAMPLES";

export class ModerationServiceError extends Error {
  public readonly code: ModerationServiceErrorCode;

  public constructor(
    code: ModerationServiceErrorCode,
    message: string,
  ) {
    super(message);
    this.code = code;
    this.name = "ModerationServiceError";
  }
}

export class AccountModerationService {
  private readonly store: ModerationStore;
  private readonly creditStore?: RecalibrationCreditStore;

  public constructor(
    store: ModerationStore,
    creditStore?: RecalibrationCreditStore,
  ) {
    this.store = store;
    this.creditStore = creditStore;
  }

  public async listModerators(actor: ModerationActor): Promise<ModeratorSummary[]> {
    requireModerator(actor);
    return this.store.listModerators();
  }

  /**
   * Grants or revokes moderator status.
   *
   * Revoking yourself is refused rather than merely discouraged: it is the one
   * move that can leave an instance with nobody able to undo it, and the actor
   * is by definition the person least in need of protection from it. The store
   * additionally refuses to revoke the last remaining moderator, which covers
   * the case of two moderators revoking each other.
   */
  public async setModeratorRole(
    actor: ModerationActor,
    targetAccountId: string,
    moderator: boolean,
    credential: RouteCredentialReference | null,
  ): Promise<ModeratorRoleChange> {
    requireModerator(actor);
    if (!moderator && actor.id === targetAccountId) {
      throw new ModerationServiceError(
        "INVALID_INPUT",
        "Revoke your own moderator status from another moderator's account.",
      );
    }

    return unwrapStoreResult(
      await this.store.setModeratorRole({
        actorId: actor.id,
        targetAccountId,
        moderator,
        credential,
      }),
    );
  }

  /**
   * Opens an audit over a calibration sample, held to the sample-size floor, or
   * on cited records, which need no sample and so reach an account that has
   * never sponsored a repository.
   */
  public async openAccountAudit(
    actor: ModerationActor,
    input: OpenAccountAuditInput | OpenCitedAccountAuditInput,
    credential: RouteCredentialReference | null,
  ): Promise<AccountAudit> {
    requireModerator(actor);
    if ("citedRecords" in input) {
      const citedRecords = citedRecordSchema.array().min(1).safeParse(input.citedRecords);
      if (!citedRecords.success) {
        throw new ModerationServiceError("INVALID_INPUT", "At least one well-formed cited record is required.");
      }
      return unwrapStoreResult(
        await this.store.openCitedAccountAudit({
          actorId: actor.id,
          targetAccountId: normalizeIdentifier(input.targetAccountId, "Target account identifier"),
          reason: normalizeReason(input.reason),
          citedRecords: citedRecords.data,
          credential,
        }),
      );
    }
    const { reason, ...window } = normalizeOpenInput(input);
    const { loaded, comparison } = await this.compareCohort(window);
    if (
      comparison.selfWork.count < MINIMUM_CALIBRATION_SAMPLE_SIZE ||
      comparison.outsider.count < MINIMUM_CALIBRATION_SAMPLE_SIZE
    ) {
      throw new ModerationServiceError(
        "INSUFFICIENT_SAMPLES",
        `At least ${MINIMUM_CALIBRATION_SAMPLE_SIZE} self-work and ${MINIMUM_CALIBRATION_SAMPLE_SIZE} outsider-settlement pairs are required.`,
      );
    }

    return unwrapStoreResult(
      await this.store.openAccountAudit({
        actorId: actor.id,
        targetAccountId: window.targetAccountId,
        repositoryId: window.repositoryId,
        reason,
        cohort: {
          ...window,
          selfWorkPairs: [...loaded.selfWorkPairs],
          outsiderSettlementPairs: [...loaded.outsiderSettlementPairs],
          comparison,
        },
        credential,
      }),
    );
  }

  /**
   * Shows a moderator the paired evidence a window would put in front of them
   * before they commit to opening an audit.
   *
   * A window too short to audit is exactly what a moderator needs to see, so
   * this reports the shortfall as `meetsMinimumSampleSize: false` instead of
   * refusing the read the way `openAccountAudit` does.
   */
  public async previewCalibrationCohort(
    actor: ModerationActor,
    input: Omit<OpenAccountAuditInput, "reason">,
  ): Promise<CalibrationCohortPreview> {
    requireModerator(actor);
    const normalized = normalizeAuditWindow(input);
    const { comparison } = await this.compareCohort(normalized);

    return {
      ...normalized,
      comparison,
      meetsMinimumSampleSize:
        comparison.selfWork.count >= MINIMUM_CALIBRATION_SAMPLE_SIZE &&
        comparison.outsider.count >= MINIMUM_CALIBRATION_SAMPLE_SIZE,
    };
  }

  public async dismissAccountAudit(
    actor: ModerationActor,
    auditId: string,
    reason: string,
    credential: RouteCredentialReference | null,
  ): Promise<AccountAudit> {
    requireModerator(actor);
    return unwrapStoreResult(
      await this.store.dismissAccountAudit({
        actorId: actor.id,
        auditId: normalizeIdentifier(auditId, "Audit identifier"),
        reason: normalizeReason(reason),
        credential,
      }),
    );
  }

  public async substantiateAccountAudit(
    actor: ModerationActor,
    auditId: string,
    reason: string,
    credential: RouteCredentialReference | null,
  ): Promise<AccountAudit> {
    requireModerator(actor);
    return unwrapStoreResult(
      await this.store.substantiateAccountAudit({
        actorId: actor.id,
        auditId: normalizeIdentifier(auditId, "Audit identifier"),
        reason: normalizeReason(reason),
        credential,
      }),
    );
  }

  public async closeRecalibration(
    actor: ModerationActor,
    targetAccountId: string,
    plan: string,
    credential: RouteCredentialReference | null,
  ): Promise<RecalibrationClosure> {
    requireModerator(actor);
    let normalizedPlan: string;
    try {
      normalizedPlan = normalizeRecalibrationPlan(plan);
    } catch {
      throw new ModerationServiceError("INVALID_INPUT", "A nonblank recalibration plan is required.");
    }
    return unwrapStoreResult(
      await this.store.closeRecalibration({
        actorId: actor.id,
        targetAccountId: normalizeIdentifier(targetAccountId, "Target account identifier"),
        plan: normalizedPlan,
        credential,
      }),
    );
  }

  /**
   * Reverses the account's own ban; one held through its team owner stands.
   * The reason is normalized like every moderation reason; the store scopes the
   * reactivation to rows the sanction flagged and anchors the event on the
   * latest SUBSTANTIATED audit. The confirmed pattern count is untouched — a
   * later substantiated audit re-bans on its own figures.
   */
  public async reverseBan(
    actor: ModerationActor,
    targetAccountId: string,
    reason: string,
    credential: RouteCredentialReference | null,
  ): Promise<BanReversal> {
    requireModerator(actor);
    return unwrapStoreResult(
      await this.store.reverseBan({
        actorId: actor.id,
        targetAccountId: normalizeIdentifier(targetAccountId, "Target account identifier"),
        reason: normalizeReason(reason),
        credential,
      }),
    );
  }

  /**
   * Sets a member of a team the owner leads to the owner's own sanction, on
   * the moderator's request naming the owner's substantiated sanction event.
   * Nothing propagates without that request.
   */
  public async applyOwnerSanction(
    actor: ModerationActor,
    input: OwnerSanctionInput,
    credential: RouteCredentialReference | null,
  ): Promise<OwnerSanction> {
    requireModerator(actor);
    return unwrapStoreResult(
      await this.store.applyOwnerSanction({
        actorId: actor.id,
        memberAccountId: normalizeIdentifier(input.memberAccountId, "Member account identifier"),
        ownerSanctionEventId: normalizeIdentifier(input.ownerSanctionEventId, "Owner sanction event identifier"),
        reason: normalizeReason(input.reason),
        credential,
      }),
    );
  }

  /**
   * Shows the moderator what the latest SUBSTANTIATED audit's stored snapshot
   * still supports: the trigger verdict, the exact sums it was computed from,
   * and — when actionable — the proposed figure with its per-creditor lines,
   * beside every adjustment already applied to the account. A failed trigger
   * is not a refusal to read: the non-actionable verdict passes through so the
   * moderator sees the honest figure there is no action to take on.
   */
  public async previewRecalibration(
    actor: ModerationActor,
    targetAccountId: string,
  ): Promise<RecalibrationCreditPreview> {
    requireModerator(actor);
    const creditStore = this.requireCreditStore();
    const target = normalizeIdentifier(targetAccountId, "Target account identifier");
    const preview = unwrapPreviewResult(await creditStore.loadRecalibrationPreview(target));

    return {
      audit: preview.audit,
      actionability: preview.actionability,
      totals: preview.totals,
      figure: preview.figure,
      lines: preview.lines,
      adjustments: await creditStore.listCreditAdjustments(target),
    };
  }

  /**
   * Applies the compensating adjustment the latest SUBSTANTIATED audit's stored
   * snapshot supports, in the credit store's single transaction. The store's
   * uniqueness constraint, not a read, separates two applies for the same
   * audit: the loser is a conflict. A failed trigger is the caller's error —
   * the audit's own comparison does not support compensating anyone.
   */
  public async applyRecalibrationCreditAdjustment(
    actor: ModerationActor,
    targetAccountId: string,
    reason: string,
    credential: RouteCredentialReference | null,
  ): Promise<CreditAdjustmentRecord> {
    requireModerator(actor);
    const creditStore = this.requireCreditStore();
    return unwrapCreditResult(
      await creditStore.applyRecalibrationCreditAdjustment({
        actorId: actor.id,
        targetAccountId: normalizeIdentifier(targetAccountId, "Target account identifier"),
        reason: normalizeReason(reason),
        credential,
      }),
    );
  }

  /**
   * Reverses an applied adjustment by mirroring it — negative lines, its own
   * moderation event, the original row untouched — in the credit store's
   * single transaction. Reversing a reversal is refused, and re-applying on
   * the same audit cannot re-compensate either: the `one_adjustment_per_audit`
   * partial unique index (`where reversal_of is null`) stays satisfied by the
   * original row forever, so a second apply loses to ALREADY_APPLIED even
   * after its reversal — re-compensation requires a newer SUBSTANTIATED audit.
   */
  public async reverseModerationCreditAdjustment(
    actor: ModerationActor,
    adjustmentId: string,
    reason: string,
    credential: RouteCredentialReference | null,
  ): Promise<CreditAdjustmentRecord> {
    requireModerator(actor);
    const creditStore = this.requireCreditStore();
    return unwrapCreditResult(
      await creditStore.reverseModerationCreditAdjustment({
        actorId: actor.id,
        adjustmentId: normalizeIdentifier(adjustmentId, "Adjustment identifier"),
        reason: normalizeReason(reason),
        credential,
      }),
    );
  }

  /**
   * The credit methods are available only on a service constructed with the
   * optional second dependency, so a missing one is invisible until such a
   * method runs. That is a server construction bug rather than user input:
   * a plain Error naming the dependency, not a ModerationServiceError an API
   * layer would map onto a client-facing code.
   */
  private requireCreditStore(): RecalibrationCreditStore {
    if (this.creditStore === undefined) {
      throw new Error(
        "AccountModerationService was constructed without a recalibration credit store; pass it as the optional second constructor argument.",
      );
    }
    return this.creditStore;
  }

  private async compareCohort(
    window: NormalizedAuditWindow,
  ): Promise<{ loaded: LoadedCalibrationCohort; comparison: CalibrationComparison }> {
    const loaded = await this.store.loadCalibrationCohort(window);
    if (loaded === null) {
      throw new ModerationServiceError("NOT_FOUND", "The target account was not found.");
    }

    try {
      return { loaded, comparison: compareCalibration(loaded.selfWorkPairs, loaded.outsiderSettlementPairs) };
    } catch (error) {
      if (error instanceof CalibrationStatisticsError) {
        throw new ModerationServiceError("INVALID_INPUT", "The selected calibration cohort is invalid.");
      }
      throw error;
    }
  }
}

export function requireModerator(actor: ModerationActor): void {
  if (actor.role !== "MODERATOR") {
    throw new ModerationServiceError("FORBIDDEN", "Moderator authorization is required.");
  }
}

type NormalizedAuditWindow = {
  targetAccountId: string;
  repositoryId: string | null;
  sampleStartedAt: string;
  sampleEndedAt: string;
};

function normalizeAuditWindow(input: Omit<OpenAccountAuditInput, "reason">): NormalizedAuditWindow {
  const sampleStartedAt = normalizeTimestamp(input.sampleStartedAt, "Sample start");
  const sampleEndedAt = normalizeTimestamp(input.sampleEndedAt, "Sample end");
  if (new Date(sampleEndedAt).getTime() <= new Date(sampleStartedAt).getTime()) {
    throw new ModerationServiceError("INVALID_INPUT", "The sample end must be after the sample start.");
  }

  return {
    targetAccountId: normalizeIdentifier(input.targetAccountId, "Target account identifier"),
    repositoryId:
      input.repositoryId === undefined ? null : normalizeIdentifier(input.repositoryId, "Repository identifier"),
    sampleStartedAt,
    sampleEndedAt,
  };
}

function normalizeOpenInput(input: OpenAccountAuditInput): NormalizedAuditWindow & { reason: string } {
  return { ...normalizeAuditWindow(input), reason: normalizeReason(input.reason) };
}

/**
 * Sample-window bounds use RFC 3339's explicit-offset and fractional-second syntax, with
 * ISO 8601 signed six-digit years so the normalizer accepts its own `toISOString` output
 * outside years 0000–9999. Minute precision remains a compatibility extension; the date/time
 * separator is uppercase T and seconds are limited to 00–59 (Date cannot parse leap seconds).
 *
 * ECMAScript resolves a date-time carrying no offset in the timezone of the server process,
 * so `2026-01-01T00:00` would name a different instant on a Europe/Prague host than on a UTC
 * one, and the bounds decide which merged pairs enter an audit's calibration cohort. A
 * date-only bound is refused too: its UTC default is not an offset the caller stated.
 *
 * RFC 3339 permits Z or z, numeric offsets with a colon, and one or more fractional digits.
 * Digits below millisecond precision are truncated by Date: a deliberate loss of precision
 * rather than of meaning. RFC 3339 excludes hour 24 and colonless numeric offsets, even
 * though Date parses them, and uses a dot rather than a comma for fractional seconds.
 */
const SAMPLE_WINDOW_BOUND_PATTERN =
  /^(\d{4}|[+-]\d{6})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function normalizeTimestamp(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new ModerationServiceError("INVALID_INPUT", `${label} must be a valid timestamp.`);
  }
  const bound = SAMPLE_WINDOW_BOUND_PATTERN.exec(value);
  if (bound === null) {
    throw new ModerationServiceError(
      "INVALID_INPUT",
      `${label} must be an ISO 8601 timestamp with an explicit UTC offset.`,
    );
  }
  // After a pattern match, check the calendar: Date rolls February 31 into March.
  // This gets the valid-timestamp message; out-of-pattern dates (month 00 or day 32)
  // get the explicit-offset message above.
  if (!namesARealDate(Number(bound[1]), Number(bound[2]), Number(bound[3]))) {
    throw new ModerationServiceError("INVALID_INPUT", `${label} must be a valid timestamp.`);
  }
  const timestamp = new Date(value);
  // A real Gregorian date can still name an instant outside Date's range. This guard
  // owns representability (and rejects -000000) before toISOString can throw RangeError.
  if (Number.isNaN(timestamp.getTime())) {
    throw new ModerationServiceError("INVALID_INPUT", `${label} must be a valid timestamp.`);
  }
  return timestamp.toISOString();
}

function namesARealDate(year: number, month: number, day: number): boolean {
  // The pattern bounds month and day; divisibility works unchanged for zero and negative years.
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= daysInMonth[month - 1];
}

function normalizeIdentifier(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ModerationServiceError("INVALID_INPUT", `${label} is required.`);
  }
  return value.trim();
}

function normalizeReason(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ModerationServiceError("INVALID_INPUT", "A nonblank moderation reason is required.");
  }
  return value.trim();
}

const ownCaseMessage = "A moderator may not decide their own case while another moderator can.";

function unwrapStoreResult<T>(result: ModerationStoreResult<T>): T {
  switch (result.kind) {
    case "ok":
      return result.value;
    case "not_found":
      throw new ModerationServiceError("NOT_FOUND", "The requested moderation record was not found.");
    case "forbidden":
      throw new ModerationServiceError("FORBIDDEN", ownCaseMessage);
    case "conflict":
    case "invalid_state":
      throw new ModerationServiceError("CONFLICT", "The requested moderation transition is not available.");
  }
}

/**
 * Maps the credit actions' structured results onto the service's error codes:
 * a missing record to NOT_FOUND, drifted or already-decided evidence to
 * CONFLICT, and a failed trigger on apply to INVALID_INPUT — the caller asked
 * for an action the audit's own comparison does not support. The preview maps
 * through `unwrapPreviewResult` instead: a read never refuses on actionability.
 */
function unwrapCreditResult<T>(result: { kind: "ok"; value: T } | RecalibrationCreditFailure): T {
  if (result.kind === "ok") {
    return result.value;
  }
  switch (result.kind) {
    case "not_found":
      throw new ModerationServiceError("NOT_FOUND", "The requested moderation record was not found.");
    case "forbidden":
      throw new ModerationServiceError("FORBIDDEN", ownCaseMessage);
    case "conflict":
      throw new ModerationServiceError("CONFLICT", creditConflictMessage(result.detail));
    case "not_actionable":
      throw new ModerationServiceError(
        "INVALID_INPUT",
        "The audit's calibration gap does not support a compensating adjustment.",
      );
  }
}

/**
 * Maps the preview's structured results onto the service's error codes: a
 * missing audit to NOT_FOUND and drifted evidence to CONFLICT. There is no
 * actionability arm — the preview result union carries no `not_actionable`
 * variant, so a read can never surface the 422 a failed trigger maps to.
 */
function unwrapPreviewResult<T>(result: { kind: "ok"; value: T } | RecalibrationPreviewFailure): T {
  switch (result.kind) {
    case "ok":
      return result.value;
    case "not_found":
      throw new ModerationServiceError("NOT_FOUND", "The requested moderation record was not found.");
    case "conflict":
      throw new ModerationServiceError("CONFLICT", creditConflictMessage(result.detail));
  }
}

function creditConflictMessage(detail: RecalibrationCreditConflict): string {
  switch (detail.cause) {
    case "SNAPSHOT_DRIFT":
      return `The audit's stored calibration evidence no longer matches the live records: ${detail.description}`;
    case "ALREADY_APPLIED":
      return "This audit already carries an applied credit adjustment.";
    case "ALREADY_REVERSED":
      return "This credit adjustment has already been reversed.";
  }
}
