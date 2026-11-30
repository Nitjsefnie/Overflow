import type { SqlClient, TransactionClient } from "@/lib/db/types";
import { endTeamMembership, insertTeamDistribution, teamBalance } from "@/lib/teams/store";

/** Whole points for one account, keyed by users.id. */
export type TeamAllocationEntry = { accountId: string; points: number };

export type TeamRelease = { allocation: readonly TeamAllocationEntry[] };

/** A led team read under its lock, with its open members, the lead included. */
export type ReleasedTeam = { id: string; name: string; leadId: string; balance: number; members: { accountId: string; login: string }[] };

export type TeamReleasePlan = ReleasedTeam & { distributions: TeamAllocationEntry[]; endedMemberships: string[] };

export type TeamReleaseReport = { teamRelease?: TeamReleasePlan[] };

export type AllocationRefusal = {
  kind: "ALLOCATION_REFUSED";
  reason: "INVALID_POINTS" | "DUPLICATE_ACCOUNT" | "NOT_AN_OPEN_MEMBER" | "SUM_MISMATCH";
  teams: ReleasedTeam[];
};

/**
 * Releases each team a live account in `userIds` leads, under lockBlockingLedTeams' locks: entries must be
 * non-negative safe integers naming open members once and summing to each team's positive balance (else 0), or
 * nothing is written. On confirm, distributions, then every membership but the lead's ends.
 */
export async function releaseLockedTeams(
  tx: TransactionClient,
  userIds: readonly string[],
  { allocation }: TeamRelease,
  confirm: boolean,
): Promise<AllocationRefusal | { kind: "RELEASE"; teams: TeamReleasePlan[] }> {
  const rows = await tx<{ id: string; name: string; lead_id: string }[]>`
    select teams.id, teams.name, teams.lead_id from teams
    where teams.lead_id = any(${tx.array([...userIds])}::uuid[])
      and exists (select 1 from users where users.id = teams.lead_id and users.deleted_at is null)
    order by teams.name
  `;
  const teams: ReleasedTeam[] = [];
  for (const row of rows) {
    const members = await tx<{ user_id: string; github_login: string }[]>`
      select team_memberships.user_id, users.github_login
      from team_memberships join users on users.id = team_memberships.user_id
      where team_memberships.team_id = ${row.id} and team_memberships.left_at is null
      order by team_memberships.joined_at, team_memberships.user_id
    `;
    teams.push({
      id: row.id, name: row.name, leadId: row.lead_id, balance: await teamBalance(tx, row.id),
      members: members.map((member) => ({ accountId: member.user_id, login: member.github_login })),
    });
  }
  const refuse = (reason: AllocationRefusal["reason"]): AllocationRefusal => ({ kind: "ALLOCATION_REFUSED", reason, teams });
  if (allocation.some(({ points }) => !Number.isSafeInteger(points) || points < 0)) return refuse("INVALID_POINTS");
  if (new Set(allocation.map(({ accountId }) => accountId)).size !== allocation.length) return refuse("DUPLICATE_ACCOUNT");
  const teamOf = new Map(teams.flatMap((team) => team.members.map((member) => [member.accountId, team.id] as const)));
  if (allocation.some(({ accountId }) => !teamOf.has(accountId))) return refuse("NOT_AN_OPEN_MEMBER");
  const plans = teams.map((team) => ({
    ...team,
    distributions: allocation.filter(({ accountId, points }) => points > 0 && teamOf.get(accountId) === team.id),
    endedMemberships: team.members.map(({ accountId }) => accountId).filter((accountId) => accountId !== team.leadId),
  }));
  if (plans.some((plan) => plan.distributions.reduce((sum, { points }) => sum + points, 0) !== Math.max(plan.balance, 0))) {
    return refuse("SUM_MISMATCH");
  }
  if (confirm) {
    for (const plan of plans) {
      for (const { accountId, points } of plan.distributions) await insertTeamDistribution(tx, plan.id, accountId, points);
      for (const accountId of plan.endedMemberships) await endTeamMembership(tx, plan.id, accountId);
    }
  }
  return { kind: "RELEASE", teams: plans };
}

/** A team whose lead account is deleted, with every account ever its member (the lead is one from creation). */
export type DeletedLeadTeam = {
  id: string; name: string; leadId: string; balance: number; recipients: { accountId: string; login: string; deleted: boolean }[];
};

