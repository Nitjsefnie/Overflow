import type { SqlClient, TransactionClient } from "@/lib/db/types";
import { deleteAllWorkMailData } from "@/lib/accounts/work-mail-store";
import { releaseLockedTeams, type AllocationRefusal, type TeamRelease, type TeamReleaseReport } from "@/lib/accounts/led-teams";
import { deleteAccountInvitations } from "@/lib/teams/store";

/**
 * The tombstone login a deleted account carries: display text only, never a
 * key. Uniqueness is not required (013 dropped login uniqueness), so every
 * deleted account can share it.
 */
export const DELETED_ACCOUNT_LOGIN = "(deleted account)";

/**
 * The identity fields the scrub clears, named in the order the scrub statement
 * sets them. This is the whole of the pseudonymisation: the row, its id and its
 * github_user_id stay (the ledger attributes work by them); what a deleted
 * account must not keep is anything that lets anyone act as that person.
 */
const clearedFields = ["github_login", "avatar_url", "encrypted_oauth_token"] as const;

export type ClearedIdentityField = (typeof clearedFields)[number];

/** One live registration that blocks deletion, named by the refusal. */
export type BlockingRegistrations = {
  ownerName: string;
  provider: string;
  instanceUrl: string | null;
}[];

/** One team that blocks deletion, named by the refusal. */
export type BlockingTeam = { id: string; name: string };

/**
 * The teams these accounts lead that still hold another current member (an
 * open membership other than the lead's own, of a live or a deleted account)
 * or a positive balance; a negative balance blocks nothing, since no lead
 * action raises it, and it stays with the deleted account as a deleted
 * account's own negative balance does. An already-deleted lead blocks
 * nothing. The led teams are locked `for no key update`, the store's lead
 * lock, so a lead action waiting on them re-reads the lead after the deletion
 * commits; then the account rows, in the mode that waits out createTeam and
 * the sign-in upsert but no key-share insert; then the teams again, as
 * createTeam may have made one meanwhile. It runs before deleteAccount's own
 * `for update`, which blocks the key-share a lead's self-distribution takes
 * while holding the team row. The read is its own statement, so it sees what
 * those locks waited out.
 */
export async function lockBlockingLedTeams(tx: TransactionClient, userIds: readonly string[]): Promise<BlockingTeam[]> {
  const leads = tx.array([...userIds]);
  const lockTeams = () => tx`select id from teams where lead_id = any(${leads}::uuid[]) order by id for no key update`;
  await lockTeams();
  await tx`select id from users where id = any(${leads}::uuid[]) order by id for no key update`;
  await lockTeams();
  const teams = await tx<BlockingTeam[]>`
    select teams.id, teams.name from teams
    where teams.lead_id = any(${leads}::uuid[])
      and exists (select 1 from users where users.id = teams.lead_id and users.deleted_at is null) and (
      exists (select 1 from team_memberships as memberships where memberships.team_id = teams.id
        and memberships.left_at is null and memberships.user_id <> teams.lead_id)
      or (select coalesce(sum(amount), 0) from ledger_entries where account_id = teams.id) > 0)
    order by teams.name
  `;
  return teams.map((team) => ({ id: team.id, name: team.name }));
}

/**
 * releaseLockedTeams, then on confirm the blocking read again: a team still
 * blocking (a credit that landed after the balance read) throws, so the
 * release and the erasure roll back together.
 */
export async function releaseLedTeams(tx: TransactionClient, userIds: readonly string[], release: TeamRelease, confirm: boolean) {
  const released = await releaseLockedTeams(tx, userIds, release, confirm);
  if (confirm && released.kind === "RELEASE" && (await lockBlockingLedTeams(tx, userIds)).length > 0) {
    throw new Error("A released team still blocks the erasure.");
  }
  return released;
}

/**
 * One account's standing among the instance's live moderators: whether the
 * account is one, and how many OTHER live moderators exist. A live moderator
 * is `role = 'MODERATOR' and deleted_at is null` — the same reading the
 * moderation roster's listModerators uses — so a deleted moderator row is
 * never a survivor, and neither is an account whose row is already deleted.
 */
export type LiveModeratorStanding = {
  isLiveModerator: boolean;
  otherLiveModerators: number;
};

/**
 * The last-live-moderator read shared by the deletion path and the dashboard's
 * pre-confirm warning: one query, usable inside a transaction (the deletion)
 * or on its own (the dashboard). The count deliberately excludes the account
 * itself, so the scrub that follows inside the deletion cannot change the
 * answer.
 */
