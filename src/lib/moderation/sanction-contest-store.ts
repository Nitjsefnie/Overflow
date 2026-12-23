import { getSql } from "@/lib/db/client";
import type { EnforcementState, SqlClient } from "@/lib/db/types";
import { liftSanctions } from "@/lib/moderation/sanction-lift";
import type {
  FileableSanction,
  OpenContestRequestProjection,
  SanctionContestDecision,
  SanctionContestRequest,
  SanctionContestState,
  SanctionContestStore,
  SanctionContestStoreResult,
} from "@/lib/moderation/sanction-contest-service";
import { LADDER_RANK, standingSanctions, stateInForce, type StandingSanction } from "@/lib/moderation/standing-sanctions";

type RequestRow = {
  id: string;
  account_id: string;
  sanction_event_id: string;
  request_reason: string;
  state: SanctionContestState;
  decision: SanctionContestDecision | null;
  decided_by: string | null;
  decided_by_sole_moderator: boolean;
  decided_reason: string | null;
  decided_at: string | Date | null;
  created_at: string | Date;
};

/**
 * Reads and writes sanction contest requests.
 *
 * Every authorization here is a database read, not a claim from the caller:
 * the filing transaction locks the account and the named event, and refuses
 * unless the event imposed one of the account's recalibrations or bans still
 * standing (standing-sanctions.ts), also beneath a higher one. The
 * one-open-per-sanction rule is the partial unique index's (migration 061),
 * whose violation this store maps onto the same invalid_state every other
 * non-live-sanction refusal carries, the way the settlement override store maps
 * its index's violation onto a conflict.
 *
 * The decision transaction enforces the deciding-moderator rule server-side:
 * the imposer is the actor on the request's sanction event, and where another
 * live moderator exists that imposer is refused (forbidden_imposer); alone,
 * they decide and the row records decided_by_sole_moderator. A decision
 * records outcome and reason and writes its own moderation event. A GRANTED
 * decision also ends the contested sanction: the account falls to what else
 * stands, through the shared lift (src/lib/moderation/sanction-lift.ts) in the
 * same transaction, with an event citing the request's id. Where the state does
 * not change the decision's event alone records it, and where the sanction no
 * longer stands the store answers already_gone.
 */
export class PostgresSanctionContestStore implements SanctionContestStore {
  private readonly sql: SqlClient;

  public constructor(sql: SqlClient = getSql()) {
    this.sql = sql;
  }

  public async fileSanctionContest(input: {
    accountId: string;
    sanctionEventId: string;
    reason: string;
  }): Promise<SanctionContestStoreResult<SanctionContestRequest>> {
    return this.fileSanctionContestInTransaction(input).catch((error: unknown) => {
      // Two filings raised at once both pass the transaction's reads; the
      // partial unique index is what actually holds the one-open-per-sanction
      // rule, so its violation is the same refusal rather than an unexplained
      // failure. The catch sits OUTSIDE sql.begin: postgres.js records any
      // query error inside a transaction as an uncaught one and re-throws it
      // after rollback even when the callback caught it — the credit
      // adjustment store maps its constraint failures the same way.
      if (isUniqueViolation(error)) {
        return { kind: "invalid_state" };
      }
      throw error;
    }) as Promise<SanctionContestStoreResult<SanctionContestRequest>>;
  }

  private async fileSanctionContestInTransaction(input: {
    accountId: string;
    sanctionEventId: string;
    reason: string;
  }): Promise<SanctionContestStoreResult<SanctionContestRequest>> {
    return this.sql.begin(async (transaction): Promise<SanctionContestStoreResult<SanctionContestRequest>> => {
      const [account] = await transaction<{ id: string; enforcement_state: EnforcementState }[]>`
        select id, enforcement_state
        from users
        where id = ${input.accountId}
        for update
      `;
      if (account === undefined) {
        return { kind: "not_found" };
      }

      const [event] = await transaction<{ id: string }[]>`
        select id from moderation_events where id = ${input.sanctionEventId} for update
      `;
      if (event === undefined) {
        return { kind: "not_found" };
      }
      if (!fileableSanctions(await standingSanctions(transaction, account.id)).some((sanction) => sanction.eventId === event.id)) {
        return { kind: "invalid_state" };
      }

      const [row] = await transaction<RequestRow[]>`
        insert into sanction_contest_requests (account_id, sanction_event_id, request_reason)
        values (${input.accountId}, ${input.sanctionEventId}, ${input.reason})
        returning
          id, account_id, sanction_event_id, request_reason, state::text as state,
          decision::text as decision, decided_by, decided_by_sole_moderator,
          decided_reason, decided_at, created_at
      `;
      if (row === undefined) {
        throw new Error("Sanction contest insert returned no row.");
      }
      const request = toRequest(row);

      // The filing is moderation history, not an enforcement change: the
      // account's state on both sides makes it a same-state no-op for every
      // eligibility reader (participation_eligible_at and its TypeScript
      // mirror take the latest event's new_state, which this leaves alone).
      // audit_id stays null — no calibration audit stands behind a filing —
      // and the credential columns stay null, which their check accepts.
      await transaction`
        insert into moderation_events (
          target_user_id,
          actor_id,
          audit_id,
          prior_state,
          new_state,
          reason,
          contest_request_id,
          created_at
        )
        values (
          ${input.accountId},
          ${input.accountId},
          null,
          ${account.enforcement_state},
          ${account.enforcement_state},
          ${input.reason},
          ${request.id},
          clock_timestamp()
        )
      `;

      return { kind: "ok", value: request };
    });
  }

