"use client";

import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import { PendingButton } from "@/components/pending-button";
import { SuccessLine } from "@/components/success-line";
import { refusalText } from "@/components/refusal-text";
import { unknownOutcome } from "@/lib/http/unknown-outcome";

type Moderator = {
  accountId: string;
  githubLogin: string;
  isConfigured: boolean;
};

type Feedback = { kind: "error" | "success"; message: ReactNode } | null;

type ModeratorRosterProps = {
  moderators: Moderator[];
  currentAccountId: string;
};

type RoleChangeResponse = {
  change?: { targetGitHubLogin?: string; role?: string };
  error?: { message?: string };
};

export function ModeratorRoster({ moderators, currentAccountId }: ModeratorRosterProps) {
  const router = useRouter();
  const [targetAccountId, setTargetAccountId] = useState("");
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [pending, setPending] = useState<string | null>(null);

  async function changeRole(id: string, moderator: boolean) {
    const unknown = unknownOutcome("the moderator change was made", "the moderator list");
    setFeedback(null);
    setPending(id);
    try {
      const response = await fetch("/api/moderation/moderators", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ targetAccountId: id, moderator }),
      });
      const body = (await response.json().catch(() => null)) as RoleChangeResponse | null;
      if (!response.ok) {
        setFeedback({
          kind: "error",
          message: refusalText(body?.error, unknown),
        });
        return;
      }
      const login = body?.change?.targetGitHubLogin ?? "The account";
      setFeedback({
        kind: "success",
        message: moderator ? `${login} is now a moderator.` : `${login} is no longer a moderator.`,
      });
      router.refresh();
    } catch {
      setFeedback({ kind: "error", message: unknown });
    } finally {
      setPending(null);
    }
  }

  return (
    <div className="moderator-roster">
      <ul className="moderator-list">
        {moderators.map((moderator) => (
          <li key={moderator.accountId}>
            <span>{moderator.githubLogin}</span>
            {moderator.isConfigured ? (
              <span className="mono-meta">named in the deployment configuration</span>
            ) : null}
            {moderator.accountId === currentAccountId ? (
              <span className="mono-meta">you</span>
            ) : (
              <PendingButton
                className="quiet-button"
                type="button"
                pending={pending !== null}
                onClick={() => changeRole(moderator.accountId, false)}
              >
                Revoke {moderator.githubLogin}
              </PendingButton>
            )}
          </li>
        ))}
      </ul>

      <label className="field">
        <span>Account to promote</span>
        <input
          name="targetAccountId"
          value={targetAccountId}
          placeholder="account id"
          onChange={(event) => setTargetAccountId(event.target.value)}
        />
      </label>
      <PendingButton
        className="action-button"
        type="button"
        pending={pending !== null} disabled={targetAccountId.trim().length === 0}
        onClick={() => changeRole(targetAccountId.trim(), true)}
      >
        Grant moderator
      </PendingButton>

      {feedback?.kind === "error" ? <p className="feedback error" role="alert">{feedback.message}</p> : null}
      {feedback?.kind === "success" ? <SuccessLine message={feedback.message} /> : null}
    </div>
  );
}
