import { describe, expect, it } from "vitest";
import {
  MINIMUM_CALIBRATION_SAMPLE_SIZE,
  type CalibrationPair,
} from "@/lib/calibration/statistics";
import type {
  CreditAdjustmentRecord,
  CreditAdjustmentResult,
  RecalibrationCreditStore,
  RecalibrationPreview,
  RecalibrationPreviewResult,
} from "@/lib/moderation/credit-adjustment-store";
import {
  AccountModerationService,
  ModerationServiceError,
  type AccountAudit,
  type CalibrationCohortSnapshot,
  type LoadedCalibrationCohort,
  type ModerationStore,
  type ModerationStoreResult,
  type OpenAccountAuditStoreInput,
  type OpenCitedAccountAuditStoreInput,
  type OwnerSanction,
  type OwnerSanctionStoreInput,
} from "@/lib/moderation/service";
import type { RouteCredentialReference } from "@/lib/security/route-credential";

describe("account moderation service", () => {
  it("opens an eligible account audit with an exact reproducible cohort snapshot", async () => {
    const store = new TestModerationStore({
      selfWorkPairs: calibrationPairs(10, 10_000),
      outsiderSettlementPairs: calibrationPairs(10, 20_000),
    });
    const service = new AccountModerationService(store);

    const audit = await service.openAccountAudit(moderator(), {
      targetAccountId: "target-account",
      repositoryId: "repository-scope",
      sampleStartedAt: "2026-01-01T00:00:00.000Z",
      sampleEndedAt: "2026-02-01T00:00:00.000Z",
      reason: "A moderator identified a sustained account-level pattern.",
    }, null);

    expect(audit).toMatchObject({
      id: "audit-1",
      targetAccountId: "target-account",
      repositoryId: "repository-scope",
      state: "OPEN",
      priorState: "ACTIVE",
      targetState: "UNDER_AUDIT",
    });
    expect(store.lastOpenInput?.cohort).toEqual({
      targetAccountId: "target-account",
      repositoryId: "repository-scope",
      sampleStartedAt: "2026-01-01T00:00:00.000Z",
      sampleEndedAt: "2026-02-01T00:00:00.000Z",
      selfWorkPairs: calibrationPairs(10, 10_000),
      outsiderSettlementPairs: calibrationPairs(10, 20_000),
      comparison: {
        selfWork: { count: 10, meanDelta: 1, medianDelta: 1 },
        outsider: { count: 10, meanDelta: 1, medianDelta: 1 },
        differenceBetweenMeans: 0,
      },
    });
  });

  it("rejects a blank moderation reason before opening an audit", async () => {
    const store = new TestModerationStore({
      selfWorkPairs: calibrationPairs(10, 10_000),
      outsiderSettlementPairs: calibrationPairs(10, 20_000),
    });
    const service = new AccountModerationService(store);

    await expect(
      service.openAccountAudit(moderator(), { ...openAuditInput(), reason: "   " }, null),
    ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "INVALID_INPUT" });
    expect(store.lastOpenInput).toBeUndefined();
  });

  it("rejects an audit when either account-level cohort has fewer than ten valid pairs", async () => {
    const store = new TestModerationStore({
      selfWorkPairs: calibrationPairs(9, 10_000),
      outsiderSettlementPairs: calibrationPairs(10, 20_000),
    });
    const service = new AccountModerationService(store);

    await expect(
      service.openAccountAudit(moderator(), openAuditInput(), null),
    ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "INSUFFICIENT_SAMPLES" });
    expect(store.lastOpenInput).toBeUndefined();
  });

  it("holds both cohorts to the shared calibration sample-size floor", async () => {
    const belowFloor = new TestModerationStore({
      selfWorkPairs: calibrationPairs(MINIMUM_CALIBRATION_SAMPLE_SIZE, 10_000),
      outsiderSettlementPairs: calibrationPairs(MINIMUM_CALIBRATION_SAMPLE_SIZE - 1, 20_000),
    });

    await expect(
      new AccountModerationService(belowFloor).openAccountAudit(moderator(), openAuditInput(), null),
    ).rejects.toMatchObject<Partial<ModerationServiceError>>({
      code: "INSUFFICIENT_SAMPLES",
      message: `At least ${MINIMUM_CALIBRATION_SAMPLE_SIZE} self-work and ${MINIMUM_CALIBRATION_SAMPLE_SIZE} outsider-settlement pairs are required.`,
    });
    expect(belowFloor.lastOpenInput).toBeUndefined();

    const atFloor = new TestModerationStore({
      selfWorkPairs: calibrationPairs(MINIMUM_CALIBRATION_SAMPLE_SIZE, 10_000),
      outsiderSettlementPairs: calibrationPairs(MINIMUM_CALIBRATION_SAMPLE_SIZE, 20_000),
    });

    const audit = await new AccountModerationService(atFloor).openAccountAudit(moderator(), openAuditInput(), null);

    expect(audit.state).toBe("OPEN");
    expect(atFloor.lastOpenInput?.cohort.comparison).toMatchObject({
      selfWork: { count: MINIMUM_CALIBRATION_SAMPLE_SIZE },
      outsider: { count: MINIMUM_CALIBRATION_SAMPLE_SIZE },
    });
  });

  it("opens a cited audit with no cohort read or floor, and refuses a member, a blank reason or no well-formed record", async () => {
    const store = new TestModerationStore({ selfWorkPairs: [], outsiderSettlementPairs: [] });
    const service = new AccountModerationService(store);
    const citedRecords = [{ kind: "settlement", id: "00000000-0000-4000-8000-000000000009" }] as const;
    const input = { targetAccountId: " target-account ", reason: " Stated evidence. ", citedRecords };

    await expect(service.openAccountAudit(moderator(), input, null)).resolves.toMatchObject({ cohort: null, citedRecords });
    expect(store.lastCitedOpenInput).toEqual({
      actorId: moderator().id, targetAccountId: "target-account", reason: "Stated evidence.", citedRecords, credential: null,
    });
    for (const [actor, refused, code] of [
      [{ id: "member", role: "MEMBER" }, input, "FORBIDDEN"], [moderator(), { ...input, reason: "  " }, "INVALID_INPUT"],
      [moderator(), { ...input, citedRecords: [] }, "INVALID_INPUT"],
      [moderator(), { ...input, citedRecords: [{ kind: "settlement", id: "not-a-uuid" }] }, "INVALID_INPUT"],
    ] as const) {
      store.lastCitedOpenInput = undefined;
      await expect(service.openAccountAudit(actor, refused, null)).rejects.toMatchObject({ code });
      expect(store.lastCitedOpenInput).toBeUndefined();
    }
    expect(store.cohortReadCount).toBe(0);
  });

  it("requires a moderator before reading or changing account-moderation state", async () => {
    const store = new TestModerationStore({
      selfWorkPairs: calibrationPairs(10, 10_000),
      outsiderSettlementPairs: calibrationPairs(10, 20_000),
    });
    const service = new AccountModerationService(store);

    await expect(
      service.openAccountAudit({ id: "member", role: "MEMBER" }, openAuditInput(), null),
    ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "FORBIDDEN" });
    expect(store.cohortReadCount).toBe(0);
  });

  it("surfaces a duplicate open audit without changing a second account state", async () => {
    const store = new TestModerationStore({
      selfWorkPairs: calibrationPairs(10, 10_000),
      outsiderSettlementPairs: calibrationPairs(10, 20_000),
      openResult: { kind: "conflict" },
    });
    const service = new AccountModerationService(store);

    await expect(service.openAccountAudit(moderator(), openAuditInput(), null)).rejects.toMatchObject<
      Partial<ModerationServiceError>
    >({ code: "CONFLICT" });
  });

  it("dispatches a dismissal that restores the audit's exact prior enforcement state", async () => {
    const store = new TestModerationStore({
      selfWorkPairs: calibrationPairs(10, 10_000),
      outsiderSettlementPairs: calibrationPairs(10, 20_000),
      dismissResult: {
        kind: "ok",
        value: accountAudit({
          state: "DISMISSED",
          priorState: "WARNED",
          targetState: "WARNED",
          confirmedPatternCount: 1,
        }),
      },
    });
    const service = new AccountModerationService(store);

    const audit = await service.dismissAccountAudit(moderator(), "audit-1", "The comparison does not support a pattern.", null);

    expect(audit).toMatchObject({ state: "DISMISSED", targetState: "WARNED", confirmedPatternCount: 1 });
    expect(store.lastDismissInput).toEqual({
      actorId: "moderator",
      auditId: "audit-1",
      reason: "The comparison does not support a pattern.",
      credential: null,
    });
  });

  it("dispatches substantiation and recalibration closure without accepting settlement corrections", async () => {
    const store = new TestModerationStore({
      selfWorkPairs: calibrationPairs(10, 10_000),
      outsiderSettlementPairs: calibrationPairs(10, 20_000),
      substantiateResult: {
        kind: "ok",
        value: accountAudit({
          state: "SUBSTANTIATED",
          targetState: "RECALIBRATING",
          confirmedPatternCount: 2,
        }),
      },
      closeResult: {
        kind: "ok",
        value: {
          targetAccountId: "target-account",
          priorState: "RECALIBRATING",
          targetState: "ACTIVE",
          confirmedPatternCount: 2,
          reactivatedRepositoryCount: 3,
        },
      },
    });
    const service = new AccountModerationService(store);

    const substantiated = await service.substantiateAccountAudit(
      moderator(),
      "audit-1",
      "The preserved cohorts support an account-level pattern.",
      null,
    );
    const closed = await service.closeRecalibration(
      moderator(),
      "target-account",
      "Review ten completed contributions before applying each opening label.",
      null,
    );

    expect(substantiated).toMatchObject({
      state: "SUBSTANTIATED",
      targetState: "RECALIBRATING",
      confirmedPatternCount: 2,
    });
    expect(closed).toEqual({
      targetAccountId: "target-account",
      priorState: "RECALIBRATING",
      targetState: "ACTIVE",
      confirmedPatternCount: 2,
      reactivatedRepositoryCount: 3,
    });
    expect(store.lastSubstantiateInput).toEqual({
      actorId: "moderator",
      auditId: "audit-1",
      reason: "The preserved cohorts support an account-level pattern.",
      credential: null,
    });
    expect(store.lastCloseInput).toEqual({
      actorId: "moderator",
      targetAccountId: "target-account",
      plan: "Review ten completed contributions before applying each opening label.",
      credential: null,
    });
    expect(store.settlementMutationCount).toBe(0);
    expect(store.ledgerMutationCount).toBe(0);
  });
  it("hands the acting credential to every moderation store write", async () => {
    const acting = { kind: "token" as const, tokenId: "issuance-1" };
    const store = new TestModerationStore({
      selfWorkPairs: calibrationPairs(10, 10_000),
      outsiderSettlementPairs: calibrationPairs(10, 20_000),
    });
    const service = new AccountModerationService(store);

    await service.openAccountAudit(moderator(), openAuditInput(), acting);
    expect(store.lastOpenInput?.credential).toEqual(acting);

    await expect(
      service.dismissAccountAudit(moderator(), "audit-1", "Reason one.", acting),
    ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "NOT_FOUND" });
    expect(store.lastDismissInput).toMatchObject({ credential: acting });

    await expect(
      service.substantiateAccountAudit(moderator(), "audit-1", "Reason two.", acting),
    ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "NOT_FOUND" });
    expect(store.lastSubstantiateInput).toMatchObject({ credential: acting });

    await expect(
      service.closeRecalibration(moderator(), "target-account", "The plan.", acting),
    ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "NOT_FOUND" });
    expect(store.lastCloseInput).toMatchObject({ credential: acting });

    await expect(
      service.reverseBan(moderator(), "target-account", "The pattern does not hold.", acting),
    ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "NOT_FOUND" });
    expect(store.lastReverseInput).toMatchObject({ credential: acting });

    await expect(
      service.setModeratorRole(moderator(), "target-account", true, acting),
    ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "NOT_FOUND" });
    expect(store.lastModeratorRoleInput).toMatchObject({ credential: acting });
  });

  it("dispatches a ban reversal to the store with the normalized reason and the actor's credential", async () => {
    const acting = { kind: "token" as const, tokenId: "issuance-9" };
    const store = new TestModerationStore({
      selfWorkPairs: calibrationPairs(10, 10_000),
      outsiderSettlementPairs: calibrationPairs(10, 20_000),
      reverseResult: {
        kind: "ok",
        value: {
          targetAccountId: "target-account",
          priorState: "BANNED",
          targetState: "ACTIVE",
          confirmedPatternCount: 3,
          reactivatedRepositories: ["repository-1", "repository-2"],
        },
      },
    });
    const service = new AccountModerationService(store);

    const reversed = await service.reverseBan(moderator(), "  target-account  ", "  The pattern does not hold.  ", acting);

    expect(reversed).toEqual({
      targetAccountId: "target-account",
      priorState: "BANNED",
      targetState: "ACTIVE",
      confirmedPatternCount: 3,
      reactivatedRepositories: ["repository-1", "repository-2"],
    });
    expect(store.lastReverseInput).toEqual({
      actorId: "moderator",
      targetAccountId: "target-account",
      reason: "The pattern does not hold.",
      credential: acting,
    });
  });

  it("requires a moderator before reversing a ban", async () => {
    const store = new TestModerationStore({
      selfWorkPairs: calibrationPairs(10, 10_000),
      outsiderSettlementPairs: calibrationPairs(10, 20_000),
    });
    const service = new AccountModerationService(store);

    await expect(
      service.reverseBan({ id: "member", role: "MEMBER" }, "target-account", "The pattern does not hold.", null),
    ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "FORBIDDEN" });
    expect(store.lastReverseInput).toBeUndefined();
  });

  it("rejects a blank reversal reason before the store is reached", async () => {
    const store = new TestModerationStore({
      selfWorkPairs: calibrationPairs(10, 10_000),
      outsiderSettlementPairs: calibrationPairs(10, 20_000),
    });
    const service = new AccountModerationService(store);

    await expect(
      service.reverseBan(moderator(), "target-account", "   ", null),
    ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "INVALID_INPUT" });
    expect(store.lastReverseInput).toBeUndefined();
  });

  it("surfaces an invalid reversal state without changing a second account state", async () => {
    const store = new TestModerationStore({
      selfWorkPairs: calibrationPairs(10, 10_000),
      outsiderSettlementPairs: calibrationPairs(10, 20_000),
      reverseResult: { kind: "invalid_state" },
    });
    const service = new AccountModerationService(store);

    await expect(
      service.reverseBan(moderator(), "target-account", "The pattern does not hold.", null),
    ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "CONFLICT" });
  });

  it("hands the owner sanction to the store with both ids and the reason normalized and the actor's credential", async () => {
    const acting = { kind: "token" as const, tokenId: "issuance-4" };
    const sanction = { memberAccountId: "member", ownerAccountId: "owner", ownerSanctionEventId: "event", priorState: "ACTIVE", targetState: "BANNED", confirmedPatternCount: 0 } as const;
    const store = new TestModerationStore({ selfWorkPairs: [], outsiderSettlementPairs: [], ownerSanctionResult: { kind: "ok", value: sanction } });

    await expect(new AccountModerationService(store).applyOwnerSanction(moderator(), { memberAccountId: " member ", ownerSanctionEventId: " event ", reason: " Acts for its owner. " }, acting))
      .resolves.toEqual(sanction);
    expect(store.lastOwnerSanctionInput).toEqual({ actorId: "moderator", memberAccountId: "member", ownerSanctionEventId: "event", reason: "Acts for its owner.", credential: acting });
  });

  it.each([
    ["a member actor", { id: "member", role: "MEMBER" as const }, {}, undefined, "FORBIDDEN"],
    ["a blank reason", moderator(), { reason: "   " }, undefined, "INVALID_INPUT"],
    ["a blank member id", moderator(), { memberAccountId: " " }, undefined, "INVALID_INPUT"],
    ["a blank event id", moderator(), { ownerSanctionEventId: "" }, undefined, "INVALID_INPUT"],
    ["an unknown record", moderator(), {}, { kind: "not_found" as const }, "NOT_FOUND"],
    ["a refused transition", moderator(), {}, { kind: "invalid_state" as const }, "CONFLICT"],
  ])("answers an owner sanction with %s by its error code", async (_label, actor, overrides, ownerSanctionResult, code) => {
    const store = new TestModerationStore({ selfWorkPairs: [], outsiderSettlementPairs: [], ownerSanctionResult });
    const input = { memberAccountId: "member", ownerSanctionEventId: "event", reason: "Acts for its owner.", ...overrides };

    await expect(new AccountModerationService(store).applyOwnerSanction(actor, input, null)).rejects.toMatchObject({ code });
    expect(store.lastOwnerSanctionInput === undefined).toBe(ownerSanctionResult === undefined);
  });

  it("hands the acting credential to both credit store writes", async () => {
    const acting = { kind: "token" as const, tokenId: "issuance-2" };
    const creditStore = new TestRecalibrationCreditStore({
      applyResult: { kind: "ok", value: appliedAdjustment() },
      reverseResult: {
        kind: "ok",
        value: appliedAdjustment({ id: "reversal-1", reversalOf: "adjustment-1", lines: [] }),
      },
    });
    const service = new AccountModerationService(eligibleStore(), creditStore);

    const applied = await service.applyRecalibrationCreditAdjustment(moderator(), "target-account", "A reason.", acting);
    expect(applied).toEqual(appliedAdjustment());
    expect(creditStore.lastApplyInput).toMatchObject({ credential: acting });

    const reversed = await service.reverseModerationCreditAdjustment(moderator(), "adjustment-1", "A reason.", acting);
    expect(reversed).toEqual(appliedAdjustment({ id: "reversal-1", reversalOf: "adjustment-1", lines: [] }));
    expect(creditStore.lastReverseInput).toMatchObject({ credential: acting });
  });
});

