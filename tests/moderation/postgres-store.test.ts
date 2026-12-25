import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { NextAuthConfig, Profile } from "next-auth";
import type { Sql } from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { runMigrations } from "../../scripts/migrate";
import { startPostgresContainer } from "../support/postgres-container";
import { materializeRepositoryFixture } from "../support/materialized-repository";
import { finishedUnblocked, holding, insertAccount, insertSettlement } from "../support/team-fixtures";
import type { CalibrationPair } from "@/lib/calibration/statistics";
import { listOpenAudits } from "@/lib/dashboard/settlement-calibration";
import { listRecalibratingAccounts, type DashboardSql } from "@/lib/dashboard/queries";
import { closeSql, getSql } from "@/lib/db/client";
import { isParticipationEligible } from "@/lib/db/types";
import { claimGitHubIdentity } from "@/lib/fold/postgres-store";
import { listBannedAccounts } from "@/lib/moderation/banned-accounts";
import type { CitedRecord } from "@/lib/moderation/cited-records";
import type { AccountAudit, ModerationStoreResult, OpenAccountAuditStoreInput } from "@/lib/moderation/service";
import { PostgresModerationStore } from "@/lib/moderation/postgres-store";
import { PostgresSanctionContestStore } from "@/lib/moderation/sanction-contest-store";
import { standingSanctions } from "@/lib/moderation/standing-sanctions";
import { PostgresRepositoryStore } from "@/lib/repositories/postgres-store";
import { RepositoryRegistrationEnforcementError } from "@/lib/repositories/register";

// Keep auth, stores and pool cleanup on this file's graph, then release it.
vi.hoisted(() => { vi.resetModules(); });
afterAll(() => { vi.resetModules(); });

const capturedAuth = vi.hoisted(() => ({ config: null as NextAuthConfig | null }));
vi.mock("next-auth", () => ({
  default: (config: NextAuthConfig) => {
    capturedAuth.config = config;
    return { handlers: { GET: vi.fn(), POST: vi.fn() }, auth: vi.fn(), signIn: vi.fn() };
  },
}));
vi.mock("next-auth/providers/github", () => ({ default: () => ({ id: "github" }) }));

let container: StartedTestContainer | undefined;
let sql: Sql;
let externalId = 40_000;
const originalDatabaseUrl = process.env.OVERFLOW_DATABASE_URL;

