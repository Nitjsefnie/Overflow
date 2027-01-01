"use client";

import { useState, useSyncExternalStore } from "react";
import { PendingButton } from "@/components/pending-button";

function subscribeToHash(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

/**
 * The one-click opt-out a digest links to. The token travels in the fragment,
 * so it never reaches the server until the reader presses the button: a mail
 * scanner that fetches the link removes nothing.
 */
export function WorkMailUnsubscribe() {
  // The server snapshot is empty: the fragment exists only in the browser.
  const hash = useSyncExternalStore(subscribeToHash, () => window.location.hash, () => "");
  const token = new URLSearchParams(hash.slice(1)).get("token");
  const [outcome, setOutcome] = useState<"idle" | "pending" | "deleted" | "outdated" | "failed">("idle");

  async function unsubscribe(value: string) {
    setOutcome("pending");
    try {
      const response = await fetch(`/api/work-mail/unsubscribe?token=${encodeURIComponent(value)}`, { method: "POST" });
      if (!response.ok) throw new Error("Unsubscribe failed");
      const { deleted } = (await response.json()) as { deleted: boolean };
      setOutcome(deleted ? "deleted" : "outdated");
    } catch {
      setOutcome("failed");
    }
  }

  return (
    <main className="landing-page" id="main-content">
      <section className="empty-state" aria-labelledby="work-mail-unsubscribe-title">
        <p className="eyebrow">Work mail</p>
        <h1 id="work-mail-unsubscribe-title">Stop work mail to this address.</h1>
        {token === null ? (
          <p>This link is incomplete. Open the full link from the email, or remove the address on your dashboard.</p>
        ) : (
          <>
            <p>Unsubscribing deletes the address this link was mailed to from Overflow, and no more work mail is sent to it.</p>
            <PendingButton
              className="action-button"
              type="button"
              pending={outcome === "pending" || outcome === "deleted" || outcome === "outdated"}
              onClick={() => void unsubscribe(token)}
            >
              Unsubscribe
            </PendingButton>
          </>
        )}
        <div aria-live="polite">
          {outcome === "deleted" ? (
            <p className="feedback success">The address is deleted. No more work mail is sent to it.</p>
          ) : outcome === "outdated" ? (
            <p className="feedback error">
              This link is out of date: the address it was sent to has been removed or changed since. If mail still
              arrives, use the link in the newest one, or remove the address on your <a href="/dashboard">dashboard</a>.
            </p>
          ) : outcome === "failed" ? (
            <p className="feedback error">Overflow did not confirm the request. You can safely press Unsubscribe again.</p>
          ) : null}
        </div>
      </section>
    </main>
  );
}