describe("calibration cohort preview", () => {
  it("refuses a preview for a non-moderator before reading any cohort", async () => {
    const store = new TestModerationStore({
      selfWorkPairs: calibrationPairs(MINIMUM_CALIBRATION_SAMPLE_SIZE, 10_000),
      outsiderSettlementPairs: calibrationPairs(MINIMUM_CALIBRATION_SAMPLE_SIZE, 20_000),
    });

    await expect(
      new AccountModerationService(store).previewCalibrationCohort({ id: "member", role: "MEMBER" }, previewInput()),
    ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "FORBIDDEN" });
    expect(store.cohortReadCount).toBe(0);
  });

  it.each([
    { selfSettled: 7, outsiderSettled: 5, selfMean: 3, outsiderMean: 1, difference: 2 },
    { selfSettled: 5, outsiderSettled: 7, selfMean: 1, outsiderMean: 3, difference: -2 },
  ])("returns the compared cohort with signed difference $difference over the normalized window without opening an audit", async ({ selfSettled, outsiderSettled, selfMean, outsiderMean, difference }) => {
    const store = new TestModerationStore({
      selfWorkPairs: calibrationPairs(MINIMUM_CALIBRATION_SAMPLE_SIZE, 10_000)
        .map((pair) => ({ ...pair, settledDifficulty: selfSettled })),
      outsiderSettlementPairs: calibrationPairs(MINIMUM_CALIBRATION_SAMPLE_SIZE, 20_000)
        .map((pair) => ({ ...pair, settledDifficulty: outsiderSettled })),
    });

    const preview = await new AccountModerationService(store).previewCalibrationCohort(moderator(), {
      targetAccountId: "  target-account  ",
      repositoryId: "  repository-scope  ",
      sampleStartedAt: "2026-01-01T00:00:00Z",
      sampleEndedAt: "2026-02-01T00:00:00.000Z",
    });

    expect(preview).toEqual({
      targetAccountId: "target-account",
      repositoryId: "repository-scope",
      sampleStartedAt: "2026-01-01T00:00:00.000Z",
      sampleEndedAt: "2026-02-01T00:00:00.000Z",
      comparison: {
        selfWork: { count: MINIMUM_CALIBRATION_SAMPLE_SIZE, meanDelta: selfMean, medianDelta: selfMean },
        outsider: { count: MINIMUM_CALIBRATION_SAMPLE_SIZE, meanDelta: outsiderMean, medianDelta: outsiderMean },
        differenceBetweenMeans: difference,
      },
      meetsMinimumSampleSize: true,
    });
    expect(store.lastCohortInput).toEqual({
      targetAccountId: "target-account",
      repositoryId: "repository-scope",
      sampleStartedAt: "2026-01-01T00:00:00.000Z",
      sampleEndedAt: "2026-02-01T00:00:00.000Z",
    });
    expect(store.lastOpenInput).toBeUndefined();
  });

  it("reads an account-wide cohort when no repository scope is given", async () => {
    const store = new TestModerationStore({
      selfWorkPairs: calibrationPairs(MINIMUM_CALIBRATION_SAMPLE_SIZE, 10_000),
      outsiderSettlementPairs: calibrationPairs(MINIMUM_CALIBRATION_SAMPLE_SIZE, 20_000),
    });

    const preview = await new AccountModerationService(store).previewCalibrationCohort(moderator(), {
      targetAccountId: "target-account",
      sampleStartedAt: "2026-01-01T00:00:00.000Z",
      sampleEndedAt: "2026-02-01T00:00:00.000Z",
    });

    expect(preview.repositoryId).toBeNull();
    expect(store.lastCohortInput?.repositoryId).toBeNull();
  });

  it.each([
    ["self-work", MINIMUM_CALIBRATION_SAMPLE_SIZE - 1, MINIMUM_CALIBRATION_SAMPLE_SIZE],
    ["outsider-settlement", MINIMUM_CALIBRATION_SAMPLE_SIZE, MINIMUM_CALIBRATION_SAMPLE_SIZE - 1],
  ] as const)(
    "shows a short %s cohort rather than refusing the window an audit would refuse",
    async (_side, selfWorkCount, outsiderCount) => {
      const store = new TestModerationStore({
        selfWorkPairs: calibrationPairs(selfWorkCount, 10_000),
        outsiderSettlementPairs: calibrationPairs(outsiderCount, 20_000),
      });
      const service = new AccountModerationService(store);

      const preview = await service.previewCalibrationCohort(moderator(), previewInput());

      expect(preview.meetsMinimumSampleSize).toBe(false);
      expect(preview.comparison.selfWork.count).toBe(selfWorkCount);
      expect(preview.comparison.outsider.count).toBe(outsiderCount);

      await expect(
        service.openAccountAudit(moderator(), {
          ...previewInput(),
          reason: "A moderator identified a sustained account-level pattern.",
        }, null),
      ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "INSUFFICIENT_SAMPLES" });
      expect(store.lastOpenInput).toBeUndefined();
    },
  );

  it("reports a target account the store cannot find", async () => {
    const store = new TestModerationStore({
      selfWorkPairs: calibrationPairs(MINIMUM_CALIBRATION_SAMPLE_SIZE, 10_000),
      outsiderSettlementPairs: calibrationPairs(MINIMUM_CALIBRATION_SAMPLE_SIZE, 20_000),
      missingAccount: true,
    });

    await expect(
      new AccountModerationService(store).previewCalibrationCohort(moderator(), previewInput()),
    ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "NOT_FOUND" });
  });

  it("reports a cohort the calibration statistics reject as invalid input", async () => {
    const corrupted = calibrationPairs(MINIMUM_CALIBRATION_SAMPLE_SIZE, 10_000);
    corrupted[0] = { ...corrupted[0]!, settledDifficulty: 11 };
    const store = new TestModerationStore({
      selfWorkPairs: corrupted,
      outsiderSettlementPairs: calibrationPairs(MINIMUM_CALIBRATION_SAMPLE_SIZE, 20_000),
    });

    await expect(
      new AccountModerationService(store).previewCalibrationCohort(moderator(), previewInput()),
    ).rejects.toMatchObject<Partial<ModerationServiceError>>({
      code: "INVALID_INPUT",
      message: "The selected calibration cohort is invalid.",
    });
  });

  it.each([
    ["a window that ends before it starts", { sampleEndedAt: "2025-12-01T00:00:00.000Z" }],
    ["a window that ends when it starts", { sampleEndedAt: "2026-01-01T00:00:00.000Z" }],
    ["an unparseable window bound", { sampleStartedAt: "the first of January" }],
    ["a blank target account identifier", { targetAccountId: "   " }],
  ] as const)("refuses %s before reading any cohort", async (_label, overrides) => {
    const store = new TestModerationStore({
      selfWorkPairs: calibrationPairs(MINIMUM_CALIBRATION_SAMPLE_SIZE, 10_000),
      outsiderSettlementPairs: calibrationPairs(MINIMUM_CALIBRATION_SAMPLE_SIZE, 20_000),
    });

    await expect(
      new AccountModerationService(store).previewCalibrationCohort(moderator(), {
        ...previewInput(),
        ...overrides,
      }),
    ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "INVALID_INPUT" });
    expect(store.cohortReadCount).toBe(0);
  });
});