describe("PostgreSQL account moderation transitions", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  beforeAll(async () => {
    const name = "overflow_moderation_test";
    const started = await startPostgresContainer({ database: name, user: name, password: name });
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

  it("refuses to load a calibration cohort for a deleted target", async () => {
    const targetId = await insertUser("MEMBER");
    const repositoryId = await insertRepository(targetId);
    await insertCalibrationPairs({ targetId, repositoryId, count: 10 });
    await sql`update users set deleted_at = now(), github_login = ${"(deleted account)"} where id = ${targetId}`;

    await expect(new PostgresModerationStore(sql).loadCalibrationCohort({
      targetAccountId: targetId,
      repositoryId,
      sampleStartedAt: "2020-01-01T00:00:00.000Z",
      sampleEndedAt: "2030-01-01T00:00:00.000Z",
    })).resolves.toBeNull();
  });

  it("refuses to open an audit for a target deleted after its cohort was loaded and inserts no audit", async () => {
    const actorId = await insertUser("MODERATOR");
    const targetId = await insertUser("MEMBER");
    const repositoryId = await insertRepository(targetId);
    await insertCalibrationPairs({ targetId, repositoryId, count: 10 });
    const store = new PostgresModerationStore(sql);
    const window = {
      targetAccountId: targetId,
      repositoryId,
      sampleStartedAt: "2020-01-01T00:00:00.000Z",
      sampleEndedAt: "2030-01-01T00:00:00.000Z",
    };
    const loaded = await store.loadCalibrationCohort(window);
    expect(loaded).not.toBeNull();
    const input = auditInput({ ...window, actorId, ...loaded! });
    await sql`update users set deleted_at = now(), github_login = ${"(deleted account)"} where id = ${targetId}`;

    await expect(store.openAccountAudit(input)).resolves.toEqual({ kind: "not_found" });
    const [audits] = await sql<{ count: number }[]>`
      select count(*)::integer as count from calibration_audits where account_id = ${targetId}
    `;
    expect(audits.count).toBe(0);
    expect(await targetState(targetId)).toEqual({ state: "ACTIVE", confirmedCount: 0 });
  });

  it("stores an audit on a sample window or on cited records, never both or neither, and freezes the citation", async () => {
    const targetId = await insertUser("MEMBER");
    const repositoryId = await insertRepository(targetId);
    const records = [{ kind: "settlement", id: randomUUID() }];
    const window = { sample_started_at: "2020-01-01T00:00:00Z", sample_ended_at: "2030-01-01T00:00:00Z", settled_sample_size: 10 };
    const unwindowed = { sample_started_at: null, sample_ended_at: null, settled_sample_size: null };
    const insertAudit = (row: Record<string, unknown>) => sql<{ id: string }[]>`
      insert into calibration_audits ${sql({ account_id: targetId, reporter_id: targetId, rationale: "Evidence.", state: "DISMISSED",
        cited_records: null, repository_id: null, ...row })} returning id
    `;
    const cited = { ...unwindowed, cited_records: sql.json(records) };
    await expect(insertAudit({ ...window, repository_id: repositoryId })).resolves.toHaveLength(1);
    const [stored] = await insertAudit(cited);
    for (const refused of [
      { ...unwindowed }, { ...window, cited_records: sql.json(records) }, { ...cited, cited_records: sql.json([]) },
      { ...cited, cited_records: sql.json({}) }, { ...cited, sample_started_at: window.sample_started_at },
      { ...cited, sample_ended_at: window.sample_ended_at }, { ...cited, settled_sample_size: 10 },
      { ...cited, repository_id: repositoryId }, { ...cited, cohort_definition: sql.json({ selfWorkPairs: [] }) },
      { ...cited, cohort_statistics: sql.json({ selfWork: {} }) }, { ...window, sample_started_at: null },
      { ...window, sample_ended_at: null }, { ...window, settled_sample_size: null },
    ]) {
      await expect(insertAudit(refused)).rejects.toMatchObject({ constraint_name: "calibration_audits_evidence_check" });
    }
    await expect(sql`update calibration_audits set cited_records = ${sql.json([...records, ...records])} where id = ${stored.id}`)
      .rejects.toThrow("Calibration audit snapshot is immutable");
  });

  it.each([
    ["pull_request", "pullRequest"], ["settlement", "settlement"], ["issue_comment", "issue"], ["ledger_entry", "settlement"],
    ["ledger_entry", "moderationAdjustment"], ["ledger_entry", "disputeAdjustment"], ["ledger_entry", "teamDistribution"],
  ] as const)("opens a cited audit when a %s resolves against its %s row, and writes nothing beside an id naming none", async (kind, source) => {
    const moderatorId = await insertUser("MODERATOR");
    const targetId = await insertUser("MEMBER");
    const sources = await seedCitableSources(moderatorId);
    const store = new PostgresModerationStore(sql);
    const cite = (id: string) => (kind === "issue_comment" ? { kind, id, commentId: "4021" } : { kind, id }) as CitedRecord;
    const open = (citedRecords: CitedRecord[]) => store.openCitedAccountAudit({
      actorId: moderatorId, targetAccountId: targetId, reason: "The cited records support a review.", citedRecords, credential: null,
    });

    await expect(open([cite(sources[source]), cite(randomUUID())])).resolves.toEqual({ kind: "not_found" });
    await expect(sql`
      select (select count(*)::integer from calibration_audits where account_id = ${targetId}) as audits,
        (select count(*)::integer from moderation_events where target_user_id = ${targetId}) as events
    `).resolves.toEqual([{ audits: 0, events: 0 }]);
    expect(await targetState(targetId)).toEqual({ state: "ACTIVE", confirmedCount: 0 });
    const audit = opened(await open([cite(sources[source])]));
    expect(audit).toMatchObject({ state: "OPEN", targetState: "UNDER_AUDIT", repositoryId: null, cohort: null, citedRecords: [cite(sources[source])] });
    await expect(sql`select cited_records from calibration_audits where id = ${audit.id}`).resolves.toEqual([{ cited_records: [cite(sources[source])] }]);
    expect((await listOpenAudits({ sql: sql as unknown as DashboardSql })).find((row) => row.id === audit.id))
      .toMatchObject({ settledSampleSize: null, citedRecords: [cite(sources[source])] });
  });

  it("resolves a cited record against its own kind's tables whatever its id's case, not against any table holding the id", async () => {
    const moderatorId = await insertUser("MODERATOR");
    const targetId = await insertUser("MEMBER");
    const { pullRequest } = await seedCitableSources(moderatorId);
    const open = (citedRecords: CitedRecord[]) => new PostgresModerationStore(sql).openCitedAccountAudit({
      actorId: moderatorId, targetAccountId: targetId, reason: "The cited records support a review.", credential: null, citedRecords,
    });

    await expect(open([{ kind: "pull_request", id: pullRequest }, { kind: "settlement", id: pullRequest }])).resolves.toEqual({ kind: "not_found" });
    await expect(open([{ kind: "pull_request", id: pullRequest.toUpperCase() }])).resolves.toMatchObject({ kind: "ok" });
  });

  it.each([...(["WARNED", "RECALIBRATING", "BANNED"] as const).flatMap((ownerState) => (
    ["ACTIVE", "UNDER_AUDIT", "WARNED", "RECALIBRATING", "BANNED"] as const).map((memberState) => ["live", ownerState, memberState] as const),
  ), ["audited", "WARNED", "ACTIVE"] as const])("sets a member to its owner's %s %s only when that raises its %s, as one event that leaves its count alone", async (owned, ownerState, memberState) => {
    const owner = await ownerSanctionFixture(ownerState);
    if (owned === "audited") await owner.openAudit();
    expect((await targetState(owner.ownerId)).state).toBe(owned === "audited" ? "UNDER_AUDIT" : ownerState);
    await sql`update users set enforcement_state = ${memberState} where id = ${owner.memberId}`;
    const raised = rank(ownerState) > rank(memberState);
    const deactivated = raised && ownerState !== "WARNED";

    await expect(owner.apply()).resolves.toEqual(raised ? { kind: "ok", value: {
      memberAccountId: owner.memberId, ownerAccountId: owner.ownerId, ownerSanctionEventId: owner.eventId,
      priorState: memberState, targetState: ownerState, confirmedPatternCount: 0,
    } } : { kind: "invalid_state" });
    expect(await targetState(owner.memberId)).toEqual({ state: raised ? ownerState : memberState, confirmedCount: 0 });
    await expect(sql`
      select actor_id, audit_id, prior_state, new_state, reason, owner_sanction_event_id, credential_kind, credential_token_id
      from moderation_events where target_user_id = ${owner.memberId}
    `).resolves.toEqual(raised ? [{
      actor_id: owner.moderatorId, audit_id: null, prior_state: memberState, new_state: ownerState, reason: owner.reason,
      owner_sanction_event_id: owner.eventId, credential_kind: "token", credential_token_id: owner.tokenId,
    }] : []);
    expect(await sanctionDeactivationFlags(owner.memberId))
      .toEqual([{ id: owner.repositoryId, active: !deactivated, sanctionDeactivated: deactivated }]);
    await expect(sql`select participation_eligible_at(${owner.memberId}, now()) as eligible`)
      .resolves.toEqual([{ eligible: raised ? ownerState === "WARNED" : isParticipationEligible(memberState) }]);
  });

  it.each([
    ["an event id naming no event", "not_found", async () => ({ ownerSanctionEventId: randomUUID() })],
    ["a member id naming no account", "not_found", async () => ({ memberAccountId: randomUUID() })],
    ["a deleted member", "not_found", async (owner: OwnerSanctionFixture) => {
      await sql`update users set deleted_at = now() where id = ${owner.memberId}`;
      return {};
    }],
    ["the owner as its own member", "invalid_state", async (owner: OwnerSanctionFixture) => ({ memberAccountId: owner.ownerId })],
    ["a member of no team", "invalid_state", async () => ({ memberAccountId: await insertUser("MEMBER") })],
    ["a member who left the team", "invalid_state", async (owner: OwnerSanctionFixture) => {
      await sql`update team_memberships set left_at = now() where user_id = ${owner.memberId}`;
      return {};
    }],
    ["a member of another lead's team", "invalid_state", async () => ({ memberAccountId: (await ownerSanctionFixture("RECALIBRATING")).memberId })],
    ["an event on an audit still open", "invalid_state", async (owner: OwnerSanctionFixture) => ({ ownerSanctionEventId: await openEventOf(await owner.openAudit()) })],
    ["an event on a dismissed audit", "invalid_state", async (owner: OwnerSanctionFixture) => {
      const auditId = await owner.openAudit();
      await owner.store.dismissAccountAudit({ actorId: owner.moderatorId, auditId, reason: "Not substantiated.", credential: null });
      return { ownerSanctionEventId: await openEventOf(auditId) };
    }],
    ["an event with no audit, as a contest filing writes", "invalid_state", async (owner: OwnerSanctionFixture) => ({
      ownerSanctionEventId: await ownerEvent(owner, null),
    })],
    ["an event on another account's substantiated audit", "invalid_state", async (owner: OwnerSanctionFixture) => ({
      ownerSanctionEventId: await ownerEvent(owner, (await ownerSanctionFixture("RECALIBRATING")).auditId),
    })],
    ["an event the owner's state has moved past", "invalid_state", async (owner: OwnerSanctionFixture) => {
      await owner.store.closeRecalibration({ actorId: owner.moderatorId, targetAccountId: owner.ownerId, plan: "Plan.", credential: null });
      return {};
    }],
    ["an event whose state is no sanction", "invalid_state", async (owner: OwnerSanctionFixture) => {
      await sql`update users set enforcement_state = 'UNDER_AUDIT' where id = ${owner.ownerId}`;
      return { ownerSanctionEventId: await openEventOf(owner.auditId) };
    }],
    ["a ban a reversal lifted, though a new audit banned the owner again", "invalid_state", async (owner: OwnerSanctionFixture) => {
      const lifted = await escalate(owner);
      await owner.store.reverseBan({ actorId: owner.moderatorId, targetAccountId: owner.ownerId, reason: "Reversed.", credential: null });
      await escalate(owner);
      return { ownerSanctionEventId: lifted };
    }],
  ] as const)("refuses to set a member's owner sanction on %s and writes nothing", async (_label, kind, arrange) => {
    const owner = await ownerSanctionFixture("RECALIBRATING");
    const overrides = await arrange(owner);
    const before = await sql`select count(*)::integer as events, (select array_agg(enforcement_state order by id) from users) as states from moderation_events`;

    await expect(owner.apply(overrides)).resolves.toEqual({ kind });
    await expect(sql`select count(*)::integer as events, (select array_agg(enforcement_state order by id) from users) as states from moderation_events`)
      .resolves.toEqual(before);
    expect(await sanctionDeactivationFlags(owner.memberId)).toEqual([{ id: owner.repositoryId, active: true, sanctionDeactivated: false }]);
  });

  it("ends with a reversed ban every sanction derived from the owner that still stands, each member through its own state's scope", async () => {
    // A and B derive from the owner alone, C also from another owner; D has a warning of its own beneath; E holds its own ban; F's was ended by hand.
    const [owner, other] = [await ownerSanctionFixture("RECALIBRATING"), await ownerSanctionFixture("BANNED")];
    const [a, b, c, d, e, f] = [owner.memberId, ...await Promise.all([1, 2, 3, 4, 5].map(() => joinTeamOf(owner.ownerId)))];
    const [aIdle, bIdle] = [await insertRepository(a), await insertRepository(b)];
    await sql`update registered_repositories set active = false where id in (${aIdle}, ${bIdle})`;
    for (const member of [b, c]) {
      await owner.apply({ memberAccountId: member });
    }
    // B's own open audit is a same-state event after its derived one; it keeps the link.
    await (await auditOpener(owner.store, "cited", owner.moderatorId, b)).open();
    const banned = await escalate(owner);
    expect(await targetState(b)).toEqual({ state: "RECALIBRATING", confirmedCount: 0 });
    for (const member of [a, d, f]) {
      await owner.apply({ memberAccountId: member, ownerSanctionEventId: banned });
    }
    await sql`update team_memberships set left_at = now() where user_id = ${c}`;
    await sql`insert into team_memberships (team_id, user_id) select id, ${c} from teams where lead_id = ${other.ownerId}`;
    await other.apply({ memberAccountId: c });
    await escalate(owner, d);
    expect(await targetState(d)).toEqual({ state: "BANNED", confirmedCount: 1 });
    await sql`update users set enforcement_state = 'ACTIVE' where id = ${f}`;
    await sql`insert into moderation_events (target_user_id, actor_id, prior_state, new_state, reason) values (${e}, ${owner.moderatorId}, 'ACTIVE', 'BANNED', 'Its own ban.')`;
    await sql`update users set enforcement_state = 'BANNED' where id = ${e}`;
    const [members, reason] = [[a, b, c, d, e, f], "The owner's ban is reversed."];

    await expect(owner.store.reverseBan({ actorId: owner.moderatorId, targetAccountId: owner.ownerId, reason, credential: { kind: "token", tokenId: owner.tokenId } }))
      .resolves.toMatchObject({ kind: "ok" });
    expect(await Promise.all(members.map(targetState))).toEqual(["ACTIVE", "ACTIVE", "BANNED", "WARNED", "BANNED", "ACTIVE"]
      .map((state, index) => ({ state, confirmedCount: index === 3 ? 1 : 0 })));
    const lift = (target: string, prior: string, cited: string) => ({ target_user_id: target, actor_id: owner.moderatorId, audit_id: null, prior_state: prior, reason,
      owner_sanction_event_id: cited, contest_request_id: null, credential_kind: "token", credential_token_id: owner.tokenId });
    await expect(liftsOf(members)).resolves.toEqual([lift(a, "BANNED", banned), lift(b, "RECALIBRATING", owner.eventId)]);
    expect(await repositoryStates(a)).toEqual(expectedRepositoryStates([{ id: owner.repositoryId, active: true }, { id: aIdle, active: false }]));
    expect(await repositoryStates(b)).toEqual([{ id: bIdle, active: true }]);
    // A ban after the reversal is citable, and the owner's same-state audit opened after it keeps it so.
    const rebanned = await escalate(owner);
    await owner.openAudit();
    await expect(owner.apply({ memberAccountId: a, ownerSanctionEventId: rebanned })).resolves.toMatchObject({ kind: "ok" });
  });

  it.each([
    ["a reversed ban", "BANNED", "neither", reversal],
    ["a closed recalibration", "RECALIBRATING", "neither", closure],
    ["a granted contest", "BANNED", "neither", grant],
    ["a granted contest", "RECALIBRATING", "neither", grant],
    ["a reversed ban", "BANNED", "derived", reversal],
    ["a reversed ban", "BANNED", "own", reversal],
  ] as const)("ends only the derived sanction on %s of a %s owner, with %s of the member's granted away", async (_route, state, ended, arrange) => {
    const owner = await ownerSanctionFixture(state);
    const [member, contests] = [owner.memberId, new PostgresSanctionContestStore(sql)];
    await owner.apply();
    await sql`update users set confirmed_miscalibration_count = ${rank(state)} where id = ${member}`;
    const audit = await (await auditOpener(owner.store, "cited", owner.moderatorId, member)).open();
    await owner.store.substantiateAccountAudit({ ...decisionOn(owner), auditId: audit.id });
    const listed = async () => (await contests.listFileableSanctions(member)).map(({ id }) => id);
    const [own, derived] = await listed();
    const contestMember = async (eventId: string) => (await contestDecision(owner, "GRANTED", member, eventId))();
    if (ended !== "neither") await contestMember({ own, derived }[ended]);
    const history = () => sql`
      select actor_id, audit_id, prior_state, new_state, reason, owner_sanction_event_id, contest_request_id, credential_kind, credential_token_id
      from moderation_events where target_user_id = ${member} order by created_at, id
    `;
    const before = await history();

    await expect((await arrange(owner))()).resolves.toMatchObject({ kind: "ok" });

    const [freed, after] = [ended === "own", ended === "own" ? "ACTIVE" : state];
    const [request] = await sql`select id, decided_by from sanction_contest_requests where account_id = ${owner.ownerId}`;
    expect((await history()).slice(before.length)).toEqual(ended === "derived" ? [] : [{
      actor_id: request?.decided_by ?? owner.moderatorId, audit_id: null, prior_state: state, new_state: after, reason: "Decided.",
      owner_sanction_event_id: owner.eventId, contest_request_id: request?.id ?? null,
      credential_kind: request ? null : "token", credential_token_id: request ? null : owner.tokenId,
    }]);
    expect(await targetState(member)).toEqual({ state: after, confirmedCount: rank(state) + 1 });
    await expect(sql`select participation_eligible_at(${member}, clock_timestamp()) as eligible`).resolves.toEqual([{ eligible: freed }]);
    expect(await repositoryStates(member)).toEqual([{ id: owner.repositoryId, active: freed }]);
    expect(await listed()).toEqual(freed ? [] : [own]);
    if (freed) return;
    await expect(contestMember(own)).resolves.toMatchObject({ kind: "ok" });
    expect(await targetState(member)).toEqual({ state: "ACTIVE", confirmedCount: rank(state) + 1 });
  });

  it("gives a member its own recalibration back when the owner's ban above it is reversed, until that is closed", async () => {
    const owner = await ownerSanctionFixture("BANNED");
    const member = owner.memberId;
    await escalate(owner, member);
    const own = await escalate(owner, member);
    await owner.apply();
    expect(await targetState(member)).toEqual({ state: "BANNED", confirmedCount: 2 });

    await expect(owner.store.reverseBan(decisionOn(owner))).resolves.toMatchObject({ kind: "ok", value: { targetState: "ACTIVE" } });
    expect(await targetState(member)).toEqual({ state: "RECALIBRATING", confirmedCount: 2 });
    expect(await sanctionDeactivationFlags(member)).toEqual([{ id: owner.repositoryId, active: false, sanctionDeactivated: true }]);
    expect(await fileable(member)).toEqual([[own, "RECALIBRATING"]]);
    await expect(owner.store.closeRecalibration({ ...decisionOn(owner), targetAccountId: member }))
      .resolves.toMatchObject({ kind: "ok", value: { targetState: "ACTIVE", reactivatedRepositoryCount: 1 } });
    expect(await targetState(member)).toEqual({ state: "ACTIVE", confirmedCount: 2 });
    expect(await sanctionDeactivationFlags(member)).toEqual([{ id: owner.repositoryId, active: true, sanctionDeactivated: false }]);
  });

  it.each([["before", "WARNED", "ACTIVE"], ["after", "UNDER_AUDIT", "UNDER_AUDIT"]] as const)(
    "ends a member's derived warning with the owner's sanction when an audit of the member is dismissed %s it", async (when, prior, lifted) => {
      const owner = await ownerSanctionFixture("WARNED");
      const member = owner.memberId;
      await owner.apply();
      const { id: auditId } = await (await auditOpener(owner.store, "cited", owner.moderatorId, member)).open();
      const dismiss = () => owner.store.dismissAccountAudit({ ...decisionOn(owner), auditId });
      if (when === "before") await expect(dismiss()).resolves.toMatchObject({ kind: "ok", value: { targetState: "WARNED" } });
      await escalate(owner);

      await expect(owner.store.closeRecalibration(decisionOn(owner))).resolves.toMatchObject({ kind: "ok" });
      expect(await targetState(member)).toEqual({ state: lifted, confirmedCount: 0 });
      await expect(sql`select prior_state, new_state from moderation_events where target_user_id = ${member} and owner_sanction_event_id = ${owner.eventId} order by created_at offset 1`)
        .resolves.toEqual([{ prior_state: prior, new_state: lifted }]);
      if (when === "after") await expect(dismiss()).resolves.toMatchObject({ kind: "ok", value: { targetState: "ACTIVE" } });
      expect(await targetState(member)).toEqual({ state: "ACTIVE", confirmedCount: 0 });
    });

  it.each([[1, "its"], [0, "its"], [3, "its"], [1, "no"], [0, "no"]] as const)("keeps a member's derived ban over its first own audit, whose warning alone is left when the owner's ban is reversed, with a stored count of %i and %s level recorded", async (confirmedCount, recorded) => {
    const owner = await ownerSanctionFixture("BANNED");
    const member = owner.memberId;
    await owner.apply();
    const [derived] = await fileable(member);
    const own = await escalate(owner, member);
    if (recorded === "no") await eraseLevels(member);
    await sql`update users set confirmed_miscalibration_count = ${confirmedCount} where id = ${member}`;

    expect((await standingSanctions(sql, member)).map(({ source, state }) => [source, state])).toEqual([[owner.ownerId, "BANNED"], [member, "WARNED"]]);
    expect((await listBannedAccounts()).map(({ id }) => id)).toEqual(expect.arrayContaining([owner.ownerId, member]));
    expect(await targetState(member)).toEqual({ state: "BANNED", confirmedCount });
    expect(await repositoryStates(member)).toEqual([{ id: owner.repositoryId, active: false }]);
    await expect(sql`select participation_eligible_at(${member}, clock_timestamp()) as eligible`).resolves.toEqual([{ eligible: false }]);
    expect(await fileable(member)).toEqual([derived]);
    await expect(owner.store.reverseBan({ ...decisionOn(owner), targetAccountId: member })).resolves.toEqual({ kind: "invalid_state" });
    await expect(owner.store.reverseBan(decisionOn(owner))).resolves.toMatchObject({ kind: "ok" });
    expect(await targetState(member)).toEqual({ state: "WARNED", confirmedCount });
    expect((await standingSanctions(sql, member)).map(({ eventId, state }) => [eventId, state])).toEqual([[own, "WARNED"]]);
    expect(await repositoryStates(member)).toEqual([{ id: owner.repositoryId, active: true }]);
  });

  it.each([
    ...(["every", "no"] as const).flatMap((recorded) => [
      [recorded, 1, 0, "alone", 1, "WARNED", "WARNED"], [recorded, 2, 1, "alone", 2, "RECALIBRATING", "RECALIBRATING"], [recorded, 2, 0, "alone", 1, "RECALIBRATING", "WARNED"],
      [recorded, 1, 0, "alone", 0, "WARNED", "WARNED"], [recorded, 2, 0, "alone", 0, "RECALIBRATING", recorded === "every" ? "WARNED" : "RECALIBRATING"],
    ] as const),
    ["every", 1, 0, "alone", 2, "WARNED", "WARNED"], ["every", 1, 0, "beneath its owner's recalibration", 0, "WARNED", "WARNED"], ["only the last", 2, 0, "alone", 1, "RECALIBRATING", "WARNED"],
  ] as const)("keeps each own sanction on its event, %s level recorded, with %i confirmed, the count set to %i, one more confirmed %s and a count of %i", async (recorded, confirmed, lowered, where, left, first, second) => {
    const owner = await ownerSanctionFixture("RECALIBRATING");
    const account = owner.memberId;
    const setCount = (count: number) => sql`update users set confirmed_miscalibration_count = ${count} where id = ${account}`;
    const own = async () => (await standingSanctions(sql, account)).map(({ eventId, state }) => [eventId, state]);
    let before = "";
    for (let index = 0; index < confirmed; index += 1) before = await escalate(owner, account);
    if (recorded !== "every") await eraseLevels(account);
    const grantFirst = first === "WARNED" ? null : await contestDecision(owner, "GRANTED", account, before);
    await setCount(lowered);
    if (where !== "alone") await expect(owner.apply()).resolves.toMatchObject({ kind: "ok" });
    const last = await escalate(owner, account);
    if (recorded === "no") await eraseLevels(account);
    if (where !== "alone") await expect(owner.store.closeRecalibration(decisionOn(owner))).resolves.toMatchObject({ kind: "ok" });
    await setCount(left);

    expect(await own()).toEqual([[before, first], [last, second]]);
    for (const [ownerSanctionEventId, targetState] of [[before, first], [last, second]]) {
      await expect(owner.apply({ memberAccountId: await joinTeamOf(account), ownerSanctionEventId })).resolves.toMatchObject({ kind: "ok", value: { targetState } });
    }
    if (grantFirst === null) return;
    await expect(grantFirst()).resolves.toMatchObject({ kind: "ok" });
    expect(await own()).toEqual([[last, second]]);
    expect(await targetState(account)).toEqual({ state: second, confirmedCount: left });
  });

  it.each([
    ...(["every", "no"] as const).flatMap((recorded) => [
      [recorded, "BANNED", "reverseBan", 0, 2, 0, 0, 0, "RECALIBRATING"], [recorded, "RECALIBRATING", "closeRecalibration", 0, 1, 0, 2, 2, "RECALIBRATING"],
      [recorded, "BANNED", "reverseBan", 0, 3, 0, 0, 0, "BANNED"], [recorded, "BANNED", "reverseBan", 0, 2, 2, 0, 2, "RECALIBRATING"],
    ] as const),
    ...[2, 1, 0].map((left) => ["every", "RECALIBRATING", "closeRecalibration", 0, 2, 2, 0, left, "RECALIBRATING"] as const),
    ...[3, 1, 0].map((left) => ["every", "BANNED", "reverseBan", 0, 2, 2, 0, left, "RECALIBRATING"] as const),
    ["every", "BANNED", "reverseBan", 2, 1, 3, 0, 1, "BANNED"], ["only the last", "RECALIBRATING", "closeRecalibration", 0, 1, 1, 1, 2, "RECALIBRATING"],
  ] as const)(
    "with %s level recorded, keeps a member's own sanction beside its owner's %s, and contestable after its %s, from a count of %i with %i confirmed, the count set to %i, %i more confirmed and a count of %i after", async (recorded, state, lift, start, before, lowered, after, left, level) => {
      const owner = await ownerSanctionFixture(state);
      const member = owner.memberId;
      const setCount = (count: number) => sql`update users set confirmed_miscalibration_count = ${count} where id = ${member}`;
      await setCount(start);
      await owner.apply();
      const [[derived]] = await fileable(member);
      let own = "";
      for (let index = 0; index < before; index += 1) own = await escalate(owner, member);
      if (recorded !== "every") await eraseLevels(member);
      await setCount(lowered);
      for (let index = 0; index < after; index += 1) own = await escalate(owner, member);
      if (recorded === "no") await eraseLevels(member);

      expect((await standingSanctions(sql, member)).map((sanction) => [sanction.eventId, sanction.state])).toEqual([[derived, state], [own, level]]);
      await expect(owner.store[lift](decisionOn(owner))).resolves.toMatchObject({ kind: "ok" });
      expect(await targetState(member)).toEqual({ state: level, confirmedCount: lowered + after });
      expect(await repositoryStates(member)).toEqual([{ id: owner.repositoryId, active: false }]);
      expect(await fileable(member)).toEqual([[own, level]]);
      const grantOwn = await contestDecision(owner, "GRANTED", member, own);
      await setCount(left);
      expect(await targetState(member)).toEqual({ state: level, confirmedCount: left });
      expect.soft(await fileable(member)).toEqual([[own, level]]);
      await expect(grantOwn()).resolves.toMatchObject({ kind: "ok" });
      expect.soft(await targetState(member)).toEqual({ state: "ACTIVE", confirmedCount: left });
      expect.soft(await repositoryStates(member)).toEqual([{ id: owner.repositoryId, active: true }]);
    });

  it.each([
    ["RECALIBRATING", "closeRecalibration", "every", listRecalibratingAccounts, { reactivatedRepositoryCount: 0 }],
    ["RECALIBRATING", "closeRecalibration", "no", listRecalibratingAccounts, { reactivatedRepositoryCount: 0 }],
    ["BANNED", "reverseBan", "every", listBannedAccounts, { reactivatedRepositories: [] }],
    ["BANNED", "reverseBan", "no", listBannedAccounts, { reactivatedRepositories: [] }],
  ] as const)(
    "lists as its own and ends only the member's own %s on its %s, with %s level recorded, and the derived one with the owner's", async (state, lift, recorded, list, nothingBack) => {
      const owner = await ownerSanctionFixture(state);
      const member = owner.memberId;
      await owner.apply();
      const [derived] = await fileable(member);
      const end = (targetAccountId: string) => owner.store[lift]({ ...decisionOn(owner), targetAccountId });
      const listed = async (accountId: string) => (await list()).find(({ id }) => id === accountId);
      const [{ ownerLogin }] = await sql<{ ownerLogin: string }[]>`select github_login as "ownerLogin" from users where id = ${owner.ownerId}`;
      const [derivedOnly, besideDerived] = [false, true].map((ownSanction) => ({ ownSanction, ownerLogins: [ownerLogin] }));
      expect(await listed(owner.ownerId)).toMatchObject({ ownSanction: true, ownerLogins: [] });
      expect(await listed(member)).toMatchObject(derivedOnly);
      await expect(end(member)).resolves.toEqual({ kind: "not_found" });
      await escalate(owner, member);
      expect(await listed(member)).toMatchObject(derivedOnly);
      await expect(end(member)).resolves.toEqual({ kind: "invalid_state" });
      await sql`update users set confirmed_miscalibration_count = ${rank(state)} where id = ${member}`;
      const through = { memberAccountId: await joinTeamOf(member), ownerSanctionEventId: await escalate(owner, member) };
      if (recorded === "no") await eraseLevels(member);
      expect(await fileable(member)).toHaveLength(2);
      await expect(owner.apply(through)).resolves.toMatchObject({ kind: "ok", value: { targetState: state } });

      expect(await listed(member)).toMatchObject(besideDerived);
      await expect(end(member)).resolves.toMatchObject({ kind: "ok", value: { priorState: state, targetState: state, ...nothingBack } });
      expect(await fileable(member)).toEqual([derived]);
      expect(await targetState(through.memberAccountId)).toEqual({ state: "ACTIVE", confirmedCount: 0 });
      expect(await listed(member)).toMatchObject(derivedOnly);
      await expect(end(member)).resolves.toEqual({ kind: "invalid_state" });
      await expect(end(owner.ownerId)).resolves.toMatchObject({ kind: "ok" });
      expect(await targetState(member)).toEqual({ state: "ACTIVE", confirmedCount: rank(state) + 1 });
      expect(await repositoryStates(member)).toEqual([{ id: owner.repositoryId, active: true }]);
    });

  it.each([["own", "RECALIBRATING", "BANNED", "ACTIVE"], ["own", "BANNED", "BANNED", "ACTIVE"], ["derived", "RECALIBRATING", "RECALIBRATING", "RECALIBRATING"]] as const)(
    "ends the %s one of a derived ban and an own %s on its granted contest, and what was sanctioned through the last own one", async (contested, level, granted, reversed) => {
      const owner = await ownerSanctionFixture("BANNED");
      const member = owner.memberId;
      await owner.apply();
      const [[derived]] = await fileable(member);
      await sql`update users set confirmed_miscalibration_count = ${rank(level)} where id = ${member}`;
      const [own, through] = [await escalate(owner, member), await joinTeamOf(member)];
      await owner.apply({ memberAccountId: through, ownerSanctionEventId: own });
      const standing = [[own, level], [derived, "BANNED"]];
      expect(await fileable(member)).toEqual(standing);
      const decide = await contestDecision(owner, "GRANTED", member, { own, derived }[contested]);
      const queued = (await new PostgresSanctionContestStore(sql).listOpenContestRequests()).filter(({ accountId }) => accountId === member);
      expect(queued).toMatchObject([{ sanctionState: contested === "own" ? level : "BANNED" }]);

      await expect(decide()).resolves.toMatchObject({ kind: "ok" });
      expect(await targetState(member)).toEqual({ state: granted, confirmedCount: rank(level) + 1 });
      expect(await fileable(member)).toEqual(standing.filter(([id]) => id !== { own, derived }[contested]));
      const [{ id: request }] = await sql`select id from sanction_contest_requests where account_id = ${member}`;
      const events = await sql`select id from moderation_events where target_user_id = ${member} and contest_request_id = ${request}`;
      expect(events).toHaveLength(contested === "own" ? 2 : 3);
      const throughState = { state: contested === "own" ? "ACTIVE" : level, confirmedCount: 0 };
      expect(await targetState(through)).toEqual(throughState);
      await expect(liftsOf([through])).resolves.toMatchObject(contested === "own" ? [{ owner_sanction_event_id: own, contest_request_id: request }] : []);
      await expect(owner.store.reverseBan(decisionOn(owner))).resolves.toMatchObject({ kind: "ok" });
      expect(await targetState(through)).toEqual(throughState);
      expect(await targetState(member)).toEqual({ state: reversed, confirmedCount: rank(level) + 1 });
      expect(await repositoryStates(member)).toEqual([{ id: owner.repositoryId, active: contested === "own" }]);
    });

  it("sets a member to the warning its owner holds on its own, not to the ban above it, and only once", async () => {
    const lead = await ownerSanctionFixture("BANNED");
    await lead.apply();
    const own = await escalate(lead, lead.memberId);
    const memberId = await joinTeamOf(lead.memberId);

    await expect(lead.apply({ memberAccountId: memberId, ownerSanctionEventId: own })).resolves.toMatchObject({ kind: "ok", value: { targetState: "WARNED" } });
    expect([await targetState(lead.memberId), await targetState(memberId)]).toEqual([{ state: "BANNED", confirmedCount: 1 }, { state: "WARNED", confirmedCount: 0 }]);
    await (await auditOpener(lead.store, "cited", lead.moderatorId, memberId)).open();
    await expect(lead.apply({ memberAccountId: memberId, ownerSanctionEventId: own })).resolves.toEqual({ kind: "invalid_state" });
  });

  it("lifts with a closed recalibration its derived members, bringing back no repository for a warned one", async () => {
    const owner = await ownerSanctionFixture("WARNED");
    const [w, r] = [owner.memberId, await joinTeamOf(owner.ownerId)];
    const rRepository = await insertRepository(r);
    await sql`update registered_repositories set active = false where id = ${owner.repositoryId}`;
    await owner.apply();
    const recalibrating = await escalate(owner);
    expect(await targetState(w)).toEqual({ state: "WARNED", confirmedCount: 0 });
    await owner.apply({ memberAccountId: r, ownerSanctionEventId: recalibrating });
    const plan = "The owner's recalibration plan.";

    await expect(owner.store.closeRecalibration({ actorId: owner.moderatorId, targetAccountId: owner.ownerId, plan, credential: { kind: "token", tokenId: owner.tokenId } }))
      .resolves.toMatchObject({ kind: "ok" });
    expect([await targetState(w), await targetState(r)]).toEqual([{ state: "ACTIVE", confirmedCount: 0 }, { state: "ACTIVE", confirmedCount: 0 }]);
    const lift = (target: string, prior: string, cited: string) => ({ target_user_id: target, actor_id: owner.moderatorId, audit_id: null, prior_state: prior,
      reason: plan, owner_sanction_event_id: cited, contest_request_id: null, credential_kind: "token", credential_token_id: owner.tokenId });
    await expect(liftsOf([w, r])).resolves.toEqual([lift(r, "RECALIBRATING", recalibrating), lift(w, "WARNED", owner.eventId)]);
    expect([await repositoryStates(w), await repositoryStates(r)]).toEqual([[{ id: owner.repositoryId, active: false }], [{ id: rRepository, active: true }]]);
  });

  it.each([
    ["a substantiation", "WARNED", "ownerId", "ownerId", "RECALIBRATING", substantiation],
    ["a closed recalibration", "RECALIBRATING", "ownerId", "ownerId", "ACTIVE", async (owner: OwnerSanctionFixture) => () => owner.store.closeRecalibration(decisionOn(owner))],
    ["a reversed ban", "BANNED", "ownerId", "ownerId", "ACTIVE", async (owner: OwnerSanctionFixture) => () => owner.store.reverseBan(decisionOn(owner))],
    ["a granted contest", "BANNED", "ownerId", "ownerId", "ACTIVE", (owner: OwnerSanctionFixture) => contestDecision(owner, "GRANTED")],
    ["a member's derived lift", "BANNED", "memberId", "memberId", "ACTIVE", derivedLift],
    ["an owner sanction", "BANNED", "memberId", "memberId", "BANNED", async (owner: OwnerSanctionFixture) => () => owner.apply()],
    ["an owner sanction whose owner the publication names", "BANNED", "memberId", "ownerId", "BANNED", async (owner: OwnerSanctionFixture) => () => owner.apply()],
    ["a re-registration", "WARNED", "ownerId", "ownerId", "WARNED", async (owner: OwnerSanctionFixture, repositoryId: string) => {
      const [row] = await sql`update registered_repositories set active = false, unregistered_at = now() where id = ${repositoryId} returning github_repository_id, owner_name`;
      return () => new PostgresRepositoryStore(sql).createRepository({ githubRepositoryId: Number(row.github_repository_id), ownerName: row.owner_name, sponsorId: owner.ownerId,
        visibility: "PUBLIC", githubWebhookId: null, registrationMethod: "app", webhookCredential: null, difficultyScheme: difficultyScheme() }).then((created) => ({ kind: created && "ok" }));
    }],
  ] as const)("lets %s and a running publication of a repository it changes both succeed", async (_label, ownerState, sponsor, named, state, arrange) => {
    const [owner, { repositoryId, store, fold }] = [await ownerSanctionFixture(ownerState), await materializeRepositoryFixture(sql)];
    await sql`update registered_repositories set sponsor_id = ${owner[sponsor]} where id = ${repositoryId}`;
    if (state === "ACTIVE") await sql`update registered_repositories set active = false, sanction_deactivated_at = now() where id = ${repositoryId}`;
    const [decide, runId] = [await arrange(owner, repositoryId), await store.beginRun(repositoryId)];
    const release = await holding(sql, (tx) => tx`select 1 from issues where repository_id = ${repositoryId} for update`);
    const publication = store.withRepositoryReconciliation(repositoryId, () => store.materialize({ repositoryId, runId,
      fold: { ...fold, issues: fold.issues.map((issue) => ({ ...issue, title: "Retitled" })) },
      cost: { sponsorId: owner[named], completedAt: new Date(), observedCost: 1, observedResponses: 1, unmeasuredResponses: 0 } }));
    expect(await finishedUnblocked(sql, publication, 1)).toBe(false);
    const decision = decide();
    expect(await finishedUnblocked(sql, decision)).toBe(false);
    await release();

    await expect(Promise.all([publication, decision])).resolves.toMatchObject([{}, { kind: "ok" }]);
    expect(await targetState(owner[sponsor])).toMatchObject({ state });
    expect(await repositoryStates(owner[sponsor])).toContainEqual({ id: repositoryId, active: isParticipationEligible(state) });
  });

  // The claim takes every repository by id and stops at the held one, so it still lacks the decision's first-stored repository.
  it.each([["a substantiation", "WARNED", "ownerId", substantiation], ["a member's derived lift", "BANNED", "memberId", derivedLift]] as const)(
    "lets %s and an identity claim both succeed over repositories stored against their id order", async (_label, ownerState, lowest, arrange) => {
      const [owner, suffix] = [await ownerSanctionFixture(ownerState), randomUUID().slice(1)];
      await sql`vacuum full registered_repositories`; // With no free space left, rows are stored in insertion order.
      const highestId = await insertRepository(owner.ownerId, `f${suffix}`);
      const [lowestId, heldId] = [await insertRepository(owner[lowest], `0${suffix}`), await insertRepository(owner.moderatorId, `8${suffix}`)];
      if (ownerState === "BANNED") await sql`update registered_repositories set active = false, sanction_deactivated_at = now() where id = ${highestId}`;
      const decide = await arrange(owner);
      const release = await holding(sql, (tx) => tx`select 1 from registered_repositories where id = ${heldId} for update`);
      const claim = claimGitHubIdentity(sql, await insertUser("MEMBER"), nextExternalId());
      expect(await finishedUnblocked(sql, claim, 1)).toBe(false);
      const decision = decide();
      expect(await finishedUnblocked(sql, decision)).toBe(false);
      await release();

      await expect(Promise.all([claim, decision])).resolves.toMatchObject([undefined, { kind: "ok" }]);
      expect(await sql`select distinct active from registered_repositories where id in (${highestId}, ${lowestId})`).toEqual([{ active: ownerState === "BANNED" }]);
    });

  // The first side stops at its insert into the held table; the ban starts before that insert and waits for the account it holds.
  it.each([
    ["a substantiation", "a reversed ban", async (owner) => [() => owner.store.reverseBan(decisionOn(owner)), await substantiation(owner)]],
    ["a substantiation", "a denied contest of a reversed ban", async (owner) => {
      const sides = [await contestDecision(owner, "DENIED"), await substantiation(owner)];
      await owner.store.reverseBan(decisionOn(owner));
      return sides;
    }],
    ["an owner sanction", "a reversed ban", async (owner) => {
      const lead = await ownerSanctionFixture("BANNED");
      await sql`update team_memberships set left_at = now() where user_id = ${owner.ownerId}`;
      await sql`insert into team_memberships (team_id, user_id) select id, ${owner.ownerId} from teams where lead_id = ${lead.ownerId}`;
      return [() => owner.store.reverseBan(decisionOn(owner)), () => lead.apply({ memberAccountId: owner.ownerId })];
    }],
  ] as [string, string, (owner: OwnerSanctionFixture) => Promise<(() => Promise<{ kind: string }>)[]>][])("bans by %s that waited for %s, as the newest event", async (_ban, _first, arrange) => {
    const owner = await ownerSanctionFixture("BANNED");
    const [first, ban] = await arrange(owner);
    const release = await holding(sql, (tx) => tx`lock table moderation_events in share mode`);
    const holder = first!();
    expect(await finishedUnblocked(sql, holder, 1)).toBe(false);
    const banned = ban!();
    expect(await finishedUnblocked(sql, banned)).toBe(false);
    await release();

    await expect(Promise.all([holder, banned])).resolves.toMatchObject([{ kind: "ok" }, { kind: "ok" }]);
    await expect(sql`select enforcement_state, participation_eligible_at(users.id, clock_timestamp()) as eligible, prior_state, new_state
      from users join moderation_events as events on target_user_id = users.id where users.id = ${owner.ownerId}
      order by events.created_at desc, events.id desc limit 1`)
      .resolves.toEqual([{ enforcement_state: "BANNED", eligible: false, prior_state: "ACTIVE", new_state: "BANNED" }]);
  });

  it("locks account and audit transitions, preserves evidence, and applies the account-level enforcement ladder", async () => {
    const moderatorId = await insertUser("MODERATOR");
    const targetId = await insertUser("MEMBER");
    const primaryRepositoryId = await insertRepository(targetId);
    const secondaryRepositoryId = await insertRepository(targetId);
    const insertedPairs = await insertCalibrationPairs({ targetId, repositoryId: primaryRepositoryId, count: 10 });

    const store = new PostgresModerationStore(sql);
    const sampleStartedAt = "2020-01-01T00:00:00.000Z";
    const sampleEndedAt = "2030-01-01T00:00:00.000Z";
    const loaded = await store.loadCalibrationCohort({ targetAccountId: targetId, repositoryId: primaryRepositoryId, sampleStartedAt, sampleEndedAt });

    expect(loaded).not.toBeNull();
    expect(loaded).toEqual(insertedPairs);
    expect(loaded?.selfWorkPairs).toHaveLength(10);
    expect(loaded?.outsiderSettlementPairs).toHaveLength(10);

    const openInput = auditInput({
      actorId: moderatorId,
      targetAccountId: targetId,
      repositoryId: primaryRepositoryId,
      sampleStartedAt,
      sampleEndedAt,
      selfWorkPairs: loaded!.selfWorkPairs,
      outsiderSettlementPairs: loaded!.outsiderSettlementPairs,
    });
    const substantiate = (auditId: string, reason: string) => store.substantiateAccountAudit({ actorId: moderatorId, auditId, reason, credential: null });
    const closePlan = (plan: string) => store.closeRecalibration({ actorId: moderatorId, targetAccountId: targetId, plan, credential: null });
    const settlementsBefore = await settlementFacts();
    const ledgerBefore = await ledgerFacts();
    const selfWorkBefore = await sql<{ count: number }[]>`
      select count(*)::integer as count from self_work_calibrations where user_id = ${targetId}
    `;

    const opened = await store.openAccountAudit(openInput);
    expect(opened.kind).toBe("ok");
    if (opened.kind !== "ok") {
      throw new Error("Expected the initial audit to open.");
    }
    expect(await targetState(targetId)).toEqual({ state: "UNDER_AUDIT", confirmedCount: 0 });
    await expect(store.openAccountAudit(openInput)).resolves.toEqual({ kind: "conflict" });

    const concurrentSubstantiations = await Promise.all([
      substantiate(opened.value.id, "The first independently reviewed cohort confirms the pattern."),
      substantiate(opened.value.id, "The competing transition must not increment the count twice."),
    ]);
    expect(concurrentSubstantiations.map((result) => result.kind).sort()).toEqual(["conflict", "ok"]);
    expect(await targetState(targetId)).toEqual({ state: "WARNED", confirmedCount: 1 });
    expect(await repositoryStates(targetId)).toEqual(expectedRepositoryStates([
      { id: primaryRepositoryId, active: true },
      { id: secondaryRepositoryId, active: true },
    ]));
    await expect(closePlan("This must not close before the account enters recalibration.")).resolves.toEqual({ kind: "invalid_state" });

    const reopenedForDismissal = await openAudit(store, openInput);
    const dismissed = await store.dismissAccountAudit({
      actorId: moderatorId,
      auditId: reopenedForDismissal.id,
      reason: "The second review did not establish an account-level pattern.",
      credential: null,
    });
    expect(dismissed).toMatchObject({ kind: "ok", value: { state: "DISMISSED", targetState: "WARNED" } });
    expect(await targetState(targetId)).toEqual({ state: "WARNED", confirmedCount: 1 });

    const reopenedForRecalibration = await openAudit(store, openInput);
    const recalibrating = await substantiate(reopenedForRecalibration.id, "The second confirmed account-level pattern requires recalibration.");
    expect(recalibrating).toMatchObject({
      kind: "ok",
      value: { state: "SUBSTANTIATED", targetState: "RECALIBRATING", confirmedPatternCount: 2 },
    });
    expect(await targetState(targetId)).toEqual({ state: "RECALIBRATING", confirmedCount: 2 });
    expect(await repositoryStates(targetId)).toEqual(expectedRepositoryStates([{ id: primaryRepositoryId, active: false }, { id: secondaryRepositoryId, active: false }]));

    const closed = await closePlan("Compare each opening label with ten completed contributions before new sponsorship activity.");
    expect(closed).toMatchObject({
      kind: "ok",
      value: { targetState: "ACTIVE", confirmedPatternCount: 2, reactivatedRepositoryCount: 2 },
    });
    expect(await targetState(targetId)).toEqual({ state: "ACTIVE", confirmedCount: 2 });
    expect(await repositoryStates(targetId)).toEqual(expectedRepositoryStates([
      { id: primaryRepositoryId, active: true },
      { id: secondaryRepositoryId, active: true },
    ]));

    const reopenedForBan = await openAudit(store, openInput);
    const banned = await substantiate(reopenedForBan.id, "The third confirmed account-level pattern requires a ban.");
    expect(banned).toMatchObject({
      kind: "ok",
      value: { targetState: "BANNED", confirmedPatternCount: 3 },
    });
    expect(await targetState(targetId)).toEqual({ state: "BANNED", confirmedCount: 3 });
    expect(await repositoryStates(targetId)).toEqual(expectedRepositoryStates([
      { id: primaryRepositoryId, active: false },
      { id: secondaryRepositoryId, active: false },
    ]));

    const registrationStore = new PostgresRepositoryStore(sql);
    await expect(registrationStore.getEnforcementState(targetId)).resolves.toBe("BANNED");
    await expect(
      registrationStore.createRepository({
        webhookCredential: null,
        githubRepositoryId: nextExternalId(),
        ownerName: "example/banned-registration",
        sponsorId: targetId,
        visibility: "PUBLIC",
        githubWebhookId: nextExternalId(),
        registrationMethod: "oauth_hook" as const,
        difficultyScheme: difficultyScheme(),
      }),
    ).rejects.toBeInstanceOf(RepositoryRegistrationEnforcementError);

    expect(await settlementFacts()).toEqual(settlementsBefore);
    expect(await ledgerFacts()).toEqual(ledgerBefore);
    await expect(sql<{ count: number }[]>`
      select count(*)::integer as count from self_work_calibrations where user_id = ${targetId}
    `).resolves.toEqual(selfWorkBefore);

    const events = await sql<{
      actor_id: string;
      prior_state: string;
      new_state: string;
      reason: string;
      cohort_definition: {
        sampleStartedAt?: unknown;
        sampleEndedAt?: unknown;
        selfWorkPairs?: Array<{ proofSha256?: unknown; mergedAt?: unknown }>;
        outsiderSettlementPairs?: Array<{ proofSha256?: unknown; mergedAt?: unknown }>;
      };
      cohort_statistics: { selfWork?: { count?: number }; outsider?: { count?: number } };
      recalibration_plan: string | null;
    }[]>`
      select actor_id, prior_state, new_state, reason, cohort_definition, cohort_statistics, recalibration_plan
      from moderation_events
      where target_user_id = ${targetId}
      order by created_at, id
    `;
    expect(events).toHaveLength(9);
    expect(events.every((event) => event.actor_id === moderatorId && event.reason.trim().length > 0)).toBe(true);
    expect(events.every((event) => event.cohort_definition.selfWorkPairs?.length === 10)).toBe(true);
    expect(events.every((event) => event.cohort_definition.outsiderSettlementPairs?.length === 10)).toBe(true);
    expect(events.every((event) => event.cohort_definition.selfWorkPairs?.every((pair) => typeof pair.proofSha256 === "string"))).toBe(true);
    expect(events.every((event) => event.cohort_definition.outsiderSettlementPairs?.every((pair) => typeof pair.proofSha256 === "string"))).toBe(true);
    expect(events.every((event) => event.cohort_definition.sampleStartedAt === sampleStartedAt)).toBe(true);
    expect(events.every((event) => event.cohort_definition.sampleEndedAt === sampleEndedAt)).toBe(true);
    expect(events.every((event) => event.cohort_definition.selfWorkPairs?.every((pair) => typeof pair.mergedAt === "string"))).toBe(true);
    expect(events.every((event) => event.cohort_definition.outsiderSettlementPairs?.every((pair) => typeof pair.mergedAt === "string"))).toBe(true);
    expect(events.every((event) => event.cohort_statistics.selfWork?.count === 10)).toBe(true);
    expect(events.every((event) => event.cohort_statistics.outsider?.count === 10)).toBe(true);
    expect(events).toContainEqual(
      expect.objectContaining({
        prior_state: "RECALIBRATING",
        new_state: "ACTIVE",
        recalibration_plan: "Compare each opening label with ten completed contributions before new sponsorship activity.",
      }),
    );
  }, 60_000);

  it.each((["cohort", "cited"] as const).flatMap((evidence) => ([
    ["ACTIVE", 0, "UNDER_AUDIT", true, "WARNED"],
    ["WARNED", 1, "UNDER_AUDIT", true, "RECALIBRATING"],
    ["UNDER_AUDIT", 1, "UNDER_AUDIT", true, "RECALIBRATING"],
    ["RECALIBRATING", 2, "RECALIBRATING", false, "BANNED"],
    ["BANNED", 3, "BANNED", false, "BANNED"],
  ] as const).map((row) => [evidence, ...row] as const)))("opening a %s audit preserves participation restrictions for %s", async (
    evidence, priorState, confirmedCount, openedState, eligible, substantiatedState,
  ) => {
    const moderatorId = await insertUser("MODERATOR");
    const targetId = await insertUser("MEMBER");
    const store = new PostgresModerationStore(sql);
    const { open, citedRecords } = await auditOpener(store, evidence, moderatorId, targetId);
    await sql`
      update users
      set enforcement_state = ${priorState}, confirmed_miscalibration_count = ${confirmedCount}
      where id = ${targetId}
    `;
    // A cited audit's events carry no cohort: the columns keep their '{}' default.
    const bare = evidence === "cited";

    const opened = await open();
    expect(await targetState(targetId)).toEqual({ state: openedState, confirmedCount });
    expect(opened).toMatchObject({
      state: "OPEN", targetState: openedState, confirmedPatternCount: confirmedCount, citedRecords,
    });
    expect(isParticipationEligible(opened.targetState)).toBe(eligible);
    await expect(sql`
      select state, prior_enforcement_state from calibration_audits where id = ${opened.id}
    `).resolves.toEqual([{ state: "OPEN", prior_enforcement_state: priorState }]);
    await expect(sql`
      select prior_state, new_state, confirmed_state, cohort_definition = '{}' as bare from moderation_events where audit_id = ${opened.id}
    `).resolves.toEqual([{ prior_state: priorState, new_state: openedState, confirmed_state: null, bare }]);
    await expect(sql`
      select participation_eligible_at(${targetId}, now()) as eligible
    `).resolves.toEqual([{ eligible }]);

    const dismissed = await store.dismissAccountAudit({
      actorId: moderatorId,
      auditId: opened.id,
      reason: "This cohort did not substantiate another pattern.",
      credential: null,
    });
    expect(dismissed).toMatchObject({
      kind: "ok",
      value: { state: "DISMISSED", targetState: priorState, confirmedPatternCount: confirmedCount },
    });
    expect(await targetState(targetId)).toEqual({ state: priorState, confirmedCount });
    await expect(sql`
      select prior_state, new_state, confirmed_state, cohort_definition = '{}' as bare from moderation_events
      where audit_id = ${opened.id} and reason = ${"This cohort did not substantiate another pattern."}
    `).resolves.toEqual([{ prior_state: openedState, new_state: priorState, confirmed_state: null, bare }]);

    const reopened = await open();
    const substantiated = await store.substantiateAccountAudit({
      actorId: moderatorId,
      auditId: reopened.id,
      reason: "Independent review confirms another account-level pattern.",
      credential: null,
    });
    expect(substantiated).toMatchObject({
      kind: "ok",
      value: {
        state: "SUBSTANTIATED", targetState: substantiatedState, confirmedPatternCount: confirmedCount + 1,
      },
    });
    expect(await targetState(targetId)).toEqual({ state: substantiatedState, confirmedCount: confirmedCount + 1 });
    await expect(sql`
      select prior_state, new_state, confirmed_state, cohort_definition = '{}' as bare from moderation_events
      where audit_id = ${reopened.id} and reason = ${"Independent review confirms another account-level pattern."}
    `).resolves.toEqual([{ prior_state: openedState, new_state: substantiatedState, confirmed_state: substantiatedState, bare }]);
  });

  it.each(["open-then-close", "close-then-open"] as const)(
    "dismissal preserves authorized recalibration closure in %s order",
    async (order) => {
      const moderatorId = await insertUser("MODERATOR");
      const targetId = await insertUser("MEMBER");
      const repositoryId = await insertRepository(targetId);
      const store = new PostgresModerationStore(sql);
      const input = await cohortInput(moderatorId, targetId, repositoryId);
      await confirmPatterns(store, input, [1, 2]);
      expect(await targetState(targetId)).toEqual({ state: "RECALIBRATING", confirmedCount: 2 });
      expect(await repositoryStates(targetId)).toEqual([{ id: repositoryId, active: false }]);

      const openedBeforeClosure = order === "open-then-close" ? await openAudit(store, input) : null;
      await expect(store.closeRecalibration({
        actorId: moderatorId,
        targetAccountId: targetId,
        plan: "The account completed the authorized recalibration plan.",
        credential: null,
      })).resolves.toMatchObject({
        kind: "ok",
        value: { targetState: "ACTIVE", confirmedPatternCount: 2, reactivatedRepositoryCount: 1 },
      });
      expect(await targetState(targetId)).toEqual({ state: "ACTIVE", confirmedCount: 2 });
      const opened = openedBeforeClosure ?? await openAudit(store, input);
      const stateBeforeDismissal = order === "open-then-close" ? "ACTIVE" : "UNDER_AUDIT";
      await expect(sql`
        select state, prior_enforcement_state from calibration_audits where id = ${opened.id}
      `).resolves.toEqual([{
        state: "OPEN",
        prior_enforcement_state: order === "open-then-close" ? "RECALIBRATING" : "ACTIVE",
      }]);

      const dismissed = await store.dismissAccountAudit({
        actorId: moderatorId,
        auditId: opened.id,
        reason: "The overlapping audit did not substantiate another pattern.",
        credential: null,
      });

      expect.soft(await targetState(targetId)).toEqual({ state: "ACTIVE", confirmedCount: 2 });
      expect.soft(await repositoryStates(targetId)).toEqual([{ id: repositoryId, active: true }]);
      expect.soft(dismissed).toMatchObject({
        kind: "ok",
        value: { state: "DISMISSED", targetState: "ACTIVE", confirmedPatternCount: 2 },
      });
      await expect.soft(sql`
        select prior_state, new_state from moderation_events
        where audit_id = ${opened.id}
          and reason = ${"The overlapping audit did not substantiate another pattern."}
      `).resolves.toEqual([{ prior_state: stateBeforeDismissal, new_state: "ACTIVE" }]);
    },
  );

  it("reactivates the moderated repository and leaves the sponsor-unregistered one alone", async () => {
    const moderatorId = await insertUser("MODERATOR");
    const targetId = await insertUser("MEMBER");
    const moderatedRepositoryId = await insertRepository(targetId);
    const unregisteredRepositoryId = await insertRepository(targetId);
    // Closing a recalibration does not re-mint, so the webhook credential must survive both steps.
    const credential = await storeWebhookCredential(moderatedRepositoryId);
    const storedCredential = await credentialState(moderatedRepositoryId);
    const store = new PostgresModerationStore(sql);
    const input = await cohortInput(moderatorId, targetId, moderatedRepositoryId);
    await confirmPatterns(store, input, [1, 2]);
    expect(await targetState(targetId)).toEqual({ state: "RECALIBRATING", confirmedCount: 2 });
    expect(await repositoryStates(targetId)).toEqual(expectedRepositoryStates([
      { id: moderatedRepositoryId, active: false },
      { id: unregisteredRepositoryId, active: false },
    ]));
    expect(await credentialState(moderatedRepositoryId)).toEqual(storedCredential);

    // The sponsor unregisters one of the two while the account is recalibrating; the row stays
    // inactive, so closing the recalibration must not hand it back.
    const unregisteredAt = "2031-05-06T07:08:09.000Z";
    await sql`
      update registered_repositories
      set unregistered_at = ${unregisteredAt}
      where id = ${unregisteredRepositoryId}
    `;

    await expect(store.closeRecalibration({
      actorId: moderatorId,
      targetAccountId: targetId,
      plan: "The account completed the authorized recalibration plan.",
      credential: null,
    })).resolves.toMatchObject({
      kind: "ok",
      value: { targetState: "ACTIVE", confirmedPatternCount: 2, reactivatedRepositoryCount: 1 },
    });
    expect(await repositoryStates(targetId)).toEqual(expectedRepositoryStates([
      { id: moderatedRepositoryId, active: true },
      { id: unregisteredRepositoryId, active: false },
    ]));
    const [unregisteredRow] = await sql<{ unregistered_at: Date }[]>`
      select unregistered_at from registered_repositories where id = ${unregisteredRepositoryId}
    `;
    expect(toIso(unregisteredRow.unregistered_at)).toBe(unregisteredAt);
    expect(await credentialState(moderatedRepositoryId)).toEqual(storedCredential);
    const restored = await webhookStore().findWebhookCredential(credential.credentialId, "github");
    expect(restored?.secret === credential.secret).toBe(true);
  });

  // Moderation owns `active` and unregistration owns `unregistered_at`: the deactivation
  // a substantiation triggers must leave an instant the sponsor already recorded exactly
  // as it stands, not start rewriting the sponsor's departure.
  it("deactivating a sponsor's repositories leaves the recorded unregistration instant alone", async () => {
    const moderatorId = await insertUser("MODERATOR");
    const targetId = await insertUser("MEMBER");
    const repositoryId = await insertRepository(targetId);
    // The sponsor left before the moderation: one statement moves both fields, so the
    // check constraint's invariant — an active row was never unregistered — holds.
    const unregisteredAt = "2031-05-06T07:08:09.000Z";
    await sql`
      update registered_repositories
      set active = false, unregistered_at = ${unregisteredAt}
      where id = ${repositoryId}
    `;

    const store = new PostgresModerationStore(sql);
    const input = await cohortInput(moderatorId, targetId, repositoryId);
    await confirmPatterns(store, input, [1, 2]);
    // The second substantiation is the transition whose deactivation this test pins.
    expect(await targetState(targetId)).toEqual({ state: "RECALIBRATING", confirmedCount: 2 });

    const [row] = await sql<{ active: boolean; unregistered_at: Date }[]>`
      select active, unregistered_at from registered_repositories where id = ${repositoryId}
    `;
    expect(row.active).toBe(false);
    expect(toIso(row.unregistered_at)).toBe(unregisteredAt);
  });

  // The reversal route must reactivate exactly the repositories a
  // sanction deactivated, so the deactivation records which rows it flipped.
  // The flag lands only on rows the statement actually flipped: already-inactive
  // rows keep whatever their history gives them — null when moderation never
  // deactivated them, their original instant when sanctioned before, kept
  // through a later sponsor unregistration (unregistered_at owns the sponsor's
  // departure; the flag owns the sanction). Closing a recalibration clears the
  // flag on the rows it reactivates.
  it("stamps the sanction-deactivation flag only on rows the deactivation flips, keeps unregistration's hands off it, and clears it when the recalibration closes", async () => {
    const moderatorId = await insertUser("MODERATOR");
    const targetId = await insertUser("MEMBER");
    const recalibrationRepositoryId = await insertRepository(targetId);
    const unregisteredAfterStampRepositoryId = await insertRepository(targetId);
    const unregisteredBeforehandRepositoryId = await insertRepository(targetId);
    const preChangeInactiveRepositoryId = await insertRepository(targetId);
    // A row deactivated for no recorded reason before migration 060 (which does not
    // backfill: such a row cannot be attributed) starts inactive with a null flag.
    await sql`
      update registered_repositories
      set active = false
      where id = ${preChangeInactiveRepositoryId}
    `;
    // The sponsor's departure before any moderation goes through the registration
    // store; the sanction must never stamp a row the sponsor already left.
    const unregisterStore = new PostgresRepositoryStore(sql);
    await expect(unregisterStore.unregisterRepository({
      ownerName: `example/repository-${await githubRepositoryIdFor(unregisteredBeforehandRepositoryId)}`,
      sponsorId: targetId,
      provider: "github",
    })).resolves.toMatchObject({ kind: "UNREGISTERED" });

    const store = new PostgresModerationStore(sql);
    const input = await cohortInput(moderatorId, targetId, recalibrationRepositoryId);
    await confirmPatterns(store, input, [1, 2]);
    // The second substantiation is the transition whose deactivation this test pins.
    expect(await targetState(targetId)).toEqual({ state: "RECALIBRATING", confirmedCount: 2 });
    expect(await repositoryStates(targetId)).toEqual(expectedRepositoryStates([
      { id: recalibrationRepositoryId, active: false },
      { id: unregisteredAfterStampRepositoryId, active: false },
      { id: unregisteredBeforehandRepositoryId, active: false },
      { id: preChangeInactiveRepositoryId, active: false },
    ]));
    expect(await sanctionDeactivationFlags(targetId)).toEqual(expectedRepositoryStates([
      { id: recalibrationRepositoryId, active: false, sanctionDeactivated: true },
      { id: unregisteredAfterStampRepositoryId, active: false, sanctionDeactivated: true },
      { id: unregisteredBeforehandRepositoryId, active: false, sanctionDeactivated: false },
      { id: preChangeInactiveRepositoryId, active: false, sanctionDeactivated: false },
    ]));

    // The sponsor unregisters one sanctioned row: unregistered_at moves, the flag keeps
    // the instant the sanction stamped, and the BANNED deactivation below must not
    // re-stamp it — the active-only guard leaves inactive rows alone.
    const stampedFlagInstant = await sanctionDeactivatedAt(unregisteredAfterStampRepositoryId);
    await expect(unregisterStore.unregisterRepository({
      ownerName: `example/repository-${await githubRepositoryIdFor(unregisteredAfterStampRepositoryId)}`,
      sponsorId: targetId,
      provider: "github",
    })).resolves.toMatchObject({ kind: "UNREGISTERED" });

    await expect(store.closeRecalibration({
      actorId: moderatorId,
      targetAccountId: targetId,
      plan: "The account completed the authorized recalibration plan.",
      credential: null,
    })).resolves.toMatchObject({
      kind: "ok",
      value: { targetState: "ACTIVE", confirmedPatternCount: 2, reactivatedRepositoryCount: 2 },
    });
    expect(await sanctionDeactivationFlags(targetId)).toEqual(expectedRepositoryStates([
      { id: recalibrationRepositoryId, active: true, sanctionDeactivated: false },
      { id: unregisteredAfterStampRepositoryId, active: false, sanctionDeactivated: true },
      { id: unregisteredBeforehandRepositoryId, active: false, sanctionDeactivated: false },
      { id: preChangeInactiveRepositoryId, active: true, sanctionDeactivated: false },
    ]));
    // The unregistered row's flag is the same instant the sanction stamped: the
    // unregistration and the closed recalibration left it alone.
    expect(await sanctionDeactivatedAt(unregisteredAfterStampRepositoryId)).toBe(stampedFlagInstant);

    const bannedAudit = await openAudit(store, input);
    await expect(store.substantiateAccountAudit({
      actorId: moderatorId,
      auditId: bannedAudit.id,
      reason: "The third confirmed account-level pattern requires a ban.",
      credential: null,
    })).resolves.toMatchObject({ kind: "ok", value: { targetState: "BANNED", confirmedPatternCount: 3 } });
    expect(await sanctionDeactivationFlags(targetId)).toEqual(expectedRepositoryStates([
      { id: recalibrationRepositoryId, active: false, sanctionDeactivated: true },
      { id: unregisteredAfterStampRepositoryId, active: false, sanctionDeactivated: true },
      { id: unregisteredBeforehandRepositoryId, active: false, sanctionDeactivated: false },
      { id: preChangeInactiveRepositoryId, active: false, sanctionDeactivated: true },
    ]));
    // The BANNED deactivation did not re-stamp the inactive unregistered row.
    expect(await sanctionDeactivatedAt(unregisteredAfterStampRepositoryId)).toBe(stampedFlagInstant);
  });

  // The moderator's ban reversal reactivates exactly the rows the
  // sanction flagged — a row inactive for any other reason, and a row the
  // sponsor left after the sanction, stay inactive — clears the flag on what
  // it reactivates, records the BANNED → ACTIVE event with the moderator's
  // stated reason, and leaves the confirmed-pattern count alone (a later
  // substantiated audit re-bans on its own). Participation eligibility resumes
  // at the reversal event the fold's timeline replays.
  it("reverses a ban for a flagged repository scope only, records the event, and resumes eligibility at the event", async () => {
    const moderatorId = await insertUser("MODERATOR");
    const targetId = await insertUser("MEMBER");
    const sanctionedRepositoryId = await insertRepository(targetId);
    const unregisteredAfterStampRepositoryId = await insertRepository(targetId);
    const otherReasonInactiveRepositoryId = await insertRepository(targetId);
    // A row inactive for no recorded reason (deactivated before migration 060
    // existed, or by any other hand) must survive a reversal untouched.
    await sql`
      update registered_repositories
      set active = false
      where id = ${otherReasonInactiveRepositoryId}
    `;

    const store = new PostgresModerationStore(sql);
    const input = await cohortInput(moderatorId, targetId, sanctionedRepositoryId);

    const reversalReason = "The flagged pattern was re-reviewed and does not hold.";
    const reverse = (targetAccountId: string) => store.reverseBan({ actorId: moderatorId, targetAccountId, reason: reversalReason, credential: null });
    await expect(reverse(targetId)).resolves.toEqual({ kind: "invalid_state" });
    await expect(reverse(crypto.randomUUID())).resolves.toEqual({ kind: "not_found" });

    // The ladder runs through the real transitions: the second substantiation
    // deactivates and flags the registered rows, the third bans the account.
    await confirmPatterns(store, input, [1, 2]);
    expect(await targetState(targetId)).toEqual({ state: "RECALIBRATING", confirmedCount: 2 });
    // The sponsor leaves one sanctioned row after the sanction stamped it:
    // the flag keeps the sanction's instant, the departure owns the
    // inactivity, and the reversal below must not reactivate the row.
    const unregisterStore = new PostgresRepositoryStore(sql);
    await expect(unregisterStore.unregisterRepository({
      ownerName: `example/repository-${await githubRepositoryIdFor(unregisteredAfterStampRepositoryId)}`,
      sponsorId: targetId,
      provider: "github",
    })).resolves.toMatchObject({ kind: "UNREGISTERED" });
    await confirmPatterns(store, input, [3]);
    expect(await targetState(targetId)).toEqual({ state: "BANNED", confirmedCount: 3 });

    await expect(reverse(targetId)).resolves.toMatchObject({
      kind: "ok",
      value: {
        targetAccountId: targetId,
        priorState: "BANNED",
        targetState: "ACTIVE",
        confirmedPatternCount: 3,
        reactivatedRepositories: [sanctionedRepositoryId],
      },
    });
    // The count is untouched: the reversal is not a substantiation, and a
    // later substantiated audit re-bans on the figure it carried in with.
    expect(await targetState(targetId)).toEqual({ state: "ACTIVE", confirmedCount: 3 });
    expect(await sanctionDeactivationFlags(targetId)).toEqual(expectedRepositoryStates([
      { id: sanctionedRepositoryId, active: true, sanctionDeactivated: false },
      { id: unregisteredAfterStampRepositoryId, active: false, sanctionDeactivated: true },
      { id: otherReasonInactiveRepositoryId, active: false, sanctionDeactivated: false },
    ]));

    const [eligibility] = await sql<{ before_event: boolean; at_event: boolean }[]>`
      with reversal as (
        select created_at
        from moderation_events
        where target_user_id = ${targetId} and prior_state = ${"BANNED"} and new_state = ${"ACTIVE"}
        order by created_at desc, id desc
        limit 1
      )
      select
        participation_eligible_at(${targetId}, reversal.created_at - interval '1 microsecond') as before_event,
        participation_eligible_at(${targetId}, reversal.created_at) as at_event
      from reversal
    `;
    expect(eligibility).toEqual({ before_event: false, at_event: true });

    await expect(sql`
      select actor_id, prior_state, new_state, reason, recalibration_plan
      from moderation_events
      where target_user_id = ${targetId} and prior_state = ${"BANNED"} and new_state = ${"ACTIVE"}
    `).resolves.toEqual([
      {
        actor_id: moderatorId,
        prior_state: "BANNED",
        new_state: "ACTIVE",
        reason: reversalReason,
        recalibration_plan: null,
      },
    ]);

    // A banned account with no substantiated audit to anchor the event is
    // refused rather than written without its anchor.
    const anchorlessId = await insertUser("MEMBER");
    await sql`update users set enforcement_state = ${"BANNED"} where id = ${anchorlessId}`;
    await expect(reverse(anchorlessId)).resolves.toEqual({ kind: "not_found" });

    // The reversal is one-shot: the account is active now, so a second
    // reversal is refused on the state gate.
    await expect(reverse(targetId)).resolves.toEqual({ kind: "invalid_state" });
  });

  it("uses immutable merge time for identical account-wide and repository-scoped cohorts across rebuild timestamps", async () => {
    const targetId = await insertUser("MEMBER");
    const primaryRepositoryId = await insertRepository(targetId);
    const secondaryRepositoryId = await insertRepository(targetId);
    const primaryPairs = await insertCalibrationPairs({ targetId, repositoryId: primaryRepositoryId, count: 1 });
    await rebuildCalibrationFacts(primaryRepositoryId, "2040-01-01T00:00:00.000Z");
    const store = new PostgresModerationStore(sql);
    const load = (repositoryId: string | null) => store.loadCalibrationCohort({
      targetAccountId: targetId, repositoryId, sampleStartedAt: "2020-01-01T00:00:00.000Z", sampleEndedAt: "2030-01-01T00:00:00.000Z",
    });

    const scopedBeforeSecondaryMaterialization = await load(primaryRepositoryId);
    const accountWideBeforeSecondaryMaterialization = await load(null);

    expect(scopedBeforeSecondaryMaterialization).toEqual(primaryPairs);
    expect(accountWideBeforeSecondaryMaterialization).toEqual(primaryPairs);

    await rebuildCalibrationFacts(primaryRepositoryId, "2010-01-01T00:00:00.000Z");
    await expect(load(primaryRepositoryId)).resolves.toEqual(primaryPairs);
    await expect(load(null)).resolves.toEqual(primaryPairs);

    const secondaryPairs = await insertCalibrationPairs({ targetId, repositoryId: secondaryRepositoryId, count: 1 });
    const accountWide = await load(null);
    const scopedAfterSecondaryMaterialization = await load(primaryRepositoryId);

    expect(accountWide).toEqual({
      selfWorkPairs: sortCalibrationPairs([...primaryPairs.selfWorkPairs, ...secondaryPairs.selfWorkPairs]),
      outsiderSettlementPairs: sortCalibrationPairs([
        ...primaryPairs.outsiderSettlementPairs,
        ...secondaryPairs.outsiderSettlementPairs,
      ]),
    });
    expect(scopedAfterSecondaryMaterialization).toEqual(primaryPairs);
  });

  it("marks a moderator as configured by GitHub user id, not by login", async () => {
    const configuredGitHubUserId = nextExternalId();
    const [configured] = await sql<{ id: string }[]>`
      insert into users (github_user_id, github_login, role)
      values (${configuredGitHubUserId}, ${"shared-moderator-login"}, ${"MODERATOR"})
      returning id
    `;
    const [sameLogin] = await sql<{ id: string }[]>`
      insert into users (github_user_id, github_login, role)
      values (${nextExternalId()}, ${"shared-moderator-login"}, ${"MODERATOR"})
      returning id
    `;
    vi.stubEnv("OVERFLOW_MODERATOR_GITHUB_USER_IDS", String(configuredGitHubUserId));
    const roster = await new PostgresModerationStore(sql).listModerators();
    expect(roster.find((entry) => entry.accountId === configured.id)).toEqual({
      accountId: configured.id,
      githubLogin: "shared-moderator-login",
      isConfigured: true,
    });
    expect(roster.find((entry) => entry.accountId === sameLogin.id)).toEqual({
      accountId: sameLogin.id,
      githubLogin: "shared-moderator-login",
      isConfigured: false,
    });
  });

  it.each([
    { storedRole: "MODERATOR", configured: false },
    { storedRole: "MEMBER", configured: true },
  ] as const)("sign-in preserves the SQL role floor for stored $storedRole with configured=$configured", async ({ storedRole, configured }) => {
    const githubUserId = nextExternalId();
    const [account] = await sql<{ id: string }[]>`
      insert into users (github_user_id, github_login, role)
      values (${githubUserId}, ${`before-sign-in-${githubUserId}`}, ${storedRole})
      returning id
    `;
    vi.stubEnv("OVERFLOW_TOKEN_ENCRYPTION_KEY", Buffer.alloc(32, 1).toString("base64url"));
    vi.stubEnv("OVERFLOW_MODERATOR_GITHUB_USER_IDS", configured ? String(githubUserId) : "");
    vi.stubEnv("MODERATOR_GITHUB_LOGINS", undefined);
    await import("@/auth");
    const signIn = capturedAuth.config!.callbacks!.signIn!;
    const login = `after-sign-in-${githubUserId}`;

    await expect(signIn({
      user: { id: String(githubUserId) },
      account: { provider: "github", providerAccountId: String(githubUserId), type: "oauth", access_token: "test-token" },
      profile: { id: githubUserId, login, avatar_url: null } as unknown as Profile,
    })).resolves.toBe(true);

    await expect(sql<{ id: string; github_login: string; role: string }[]>`
      select id, github_login, role from users where github_user_id = ${githubUserId}
    `).resolves.toEqual([{ id: account.id, github_login: login, role: "MODERATOR" }]);
  });

  it.each([
    { name: "whitespace and junk alongside a valid id", form: "mixed", expected: true },
    { name: "a leading-zero id", form: "leading-zero", expected: false },
    { name: "junk and a trailing-garbage id", form: "junk", expected: false },
  ])("the moderator roster parses $name", async ({ form, expected }) => {
    const githubUserId = nextExternalId();
    const [account] = await sql<{ id: string }[]>`
      insert into users (github_user_id, github_login, role)
      values (${githubUserId}, ${`roster-${githubUserId}`}, ${"MODERATOR"})
      returning id
    `;
    const configuration = form === "mixed"
      ? `junk,0,-1, ${githubUserId} ,1e3`
      : form === "leading-zero" ? `0${githubUserId}` : `junk,0,-1,${githubUserId}abc`;
    vi.stubEnv("OVERFLOW_MODERATOR_GITHUB_USER_IDS", configuration);
    const roster = await new PostgresModerationStore(sql).listModerators();
    expect(roster.find((entry) => entry.accountId === account.id)).toEqual({
      accountId: account.id,
      githubLogin: `roster-${githubUserId}`,
      isConfigured: expected,
    });
  });

  it.each([
    ["WARNED", true],
    ["UNDER_AUDIT", true],
    ["RECALIBRATING", false],
    ["BANNED", false],
  ] as const)("the atomic registration guard permits %s exactly when participation is allowed", async (state, allowed) => {
    const sponsorId = await insertUser("MEMBER");
    const githubRepositoryId = nextExternalId();
    const registrationStore = new PostgresRepositoryStore(sql);

    await sql`
      update users set enforcement_state = ${state} where id = ${sponsorId}
    `;

    const registration = {
      webhookCredential: null,
      githubRepositoryId,
      ownerName: `example/registration-${githubRepositoryId}`,
      sponsorId,
      visibility: "PUBLIC" as const,
      githubWebhookId: nextExternalId(),
      registrationMethod: "oauth_hook" as const,
      difficultyScheme: difficultyScheme(),
    };

    if (!allowed) {
      await expect(registrationStore.createRepository(registration)).rejects.toBeInstanceOf(
        RepositoryRegistrationEnforcementError,
      );
      return;
    }

    await expect(registrationStore.createRepository(registration)).resolves.toMatchObject({
      githubRepositoryId,
      sponsorId,
    });
  });

  it("serializes mutual moderator revocations so exactly one lands", async () => {
    const aliceId = await insertUser("MODERATOR");
    const bobId = await insertUser("MODERATOR");
    const store = new PostgresModerationStore(sql);

    // Earlier cases in this file leave MODERATOR rows behind, and the
    // last-moderator guard counts the whole users table: demote them so alice
    // and bob are the only moderators during this case. This runs before the
    // sleep trigger below exists, so it does not inherit the pause.
    await sql`update users set role = 'MEMBER' where role = 'MODERATOR' and id not in (${aliceId}, ${bobId})`;

    let outcomes: PromiseSettledResult<Awaited<ReturnType<typeof store.setModeratorRole>>>[] = [];
    try {
      await sql`
        create function overflow_test_role_sleep() returns trigger as $$
        begin
          perform pg_sleep(1);
          return new;
        end
        $$ language plpgsql
      `;
      await sql`
        create trigger widen_moderator_race before update of role on users
        for each row when (old.role is distinct from new.role)
        execute function overflow_test_role_sleep()
      `;
      outcomes = await Promise.allSettled([
        store.setModeratorRole({ actorId: aliceId, targetAccountId: bobId, moderator: false, credential: null }),
        store.setModeratorRole({ actorId: bobId, targetAccountId: aliceId, moderator: false, credential: null }),
      ]);
    } finally {
      await sql`drop trigger if exists widen_moderator_race on users`;
      await sql`drop function if exists overflow_test_role_sleep()`;
    }

    // Two `ok` entries are both revocations committing on a count that missed the
    // other's uncommitted one, leaving zero moderators.
    const kinds = outcomes.map((outcome) =>
      outcome.status === "fulfilled" ? outcome.value.kind : `rejected: ${String(outcome.reason)}`,
    );
    expect(kinds.sort()).toEqual(["invalid_state", "ok"]);

    const roster = await store.listModerators();
    expect(roster).toHaveLength(1);
    expect([aliceId, bobId]).toContain(roster[0]?.accountId);
  });

  it("does not list a deleted row still carrying MODERATOR, and refuses to revoke the last LIVE moderator beside it", async () => {
    const liveModeratorId = await insertUser("MODERATOR");
    const deletedModeratorId = await insertUser("MODERATOR");
    const store = new PostgresModerationStore(sql);

    // A deleted row that keeps role MODERATOR across deletion, as an older scrub left it.
    // Planted directly, so this case holds for rows an older scrub deleted,
    // not only for rows the current scrub writes.
    await sql`update users set deleted_at = now() where id = ${deletedModeratorId}`;

    // Earlier cases in this file leave live MODERATOR rows behind; the roster
    // lists and the guard counts the users table, so demote everyone but the
    // live moderator under test, as the mutual-revocation case above does.
    await sql`update users set role = 'MEMBER' where role = 'MODERATOR' and id not in (${liveModeratorId}, ${deletedModeratorId})`;

    expect((await store.listModerators()).map((entry) => entry.accountId)).toEqual([liveModeratorId]);
    // The deleted moderator must not count as a survivor: revoking the last
    // live one is refused, not allowed through by the deleted row's role.
    await expect(store.setModeratorRole({
      actorId: liveModeratorId,
      targetAccountId: liveModeratorId,
      moderator: false,
      credential: null,
    })).resolves.toEqual({ kind: "invalid_state" });

    await expect(sql<{ role: string }[]>`
      select role from users where id = ${liveModeratorId}
    `).resolves.toEqual([{ role: "MODERATOR" }]);
  });

  it("refuses both grant and revoke onto a deleted account", async () => {
    const actorId = await insertUser("MEMBER");
    const deletedTargetId = await insertUser("MODERATOR");
    await sql`update users set deleted_at = now() where id = ${deletedTargetId}`;
    const store = new PostgresModerationStore(sql);

    // A deleted account is not a grantable target: a grant would re-create the
    // retired shape — a deleted row carrying MODERATOR, invisible in the
    // roster. The store answers the same not_found an unknown id gets.
    await expect(store.setModeratorRole({
      actorId,
      targetAccountId: deletedTargetId,
      moderator: true,
      credential: null,
    })).resolves.toEqual({ kind: "not_found" });

    // The revoke path reads the same lookup, so it is refused the same way.
    await expect(store.setModeratorRole({
      actorId,
      targetAccountId: deletedTargetId,
      moderator: false,
      credential: null,
    })).resolves.toEqual({ kind: "not_found" });

    // Both refusals leave the row exactly as planted.
    await expect(sql<{ role: string; deleted_at: Date | null }[]>`
      select role, deleted_at from users where id = ${deletedTargetId}
    `).resolves.toEqual([{ role: "MODERATOR", deleted_at: expect.any(Date) }]);
  });
});

async function openAudit(store: PostgresModerationStore, input: OpenAccountAuditStoreInput) {
  return opened(await store.openAccountAudit(input));
}

function opened(result: ModerationStoreResult<AccountAudit>) {
  expect(result.kind).toBe("ok");
  if (result.kind !== "ok") {
    throw new Error("Expected the audit to open.");
  }
  return result.value;
}

/** Opens audits on `targetId` over a fresh ten-pair cohort, or citing a pull request in a repository it does not sponsor. */
async function auditOpener(store: PostgresModerationStore, evidence: "cohort" | "cited", actorId: string, targetId: string) {
  if (evidence === "cited") {
    const citedRecords: CitedRecord[] = [{ kind: "pull_request", id: (await seedCitableSources(actorId)).pullRequest }];
    const reason = "The cited records support an account-level review.";
    return { citedRecords, open: async () => opened(await store.openCitedAccountAudit({ actorId, targetAccountId: targetId, reason, citedRecords, credential: null })) };
  }
  const input = await cohortInput(actorId, targetId, await insertRepository(targetId));
  return { citedRecords: null, open: () => openAudit(store, input) };
}

/** An audit input over ten fresh pairs on `repositoryId`. */
async function cohortInput(actorId: string, targetAccountId: string, repositoryId: string) {
  const pairs = await insertCalibrationPairs({ targetId: targetAccountId, repositoryId, count: 10 });
  return auditInput({ actorId, targetAccountId, repositoryId, sampleStartedAt: "2020-01-01T00:00:00.000Z", sampleEndedAt: "2030-01-01T00:00:00.000Z", ...pairs });
}

/** Substantiates one audit of `input` for each count, which that confirmation reaches. */
async function confirmPatterns(store: PostgresModerationStore, input: OpenAccountAuditStoreInput, counts: readonly number[]) {
  for (const count of counts) {
    const audit = await openAudit(store, input);
    await expect(store.substantiateAccountAudit({
      actorId: input.actorId, auditId: audit.id, reason: `Independent review confirms pattern ${count}.`, credential: null,
    })).resolves.toMatchObject({ kind: "ok", value: { confirmedPatternCount: count } });
  }
}

type OwnerSanctionFixture = Awaited<ReturnType<typeof ownerSanctionFixture>>;

/** A team lead substantiated to `ownerState` on a cited audit, and an ACTIVE member of its team sponsoring one repository. */
async function ownerSanctionFixture(ownerState: "WARNED" | "RECALIBRATING" | "BANNED") {
  const [moderatorId, ownerId, memberId] = [await insertUser("MODERATOR"), await insertUser("MEMBER"), await insertUser("MEMBER")];
  const store = new PostgresModerationStore(sql);
  const [team] = await sql<{ id: string }[]>`insert into teams (lead_id, name) values (${ownerId}, ${ownerId}) returning id`;
  await sql`insert into team_memberships (team_id, user_id) values (${team.id}, ${ownerId}), (${team.id}, ${memberId})`;
  await sql`update users set confirmed_miscalibration_count = ${rank(ownerState)} where id = ${ownerId}`;
  const openAudit = async () => (await (await auditOpener(store, "cited", moderatorId, ownerId)).open()).id;
  const auditId = await openAudit();
  await store.substantiateAccountAudit({ actorId: moderatorId, auditId, reason: "The cited records hold.", credential: null });
  const [event] = await sql<{ id: string }[]>`select id from moderation_events where audit_id = ${auditId} and new_state = ${ownerState}`;
  const [repositoryId, tokenId, reason] = [await insertRepository(memberId), randomUUID(), "The member acts for its sanctioned owner."];
  const apply = (overrides: { memberAccountId?: string; ownerSanctionEventId?: string } = {}) => store.applyOwnerSanction({
    actorId: moderatorId, memberAccountId: memberId, ownerSanctionEventId: event.id, reason, credential: { kind: "token", tokenId }, ...overrides,
  });
  return { store, moderatorId, ownerId, memberId, auditId, eventId: event.id, repositoryId, tokenId, reason, openAudit, apply };
}

/** What a moderator's decision on the owner itself carries, whichever store method takes it. */
function decisionOn({ moderatorId, ownerId }: OwnerSanctionFixture) {
  return { actorId: moderatorId, targetAccountId: ownerId, reason: "Decided.", plan: "Decided.", credential: null };
}

async function substantiation(owner: OwnerSanctionFixture) {
  const auditId = await owner.openAudit();
  return () => owner.store.substantiateAccountAudit({ ...decisionOn(owner), auditId });
}

/** Another moderator's decision on a contest the owner has filed against its sanction. */
async function contestDecision(owner: OwnerSanctionFixture, decision: "GRANTED" | "DENIED", accountId = owner.ownerId, sanctionEventId = owner.eventId) {
  const [contests, moderatorAccountId] = [new PostgresSanctionContestStore(sql), await insertUser("MODERATOR")];
  const filed = await contests.fileSanctionContest({ accountId, sanctionEventId, reason: "Contested." });
  if (filed.kind !== "ok") throw new Error("Expected the contest to be filed.");
  return () => contests.decideSanctionContest({ requestId: filed.value.id, moderatorAccountId, decision, decidedReason: "Decided." });
}

const byToken = (owner: OwnerSanctionFixture) => ({ ...decisionOn(owner), credential: { kind: "token" as const, tokenId: owner.tokenId } });
const reversal = async (owner: OwnerSanctionFixture) => () => owner.store.reverseBan(byToken(owner));
const closure = async (owner: OwnerSanctionFixture) => () => owner.store.closeRecalibration(byToken(owner));
const grant = (owner: OwnerSanctionFixture) => contestDecision(owner, "GRANTED");

/** The reversal of the owner's ban, once the member holds it too. */
async function derivedLift(owner: OwnerSanctionFixture) {
  await owner.apply();
  return () => owner.store.reverseBan(decisionOn(owner));
}

/** The ladder's rank, which is also the count a substantiation to it follows; ACTIVE and UNDER_AUDIT rank below it. */
function rank(state: string): number {
  return ["WARNED", "RECALIBRATING", "BANNED"].indexOf(state);
}

async function openEventOf(auditId: string): Promise<string> {
  const [event] = await sql<{ id: string }[]>`select id from moderation_events where audit_id = ${auditId} order by created_at, id limit 1`;
  return event.id;
}

/** An event on the owner in its current state, anchored on `auditId`, as no store path writes it. */
async function ownerEvent(owner: OwnerSanctionFixture, auditId: string | null): Promise<string> {
  const [event] = await sql<{ id: string }[]>`
    insert into moderation_events (target_user_id, actor_id, audit_id, prior_state, new_state, reason)
    values (${owner.ownerId}, ${owner.moderatorId}, ${auditId}, 'RECALIBRATING', 'RECALIBRATING', 'Seed.') returning id
  `;
  return event.id;
}

/** A fresh account joined to the team `leadId` leads, which starts here when it has none. */
async function joinTeamOf(leadId: string): Promise<string> {
  const memberId = await insertUser("MEMBER");
  await sql`insert into teams (lead_id, name) values (${leadId}, ${leadId}) on conflict (lead_id) do nothing`;
  await sql`insert into team_memberships (team_id, user_id) select id, ${memberId} from teams where lead_id = ${leadId}`;
  return memberId;
}

/** Substantiates one more cited audit on the account, by default the owner, and returns the event that confirmed it. */
async function escalate(owner: OwnerSanctionFixture, accountId = owner.ownerId): Promise<string> {
  const { id: auditId } = await (await auditOpener(owner.store, "cited", owner.moderatorId, accountId)).open();
  await owner.store.substantiateAccountAudit({ actorId: owner.moderatorId, auditId, reason: "The cited records hold again.", credential: null });
  const [event] = await sql<{ id: string }[]>`select id from moderation_events where audit_id = ${auditId} order by created_at desc, id desc limit 1`;
  return event.id;
}

/** Leaves the account's confirmations without a level, as those from before migration 102; the immutability trigger stays in force for every other session. */
async function eraseLevels(accountId: string) {
  await sql.begin(async (transaction) => {
    await transaction`set local session_replication_role = replica`;
    await transaction`update moderation_events set confirmed_state = null where target_user_id = ${accountId}`;
  });
}

/** The id and level of each sanction the account can contest, newest first. */
async function fileable(accountId: string) {
  return (await new PostgresSanctionContestStore(sql).listFileableSanctions(accountId)).map(({ id, newState }) => [id, newState]);
}

/** Every event that set one of `members` ACTIVE, ordered by the state it lifted. */
async function liftsOf(members: string[]) {
  return sql`
    select target_user_id, actor_id, audit_id, prior_state, reason, owner_sanction_event_id, contest_request_id, credential_kind, credential_token_id
    from moderation_events where target_user_id = any(${sql.array(members)}::uuid[]) and new_state = 'ACTIVE' order by prior_state::text
  `;
}

/** One row of every table a cited record resolves against, outside any account the caller audits. */
async function seedCitableSources(moderatorId: string) {
  const [debtor, author] = [await insertAccount(sql), await insertAccount(sql)];
  const { id: settlement, issueId: issue, pullRequestId: pullRequest } = await insertSettlement(sql, { author, debtor, credits: 5 });
  const [audit] = await sql<{ id: string }[]>`
    insert into calibration_audits (account_id, reporter_id, rationale, sample_started_at, sample_ended_at, settled_sample_size)
    values (${debtor.id}, ${moderatorId}, 'Seed.', '2020-01-01Z', '2030-01-01Z', 10) returning id
  `;
  const [event] = await sql<{ id: string }[]>`
    insert into moderation_events (target_user_id, actor_id, prior_state, new_state, reason)
    values (${debtor.id}, ${moderatorId}, 'ACTIVE', 'ACTIVE', 'Seed.') returning id
  `;
  const [moderationAdjustment] = await sql<{ id: string }[]>`
    insert into moderation_credit_adjustments (moderation_event_id, calibration_audit_id, target_account_id, gap_per_pair, pair_count, total_amount, reason)
    values (${event.id}, ${audit.id}, ${debtor.id}, 1, 1, 1, 'Seed.') returning id
  `;
  const [dispute] = await sql<{ id: string }[]>`
    insert into closed_pr_dispute_requests (contributor_id, pull_request_id, issue_id, landed_commit_url, request_reason)
    values (${author.id}, ${pullRequest}, ${issue}, 'https://example.test/commit/1', 'Seed.') returning id
  `;
  const [disputeAdjustment] = await sql<{ id: string }[]>`
    insert into dispute_credit_adjustments (moderation_event_id, dispute_id, target_account_id, reason)
    values (${event.id}, ${dispute.id}, ${debtor.id}, 'Seed.') returning id
  `;
  const [team] = await sql<{ id: string }[]>`insert into teams (lead_id, name) values (${author.id}, ${author.login}) returning id`;
  const [teamDistribution] = await sql<{ id: string }[]>`
    insert into team_distributions (team_id, member_id, points) values (${team.id}, ${author.id}, 1) returning id
  `;
  return { pullRequest, settlement, issue, moderationAdjustment: moderationAdjustment.id, disputeAdjustment: disputeAdjustment.id, teamDistribution: teamDistribution.id };
}

type AuditCohort = Omit<OpenAccountAuditStoreInput["cohort"], "comparison">;

function auditInput({ actorId, ...cohort }: AuditCohort & { actorId: string }): OpenAccountAuditStoreInput {
  const { targetAccountId, repositoryId } = cohort;
  const side = { count: 10, meanDelta: 1, medianDelta: 1 };
  return {
    credential: null, actorId, targetAccountId, repositoryId, reason: "The exact cohorts support an account-level review.",
    cohort: { ...cohort, comparison: { selfWork: side, outsider: side, differenceBetweenMeans: 0 } },
  };
}

async function insertCalibrationPairs(input: {
  targetId: string;
  repositoryId: string;
  count: number;
}): Promise<{ selfWorkPairs: CalibrationPair[]; outsiderSettlementPairs: CalibrationPair[] }> {
  const selfWorkPairs: CalibrationPair[] = [];
  const outsiderSettlementPairs: CalibrationPair[] = [];
  for (let index = 0; index < input.count; index += 1) {
    selfWorkPairs.push(await insertPair({ targetId: input.targetId, repositoryId: input.repositoryId, selfWork: true }));
    outsiderSettlementPairs.push(await insertPair({ targetId: input.targetId, repositoryId: input.repositoryId, selfWork: false }));
  }
  return { selfWorkPairs, outsiderSettlementPairs };
}

async function insertPair(input: {
  targetId: string;
  repositoryId: string;
  selfWork: boolean;
}): Promise<CalibrationPair> {
  const githubIssueId = nextExternalId();
  const [issue] = await sql<{ id: string }[]>`
    insert into issues (
      github_issue_id, repository_id, issue_number, title, body, url, state,
      opening_label, opening_comparison_points, opening_reserve_points
    )
    values (
      ${githubIssueId}, ${input.repositoryId}, ${nextExternalId()}, ${"An account calibration issue"},
      ${"Issue evidence"}, ${`https://github.com/example/overflow/issues/${githubIssueId}`}, ${"CLOSED"},
      ${"size/M"}, 4, 4
    )
    returning id
  `;
  const githubPullRequestId = nextExternalId();
  const authorId = input.selfWork ? input.targetId : await insertUser("MEMBER");
  const [pullRequest] = await sql<{ id: string; merged_at: string | Date }[]>`
    insert into pull_requests (
      github_pull_request_id, repository_id, issue_id, pull_request_number, url, title, body,
      author_id, state, merged_at, proof_sha256
    )
    values (
      ${githubPullRequestId}, ${input.repositoryId}, ${issue.id}, ${nextExternalId()},
      ${`https://github.com/example/overflow/pull/${githubPullRequestId}`}, ${"A merged contribution"},
      ${"Pull request evidence"}, ${authorId}, ${"MERGED"}, now(),
      ${proofFor(githubPullRequestId)}
    )
    returning id, merged_at
  `;
  await sql`
    insert into pull_request_issues (pull_request_id, issue_id, repository_id)
    values (${pullRequest.id}, ${issue.id}, ${input.repositoryId})
  `;

  if (input.selfWork) {
    await sql`
      insert into self_work_calibrations (
        pull_request_id, issue_id, user_id, opening_comparison_points, actual_points
      )
      values (${pullRequest.id}, ${issue.id}, ${input.targetId}, 4, 5)
    `;
  } else {
    await sql`
      insert into settlements (
        pull_request_id, issue_id, creditor_id, debtor_id, opening_comparison_points,
        settled_points, review_rounds, credits, proof_sha256, status
      )
      values (
        ${pullRequest.id}, ${issue.id}, ${authorId}, ${input.targetId}, 4,
        5, 0, 5, ${proofFor(githubIssueId)}, ${"SETTLED"}
      )
    `;
  }
  return {
    githubRepositoryId: await githubRepositoryIdFor(input.repositoryId),
    githubIssueId,
    githubPullRequestId,
    mergedAt: toIso(pullRequest.merged_at),
    proofSha256: proofFor(input.selfWork ? githubPullRequestId : githubIssueId),
    offeredDifficulty: 4,
    settledDifficulty: 5,
  };
}

async function insertUser(role: "MEMBER" | "MODERATOR"): Promise<string> {
  const githubUserId = nextExternalId();
  const [user] = await sql<{ id: string }[]>`
    insert into users (github_user_id, github_login, role)
    values (${githubUserId}, ${`member-${githubUserId}`}, ${role})
    returning id
  `;
  return user.id;
}

async function insertRepository(sponsorId: string, id: string = randomUUID()): Promise<string> {
  const githubRepositoryId = nextExternalId();
  const [repository] = await sql<{ id: string }[]>`
    insert into registered_repositories (
      id, github_repository_id, owner_name, sponsor_id, visibility, github_webhook_id, difficulty_scheme
    )
    values (
      ${id}, ${githubRepositoryId}, ${`example/repository-${githubRepositoryId}`}, ${sponsorId}, ${"PUBLIC"},
      ${nextExternalId()}, ${sql.json(difficultyScheme())}
    )
    returning id
  `;
  return repository.id;
}

async function targetState(targetId: string): Promise<{ state: string; confirmedCount: number }> {
  const [user] = await sql<{ enforcement_state: string; confirmed_miscalibration_count: number }[]>`
    select enforcement_state, confirmed_miscalibration_count from users where id = ${targetId}
  `;
  return { state: user.enforcement_state, confirmedCount: user.confirmed_miscalibration_count };
}

async function repositoryStates(targetId: string): Promise<Array<{ id: string; active: boolean }>> {
  return sql<{ id: string; active: boolean }[]>`
    select id, active from registered_repositories where sponsor_id = ${targetId} order by id
  `;
}

function expectedRepositoryStates<T extends { id: string; active: boolean }>(states: readonly T[]): T[] {
  return [...states].sort((left, right) => left.id.localeCompare(right.id));
}

async function sanctionDeactivationFlags(targetId: string): Promise<Array<{ id: string; active: boolean; sanctionDeactivated: boolean }>> {
  return sql<{ id: string; active: boolean; sanctionDeactivated: boolean }[]>`
    select id, active, (sanction_deactivated_at is not null) as "sanctionDeactivated"
    from registered_repositories where sponsor_id = ${targetId} order by id
  `;
}

async function sanctionDeactivatedAt(repositoryId: string): Promise<string | null> {
  const [row] = await sql<{ sanction_deactivated_at: Date | null }[]>`
    select sanction_deactivated_at from registered_repositories where id = ${repositoryId}
  `;
  return row?.sanction_deactivated_at ? toIso(row.sanction_deactivated_at) : null;
}

function sortCalibrationPairs(pairs: readonly CalibrationPair[]): CalibrationPair[] {
  return [...pairs].sort((left, right) => (
    left.githubRepositoryId - right.githubRepositoryId
    || left.githubIssueId - right.githubIssueId
    || left.githubPullRequestId - right.githubPullRequestId
  ));
}

function webhookStore(): PostgresRepositoryStore {
  return new PostgresRepositoryStore(sql, Buffer.alloc(32, 23).toString("base64url"));
}

/** Mints and confirms a webhook credential through the registration store's own upgrade path. */
async function storeWebhookCredential(repositoryId: string) {
  const [row] = await sql<{ github_repository_id: string; github_webhook_id: string }[]>`
    select github_repository_id, github_webhook_id from registered_repositories where id = ${repositoryId}
  `;
  const staged = await webhookStore().stageWebhookCredential({ repositoryId, provider: "github", instanceUrl: null,
    projectId: Number(row.github_repository_id), webhookId: Number(row.github_webhook_id) });
  expect(staged === null ? false : await webhookStore().finalizeWebhookCredential(staged)).toBe(true);
  return staged!;
}

/** The credential columns, with the ciphertext reduced to a digest so a failure prints none of it. */
async function credentialState(repositoryId: string) {
  const [row] = await sql<{ credential_id: string | null; secret_digest: string | null; configured_at: Date | null }[]>`
    select webhook_credential_id as credential_id, encode(sha256(encrypted_webhook_secret), 'hex') as secret_digest,
      webhook_configured_at as configured_at
    from registered_repositories where id = ${repositoryId}
  `;
  expect(row.credential_id).not.toBeNull();
  return row;
}

async function githubRepositoryIdFor(repositoryId: string): Promise<number> {
  const [repository] = await sql<{ github_repository_id: number | string }[]>`
    select github_repository_id from registered_repositories where id = ${repositoryId}
  `;
  return Number(repository.github_repository_id);
}

async function rebuildCalibrationFacts(repositoryId: string, createdAt: string): Promise<void> {
  const selfWork = await sql<{
    pull_request_id: string;
    issue_id: string;
    user_id: string;
    opening_comparison_points: number;
    actual_points: number | null;
  }[]>`
    select pull_request_id, issue_id, user_id, opening_comparison_points, actual_points
    from self_work_calibrations
    where issue_id in (select id from issues where repository_id = ${repositoryId})
  `;
  const outsiderSettlements = await sql<{
    pull_request_id: string;
    issue_id: string;
    creditor_id: string | null;
    creditor_github_login: string | null;
    debtor_id: string;
    opening_comparison_points: number;
    settled_points: number | null;
    review_rounds: number;
    credits: number;
    proof_sha256: string;
    status: "SETTLED" | "UNSETTLED" | "UNCLAIMED";
  }[]>`
    select pull_request_id, issue_id, creditor_id, creditor_github_login, debtor_id,
           opening_comparison_points, settled_points, review_rounds, credits, proof_sha256, status
    from settlements
    where issue_id in (select id from issues where repository_id = ${repositoryId})
  `;

  await sql.begin(async (transaction) => {
    await transaction`
      delete from self_work_calibrations
      where issue_id in (select id from issues where repository_id = ${repositoryId})
    `;
    await transaction`
      delete from settlements
      where issue_id in (select id from issues where repository_id = ${repositoryId})
    `;
    for (const row of selfWork) {
      await transaction`
        insert into self_work_calibrations (
          pull_request_id, issue_id, user_id, opening_comparison_points, actual_points, created_at
        ) values (
          ${row.pull_request_id}, ${row.issue_id}, ${row.user_id}, ${row.opening_comparison_points},
          ${row.actual_points}, ${createdAt}
        )
      `;
    }
    for (const row of outsiderSettlements) {
      await transaction`
        insert into settlements (
          pull_request_id, issue_id, creditor_id, creditor_github_login, debtor_id,
          opening_comparison_points, settled_points, review_rounds, credits, proof_sha256, status, created_at
        ) values (
          ${row.pull_request_id}, ${row.issue_id}, ${row.creditor_id}, ${row.creditor_github_login}, ${row.debtor_id},
          ${row.opening_comparison_points}, ${row.settled_points}, ${row.review_rounds}, ${row.credits},
          ${row.proof_sha256}, ${row.status}, ${createdAt}
        )
      `;
    }
  });
}

async function settlementFacts() {
  return sql<{
    id: string;
    opening_comparison_points: number;
    settled_points: number | null;
    credits: number;
    status: string;
  }[]>`
    select id, opening_comparison_points, settled_points, credits, status from settlements order by id
  `;
}

async function ledgerFacts() {
  return sql<{ settlement_id: string; account_id: string; amount: number }[]>`
    select settlement_id, account_id, amount from ledger_entries order by settlement_id, account_id
  `;
}

function difficultyScheme() {
  return {
    openingName: "Scope",
    actualName: "Delivered difficulty",
    openingLabels: [{ label: "size/M", comparisonPoints: 4, reservePoints: 4 }],
    actualLabels: Array.from({ length: 10 }, (_, index) => ({
      label: `delivered/${index + 1}`,
      points: index + 1,
    })),
  };
}

function proofFor(identifier: number): string {
  return identifier.toString(16).padStart(64, "0");
}

function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function nextExternalId(): number {
  externalId += 1;
  return externalId;
}
