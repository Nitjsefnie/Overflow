"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { useDecisionFeedback } from "@/components/decision-notice";
import { PendingButton } from "@/components/pending-button";
import { SuccessLine } from "@/components/success-line";
import { refusalText } from "@/components/refusal-text";
import { formatInstant } from "@/lib/format-instant";
import { unknownOutcome } from "@/lib/http/unknown-outcome";
import type { TeamInvitation, TeamInvitee, TeamMember } from "@/lib/teams/store";

/**
 * One JSON request to a team route: true when it succeeded, with the page refreshed to show the change.
 * `unknown` is shown when a failed answer carries no message or no answer arrives; `notFoundAdvice` follows a NOT_FOUND refusal.
 */
function useTeamRequest() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useDecisionFeedback();

  async function send(
    method: "POST" | "DELETE", url: string, body: unknown, done: string, unknown: string, notFoundAdvice = "",
  ): Promise<boolean> {
    setFeedback(null);
    setPending(true);
    try {
      const response = await fetch(url, {
        method, headers: { "content-type": "application/json" }, credentials: "same-origin", body: JSON.stringify(body),
      });
      if (!response.ok) {
        const refusal = await response.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
        const { code, message } = refusal?.error ?? {};
        const advice = code === "NOT_FOUND" && message !== undefined ? notFoundAdvice : "";
        setFeedback({ kind: "error", message: <>{refusalText(refusal?.error, unknown)}{advice}</> });
        return false;
      }
      setFeedback({ kind: "success", message: done });
      router.refresh();
      return true;
    } catch {
      setFeedback({ kind: "error", message: unknown });
      return false;
    } finally {
      setPending(false);
    }
  }

  return { pending, feedback, send };
}

function FeedbackLine({ feedback }: { feedback: ReturnType<typeof useDecisionFeedback>[0] }): ReactNode {
  if (feedback === null) return null;
  return feedback.kind === "error"
    ? <p className="feedback error" role="alert">{feedback.message}</p>
    : <SuccessLine message={feedback.message} />;
}

export function CreateTeamForm() {
  const { pending, feedback, send } = useTeamRequest();
  const [name, setName] = useState("");
  return (
    <div className="override-request">
      <label className="field" htmlFor="team-name">
        <span>Team name</span>
        <input id="team-name" className="field-input" type="text" value={name} maxLength={80} required
          onChange={(event) => setName(event.target.value)} />
      </label>
      <PendingButton className="action-button" type="button" pending={pending} disabled={name.trim() === ""}
        onClick={() => void send("POST", "/api/teams", { name: name.trim() }, "The team is created.",
          unknownOutcome("the team was created", "whether you have a team"))}>
        Create the team
      </PendingButton>
      <FeedbackLine feedback={feedback} />
    </div>
  );
}

/** The account's own open invitations; an account already in a team can only decline. */
export function InvitationList({ invitations, canAccept }: { invitations: readonly TeamInvitation[]; canAccept: boolean }) {
  const { pending, feedback, send } = useTeamRequest();
  return (
    <>
      <ul className="override-history" aria-label="Team invitations">
        {invitations.map(({ teamId, teamName, leadLogin, invitedAt }) => (
          <li key={teamId}>
            <p>{teamName}, led by {leadLogin}</p>
            <p className="mono-meta">Invited {formatInstant(invitedAt)}</p>
            {canAccept ? (
              <PendingButton className="action-button" type="button" pending={pending} aria-label={`Join ${teamName}`}
                onClick={() => void send("POST", "/api/teams/invitations", { teamId }, `You are now a member of ${teamName}.`,
                  unknownOutcome("you joined the team", "whether you have a team"))}>
                Join
              </PendingButton>
            ) : null}
            <PendingButton className="quiet-button" type="button" pending={pending} aria-label={`Decline ${teamName}`}
              onClick={() => void send("DELETE", "/api/teams/invitations", { teamId }, `The invitation to ${teamName} is declined.`,
                unknownOutcome("the invitation was declined", "your invitations"))}>
              Decline
            </PendingButton>
          </li>
        ))}
      </ul>
      <FeedbackLine feedback={feedback} />
    </>
  );
}

export function LeaveTeamButton({ memberId, teamName }: { memberId: string; teamName: string }) {
  const { pending, feedback, send } = useTeamRequest();
  return (
    <>
      <PendingButton className="quiet-button" type="button" pending={pending}
        onClick={() => void send("DELETE", "/api/teams/members", { memberId }, `You have left ${teamName}.`,
          unknownOutcome("you left the team", "whether you have a team"))}>
        Leave the team
      </PendingButton>
      <FeedbackLine feedback={feedback} />
    </>
  );
}