// A sample-window bound selects which merged pairs enter the calibration cohort, so a bound
// that names a wall-clock reading rather than an instant makes the audit's evidence depend
// on where the server happens to run. The service refuses those rather than guessing a zone,
// and refuses the spellings outside its accepted subset alongside them, so that one accepted
// subset is the whole rule.
describe("sample-window bound normalization", () => {
  const offsetRequirement = /must be an ISO 8601 timestamp with an explicit UTC offset\./;
  const refusedBounds = [
    ["an offset-less date-time", "2026-01-01T00:00"],
    ["an offset-less date-time carrying milliseconds", "2026-01-01T00:00:00.000"],
    ["a date-only bound", "2026-01-01"],
    ["a non-ISO string V8 resolves in the local zone", "Jan 1 2026"],
    ["an unparseable bound", "the first of January"],
    ["a numeric offset written without its colon", "2026-01-01T00:00+0200"],
    // RFC 3339 uses a dot for fractions and restricts the hour to 00–23.
    ["a comma decimal separator", "2026-01-01T00:00:00,5Z"],
    ["an end-of-day hour", "2026-01-01T24:00:00Z"],
  ] as const;

  it.each(refusedBounds)("refuses %s as an audit's sample start", async (_label, bound) => {
    const store = eligibleStore();

    await expect(
      new AccountModerationService(store).openAccountAudit(moderator(), {
        ...openAuditInput(),
        sampleStartedAt: bound,
      }, null),
    ).rejects.toMatchObject<Partial<ModerationServiceError>>({
      code: "INVALID_INPUT",
      message: expect.stringMatching(offsetRequirement) as unknown as string,
    });
    expect(store.cohortReadCount).toBe(0);
    expect(store.lastOpenInput).toBeUndefined();
  });

  // The start sits a year earlier so that every bound below reads as a window that ends after
  // it starts under any timezone, leaving the offset rule as the only thing that can refuse it.
  it.each(refusedBounds)("refuses %s as an audit's sample end", async (_label, bound) => {
    const store = eligibleStore();

    await expect(
      new AccountModerationService(store).openAccountAudit(moderator(), {
        ...openAuditInput(),
        sampleStartedAt: "2025-01-01T00:00:00.000Z",
        sampleEndedAt: bound,
      }, null),
    ).rejects.toMatchObject<Partial<ModerationServiceError>>({
      code: "INVALID_INPUT",
      message: expect.stringMatching(offsetRequirement) as unknown as string,
    });
    expect(store.cohortReadCount).toBe(0);
    expect(store.lastOpenInput).toBeUndefined();
  });

  // previewCalibrationCohort normalizes the same window through its own entry point, so a
  // guard proved only on openAccountAudit would leave the preview reading a different cohort.
  it.each(refusedBounds)("refuses %s in a cohort preview", async (_label, bound) => {
    const store = eligibleStore();

    await expect(
      new AccountModerationService(store).previewCalibrationCohort(moderator(), {
        ...previewInput(),
        sampleStartedAt: bound,
      }),
    ).rejects.toMatchObject<Partial<ModerationServiceError>>({
      code: "INVALID_INPUT",
      message: expect.stringMatching(offsetRequirement) as unknown as string,
    });
    expect(store.cohortReadCount).toBe(0);
  });

  const enclosingWindow = {
    sampleStartedAt: "-271821-04-20T00:00:00.000Z",
    sampleEndedAt: "+275760-09-13T00:00:00.000Z",
  };

  describe.each([
    ["sampleStartedAt", "Sample start"],
    ["sampleEndedAt", "Sample end"],
  ] as const)("%s", (field, label) => {
    it.each([
      ["leading contamination", "x2026-01-01T00:00Z"],
      ["trailing contamination", "2026-01-01T00:00Zx"],
    ])("refuses %s with the grammar error", async (_description, bound) => {
      const store = eligibleStore();
      await expect(
        new AccountModerationService(store).previewCalibrationCohort(moderator(), {
          ...previewInput(),
          ...enclosingWindow,
          [field]: bound,
        }),
      ).rejects.toMatchObject<Partial<ModerationServiceError>>({
        code: "INVALID_INPUT",
        message: `${label} must be an ISO 8601 timestamp with an explicit UTC offset.`,
      });
      expect(store.cohortReadCount).toBe(0);
    });

    it("refuses a real Gregorian date below Date's minimum before any store read", async () => {
      const store = eligibleStore();
      await expect(
        new AccountModerationService(store).previewCalibrationCohort(moderator(), {
          ...previewInput(),
          ...enclosingWindow,
          [field]: "-271821-04-19T00:00:00Z",
        }),
      ).rejects.toMatchObject<Partial<ModerationServiceError>>({
        code: "INVALID_INPUT",
        message: `${label} must be a valid timestamp.`,
      });
      expect(store.cohortReadCount).toBe(0);
    });

    // After a pattern match, `new Date` rolls these days into the following month.
    // Calendar failures here get the valid-timestamp message; a month of 00 or day of 32
    // fails the pattern earlier and gets the explicit-offset message instead.
    it.each([
      ["a day past the end of February", "2026-02-31T00:00:00Z"],
      ["a leap day in a common year", "2026-02-29T00:00:00Z"],
      ["a day past the end of April", "2026-04-31T00:00:00Z"],
      ["a leap day in year -1", "-000001-02-29T00:00:00Z"],
      ["a leap day in year -100", "-000100-02-29T00:00:00Z"],
    ] as const)("refuses %s even though its shape is well formed", async (_label, bound) => {
      const store = eligibleStore();

      await expect(
        new AccountModerationService(store).previewCalibrationCohort(moderator(), {
          ...previewInput(),
          ...enclosingWindow,
          [field]: bound,
        }),
      ).rejects.toMatchObject<Partial<ModerationServiceError>>({
        code: "INVALID_INPUT",
        message: `${label} must be a valid timestamp.`,
      });
      expect(store.cohortReadCount).toBe(0);
    });

    it.each([
      ["a lowercase UTC designator", "2026-01-01T00:00:00.000z", "2026-01-01T00:00:00.000Z"],
      ["a long fraction", "2026-01-01T00:00:00.123456789123456789Z", "2026-01-01T00:00:00.123Z"],
      ["a positive expanded year", "+010000-01-01T04:59:00.000Z", "+010000-01-01T04:59:00.000Z"],
      ["a negative expanded year", "-000001-01-01T00:00:00.000Z", "-000001-01-01T00:00:00.000Z"],
      ["a minute-precision UTC designator", "2026-01-01T00:00Z", "2026-01-01T00:00:00.000Z"],
      ["a second-precision UTC designator", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00.000Z"],
      ["a millisecond-precision UTC designator", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"],
      ["a positive numeric offset", "2026-01-01T02:00:00+02:00", "2026-01-01T00:00:00.000Z"],
      ["a negative numeric offset", "2025-12-31T19:00:00-05:00", "2026-01-01T00:00:00.000Z"],
      ["a negative zero offset", "2026-01-01T00:00-00:00", "2026-01-01T00:00:00.000Z"],
      ["a leap day in a leap year", "2024-02-29T00:00:00Z", "2024-02-29T00:00:00.000Z"],
      ["a leap day in year 0", "0000-02-29T00:00:00Z", "0000-02-29T00:00:00.000Z"],
      ["a leap day in year -400", "-000400-02-29T00:00:00Z", "-000400-02-29T00:00:00.000Z"],
      ["February's last day in year -1", "-000001-02-28T00:00:00Z", "-000001-02-28T00:00:00.000Z"],
      ["February's last day in year -100", "-000100-02-28T00:00:00Z", "-000100-02-28T00:00:00.000Z"],
      // RFC 3339 allows one or more fractional digits. Date truncates below milliseconds.
      ["a single fractional digit", "2026-01-01T00:00:00.5Z", "2026-01-01T00:00:00.500Z"],
      ["microsecond precision", "2026-01-01T00:00:00.123456Z", "2026-01-01T00:00:00.123Z"],
      ["nanosecond precision", "2026-01-01T00:00:00.123456789Z", "2026-01-01T00:00:00.123Z"],
      ["a fractional second on an offset-bearing bound", "2026-01-01T02:00:00.5+02:00", "2026-01-01T00:00:00.500Z"],
    ] as const)("accepts %s and stores the instant it names", async (_label, bound, instant) => {
      const store = eligibleStore();

      const preview = await new AccountModerationService(store).previewCalibrationCohort(moderator(), {
        ...previewInput(),
        ...enclosingWindow,
        [field]: bound,
      });

      expect(preview[field]).toBe(instant);
      expect(store.lastCohortInput?.[field]).toBe(instant);
    });

    it("refuses a negative-zero expanded year before serializing an invalid Date", async () => {
      const store = eligibleStore();

      await expect(
        new AccountModerationService(store).previewCalibrationCohort(moderator(), {
          ...previewInput(),
          ...enclosingWindow,
          [field]: "-000000-01-01T00:00:00.000Z",
        }),
      ).rejects.toMatchObject<Partial<ModerationServiceError>>({
        code: "INVALID_INPUT",
        message: `${label} must be a valid timestamp.`,
      });
      expect(store.cohortReadCount).toBe(0);
    });

    // The grammar, Gregorian arithmetic, offset-bearing Date parsing and toISOString
    // have no ambient-zone dependence. A timezone loop would test no remaining behavior.
    it.each(["0001-01-01T00:00:00.000Z", "0099-01-01T00:00:00.000Z"])(
      "accepts the low four-digit year in %s",
      async (bound) => {
        const store = eligibleStore();
        const preview = await new AccountModerationService(store).previewCalibrationCohort(moderator(), {
          ...previewInput(),
          ...enclosingWindow,
          [field]: bound,
        });

        expect(preview[field]).toBe(bound);
        expect(store.lastCohortInput?.[field]).toBe(bound);
      },
    );

    it.each([
      "2026-01-01T00:00Z",
      "2026-01-01T00:00:00Z",
      "2026-01-01T00:00:00.000z",
      "2026-01-01T02:00:00+02:00",
      "2026-01-01T00:00:00.5Z",
      "2026-01-01T00:00:00.123456789123456789Z",
      "0001-01-01T00:00:00.000Z",
      "0099-01-01T00:00:00.000Z",
      "9999-12-31T23:59:00-05:00",
      "+010000-01-01T04:59:00.000Z",
      "-000001-01-01T00:00:00.000Z",
    ])("normalizes its own output for %s", async (bound) => {
      const service = new AccountModerationService(eligibleStore());
      const normalize = async (value: string) => {
        const preview = await service.previewCalibrationCohort(moderator(), {
          ...previewInput(),
          ...enclosingWindow,
          [field]: value,
        });
        return preview[field];
      };

      const normalized = await normalize(bound);
      expect(await normalize(normalized)).toBe(normalized);
    });
  });

  it.each([
    ["sampleStartedAt", "-271821-04-19T23:00:00-01:00", "-271821-04-20T00:00:00.000Z"],
    ["sampleStartedAt", "-271821-04-20T00:00:00.000Z", "-271821-04-20T00:00:00.000Z"],
    ["sampleEndedAt", "+275760-09-13T00:00:00.000Z", "+275760-09-13T00:00:00.000Z"],
  ] as const)("round-trips the Date limit in %s: %s", async (field, bound, instant) => {
    const store = eligibleStore();
    const service = new AccountModerationService(store);
    const preview = await service.previewCalibrationCohort(moderator(), {
      ...previewInput(),
      ...enclosingWindow,
      [field]: bound,
    });
    expect(preview[field]).toBe(instant);
    expect(store.lastCohortInput?.[field]).toBe(instant);

    const repeated = await service.previewCalibrationCohort(moderator(), {
      ...previewInput(),
      ...enclosingWindow,
      [field]: preview[field],
    });
    expect(repeated[field]).toBe(instant);
    expect(store.lastCohortInput?.[field]).toBe(instant);
  });

  // No representable instant precedes the minimum or follows the maximum. In these
  // positions normalization must succeed and leave refusal to the window-ordering rule.
  it.each([
    ["sampleEndedAt", "-271821-04-19T23:00:00-01:00"],
    ["sampleEndedAt", "-271821-04-20T00:00:00.000Z"],
    ["sampleStartedAt", "+275760-09-13T00:00:00.000Z"],
  ] as const)("normalizes the Date limit before checking window order in %s: %s", async (field, bound) => {
    const store = eligibleStore();
    await expect(
      new AccountModerationService(store).previewCalibrationCohort(moderator(), {
        ...previewInput(),
        ...enclosingWindow,
        [field]: bound,
      }),
    ).rejects.toMatchObject<Partial<ModerationServiceError>>({
      code: "INVALID_INPUT",
      message: "The sample end must be after the sample start.",
    });
    expect(store.cohortReadCount).toBe(0);
  });
});

describe("recalibration credit adjustments", () => {
  describe("previewRecalibration", () => {
    it("composes the store's preview and the account's adjustments into the moderator's figure", async () => {
      const creditStore = new TestRecalibrationCreditStore({
        previewResult: { kind: "ok", value: substantiatedPreview() },
        adjustments: [appliedAdjustment()],
      });
      const service = new AccountModerationService(eligibleStore(), creditStore);

      const preview = await service.previewRecalibration(moderator(), "  target-account  ");

      expect(preview).toEqual({
        audit: { id: "audit-1", decidedAt: "2026-02-02T00:00:00.000Z" },
        actionability: { actionable: true, reason: "SELF_WORK_UNDERCREDITED_OUTSIDERS" },
        totals: { selfSum: 20, selfCount: 10, outSum: 10, outCount: 10 },
        figure: { gapPerPair: 1, pairCount: 10, totalAmount: 10 },
        lines: [{ settlementId: "settlement-1", creditorId: "creditor-1", amount: 10 }],
        adjustments: [appliedAdjustment()],
      });
      expect(creditStore.lastPreviewTarget).toBe("target-account");
      expect(creditStore.listCallCount).toBe(1);
    });

    // The trigger failing is not a refusal to read: the moderator is shown the
    // honest non-actionable figure — no figure, and the reason there is none.
    it("passes a non-actionable stored comparison through as a figure with no action", async () => {
      const creditStore = new TestRecalibrationCreditStore({
        previewResult: {
          kind: "ok",
          value: substantiatedPreview({
            actionability: { actionable: false, reason: "NO_POSITIVE_CALIBRATION_GAP" },
            figure: null,
            lines: [],
          }),
        },
      });
      const service = new AccountModerationService(eligibleStore(), creditStore);

      const preview = await service.previewRecalibration(moderator(), "target-account");

      expect(preview.actionability).toEqual({ actionable: false, reason: "NO_POSITIVE_CALIBRATION_GAP" });
      expect(preview.figure).toBeNull();
      expect(preview.lines).toEqual([]);
    });

    it("reports an account whose substantiated audit is missing", async () => {
      const creditStore = new TestRecalibrationCreditStore({ previewResult: { kind: "not_found" } });
      const service = new AccountModerationService(eligibleStore(), creditStore);

      await expect(
        service.previewRecalibration(moderator(), "target-account"),
      ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "NOT_FOUND" });
      expect(creditStore.listCallCount).toBe(0);
    });

    it("refuses a preview whose stored evidence no longer matches the live records", async () => {
      const creditStore = new TestRecalibrationCreditStore({
        previewResult: {
          kind: "conflict",
          detail: {
            cause: "SNAPSHOT_DRIFT",
            description: "The settlement for the stored contribution (repository 1, issue 2, pull request 3) is no longer SETTLED.",
          },
        },
      });
      const service = new AccountModerationService(eligibleStore(), creditStore);

      await expect(
        service.previewRecalibration(moderator(), "target-account"),
      ).rejects.toMatchObject<Partial<ModerationServiceError>>({
        code: "CONFLICT",
        message:
          "The audit's stored calibration evidence no longer matches the live records: The settlement for the stored contribution (repository 1, issue 2, pull request 3) is no longer SETTLED.",
      });
      expect(creditStore.listCallCount).toBe(0);
    });

    it("requires a moderator before reading a credit preview", async () => {
      const creditStore = new TestRecalibrationCreditStore({
        previewResult: { kind: "ok", value: substantiatedPreview() },
      });
      const service = new AccountModerationService(eligibleStore(), creditStore);

      await expect(
        service.previewRecalibration({ id: "member", role: "MEMBER" }, "target-account"),
      ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "FORBIDDEN" });
      expect(creditStore.previewCallCount).toBe(0);
      expect(creditStore.listCallCount).toBe(0);
    });
  });

  describe("applyRecalibrationCreditAdjustment", () => {
    it("applies with the acting moderator, the normalized target and the trimmed reason", async () => {
      const creditStore = new TestRecalibrationCreditStore({
        applyResult: { kind: "ok", value: appliedAdjustment() },
      });
      const service = new AccountModerationService(eligibleStore(), creditStore);

      const applied = await service.applyRecalibrationCreditAdjustment(
        moderator(),
        "  target-account  ",
        "  Compensating the outsider cohort.  ",
        null,
      );

      expect(applied).toEqual(appliedAdjustment());
      expect(creditStore.lastApplyInput).toEqual({
        actorId: "moderator",
        targetAccountId: "target-account",
        reason: "Compensating the outsider cohort.",
        credential: null,
      });
    });

    it("refuses a blank reason before touching the store", async () => {
      const creditStore = new TestRecalibrationCreditStore({});
      const service = new AccountModerationService(eligibleStore(), creditStore);

      await expect(
        service.applyRecalibrationCreditAdjustment(moderator(), "target-account", "   ", null),
      ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "INVALID_INPUT" });
      expect(creditStore.lastApplyInput).toBeUndefined();
    });

    it("refuses a blank target account identifier before touching the store", async () => {
      const creditStore = new TestRecalibrationCreditStore({});
      const service = new AccountModerationService(eligibleStore(), creditStore);

      await expect(
        service.applyRecalibrationCreditAdjustment(moderator(), "   ", "A reason.", null),
      ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "INVALID_INPUT" });
      expect(creditStore.lastApplyInput).toBeUndefined();
    });

    it("reports a target account whose substantiated audit is missing", async () => {
      const creditStore = new TestRecalibrationCreditStore({ applyResult: { kind: "not_found" } });
      const service = new AccountModerationService(eligibleStore(), creditStore);

      await expect(
        service.applyRecalibrationCreditAdjustment(moderator(), "target-account", "A reason.", null),
      ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "NOT_FOUND" });
    });

    it("refuses applying when the stored evidence no longer matches the live records", async () => {
      const creditStore = new TestRecalibrationCreditStore({
        applyResult: {
          kind: "conflict",
          detail: {
            cause: "SNAPSHOT_DRIFT",
            description: "The settlement for the stored contribution (repository 1, issue 2, pull request 3) is no longer SETTLED.",
          },
        },
      });
      const service = new AccountModerationService(eligibleStore(), creditStore);

      await expect(
        service.applyRecalibrationCreditAdjustment(moderator(), "target-account", "A reason.", null),
      ).rejects.toMatchObject<Partial<ModerationServiceError>>({
        code: "CONFLICT",
        message:
          "The audit's stored calibration evidence no longer matches the live records: The settlement for the stored contribution (repository 1, issue 2, pull request 3) is no longer SETTLED.",
      });
    });

    it("refuses a second apply for the same audit", async () => {
      const creditStore = new TestRecalibrationCreditStore({
        applyResult: { kind: "conflict", detail: { cause: "ALREADY_APPLIED" } },
      });
      const service = new AccountModerationService(eligibleStore(), creditStore);

      await expect(
        service.applyRecalibrationCreditAdjustment(moderator(), "target-account", "A reason.", null),
      ).rejects.toMatchObject<Partial<ModerationServiceError>>({
        code: "CONFLICT",
        message: "This audit already carries an applied credit adjustment.",
      });
    });

    // A failed trigger is a caller error, not a store conflict: the moderator
    // asked for an action the audit's own comparison does not support (422).
    it("refuses applying when the audit's calibration gap does not support compensation", async () => {
      const creditStore = new TestRecalibrationCreditStore({
        applyResult: {
          kind: "not_actionable",
          actionability: { actionable: false, reason: "NO_POSITIVE_CALIBRATION_GAP" },
        },
      });
      const service = new AccountModerationService(eligibleStore(), creditStore);

      await expect(
        service.applyRecalibrationCreditAdjustment(moderator(), "target-account", "A reason.", null),
      ).rejects.toMatchObject<Partial<ModerationServiceError>>({
        code: "INVALID_INPUT",
        message: "The audit's calibration gap does not support a compensating adjustment.",
      });
    });

    it("requires a moderator before applying an adjustment", async () => {
      const creditStore = new TestRecalibrationCreditStore({
        applyResult: { kind: "ok", value: appliedAdjustment() },
      });
      const service = new AccountModerationService(eligibleStore(), creditStore);

      await expect(
        service.applyRecalibrationCreditAdjustment({ id: "member", role: "MEMBER" }, "target-account", "A reason.", null),
      ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "FORBIDDEN" });
      expect(creditStore.lastApplyInput).toBeUndefined();
    });
  });

  describe("reverseModerationCreditAdjustment", () => {
    it("reverses with the acting moderator, the normalized adjustment id and the trimmed reason", async () => {
      const reversal = appliedAdjustment({
        id: "reversal-1",
        reversalOf: "adjustment-1",
        lines: [{ settlementId: "settlement-1", creditorId: "creditor-1", amount: -10 }],
      });
      const creditStore = new TestRecalibrationCreditStore({
        reverseResult: { kind: "ok", value: reversal },
      });
      const service = new AccountModerationService(eligibleStore(), creditStore);

      const reversed = await service.reverseModerationCreditAdjustment(
        moderator(),
        "  adjustment-1  ",
        "  The adjustment compensated the wrong cohort.  ",
        null,
      );

      expect(reversed).toEqual(reversal);
      expect(creditStore.lastReverseInput).toEqual({
        actorId: "moderator",
        adjustmentId: "adjustment-1",
        reason: "The adjustment compensated the wrong cohort.",
        credential: null,
      });
    });

    it("refuses a blank reason before touching the store", async () => {
      const creditStore = new TestRecalibrationCreditStore({});
      const service = new AccountModerationService(eligibleStore(), creditStore);

      await expect(
        service.reverseModerationCreditAdjustment(moderator(), "adjustment-1", "   ", null),
      ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "INVALID_INPUT" });
      expect(creditStore.lastReverseInput).toBeUndefined();
    });

    it("refuses a blank adjustment identifier before touching the store", async () => {
      const creditStore = new TestRecalibrationCreditStore({});
      const service = new AccountModerationService(eligibleStore(), creditStore);

      await expect(
        service.reverseModerationCreditAdjustment(moderator(), "   ", "A reason.", null),
      ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "INVALID_INPUT" });
      expect(creditStore.lastReverseInput).toBeUndefined();
    });

    it("reports an adjustment the store cannot find", async () => {
      const creditStore = new TestRecalibrationCreditStore({ reverseResult: { kind: "not_found" } });
      const service = new AccountModerationService(eligibleStore(), creditStore);

      await expect(
        service.reverseModerationCreditAdjustment(moderator(), "adjustment-1", "A reason.", null),
      ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "NOT_FOUND" });
    });

    it("refuses a second reversal of the same adjustment", async () => {
      const creditStore = new TestRecalibrationCreditStore({
        reverseResult: { kind: "conflict", detail: { cause: "ALREADY_REVERSED" } },
      });
      const service = new AccountModerationService(eligibleStore(), creditStore);

      await expect(
        service.reverseModerationCreditAdjustment(moderator(), "adjustment-1", "A reason.", null),
      ).rejects.toMatchObject<Partial<ModerationServiceError>>({
        code: "CONFLICT",
        message: "This credit adjustment has already been reversed.",
      });
    });

    it("requires a moderator before reversing an adjustment", async () => {
      const creditStore = new TestRecalibrationCreditStore({
        reverseResult: { kind: "ok", value: appliedAdjustment() },
      });
      const service = new AccountModerationService(eligibleStore(), creditStore);

      await expect(
        service.reverseModerationCreditAdjustment({ id: "member", role: "MEMBER" }, "adjustment-1", "A reason.", null),
      ).rejects.toMatchObject<Partial<ModerationServiceError>>({ code: "FORBIDDEN" });
      expect(creditStore.lastReverseInput).toBeUndefined();
    });
  });

  // The credit store is an optional constructor argument, so a missing one is
  // invisible until one of these methods runs. It is a server construction bug,
  // not client input: a plain Error that names the dependency, never a
  // ModerationServiceError an API layer would map onto a client-facing code.
  describe("without a constructed credit store", () => {
    it.each([
      ["previewing", (service: AccountModerationService) => service.previewRecalibration(moderator(), "target-account")],
      [
        "applying",
        (service: AccountModerationService) =>
          service.applyRecalibrationCreditAdjustment(moderator(), "target-account", "A reason.", null),
      ],
      [
        "reversing",
        (service: AccountModerationService) =>
          service.reverseModerationCreditAdjustment(moderator(), "adjustment-1", "A reason.", null),
      ],
    ] as const)("refuses %s as a construction bug rather than a client-facing error", async (_label, call) => {
      const service = new AccountModerationService(eligibleStore());

      const error = await call(service).then(
        () => null,
        (thrown: unknown) => thrown,
      );

      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(ModerationServiceError);
      expect((error as Error).message).toMatch(/credit store/);
    });

    // The guard order is load-bearing: requireModerator, then the credit store
    // check, then normalization. A blank input paired with the missing store
    // must surface the construction bug — not the INVALID_INPUT a
    // normalization-first order would throw, and no store reached at all.
    it.each([
      ["previewing", (service: AccountModerationService) => service.previewRecalibration(moderator(), "   ")],
      [
        "applying",
        (service: AccountModerationService) =>
          service.applyRecalibrationCreditAdjustment(moderator(), "target-account", "   ", null),
      ],
      [
        "reversing",
        (service: AccountModerationService) =>
          service.reverseModerationCreditAdjustment(moderator(), "adjustment-1", "   ", null),
      ],
    ] as const)("refuses %s as a construction bug before normalizing a blank input", async (_label, call) => {
      const store = eligibleStore();
      const service = new AccountModerationService(store);

      const error = await call(service).then(
        () => null,
        (thrown: unknown) => thrown,
      );

      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(ModerationServiceError);
      expect((error as Error).message).toMatch(/credit store/);
      expect(store.cohortReadCount).toBe(0);
    });
  });
});

