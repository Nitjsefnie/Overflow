import type { JSONValue } from "postgres";
import type { TransactionClient } from "@/lib/db/types";
import type { CalibrationCohortSnapshot } from "@/lib/moderation/service";
import { credentialKind, credentialTokenId } from "@/lib/moderation/writer-credential";
import type { RouteCredentialReference } from "@/lib/security/route-credential";

/**
 * The reversal core behind every sanctioned-to-active lift: the account state
 * flips to ACTIVE, the repositories the sanction took down come back within
 * the scope the prior state owns, and one moderation event records the lift.
 *
 * reverseBan (the ban reversal), the grant path of a sanction contest and the
 * derived-member lift below run these three writes in the caller's transaction,
 * so the reactivation scope lives here once. The caller has locked the account
 * row and checked that its enforcement state is the sanction being lifted. A
 * path that changes a sanctioned account's repositories locks every account
 * first, as a dispute filing does, and `for no key update`, never `for update`:
 * a publication holding one of those repository rows still has to take a
 * key-share lock on the accounts it names.
 *
 * The reactivation scope is the prior state's, not one shared scope:
 *
 *   - BANNED reactivates exactly the rows the sanction flagged
 *     (sanction_deactivated_at is not null) — a row inactive for any other
 *     reason, and a row the sponsor left after the sanction, stay as they
 *     were.
 *   - RECALIBRATING reactivates every inactive row the sponsor has not
 *     unregistered — closeRecalibration's scope, which the recalibration
 *     closure and a granted contest over a live recalibration apply
 *     identically.
 *   - WARNED reactivates nothing: a warning takes nothing down.
 *
 * Both scopes clear the flag on what they reactivate, keeping the migration
 * 060 invariant — the flag is non-null exactly while the row is
 * sanction-deactivated — true in every committed state.
 *
 * The event is stamped with clock_timestamp(), not the transaction's now():
 * the grant path writes TWO events in one transaction (the decision's
 * same-state record, then this lift), and the fold's timeline orders
 * same-instant events by id — random uuids — so a now() stamp would make the
 * read of the account's enforcement state depend on uuid order. The lift is
 * the later write, and clock_timestamp() is the later instant, so eligibility
 * resumes at the lift deterministically. reverseBan's single-event
 * transaction gets the same stamp for free, a few microseconds into its own
 * transaction, where nothing reads the difference.
 */
export type SanctionLiftInput = {
  /** The account whose sanction lifts; locked by the caller. */
  targetAccountId: string;
  /** The sanction being lifted; selects the reactivation scope. */
  priorState: "WARNED" | "RECALIBRATING" | "BANNED";
  /** The reversal event's stated reason. */
  reason: string;
  /** The actor the reversal event names. */
  actorId: string;
  /** The audit the event anchors on, where the caller has one to give. */
  auditId: string | null;
  /** The cohort snapshot the event carries, where the caller has one. */
  cohort: CalibrationCohortSnapshot | null;
  credential: RouteCredentialReference | null;
  /**
   * The contest request the lift answers, cited on the event's
   * contest_request_id column; null for a plain reversal.
   */
  contestRequestId: string | null;
  /** The owner's sanction event a member's derived sanction cites; null for the owner's own lift. */
  ownerSanctionEventId: string | null;
};

/**
 * Runs the three lift writes on the caller's transaction and returns the ids
 * of the repositories the lift reactivated.
 */
