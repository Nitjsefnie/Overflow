import type { JSONValue } from "postgres";
import type { EnforcementState, TransactionClient } from "@/lib/db/types";
import type { CalibrationCohortSnapshot } from "@/lib/moderation/service";
import { LADDER_RANK, standingSanctions, stateInForce, type StandingSanction } from "@/lib/moderation/standing-sanctions";
import { credentialKind, credentialTokenId } from "@/lib/moderation/writer-credential";
import type { RouteCredentialReference } from "@/lib/security/route-credential";

type LockedAccount = { id: string; enforcement_state: EnforcementState };

export type SanctionLiftInput = {
  /** The account whose sanction lifts, as read under the caller's lock. */
  account: LockedAccount;
  /** The account's sanctions the lift leaves standing. */
  remaining: readonly StandingSanction[];
  /** The lift events' stated reason. */
  reason: string;
  /** The actor the lift events name. */
  actorId: string;
  /** The audit the account's event anchors on, where the caller has one to give. */
  auditId: string | null;
  /** The cohort snapshot the account's event carries, where the caller has one. */
  cohort: CalibrationCohortSnapshot | null;
  /** The plan that closes a recalibration. */
  recalibrationPlan: string | null;
  credential: RouteCredentialReference | null;
  /** The contest request the lift answers; null for a plain reversal or closure. */
  contestRequestId: string | null;
};

/**
 * The core behind every lift: the account takes the highest sanction that
 * remains (ACTIVE when none does), the repositories it sponsors come back once
 * that is below RECALIBRATING, and one moderation event records it. When no
 * sanction of the account's own remains, each member sanctioned through it
 * loses that sanction the same way, with one event citing the owner's.
 *
 * reverseBan, closeRecalibration and the grant path of a sanction contest call
 * it in their own transaction, with the account locked. Every other lock comes
 * before the first write: the members' accounts, then the repositories of all
 * of them. A path that changes a sanctioned account's repositories locks every
 * account first, as a dispute filing does, and `for no key update`, never
 * `for update`: a publication holding one of those repository rows still has to
 * take a key-share lock on the accounts it names.
 *
 * The events are stamped with clock_timestamp(), not the transaction's now(),
 * as every moderation event is: the transaction may have started before a
 * change it then waited for on the account lock, and now() would sort its event
 * before that one, leaving the older state the account's latest. In a grant it
 * also sorts the lift after the decision's event, written earlier in the same
 * transaction and stamped the same way.
 */
export async function liftSanctions(
  transaction: TransactionClient,
  { account, remaining, ...event }: SanctionLiftInput,
): Promise<{ targetState: EnforcementState; reactivatedRepositories: string[] }> {
  const members = remaining.some(({ source }) => source === account.id) ? [] : await lockDerivedMembers(transaction, account.id);
  await lockSponsoredRepositories(transaction, [account.id, ...members.filter(reactivates).map((member) => member.account.id)]);
  const lifted = await writeLift(transaction, { account, remaining }, { ...event, ownerSanctionEventId: null });
  for (const member of members) {
    const { ownerSanctionEventId } = member;
    await writeLift(transaction, member, { ...event, auditId: null, cohort: null, recalibrationPlan: null, ownerSanctionEventId });
  }
  return lifted;
}

type Lift = Pick<SanctionLiftInput, "account" | "remaining">;

/** Locks the accounts sanctioned through this one, in id order, and returns those whose derived sanction still stands. */
async function lockDerivedMembers(
  transaction: TransactionClient,
  ownerAccountId: string,
): Promise<(Lift & { ownerSanctionEventId: string | null })[]> {
  const candidates = await transaction<LockedAccount[]>`
    select id, enforcement_state from users where id in (
      select derived.target_user_id from moderation_events as derived
      join moderation_events as cited on cited.id = derived.owner_sanction_event_id
      where cited.target_user_id = ${ownerAccountId}
    )
    order by id
    for no key update
  `;
  const members = [];
  for (const account of candidates) {
    const standing = await standingSanctions(transaction, account.id);
    const derived = standing.find(({ source }) => source === ownerAccountId);
    if (derived === undefined) continue;
    const remaining = standing.filter(({ source }) => source !== ownerAccountId);
    members.push({ account, remaining, ownerSanctionEventId: derived.ownerSanctionEventId });
  }
  return members;
}