  /**
   * Decides an OPEN contest request: records the outcome, the deciding
   * moderator, the reason and the sole-moderator record, and writes the
   * decision's moderation event.
   *
   * The deciding-moderator rule is enforced here, against the database, not
   * in the route: the request row is locked FOR UPDATE, the imposer is read
   * off the sanction event's actor_id, and the live moderator set is read
   * with the roster's own semantics (role MODERATOR, deleted_at is null).
   * Where the imposer decides with any other live moderator present the
   * result is forbidden_imposer and nothing is written; alone, they may
   * decide, and the row says the decision came from the only live moderator.
   */
  public async decideSanctionContest(input: {
    requestId: string;
    moderatorAccountId: string;
    decision: SanctionContestDecision;
    decidedReason: string;
  }): Promise<SanctionContestStoreResult<SanctionContestRequest>> {
    if (input.decidedReason.trim().length === 0) {
      return { kind: "invalid_input" };
    }
    return this.sql.begin(async (transaction): Promise<SanctionContestStoreResult<SanctionContestRequest>> => {
      const [request] = await transaction<RequestRow[]>`
        select
          id, account_id, sanction_event_id, request_reason, state::text as state,
          decision::text as decision, decided_by, decided_by_sole_moderator,
          decided_reason, decided_at, created_at
        from sanction_contest_requests
        where id = ${input.requestId}
        for update
      `;
      if (request === undefined) {
        return { kind: "not_found" };
      }
      // Its own answer, not the filing path's invalid_state: an
      // already-decided request reads to a moderator as "decided, too late",
      // not as the filer's "cannot be contested right now".
      if (request.state !== "OPEN") {
        return { kind: "already_decided" };
      }

      // The imposer is the actor on the sanction event. A plain read, not a
      // lock: actor_id is immutable (the migration 007 trigger), so it cannot
      // move under this decision, and taking the event's row lock would invert
      // the filing path's lock order (account, then event) against this one
      // (request, then event read) and open a deadlock window between a filing
      // and a decision.
      const [sanctionEvent] = await transaction<{ actor_id: string }[]>`
        select actor_id
        from moderation_events
        where id = ${request.sanction_event_id}
      `;
      if (sanctionEvent === undefined) {
        // The foreign key guarantees existence; the guard narrows the type.
        return { kind: "not_found" };
      }

      // The roster's live-only semantics, read fresh in the same transaction:
      // a role change or deletion since the request was filed is honoured.
      const liveModerators = await transaction<{ id: string }[]>`
        select id from users
        where role = 'MODERATOR' and deleted_at is null
        order by id
      `;
      const decidingModeratorIsImposer = sanctionEvent.actor_id === input.moderatorAccountId;
      const soleModerator = liveModerators.length === 1 && liveModerators[0]!.id === input.moderatorAccountId;
      if (decidingModeratorIsImposer && liveModerators.length > 1) {
        return { kind: "forbidden_imposer" };
      }

      // Before the request changes: a filing holds this account while its insert waits for that change.
      const [account] = await transaction<{ id: string; enforcement_state: EnforcementState }[]>`
        select id, enforcement_state
        from users
        where id = ${request.account_id}
        for no key update
      `;
      if (account === undefined) {
        // The foreign key guarantees existence; the guard narrows the type.
        return { kind: "not_found" };
      }

      // Under the account lock, so two grants serialize, and before this grant is written.
      const standing = await standingSanctions(transaction, account.id);

      const [row] = await transaction<RequestRow[]>`
        update sanction_contest_requests
        set state = 'DECIDED',
            decision = ${input.decision},
            decided_by = ${input.moderatorAccountId},
            decided_by_sole_moderator = ${soleModerator},
            decided_reason = ${input.decidedReason},
            decided_at = now()
        where id = ${input.requestId}
        returning
          id, account_id, sanction_event_id, request_reason, state::text as state,
          decision::text as decision, decided_by, decided_by_sole_moderator,
          decided_reason, decided_at, created_at
      `;
      if (row === undefined) {
        throw new Error("Sanction contest decision update returned no row.");
      }

      // The decision is moderation history: the locked account's live state on
      // both sides leaves eligibility as it was, even where the contested
      // sanction has gone. No calibration audit stands behind it. Stamped after
      // the account lock: transaction start may predate a change it waited for.
      await transaction`
        insert into moderation_events (
          target_user_id,
          actor_id,
          audit_id,
          prior_state,
          new_state,
          reason,
          contest_request_id,
          created_at
        )
        values (
          ${row.account_id},
          ${input.moderatorAccountId},
          null,
          ${account.enforcement_state},
          ${account.enforcement_state},
          ${input.decidedReason},
          ${row.id},
          clock_timestamp()
        )
      `;

      if (input.decision === "DENIED") {
        return { kind: "ok", value: toRequest(row) };
      }

      // The lift runs in the decision's own transaction: a sanction reversed
      // while the request sat open is not lifted, nor a later one nobody
      // contested, and one lifted here refuses a later reverseBan.
      const remaining = standing.filter((sanction) => sanction.eventId !== request.sanction_event_id);
      if (remaining.length === standing.length) {
        // The grant itself is recorded above; only the lift is skipped, and
        // the distinct result kind tells the route to journal it that way.
        return { kind: "already_gone", value: toRequest(row) };
      }
      if (stateInForce(remaining) !== account.enforcement_state) {
        await liftSanctions(transaction, {
          account,
          remaining,
          reason: input.decidedReason,
          actorId: input.moderatorAccountId,
          auditId: null,
          cohort: null,
          recalibrationPlan: null,
          credential: null,
          contestRequestId: row.id,
        });
      }

      return { kind: "ok", value: toRequest(row) };
    });
  }

