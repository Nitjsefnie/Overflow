"use client";

import { useEffect, useState, type ReactNode } from "react";
import { PendingButton } from "@/components/pending-button";
import { SuccessLine } from "@/components/success-line";
import { takeConfirmToken } from "@/components/work-mail-confirmation";
import { refusalText } from "@/components/refusal-text";
import { unknownOutcome } from "@/lib/http/unknown-outcome";

type WorkMailState = {
  enabled: boolean;
  subscription: { address: string; confirmed: boolean; confirmExpiresAt: string | null } | null;
};

/** `confirming` marks what the mailed link came to: moot once the address is confirmed, as on a second opening of it. */
type Feedback = { kind: "error" | "success"; message: ReactNode; confirming?: boolean };

const ROUTE = "/api/account/work-mail";
/** When to look whether the mail just asked for went out; a send gives up after 30 s. */
const SEND_CHECKS_MS = [2_000, 5_000, 10_000, 20_000];
const JSON_HEADERS = { "content-type": "application/json" };

async function refusalMessage(response: Response, fallback: string): Promise<ReactNode> {
  const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
  return refusalText(body?.error, fallback);
}

/**
 * The dashboard's work-mail section: the stored address and its state, a
 * request form while the feature is enabled, and a remove control whenever an
 * address is stored, so opting out never depends on the feature staying on.
 */
export function WorkMailPanel() {
  const [state, setState] = useState<WorkMailState | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  /** Counts the sends asked for, so each one starts its own checks. */
  const [sends, setSends] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch(ROUTE, { credentials: "same-origin" });
        if (!response.ok) throw new Error("Work mail load failed");
        const body = (await response.json()) as WorkMailState;
        if (!cancelled) {
          setState(body);
          setLoadFailed(false);
        }
      } catch {
        if (!cancelled) setLoadFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadAttempt]);

  useEffect(() => {
    const token = takeConfirmToken();
    if (token === null) return;
    void (async () => {
      const unknown = unknownOutcome("the address was confirmed", "the address's status");
      try {
        const response = await fetch(`${ROUTE}/confirm`, {
          method: "POST",
          headers: JSON_HEADERS,
          credentials: "same-origin",
          body: JSON.stringify({ token }),
        });
        setFeedback(response.ok
          ? { kind: "success", message: "Address confirmed." }
          : { kind: "error", message: await refusalMessage(response, unknown), confirming: true });
      } catch {
        setFeedback({ kind: "error", message: unknown, confirming: true });
      }
      setLoadAttempt((attempt) => attempt + 1);
    })();
  }, []);

  useEffect(() => {
    if (sends === 0) return;
    const timers: number[] = [];
    let due = 0;
    for (const wait of SEND_CHECKS_MS) {
      due += wait;
      timers.push(window.setTimeout(() => setLoadAttempt((attempt) => attempt + 1), due));
    }
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [sends]);

  async function requestConfirmation(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const unknown = unknownOutcome("the address was saved", "the stored address");
    setFeedback(null);
    setBusy(true);
    try {
      const response = await fetch(ROUTE, {
        method: "POST",
        headers: JSON_HEADERS,
        credentials: "same-origin",
        body: JSON.stringify({ address }),
      });
      if (!response.ok) {
        setFeedback({ kind: "error", message: await refusalMessage(response, unknown) });
        return;
      }
      setAddress("");
      setFeedback({ kind: "success", message: "A confirmation link is on its way to that address. Open it within 24 hours." });
      setSends((count) => count + 1);
      setLoadAttempt((attempt) => attempt + 1);
    } catch {
      setFeedback({ kind: "error", message: unknown });
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    const unknown = unknownOutcome("the address was removed", "the stored address");
    setFeedback(null);
    setBusy(true);
    try {
      const response = await fetch(ROUTE, { method: "DELETE", credentials: "same-origin" });
      if (!response.ok) {
        setFeedback({ kind: "error", message: await refusalMessage(response, unknown) });
        return;
      }
      setState((current) => (current === null ? current : { ...current, subscription: null }));
      setFeedback({ kind: "success", message: "Address removed. No more work mail is sent." });
    } catch {
      setFeedback({ kind: "error", message: unknown });
    } finally {
      setBusy(false);
    }
  }

  const subscription = state?.subscription ?? null;
  // The server ends the link of a mail that it could not send.
  const linkEnded = subscription !== null && !subscription.confirmed && subscription.confirmExpiresAt === null;
  return (
    <section className="surface" aria-labelledby="work-mail-heading">
      <h2 id="work-mail-heading">Work mail</h2>
      <p>
        Overflow can email you when issues you can take newly appear on your board: at most once a day, and only
        after you confirm the address through the link sent to it. Replies are not read; requests go through the
        project&apos;s GitHub issues.
      </p>
      {state === null ? (
        loadFailed ? null : <p className="empty-copy">Loading work mail…</p>
      ) : subscription === null ? (
        <p className="empty-copy" data-testid="work-mail-state" data-work-mail-state="none">
          No address is stored.
        </p>
      ) : (
        <>
          <dl
            className="issue-facts"
            data-testid="work-mail-state"
            data-work-mail-state={subscription.confirmed ? "confirmed" : "pending"}
          >
            <div>
              <dt>Address</dt>
              <dd data-testid="work-mail-address">{subscription.address}</dd>
            </div>
            <div>
              <dt>Status</dt>
              <dd>{subscription.confirmed ? "Confirmed" : linkEnded ? "Not confirmed" : "Waiting for confirmation"}</dd>
            </div>
          </dl>
          {subscription.confirmed ? null : linkEnded ? (
            <p className="feedback error" role="alert">
              The confirmation mail could not be sent, or its link has expired. Ask for a new one.
            </p>
          ) : (
            <p className="field-help" data-testid="work-mail-pending-hint">
              No work mail is sent until you open the confirmation link mailed to this address.
            </p>
          )}
          <PendingButton className="quiet-button" type="button" pending={busy} onClick={() => void remove()}>
            Remove address
          </PendingButton>
        </>
      )}
      {state?.enabled ? (
        <form
          onSubmit={(event) => {
            void requestConfirmation(event);
          }}
        >
          <label className="field">
            <span>Email address</span>
            <input
              type="email"
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              autoComplete="email"
              required
            />
          </label>
          <PendingButton className="quiet-button" type="submit" pending={busy} disabled={address === ""}>
            Send confirmation link
          </PendingButton>
        </form>
      ) : null}
      {loadFailed ? (
        <p className="feedback error" role="alert">Work mail could not be loaded. Refresh the page to try again.</p>
      ) : null}
      {feedback?.kind === "error" && !(feedback.confirming && subscription?.confirmed) ? <p className="feedback error" role="alert">{feedback.message}</p> : null}
      {feedback?.kind === "success" && !linkEnded ? <SuccessLine message={feedback.message} /> : null}
    </section>
  );
}
