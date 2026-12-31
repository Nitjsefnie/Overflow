import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Sql } from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { runMigrations } from "../../scripts/migrate";
import { startPostgresContainer } from "../support/postgres-container";
import { closeSql, getSql } from "@/lib/db/client";
import { listEnforcementHistory } from "@/lib/dashboard/queries";
import { PostgresModerationStore } from "@/lib/moderation/postgres-store";
import type { SanctionContestDecision } from "@/lib/moderation/sanction-contest-service";
import { SanctionContestService } from "@/lib/moderation/sanction-contest-service";
import { PostgresSanctionContestStore } from "@/lib/moderation/sanction-contest-store";

let container: StartedTestContainer | undefined;
let sql: Sql;
let externalId = 61_000;
let probeExternalId = 700_000;

beforeAll(async () => {
  const started = await startPostgresContainer({
    database: "sanction_contest_test",
    user: "sanction_contest_test",
    password: "sanction_contest_test",
  });
  container = started.container;
  process.env.OVERFLOW_DATABASE_URL = started.databaseUrl;
  sql = getSql();
  await runMigrations();
});

afterAll(async () => {
  await closeSql();
  await container?.stop();
  delete process.env.OVERFLOW_DATABASE_URL;
});

describe("migration 061 — sanction_contest_requests", () => {
  it("creates the request table with the pinned columns", async () => {
    const columns = await sql<{ column_name: string; is_nullable: string; column_default: string | null }[]>`
      select column_name, is_nullable, column_default
      from information_schema.columns
      where table_name = 'sanction_contest_requests'
      order by ordinal_position
    `;
    expect(columns).toEqual([
      { column_name: "id", is_nullable: "NO", column_default: "gen_random_uuid()" },
      { column_name: "account_id", is_nullable: "NO", column_default: null },
      { column_name: "sanction_event_id", is_nullable: "NO", column_default: null },
      { column_name: "request_reason", is_nullable: "NO", column_default: null },
      { column_name: "state", is_nullable: "NO", column_default: "'OPEN'::text" },
      { column_name: "decision", is_nullable: "YES", column_default: null },
      { column_name: "decided_by", is_nullable: "YES", column_default: null },
      { column_name: "decided_by_sole_moderator", is_nullable: "NO", column_default: "false" },
      { column_name: "decided_reason", is_nullable: "YES", column_default: null },
      { column_name: "decided_at", is_nullable: "YES", column_default: null },
      { column_name: "created_at", is_nullable: "NO", column_default: "now()" },
    ]);

    const checkNames = await sql<{ conname: string }[]>`
      select conname from pg_constraint
      where conrelid = 'sanction_contest_requests'::regclass
        and contype = 'c' and conname like 'sanction_contest_requests_%'
      order by conname
    `;
    expect(checkNames.map((row) => row.conname)).toEqual([
      "sanction_contest_requests_decided_reason_length_check",
      "sanction_contest_requests_decided_reason_nonblank_check",
      "sanction_contest_requests_decision_allowed_check",
      "sanction_contest_requests_decision_complete_check",
      "sanction_contest_requests_request_reason_length_check",
      "sanction_contest_requests_request_reason_nonblank_check",
      "sanction_contest_requests_state_allowed_check",
    ]);

    const foreignKeys = await sql<{ conname: string }[]>`
      select conname from pg_constraint
      where conrelid = 'sanction_contest_requests'::regclass and contype = 'f'
      order by conname
    `;
    expect(foreignKeys.map((row) => row.conname)).toEqual([
      "sanction_contest_requests_account_id_fkey",
      "sanction_contest_requests_decided_by_fkey",
      "sanction_contest_requests_sanction_event_id_fkey",
    ]);

    const indexes = await sql<{ indexname: string }[]>`
      select indexname from pg_indexes where tablename = 'sanction_contest_requests' order by indexname
    `;
    expect(indexes.map((row) => row.indexname)).toContain("sanction_contest_requests_one_open_per_sanction");
  });

  it("adds the nullable contest_request_id link column to moderation_events", async () => {
    const columns = await sql<{ column_name: string; data_type: string; is_nullable: string }[]>`
      select column_name, data_type, is_nullable
      from information_schema.columns
      where table_name = 'moderation_events' and column_name = 'contest_request_id'
    `;
    expect(columns).toEqual([{ column_name: "contest_request_id", data_type: "uuid", is_nullable: "YES" }]);

    const foreignKeys = await sql<{ conname: string; references: string }[]>`
      select conname, confrelid::regclass::text as references
      from pg_constraint
      where conrelid = 'moderation_events'::regclass and conname like '%contest_request%'
    `;
    expect(foreignKeys).toEqual([
      { conname: "moderation_events_contest_request_id_fkey", references: "sanction_contest_requests" },
    ]);
  });

  it("holds the one-open-per-sanction rule against a manual second OPEN insert", async () => {
    const accountId = await insertUser("MEMBER");
    await sanctionAccount(accountId, "RECALIBRATING");
    const sanctionEvent = await liveSanctionEvent(accountId);

    const first = await sql<{ id: string }[]>`
      insert into sanction_contest_requests (account_id, sanction_event_id, request_reason)
      values (${accountId}, ${sanctionEvent.id}, ${"The evidence was reviewed twice."})
      returning id
    `;
    expect(first).toHaveLength(1);
    await expect(
      sql`
        insert into sanction_contest_requests (account_id, sanction_event_id, request_reason)
        values (${accountId}, ${sanctionEvent.id}, ${"A second open request must lose to the partial index."})
      `,
    ).rejects.toThrowError(/sanction_contest_requests_one_open_per_sanction/);
  });
});

