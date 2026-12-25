import type { DashboardSql } from "@/lib/dashboard/queries";
import type { EnforcementState, SqlClient, TransactionClient } from "@/lib/db/types";
import { deriveSubstantiatedState, type SubstantiatedEnforcementState } from "@/lib/moderation/transitions";

export type StandingSanction = {
  /** Null where no event explains it. */
  eventId: string | null;
  /** The account itself, or the team owner it derives from. */
  source: string;
  /** Null for the account's own sanction. */
  ownerLogin: string | null;
  ownerSanctionEventId: string | null;
  /** Its own level, which can be below the state its event set. */
  state: SubstantiatedEnforcementState;
  reason: string;
  createdAt: string | Date;
};

export type SanctionSources = { ownSanction: boolean; ownerLogins: string[] };

// Nothing ranks below ACTIVE and UNDER_AUDIT: neither is a sanction.
export const LADDER_RANK: Record<EnforcementState, number> = { ACTIVE: 0, UNDER_AUDIT: 0, WARNED: 1, RECALIBRATING: 2, BANNED: 3 };

type HistoryRow = {
  enforcement_state: EnforcementState;
  confirmed_miscalibration_count: number;
  id: string | null;
  prior_state: EnforcementState;
  new_state: EnforcementState;
  confirmed_state: SubstantiatedEnforcementState | null;
  reason: string;
  created_at: string | Date;
  owner_sanction_event_id: string | null;
  owner_id: string | null;
  owner_login: string | null;
  /** Set on an own audit's confirmation and on a later closure or reversal. */
  confirmed_audit_id: string | null;
  contested_event_id: string | null;
};

/**
 * The account's sanctions in force, oldest first, replayed from its events. From
 * one source a higher sanction replaces a lower, and equal ones both stand. A
 * caller that writes from the answer holds the account's lock.
 */
export async function standingSanctions(sql: SqlClient | TransactionClient, accountId: string): Promise<StandingSanction[]> {
  const rows = await sql<HistoryRow[]>`
    select users.enforcement_state, users.confirmed_miscalibration_count,
      events.id, events.prior_state, events.new_state, events.confirmed_state, events.reason, events.created_at, events.owner_sanction_event_id,
      cited.target_user_id as owner_id, owners.github_login as owner_login, audits.id as confirmed_audit_id, granted.sanction_event_id as contested_event_id
    from users
    left join moderation_events as events on events.target_user_id = users.id
    left join moderation_events as cited on cited.id = events.owner_sanction_event_id
    left join users as owners on owners.id = cited.target_user_id
    left join calibration_audits as audits on audits.id = events.audit_id and audits.account_id = users.id
      and audits.state = 'SUBSTANTIATED' and events.created_at >= audits.decided_at
      and not exists (select 1 from moderation_credit_adjustments where moderation_event_id = events.id)
    left join sanction_contest_requests as granted on granted.id = events.contest_request_id
      and granted.decision = 'GRANTED' and events.created_at >= granted.decided_at
    where users.id = ${accountId}
    order by events.created_at, events.id
  `;
  const unconfirmed = new Set(rows.flatMap((row) => row.confirmed_audit_id ?? []));
  const confirmations = unconfirmed.size;
  let standing: StandingSanction[] = [];
  for (const row of rows) {
    if (row.id === null) break;
    standing = alignedTo(standing, row.prior_state, accountId);
    const raised = isSanction(row.new_state) && LADDER_RANK[row.new_state] > LADDER_RANK[stateInForce(standing)] ? row.new_state : null;
    const imposed = { eventId: row.id, ownerLogin: row.owner_login, ownerSanctionEventId: row.owner_sanction_event_id, reason: row.reason, createdAt: row.created_at };
    if (row.confirmed_audit_id !== null) {
      standing = unconfirmed.delete(row.confirmed_audit_id)
        ? impose(standing, { ...imposed, source: accountId, state: row.confirmed_state ?? raised ?? confirmedState(row, confirmations, unconfirmed.size) })
        : standing.filter((sanction) => sanction.source !== accountId);
    } else if (raised !== null) {
      standing = impose(standing, { ...imposed, source: row.owner_id ?? accountId, state: raised });
    } else if (row.owner_sanction_event_id !== null) {
      standing = standing.filter((sanction) => sanction.ownerSanctionEventId !== row.owner_sanction_event_id);
    }
    if (row.contested_event_id !== null) {
      standing = standing.filter((sanction) => sanction.eventId !== row.contested_event_id);
    }
    standing = ruledOutAbove(standing, row.new_state);
  }
  return rows[0] === undefined ? [] : alignedTo(standing, rows[0].enforcement_state, accountId);
}

/** Where the account's sanctions at `level` come from; a closure or a reversal ends only its own. */
export async function sanctionSources(sql: DashboardSql, accountId: string, level: SubstantiatedEnforcementState): Promise<SanctionSources> {
  const atLevel = (await standingSanctions(sql as unknown as SqlClient, accountId)).filter(({ state }) => state === level);
  return {
    ownSanction: atLevel.some(({ source }) => source === accountId),
    ownerLogins: atLevel.flatMap(({ ownerLogin }) => ownerLogin ?? []),
  };
}

/** The one place an account's state comes from; an open audit hides a warning. */
export function stateInForce(standing: readonly Pick<StandingSanction, "state">[], underAudit = false): EnforcementState {
  const highest = standing.reduce<EnforcementState>((state, sanction) => (
    LADDER_RANK[sanction.state] > LADDER_RANK[state] ? sanction.state : state), "ACTIVE");
  return underAudit && LADDER_RANK[highest] <= LADDER_RANK.WARNED ? "UNDER_AUDIT" : highest;
}

/** For an event with no recorded level, still by the stored count: less those to come, or its place where a hand edit lowered it. */
function confirmedState(row: HistoryRow, confirmations: number, toCome: number): SubstantiatedEnforcementState {
  const count = row.confirmed_miscalibration_count - toCome;
  if (count > 0) return deriveSubstantiatedState(count);
  const byPlace = deriveSubstantiatedState(confirmations - toCome);
  return isSanction(row.new_state) && LADDER_RANK[row.new_state] < LADDER_RANK[byPlace] ? row.new_state : byPlace;
}

function impose(standing: readonly StandingSanction[], imposed: StandingSanction): StandingSanction[] {
  return [...standing.filter(({ source, state }) => source !== imposed.source || LADDER_RANK[state] >= LADDER_RANK[imposed.state]), imposed];
}

function ruledOutAbove(standing: readonly StandingSanction[], recorded: EnforcementState): StandingSanction[] {
  const highest = LADDER_RANK[recorded === "UNDER_AUDIT" ? "WARNED" : recorded];
  return standing.filter(({ state }) => LADDER_RANK[state] <= highest);
}

/** What a recorded state leaves standing, plus an own sanction where that does not explain it. */
function alignedTo(standing: readonly StandingSanction[], recorded: EnforcementState, accountId: string): StandingSanction[] {
  const kept = ruledOutAbove(standing, recorded);
  if (!isSanction(recorded) || LADDER_RANK[recorded] <= LADDER_RANK[stateInForce(kept)]) return kept;
  // Appended, never imposed: the event after a granted contest still records the state that contest ended.
  return [...kept, { eventId: null, source: accountId, ownerLogin: null, ownerSanctionEventId: null, state: recorded, reason: "", createdAt: new Date(0) }];
}

function isSanction(state: EnforcementState): state is SubstantiatedEnforcementState {
  return LADDER_RANK[state] > 0;
}