type LoadedCohortRequest = {
  targetAccountId: string;
  repositoryId: string | null;
  sampleStartedAt: string;
  sampleEndedAt: string;
};

class TestModerationStore implements ModerationStore {
  public cohortReadCount = 0;
  public settlementMutationCount = 0;
  public ledgerMutationCount = 0;
  public lastOpenInput: OpenAccountAuditStoreInput | undefined;
  public lastCitedOpenInput: OpenCitedAccountAuditStoreInput | undefined;
  public lastDismissInput: { actorId: string; auditId: string; reason: string; credential: RouteCredentialReference | null } | undefined;
  public lastSubstantiateInput: { actorId: string; auditId: string; reason: string; credential: RouteCredentialReference | null } | undefined;
  public lastCloseInput: { actorId: string; targetAccountId: string; plan: string; credential: RouteCredentialReference | null } | undefined;
  public lastReverseInput: { actorId: string; targetAccountId: string; reason: string; credential: RouteCredentialReference | null } | undefined;
  public lastOwnerSanctionInput: OwnerSanctionStoreInput | undefined;
  public lastModeratorRoleInput: { actorId: string; targetAccountId: string; moderator: boolean; credential: RouteCredentialReference | null } | undefined;
  public lastCohortInput: LoadedCohortRequest | undefined;