describe("sanction contest store", () => {
  it("files a contest on a live sanctioned account and writes the filing moderation event", async () => {
    const accountId = await insertUser("MEMBER");
    await sanctionAccount(accountId, "RECALIBRATING");
    const sanctionEvent = await liveSanctionEvent(accountId);

    const result = await store().fileSanctionContest({
      accountId,
      sanctionEventId: sanctionEvent.id,
      reason: "The cited review rounds were counted from the same reviewer twice.",
    });
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") {
      throw new Error("Expected the filing to succeed.");
    }
    const filed = result.value;
    expect(filed.state).toBe("OPEN");
    expect(filed.accountId).toBe(accountId);
    expect(filed.sanctionEventId).toBe(sanctionEvent.id);
    expect(filed.requestReason).toBe("The cited review rounds were counted from the same reviewer twice.");
    expect(filed.decision).toBeNull();
    expect(filed.decidedBy).toBeNull();
    expect(filed.decidedBySoleModerator).toBe(false);
    expect(filed.decidedReason).toBeNull();
    expect(filed.decidedAt).toBeNull();

    const events = await sql`
      select target_user_id, actor_id, audit_id, prior_state::text, new_state::text,
             reason, contest_request_id, credential_kind, credential_token_id,
             created_at > (select created_at from sanction_contest_requests where id = contest_request_id) as after_start
      from moderation_events
      where contest_request_id = ${filed.id}
    `;
    expect(events).toEqual([
      {
        target_user_id: accountId,
        actor_id: accountId,
        audit_id: null,
        prior_state: "RECALIBRATING",
        new_state: "RECALIBRATING",
        reason: "The cited review rounds were counted from the same reviewer twice.",
        contest_request_id: filed.id,
        credential_kind: null,
        credential_token_id: null,
        after_start: true,
      },
    ]);
  }, 60_000);

  it.each([
    ["from an account the event is not about", "invalid_state", async () => ({ accountId: await insertUser("MEMBER") })],
    ["on an event whose state is no sanction", "invalid_state", async (accountId: string) => {
      const [event] = await sql<{ id: string }[]>`
        insert into moderation_events (target_user_id, actor_id, audit_id, prior_state, new_state, reason)
        values (${accountId}, ${accountId}, ${await insertAudit(accountId, "OPEN")}, 'ACTIVE', 'UNDER_AUDIT', 'Audit opened.') returning id
      `;
      await sql`update users set enforcement_state = 'UNDER_AUDIT' where id = ${accountId}`;
      return { sanctionEventId: event!.id };
    }],
    ["on a sanction that is no longer the account's state", "invalid_state", async (accountId: string) => {
      await sql`update users set enforcement_state = 'ACTIVE' where id = ${accountId}`;
      return {};
    }],
    ["on a reversed ban while a later one is in force", "invalid_state", async (accountId: string) => {
      const sanctionEventId = await substantiatedBan(accountId, await insertModerator());
      await reverseBan(accountId);
      await substantiatedBan(accountId, await insertModerator());
      return { sanctionEventId };
    }],
    ["from an unknown account", "not_found", async () => ({ accountId: "00000000-0000-4000-8000-ffffffffffff" })],
    ["on an unknown event", "not_found", async () => ({ sanctionEventId: "00000000-0000-4000-8000-ffffffffffff" })],
  ] as const)("refuses a filing %s", async (_label, kind, arrange) => {
    const accountId = await insertUser("MEMBER");
    await sanctionAccount(accountId, "BANNED");
    const sanctionEventId = (await liveSanctionEvent(accountId)).id;
    const overrides = await arrange(accountId);

    await expect(store().fileSanctionContest({ accountId, sanctionEventId, reason: "Nothing live to contest.", ...overrides })).resolves.toEqual({ kind });
  });

  it("enforces one open request per sanction, and permits a fresh one after a decision", async () => {
    const accountId = await insertUser("MEMBER");
    await sanctionAccount(accountId, "BANNED");
    const sanctionEvent = await liveSanctionEvent(accountId);
    const contestStore = store();

    const firstId = await fileOpenRequest(accountId, sanctionEvent.id, "First request.");
    await expect(
      contestStore.fileSanctionContest({ accountId, sanctionEventId: sanctionEvent.id, reason: "Second while open." }),
    ).resolves.toEqual({ kind: "invalid_state" });

    // A DECIDED row leaves the partial index's OPEN slice, so a fresh request
    // on the same sanction is permitted again.
    const decidedRows = await sql<{ id: string }[]>`
      update sanction_contest_requests
      set state = ${"DECIDED"}, decision = ${"DENIED"}, decided_by = ${await insertModerator()},
          decided_by_sole_moderator = ${true}, decided_reason = ${"The sanction stands."},
          decided_at = now()
      where id = ${firstId}
      returning id
    `;
    expect(decidedRows).toHaveLength(1);
    await expect(
      contestStore.fileSanctionContest({
        accountId,
        sanctionEventId: sanctionEvent.id,
        reason: "Fresh after the decision.",
      }),
    ).resolves.toMatchObject({ kind: "ok" });
  }, 60_000);

  it("leaves participation eligibility unchanged by the filing event, and lists it in the console history", async () => {
    const accountId = await insertUser("MEMBER");
    await sanctionAccount(accountId, "RECALIBRATING");
    const sanctionEvent = await liveSanctionEvent(accountId);
    const [sanction] = await sql<{ created_at: string; past_at: string; future_at: string }[]>`
      select created_at::text,
             (created_at - interval '1 minute')::text as past_at,
             (created_at + interval '1 minute')::text as future_at
      from moderation_events where id = ${sanctionEvent.id}
    `;
    expect(sanction).toBeDefined();
    vi.setSystemTime(new Date(sanction!.created_at).getTime() - 1);
    try {
      const beforePast = await eligibilityAt(accountId, sanction!.past_at);
      const beforeNow = await eligibilityAt(accountId, sanction!.created_at);
      const beforeFuture = await eligibilityAt(accountId, sanction!.future_at);
      expect(beforePast).toBe(true);
      expect(beforeNow).toBe(false);
      expect(beforeFuture).toBe(false);

      const requestId = await fileOpenRequest(accountId, sanctionEvent.id, "A filing event is a same-state no-op for the fold.");
      const [filingEvent] = await sql<{ created_at: string; future_at: string }[]>`
        select created_at::text, (created_at + interval '1 minute')::text as future_at
        from moderation_events where contest_request_id = ${requestId}
      `;
      expect(filingEvent).toBeDefined();

      const afterPast = await eligibilityAt(accountId, sanction!.past_at);
      const afterNow = await eligibilityAt(accountId, filingEvent!.created_at);
      const afterFuture = await eligibilityAt(accountId, filingEvent!.future_at);
      expect(afterPast).toEqual(beforePast);
      expect(afterNow).toEqual(beforeNow);
      expect(afterFuture).toEqual(beforeFuture);
      expect(afterPast).toBe(true);
      expect(afterNow).toBe(false);
      expect(afterFuture).toBe(false);

      const history = await listEnforcementHistory();
      const filing = history.find((entry) => entry.reason === "A filing event is a same-state no-op for the fold.");
      expect(filing).toBeDefined();
      expect(filing).toMatchObject({
        targetAccountId: accountId,
        actorLogin: expect.any(String),
        priorState: "RECALIBRATING",
        newState: "RECALIBRATING",
      });
    } finally {
      vi.useRealTimers();
    }
  }, 60_000);

  it("lists the account's own requests, newest first, with decided outcomes", async () => {
    const accountId = await insertUser("MEMBER");
    await sanctionAccount(accountId, "BANNED");
    const sanctionEvent = await liveSanctionEvent(accountId);
    const contestStore = store();

    const olderId = await fileOpenRequest(accountId, sanctionEvent.id, "Older.");
    await sql`
      update sanction_contest_requests
      set state = ${"DECIDED"}, decision = ${"DENIED"}, decided_by = ${await insertModerator()},
          decided_reason = ${"The recalibration stands."}, decided_at = ${new Date("2026-01-01T00:00:00.000Z")}
      where id = ${olderId}
    `;
    // Stamp an older created_at so the ordering pin does not lean on two
    // same-instant inserts; the second request is filed after and reads first.
    await sql`
      update sanction_contest_requests
      set created_at = ${new Date("2025-06-01T00:00:00.000Z")}
      where id = ${olderId}
    `;

    const newerId = await fileOpenRequest(accountId, sanctionEvent.id, "Newer.");

    const listed = await contestStore.listRequestsForAccount(accountId);
    expect(listed.map((request) => request.id)).toEqual([newerId, olderId]);
    const decided = listed.find((request) => request.id === olderId);
    expect(decided).toMatchObject({
      state: "DECIDED",
      decision: "DENIED",
      decidedBySoleModerator: false,
      decidedReason: "The recalibration stands.",
      decidedAt: "2026-01-01T00:00:00.000Z",
    });
  });

  it("lists the account's live sanctions as the form's candidates", async () => {
    const accountId = await insertUser("MEMBER");
    await sanctionAccount(accountId, "RECALIBRATING");
    const sanctionEvent = await liveSanctionEvent(accountId);

    await expect(store().listFileableSanctions(accountId)).resolves.toEqual([
      {
        id: sanctionEvent.id,
        newState: "RECALIBRATING",
        reason: sanctionEvent.reason,
        occurredAt: expect.any(String),
      },
    ]);

    // An ACTIVE account has no live sanction to contest.
    const activeId = await insertUser("MEMBER");
    await expect(store().listFileableSanctions(activeId)).resolves.toEqual([]);
  });

  it("refuses a blank reason through the service's normalizer", async () => {
    const accountId = await insertUser("MEMBER");
    await sanctionAccount(accountId, "BANNED");
    const sanctionEvent = await liveSanctionEvent(accountId);
    const service = new SanctionContestService(store());

    for (const blank of ["", "   "]) {
      await expect(
        service.fileSanctionContest({ id: accountId }, { sanctionEventId: sanctionEvent.id, reason: blank }),
      ).rejects.toMatchObject({ name: "SanctionContestError", code: "INVALID_INPUT" });
    }
    await expect(
      sql<{ count: number }[]>`
        select count(*)::int as count from sanction_contest_requests where account_id = ${accountId}
      `,
    ).resolves.toEqual([{ count: 0 }]);
  });

  it("maps the store's refusals onto the service's error codes", async () => {
    const accountId = await insertUser("MEMBER");
    await sanctionAccount(accountId, "BANNED");
    const sanctionEvent = await liveSanctionEvent(accountId);
    const service = new SanctionContestService(store());

    const first = await service.fileSanctionContest(
      { id: accountId },
      { sanctionEventId: sanctionEvent.id, reason: "First request." },
    );
    expect(first.state).toBe("OPEN");
    await expect(
      service.fileSanctionContest({ id: accountId }, { sanctionEventId: sanctionEvent.id, reason: "Second." }),
    ).rejects.toMatchObject({ name: "SanctionContestError", code: "CONFLICT" });
    await expect(
      service.fileSanctionContest(
        { id: accountId },
        { sanctionEventId: "00000000-0000-4000-8000-ffffffffffff", reason: "Missing event." },
      ),
    ).rejects.toMatchObject({ name: "SanctionContestError", code: "NOT_FOUND" });
  });

  it("refuses to list another account's contests through the account-scoped read", async () => {
    const mineId = await insertUser("MEMBER");
    const theirsId = await insertUser("MEMBER");
    await sanctionAccount(mineId, "BANNED");
    await sanctionAccount(theirsId, "BANNED");
    const mineEvent = await liveSanctionEvent(mineId);
    const theirsEvent = await liveSanctionEvent(theirsId);
    const contestStore = store();

    const myRequestId = await fileOpenRequest(mineId, mineEvent.id, "Mine.");
    const theirRequestId = await fileOpenRequest(theirsId, theirsEvent.id, "Theirs.");

    const mineList = await contestStore.listRequestsForAccount(mineId);
    expect(mineList.map((request) => request.id)).toEqual([myRequestId]);
    expect(mineList.map((request) => request.id)).not.toContain(theirRequestId);
  });
});

