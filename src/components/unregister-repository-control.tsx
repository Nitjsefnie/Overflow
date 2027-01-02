"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { refusalText } from "@/components/refusal-text";
import { repositoryPlace } from "@/lib/dashboard/labels";
import { unknownOutcome } from "@/lib/http/unknown-outcome";

type UnregisterRepositoryControlProps = {
  /** The stored owner/name path the DELETE submission carries. */
  ownerName: string;
  /** Set for a GitLab project only. */
  instanceUrl?: string | null;
  unregistered?: boolean;
};

type UnregisterResponse = {
  error?: { message?: string };
  appAccessRemains?: { message: string; url: string };
};

/**
 * The sponsor's unregister control on a registered repository. It stays mounted, without its
 * button, once the repository is unregistered, so the answer to the last press stays readable.
 */
export function UnregisterRepositoryControl({ ownerName, instanceUrl, unregistered = false }: UnregisterRepositoryControlProps) {
  const router = useRouter();
  const place = repositoryPlace(ownerName, instanceUrl);
  const [confirming, setConfirming] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "error" | "success"; message: ReactNode; appAccessRemains?: UnregisterResponse["appAccessRemains"] } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const keepRegisteredRef = useRef<HTMLButtonElement>(null);
  const successRef = useRef<HTMLParagraphElement>(null);
  const questionId = useId();
  const wasConfirmingRef = useRef(false);
  const wasSubmittingRef = useRef(false);

  /**
   * A confirm swap that happens under the user's focus is silent to assistive
   * tech: the focused control is what a screen reader announces and where a
   * keyboard user's place is. Move focus onto the non-destructive choice when
   * the confirmation opens (WAI-ARIA practice for destructive confirmations)
   * and back onto the trigger when it is declined. The previous-value guard
   * keeps the effect off the initial mount — and off StrictMode's second
   * invocation of it — so rendering the control never steals focus; after a
   * confirmed submit the declined branch targets a trigger that isSubmitting
   * has disabled, where focus() is a silent no-op — the settle effect below
   * reclaims focus when that clears.
   */
  useEffect(() => {
    if (confirming === wasConfirmingRef.current) {
      return;
    }
    wasConfirmingRef.current = confirming;
    if (confirming) {
      keepRegisteredRef.current?.focus();
    } else {
      triggerRef.current?.focus();
    }
  }, [confirming]);

  /**
   * The settle half: by the time a confirmed deletion finishes, the confirm
   * pair has unmounted and taken the focused node with it (activeElement
   * falls back to <body>), and the effect above could only no-op against the
   * disabled trigger. On the isSubmitting true→false transition the focus goes to
   * the success message, since the refresh takes the button away, or after an
   * error to the trigger, which is enabled again.
   */
  useEffect(() => {
    if (isSubmitting === wasSubmittingRef.current) {
      return;
    }
    wasSubmittingRef.current = isSubmitting;
    if (!isSubmitting) {
      (successRef.current ?? triggerRef.current)?.focus();
    }
  }, [isSubmitting]);

  async function submit() {
    const unknown = unknownOutcome("the repository was unregistered", "whether the repository is still active");
    setFeedback(null);
    setIsSubmitting(true);
    try {
      const response = await fetch("/api/repositories", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(
          instanceUrl ? { provider: "gitlab", instanceUrl, project: ownerName } : { repositoryUrl: ownerName },
        ),
      });
      const body = (await response.json().catch(() => null)) as UnregisterResponse | null;
      if (!response.ok) {
        setFeedback({
          kind: "error",
          message: refusalText(body?.error, unknown),
        });
        return;
      }
      setFeedback({
        kind: "success",
        message: `${place} is no longer registered.`,
        appAccessRemains: body?.appAccessRemains,
      });
      router.refresh();
    } catch {
      setFeedback({
        kind: "error",
        message: unknown,
      });
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <>
      {confirming ? (
        <div role="group" aria-labelledby={questionId}>
          <p id={questionId}>
            Unregister {place}? Its open issues leave the board, and no work is settled while it is unregistered,
            not even on issues that are already claimed. Your balance and past settlements stay. You can register it
            again later.
          </p>
          <button
            className="quiet-button"
            type="button"
            disabled={isSubmitting}
            onClick={() => {
              setConfirming(false);
              void submit();
            }}
          >
            Unregister it
          </button>
          <button
            ref={keepRegisteredRef}
            className="quiet-button"
            type="button"
            disabled={isSubmitting}
            onClick={() => setConfirming(false)}
          >
            Keep it
          </button>
        </div>
      ) : unregistered ? null : (
        <button
          ref={triggerRef}
          className="quiet-button"
          type="button"
          disabled={isSubmitting}
          aria-label={`Unregister ${place}`}
          onClick={() => setConfirming(true)}
        >
          Unregister
        </button>
      )}
      {feedback?.kind === "error" ? <p className="feedback error" role="alert">{feedback.message}</p> : null}
      {feedback?.kind === "success" ? (
        <p ref={successRef} className="feedback success" role="status" tabIndex={-1}>
          {feedback.message}
          {feedback.appAccessRemains ? (
            <> {feedback.appAccessRemains.message}{" "}
              <a href={feedback.appAccessRemains.url}>Manage GitHub App installations</a>
            </>
          ) : null}
        </p>
      ) : null}
    </>
  );
}