  private readonly options: {
    selfWorkPairs: CalibrationPair[];
    outsiderSettlementPairs: CalibrationPair[];
    missingAccount?: boolean;
    openResult?: ModerationStoreResult<AccountAudit>;
    dismissResult?: ModerationStoreResult<AccountAudit>;
    substantiateResult?: ModerationStoreResult<AccountAudit>;
    closeResult?: ModerationStoreResult<{
      targetAccountId: string;
      priorState: "RECALIBRATING";
      targetState: "ACTIVE";
      confirmedPatternCount: number;
      reactivatedRepositoryCount: number;
    }>;
    reverseResult?: ModerationStoreResult<{
      targetAccountId: string;
      priorState: "BANNED";
      targetState: "ACTIVE";
      confirmedPatternCount: number;
      reactivatedRepositories: readonly string[];
    }>;
    ownerSanctionResult?: ModerationStoreResult<OwnerSanction>;
  };
  public constructor(options: TestModerationStore["options"]) { this.options = options; }

  public async loadCalibrationCohort(input: LoadedCohortRequest): Promise<LoadedCalibrationCohort | null> {
    this.cohortReadCount += 1;
    this.lastCohortInput = input;
    if (this.options.missingAccount === true) {
      return null;
    }
    return {
      selfWorkPairs: this.options.selfWorkPairs,
      outsiderSettlementPairs: this.options.outsiderSettlementPairs,
    };
  }