type DeletedLeadRefusal = { kind: "ALLOCATION_REFUSED"; reason: "INVALID_POINTS" | "DUPLICATE_ACCOUNT" | "NOT_A_MEMBER" | "SUM_MISMATCH"; team: DeletedLeadTeam };

export type DeletedLeadTeamDistribution =
  | { kind: "UNKNOWN_TEAM" | "LEAD_NOT_DELETED"; teamId: string }
  | DeletedLeadRefusal
  | { kind: "PLANNED" | "DISTRIBUTED"; team: DeletedLeadTeam; distributions: TeamAllocationEntry[] };

type TeamRow = { id: string; name: string; lead_id: string };

async function deletedLeadTeam(tx: TransactionClient, row: TeamRow): Promise<DeletedLeadTeam> {
  const recipients = await tx<{ id: string; github_login: string; deleted: boolean }[]>`
    select users.id, users.github_login, users.deleted_at is not null as deleted
    from team_memberships join users on users.id = team_memberships.user_id
    where team_memberships.team_id = ${row.id}
    group by users.id order by min(team_memberships.joined_at), users.id
  `;
  return {
    id: row.id, name: row.name, leadId: row.lead_id, balance: await teamBalance(tx, row.id),
    recipients: recipients.map((recipient) => ({ accountId: recipient.id, login: recipient.github_login, deleted: recipient.deleted })),
  };
}

/** Every team whose lead account is deleted and whose balance is positive, by name, from one snapshot. */
export async function listDeletedLeadTeams(sql: SqlClient): Promise<DeletedLeadTeam[]> {
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    const rows = await tx<TeamRow[]>`
      select teams.id, teams.name, teams.lead_id from teams join users on users.id = teams.lead_id
      where users.deleted_at is not null and (select coalesce(sum(amount), 0) from ledger_entries where account_id = teams.id) > 0
      order by teams.name
    `;
    const teams: DeletedLeadTeam[] = [];
    for (const row of rows) teams.push(await deletedLeadTeam(tx, row));
    return teams;
  });
}

/**
 * Distributes the balance of a team whose lead account is deleted, as releaseLockedTeams does, to accounts ever its
 * members, deleted ones included. The team takes the store's lead lock, the lead's row the mode that waits out the
 * sign-in upsert; the liveness read is its own statement, so a lead live again is refused.
 */
export async function distributeDeletedLeadTeam(
  sql: SqlClient,
  teamId: string,
  { allocation }: TeamRelease,
  confirm: boolean,
): Promise<DeletedLeadTeamDistribution> {
  return sql.begin(async (tx): Promise<DeletedLeadTeamDistribution> => {
    const [row] = await tx<TeamRow[]>`select id, name, lead_id from teams where id = ${teamId} for no key update`;
    if (row === undefined) return { kind: "UNKNOWN_TEAM", teamId };
    await tx`select id from users where id = ${row.lead_id} for no key update`;
    const [live] = await tx`select 1 from users where id = ${row.lead_id} and deleted_at is null`;
    if (live !== undefined) return { kind: "LEAD_NOT_DELETED", teamId };
    const team = await deletedLeadTeam(tx, row);
    const refuse = (reason: DeletedLeadRefusal["reason"]): DeletedLeadRefusal => ({ kind: "ALLOCATION_REFUSED", reason, team });
    if (allocation.some(({ points }) => !Number.isSafeInteger(points) || points < 0)) return refuse("INVALID_POINTS");
    if (new Set(allocation.map(({ accountId }) => accountId)).size !== allocation.length) return refuse("DUPLICATE_ACCOUNT");
    if (allocation.some(({ accountId }) => !team.recipients.some((recipient) => recipient.accountId === accountId))) return refuse("NOT_A_MEMBER");
    if (allocation.reduce((sum, { points }) => sum + points, 0) !== Math.max(team.balance, 0)) return refuse("SUM_MISMATCH");
    const distributions = allocation.filter(({ points }) => points > 0);
    if (confirm) for (const { accountId, points } of distributions) await insertTeamDistribution(tx, row.id, accountId, points);
    return { kind: confirm ? "DISTRIBUTED" : "PLANNED", team, distributions };
  });
}
