import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Sql } from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { runMigrations } from "../../scripts/migrate";
import { closeSql, getSql } from "@/lib/db/client";
import { PostgresTeamStore } from "@/lib/teams/store";
import { startPostgresContainer } from "../support/postgres-container";
import { balancesOf, holding, insertAccount, insertSettlement, joinTeam, lockWaiters, type FixtureAccount } from "../support/team-fixtures";

let container: StartedTestContainer | undefined;
let sql: Sql;
let store: PostgresTeamStore;
const originalDatabaseUrl = process.env.OVERFLOW_DATABASE_URL;
let teamNumber = 0;

beforeAll(async () => {
  const started = await startPostgresContainer({ database: "team_store", user: "team_store" });
  container = started.container;
  process.env.OVERFLOW_DATABASE_URL = started.databaseUrl;
  sql = getSql();
  await runMigrations();
  store = new PostgresTeamStore(sql);
});

afterAll(async () => {
  await closeSql();
  await container?.stop();
  if (originalDatabaseUrl === undefined) delete process.env.OVERFLOW_DATABASE_URL;
  else process.env.OVERFLOW_DATABASE_URL = originalDatabaseUrl;
});

/** A team led by `lead`, its members invited and accepted. */
async function team(lead: FixtureAccount, ...members: FixtureAccount[]): Promise<string> {
  const created = await store.createTeam(lead.id, `store team ${++teamNumber}`);
  if (created.kind !== "ok") throw new Error(`fixture team refused: ${created.kind}`);
  for (const member of members) await joinTeam(store, lead, created.value.id, member);
  return created.value.id;
}

/** A team holding `credits` from one settlement its lead authored. */
async function fundedTeam(credits: number, ...members: FixtureAccount[]) {
  const [lead, sponsor] = [await insertAccount(sql), await insertAccount(sql)];
  const teamId = await team(lead, ...members);
  await insertSettlement(sql, { author: lead, debtor: sponsor, credits, teamId });
  return { lead, teamId };
}

async function membershipRows(userId: string) {
  return sql<{ team_id: string; left: boolean }[]>`
    select team_id, left_at is not null as left from team_memberships where user_id = ${userId} order by joined_at, left_at nulls last
  `;
}

describe("creating a team", () => {
  it("makes the creator its lead and first member, with an empty balance and no distributions", async () => {
    const lead = await insertAccount(sql);
    const created = await store.createTeam(lead.id, "  The Tide  ");
    expect(created).toMatchObject({ kind: "ok", value: { name: "The Tide", leadId: lead.id } });
    if (created.kind !== "ok") return;
    expect(await store.getTeamForAccount(lead.id)).toEqual({
      ...created.value,
      members: [{ userId: lead.id, githubLogin: lead.login, joinedAt: expect.any(String) }],
      invitations: [],
      balance: 0,
      distributions: [],
    });
  });

  it("refuses a blank name, a name taken in any case, and an unknown or deleted lead", async () => {
    const [first, second, deleted] = [await insertAccount(sql), await insertAccount(sql), await insertAccount(sql)];
    expect(await store.createTeam(first.id, "")).toEqual({ kind: "invalid_name" });
    expect(await store.createTeam(first.id, " \t\n ")).toEqual({ kind: "invalid_name" });
    expect(await store.createTeam(first.id, "Breakwater")).toMatchObject({ kind: "ok" });
    expect(await store.createTeam(second.id, " BREAKWATER ")).toEqual({ kind: "name_taken" });
    expect(await store.getTeamForAccount(second.id)).toBeNull();
    await sql`update users set deleted_at = now(), github_login = '(deleted account)' where id = ${deleted.id}`;
    expect(await store.createTeam(deleted.id, "Ghosts")).toEqual({ kind: "not_found" });
    expect(await store.createTeam("00000000-0000-4000-8000-000000000000", "Nobody")).toEqual({ kind: "not_found" });
  });

  it("refuses an account already in a team, lead or member", async () => {
    const [lead, member] = [await insertAccount(sql), await insertAccount(sql)];
    await team(lead, member);
    expect(await store.createTeam(lead.id, "Second team")).toEqual({ kind: "already_in_team" });
    expect(await store.createTeam(member.id, "Breakaway")).toEqual({ kind: "already_in_team" });
  });
});