  public async listRequestsForAccount(accountId: string): Promise<SanctionContestRequest[]> {
    const rows = await this.sql<RequestRow[]>`
      select
        id, account_id, sanction_event_id, request_reason, state::text as state,
        decision::text as decision, decided_by, decided_by_sole_moderator,
        decided_reason, decided_at, created_at
      from sanction_contest_requests
      where account_id = ${accountId}
      order by created_at desc, id desc
    `;
    return rows.map(toRequest);
  }

  public async listFileableSanctions(accountId: string): Promise<FileableSanction[]> {
    return fileableSanctions(await standingSanctions(this.sql, accountId)).reverse().map((sanction) => ({
      id: sanction.eventId,
      newState: sanction.state,
      reason: sanction.reason,
      occurredAt: toTimestamp(sanction.createdAt),
    }));
  }

  /**
   * The moderation queue's read: every OPEN contest request with the account
   * name, the sanction's own state while it stands, the filed reason and the
   * filed date, oldest first so the queue drains in filing order.
   */
  public async listOpenContestRequests(): Promise<OpenContestRequestProjection[]> {
    const rows = await this.sql<
      {
        request_id: string;
        account_id: string;
        github_login: string;
        sanction_event_id: string;
        event_state: EnforcementState;
        request_reason: string;
        created_at: string | Date;
      }[]
    >`
      select
        requests.id as request_id,
        requests.account_id,
        users.github_login,
        requests.sanction_event_id,
        events.new_state::text as event_state,
        requests.request_reason,
        requests.created_at
      from sanction_contest_requests as requests
      join users on users.id = requests.account_id
      join moderation_events as events on events.id = requests.sanction_event_id
      where requests.state = 'OPEN'
      order by requests.created_at asc, requests.id asc
    `;
    return Promise.all(rows.map(async (row) => ({
      requestId: row.request_id,
      accountId: row.account_id,
      accountLogin: row.github_login,
      // An event can record a higher state than the sanction it imposed beneath another.
      sanctionState: (await standingSanctions(this.sql, row.account_id)).find(({ eventId }) => eventId === row.sanction_event_id)?.state ?? row.event_state,
      requestReason: row.request_reason,
      filedAt: toTimestamp(row.created_at),
    })));
  }
}

/** The standing sanctions the account can contest: a recalibration or a ban an event imposed. */
function fileableSanctions(standing: readonly StandingSanction[]): (StandingSanction & { eventId: string })[] {
  return standing.filter((sanction): sanction is StandingSanction & { eventId: string } => (
    sanction.eventId !== null && LADDER_RANK[sanction.state] >= LADDER_RANK.RECALIBRATING));
}

function toRequest(row: RequestRow): SanctionContestRequest {
  return {
    id: row.id,
    accountId: row.account_id,
    sanctionEventId: row.sanction_event_id,
    requestReason: row.request_reason,
    state: row.state,
    decision: row.decision,
    decidedBy: row.decided_by,
    decidedBySoleModerator: row.decided_by_sole_moderator,
    decidedReason: row.decided_reason,
    decidedAt: row.decided_at === null ? null : toTimestamp(row.decided_at),
    createdAt: toTimestamp(row.created_at),
  };
}

function toTimestamp(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.valueOf())) {
    throw new Error("Database record timestamp was invalid.");
  }
  return date.toISOString();
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "23505";
}
