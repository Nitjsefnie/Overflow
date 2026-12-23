import type { EnforcementState, SqlClient } from "@/lib/db/types";
import { deactivateSanctionedRepositories } from "@/lib/moderation/sanction-lift";
import type { ModerationStoreResult, OwnerSanction, OwnerSanctionStoreInput } from "@/lib/moderation/service";
import { credentialKind, credentialTokenId } from "@/lib/moderation/writer-credential";

// Nothing ranks below ACTIVE and UNDER_AUDIT, so neither is ever a state to raise a member to.
const LADDER_RANK: Record<EnforcementState, number> = { ACTIVE: 0, UNDER_AUDIT: 0, WARNED: 1, RECALIBRATING: 2, BANNED: 3 };

/**
 * Sets a member of a team the owner leads to the owner's live sanction, named by
 * a sanction event on one of the owner's substantiated audits, as one event
 * citing it. The member's confirmed-pattern count is untouched, and the move is
 * strictly up the ladder.
 */
export async function applyOwnerSanction(
  sql: SqlClient,
  input: OwnerSanctionStoreInput,
): Promise<ModerationStoreResult<OwnerSanction>> {
  return sql.begin(async (transaction) => {
    // A plain read: the event is immutable (migration 007). Locks follow, owner then member.
    const [cited] = await transaction<{ owner_id: string; new_state: EnforcementState; substantiated: boolean | null }[]>`
      select events.target_user_id as owner_id, events.new_state,
        audits.state = 'SUBSTANTIATED' and audits.account_id = events.target_user_id as substantiated
      from moderation_events as events
      left join calibration_audits as audits on audits.id = events.audit_id
      where events.id = ${input.ownerSanctionEventId}
    `;
    if (cited === undefined) {
      return { kind: "not_found" };
    }
    const [owner] = await transaction<{ enforcement_state: EnforcementState }[]>`
      select enforcement_state from users where id = ${cited.owner_id} for no key update
    `;
    // Under the owner's lock, in the lift's order: a later state change or a granted contest ends the cited sanction.
    const [superseded] = await transaction`
      select 1 from moderation_events as later join moderation_events as cited on cited.id = ${input.ownerSanctionEventId}
      where later.target_user_id = ${cited.owner_id} and later.prior_state <> later.new_state
        and (later.created_at, later.id) > (cited.created_at, cited.id)
      union all
      select 1 from sanction_contest_requests where sanction_event_id = ${input.ownerSanctionEventId} and decision = 'GRANTED'
      limit 1
    `;
    if (cited.substantiated !== true || owner?.enforcement_state !== cited.new_state || superseded !== undefined) {
      return { kind: "invalid_state" };
    }
    const [member] = await transaction<{ enforcement_state: EnforcementState; confirmed_miscalibration_count: number }[]>`
      select enforcement_state, confirmed_miscalibration_count from users
      where id = ${input.memberAccountId} and deleted_at is null
      for no key update
    `;
    if (member === undefined) {
      return { kind: "not_found" };
    }
    const [membership] = await transaction`
      select 1 from team_memberships as memberships join teams on teams.id = memberships.team_id
      where teams.lead_id = ${cited.owner_id} and memberships.user_id = ${input.memberAccountId} and memberships.left_at is null
    `;
    // The rank also refuses the owner as its own member: its state is the target's.
    if (membership === undefined || LADDER_RANK[cited.new_state] <= LADDER_RANK[member.enforcement_state]) {
      return { kind: "invalid_state" };
    }

    await transaction`
      update users set enforcement_state = ${cited.new_state}, updated_at = now() where id = ${input.memberAccountId}
    `;
    if (cited.new_state !== "WARNED") {
      await deactivateSanctionedRepositories(transaction, input.memberAccountId);
    }
    await transaction`
      insert into moderation_events (
        target_user_id, actor_id, prior_state, new_state, reason, owner_sanction_event_id, credential_kind, credential_token_id, created_at
      )
      values (
        ${input.memberAccountId}, ${input.actorId}, ${member.enforcement_state}, ${cited.new_state}, ${input.reason},
        ${input.ownerSanctionEventId}, ${credentialKind(input.credential)}, ${credentialTokenId(input.credential)}, clock_timestamp()
      )
    `;
    return {
      kind: "ok",
      value: {
        memberAccountId: input.memberAccountId,
        ownerAccountId: cited.owner_id,
        ownerSanctionEventId: input.ownerSanctionEventId,
        priorState: member.enforcement_state,
        targetState: cited.new_state,
        confirmedPatternCount: member.confirmed_miscalibration_count,
      },
    };
  }) as Promise<ModerationStoreResult<OwnerSanction>>;
}