describe("changing a team's membership", () => {
  it("invites by login in any case, admits on acceptance, removes, and re-admits as a new history row", async () => {
    const [lead, member] = [await insertAccount(sql), await insertAccount(sql)];
    const teamId = await team(lead);
    expect(await store.inviteTeamMember(lead.id, ` ${member.login.toUpperCase()} `)).toEqual({ kind: "ok", value: { userId: member.id } });
    expect(await store.acceptInvitation(member.id, teamId)).toMatchObject({ kind: "ok" });
    expect((await store.getTeamForAccount(member.id))?.members.map((row) => row.userId)).toEqual([lead.id, member.id]);

    expect(await store.removeTeamMember(lead.id, member.id)).toEqual({ kind: "ok", value: { userId: member.id } });
    expect(await store.getTeamForAccount(member.id)).toBeNull();
    expect((await store.getTeamForAccount(lead.id))?.members.map((row) => row.userId)).toEqual([lead.id]);

    await joinTeam(store, lead, teamId, member);
    expect([...await membershipRows(member.id)]).toEqual([{ team_id: teamId, left: true }, { team_id: teamId, left: false }]);
  });

  it("refuses a non-lead, an unknown or deleted login, and an account already in any team", async () => {
    const [lead, member, outsider, otherLead, deleted] = [
      await insertAccount(sql), await insertAccount(sql), await insertAccount(sql), await insertAccount(sql), await insertAccount(sql),
    ];
    await team(lead, member);
    await team(otherLead);
    expect(await store.inviteTeamMember(member.id, outsider.login)).toEqual({ kind: "not_lead" });
    expect(await store.inviteTeamMember(outsider.id, outsider.login)).toEqual({ kind: "not_lead" });
    expect(await store.inviteTeamMember(lead.id, "no-such-login")).toEqual({ kind: "not_found" });
    // Deleted but still carrying its login, the one state where only deleted_at tells it apart.
    await sql`update users set deleted_at = now() where id = ${deleted.id}`;
    expect(await store.inviteTeamMember(lead.id, deleted.login)).toEqual({ kind: "not_found" });
    expect(await store.inviteTeamMember(lead.id, member.login)).toEqual({ kind: "already_in_team" });
    expect(await store.inviteTeamMember(lead.id, otherLead.login)).toEqual({ kind: "already_in_team" });
    expect(await store.inviteTeamMember(otherLead.id, member.login)).toEqual({ kind: "already_in_team" });
  });

  it("refuses an acceptance whose account joined another team while it waited", async () => {
    const [firstLead, secondLead, target] = [await insertAccount(sql), await insertAccount(sql), await insertAccount(sql)];
    const [firstTeam, secondTeam] = [await team(firstLead), await team(secondLead)];
    expect(await store.inviteTeamMember(secondLead.id, target.login)).toMatchObject({ kind: "ok" });
    // An uncommitted membership the acceptance cannot see, so only the open-membership index stops it.
    const release = await holding(sql, (tx) => tx`insert into team_memberships (team_id, user_id) values (${firstTeam}, ${target.id})`);
    const second = store.acceptInvitation(target.id, secondTeam);
    await lockWaiters(sql, 1, () => false);
    await release();
    expect(await second).toEqual({ kind: "already_in_team" });
    expect([...await membershipRows(target.id)]).toEqual([{ team_id: firstTeam, left: false }]);
  });

  it("refuses a removal by a non-lead, of the lead, and of a non-member", async () => {
    const [lead, member, outsider] = [await insertAccount(sql), await insertAccount(sql), await insertAccount(sql)];
    await team(lead, member);
    expect(await store.removeTeamMember(member.id, lead.id)).toEqual({ kind: "not_lead" });
    expect(await store.removeTeamMember(outsider.id, member.id)).toEqual({ kind: "not_lead" });
    expect(await store.removeTeamMember(lead.id, lead.id)).toEqual({ kind: "lead_cannot_leave" });
    expect(await store.removeTeamMember(lead.id, outsider.id)).toEqual({ kind: "not_member" });
    expect(await store.removeTeamMember(lead.id, member.id)).toMatchObject({ kind: "ok" });
    expect(await store.removeTeamMember(lead.id, member.id)).toEqual({ kind: "not_member" });
  });
});

