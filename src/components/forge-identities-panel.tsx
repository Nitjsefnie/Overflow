"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { PendingButton } from "@/components/pending-button";
import { SuccessLine } from "@/components/success-line";
import { refusalText } from "@/components/refusal-text";
import { formatInstant } from "@/lib/format-instant";
import { unknownOutcome } from "@/lib/http/unknown-outcome";

type ForgeIdentityRow = {
  id: string;
  provider: string;
  instanceUrl: string;
  forgeLogin: string;
  verifiedAt: string;
  /** Set when a fold read through this identity was rejected; re-linking clears it. */
  tokenFailedAt: string | null;
};

/**
 * The dashboard's forge-identity section: the member's linked identities, one
 * link form, one unlink control per row. Scale-honest by design — GitLab is
 * the only provider today, the form is two fields, and there is no wizard.
 * The list is fetched client-side from the session-only API; the section is
 * mounted inside the signed-in dashboard, so an empty list is a normal state.
 */
export function ForgeIdentitiesPanel() {
  const router = useRouter();
  const [identities, setIdentities] = useState<ForgeIdentityRow[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [instanceUrl, setInstanceUrl] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "error" | "success"; message: ReactNode } | null>(null);
  const [refreshWarning, setRefreshWarning] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch("/api/forge-identities", { credentials: "same-origin" });
        if (!response.ok) throw new Error("Identity list load failed");
        const body = (await response.json()) as { identities: ForgeIdentityRow[] };
        if (!cancelled) setIdentities(body.identities);
      } catch {
        if (!cancelled) setLoadFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadAttempt]);

  async function link(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const unknown = unknownOutcome("the identity was linked", "the linked identities");
    setFeedback(null);
    setRefreshWarning(null);
    setBusy(true);
    try {
      try {
        const response = await fetch("/api/forge-identities", {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ instanceUrl, token }),
        });
        const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
        if (!response.ok) {
          setFeedback({ kind: "error", message: refusalText(body?.error, unknown) });
          return;
        }
      } catch {
        setFeedback({ kind: "error", message: unknown });
        return;
      }
      setToken("");
      setInstanceUrl("");
      setFeedback({ kind: "success", message: "Forge identity linked." });
      try {
        router.refresh();
        const list = await fetch("/api/forge-identities", { credentials: "same-origin" });
        if (!list.ok) throw new Error("Identity list refresh failed");
        const listBody = (await list.json()) as { identities: ForgeIdentityRow[] };
        setIdentities(listBody.identities);
      } catch {
        setRefreshWarning("The linked identities list could not be refreshed and may be out of date. Refresh the page to update it.");
      }
    } finally {
      setBusy(false);
    }
  }

  async function unlink(id: string) {
    const unknown = unknownOutcome("the identity was unlinked", "the linked identities");
    setFeedback(null);
    setBusy(true);
    try {
      const response = await fetch("/api/forge-identities", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ id }),
      });
      if (response.ok) {
        setIdentities((current) => (current ?? []).filter((identity) => identity.id !== id));
        setFeedback({ kind: "success", message: "Forge identity unlinked." });
        router.refresh();
      } else {
        const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
        setFeedback({ kind: "error", message: refusalText(body?.error, unknown) });
      }
    } catch {
      setFeedback({ kind: "error", message: unknown });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="surface" aria-labelledby="forge-identities-heading">
      <h2 id="forge-identities-heading">Forge identities</h2>
      <p>
        Link a GitLab account so Overflow can read your repositories there with your token.
        The token is verified before it is stored, and it is stored encrypted — never displayed.
      </p>
      {identities === null ? (
        loadFailed ? (
          <>
            <p className="feedback error" role="alert">
              Linked identities could not be loaded. Check your connection and try again.
            </p>
            <button
              className="quiet-button"
              type="button"
              onClick={() => {
                setLoadFailed(false);
                setLoadAttempt((attempt) => attempt + 1);
              }}
            >
              Retry
            </button>
          </>
        ) : (
          <p className="empty-copy">Loading linked identities…</p>
        )
      ) : identities.length === 0 ? (
        <p className="empty-copy">No forge identity is linked to this account yet.</p>
      ) : (
        <ul className="facts-list">
          {identities.map((identity) => (
            <li
              key={identity.id}
              data-forge-identity-state={identity.tokenFailedAt == null ? "verified" : "needs-re-verification"}
            >
              <dl className="issue-facts">
                <div>
                  <dt>Provider</dt>
                  <dd>{identity.provider}</dd>
                </div>
                <div>
                  <dt>Instance</dt>
                  <dd>{identity.instanceUrl}</dd>
                </div>
                <div>
                  <dt>Forge login</dt>
                  <dd>{identity.forgeLogin}</dd>
                </div>
                <div>
                  <dt>Verified</dt>
                  <dd>
                    {formatInstant(identity.verifiedAt)}
                    {identity.tokenFailedAt != null ? (
                      <span data-testid="forge-identity-needs-re-verification">
                        {" "}
                        This token no longer works: GitLab refused it. Link a new one so that Overflow can
                        read your projects again.
                      </span>
                    ) : null}
                  </dd>
                </div>
                <div>
                  <dt>Unlink</dt>
                  <dd>
                    <PendingButton
                      className="quiet-button"
                      type="button"
                      pending={busy}
                      aria-label={`Unlink ${identity.forgeLogin} on ${identity.instanceUrl}`}
                      onClick={() => {
                        void unlink(identity.id);
                      }}
                    >
                      Unlink
                    </PendingButton>
                  </dd>
                </div>
              </dl>
            </li>
          ))}
        </ul>
      )}
      <form
        className="forge-link-form"
        onSubmit={(event) => {
          void link(event);
        }}
      >
        <h3>Link a GitLab instance</h3>
        <label className="field">
          <span>Instance URL</span>
          <input
            type="url"
            value={instanceUrl}
            onChange={(event) => setInstanceUrl(event.target.value)}
            placeholder="https://gitlab.com"
            required
          />
        </label>
        <label className="field">
          <span>Personal access token</span>
          <input
            type="password"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            autoComplete="off"
            aria-describedby="forge-token-scope"
            required
          />
        </label>
        <p className="field-help" id="forge-token-scope">
          To register a project, create the token with the <code>api</code> scope: Overflow needs it to install its
          webhook. If you only contribute, <code>read_api</code> is enough.
        </p>
        <PendingButton className="quiet-button" type="submit" pending={busy} disabled={instanceUrl === "" || token === ""}>
          Link identity
        </PendingButton>
      </form>
      {feedback?.kind === "error" ? <p className="feedback error" role="alert">{feedback.message}</p> : null}
      {feedback?.kind === "success" ? <SuccessLine message={feedback.message} /> : null}
      {refreshWarning ? <p className="feedback error" role="alert">{refreshWarning}</p> : null}
    </section>
  );
}