export async function liftSanctionInTransaction(
  transaction: TransactionClient,
  input: SanctionLiftInput,
): Promise<string[]> {
  await transaction`
    update users
    set enforcement_state = ${"ACTIVE"}, updated_at = now()
    where id = ${input.targetAccountId}
  `;

  // The scope is the prior state's own. BANNED takes only the rows the
  // sanction flagged and flipped; RECALIBRATING takes every inactive row the
  // sponsor has not unregistered. active = true is the flip guard on both:
  // only rows actually deactivated are stamped, and the flag clears on
  // exactly the rows that come back.
  const reactivatedRepositories =
    input.priorState === "WARNED"
      ? []
      : input.priorState === "BANNED"
      ? await transaction<{ id: string }[]>`
          update registered_repositories
          set active = true, sanction_deactivated_at = null, updated_at = now()
          where sponsor_id = ${input.targetAccountId}
            and sanction_deactivated_at is not null
            and active = false
            and unregistered_at is null
          returning id
        `
      : await transaction<{ id: string }[]>`
          update registered_repositories
          set active = true, sanction_deactivated_at = null, updated_at = now()
          where sponsor_id = ${input.targetAccountId}
            and active = false
            and unregistered_at is null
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
      ${input.targetAccountId},
      ${input.actorId},
      ${input.auditId},
      ${input.priorState},
      ${"ACTIVE"},
      ${input.reason},
      ${transaction`clock_timestamp()`},
      ${input.cohort === null ? transaction`default` : transaction.json(input.cohort as unknown as JSONValue)},
      ${input.cohort === null ? transaction`default` : transaction.json(input.cohort.comparison as unknown as JSONValue)},
      ${null},
      ${credentialKind(input.credential)},
      ${credentialTokenId(input.credential)},
      ${input.contestRequestId},
      ${input.ownerSanctionEventId}
    )
  `;

  return reactivatedRepositories.map((row) => row.id);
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

type DerivedSanction = { id: string; enforcement_state: SanctionLiftInput["priorState"]; owner_sanction_event_id: string };

/**
 * Takes, before a lift's first write and with the owner already locked, every
 * lock the lift needs: the members' accounts, then all the repositories. Returns
 * the members it lifts: those whose latest state change cites one of the owner's
 * sanction events and who still hold a sanction.
 */
export async function lockLift(transaction: TransactionClient, ownerAccountId: string): Promise<DerivedSanction[]> {
  const candidates = await transaction<{ id: string }[]>`
    select id from users where id in (
      select derived.target_user_id from moderation_events as derived
      join moderation_events as cited on cited.id = derived.owner_sanction_event_id
      where cited.target_user_id = ${ownerAccountId}
    )
    order by id
    for no key update
  `;
  // Re-read under the locks: a state change committed while this waited is the member's own.
  const members = await transaction<DerivedSanction[]>`
    select users.id, users.enforcement_state, latest.owner_sanction_event_id
    from users
    cross join lateral (
      select owner_sanction_event_id from moderation_events
      where target_user_id = users.id and prior_state <> new_state
      order by created_at desc, id desc
      limit 1
    ) as latest
    join moderation_events as cited on cited.id = latest.owner_sanction_event_id
    where users.id = any(${transaction.array(candidates.map((row) => row.id))}::uuid[])
      and cited.target_user_id = ${ownerAccountId}
      and users.enforcement_state in ('WARNED', 'RECALIBRATING', 'BANNED')
    order by users.id
  `;
  const reactivated = members.filter((member) => member.enforcement_state !== "WARNED").map((member) => member.id);
  await lockSponsoredRepositories(transaction, [ownerAccountId, ...reactivated]);
  return members;
}

/**
 * Lifts, after the owner's own lift and in its transaction, the members
 * lockLift returned, each with one event of its own citing the owner's sanction
 * event, its count untouched.
 */
export async function liftOwnerDerivedSanctionsInTransaction(
  transaction: TransactionClient,
  members: readonly DerivedSanction[],
  input: Pick<SanctionLiftInput, "reason" | "actorId" | "credential" | "contestRequestId">,
): Promise<string[]> {
  for (const member of members) {
    await liftSanctionInTransaction(transaction, {
      targetAccountId: member.id,
      priorState: member.enforcement_state,
      reason: input.reason,
      actorId: input.actorId,
      auditId: null,
      cohort: null,
      credential: input.credential,
      contestRequestId: input.contestRequestId,
      ownerSanctionEventId: member.owner_sanction_event_id,
    });
  }
  return members.map((member) => member.id);
}