describe("a team's invitations", () => {
  const openTo = async (userId: string) => (await store.getInvitationsForAccount(userId)).map(({ teamId }) => teamId);

  it("make no member until accepted, are read by the invited account and the lead alone, and repeat without a second one", async () => {
    const [lead, member, invited] = [await insertAccount(sql), await insertAccount(sql), await insertAccount(sql)];
    const teamId = await team(lead, member);
    for (let time = 0; time < 2; time += 1) {
      expect(await store.inviteTeamMember(lead.id, invited.login)).toEqual({ kind: "ok", value: { userId: invited.id } });
    }
    expect(await store.getTeamForAccount(invited.id)).toBeNull();
    expect([...await membershipRows(invited.id)]).toEqual([]);
    expect(await store.getInvitationsForAccount(invited.id)).toEqual([
      { teamId, teamName: expect.any(String), leadLogin: lead.login, invitedAt: expect.any(String) },
    ]);
    expect(await store.getTeamForAccount(lead.id)).toMatchObject({
      invitations: [{ userId: invited.id, githubLogin: invited.login, invitedAt: expect.any(String) }],
    });
    expect(await store.getTeamForAccount(member.id)).toMatchObject({ invitations: [] });
    expect(await store.distributeTeamPoints(lead.id, invited.id, 1)).toEqual({ kind: "not_member" });
  });

  it("are accepted by the invited account only, once", async () => {
    const [lead, member, invited, outsider] = [
      await insertAccount(sql), await insertAccount(sql), await insertAccount(sql), await insertAccount(sql),
    ];
    const teamId = await team(lead, member);
    expect(await store.inviteTeamMember(lead.id, invited.login)).toMatchObject({ kind: "ok" });
    expect(await store.acceptInvitation(outsider.id, teamId)).toEqual({ kind: "not_invited" });
    for (const other of [lead, member]) expect(await store.acceptInvitation(other.id, teamId)).toEqual({ kind: "already_in_team" });
    expect(await openTo(invited.id)).toEqual([teamId]);
    expect(await store.acceptInvitation(invited.id, teamId)).toMatchObject({ kind: "ok" });
    expect(await openTo(invited.id)).toEqual([]);
    expect(await store.removeTeamMember(invited.id, invited.id)).toMatchObject({ kind: "ok" });
    expect(await store.acceptInvitation(invited.id, teamId)).toEqual({ kind: "not_invited" });
  });

  it("end when declined by the invited account or withdrawn by the lead who sent them, and by nobody else", async () => {
    const [lead, otherLead, invited] = [await insertAccount(sql), await insertAccount(sql), await insertAccount(sql)];
    const teamId = await team(lead);
    await team(otherLead);
    const invite = async () => expect(await store.inviteTeamMember(lead.id, invited.login)).toMatchObject({ kind: "ok" });
    await invite();
    expect(await store.declineInvitation(otherLead.id, teamId)).toEqual({ kind: "not_invited" });
    expect(await store.withdrawInvitation(otherLead.id, invited.id)).toEqual({ kind: "not_invited" });
    expect(await store.withdrawInvitation(invited.id, invited.id)).toEqual({ kind: "not_lead" });
    expect(await openTo(invited.id)).toEqual([teamId]);
    expect(await store.declineInvitation(invited.id, teamId)).toMatchObject({ kind: "ok" });
    expect(await store.acceptInvitation(invited.id, teamId)).toEqual({ kind: "not_invited" });
    await invite();
    expect(await store.withdrawInvitation(lead.id, invited.id)).toMatchObject({ kind: "ok" });
    expect(await store.acceptInvitation(invited.id, teamId)).toEqual({ kind: "not_invited" });
    expect([...await membershipRows(invited.id)]).toEqual([]);
  });

  it("leave the account free to found or join another team, and wait while it is in one", async () => {
    const [lead, otherLead, founder, joiner] = [
      await insertAccount(sql), await insertAccount(sql), await insertAccount(sql), await insertAccount(sql),
    ];
    const [teamId, otherTeamId] = [await team(lead), await team(otherLead)];
    for (const invited of [founder, joiner]) expect(await store.inviteTeamMember(lead.id, invited.login)).toMatchObject({ kind: "ok" });
    await team(founder);
    expect(await store.acceptInvitation(founder.id, teamId)).toEqual({ kind: "already_in_team" });
    await joinTeam(store, otherLead, otherTeamId, joiner);
    expect(await store.acceptInvitation(joiner.id, teamId)).toEqual({ kind: "already_in_team" });
    expect(await openTo(joiner.id)).toEqual([teamId]);
    expect(await store.removeTeamMember(joiner.id, joiner.id)).toEqual({ kind: "ok", value: { userId: joiner.id } });
    expect(await store.acceptInvitation(joiner.id, teamId)).toMatchObject({ kind: "ok" });
  });
});

