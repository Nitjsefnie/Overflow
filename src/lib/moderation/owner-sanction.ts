import type { EnforcementState, SqlClient } from "@/lib/db/types";
import { deactivateSanctionedRepositories } from "@/lib/moderation/sanction-lift";
import type { ModerationStoreResult, OwnerSanction, OwnerSanctionStoreInput } from "@/lib/moderation/service";
import { LADDER_RANK, standingSanctions, stateInForce } from "@/lib/moderation/standing-sanctions";
import { credentialKind, credentialTokenId } from "@/lib/moderation/writer-credential";

/**
 * Sets a member of a team the owner leads to one of the owner's own standing
 * sanctions, named by its event on one of the owner's substantiated audits, as
 * one event citing it. The member's confirmed-pattern count is untouched, and
 * the move is strictly up the ladder from the member's highest sanction.
 */
export async function applyOwnerSanction(
  sql: SqlClient,
  input: OwnerSanctionStoreInput,
): Promise<ModerationStoreResult<OwnerSanction>> {
  return sql.begin(async (transaction) => {
    // A plain read: the event is immutable (migration 007). Locks follow, owner then member.
    const [cited] = await transaction<{ owner_id: string; substantiated: boolean | null }[]>`
      select events.target_user_id as owner_id,
        audits.state = 'SUBSTANTIATED' and audits.account_id = events.target_user_id as substantiated
      from moderation_events as events
      left join calibration_audits as audits on audits.id = events.audit_id
      where events.id = ${input.ownerSanctionEventId}
    `;
    if (cited === undefined) {
      return { kind: "not_found" };
    }
    await transaction`select 1 from users where id = ${cited.owner_id} for no key update`;
    const sanction = (await standingSanctions(transaction, cited.owner_id))
      .find(({ eventId, source }) => eventId === input.ownerSanctionEventId && source === cited.owner_id);
    if (cited.substantiated !== true || sanction === undefined) {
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
    // The rank also refuses the owner as its own member: it holds the sanction already.
    const inForce = stateInForce(await standingSanctions(transaction, input.memberAccountId));
    if (membership === undefined || LADDER_RANK[sanction.state] <= LADDER_RANK[inForce]) {
      return { kind: "invalid_state" };
    }

    await transaction`
      update users set enforcement_state = ${sanction.state}, updated_at = now() where id = ${input.memberAccountId}
    `;
    if (sanction.state !== "WARNED") {
      await deactivateSanctionedRepositories(transaction, input.memberAccountId);
    }
    await transaction`
      insert into moderation_events (
        target_user_id, actor_id, prior_state, new_state, reason, owner_sanction_event_id, credential_kind, credential_token_id, created_at
      )
      values (
        ${input.memberAccountId}, ${input.actorId}, ${member.enforcement_state}, ${sanction.state}, ${input.reason},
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
        targetState: sanction.state,
        confirmedPatternCount: member.confirmed_miscalibration_count,
      },
    };
  }) as Promise<ModerationStoreResult<OwnerSanction>>;
}