export async function findLiveModeratorStanding(
  sql: SqlClient | TransactionClient,
  accountId: string,
): Promise<LiveModeratorStanding> {
  const [row] = await sql<{ is_live_moderator: boolean; other_live_moderators: number }[]>`
    select
      (role = 'MODERATOR' and deleted_at is null) as is_live_moderator,
      (
        select count(*)::int from users as other
        where other.role = 'MODERATOR' and other.deleted_at is null
          and other.id <> ${accountId}
      ) as other_live_moderators
    from users
    where id = ${accountId}
  `;
  // An account row that is not there stands nowhere: the deletion path has
  // already locked its row by this point, so this guards only the dashboard's
  // read of an account that vanished mid-request.
  return row === undefined
    ? { isLiveModerator: false, otherLiveModerators: 0 }
    : { isLiveModerator: row.is_live_moderator, otherLiveModerators: row.other_live_moderators };
}

/**
 * Whether the account is the instance's LAST live moderator: it is a live
 * moderator and no other live moderator exists. This is a fact about the
 * warning and the journal, never a blocker — account deletion is the person's
 * erasure right and proceeds regardless.
 */
export function isLastLiveModeratorStanding(standing: LiveModeratorStanding): boolean {
  return standing.isLiveModerator && standing.otherLiveModerators === 0;
}

export type AccountDeletionOutcome =
  | { kind: "UNKNOWN_ACCOUNT"; githubUserId: number }
  | { kind: "SPONSOR_BLOCKED"; githubUserId: number; repositories: BlockingRegistrations }
  | { kind: "TEAM_LEAD_BLOCKED"; githubUserId: number; team: BlockingTeam }
  | ({ githubUserId: number } & AllocationRefusal)
  | (TeamReleaseReport & {
      kind: "PLANNED";
      githubUserId: number;
      accountId: string;
      alreadyDeleted: boolean;
      wouldRemoveApiToken: boolean;
      wouldScrubForgeIdentities: number;
      wouldClear: typeof clearedFields;
    })
  | (TeamReleaseReport & {
      kind: "DELETED";
      githubUserId: number;
      accountId: string;
      alreadyDeleted: boolean;
      deletedAt: string;
      removedApiTokens: number;
      scrubbedForgeIdentities: number;
      /**
       * Whether this deletion left the instance without a single live
       * moderator. The deletion itself always succeeds; the flag only feeds
       * the route's operator journal line and nothing else.
       */
      leftNoLiveModerator: boolean;
    });

/** Shared credential cleanup for account deletion and forge-person removal. */
export async function scrubLinkedForgeIdentities(sql: TransactionClient, userIds: readonly string[], login: string): Promise<number> {
  const rows = await sql<{ id: string }[]>`
    update user_forge_identities set encrypted_token = null, forge_login = ${login},
      token_failed_at = coalesce(token_failed_at, now())
    where user_id = any(${sql.array([...userIds])}::uuid[]) returning id
  `;
  return rows.length;
}

/**
 * Pseudonymise one account, identified by its public GitHub user id, inside
 * ONE transaction. Every outcome writes nothing but its own documented effect:
 *
 * - the account row keeps its id and github_user_id but loses login, avatar
 *   and OAuth token, and gains a deleted_at stamp (kept original on re-run, so
 *   the statement is idempotent) — and its role resets to MEMBER, because
 *   moderator authority does not survive deletion (the MODERATOR_GITHUB_USER_IDS
 *   floor re-applies at next sign-in);
 * - its API token rows are removed — the hash stops authenticating at once;
 * - its forge identities keep their (provider, instance_url, forge_user_id)
 *   triple — GitLab authorship resolves through it — but lose the token, and
 *   carry the tombstone login and a failure stamp;
 * - its work-mail address and confirmation history are removed, and so are the
 *   open team invitations to it and from a team it leads;
 * - settlements, moderation events and every other referencing row are
 *   untouched.
 *
 * Deletion is refused while the account sponsors any registration that has
 * not been unregistered (`unregistered_at is null` — active OR
 * moderation-deactivated, since a moderation deactivation can be reversed),
 * and then while it leads a team lockBlockingLedTeams names, unless
 * `releaseTeams` releases those teams in this transaction (releaseLedTeams)
 * after the sponsor refusal. The refusals and the dry run are read-only.
 */