describe("leaving a team", () => {
  it("ends the caller's own membership, once, and keeps the team's balance", async () => {
    const [member, stays] = [await insertAccount(sql), await insertAccount(sql)];
    const { lead, teamId } = await fundedTeam(5, member, stays);
    expect(await store.removeTeamMember(member.id, stays.id)).toEqual({ kind: "not_lead" });
    expect(await store.removeTeamMember(member.id, member.id)).toEqual({ kind: "ok", value: { userId: member.id } });
    expect(await store.removeTeamMember(member.id, member.id)).toEqual({ kind: "not_member" });
    expect([...await membershipRows(member.id)]).toEqual([{ team_id: teamId, left: true }]);
    expect(await store.getTeamForAccount(lead.id)).toMatchObject({ balance: 5, members: [{ userId: lead.id }, { userId: stays.id }] });
  });
});

describe("membership and distribution history", () => {
  it("refuses deleting a membership or changing anything but a still-open left_at", async () => {
    const [lead, member, other] = [await insertAccount(sql), await insertAccount(sql), await insertAccount(sql)];
    const teamId = await team(lead, member);
    const otherTeamId = await team(other);
    const refusal = { message: "Team membership history is immutable" };
    // Each beside a legal left_at, so only the column comparison refuses it.
    await expect(sql`update team_memberships set team_id = ${otherTeamId}, left_at = now() where user_id = ${member.id}`)
      .rejects.toMatchObject(refusal);
    await expect(sql`update team_memberships set id = gen_random_uuid(), left_at = now() where user_id = ${member.id}`)
      .rejects.toMatchObject(refusal);
    await expect(sql`delete from team_memberships where user_id = ${member.id}`).rejects.toMatchObject(refusal);
    await expect(sql`update team_memberships set joined_at = joined_at - interval '1 day' where user_id = ${member.id}`)
      .rejects.toMatchObject(refusal);
    await expect(sql`update team_memberships set user_id = ${other.id} where user_id = ${member.id}`).rejects.toMatchObject(refusal);
    await expect(sql`update team_memberships set left_at = now(), team_id = ${teamId}, joined_at = joined_at + interval '1 second'
      where user_id = ${member.id}`).rejects.toMatchObject(refusal);
    await sql`update team_memberships set left_at = now() where user_id = ${member.id}`;
    await expect(sql`update team_memberships set left_at = now() + interval '1 day' where user_id = ${member.id}`).rejects.toMatchObject(refusal);
    await expect(sql`update team_memberships set left_at = null where user_id = ${member.id}`).rejects.toMatchObject(refusal);
  });

  it("refuses changing or deleting a distribution", async () => {
    const member = await insertAccount(sql);
    const { lead } = await fundedTeam(5, member);
    expect(await store.distributeTeamPoints(lead.id, member.id, 2)).toMatchObject({ kind: "ok" });
    const refusal = { message: "Team distribution history is immutable" };
    await expect(sql`update team_distributions set points = 1 where member_id = ${member.id}`).rejects.toMatchObject(refusal);
    await expect(sql`delete from team_distributions where member_id = ${member.id}`).rejects.toMatchObject(refusal);
  });
});