  public async openAccountAudit(input: OpenAccountAuditStoreInput): Promise<ModerationStoreResult<AccountAudit>> {
    this.lastOpenInput = input;
    return this.options.openResult ?? {
      kind: "ok",
      value: accountAudit({ cohort: input.cohort, repositoryId: input.repositoryId }),
    };
  }

  public async openCitedAccountAudit(input: OpenCitedAccountAuditStoreInput): Promise<ModerationStoreResult<AccountAudit>> {
    this.lastCitedOpenInput = input;
    return { kind: "ok", value: accountAudit({ cohort: null, citedRecords: input.citedRecords }) };
  }

  public async dismissAccountAudit(input: {
    actorId: string;
    auditId: string;
    reason: string;
    credential: RouteCredentialReference | null;
  }): Promise<ModerationStoreResult<AccountAudit>> {
    this.lastDismissInput = input;
    return this.options.dismissResult ?? { kind: "not_found" };
  }

  public async substantiateAccountAudit(input: {
    actorId: string;
    auditId: string;
    reason: string;
    credential: RouteCredentialReference | null;
  }): Promise<ModerationStoreResult<AccountAudit>> {
    this.lastSubstantiateInput = input;
    return this.options.substantiateResult ?? { kind: "not_found" };
  }

  public async closeRecalibration(input: {
    actorId: string;
    targetAccountId: string;
    plan: string;
    credential: RouteCredentialReference | null;
  }): Promise<ModerationStoreResult<{
    targetAccountId: string;
    priorState: "RECALIBRATING";
    targetState: "ACTIVE";
    confirmedPatternCount: number;
    reactivatedRepositoryCount: number;
  }>> {
    this.lastCloseInput = input;
    return this.options.closeResult ?? { kind: "not_found" };
  }

