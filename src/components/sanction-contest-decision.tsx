"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { useDecisionFeedback } from "@/components/decision-notice";
import { PendingButton } from "@/components/pending-button";
import { refusalText } from "@/components/refusal-text";
import { unknownOutcome } from "@/lib/http/unknown-outcome";
import { MAX_REASON_LENGTH } from "@/lib/validation/reason";


type SanctionContestDecisionControlProps = {
  requestId: string;
  accountLogin: string;
  sanctionState: string;
};

type DecisionResponse = {
  error?: { message?: string };
  sanctionLifted?: boolean;
  sanctionAlreadyGone?: boolean;
};

/**
 * The moderator's decision control for one OPEN sanction contest request:
 * the reason and the two outcomes. The not-the-imposing-moderator rule is not
 * this control's to police — the store refuses the imposer where another
 * moderator exists, and the route carries that refusal back as the 403 this
 * control renders. A granted contest lifts the contested sanction; where the
 * sanction had already gone, the response says so and this control says so.
 */
export function SanctionContestDecisionControl({
  requestId,
  accountLogin,
  sanctionState,
}: SanctionContestDecisionControlProps) {
  const router = useRouter();
  const [reason, setReason] = useState("");
  const [pendingDecision, setPendingDecision] = useState<"GRANTED" | "DENIED" | null>(null);
  const [feedback, setFeedback] = useDecisionFeedback();

  async function recordDecision(decision: "GRANTED" | "DENIED") {
    const unknown = unknownOutcome("the contest decision was recorded", "whether the contest is still open");
    const trimmedReason = reason.trim();
    setFeedback(null);
    if (trimmedReason.length === 0) {
      setFeedback({ kind: "error", message: "Enter a nonblank reason before recording a contest decision." });
      return;
    }

    setPendingDecision(decision);
    try {
      const response = await fetch("/api/moderation/contests", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ requestId, decision, reason: trimmedReason }),
      });
      const body = (await response.json().catch(() => null)) as DecisionResponse | null;
      if (!response.ok) {
        setFeedback({
          kind: "error",
          message: refusalText(body?.error, unknown),
        });
        return;
      }
      const outcome =
        decision === "DENIED"
          ? ""
          : body?.sanctionAlreadyGone === true
            ? " The sanction had already been lifted."
            : " The contested sanction is lifted.";
      setFeedback({
        kind: "success",
        message: `Contest for ${accountLogin} was ${decision === "GRANTED" ? "granted" : "denied"}.${outcome}`,
      });
      router.refresh();
    } catch {
      setFeedback({
        kind: "error",
        message: unknown,
      });
    } finally {
      setPendingDecision(null);
    }
  }

  return (
    <section className="moderation-controls" aria-label={`Contest decision for ${accountLogin}`}>
      <p className="mono-meta">
        Filed against the account’s {sanctionState} sanction — the filing and this decision are both moderation
        events, and a granted contest lifts the sanction it contested.
      </p>
      <label className="field" htmlFor={`sanction-contest-decision-${requestId}`}>
        <span>Reason for the contest decision</span>
        <textarea
          id={`sanction-contest-decision-${requestId}`}
          name="reason"
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          rows={3}
          maxLength={MAX_REASON_LENGTH}
          required
        />
      </label>
      <div className="moderation-action-buttons">
        <PendingButton
          className="quiet-button"
          type="button"
          pending={pendingDecision !== null}
          onClick={() => void recordDecision("GRANTED")}
        >
          Grant the contest
        </PendingButton>
        <PendingButton
          className="action-button"
          type="button"
          pending={pendingDecision !== null}
          onClick={() => void recordDecision("DENIED")}
        >
          Deny the contest
        </PendingButton>
      </div>
      {pendingDecision !== null ? (
        <p className="feedback pending" role="status">Recording the {pendingDecision === "GRANTED" ? "grant" : "denial"} for {accountLogin}…</p>
      ) : null}
      {feedback?.kind === "error" ? <p className="feedback error" role="alert">{feedback.message}</p> : null}
      {feedback?.kind === "success" ? <p className="feedback success" role="status">{feedback.message}</p> : null}
    </section>
  );
}
