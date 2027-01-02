import type { Metadata } from "next";
import { AppShell } from "@/components/app-shell";
import { DecisionNotice } from "@/components/decision-notice";
import {
  CreateTeamForm, DistributeForm, InvitationList, InviteMemberForm, LeaveTeamButton, TeamMemberList,
} from "@/components/team-forms";
import { isModeratorSession, requireMemberPageSession } from "@/lib/dashboard/session";
import { formatInstant } from "@/lib/format-instant";
import { plural } from "@/lib/plural";
import { PostgresTeamStore, type TeamInvitation, type TeamView } from "@/lib/teams/store";

export const metadata: Metadata = { title: "Team" };

type TeamContentProps = {
  memberName: string;
  isModerator: boolean;
  viewerId: string;
  /** The signed-in account's team, null when it has none, undefined when the read failed. */
  team: TeamView | null | undefined;
  /** The open invitations to the signed-in account. */
  invitations: readonly TeamInvitation[];
};

/**
 * The signed-in account's team: its members, balance and distributions, with
 * the lead's forms for invitations, membership and distribution, or a create
 * form when the account is in no team. What joins or leaves a team sits inside
 * the notice, whose line outlives the section that sent it. The store reads only the account the session names.
 */
export function TeamContent({ memberName, isModerator, viewerId, team, invitations }: TeamContentProps) {
  const isLead = team != null && team.leadId === viewerId;
  return (
    <AppShell memberName={memberName} isModerator={isModerator}>
      <section className="page-heading" aria-labelledby="team-title">
        <p className="eyebrow">Team</p>
        <h1 id="team-title">{team == null ? "Work as a team." : team.name}</h1>
        <p>
          A team’s lead invites accounts, and an invited account is a member once it joins. Credit for work a member
          merges lands on the team’s balance, and only the lead moves whole credits from it to members’ own balances.
          Credit for work merged before a member joined stays on that member’s own balance.
        </p>
      </section>
      {team !== undefined ? null : (
        <section className="surface" aria-labelledby="team-unavailable-heading">
          <h2 id="team-unavailable-heading">Your team</h2>
          <p role="alert">Your team could not be loaded.</p>
        </section>
      )}
      <DecisionNotice>
        {invitations.length === 0 ? null : (
          <section className="surface" aria-labelledby="team-invitations-heading">
            <h2 id="team-invitations-heading">Invitations to join a team</h2>
            <p className="mono-meta">
              {team === null
                ? "From the moment you join, credit for work you merge goes to the team’s balance instead of yours, and its lead distributes it. You can leave at any time."
                : "An account belongs to at most one team, so you cannot join another while you are in one."}
            </p>
            <InvitationList invitations={invitations} canAccept={team === null} />
          </section>
        )}
        {team !== null ? null : (
          <section className="surface" aria-labelledby="team-create-heading">
            <h2 id="team-create-heading">Create a team</h2>
            <p className="mono-meta">You are in no team. Creating one makes you its lead; an account belongs to at most one team.</p>
            <CreateTeamForm />
          </section>
        )}
        {team == null || isLead ? null : (
          <section className="surface" aria-labelledby="team-membership-heading">
            <h2 id="team-membership-heading">Your membership</h2>
            <p className="mono-meta">
              If you leave, credits on the team’s balance stay there and work you merge from then on credits your own
              balance. Joining again takes a new invitation.
            </p>
            <LeaveTeamButton memberId={viewerId} teamName={team.name} />
          </section>
        )}
      </DecisionNotice>
      {team == null ? null : (
        <>
          <section className="surface" aria-labelledby="team-balance-heading">
            <h2 id="team-balance-heading">Team balance</h2>
            <p><span data-team-balance>{team.balance}</span> {plural(team.balance, "credit")}</p>
            <p className="mono-meta">Created {formatInstant(team.createdAt)}</p>
          </section>
          <section className="surface" aria-labelledby="team-members-heading">
            <h2 id="team-members-heading">Members</h2>
            <TeamMemberList members={team.members} leadId={team.leadId} isLead={isLead} />
          </section>
          {isLead ? (
            <>
              <section className="surface" aria-labelledby="team-add-heading">
                <h2 id="team-add-heading">Invite a member</h2>
                <p className="mono-meta">Only somebody who has signed in to Overflow can be invited.</p>
                <InviteMemberForm invitations={team.invitations} />
              </section>
              <section className="surface" aria-labelledby="team-distribute-heading">
                <h2 id="team-distribute-heading">Distribute credits</h2>
                <p className="mono-meta">The team’s balance cannot go below zero through a distribution.</p>
                <DistributeForm members={team.members} />
              </section>
            </>
          ) : null}
          <section className="surface" aria-labelledby="team-distributions-heading">
            <h2 id="team-distributions-heading">Distributions</h2>
            {team.distributions.length === 0 ? (
              <p className="mono-meta">The lead has not distributed any credits.</p>
            ) : (
              <ol className="override-history" aria-label="Team distributions">
                {team.distributions.map((distribution) => (
                  <li key={distribution.id}>
                    <p>{distribution.points} {plural(distribution.points, "credit")} to {distribution.memberLogin}</p>
                    <p className="mono-meta">{formatInstant(distribution.createdAt)}</p>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </>
      )}
    </AppShell>
  );
}

export default async function TeamPage() {
  const session = await requireMemberPageSession("/team");
  const store = new PostgresTeamStore();
  let team: TeamView | null | undefined;
  let invitations: TeamInvitation[] = [];
  try {
    [team, invitations] = await Promise.all([
      store.getTeamForAccount(session.user.id), store.getInvitationsForAccount(session.user.id),
    ]);
  } catch {
    // team stays undefined; the page names the failed load instead of offering to create one.
  }
  return (
    <TeamContent
      memberName={session.user.name}
      isModerator={isModeratorSession(session)}
      viewerId={session.user.id}
      team={team}
      invitations={invitations}
    />
  );
}
