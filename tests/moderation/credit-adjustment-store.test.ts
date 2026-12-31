import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { JSONValue, Sql } from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { runMigrations } from "../../scripts/migrate";
import {
  compareCalibration,
  type CalibrationComparison,
  type CalibrationPair,
} from "@/lib/calibration/statistics";
import { getDashboard } from "@/lib/dashboard/queries";
import { closeSql, getSql } from "@/lib/db/client";
import type { OpenAccountAuditStoreInput } from "@/lib/moderation/service";
import { PostgresClosedPrDisputeStore } from "@/lib/moderation/closed-pr-dispute-store";
import { PostgresModerationStore } from "@/lib/moderation/postgres-store";
import {
  PostgresRecalibrationCreditStore,
  type CreditAdjustmentLineRecord,
} from "@/lib/moderation/credit-adjustment-store";
import { PostgresSanctionContestStore } from "@/lib/moderation/sanction-contest-store";
import { parseStoredSnapshot } from "@/lib/moderation/snapshot";
import { PostgresTeamStore } from "@/lib/teams/store";
import { validDifficultyScheme } from "../support/difficulty-scheme";
import { startPostgresContainer } from "../support/postgres-container";
import { finishedUnblocked, holding } from "../support/team-fixtures";

let container: StartedTestContainer | undefined;
let sql: Sql;
let externalId = 77_300_000;
const originalDatabaseUrl = process.env.OVERFLOW_DATABASE_URL;

const SAMPLE_STARTED_AT = "2020-01-01T00:00:00.000Z";
const SAMPLE_ENDED_AT = "2030-01-01T00:00:00.000Z";
// The proof the fold stores for a pull request whose diff GitHub refused.
const EMPTY_DIFF_PROOF = createHash("sha256").update("").digest("hex");

function nextExternalId(): number {
  externalId += 1;
  return externalId;
}