  public async reverseBan(input: {
    actorId: string;
    targetAccountId: string;
    reason: string;
    credential: RouteCredentialReference | null;
  }): Promise<ModerationStoreResult<{
    targetAccountId: string;
    priorState: "BANNED";
    targetState: "ACTIVE";
    confirmedPatternCount: number;
    reactivatedRepositories: readonly string[];
  }>> {
    this.lastReverseInput = input;
    return this.options.reverseResult ?? { kind: "not_found" };
  }

  public async applyOwnerSanction(input: OwnerSanctionStoreInput): Promise<ModerationStoreResult<OwnerSanction>> {
    this.lastOwnerSanctionInput = input;
    return this.options.ownerSanctionResult ?? { kind: "not_found" };
  }

  public async listModerators() {
    return [];
  }

  public async setModeratorRole(input: {
    actorId: string;
    targetAccountId: string;
    moderator: boolean;
    credential: RouteCredentialReference | null;
  }): Promise<ModerationStoreResult<never>> {
    this.lastModeratorRoleInput = input;
    return { kind: "not_found" };
  }
}

/** A store with cohorts large enough to open an audit, so a refusal is the window's doing. */
function eligibleStore(): TestModerationStore {
  return new TestModerationStore({
    selfWorkPairs: calibrationPairs(MINIMUM_CALIBRATION_SAMPLE_SIZE, 10_000),
    outsiderSettlementPairs: calibrationPairs(MINIMUM_CALIBRATION_SAMPLE_SIZE, 20_000),
  });
}