function stateAfter({ account, remaining }: Lift): EnforcementState {
  return stateInForce(remaining, account.enforcement_state === "UNDER_AUDIT");
}

function reactivates(lift: Lift): boolean {
  return LADDER_RANK[lift.account.enforcement_state] >= LADDER_RANK.RECALIBRATING && LADDER_RANK[stateAfter(lift)] < LADDER_RANK.RECALIBRATING;
}

/**
 * Writes one account's lift. A ban's reactivation takes only the rows the
 * sanction flagged, so one inactive for any other reason stays as it was; a
 * recalibration's takes every inactive row. Neither takes one the sponsor
 * unregistered, and both clear the flag on what comes back: it is non-null
 * exactly while a row is sanction-deactivated (migration 060).
 */
async function writeLift(
  transaction: TransactionClient,
  lift: Lift,
  event: Omit<SanctionLiftInput, keyof Lift> & { ownerSanctionEventId: string | null },
): Promise<{ targetState: EnforcementState; reactivatedRepositories: string[] }> {
  const { id: accountId, enforcement_state: priorState } = lift.account;
  const targetState = stateAfter(lift);
  await transaction`update users set enforcement_state = ${targetState}, updated_at = now() where id = ${accountId}`;
  const reactivated = !reactivates(lift) ? [] : await transaction<{ id: string }[]>`
    update registered_repositories
    set active = true, sanction_deactivated_at = null, updated_at = now()
    where sponsor_id = ${accountId} and active = false and unregistered_at is null
      and (${priorState === "RECALIBRATING"} or sanction_deactivated_at is not null)
    returning id
  `;
  await transaction`
    insert into moderation_events (
      target_user_id,
      actor_id,
      audit_id,
      prior_state,
      new_state,
      reason,
      created_at,
      cohort_definition,
      cohort_statistics,
      recalibration_plan,
      credential_kind,
      credential_token_id,
      contest_request_id,
      owner_sanction_event_id
    )
    values (
      ${accountId},
      ${event.actorId},
      ${event.auditId},
      ${priorState},
      ${targetState},
      ${event.reason},
      ${transaction`clock_timestamp()`},
      ${event.cohort === null ? transaction`default` : transaction.json(event.cohort as unknown as JSONValue)},
      ${event.cohort === null ? transaction`default` : transaction.json(event.cohort.comparison as unknown as JSONValue)},
      ${event.recalibrationPlan},
      ${credentialKind(event.credential)},
      ${credentialTokenId(event.credential)},
      ${event.contestRequestId},
      ${event.ownerSanctionEventId}
    )
  `;
  return { targetState, reactivatedRepositories: reactivated.map((row) => row.id) };
}

/**
 * Locks the registrations these accounts sponsor in id order, as an identity
 * claim does, so two transactions that need several never wait for each other.
 */
async function lockSponsoredRepositories(transaction: TransactionClient, accountIds: readonly string[]): Promise<void> {
  await transaction`
    select id from registered_repositories
    where sponsor_id = any(${transaction.array([...accountIds])}::uuid[]) and unregistered_at is null
    order by id
    for no key update
  `;
}

/**
 * Takes down what a RECALIBRATING or BANNED account sponsors. active = true is
 * the flip guard, so only rows this deactivates are stamped (an already
 * inactive row keeps its history), and active moves with the flag in one
 * statement: the flag is non-null exactly while a row is sanction-deactivated.
 */
export async function deactivateSanctionedRepositories(transaction: TransactionClient, accountId: string): Promise<void> {
  await lockSponsoredRepositories(transaction, [accountId]);
  await transaction`
    update registered_repositories
    set active = false, sanction_deactivated_at = now(), updated_at = now()
    where sponsor_id = ${accountId} and active = true
  `;
}