describe("distributing a team's points", () => {
  it("lets the lead pay any current member, the lead included, and lists distributions newest first", async () => {
    const member = await insertAccount(sql);
    const { lead, teamId } = await fundedTeam(5, member);
    const first = await store.distributeTeamPoints(lead.id, member.id, 2);
    const second = await store.distributeTeamPoints(lead.id, lead.id, 1);
    expect(first).toMatchObject({ kind: "ok", value: { teamId, memberId: member.id, points: 2 } });
    expect(second).toMatchObject({ kind: "ok", value: { teamId, memberId: lead.id, points: 1 } });
    if (first.kind !== "ok" || second.kind !== "ok") return;
    expect(await store.getTeamForAccount(member.id)).toMatchObject({
      balance: 2,
      distributions: [{ ...second.value, memberLogin: lead.login }, { ...first.value, memberLogin: member.login }],
    });
    expect(await balancesOf(sql, teamId, member.id, lead.id)).toEqual([2, 2, 1]);
  });

  it("refuses a distribution that would take the balance below zero, at the boundary", async () => {
    const member = await insertAccount(sql);
    const { lead, teamId } = await fundedTeam(5, member);
    expect(await store.distributeTeamPoints(lead.id, member.id, 6)).toEqual({ kind: "insufficient_balance" });
    expect(await store.distributeTeamPoints(lead.id, member.id, 5)).toMatchObject({ kind: "ok" });
    expect(await store.distributeTeamPoints(lead.id, member.id, 1)).toEqual({ kind: "insufficient_balance" });
    expect(await balancesOf(sql, teamId, member.id)).toEqual([0, 5]);
  });

  it("refuses a distribution that a concurrent one, committed while it waited, left unaffordable", async () => {
    const member = await insertAccount(sql);
    const { lead, teamId } = await fundedTeam(5, member);
    // A second distributor holding the weakest lock that still excludes the store's `for no key update`
    // (`for share`), so a store that weakens its lock to `for share` or drops it does not wait.
    const release = await holding(sql, async (tx) => {
      await tx`select id from teams where id = ${teamId} for share`;
      await tx`insert into team_distributions (team_id, member_id, points) values (${teamId}, ${lead.id}, 3)`;
    });
    let settled = false;
    const pending = store.distributeTeamPoints(lead.id, member.id, 3).finally(() => { settled = true; });
    // An unlocked store never waits, so settling ends the wait as well as blocking does.
    await lockWaiters(sql, 1, () => settled);
    await release();
    expect(await pending).toEqual({ kind: "insufficient_balance" });
    expect(await balancesOf(sql, teamId)).toEqual([2]);
  });

  it("refuses zero, negative and fractional points", async () => {
    const member = await insertAccount(sql);
    const { lead } = await fundedTeam(5, member);
    for (const points of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(await store.distributeTeamPoints(lead.id, member.id, points)).toEqual({ kind: "invalid_points" });
    }
    await expect(sql`insert into team_distributions (team_id, member_id, points)
      select team_id, user_id, 0 from team_memberships where user_id = ${member.id}`)
      .rejects.toMatchObject({ constraint_name: "team_distributions_points_positive_check" });
  });

  it("refuses a non-lead, a non-member and a removed member", async () => {
    const [member, outsider] = [await insertAccount(sql), await insertAccount(sql)];
    const { lead } = await fundedTeam(5, member);
    expect(await store.distributeTeamPoints(member.id, member.id, 1)).toEqual({ kind: "not_lead" });
    expect(await store.distributeTeamPoints(outsider.id, member.id, 1)).toEqual({ kind: "not_lead" });
    expect(await store.distributeTeamPoints(lead.id, outsider.id, 1)).toEqual({ kind: "not_member" });
    await store.removeTeamMember(lead.id, member.id);
    expect(await store.distributeTeamPoints(lead.id, member.id, 1)).toEqual({ kind: "not_member" });
    expect(await balancesOf(sql, member.id, outsider.id)).toEqual([0, 0]);
  });

  it("refuses every lead action of a lead whose account is deleted", async () => {
    const [member, outsider] = [await insertAccount(sql), await insertAccount(sql)];
    const { lead } = await fundedTeam(5, member);
    await sql`update users set deleted_at = now(), github_login = '(deleted account)' where id = ${lead.id}`;
    expect(await store.inviteTeamMember(lead.id, outsider.login)).toEqual({ kind: "not_lead" });
    expect(await store.removeTeamMember(lead.id, member.id)).toEqual({ kind: "not_lead" });
    expect(await store.distributeTeamPoints(lead.id, member.id, 1)).toEqual({ kind: "not_lead" });
  });
});