type CreditStoreOptions = {
  previewResult?: RecalibrationPreviewResult;
  applyResult?: CreditAdjustmentResult;
  reverseResult?: CreditAdjustmentResult;
  adjustments?: CreditAdjustmentRecord[];
};

class TestRecalibrationCreditStore implements RecalibrationCreditStore {
  public previewCallCount = 0;
  public listCallCount = 0;
  public lastPreviewTarget: string | undefined;
  public lastApplyInput: { actorId: string; targetAccountId: string; reason: string; credential: RouteCredentialReference | null } | undefined;
  public lastReverseInput: { actorId: string; adjustmentId: string; reason: string; credential: RouteCredentialReference | null } | undefined;

  private readonly options: CreditStoreOptions;
  public constructor(options: CreditStoreOptions = {}) { this.options = options; }

  public async loadRecalibrationPreview(targetAccountId: string): Promise<RecalibrationPreviewResult> {
    this.previewCallCount += 1;
    this.lastPreviewTarget = targetAccountId;
    return this.options.previewResult ?? { kind: "not_found" };
  }

  public async applyRecalibrationCreditAdjustment(input: {
    actorId: string;
    targetAccountId: string;
    reason: string;
    credential: RouteCredentialReference | null;
  }): Promise<CreditAdjustmentResult> {
    this.lastApplyInput = input;
    return this.options.applyResult ?? { kind: "not_found" };
  }

  public async reverseModerationCreditAdjustment(input: {
    actorId: string;
    adjustmentId: string;
    reason: string;
    credential: RouteCredentialReference | null;
  }): Promise<CreditAdjustmentResult> {
    this.lastReverseInput = input;
    return this.options.reverseResult ?? { kind: "not_found" };
  }

  public async listCreditAdjustments(): Promise<CreditAdjustmentRecord[]> {
    this.listCallCount += 1;
    return this.options.adjustments ?? [];
  }
}

/** An actionable store preview: a positive gap of one point per pair over ten outsider pairs. */
function substantiatedPreview(overrides: Partial<RecalibrationPreview> = {}): RecalibrationPreview {
  return {
    audit: { id: "audit-1", decidedAt: "2026-02-02T00:00:00.000Z" },
    snapshot: emptyCohort(),
    actionability: { actionable: true, reason: "SELF_WORK_UNDERCREDITED_OUTSIDERS" },
    totals: { selfSum: 20, selfCount: 10, outSum: 10, outCount: 10 },
    figure: { gapPerPair: 1, pairCount: 10, totalAmount: 10 },
    lines: [{ settlementId: "settlement-1", creditorId: "creditor-1", amount: 10 }],
    ...overrides,
  };
}

function appliedAdjustment(overrides: Partial<CreditAdjustmentRecord> = {}): CreditAdjustmentRecord {
  return {
    id: "adjustment-1",
    moderationEventId: "event-1",
    calibrationAuditId: "audit-1",
    targetAccountId: "target-account",
    gapPerPair: 1,
    pairCount: 10,
    totalAmount: 10,
    reversalOf: null,
    reason: "Compensating the outsider cohort.",
    createdAt: "2026-09-09T00:00:00.000Z",
    lines: [{ settlementId: "settlement-1", creditorId: "creditor-1", amount: 10 }],
    ...overrides,
  };
}

function moderator() {
  return { id: "moderator", role: "MODERATOR" as const };
}

function previewInput() {
  return {
    targetAccountId: "target-account",
    repositoryId: "repository-scope",
    sampleStartedAt: "2026-01-01T00:00:00.000Z",
    sampleEndedAt: "2026-02-01T00:00:00.000Z",
  };
}

function openAuditInput() {
  return {
    targetAccountId: "target-account",
    sampleStartedAt: "2026-01-01T00:00:00.000Z",
    sampleEndedAt: "2026-02-01T00:00:00.000Z",
    reason: "A moderator identified a sustained account-level pattern.",
  };
}

function calibrationPairs(count: number, offset: number): CalibrationPair[] {
  return Array.from({ length: count }, (_, index) => ({
    githubRepositoryId: 700 + index,
    githubIssueId: offset + index,
    githubPullRequestId: offset + 1_000 + index,
    mergedAt: new Date(Date.UTC(2026, 0, 1 + index)).toISOString(),
    proofSha256: (offset + index).toString(16).padStart(64, "0"),
    offeredDifficulty: 4,
    settledDifficulty: 5,
  }));
}

function accountAudit(overrides: Partial<AccountAudit> = {}): AccountAudit {
  return {
    id: "audit-1",
    targetAccountId: "target-account",
    repositoryId: null,
    state: "OPEN",
    priorState: "ACTIVE",
    targetState: "UNDER_AUDIT",
    confirmedPatternCount: 0,
    cohort: emptyCohort(),
    citedRecords: null,
    ...overrides,
  };
}

function emptyCohort(): CalibrationCohortSnapshot {
  return {
    targetAccountId: "target-account",
    repositoryId: null,
    sampleStartedAt: "2026-01-01T00:00:00.000Z",
    sampleEndedAt: "2026-02-01T00:00:00.000Z",
    selfWorkPairs: [],
    outsiderSettlementPairs: [],
    comparison: {
      selfWork: { count: 0, meanDelta: 0, medianDelta: 0 },
      outsider: { count: 0, meanDelta: 0, medianDelta: 0 },
      differenceBetweenMeans: null,
    },
  };
}