function store(): PostgresSanctionContestStore {
  return new PostgresSanctionContestStore(sql);
}

async function fileOpenRequest(accountId: string, sanctionEventId: string, reason: string): Promise<string> {
  const result = await store().fileSanctionContest({ accountId, sanctionEventId, reason });
  if (result.kind !== "ok") {
    throw new Error(`Expected the filing to succeed, got ${result.kind}.`);
  }
  return result.value.id;
}

async function decide(
  requestId: string,
  moderatorAccountId: string,
  decision: SanctionContestDecision,
  decidedReason: string,
): Promise<Awaited<ReturnType<PostgresSanctionContestStore["decideSanctionContest"]>>> {
  return store().decideSanctionContest({ requestId, moderatorAccountId, decision, decidedReason });
}

async function readRequestRow(requestId: string) {
  const [row] = await sql<
    { state: string; decision: string | null; decided_by: string | null; decided_by_sole_moderator: boolean; decided_reason: string | null }[]
  >`
    select state::text, decision::text, decided_by, decided_by_sole_moderator, decided_reason
    from sanction_contest_requests where id = ${requestId}
  `;
  if (row === undefined) {
    throw new Error("Expected the request row to exist.");
  }
  return row;
}

describe("sanction contest decision path", () => {
  it("refuses the imposer while another live moderator exists, writing no decision", async () => {
    const { imposerId, deciderId: otherModeratorId, accountId, sanctionEvent } = await decisionFixture("BANNED");
    // The precondition the refusal rests on, asserted the way the store reads
    // it: the live roster holds exactly the imposer and this second moderator,
    // so the imposer decides while another live moderator exists.
    const roster = await sql<{ id: string }[]>`
      select id from users where role = 'MODERATOR' and deleted_at is null
    `;
    expect(roster.map((row) => row.id).sort()).toEqual([imposerId, otherModeratorId].sort());
    const requestId = await fileOpenRequest(accountId, sanctionEvent.id, "The imposer's read was the only one.");

    const result = await decide(requestId, imposerId, "DENIED", "The sanction stands.");
    expect(result).toEqual({ kind: "forbidden_imposer" });

    const row = await readRequestRow(requestId);
    expect(row).toMatchObject({ state: "OPEN", decision: null, decided_by: null, decided_reason: null });
  }, 60_000);

  it("lets a sanctioned moderator decide its own case only as the sole live moderator", async () => {
    const { imposerId, deciderId, accountId, sanctionEvent } = await decisionFixture("BANNED");
    await sql`update users set role = 'MODERATOR' where id = ${accountId}`;
    const [moderation, credential, reason] = [new PostgresModerationStore(sql), null, "My own case."];
    const requestId = await fileOpenRequest(accountId, sanctionEvent.id, reason);
    const auditId = await insertAudit(accountId, "OPEN");
    await insertAudit(accountId, "SUBSTANTIATED");
    const own = { actorId: accountId, targetAccountId: accountId, reason, plan: reason, credential };
    await expect(decide(requestId, accountId, "GRANTED", reason)).resolves.toEqual({ kind: "forbidden_imposer" });
    await expect(moderation.dismissAccountAudit({ ...own, auditId })).resolves.toEqual({ kind: "forbidden" });
    await expect(moderation.reverseBan(own)).resolves.toEqual({ kind: "forbidden" });
    await sql`update users set enforcement_state = 'RECALIBRATING' where id = ${accountId}`;
    await expect(moderation.closeRecalibration(own)).resolves.toEqual({ kind: "forbidden" });
    await sql`update users set role = 'MEMBER' where id in (${imposerId}, ${deciderId})`;
    await expect(moderation.dismissAccountAudit({ ...own, auditId })).resolves.toMatchObject({ kind: "ok" });
  }, 60_000);

  it("keeps the imposer from a second contest of its ban, and lifts nothing for one open over the first's decision", async () => {
    const { imposerId, deciderId, accountId, sanctionEvent } = await decisionFixture("BANNED");
    const firstId = await fileOpenRequest(accountId, sanctionEvent.id, "First contest.");
    await expect(decide(firstId, deciderId, "DENIED", "The sanction stands.")).resolves.toMatchObject({ kind: "ok" });
    const secondId = await fileOpenRequest(accountId, sanctionEvent.id, "Second contest.");
    await expect(decide(secondId, imposerId, "GRANTED", "My own ban.")).resolves.toEqual({ kind: "forbidden_imposer" });

    // Filing refuses the decision's event, so a request over it exists only from before that rule.
    const [stale] = await sql<{ id: string }[]>`
      insert into sanction_contest_requests (account_id, sanction_event_id, request_reason)
      select target_user_id, id, 'Over the decision.' from moderation_events where contest_request_id = ${firstId} and actor_id = ${deciderId} returning id
    `;
    await expect(decide(stale!.id, imposerId, "GRANTED", "Nothing to lift.")).resolves.toMatchObject({ kind: "already_gone" });
    expect(await enforcementState(accountId)).toBe("BANNED");
    expect(await contestEvents(stale!.id, "BANNED", "ACTIVE")).toHaveLength(0);
  }, 60_000);

  it("allows the imposer as the sole live moderator and records that on the request", async () => {
    await retireLiveModerators();
    const accountId = await insertUser("MEMBER");
    await sanctionAccount(accountId, "BANNED");
    // With every other moderator retired, the fresh sanction's actor is the
    // only live moderator left.
    const sanctionEvent = await liveSanctionEvent(accountId);
    const requestId = await fileOpenRequest(accountId, sanctionEvent.id, "One moderator, both hats.");

    const result = await decide(requestId, sanctionEvent.imposerId, "GRANTED", "The pattern does not hold.");
    expect(result).toMatchObject({ kind: "ok" });
    if (result.kind !== "ok") {
      throw new Error("Expected the sole-moderator decision to succeed.");
    }
    expect(result.value.decidedBySoleModerator).toBe(true);
    expect(result.value.decidedBy).toBe(sanctionEvent.imposerId);

    const row = await readRequestRow(requestId);
    expect(row).toMatchObject({
      state: "DECIDED",
      decision: "GRANTED",
      decided_by: sanctionEvent.imposerId,
      decided_by_sole_moderator: true,
      decided_reason: "The pattern does not hold.",
    });
  }, 60_000);

  it("records the sole-moderator flag when the only live moderator is not the imposer", async () => {
    await retireLiveModerators();
    const imposerId = await insertModerator();
    const soleDeciderId = await insertModerator();
    const accountId = await insertUser("MEMBER");
    await sanctionAccount(accountId, "BANNED");
    const sanctionEvent = await sanctionEventBy(accountId, imposerId);
    // Retire the imposer too, leaving the fresh decider as the only live
    // moderator: a sole non-imposer decides freely, and the record says the
    // decision came from the only live moderator.
    await sql`update users set deleted_at = now() where id = ${imposerId}`;

    const requestId = await fileOpenRequest(accountId, sanctionEvent.id, "The remaining moderator reviews it.");
    const result = await decide(requestId, soleDeciderId, "GRANTED", "The recalibration was miscounted.");
    expect(result).toMatchObject({ kind: "ok" });
    if (result.kind !== "ok") {
      throw new Error("Expected the sole non-imposer decision to succeed.");
    }
    expect(result.value.decidedBySoleModerator).toBe(true);
  }, 60_000);

  it("refuses a second decision on an already decided request", async () => {
    await retireLiveModerators();
    const imposerId = await insertModerator();
    const accountId = await insertUser("MEMBER");
    await sanctionAccount(accountId, "BANNED");
    const sanctionEvent = await sanctionEventBy(accountId, imposerId);
    const requestId = await fileOpenRequest(accountId, sanctionEvent.id, "First decision takes it.");
    const first = await decide(requestId, imposerId, "DENIED", "The sanction stands.");
    expect(first).toMatchObject({ kind: "ok" });

    const second = await decide(requestId, imposerId, "GRANTED", "Too late to change it.");
    // Its own answer, not the filing path's shared invalid_state: the
    // decision route carries this cause out with the already-decided message,
    // not the cannot-contest one a filer sees.
    expect(second).toEqual({ kind: "already_decided" });
    await expect(
      new SanctionContestService(store()).decideContest(
        { id: imposerId },
        { requestId, decision: "DENIED", reason: "Too late to change it." },
      ),
    ).rejects.toMatchObject({
      name: "SanctionContestError",
      code: "CONFLICT",
      message: "This contest request has already been decided.",
    });
  }, 60_000);

  it("answers not_found for an unknown request", async () => {
    const accountId = await insertUser("MEMBER");
    await sanctionAccount(accountId, "BANNED");
    await liveSanctionEvent(accountId);

    await expect(
      decide("00000000-0000-4000-8000-ffffffffffff", await insertModerator(), "DENIED", "No such request."),
    ).resolves.toEqual({ kind: "not_found" });
  }, 60_000);

  it("refuses a blank decided reason before touching the request", async () => {
    const accountId = await insertUser("MEMBER");
    await sanctionAccount(accountId, "BANNED");
    const sanctionEvent = await liveSanctionEvent(accountId);
    const requestId = await fileOpenRequest(accountId, sanctionEvent.id, "A decision carries its reason.");

    const result = await decide(requestId, await insertModerator(), "DENIED", "   ");
    expect(result).toEqual({ kind: "invalid_input" });

    const row = await readRequestRow(requestId);
    expect(row).toMatchObject({ state: "OPEN", decision: null });
  }, 60_000);

  it("writes the decision event with the deciding moderator as actor and restores eligibility on a grant, and reads back exactly", async () => {
    await retireLiveModerators();
    const imposerId = await insertModerator();
    const accountId = await insertUser("MEMBER");
    await sanctionAccount(accountId, "RECALIBRATING");
    const sanctionEvent = await sanctionEventBy(accountId, imposerId);
    const requestId = await fileOpenRequest(accountId, sanctionEvent.id, "The cohort was not representative.");
    const [sanction] = await sql<{ created_at: string }[]>`
      select created_at::text from moderation_events where id = ${sanctionEvent.id}
    `;
    expect(sanction).toBeDefined();
    vi.setSystemTime(new Date(sanction!.created_at).getTime() - 1);
    try {
      const beforeNow = await eligibilityAt(accountId, sanction!.created_at);
      expect(beforeNow).toBe(false);
    } finally {
      vi.useRealTimers();
    }

    const result = await decide(requestId, imposerId, "GRANTED", "The audit overcounted.");
    expect(result).toMatchObject({ kind: "ok" });

    const events = await sql<
      { target_user_id: string; actor_id: string; audit_id: string | null; prior_state: string; new_state: string; reason: string; contest_request_id: string | null; credential_kind: string | null; credential_token_id: string | null }[]
    >`
      select target_user_id, actor_id, audit_id, prior_state::text, new_state::text,
             reason, contest_request_id, credential_kind, credential_token_id
      from moderation_events
      where contest_request_id = ${requestId}
        and actor_id = ${imposerId}
        and prior_state::text = ${"RECALIBRATING"}
        and new_state::text = ${"RECALIBRATING"}
    `;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      target_user_id: accountId,
      actor_id: imposerId,
      audit_id: null,
      prior_state: "RECALIBRATING",
      new_state: "RECALIBRATING",
      reason: "The audit overcounted.",
      contest_request_id: requestId,
      credential_kind: null,
      credential_token_id: null,
    });

    // The grant lifted the live sanction in the decision's transaction: the
    // reversal event moved the account RECALIBRATING → ACTIVE, so eligibility
    // resumes at the lift event, not at the same-state decision event. Read
    // its timestamp as text so Postgres microseconds survive the round trip.
    const [lift] = await sql<{ created_at: string }[]>`
      select created_at::text from moderation_events
      where contest_request_id = ${requestId} and new_state = 'ACTIVE'
    `;
    expect(lift).toBeDefined();
    const liftedAt = lift!.created_at;
    // A JS clock behind the DB must not choose the post-grant probe's time.
    vi.setSystemTime(new Date(liftedAt).getTime() - 1);
    try {
      expect(await eligibilityAt(accountId, liftedAt)).toBe(true);
      const afterFuture = await eligibilityAt(accountId, new Date(new Date(liftedAt).getTime() + 60_000));
      expect(afterFuture).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    const listed = await store().listRequestsForAccount(accountId);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id: requestId,
      state: "DECIDED",
      decision: "GRANTED",
      decidedBy: imposerId,
      // The imposer here is the file's only live moderator (retireLiveModerators
      // ran above), so the record says a sole moderator decided.
      decidedBySoleModerator: true,
      decidedReason: "The audit overcounted.",
    });
    expect(listed[0]?.decidedAt).toEqual(expect.any(String));
  }, 60_000);

  it("lists open requests for the moderation queue with account, sanction state, reason and filed date", async () => {
    await retireLiveModerators();
    const imposerId = await insertModerator();
    const deciderId = await insertModerator();
    const sanctionedId = await insertUser("MEMBER");
    await sanctionAccount(sanctionedId, "BANNED");
    const openEvent = await sanctionEventBy(sanctionedId, imposerId);
    const openRequestId = await fileOpenRequest(sanctionedId, openEvent.id, "Still waiting for a moderator.");

    const decidedId = await insertUser("MEMBER");
    await sanctionAccount(decidedId, "BANNED");
    const decidedEvent = await sanctionEventBy(decidedId, imposerId);
    const decidedRequestId = await fileOpenRequest(decidedId, decidedEvent.id, "Decided while the queue is watched.");
    const decidedResult = await decide(decidedRequestId, deciderId, "DENIED", "The patterns persist.");
    expect(decidedResult).toMatchObject({ kind: "ok" });

    const open = await store().listOpenContestRequests();
    const mine = open.find((entry) => entry.requestId === openRequestId);
    expect(mine).toMatchObject({
      requestId: openRequestId,
      accountId: sanctionedId,
      sanctionState: "BANNED",
      requestReason: "Still waiting for a moderator.",
    });
    expect(mine?.accountLogin).toEqual(expect.any(String));
    expect(mine?.filedAt).toEqual(expect.any(String));
    // The decided request has left the queue.
    expect(open.map((entry) => entry.requestId)).not.toContain(decidedRequestId);
  }, 60_000);
});