export async function deleteAccount(
  sql: SqlClient,
  githubUserId: number,
  options: { confirm: boolean; releaseTeams?: TeamRelease },
): Promise<AccountDeletionOutcome> {
  return sql.begin(async (tx) => {
    // Every matched account is locked, then read for liveness (see lockBlockingLedTeams): a pre-filter would let
    // one sign in and add a member.
    const leadIds = (await tx<{ id: string }[]>`select id from users where github_user_id = ${githubUserId}`).map((row) => row.id);
    const blockingTeams = await lockBlockingLedTeams(tx, leadIds);
    const [account] = await tx<{ id: string; deleted_at: Date | null }[]>`
      select id, deleted_at from users where github_user_id = ${githubUserId} for update
    `;
    if (account === undefined) {
      return { kind: "UNKNOWN_ACCOUNT", githubUserId };
    }

    const blockers = await tx<{ owner_name: string; provider: string; instance_url: string | null }[]>`
      select owner_name, provider, instance_url
      from registered_repositories
      where sponsor_id = ${account.id} and unregistered_at is null
      order by owner_name
    `;
    if (blockers.length > 0) {
      return {
        kind: "SPONSOR_BLOCKED",
        githubUserId,
        repositories: blockers.map((row) => ({
          ownerName: row.owner_name,
          provider: row.provider,
          instanceUrl: row.instance_url,
        })),
      };
    }
    const release = options.releaseTeams && await releaseLedTeams(tx, leadIds, options.releaseTeams, options.confirm);
    if (release?.kind === "ALLOCATION_REFUSED") return { kind: release.kind, githubUserId, reason: release.reason, teams: release.teams };
    if (release === undefined && blockingTeams.length > 0) {
      return { kind: "TEAM_LEAD_BLOCKED", githubUserId, team: blockingTeams[0]! };
    }

    const alreadyDeleted = account.deleted_at !== null;

    if (!options.confirm) {
      const [apiTokenCount] = await tx<{ count: number }[]>`
        select count(*)::int as count from api_tokens where user_id = ${account.id}
      `;
      const [forgeIdentityCount] = await tx<{ count: number }[]>`
        select count(*)::int as count from user_forge_identities where user_id = ${account.id}
      `;
      return {
        kind: "PLANNED",
        githubUserId,
        accountId: account.id,
        alreadyDeleted,
        wouldRemoveApiToken: apiTokenCount!.count > 0,
        wouldScrubForgeIdentities: forgeIdentityCount!.count,
        wouldClear: clearedFields,
        ...release && { teamRelease: release.teams },
      };
    }

    // Read inside the deletion's own transaction, BEFORE the scrub: the read
    // includes the account's own row, whose role the scrub resets, so after it
    // the answer would always be false. The other-moderator count excludes the
    // account itself, so the scrub cannot change the rest of the answer.
    // Accepted race: two moderators deleting concurrently can each still see
    // the other as live, so both deletions succeed while the journal line is
    // skipped on both sides — the outcomes stay correct either way.
    const standing = await findLiveModeratorStanding(tx, account.id);

    const removedApiTokens = await tx<{ id: string }[]>`
      delete from api_tokens where user_id = ${account.id} returning id
    `;
    const scrubbedForgeIdentities = await scrubLinkedForgeIdentities(tx, [account.id], DELETED_ACCOUNT_LOGIN);
    await deleteAllWorkMailData(tx, [account.id]);
    await deleteAccountInvitations(tx, [account.id]);
    // One statement clears avatar, token, resets the role and sets the stamp
    // together: the users_deleted_account_scrubbed_check admits no
    // half-scrubbed state. The role resets to MEMBER — moderator authority
    // does not survive deletion; the MODERATOR_GITHUB_USER_IDS floor
    // re-applies at next sign-in.
    const [scrubbed] = await tx<{ deleted_at: Date }[]>`
      update users
      set github_login = ${DELETED_ACCOUNT_LOGIN},
          avatar_url = null,
          encrypted_oauth_token = null,
          role = 'MEMBER',
          deleted_at = coalesce(deleted_at, now()),
          updated_at = now()
      where id = ${account.id}
      returning deleted_at
    `;

    // The journal flag rides on the outcome, so the route journals without a
    // second query.
    return {
      kind: "DELETED",
      githubUserId,
      accountId: account.id,
      alreadyDeleted,
      deletedAt: scrubbed!.deleted_at.toISOString(),
      removedApiTokens: removedApiTokens.length,
      scrubbedForgeIdentities,
      leftNoLiveModerator: isLastLiveModeratorStanding(standing),
      ...release && { teamRelease: release.teams },
    };
  });
}