describe("PostgreSQL recalibration credit adjustments", () => {
  beforeAll(async () => {
    const started = await startPostgresContainer({
      database: "credit_adjustment_store_test",
      user: "credit_adjustment_store_test",
      password: "credit_adjustment_store_test",
    });
    container = started.container;
    process.env.OVERFLOW_DATABASE_URL = started.databaseUrl;
    sql = getSql();
    await runMigrations();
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

  // The first side stops at its insert into the held table; the second stops there too, or waits for the first.
  it.each([
    ["a granted contest and a second filing", "moderation_events", "invalid_state", () => contestAgainstFiling("GRANTED")],
    ["a denied contest and a second filing", "moderation_events", "ok", () => contestAgainstFiling("DENIED")],
    ["two audits by each other's target", "calibration_audits", "ok", async () => {
      const [one, two, cited] = [await insertUser("MODERATOR"), await insertUser("MODERATOR"), await seedActionableCohort()];
      const open = (actorId: string, targetAccountId: string) => () => new PostgresModerationStore(sql).openCitedAccountAudit({
        actorId, targetAccountId, reason: "Cited.", citedRecords: [{ kind: "settlement", id: cited.outsiderPairs[0]!.settlementId }], credential: null });
      return [open(one, two), open(two, one)];
    }],
    ["two adjustments crediting each other's target", "moderation_events", "ok", async () => {
      const cohorts = await mutualCohorts();
      return cohorts.map((cohort) => () => new PostgresRecalibrationCreditStore(sql).applyRecalibrationCreditAdjustment(adjustmentOf(cohort)));
    }],
    ["two reversals debiting each other's target", "moderation_events", "ok", async () => {
      const store = new PostgresRecalibrationCreditStore(sql);
      return Promise.all((await mutualCohorts()).map(async (cohort) => {
        const applied = await store.applyRecalibrationCreditAdjustment(adjustmentOf(cohort));
        expectOk(applied);
        return () => store.reverseModerationCreditAdjustment({ ...adjustmentOf(cohort), adjustmentId: applied.value.id });
      }));
    }],
    ["two dispute decisions by each other's contributor", "closed_pr_dispute_requests", "ok", async () => {
      const [one, two, { outsiderPairs }] = [await insertUser("MODERATOR"), await insertUser("MODERATOR"), await seedActionableCohort()];
      return Promise.all([disputeDenial(one, two, outsiderPairs[0]!), disputeDenial(two, one, outsiderPairs[1]!)]);
    }],
  ] as [string, string, string, () => Promise<(() => Promise<{ kind: string }>)[]>][])("lets %s finish beside each other", async (_label, table, kind, arrange) => {
    const [first, second] = await arrange();
    const release = await holding(sql, (tx) => tx`lock table ${tx(table)} in share mode`);
    const one = first!();
    expect(await finishedUnblocked(sql, one, 1)).toBe(false);
    const two = second!();
    expect(await finishedUnblocked(sql, two)).toBe(false);
    await release();
    await expect(Promise.all([one, two])).resolves.toMatchObject([{ kind: "ok" }, { kind }]);
  });

  it("keeps an adjustment and its reversal from a moderator it debits or credits while another can decide", async () => {
    const [cohort, store] = [await seedActionableCohort(), new PostgresRecalibrationCreditStore(sql)];
    await openSubstantiatedAudit(cohort);
    const applied = await store.applyRecalibrationCreditAdjustment(adjustmentOf(cohort));
    expectOk(applied);
    for (const actorId of [cohort.targetId, applied.value.lines[0]!.creditorId]) {
      await sql`update users set role = 'MODERATOR' where id = ${actorId}`;
      const reversal = { ...adjustmentOf(cohort), actorId, adjustmentId: applied.value.id };
      await expect(store.reverseModerationCreditAdjustment(reversal)).resolves.toEqual({ kind: "forbidden" });
    }
  });

  // Every event written holds BANNED on both sides, the second ban's included; `laterBans` holds the reasons of the bans among them.
  it.each([
    ["a contest filed and denied", 2, [], async ({ targetId }, banId) => {
      const contests = new PostgresSanctionContestStore(sql);
      const filed = await contests.fileSanctionContest({ accountId: targetId, sanctionEventId: banId, reason: "Contested." });
      expectOk(filed);
      return contests.decideSanctionContest({
        requestId: filed.value.id, moderatorAccountId: await insertUser("MODERATOR"), decision: "DENIED", decidedReason: "Denied." });
    }],
    ["a denied dispute", 1, [], async ({ targetId, moderatorId, outsiderPairs }) => (await disputeDenial(targetId, moderatorId, outsiderPairs[0]!))()],
    ["an audit still open", 1, [], openCitedAudit],
    ["a dismissed audit", 2, [], async (cohort) => new PostgresModerationStore(sql).dismissAccountAudit({
      actorId: cohort.moderatorId, auditId: await openCitedAudit(cohort), reason: "Dismissed.", credential: null })],
    ["an adjustment applied and reversed", 2, [], async (cohort) => {
      const store = new PostgresRecalibrationCreditStore(sql);
      const applied = await store.applyRecalibrationCreditAdjustment(adjustmentOf(cohort));
      expectOk(applied);
      return store.reverseModerationCreditAdjustment({ ...adjustmentOf(cohort), adjustmentId: applied.value.id });
    }],
    ["a second ban", 2, ["Confirmed."], substantiateCitedAudit],
  ] as [string, number, string[], (cohort: CohortFixture, banId: string) => Promise<unknown>][])("offers and accepts for contest only a banned account's bans beside %s", async (_label, written, laterBans, write) => {
    const [cohort, contests] = [await seedActionableCohort(), new PostgresSanctionContestStore(sql)];
    await sql`update users set confirmed_miscalibration_count = 2 where id = ${cohort.targetId}`;
    const auditId = await openSubstantiatedAudit(cohort);
    const [ban] = await sql`select id from moderation_events where audit_id = ${auditId} and new_state = 'BANNED'`;
    await write(cohort, ban.id);

    const events = await sql`select id, reason from moderation_events where target_user_id = ${cohort.targetId} and new_state = 'BANNED'`;
    expect(events).toHaveLength(written + 1);
    const bans = [...laterBans, "Independent review confirms the account-level pattern."];
    expect((await contests.listFileableSanctions(cohort.targetId)).map(({ reason }) => reason)).toEqual(bans);
    for (const { id, reason } of events) {
      await expect(contests.fileSanctionContest({ accountId: cohort.targetId, sanctionEventId: id, reason: "Contested again." }))
        .resolves.toMatchObject({ kind: bans.includes(reason) ? "ok" : "invalid_state" });
    }
  });

  it("previews no figure when the account has no substantiated audit", async () => {
    const store = new PostgresRecalibrationCreditStore(sql);
    const targetId = await insertUser();

    await expect(store.loadRecalibrationPreview(targetId)).resolves.toEqual({ kind: "not_found" });
    await expect(store.loadRecalibrationPreview(randomUUID())).resolves.toEqual({ kind: "not_found" });
    await expect(store.listCreditAdjustments(targetId)).resolves.toEqual([]);
    // An audit substantiated on cited records carries no cohort to compute a figure from.
    const cited = await seedActionableCohort();
    await substantiateCitedAudit(cited);
    await expect(store.loadRecalibrationPreview(cited.targetId)).resolves.toEqual({ kind: "not_found" });
    await expect(store.applyRecalibrationCreditAdjustment({
      actorId: cited.moderatorId, targetAccountId: cited.targetId, reason: "No cohort stands behind it.", credential: null,
    })).resolves.toEqual({ kind: "not_found" });
  });

  it("previews the stored-snapshot figure with per-creditor lines from resolved pairs", async () => {
    const store = new PostgresRecalibrationCreditStore(sql);
    const fixture = await seedActionableCohort();
    const auditId = await openSubstantiatedAudit(fixture);

    const preview = await store.loadRecalibrationPreview(fixture.targetId);
    expectOk(preview);

    expect(preview.value.audit).toEqual({ id: auditId, decidedAt: expect.any(String) });
    expect(preview.value.snapshot.targetAccountId).toBe(fixture.targetId);
    expect(preview.value.snapshot.selfWorkPairs).toHaveLength(10);
    expect(preview.value.snapshot.outsiderSettlementPairs).toHaveLength(10);
    expect(preview.value.actionability).toEqual({ actionable: true, reason: "SELF_WORK_UNDERCREDITED_OUTSIDERS" });
    expect(preview.value.totals).toEqual({ selfSum: 10, selfCount: 10, outSum: 0, outCount: 10 });
    expect(preview.value.figure).toEqual({ gapPerPair: 1, pairCount: 10, totalAmount: 10 });
    expect(preview.value.lines).toHaveLength(10);
    expect(sumLinesFor(preview.value.lines, fixture.creditorAId)).toBe(6);
    expect(sumLinesFor(preview.value.lines, fixture.creditorBId)).toBe(4);
  });

  it("applies the adjustment: creditors credited, sponsor debited, one action event", async () => {
    const store = new PostgresRecalibrationCreditStore(sql);
    const fixture = await seedActionableCohort();
    const auditId = await openSubstantiatedAudit(fixture);
    const accountIds = [fixture.targetId, fixture.creditorAId, fixture.creditorBId];

    const ledgerBefore = await readLedgerSums(accountIds);
    const result = await store.applyRecalibrationCreditAdjustment({
      actorId: fixture.moderatorId, targetAccountId: fixture.targetId,
      reason: "The stored cohort undercredited outsiders by one point per pair.", credential: null,
    });
    expectOk(result);

    expect(result.value).toMatchObject({
      calibrationAuditId: auditId,
      targetAccountId: fixture.targetId,
      gapPerPair: 1,
      pairCount: 10,
      totalAmount: 10,
      reversalOf: null,
      reason: "The stored cohort undercredited outsiders by one point per pair.",
    });
    expect(result.value.id).toEqual(expect.any(String));
    expect(result.value.moderationEventId).toEqual(expect.any(String));
    expect(result.value.createdAt).toEqual(expect.any(String));
    expect(result.value.lines).toHaveLength(10);
    expect(result.value.lines.reduce((total, line) => total + line.amount, 0)).toBe(10);
    expect(sumLinesFor(result.value.lines, fixture.creditorAId)).toBe(6);
    expect(sumLinesFor(result.value.lines, fixture.creditorBId)).toBe(4);

    const ledgerAfter = await readLedgerSums(accountIds);
    expect(ledgerDelta(ledgerBefore, ledgerAfter, fixture.creditorAId)).toBe(6);
    expect(ledgerDelta(ledgerBefore, ledgerAfter, fixture.creditorBId)).toBe(4);
    expect(ledgerDelta(ledgerBefore, ledgerAfter, fixture.targetId)).toBe(-10);

    const targetState = await enforcementStateOf(fixture.targetId);
    const [event] = await sql<{
      prior_state: string;
      new_state: string;
      audit_id: string;
      reason: string;
      recalibration_plan: string | null;
    }[]>`
      select events.prior_state, events.new_state, events.audit_id, events.reason, events.recalibration_plan
      from moderation_events as events
      join moderation_credit_adjustments as adjustments on adjustments.moderation_event_id = events.id
      where adjustments.id = ${result.value.id}
    `;
    expect(event).toEqual({
      prior_state: targetState,
      new_state: targetState,
      audit_id: auditId,
      reason: "The stored cohort undercredited outsiders by one point per pair.",
      recalibration_plan: null,
    });
  });

  it("records the acting credential on the apply and reversal events, each stamped after its transaction's start", async () => {
    const store = new PostgresRecalibrationCreditStore(sql);
    const fixture = await seedActionableCohort();
    await openSubstantiatedAudit(fixture);
    const actingTokenId = randomUUID();

    const applied = await store.applyRecalibrationCreditAdjustment({
      actorId: fixture.moderatorId,
      targetAccountId: fixture.targetId,
      reason: "The acting bearer credential is recorded on the apply event.",
      credential: { kind: "token", tokenId: actingTokenId },
    });
    expectOk(applied);
    const [applyEvent] = await sql`
      select events.credential_kind, events.credential_token_id, events.created_at > adjustments.created_at as after_start
      from moderation_events as events
      join moderation_credit_adjustments as adjustments on adjustments.moderation_event_id = events.id
      where adjustments.id = ${applied.value.id}
    `;
    expect(applyEvent).toEqual({ credential_kind: "token", credential_token_id: actingTokenId, after_start: true });

    const reversal = await store.reverseModerationCreditAdjustment({
      actorId: fixture.moderatorId,
      adjustmentId: applied.value.id,
      reason: "The acting bearer credential is recorded on the reversal event.",
      credential: { kind: "token", tokenId: actingTokenId },
    });
    expectOk(reversal);
    const [reversalEvent] = await sql`
      select events.credential_kind, events.credential_token_id, events.created_at > adjustments.created_at as after_start
      from moderation_events as events
      join moderation_credit_adjustments as adjustments on adjustments.moderation_event_id = events.id
      where adjustments.reversal_of = ${applied.value.id}
    `;
    expect(reversalEvent).toEqual({ credential_kind: "token", credential_token_id: actingTokenId, after_start: true });
  });

  it("refuses a drifted snapshot with a conflict and writes nothing", async () => {
    const store = new PostgresRecalibrationCreditStore(sql);

    const driftedSettlement = await seedActionableCohort();
    await openSubstantiatedAudit(driftedSettlement);
    await sql`
      update settlements
      set settled_points = 6, credits = 6
      where id = ${driftedSettlement.outsiderPairs[0]!.settlementId}
    `;
    const settledResult = await store.applyRecalibrationCreditAdjustment(adjustmentOf(driftedSettlement));
    expect(settledResult).toEqual({ kind: "conflict", detail: { cause: "SNAPSHOT_DRIFT", description: expect.stringMatching(/settled difficulty/) } });

    const previewOnDrift = await store.loadRecalibrationPreview(driftedSettlement.targetId);
    expect(previewOnDrift.kind).toBe("conflict");

    const deletedSettlement = await seedActionableCohort();
    await openSubstantiatedAudit(deletedSettlement);
    await sql`
      delete from settlements where id = ${deletedSettlement.outsiderPairs[0]!.settlementId}
    `;
    const deletedResult = await store.applyRecalibrationCreditAdjustment(adjustmentOf(deletedSettlement));
    expect(deletedResult).toEqual({ kind: "conflict", detail: { cause: "SNAPSHOT_DRIFT", description: expect.stringMatching(/settlement/) } });

    const driftedSelfWork = await seedActionableCohort();
    await openSubstantiatedAudit(driftedSelfWork);
    await sql`
      update self_work_calibrations
      set actual_points = 6
      where user_id = ${driftedSelfWork.targetId} and actual_points = 5
    `;
    const selfWorkResult = await store.applyRecalibrationCreditAdjustment(adjustmentOf(driftedSelfWork));
    expect(selfWorkResult).toEqual({ kind: "conflict", detail: { cause: "SNAPSHOT_DRIFT", description: expect.stringMatching(/settled difficulty/) } });

    await expect(sql<{ count: number }[]>`
      select count(*)::integer as count from moderation_credit_adjustments
      where target_account_id = any(${[
        driftedSettlement.targetId,
        deletedSettlement.targetId,
        driftedSelfWork.targetId,
      ]}::uuid[])
    `).resolves.toEqual([{ count: 0 }]);
    await expect(sql<{ count: number }[]>`
      select count(*)::integer as count
      from moderation_events
      where prior_state = new_state
        and target_user_id = any(${[
          driftedSettlement.targetId,
          deletedSettlement.targetId,
          driftedSelfWork.targetId,
        ]}::uuid[])
    `).resolves.toEqual([{ count: 0 }]);
  });

  it("confines a second apply for the same audit to a conflict", async () => {
    const store = new PostgresRecalibrationCreditStore(sql);
    const fixture = await seedActionableCohort();
    await openSubstantiatedAudit(fixture);

    const first = await store.applyRecalibrationCreditAdjustment(adjustmentOf(fixture));
    expect(first.kind).toBe("ok");
    await expect(store.applyRecalibrationCreditAdjustment(adjustmentOf(fixture))).resolves.toEqual({ kind: "conflict", detail: { cause: "ALREADY_APPLIED" } });
    expect(await adjustmentCount(fixture.targetId)).toBe(1);
  });

  it("reverses the adjustment with mirrored negative lines and confines a second reversal to a conflict", async () => {
    const store = new PostgresRecalibrationCreditStore(sql);
    const fixture = await seedActionableCohort();
    const auditId = await openSubstantiatedAudit(fixture);
    const accountIds = [fixture.targetId, fixture.creditorAId, fixture.creditorBId];

    const ledgerBefore = await readLedgerSums(accountIds);
    const applied = await store.applyRecalibrationCreditAdjustment({
      actorId: fixture.moderatorId, targetAccountId: fixture.targetId,
      reason: "The stored cohort undercredited outsiders by one point per pair.", credential: null,
    });
    expectOk(applied);
    const originalDuringApply = await readAdjustmentRow(applied.value.id);
    const ledgerDuringApply = await readLedgerSums(accountIds);
    const expectedDuringApply = new Map(ledgerBefore);
    expectedDuringApply.set(fixture.creditorAId, (ledgerBefore.get(fixture.creditorAId) ?? 0) + 6);
    expectedDuringApply.set(fixture.creditorBId, (ledgerBefore.get(fixture.creditorBId) ?? 0) + 4);
    expectedDuringApply.set(fixture.targetId, (ledgerBefore.get(fixture.targetId) ?? 0) - 10);
    expect(ledgerDuringApply).toEqual(expectedDuringApply);

    const reversal = await store.reverseModerationCreditAdjustment({
      actorId: fixture.moderatorId, adjustmentId: applied.value.id,
      reason: "The adjustment compensated the wrong cohort window.", credential: null,
    });
    expectOk(reversal);

    expect(reversal.value).toMatchObject({
      calibrationAuditId: auditId,
      targetAccountId: fixture.targetId,
      totalAmount: 10,
      reversalOf: applied.value.id,
      reason: "The adjustment compensated the wrong cohort window.",
    });
    expect(reversal.value.id).not.toBe(applied.value.id);
    expect(reversal.value.lines).toHaveLength(10);
    expect(reversal.value.lines.reduce((total, line) => total + line.amount, 0)).toBe(-10);
    expect(
      [...reversal.value.lines].sort(bySettlementId).map((line) => [line.settlementId, line.creditorId, line.amount]),
    ).toEqual(
      [...applied.value.lines].sort(bySettlementId).map((line) => [line.settlementId, line.creditorId, -line.amount]),
    );

    expect(await readLedgerSums(accountIds)).toEqual(ledgerBefore);

    expect(await readAdjustmentRow(applied.value.id)).toEqual(originalDuringApply);

    await expect(
      store.reverseModerationCreditAdjustment({
        actorId: fixture.moderatorId, adjustmentId: applied.value.id,
        reason: "A second reversal must lose to the partial unique index.", credential: null,
      }),
    ).resolves.toEqual({ kind: "conflict", detail: { cause: "ALREADY_REVERSED" } });
    await expect(
      store.reverseModerationCreditAdjustment({
        actorId: fixture.moderatorId, adjustmentId: randomUUID(),
        reason: "A reversal of an unknown adjustment is not found.", credential: null,
      }),
    ).resolves.toEqual({ kind: "not_found" });
    await expect(
      store.reverseModerationCreditAdjustment({
        actorId: fixture.moderatorId, adjustmentId: reversal.value.id,
        reason: "A reversal row itself cannot be reversed.", credential: null,
      }),
    ).resolves.toEqual({ kind: "conflict", detail: { cause: "ALREADY_REVERSED" } });
  });

  it("books a team settlement's lines to its team, so a reversal debits the team, not points it distributed", async () => {
    const store = new PostgresRecalibrationCreditStore(sql);
    const fixture = await seedActionableCohort();
    await openSubstantiatedAudit(fixture);
    const teams = new PostgresTeamStore(sql);
    const created = await teams.createTeam(fixture.creditorAId, `adjusted team ${nextExternalId()}`);
    expectOk(created);
    const teamId = created.value.id;
    await sql`update settlements set team_id = ${teamId} where creditor_id = ${fixture.creditorAId}`;
    const accountIds = [teamId, fixture.creditorAId, fixture.creditorBId];
    expect(await readLedgerSums(accountIds)).toEqual(new Map([[teamId, 24], [fixture.creditorBId, 16]]));

    const applied = await store.applyRecalibrationCreditAdjustment({
      actorId: fixture.moderatorId, targetAccountId: fixture.targetId, reason: "Undercredited outsiders.", credential: null,
    });
    expectOk(applied);
    expect(await readLedgerSums(accountIds)).toEqual(new Map([[teamId, 30], [fixture.creditorBId, 20]]));
    expect(await teams.distributeTeamPoints(fixture.creditorAId, fixture.creditorAId, 30)).toMatchObject({ kind: "ok" });

    const reversal = await store.reverseModerationCreditAdjustment({
      actorId: fixture.moderatorId, adjustmentId: applied.value.id, reason: "Wrong cohort window.", credential: null,
    });
    expectOk(reversal);
    expect(await readLedgerSums(accountIds)).toEqual(new Map([[teamId, -6], [fixture.creditorAId, 30], [fixture.creditorBId, 16]]));
    for (const adjustmentId of [applied.value.id, reversal.value.id]) {
      expect(await sql`select creditor_id, team_id, count(*)::integer as lines from moderation_credit_adjustment_lines
        where adjustment_id = ${adjustmentId} group by creditor_id, team_id order by lines desc`).toEqual([
        { creditor_id: fixture.creditorAId, team_id: teamId, lines: 6 },
        { creditor_id: fixture.creditorBId, team_id: null, lines: 4 },
      ]);
    }
  });

  it("lists applied and reversed adjustments with their reversal linkage and lines", async () => {
    const store = new PostgresRecalibrationCreditStore(sql);
    const fixture = await seedActionableCohort();
    await openSubstantiatedAudit(fixture);

    const applied = await store.applyRecalibrationCreditAdjustment({
      actorId: fixture.moderatorId, targetAccountId: fixture.targetId,
      reason: "The stored cohort undercredited outsiders by one point per pair.", credential: null,
    });
    expectOk(applied);
    const reversal = await store.reverseModerationCreditAdjustment({
      actorId: fixture.moderatorId, adjustmentId: applied.value.id,
      reason: "The adjustment compensated the wrong cohort window.", credential: null,
    });
    expectOk(reversal);

    const adjustments = await store.listCreditAdjustments(fixture.targetId);
    expect(adjustments).toHaveLength(2);
    const original = adjustments.find((record) => record.reversalOf === null);
    const mirrored = adjustments.find((record) => record.reversalOf === applied.value.id);
    expect(original).toEqual(applied.value);
    expect(mirrored).toEqual(reversal.value);
    expect(adjustments.map((record) => record.createdAt)).toEqual(
      [...adjustments.map((record) => record.createdAt)].sort().reverse(),
    );
    await expect(store.listCreditAdjustments(randomUUID())).resolves.toEqual([]);

    // The reason is about the sanctioned account, so its creditors read only the effect on them.
    const target = await getDashboard(fixture.targetId);
    expect(target.balanceAdjustments.map(({ kind, points, reason }) => [kind, points, reason])).toEqual([
      ["MODERATION", 10, reversal.value.reason], ["MODERATION", -10, applied.value.reason]]);
    expect(target.enforcementNotices.map(({ reason }) => reason)).not.toContain(applied.value.reason);
    expect((await getDashboard(fixture.creditorAId)).balanceAdjustments.map(({ points, reason, pullRequest }) => [points, reason, pullRequest]))
      .toEqual([[-6, null, null], [6, null, null]]);
  });

  it("refuses to apply when a positive gap rounds to a zero-point figure", async () => {
    const store = new PostgresRecalibrationCreditStore(sql);
    // self 10 pairs: one +1 delta and nine 0 deltas; outsider 13 pairs: one +1
    // and twelve 0. The gap is real and positive, but its figure rounds to zero.
    const selfWorkDeltas: Array<readonly [number, number]> = [[4, 5], ...Array.from({ length: 9 }, () => [4, 4] as const)];
    const outsiderDeltas: Array<readonly [number, number]> = [[4, 5], ...Array.from({ length: 12 }, () => [4, 4] as const)];
    const fixture = await seedCohort({ selfWorkDeltas, outsiderDeltas });
    await openSubstantiatedAudit(fixture);

    const preview = await store.loadRecalibrationPreview(fixture.targetId);
    expectOk(preview);
    expect(preview.value.actionability).toEqual({ actionable: true, reason: "SELF_WORK_UNDERCREDITED_OUTSIDERS" });
    expect(preview.value.figure).toEqual({ gapPerPair: 3 / 130, pairCount: 13, totalAmount: 0 });
    expect(preview.value.lines).toEqual([]);

    await expect(store.applyRecalibrationCreditAdjustment(adjustmentOf(fixture))).resolves.toEqual({
      kind: "not_actionable",
      actionability: { actionable: false, reason: "NO_POSITIVE_CALIBRATION_GAP" },
    });

    expect(await adjustmentCount(fixture.targetId)).toBe(0);
    await expect(sql<{ count: number }[]>`
      select count(*)::integer as count
      from moderation_events
      where prior_state = new_state and target_user_id = ${fixture.targetId}
    `).resolves.toEqual([{ count: 0 }]);
  });

  it.each([
    ["one outsider pull request closing two issues", "sharedOutsiderPullRequest"],
    ["one self-work pull request closing two issues", "sharedSelfWorkPullRequest"],
    ["two outsider pull requests folded with the empty diff", "emptyDiffOutsiders"],
  ] as const)("previews and applies an audit whose cohort holds %s", async (_label, shape) => {
    const store = new PostgresRecalibrationCreditStore(sql);
    const fixture = await seedActionableCohort(shape);
    const outsiderPairs = fixture.outsiderPairs.map((entry) => entry.pair);
    const [first, second] = shape === "sharedSelfWorkPullRequest" ? fixture.selfWorkPairs : outsiderPairs;
    expect([second!.proofSha256, second!.githubPullRequestId === first!.githubPullRequestId])
      .toEqual([first!.proofSha256, shape !== "emptyDiffOutsiders"]);
    await openSubstantiatedAudit(fixture);

    const preview = await store.loadRecalibrationPreview(fixture.targetId);
    expect(preview.kind === "ok" ? preview.value.figure : preview).toEqual({ gapPerPair: 1, pairCount: 10, totalAmount: 10 });
    const applied = await store.applyRecalibrationCreditAdjustment({
      actorId: fixture.moderatorId, targetAccountId: fixture.targetId, reason: "Undercredited outsiders.", credential: null,
    });
    if (applied.kind !== "ok") throw new Error(`Expected the adjustment to apply: ${JSON.stringify(applied)}`);
    expect(applied.value.totalAmount).toBe(10);
    expect(applied.value.lines.map((line) => line.settlementId).sort())
      .toEqual(fixture.outsiderPairs.map((entry) => entry.settlementId).sort());
  });

  it.each([
    ["is the same contribution", {}, false],
    ["is the same contribution with another proof", { proofSha256: proofFor(2) }, false],
    ["names another repository", { githubRepositoryId: 9 }, true],
    ["names another issue", { githubIssueId: 9 }, true],
    ["names another pull request", { githubPullRequestId: 9 }, true],
    ["swaps the repository and issue", { githubRepositoryId: 23, githubIssueId: 1 }, true],
    ["regroups the repository and issue digits", { githubRepositoryId: 12, githubIssueId: 3 }, true],
    ["swaps the issue and pull request", { githubIssueId: 45, githubPullRequestId: 23 }, true],
    ["regroups the issue and pull request digits", { githubIssueId: 2, githubPullRequestId: 345 }, true],
  ] as const)("parses a repeated stored pair that %s, accepting it only as another contribution", (_label, change, accepted) => {
    // (1, 23, 45): every boundary of the identity key has a row that collides under a key that drops or reorders it.
    const first: CalibrationPair = {
      githubRepositoryId: 1, githubIssueId: 23, githubPullRequestId: 45, mergedAt: SAMPLE_STARTED_AT,
      proofSha256: proofFor(1), offeredDifficulty: 4, settledDifficulty: 4,
    };
    const pairs = [first, { ...first, ...change }];
    const { cohortDefinition, cohortStatistics } = storedSnapshotJson({
      targetId: randomUUID(), repositoryId: randomUUID(), selfWorkPairs: pairs, outsiderPairs: pairs,
    });
    const parsed = parseStoredSnapshot({ cohort_definition: cohortDefinition, cohort_statistics: cohortStatistics });
    expect(parsed && [parsed.selfWorkPairs, parsed.outsiderSettlementPairs]).toEqual(accepted ? [pairs, pairs] : null);
  });

  // Each row changes one thing the live lookup, its drift checks or the parse
  // keys on, for the first stored pair of one cohort list: the audit must refuse as drift.
  it.each([...(["selfWork", "outsider"] as const).flatMap((list) => ([
    ["names another repository", "githubRepositoryId", /^No live/],
    ["names another issue", "githubIssueId", /^No live/],
    ["names another pull request", "githubPullRequestId", /^No live/],
    ["has a live opening difficulty that moved up", "offeredDifficulty", /no longer carries the stored opening difficulty/],
    ["has a live opening difficulty that moved down", "offeredDifficultyDown", /no longer carries the stored opening difficulty/],
    ["has a live proof that moved", "proofSha256", /no longer carries the stored proof fingerprint/],
    ["has a live merge time that moved earlier", "mergedAt", /no longer carries the stored merge time/],
    ["has a live merge time that moved later", "mergedAtLater", /no longer carries the stored merge time/],
    ["names another account's row", "another account's row", /^No live/],
    ["is listed twice", "listed twice", /malformed/],
  ] as const).map(([label, change, description]) => [list, label, change, description] as const)),
  ["outsider", "has a live settlement donated since", "status", /no longer SETTLED/] as const])(
    "refuses a stored %s pair that %s as drift, writing nothing",
    async (list, _label, change, description) => {
      const store = new PostgresRecalibrationCreditStore(sql);
      const fixture = await seedActionableCohort();
      const stored = { selfWork: [...fixture.selfWorkPairs], outsider: fixture.outsiderPairs.map((entry) => entry.pair) };
      const pairs = stored[list];
      if (change === "listed twice") {
        pairs.push(pairs[0]!);
      } else if (change === "another account's row") {
        const other = await seedActionableCohort();
        pairs[0] = list === "selfWork" ? other.selfWorkPairs[0]! : other.outsiderPairs[0]!.pair;
      } else if (change === "proofSha256") {
        // The live value each cohort read takes moves; the stored pair keeps the old one.
        await (list === "selfWork"
          ? sql`update pull_requests set proof_sha256 = ${proofFor(nextExternalId())} where github_pull_request_id = ${pairs[0]!.githubPullRequestId}`
          : sql`update settlements set proof_sha256 = ${proofFor(nextExternalId())} where id = ${fixture.outsiderPairs[0]!.settlementId}`);
      } else if (change === "offeredDifficulty" || change === "offeredDifficultyDown") { // Seeded openings are 4: down stays in the 1-10 check.
        await sql`update ${sql(list === "selfWork" ? "self_work_calibrations" : "settlements")} set opening_comparison_points = opening_comparison_points + ${change === "offeredDifficulty" ? 1 : -1} where issue_id = (select id from issues where github_issue_id = ${pairs[0]!.githubIssueId})`;
      } else if (change === "mergedAt" || change === "mergedAtLater") {
        await sql`update pull_requests set merged_at = merged_at + ${change === "mergedAt" ? -1 : 1} * interval '1 hour' where github_pull_request_id = ${pairs[0]!.githubPullRequestId}`;
      } else if (change === "status") {
        // DONATED keeps the creditor and every stored figure, so only the status check can refuse it.
        await sql`update settlements set status = 'DONATED', donation_comment_id = 'donation' where id = ${fixture.outsiderPairs[0]!.settlementId}`;
      } else {
        pairs[0] = { ...pairs[0]!, [change]: nextExternalId() };
      }
      await insertSubstantiatedAuditWithSnapshot({
        targetId: fixture.targetId,
        repositoryId: fixture.repositoryId,
        ...storedSnapshotJson({
          targetId: fixture.targetId, repositoryId: fixture.repositoryId, selfWorkPairs: stored.selfWork, outsiderPairs: stored.outsider,
        }),
      });

      await expect(store.applyRecalibrationCreditAdjustment({
        actorId: fixture.moderatorId, targetAccountId: fixture.targetId, reason: "Drifted evidence.", credential: null,
      })).resolves.toEqual({ kind: "conflict", detail: { cause: "SNAPSHOT_DRIFT", description: expect.stringMatching(description) } });
      expect(await adjustmentCount(fixture.targetId)).toBe(0);
    },
  );

  it("refuses a snapshot whose stored counts disagree with the stored pairs", async () => {
    const store = new PostgresRecalibrationCreditStore(sql);
    const fixture = await seedActionableCohort();
    const { cohortDefinition, cohortStatistics } = storedSnapshotJson({
      targetId: fixture.targetId,
      repositoryId: fixture.repositoryId,
      selfWorkPairs: fixture.selfWorkPairs,
      outsiderPairs: fixture.outsiderPairs.map((entry) => entry.pair),
    });
    await insertSubstantiatedAuditWithSnapshot({
      targetId: fixture.targetId,
      repositoryId: fixture.repositoryId,
      cohortDefinition,
      cohortStatistics: {
        ...cohortStatistics,
        selfWork: { ...cohortStatistics.selfWork, count: cohortStatistics.selfWork.count + 2 },
      },
    });

    const result = await store.applyRecalibrationCreditAdjustment(adjustmentOf(fixture));
    expect(result).toEqual({ kind: "conflict", detail: { cause: "SNAPSHOT_DRIFT", description: expect.stringMatching(/counts disagree/) } });
    expect(await adjustmentCount(fixture.targetId)).toBe(0);
  });

  it("refuses a snapshot whose stored statistics overstate the gap its pairs support", async () => {
    const store = new PostgresRecalibrationCreditStore(sql);
    // Both cohorts settle exactly one point above their openings, so the exact
    // gap is zero; the stored statistics claim a four-point positive gap.
    const fixture = await seedCohort({
      selfWorkDeltas: Array.from({ length: 10 }, () => [4, 5] as const),
      outsiderDeltas: Array.from({ length: 10 }, () => [4, 5] as const),
    });
    const { cohortDefinition } = storedSnapshotJson({
      targetId: fixture.targetId,
      repositoryId: fixture.repositoryId,
      selfWorkPairs: fixture.selfWorkPairs,
      outsiderPairs: fixture.outsiderPairs.map((entry) => entry.pair),
    });
    const cohortStatistics: CalibrationComparison = {
      selfWork: { count: 10, meanDelta: 5, medianDelta: 5 },
      outsider: { count: 10, meanDelta: 1, medianDelta: 1 },
      differenceBetweenMeans: 4,
    };
    await insertSubstantiatedAuditWithSnapshot({
      targetId: fixture.targetId,
      repositoryId: fixture.repositoryId,
      cohortDefinition,
      cohortStatistics,
    });

    const result = await store.applyRecalibrationCreditAdjustment(adjustmentOf(fixture));
    expect(result).toEqual({ kind: "conflict", detail: { cause: "SNAPSHOT_DRIFT", description: expect.stringMatching(/no compensable figure/) } });
    expect(await adjustmentCount(fixture.targetId)).toBe(0);
  });

  it("computes the figure from the newest substantiated audit's snapshot", async () => {
    const store = new PostgresRecalibrationCreditStore(sql);
    const targetId = await insertUser();
    // The older audit's cohort undercredits outsiders by one point per pair.
    const olderCohort = await seedCohort({
      selfWorkDeltas: Array.from({ length: 10 }, () => [4, 5] as const),
      outsiderDeltas: Array.from({ length: 10 }, () => [4, 4] as const),
      targetId,
    });
    const olderAuditId = await openSubstantiatedAudit(olderCohort);
    // The newer audit's cohort undercredits by two points per pair.
    const newerCohort = await seedCohort({
      selfWorkDeltas: Array.from({ length: 10 }, () => [4, 5] as const),
      outsiderDeltas: Array.from({ length: 10 }, () => [4, 3] as const),
      targetId,
    });
    const newerAuditId = await openSubstantiatedAudit(newerCohort);
    expect(newerAuditId).not.toBe(olderAuditId);
    // A later cited substantiation leaves the figure on the newest calibration audit.
    await substantiateCitedAudit(newerCohort);

    const preview = await store.loadRecalibrationPreview(targetId);
    expectOk(preview);
    expect(preview.value.audit.id).toBe(newerAuditId);
    expect(preview.value.totals).toEqual({ selfSum: 10, selfCount: 10, outSum: -10, outCount: 10 });
    expect(preview.value.figure).toEqual({ gapPerPair: 2, pairCount: 10, totalAmount: 20 });

    const result = await store.applyRecalibrationCreditAdjustment({
      actorId: newerCohort.moderatorId, targetAccountId: targetId,
      reason: "The adjustment must be computed from the audit the moderator saw last.", credential: null,
    });
    expectOk(result);
    expect(result.value.calibrationAuditId).toBe(newerAuditId);
    expect(result.value.totalAmount).toBe(20);
    expect(sumLinesFor(result.value.lines, newerCohort.creditorAId)).toBe(12);
    expect(sumLinesFor(result.value.lines, newerCohort.creditorBId)).toBe(8);
  });
});

function expectOk<R extends { kind: string }>(result: R): asserts result is Extract<R, { kind: "ok" }> {
  expect(result.kind).toBe("ok");
}

async function adjustmentCount(targetId: string): Promise<number> {
  return (await sql`select id from moderation_credit_adjustments where target_account_id = ${targetId}`).length;
}

function adjustmentOf({ moderatorId, targetId }: CohortFixture) {
  return { actorId: moderatorId, targetAccountId: targetId, reason: "Undercredited outsiders.", credential: null };
}

/** Two substantiated cohorts, each with a settlement crediting the other's target. */
async function mutualCohorts(): Promise<CohortFixture[]> {
  const one = await seedActionableCohort();
  const two = await seedActionableCohort(undefined, one.creditorAId);
  await sql`update settlements set creditor_id = ${one.targetId} where creditor_id = ${two.creditorAId}`;
  for (const cohort of [one, two]) await openSubstantiatedAudit(cohort);
  return [one, two];
}

/** The denial of a contributor's dispute over the pair's pull request. */
async function disputeDenial(contributorId: string, moderatorAccountId: string, { pullRequest }: SeededPair) {
  const [request] = await sql`insert into closed_pr_dispute_requests (contributor_id, pull_request_id, issue_id, landed_commit_url, request_reason)
    select ${contributorId}, id, issue_id, 'https://example.test/commit/1', 'Seed.' from pull_requests where id = ${pullRequest.id} returning id`;
  return () => new PostgresClosedPrDisputeStore(sql).decideDispute({ requestId: request.id, moderatorAccountId, decision: "DENIED", decidedReason: "Denied." });
}

/** The decision of a filed contest, and a second filing against the same sanction. */
async function contestAgainstFiling(decision: "GRANTED" | "DENIED") {
  const [accountId, moderatorAccountId, store] = [await insertUser(), await insertUser("MODERATOR"), new PostgresSanctionContestStore(sql)];
  await sql`update users set enforcement_state = 'BANNED' where id = ${accountId}`;
  const [event] = await sql`insert into moderation_events (target_user_id, actor_id, prior_state, new_state, reason)
    values (${accountId}, ${await insertUser()}, 'ACTIVE', 'BANNED', 'Seed.') returning id`;
  const file = () => store.fileSanctionContest({ accountId, sanctionEventId: event.id, reason: "Contested." });
  const filed = await file();
  expectOk(filed);
  return [() => store.decideSanctionContest({ requestId: filed.value.id, moderatorAccountId, decision, decidedReason: "Decided." }), file];
}

type SeededPullRequest = { id: string; githubPullRequestId: number; mergedAt: string; proofSha256: string };

type SeededPair = { pair: CalibrationPair; pullRequest: SeededPullRequest };

type SeededOutsiderPair = SeededPair & { settlementId: string; creditorId: string };

/** Which two leading pairs of a cohort share evidence, as the fold writes it from ordinary repository activity. */
type CohortShape = "sharedSelfWorkPullRequest" | "sharedOutsiderPullRequest" | "emptyDiffOutsiders";

type CohortFixture = {
  moderatorId: string;
  targetId: string;
  repositoryId: string;
  creditorAId: string;
  creditorBId: string;
  selfWorkPairs: CalibrationPair[];
  outsiderPairs: SeededOutsiderPair[];
};

/**
 * Seeds one sponsor with two creditors and the issue/PR/self-work/settlement
 * rows a calibration pair needs, with per-pair offered/settled difficulties.
 */
async function seedCohort(input: {
  selfWorkDeltas: ReadonlyArray<readonly [number, number]>;
  outsiderDeltas: ReadonlyArray<readonly [number, number]>;
  /** Reuses one sponsor across cohorts, so a target can hold two audits. */
  targetId?: string;
  shape?: CohortShape;
}): Promise<CohortFixture> {
  const moderatorId = await insertUser("MODERATOR");
  const targetId = input.targetId ?? (await insertUser());
  const repositoryId = await insertRepository(targetId);
  const creditorAId = await insertUser();
  const creditorBId = await insertUser();

  const selfWork: SeededPair[] = [];
  for (const [index, [offered, settled]] of input.selfWorkDeltas.entries()) {
    const pullRequest = index === 1 && input.shape === "sharedSelfWorkPullRequest" ? selfWork[0]!.pullRequest : undefined;
    selfWork.push(await seedSelfWorkPair({ targetId, repositoryId, offered, settled, pullRequest }));
  }
  const outsiderPairs: SeededOutsiderPair[] = [];
  for (const [index, [offered, settled]] of input.outsiderDeltas.entries()) {
    outsiderPairs.push(
      await seedOutsiderPair({
        targetId,
        repositoryId,
        creditorId: index < 6 ? creditorAId : creditorBId,
        offered,
        settled,
        pullRequest: index === 1 && input.shape === "sharedOutsiderPullRequest" ? outsiderPairs[0]!.pullRequest : undefined,
        proofSha256: index < 2 && input.shape === "emptyDiffOutsiders" ? EMPTY_DIFF_PROOF : undefined,
      }),
    );
  }
  const selfWorkPairs = selfWork.map((entry) => entry.pair);
  return { moderatorId, targetId, repositoryId, creditorAId, creditorBId, selfWorkPairs, outsiderPairs };
}

async function seedActionableCohort(shape?: CohortShape, targetId?: string): Promise<CohortFixture> {
  // Self work settles one point above its openings (mean delta 1); outsider
  // settlements land exactly on them (mean delta 0). Ten pairs each keeps both
  // floors met, six/four splits the outsider settlements across two creditors.
  const selfWorkDeltas = Array.from({ length: 10 }, () => [4, 5] as const);
  const outsiderDeltas = Array.from({ length: 10 }, () => [4, 4] as const);
  return seedCohort({ selfWorkDeltas, outsiderDeltas, shape, targetId });
}

/**
 * Seeds a closed issue and links it, as one closing reference, to the given
 * pull request or to a new merged one by `authorId` carrying `proofSha256`
 * (its own fingerprint by default).
 */
async function seedClosingIssue(input: {
  repositoryId: string;
  authorId: string;
  offered: number;
  settled: number;
  pullRequest?: SeededPullRequest;
  proofSha256?: string;
}): Promise<{ issueId: string; pair: CalibrationPair; pullRequest: SeededPullRequest }> {
  const githubIssueId = nextExternalId();
  const [issue] = await sql<{ id: string }[]>`
    insert into issues (
      github_issue_id, repository_id, issue_number, title, body, url, state,
      opening_label, opening_comparison_points, opening_reserve_points
    )
    values (
      ${githubIssueId}, ${input.repositoryId}, ${nextExternalId()}, ${"An account calibration issue"},
      ${"Issue evidence"}, ${`https://github.com/example/overflow/issues/${githubIssueId}`}, ${"CLOSED"},
      ${"size/M"}, ${input.offered}, ${input.offered}
    )
    returning id
  `;
  const pullRequest = input.pullRequest ?? (await insertPullRequest({ ...input, issueId: issue.id }));
  await sql`
    insert into pull_request_issues (pull_request_id, issue_id, repository_id)
    values (${pullRequest.id}, ${issue.id}, ${input.repositoryId})
  `;
  const pair: CalibrationPair = {
    githubRepositoryId: await githubRepositoryIdFor(input.repositoryId),
    githubIssueId,
    githubPullRequestId: pullRequest.githubPullRequestId,
    mergedAt: pullRequest.mergedAt,
    proofSha256: pullRequest.proofSha256,
    offeredDifficulty: input.offered,
    settledDifficulty: input.settled,
  };
  return { issueId: issue.id, pair, pullRequest };
}

async function insertPullRequest(input: {
  repositoryId: string;
  authorId: string;
  issueId: string;
  proofSha256?: string;
}): Promise<SeededPullRequest> {
  const githubPullRequestId = nextExternalId();
  const proofSha256 = input.proofSha256 ?? proofFor(githubPullRequestId);
  const [pullRequest] = await sql<{ id: string; merged_at: string | Date }[]>`
    insert into pull_requests (
      github_pull_request_id, repository_id, issue_id, pull_request_number, url, title, body,
      author_id, state, merged_at, proof_sha256
    )
    values (
      ${githubPullRequestId}, ${input.repositoryId}, ${input.issueId}, ${nextExternalId()},
      ${`https://github.com/example/overflow/pull/${githubPullRequestId}`}, ${"A merged contribution"},
      ${"Pull request evidence"}, ${input.authorId}, ${"MERGED"}, now(), ${proofSha256}
    )
    returning id, merged_at
  `;
  return { id: pullRequest.id, githubPullRequestId, mergedAt: toIso(pullRequest.merged_at), proofSha256 };
}

async function seedSelfWorkPair(input: {
  targetId: string;
  repositoryId: string;
  offered: number;
  settled: number;
  pullRequest?: SeededPullRequest;
}): Promise<SeededPair> {
  const { issueId, pair, pullRequest } = await seedClosingIssue({ ...input, authorId: input.targetId });
  await sql`
    insert into self_work_calibrations (
      pull_request_id, issue_id, user_id, opening_comparison_points, actual_points
    )
    values (${pullRequest.id}, ${issueId}, ${input.targetId}, ${input.offered}, ${input.settled})
  `;
  return { pair, pullRequest };
}

/** Seeds an outsider settlement carrying its pull request's proof, as the fold writes it. */
async function seedOutsiderPair(input: {
  targetId: string;
  repositoryId: string;
  creditorId: string;
  offered: number;
  settled: number;
  pullRequest?: SeededPullRequest;
  proofSha256?: string;
}): Promise<SeededOutsiderPair> {
  const { issueId, pair, pullRequest } = await seedClosingIssue({ ...input, authorId: input.creditorId });
  const [settlement] = await sql<{ id: string }[]>`
    insert into settlements (
      pull_request_id, issue_id, creditor_id, debtor_id, opening_comparison_points,
      settled_points, review_rounds, credits, proof_sha256, status
    )
    values (
      ${pullRequest.id}, ${issueId}, ${input.creditorId}, ${input.targetId}, ${input.offered},
      ${input.settled}, 0, ${input.settled}, ${pullRequest.proofSha256}, ${"SETTLED"}
    )
    returning id
  `;
  return { pair, pullRequest, settlementId: settlement.id, creditorId: input.creditorId };
}

async function openSubstantiatedAudit(fixture: CohortFixture): Promise<string> {
  const store = new PostgresModerationStore(sql);
  const outsiderSettlementPairs = fixture.outsiderPairs.map((entry) => entry.pair);
  // The seeded pairs are the cohort the production read returns, so the audit stores what an opened audit would.
  expect(await store.loadCalibrationCohort({
    targetAccountId: fixture.targetId, repositoryId: fixture.repositoryId, sampleStartedAt: SAMPLE_STARTED_AT, sampleEndedAt: SAMPLE_ENDED_AT,
  })).toEqual({ selfWorkPairs: fixture.selfWorkPairs, outsiderSettlementPairs });
  const opened = await store.openAccountAudit({
    credential: null,
    actorId: fixture.moderatorId,
    targetAccountId: fixture.targetId,
    repositoryId: fixture.repositoryId,
    reason: "The exact cohorts support an account-level review.",
    cohort: {
      targetAccountId: fixture.targetId,
      repositoryId: fixture.repositoryId,
      sampleStartedAt: SAMPLE_STARTED_AT,
      sampleEndedAt: SAMPLE_ENDED_AT,
      selfWorkPairs: fixture.selfWorkPairs,
      outsiderSettlementPairs,
      comparison: compareCalibration(fixture.selfWorkPairs, outsiderSettlementPairs),
    },
  } satisfies OpenAccountAuditStoreInput);
  expectOk(opened);

  const substantiated = await store.substantiateAccountAudit({
    actorId: fixture.moderatorId,
    auditId: opened.value.id,
    reason: "Independent review confirms the account-level pattern.",
    credential: null,
  });
  expectOk(substantiated);
  return opened.value.id;
}

async function openCitedAudit(fixture: CohortFixture): Promise<string> {
  const opened = await new PostgresModerationStore(sql).openCitedAccountAudit({ actorId: fixture.moderatorId, targetAccountId: fixture.targetId,
    reason: "Cited evidence.", citedRecords: [{ kind: "settlement", id: fixture.outsiderPairs[0]!.settlementId }], credential: null });
  expectOk(opened);
  return opened.value.id;
}

async function substantiateCitedAudit(fixture: CohortFixture): Promise<void> {
  await expect(new PostgresModerationStore(sql).substantiateAccountAudit({
    actorId: fixture.moderatorId, auditId: await openCitedAudit(fixture), reason: "Confirmed.", credential: null,
  })).resolves.toMatchObject({ kind: "ok" });
}

/**
 * Builds the JSONB payload a calibration audit stores for a cohort, as the
 * open path would write it — with an optional hand-built comparison for
 * crafting corrupt statistics.
 */
function storedSnapshotJson(input: {
  targetId: string;
  repositoryId: string;
  selfWorkPairs: CalibrationPair[];
  outsiderPairs: CalibrationPair[];
  comparison?: CalibrationComparison;
}): { cohortDefinition: Record<string, unknown>; cohortStatistics: CalibrationComparison } {
  return {
    cohortDefinition: {
      targetAccountId: input.targetId,
      repositoryId: input.repositoryId,
      sampleStartedAt: SAMPLE_STARTED_AT,
      sampleEndedAt: SAMPLE_ENDED_AT,
      selfWorkPairs: input.selfWorkPairs,
      outsiderSettlementPairs: input.outsiderPairs,
    },
    cohortStatistics: input.comparison ?? compareCalibration(input.selfWorkPairs, input.outsiderPairs),
  };
}

/** Inserts a SUBSTANTIATED audit row directly, carrying the given crafted snapshot. */
async function insertSubstantiatedAuditWithSnapshot(input: {
  targetId: string;
  repositoryId: string;
  cohortDefinition: unknown;
  cohortStatistics: unknown;
}): Promise<string> {
  const [audit] = await sql<{ id: string }[]>`
    insert into calibration_audits (
      account_id, repository_id, reporter_id, state, rationale,
      sample_started_at, sample_ended_at, settled_sample_size,
      cohort_definition, cohort_statistics, decided_at
    )
    values (
      ${input.targetId}, ${input.repositoryId}, ${await insertUser()}, ${"SUBSTANTIATED"},
      ${"A test-crafted substantiated audit."},
      ${SAMPLE_STARTED_AT}, ${SAMPLE_ENDED_AT}, 10,
      ${sql.json(input.cohortDefinition as JSONValue)}::jsonb, ${sql.json(input.cohortStatistics as JSONValue)}::jsonb, now()
    )
    returning id
  `;
  return audit.id;
}

async function insertUser(role: "MEMBER" | "MODERATOR" = "MEMBER"): Promise<string> {
  const githubUserId = nextExternalId();
  const [user] = await sql<{ id: string }[]>`
    insert into users (github_user_id, github_login, role)
    values (${githubUserId}, ${`member-${githubUserId}`}, ${role})
    returning id
  `;
  return user.id;
}

async function insertRepository(sponsorId: string): Promise<string> {
  const githubRepositoryId = nextExternalId();
  const [repository] = await sql<{ id: string }[]>`
    insert into registered_repositories (
      github_repository_id, owner_name, sponsor_id, visibility, github_webhook_id, difficulty_scheme
    )
    values (
      ${githubRepositoryId}, ${`example/repository-${githubRepositoryId}`}, ${sponsorId}, ${"PUBLIC"},
      ${nextExternalId()}, ${sql.json(validDifficultyScheme())}::jsonb
    )
    returning id
  `;
  return repository.id;
}

async function githubRepositoryIdFor(repositoryId: string): Promise<number> {
  const [repository] = await sql<{ github_repository_id: number | string }[]>`
    select github_repository_id from registered_repositories where id = ${repositoryId}
  `;
  return Number(repository.github_repository_id);
}

async function readLedgerSums(accountIds: readonly string[]): Promise<Map<string, number>> {
  const rows = await sql<{ account_id: string; total: number }[]>`
    select account_id, sum(amount)::integer as total
    from ledger_entries
    where account_id = any(${accountIds}::uuid[])
    group by account_id
  `;
  return new Map(rows.map((row) => [row.account_id, row.total]));
}

function ledgerDelta(
  before: Map<string, number>,
  after: Map<string, number>,
  accountId: string,
): number {
  return (after.get(accountId) ?? 0) - (before.get(accountId) ?? 0);
}

async function enforcementStateOf(accountId: string): Promise<string> {
  const [row] = await sql<{ enforcement_state: string }[]>`
    select enforcement_state from users where id = ${accountId}
  `;
  return row.enforcement_state;
}

async function readAdjustmentRow(id: string) {
  const [row] = await sql<{
    id: string;
    moderation_event_id: string;
    calibration_audit_id: string;
    target_account_id: string;
    gap_per_pair: string;
    pair_count: number;
    total_amount: number;
    state: string;
    reversal_of: string | null;
    reason: string;
    created_at: Date;
  }[]>`
    select id, moderation_event_id, calibration_audit_id, target_account_id, gap_per_pair,
           pair_count, total_amount, state::text as state, reversal_of, reason, created_at
    from moderation_credit_adjustments
    where id = ${id}
  `;
  return row;
}

function sumLinesFor(
  lines: readonly CreditAdjustmentLineRecord[],
  creditorId: string,
): number {
  return lines.filter((line) => line.creditorId === creditorId).reduce((total, line) => total + line.amount, 0);
}

function bySettlementId(
  left: CreditAdjustmentLineRecord,
  right: CreditAdjustmentLineRecord,
): number {
  return left.settlementId.localeCompare(right.settlementId);
}

function proofFor(identifier: number): string {
  return identifier.toString(16).padStart(64, "0");
}

function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}