describe("sanction contest grant lifts the sanction (issue 1134)", () => {
  it("grants a contest on a live BANNED sanction: lifts to ACTIVE, reactivates the flagged scope, and journals both events", async () => {
    const { deciderId, accountId, sanctionEvent } = await decisionFixture("BANNED");
    const flaggedId = await insertProbeRepository(accountId, "flagged");
    const activeId = await insertProbeRepository(accountId, "active");
    const otherReasonId = await insertProbeRepository(accountId, "inactive");
    const unregisteredId = await insertProbeRepository(accountId, "unregistered");
    await insertAudit(accountId, "SUBSTANTIATED");
    const requestId = await fileOpenRequest(accountId, sanctionEvent.id, "The ban outran its evidence.");

    const result = await decide(requestId, deciderId, "GRANTED", "The re-review cleared the pattern.");
    expect(result).toMatchObject({ kind: "ok" });

    // The account is ACTIVE and the reactivation is the reversal's own scope:
    // the rows the sanction flagged come back, a row inactive for any other
    // reason and a row the sponsor left stay exactly as they were.
    expect(await enforcementState(accountId)).toBe("ACTIVE");
    expect(await probeRepositoryShapes(accountId)).toEqual(expect.arrayContaining([
      { id: flaggedId, active: true, flag: null, unregistered: false },
      { id: activeId, active: true, flag: null, unregistered: false },
      { id: otherReasonId, active: false, flag: null, unregistered: false },
      { id: unregisteredId, active: false, flag: null, unregistered: true },
    ]));

    // Two events cite the request: the decision (same-state history) and the
    // reversal (BANNED → ACTIVE), the latter through the 1072 path's shape —
    // the deciding moderator as actor, the decided reason, the request's id.
    const decisionEvents = await contestEvents(requestId, "BANNED", "BANNED", deciderId);
    expect(decisionEvents).toHaveLength(1);
    expect(decisionEvents[0]).toMatchObject({
      target_user_id: accountId,
      actor_id: deciderId,
      audit_id: null,
      reason: "The re-review cleared the pattern.",
      credential_kind: null,
      credential_token_id: null,
      recalibration_plan: null,
    });
    const liftEvents = await contestEvents(requestId, "BANNED", "ACTIVE");
    expect(liftEvents).toHaveLength(1);
    expect(liftEvents[0]).toMatchObject({
      target_user_id: accountId,
      actor_id: deciderId,
      audit_id: null,
      reason: "The re-review cleared the pattern.",
      contest_request_id: requestId,
      credential_kind: null,
      credential_token_id: null,
      recalibration_plan: null,
    });

    // Eligibility resumes at the lift, independent of the JS clock.
    const [lift] = await sql<{ created_at: string }[]>`
      select created_at::text from moderation_events
      where contest_request_id = ${requestId} and new_state = 'ACTIVE'
    `;
    expect(lift).toBeDefined();
    vi.setSystemTime(new Date(lift!.created_at).getTime() - 1);
    try {
      expect(await eligibilityAt(accountId, lift!.created_at)).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    // The lift's row lock makes a later reversal read ACTIVE and refuse on its own state gate.
    await expect(new PostgresModerationStore(sql).reverseBan({ actorId: deciderId, targetAccountId: accountId, reason: "Nothing left.", credential: null }))
      .resolves.toEqual({ kind: "invalid_state" });
  }, 60_000);

  it("grants a contest on a live RECALIBRATING sanction through closeRecalibration's reactivation scope", async () => {
    const { deciderId, accountId, sanctionEvent } = await decisionFixture("RECALIBRATING");
    const flaggedId = await insertProbeRepository(accountId, "flagged");
    const activeId = await insertProbeRepository(accountId, "active");
    const plainInactiveId = await insertProbeRepository(accountId, "inactive");
    const unregisteredId = await insertProbeRepository(accountId, "unregistered");
    const requestId = await fileOpenRequest(accountId, sanctionEvent.id, "The recalibration was miscounted.");

    const result = await decide(requestId, deciderId, "GRANTED", "The cohort was not representative.");
    expect(result).toMatchObject({ kind: "ok" });

    // The closure's scope, not the reversal's: every inactive row that has not
    // been unregistered comes back, flagged or not.
    expect(await enforcementState(accountId)).toBe("ACTIVE");
    expect(await probeRepositoryShapes(accountId)).toEqual(expect.arrayContaining([
      { id: flaggedId, active: true, flag: null, unregistered: false },
      { id: activeId, active: true, flag: null, unregistered: false },
      { id: plainInactiveId, active: true, flag: null, unregistered: false },
      { id: unregisteredId, active: false, flag: null, unregistered: true },
    ]));

    const liftEvents = await contestEvents(requestId, "RECALIBRATING", "ACTIVE");
    expect(liftEvents).toHaveLength(1);
    expect(liftEvents[0]).toMatchObject({
      target_user_id: accountId,
      actor_id: deciderId,
      audit_id: null,
      reason: "The cohort was not representative.",
      contest_request_id: requestId,
    });
  }, 60_000);

  it("takes the already-gone path when the account moved into a different sanction while the request sat open", async () => {
    const { deciderId, accountId, sanctionEvent } = await decisionFixture("BANNED");
    const flaggedId = await insertProbeRepository(accountId, "flagged");
    const requestId = await fileOpenRequest(accountId, sanctionEvent.id, "The ban was not the sanction that stayed.");

    // A second sanction moves the account from the contested BANNED into
    // RECALIBRATING while the request sits open: the contested sanction is
    // gone, and the live one is not the one this contest is about.
    await sql`update users set enforcement_state = ${"RECALIBRATING"} where id = ${accountId}`;

    const result = await decide(requestId, deciderId, "GRANTED", "Granted over the moved-on sanction.");
    expect(result).toEqual({ kind: "already_gone", value: expect.objectContaining({ id: requestId }) });

    // The grant lands and the decision event cites it; nothing is lifted —
    // in particular the live RECALIBRATING sanction survives untouched, with
    // its flagged repository still down.
    expect(await readRequestRow(requestId)).toMatchObject({ state: "DECIDED", decision: "GRANTED" });
    expect(await enforcementState(accountId)).toBe("RECALIBRATING");
    expect(await probeRepositoryShapes(accountId)).toEqual([
      { id: flaggedId, active: false, flag: expect.any(Date), unregistered: false },
    ]);
    const decisionEvents = await contestEvents(requestId, "RECALIBRATING", "RECALIBRATING", deciderId);
    expect(decisionEvents).toHaveLength(1);
    expect(await contestEvents(requestId, "BANNED", "ACTIVE")).toHaveLength(0);
    expect(await contestEvents(requestId, "RECALIBRATING", "ACTIVE")).toHaveLength(0);
  }, 60_000);

  it.each([["GRANTED", "ok"], ["GRANTED", "already_gone"], ["DENIED", "ok"]] as const)(
    "lifts a member derived from the owner's live ban only when a %s decision answering %s lifts the owner",
    async (decision, kind) => {
      const { imposerId, deciderId, accountId: ownerId } = await decisionFixture("BANNED");
      const { memberId, ownerEventId } = await derivedMember(ownerId, imposerId);
      const requestId = await fileOpenRequest(ownerId, ownerEventId, "The owner's ban outran its evidence.");
      if (kind === "already_gone") {
        await sql`update users set enforcement_state = ${"ACTIVE"} where id = ${ownerId}`;
      }

      await expect(decide(requestId, deciderId, decision, "Decided on the re-review.")).resolves.toMatchObject({ kind });
      const lifted = decision === "GRANTED" && kind === "ok";
      expect(await enforcementState(memberId)).toBe(lifted ? "ACTIVE" : "BANNED");
      await expect(sql`
        select prior_state::text, actor_id, audit_id, reason, contest_request_id, owner_sanction_event_id
        from moderation_events where target_user_id = ${memberId} and new_state = 'ACTIVE'
      `).resolves.toEqual(lifted ? [{ prior_state: "BANNED", actor_id: deciderId, audit_id: null, reason: "Decided on the re-review.",
        contest_request_id: requestId, owner_sanction_event_id: ownerEventId }] : []);
    }, 60_000);

  it("denies a contest without touching the sanction", async () => {
    const { deciderId, accountId, sanctionEvent } = await decisionFixture("BANNED");
    const flaggedId = await insertProbeRepository(accountId, "flagged");
    const requestId = await fileOpenRequest(accountId, sanctionEvent.id, "Please lift it anyway.");

    const result = await decide(requestId, deciderId, "DENIED", "The confirmed patterns persist.");
    expect(result).toMatchObject({ kind: "ok", value: { decidedBySoleModerator: false, decidedBy: deciderId } });

    expect(await enforcementState(accountId)).toBe("BANNED");
    expect(await probeRepositoryShapes(accountId)).toEqual([
      { id: flaggedId, active: false, flag: expect.any(Date), unregistered: false },
    ]);
    const decisionEvents = await contestEvents(requestId, "BANNED", "BANNED", deciderId);
    expect(decisionEvents).toHaveLength(1);
    expect(await contestEvents(requestId, "BANNED", "ACTIVE")).toHaveLength(0);
  }, 60_000);

  it.each([["GRANTED", "already_gone"], ["DENIED", "ok"]] as const)(
    "records a %s decision answering %s on the live state when a ban reversal commits first, leaving eligibility alone",
    async (decision, kind) => {
      const { deciderId, accountId, sanctionEvent } = await decisionFixture("BANNED");
      await insertAudit(accountId, "SUBSTANTIATED");
      const requestId = await fileOpenRequest(accountId, sanctionEvent.id, "Filed before the reversal landed.");

      // The 1072 reversal commits first, in its own transaction.
      await reverseBan(accountId);
      // Flagged after the reversal, so only a lift the decision must not run would bring it back.
      const flaggedId = await insertProbeRepository(accountId, "flagged");

      const result = await decide(requestId, deciderId, decision, "The decision arrived second.");
      expect(result).toEqual({ kind, value: expect.objectContaining({ id: requestId }) });
      expect(await readRequestRow(requestId)).toMatchObject({ state: "DECIDED", decision });
      expect(await enforcementState(accountId)).toBe("ACTIVE");
      expect(await probeRepositoryShapes(accountId)).toEqual([
        { id: flaggedId, active: false, flag: expect.any(Date), unregistered: false },
      ]);

      // decided_at is the transaction's now(): the event is stamped after the account lock, not at the start.
      const events = await sql<{ prior_state: string; new_state: string; created_at: string; after_start: boolean }[]>`
        select prior_state::text, new_state::text, events.created_at::text, events.created_at > decided_at as after_start
        from moderation_events as events join sanction_contest_requests as requests on requests.id = contest_request_id
        where contest_request_id = ${requestId} and actor_id = ${deciderId}
      `;
      expect(await eligibilityAt(accountId, events[0]!.created_at)).toBe(true);
      expect(events).toMatchObject([{ prior_state: "ACTIVE", new_state: "ACTIVE", after_start: true }]);
      expect(await contestEvents(requestId, "BANNED", "ACTIVE")).toHaveLength(0);
    }, 60_000);

  it("records a grant over a reversed ban as already gone, leaving in force the later ban nobody contested", async () => {
    const [imposerId, deciderId, accountId] = [await insertModerator(), await insertModerator(), await insertUser("MEMBER")];
    const requestId = await fileOpenRequest(accountId, await substantiatedBan(accountId, imposerId), "Filed against the first ban.");
    await reverseBan(accountId);
    const laterBanId = await substantiatedBan(accountId, imposerId);
    expect((await store().listFileableSanctions(accountId)).map((sanction) => sanction.id)).toEqual([laterBanId]);

    const result = await decide(requestId, deciderId, "GRANTED", "The first ban was wrong.");
    expect(result).toEqual({ kind: "already_gone", value: expect.objectContaining({ id: requestId, decision: "GRANTED" }) });
    expect(await enforcementState(accountId)).toBe("BANNED");
    await expect(sql`select participation_eligible_at(${accountId}, clock_timestamp()) as eligible`).resolves.toEqual([{ eligible: false }]);
    expect(await contestEvents(requestId, "BANNED", "ACTIVE")).toHaveLength(0);
  }, 60_000);

  it.each([["first", 0], ["second", 1]] as const)("lifts only the %s of two bans when its contest is granted, and the account with the last", async (_which, contested) => {
    const [imposerId, deciderId, accountId] = [await insertModerator(), await insertModerator(), await insertUser("MEMBER")];
    const bans = [await substantiatedBan(accountId, imposerId), await substantiatedBan(accountId, imposerId)];
    const [granted, kept] = [bans[contested]!, bans[1 - contested]!];
    const flaggedId = await insertProbeRepository(accountId, "flagged");
    const [memberId, laterMemberId] = [await teamMember(accountId), await teamMember(accountId)];
    await expect(sanctionMember(memberId, granted, imposerId)).resolves.toMatchObject({ kind: "ok" });
    const requestId = await fileOpenRequest(accountId, granted, "One ban of the two.");

    await expect(decide(requestId, deciderId, "GRANTED", "That one was wrong.")).resolves.toMatchObject({ kind: "ok" });
    expect(await readRequestRow(requestId)).toMatchObject({ state: "DECIDED", decision: "GRANTED" });
    expect([await enforcementState(accountId), await enforcementState(memberId)]).toEqual(["BANNED", "BANNED"]);
    expect(await eligibilityAt(accountId, "now")).toBe(false);
    expect(await probeRepositoryShapes(accountId)).toMatchObject([{ id: flaggedId, active: false }]);
    expect(await contestEvents(requestId, "BANNED", "BANNED", deciderId)).toHaveLength(1);
    expect(await contestEvents(requestId, "BANNED", "ACTIVE")).toHaveLength(0);
    expect((await store().listFileableSanctions(accountId)).map((sanction) => sanction.id)).toEqual([kept]);
    await expect(store().fileSanctionContest({ accountId, sanctionEventId: granted, reason: "Again." })).resolves.toEqual({ kind: "invalid_state" });
    await expect(sanctionMember(laterMemberId, granted, imposerId)).resolves.toEqual({ kind: "invalid_state" });
    await expect(sanctionMember(laterMemberId, kept, imposerId)).resolves.toMatchObject({ kind: "ok" });

    const lastId = await fileOpenRequest(accountId, kept, "And the other.");
    await expect(decide(lastId, deciderId, "GRANTED", "So was that one.")).resolves.toMatchObject({ kind: "ok" });
    for (const id of [accountId, memberId, laterMemberId]) expect(await enforcementState(id)).toBe("ACTIVE");
    expect(await eligibilityAt(accountId, "now")).toBe(true);
    await expect(store().listFileableSanctions(accountId)).resolves.toEqual([]);
  }, 60_000);

  it("maps the grant's effects onto the service's decision outcome", async () => {
    await retireLiveModerators();
    const imposerId = await insertModerator();
    const deciderId = await insertModerator();
    const service = new SanctionContestService(store());

    // A grant on a live sanction lifts it.
    const liveId = await insertUser("MEMBER");
    await sanctionAccount(liveId, "BANNED");
    const liveEvent = await sanctionEventBy(liveId, imposerId);
    const liveRequestId = await fileOpenRequest(liveId, liveEvent.id, "Live when granted.");
    await expect(
      service.decideContest({ id: deciderId }, { requestId: liveRequestId, decision: "GRANTED", reason: "Lifted now." }),
    ).resolves.toMatchObject({ effect: "lifted", request: { id: liveRequestId, decision: "GRANTED" } });
    expect(await enforcementState(liveId)).toBe("ACTIVE");

    // A grant on an already-lifted sanction reports already-gone.
    const goneId = await insertUser("MEMBER");
    await sanctionAccount(goneId, "BANNED");
    const goneEvent = await sanctionEventBy(goneId, imposerId);
    const goneRequestId = await fileOpenRequest(goneId, goneEvent.id, "Gone when granted.");
    await sql`update users set enforcement_state = ${"ACTIVE"} where id = ${goneId}`;
    await expect(
      service.decideContest({ id: deciderId }, { requestId: goneRequestId, decision: "GRANTED", reason: "Gone already." }),
    ).resolves.toMatchObject({ effect: "already_gone", request: { id: goneRequestId, decision: "GRANTED" } });

    // A denial records without an effect on the sanction.
    const deniedId = await insertUser("MEMBER");
    await sanctionAccount(deniedId, "BANNED");
    const deniedEvent = await sanctionEventBy(deniedId, imposerId);
    const deniedRequestId = await fileOpenRequest(deniedId, deniedEvent.id, "Denied.");
    await expect(
      service.decideContest({ id: deciderId }, { requestId: deniedRequestId, decision: "DENIED", reason: "It stands." }),
    ).resolves.toMatchObject({ effect: "recorded", request: { id: deniedRequestId, decision: "DENIED" } });
    expect(await enforcementState(deniedId)).toBe("BANNED");
  }, 60_000);
});

/** Reads the account's enforcement state, the way the concurrency pins compare post-state. */
async function enforcementState(accountId: string): Promise<string> {
  const [row] = await sql<{ enforcement_state: string }[]>`
    select enforcement_state::text from users where id = ${accountId}
  `;
  if (row === undefined) {
    throw new Error("Expected the account to exist.");
  }
  return row.enforcement_state;
}

/** Retires the live roster, then seeds a fresh imposer and decider and an account in `state` under the imposer's sanction event. */
async function decisionFixture(state: "RECALIBRATING" | "BANNED") {
  await retireLiveModerators();
  const [imposerId, deciderId, accountId] = [await insertModerator(), await insertModerator(), await insertUser("MEMBER")];
  await sanctionAccount(accountId, state);
  return { imposerId, deciderId, accountId, sanctionEvent: await sanctionEventBy(accountId, imposerId) };
}

/** Reads the contest-cited events between the two named states by the named actor. */
async function contestEvents(requestId: string, priorState: string, newState: string, actorId?: string) {
  return sql<
    {
      target_user_id: string;
      actor_id: string;
      audit_id: string | null;
      prior_state: string;
      new_state: string;
      reason: string;
      contest_request_id: string | null;
      credential_kind: string | null;
      credential_token_id: string | null;
      recalibration_plan: string | null;
    }[]
  >`
    select target_user_id, actor_id, audit_id, prior_state::text, new_state::text,
           reason, contest_request_id, credential_kind, credential_token_id, recalibration_plan
    from moderation_events
    where contest_request_id = ${requestId}
      and prior_state::text = ${priorState}
      and new_state::text = ${newState}
      and (${actorId === undefined} or actor_id = ${actorId ?? requestId})
  `;
}

/**
 * Inserts a repository probe in one of the four shapes the reactivation scopes
 * read: active, flagged (sanction-deactivated), inactive for another reason,
 * and unregistered by the sponsor.
 */
async function insertProbeRepository(
  sponsorId: string,
  shape: "active" | "flagged" | "inactive" | "unregistered",
): Promise<string> {
  const githubRepositoryId = probeExternalId++;
  const [row] = await sql<{ id: string }[]>`
    insert into registered_repositories (
      github_repository_id, owner_name, sponsor_id, visibility, github_webhook_id, difficulty_scheme,
      active, unregistered_at, sanction_deactivated_at
    )
    values (
      ${githubRepositoryId}, ${`example/probe-${githubRepositoryId}`}, ${sponsorId}, ${"PUBLIC"},
      ${probeExternalId + 500_000}, ${sql.json(probeDifficultyScheme())},
      ${shape === "active"},
      ${shape === "unregistered" ? new Date() : null},
      ${shape === "flagged" ? new Date() : null}
    )
    returning id
  `;
  return row!.id;
}

async function probeRepositoryShapes(accountId: string): Promise<Array<{ id: string; active: boolean; flag: Date | null; unregistered: boolean }>> {
  const rows = await sql<{ id: string; active: boolean; flag: Date | null; unregistered: boolean }[]>`
    select id, active, sanction_deactivated_at as flag, (unregistered_at is not null) as unregistered
    from registered_repositories
    where sponsor_id = ${accountId}
    order by id
  `;
  return rows;
}

function probeDifficultyScheme() {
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

/**
 * Seeds an audit in `state`: a SUBSTANTIATED one is what a 1072 reversal anchors
 * on (the concurrency pins drive the real reverseBan, which refuses a banned
 * account with no audit to anchor its event), an OPEN one an audit event.
 */
async function insertAudit(accountId: string, state: "OPEN" | "SUBSTANTIATED"): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    insert into calibration_audits (
      account_id, repository_id, reporter_id, moderator_id, state, rationale,
      sample_started_at, sample_ended_at, settled_sample_size, prior_enforcement_state,
      cohort_definition, cohort_statistics
    )
    values (
      ${accountId}, null, ${accountId}, ${accountId}, ${state},
      ${"The audit behind the sanction."},
      ${new Date("2020-01-01T00:00:00.000Z")}, ${new Date("2030-01-01T00:00:00.000Z")}, 10, ${"ACTIVE"},
      ${sql.json({ sampleStartedAt: "2020-01-01T00:00:00.000Z", sampleEndedAt: "2030-01-01T00:00:00.000Z", selfWorkPairs: [], outsiderSettlementPairs: [] })},
      ${sql.json({ selfWork: { count: 0, meanDelta: 0, medianDelta: 0 }, outsider: { count: 0, meanDelta: 0, medianDelta: 0 }, differenceBetweenMeans: 0 })}
    )
    returning id
  `;
  return row!.id;
}

async function eligibilityAt(accountId: string, at: Date | string): Promise<boolean> {
  // Bind text explicitly: postgres.js's timestamptz serializer truncates to
  // JS milliseconds even when passed a string with PostgreSQL microseconds.
  const timestamp = at instanceof Date ? at.toISOString() : at;
  const [row] = await sql<{ eligible: boolean }[]>`
    select participation_eligible_at(${accountId}, ${timestamp}::text::timestamptz) as eligible
  `;
  if (row === undefined) {
    throw new Error("Eligibility probe returned no row.");
  }
  return row.eligible;
}

async function insertUser(role: "MEMBER" | "MODERATOR"): Promise<string> {
  const githubUserId = externalId++;
  const [row] = await sql<{ id: string }[]>`
    insert into users (github_user_id, github_login, role)
    values (${githubUserId}, ${`contest-${githubUserId}`}, ${role})
    returning id
  `;
  return row!.id;
}

async function insertModerator(): Promise<string> {
  return insertUser("MODERATOR");
}

/** Stamps the account into a sanction state without writing a moderation event. */
async function sanctionAccount(accountId: string, state: "RECALIBRATING" | "BANNED"): Promise<void> {
  await sql`update users set enforcement_state = ${state} where id = ${accountId}`;
}

/** The sanction's own moderation event, the way a substantiation would write it, imposed by a fresh moderator. */
async function liveSanctionEvent(accountId: string): Promise<{ id: string; reason: string; imposerId: string }> {
  const imposerId = await insertModerator();
  return { ...(await sanctionEventBy(accountId, imposerId)), imposerId };
}

/**
 * Retires every live moderator so a test can pin the sole-moderator rule
 * against a known roster: role changes and deletions leave the live set to
 * whatever the file's earlier tests-insertions left behind otherwise.
 */
async function retireLiveModerators(): Promise<void> {
  await sql`update users set deleted_at = now() where role = ${"MODERATOR"} and deleted_at is null`;
}

/**
 * Writes the sanction event with an explicit imposer, the way a decision-path
 * test needs: the imposer is who the event's actor names, and the immutability
 * trigger forbids rewriting it afterwards.
 */
async function sanctionEventBy(accountId: string, imposerId: string): Promise<{ id: string; reason: string }> {
  const [current] = await sql<{ enforcement_state: string }[]>`
    select enforcement_state::text from users where id = ${accountId}
  `;
  if (current === undefined) {
    throw new Error("Expected the sanctioned account to exist.");
  }
  const [row] = await sql<{ id: string; reason: string }[]>`
    insert into moderation_events (target_user_id, actor_id, prior_state, new_state, reason)
    values (
      ${accountId},
      ${imposerId},
      ${"WARNED"},
      ${current.enforcement_state},
      ${`Sanction event ${externalId++} — the third confirmed pattern.`}
    )
    returning id, reason
  `;
  return row!;
}

/** Bans the account through the real store, on a third substantiated audit, and returns the ban's event. */
async function substantiatedBan(accountId: string, actorId: string): Promise<string> {
  const auditId = await insertAudit(accountId, "OPEN");
  await sql`update users set confirmed_miscalibration_count = 2 where id = ${accountId}`;
  await expect(new PostgresModerationStore(sql).substantiateAccountAudit({ actorId, auditId, reason: "Substantiated.", credential: null }))
    .resolves.toMatchObject({ kind: "ok", value: { targetState: "BANNED" } });
  const [event] = await sql<{ id: string }[]>`select id from moderation_events where audit_id = ${auditId}`;
  return event!.id;
}

/** Reverses the account's ban through the real store. */
async function reverseBan(targetAccountId: string): Promise<void> {
  await expect(new PostgresModerationStore(sql).reverseBan({ actorId: await insertModerator(), targetAccountId, reason: "The reversal won the race.", credential: null }))
    .resolves.toMatchObject({ kind: "ok", value: { priorState: "BANNED", targetState: "ACTIVE" } });
}

/** A new member of the team the owner leads. */
async function teamMember(ownerId: string): Promise<string> {
  const memberId = await insertUser("MEMBER");
  const [team] = await sql<{ id: string }[]>`
    insert into teams (lead_id, name) values (${ownerId}, ${ownerId}) on conflict (lead_id) do update set name = excluded.name returning id
  `;
  await sql`insert into team_memberships (team_id, user_id) values (${team!.id}, ${ownerId}), (${team!.id}, ${memberId}) on conflict do nothing`;
  return memberId;
}

/** The owner-sanction action on the member, citing one of the owner's sanction events. */
function sanctionMember(memberAccountId: string, ownerSanctionEventId: string, actorId: string) {
  return new PostgresModerationStore(sql).applyOwnerSanction({
    actorId, memberAccountId, ownerSanctionEventId, reason: "The member acts for its owner.", credential: null,
  });
}

/** A team member set by the owner-sanction action to the owner's live state on a substantiated audit's event. */
async function derivedMember(ownerId: string, moderatorId: string): Promise<{ memberId: string; ownerEventId: string }> {
  const [memberId, auditId] = [await teamMember(ownerId), await insertAudit(ownerId, "SUBSTANTIATED")];
  const [event] = await sql<{ id: string }[]>`
    insert into moderation_events (target_user_id, actor_id, audit_id, prior_state, new_state, reason)
    select id, ${moderatorId}, ${auditId}, 'RECALIBRATING', enforcement_state, 'Substantiated.' from users where id = ${ownerId} returning id
  `;
  await expect(sanctionMember(memberId, event!.id, moderatorId)).resolves.toMatchObject({ kind: "ok" });
  return { memberId, ownerEventId: event!.id };
}
