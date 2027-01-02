"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { PendingButton } from "@/components/pending-button";
import { SuccessLine } from "@/components/success-line";
import { refusalText } from "@/components/refusal-text";
import { unknownOutcome } from "@/lib/http/unknown-outcome";
import type { FileableSanction } from "@/lib/moderation/sanction-contest-service";
import { MAX_REASON_LENGTH } from "@/lib/validation/reason";
import { formatInstant } from "@/lib/format-instant";

type Feedback = { kind: "error" | "success"; message: ReactNode } | null;

type SanctionContestRequestFormProps = {
  sanctions: readonly FileableSanction[];
};

type ContestResponse = {
  error?: { message?: string };
};

/**
 * The sanction side of the disputes framework's filing form: the account picks
 * one of its live sanctions and says why it should be contested.
 *
 * The list is empty when every live sanction is already contested; the form
 * stays mounted then, so its confirmation outlives the refresh. Migration 061's
 * partial unique index enforces one open request per sanction, not this form.
 */
export function SanctionContestRequestForm({ sanctions }: SanctionContestRequestFormProps) {
  const router = useRouter();
  const [sanctionEventId, setSanctionEventId] = useState<string>(sanctions[0]?.id ?? "");
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);

  // The server owns the fileable list: the refresh after a filing, a decision
  // or a reversal can swap the props under this form. A selection the new
  // list no longer carries would submit a stale event id (or sit blank), so
  // the selection follows the list whenever the entry it holds leaves it.
  useEffect(() => {
    if (!sanctions.some((sanction) => sanction.id === sanctionEventId)) {
      setSanctionEventId(sanctions[0]?.id ?? "");
    }
  }, [sanctions, sanctionEventId]);

  async function fileContest() {
    const unknown = unknownOutcome("the contest was recorded", "your contest requests");
    const trimmedReason = reason.trim();
    setFeedback(null);
    if (sanctionEventId.length === 0) {
      setFeedback({ kind: "error", message: "Pick the sanction you are contesting." });
      return;
    }
    if (trimmedReason.length === 0) {
      setFeedback({ kind: "error", message: "Say why this sanction should be contested." });
      return;
    }

    setPending(true);
    try {
      const response = await fetch("/api/contests", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ sanctionEventId, reason: trimmedReason }),
      });
      const body = (await response.json().catch(() => null)) as ContestResponse | null;
      if (!response.ok) {
        setFeedback({
          kind: "error",
          message: refusalText(body?.error, unknown),
        });
        return;
      }
      setFeedback({ kind: "success", message: "A moderator will review this contest." });
      router.refresh();
      setReason("");
    } catch {
      setFeedback({
        kind: "error",
        message: unknown,
      });
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="override-request">
      {sanctions.length === 0 ? (
        <p className="mono-meta">
          One open request at a time; this one is still with a moderator. A denied request allows a
          fresh one on the same sanction.
        </p>
      ) : (
        <>
          <label className="field" htmlFor="sanction-contest-sanction">
            <span>Which sanction?</span>
            <select
              id="sanction-contest-sanction"
              name="sanctionEventId"
              value={sanctionEventId}
              onChange={(event) => setSanctionEventId(event.target.value)}
              className="field-input"
            >
              {sanctions.map((sanction) => (
                <option key={sanction.id} value={sanction.id}>
                  {sanction.newState} · {formatInstant(sanction.occurredAt)} · {sanction.reason}
                </option>
              ))}
            </select>
          </label>
          <label className="field" htmlFor="sanction-contest-reason">
            <span>Why should this sanction be contested?</span>
            <textarea
              id="sanction-contest-reason"
              name="reason"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              rows={3}
              maxLength={MAX_REASON_LENGTH}
              required
            />
          </label>
          <PendingButton
            className="action-button"
            type="button"
            pending={pending}
            onClick={() => void fileContest()}
          >
            Request the contest
          </PendingButton>
        </>
      )}
      {feedback?.kind === "error" ? <p className="feedback error" role="alert">{feedback.message}</p> : null}
      {feedback?.kind === "success" ? <SuccessLine message={feedback.message} /> : null}
    </div>
  );
}