export function InviteMemberForm({ invitations }: { invitations: readonly TeamInvitee[] }) {
  const { pending, feedback, send } = useTeamRequest();
  const [login, setLogin] = useState("");
  async function invite() {
    const invited = login.trim();
    if (await send("POST", "/api/teams/members", { githubLogin: invited }, `${invited} is invited and can join on their own team page.`,
      unknownOutcome("the invitation was sent", "the open invitations"),
      ` Check the username, or ask ${invited} to sign in at ${window.location.origin} and then invite them again.`)) setLogin("");
  }
  return (
    <div className="override-request">
      <label className="field" htmlFor="team-member-login">
        <span>GitHub username</span>
        <input id="team-member-login" className="field-input" type="text" value={login} maxLength={39} required
          onChange={(event) => setLogin(event.target.value)} />
      </label>
      <PendingButton className="action-button" type="button" pending={pending} disabled={login.trim() === ""} onClick={() => void invite()}>
        Invite
      </PendingButton>
      {invitations.length === 0 ? null : (
        <ul className="override-history" aria-label="Open invitations">
          {invitations.map(({ userId, githubLogin, invitedAt }) => (
            <li key={userId}>
              <p>{githubLogin}</p>
              <p className="mono-meta">Invited {formatInstant(invitedAt)}</p>
              <PendingButton className="quiet-button" type="button" pending={pending} aria-label={`Withdraw the invitation to ${githubLogin}`}
                onClick={() => void send("DELETE", "/api/teams/invitations", { memberId: userId }, `The invitation to ${githubLogin} is withdrawn.`,
                  unknownOutcome("the invitation was withdrawn", "the open invitations"))}>
                Withdraw
              </PendingButton>
            </li>
          ))}
        </ul>
      )}
      <FeedbackLine feedback={feedback} />
    </div>
  );
}

/**
 * The member list, with the lead's Remove buttons. The one feedback line sits
 * under the list, not in a row: a removed member's row unmounts on the refresh,
 * and a status line inside it could vanish before a screen reader announces it.
 * The removed row takes its focused button with it, so a success takes the focus.
 */
export function TeamMemberList({ members, leadId, isLead }: { members: readonly TeamMember[]; leadId: string; isLead: boolean }) {
  const { pending, feedback, send } = useTeamRequest();
  return (
    <>
      <ul className="override-history" aria-label="Team members">
        {members.map((member) => (
          <li key={member.userId}>
            <p>{member.githubLogin}{member.userId === leadId ? " (lead)" : ""}</p>
            <p className="mono-meta">Joined {formatInstant(member.joinedAt)}</p>
            {isLead && member.userId !== leadId ? (
              <PendingButton className="quiet-button" type="button" pending={pending} aria-label={`Remove ${member.githubLogin}`}
                onClick={() => void send("DELETE", "/api/teams/members", { memberId: member.userId }, `${member.githubLogin} is removed.`,
                  unknownOutcome("the member was removed", "the member list"))}>
                Remove
              </PendingButton>
            ) : null}
          </li>
        ))}
      </ul>
      <FeedbackLine feedback={feedback} />
    </>
  );
}

export function DistributeForm({ members }: { members: readonly TeamMember[] }) {
  const { pending, feedback, send } = useTeamRequest();
  const [memberId, setMemberId] = useState(members[0]?.userId ?? "");
  const [points, setPoints] = useState("");
  // The server owns the member list: a refresh after a removal can swap the
  // props under this form, so a selection the new list lacks follows the list
  // rather than submitting a removed account's id.
  useEffect(() => {
    if (!members.some((member) => member.userId === memberId)) setMemberId(members[0]?.userId ?? "");
  }, [members, memberId]);
  const whole = /^[1-9][0-9]*$/.test(points.trim());
  async function distribute() {
    if (await send("POST", "/api/teams/distributions", { memberId, points: Number(points) }, "The credits are distributed.",
      unknownOutcome("the credits were distributed", "the distributions"))) {
      setPoints("");
    }
  }
  return (
    <div className="override-request">
      <label className="field" htmlFor="team-distribute-member">
        <span>Member</span>
        <select id="team-distribute-member" className="field-input" value={memberId}
          onChange={(event) => setMemberId(event.target.value)}>
          {members.map((member) => <option key={member.userId} value={member.userId}>{member.githubLogin}</option>)}
        </select>
      </label>
      <label className="field" htmlFor="team-distribute-points">
        <span>Credits (whole)</span>
        <input id="team-distribute-points" className="field-input" type="number" min={1} step={1} value={points} required
          onChange={(event) => setPoints(event.target.value)} />
      </label>
      <PendingButton className="action-button" type="button" pending={pending} disabled={!whole} onClick={() => void distribute()}>
        Distribute the credits
      </PendingButton>
      <FeedbackLine feedback={feedback} />
    </div>
  );
}
