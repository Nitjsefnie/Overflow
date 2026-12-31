import type { Metadata } from "next";
import Link from "next/link";
import { AppShell } from "@/components/app-shell";
import { Pager } from "@/components/pager";
import { type SettlementStatus } from "@/lib/dashboard/queries";
import { SETTLEMENT_HISTORY_LIMIT, type SettlementHistoryProjection } from "@/lib/dashboard/settlement-calibration";
import { isModeratorSession, requireMemberPageSession } from "@/lib/dashboard/session";
import { formatInstant } from "@/lib/format-instant";
import { formatSigned } from "@/lib/format-signed";
import { numericParam, type PageQuery } from "@/lib/page-query";
import { plural } from "@/lib/plural";

export const metadata: Metadata = { title: "Settlement history" };

type SettlementHistoryPageProps = {
  searchParams?: Promise<PageQuery>;
};

type SettlementHistoryContentProps = {
  memberName: string;
  isModerator: boolean;
  settlements: SettlementHistoryProjection[];
  /** The resolved page the reader is on, 1-based. */
  page?: number;
};

export function SettlementHistoryContent({ memberName, isModerator, settlements, page = 1 }: SettlementHistoryContentProps) {
  return (
    <AppShell memberName={memberName} isModerator={isModerator}>
      <section className="page-heading" aria-labelledby="settlement-history-title">
        <p className="eyebrow">Closing-link evidence</p>
        <h1 id="settlement-history-title">Every settlement on your ledger.</h1>
        <p>
          Newest first, and nothing is filtered out: work that merged and scored zero is listed beside work that
          paid. A page holds up to {SETTLEMENT_HISTORY_LIMIT} settlements.
        </p>
      </section>
      {settlements.length === 0 && page > 1 ? (
        <section className="empty-state" aria-labelledby="no-older-settlements-heading">
          <h2 id="no-older-settlements-heading">No older settlement is recorded.</h2>
        </section>
      ) : settlements.length === 0 ? (
        <section className="empty-state" aria-labelledby="no-settlements-heading">
          <h2 id="no-settlements-heading">No settlement is recorded against this account yet.</h2>
          <p>A settlement appears here once a merged pull request closes an issue your account is party to.</p>
          <Link className="text-link" href="/issues">
            Find eligible issues
          </Link>
        </section>
      ) : (
        <section className="surface shadow-offset settlement-history-card" aria-labelledby="settlement-history-heading">
          <h2 id="settlement-history-heading">Settlement history</h2>
          <ol className="settlement-history-list" aria-label="Settlement history">
            {settlements.map((settlement) => (
              <li key={settlement.id}>
                <article className="settlement-history-row">
                  <p className="settlement-history-status">
                    <span className={statusClassName(settlement.status)}>{statusLabel(settlement.status)}</span>
                    <span className="mono-meta">
                      {settlement.repositoryName} · {formatInstant(settlement.settledAt)}
                    </span>
                  </p>
                  <p className="settlement-history-links">
                    <a href={settlement.issueUrl}>
                      Issue #{settlement.issueNumber}: {settlement.issueTitle}
                    </a>
                  </p>
                  <p className="mono-meta">
                    {settlement.credits} {plural(settlement.credits, "credit")} · review deduction{" "}
                    {settlement.reviewRounds} · balance effect {formatSigned(settlement.balanceEffect)}
                    {settlement.reversed ? " · reversed by a dispute" : null}
                  </p>
                  <p className="settlement-history-note">{settlement.reversed ? REVERSED_EXPLANATION : statusExplanation(settlement.status)}</p>
                  <Link className="text-link" href={`/settlements/${settlement.id}`}>
                    View proof for issue #{settlement.issueNumber}
                  </Link>
                </article>
              </li>
            ))}
          </ol>
        </section>
      )}
      <Pager
        label="Settlement history pages"
        path="/settlements"
        page={page}
        pageSize={SETTLEMENT_HISTORY_LIMIT}
        rowCount={settlements.length}
      />
    </AppShell>
  );
}

export default async function SettlementHistoryPage({ searchParams }: SettlementHistoryPageProps = {}) {
  const session = await requireMemberPageSession("/settlements", await searchParams);
  try {
    const { listSettlementHistory } = await import("@/lib/dashboard/settlement-calibration");
    const { resolveIssuesBoardPage } = await import("@/lib/dashboard/eligible-issues");
    const query = searchParams === undefined ? {} : await searchParams;
    const { page } = resolveIssuesBoardPage(numericParam(query.page), SETTLEMENT_HISTORY_LIMIT);
    const settlements = await listSettlementHistory(session.user.id, { page });
    return (
      <SettlementHistoryContent
        memberName={session.user.name}
        isModerator={isModeratorSession(session)}
        settlements={settlements}
        page={page}
      />
    );
  } catch {
    return (
      <AppShell memberName={session.user.name} isModerator={isModeratorSession(session)}>
        <section className="empty-state" aria-labelledby="settlement-history-error-heading">
          <h1 id="settlement-history-error-heading">Your settlement history could not be loaded.</h1>
          <p>Check the ledger connection, then try this history again.</p>
          <Link className="text-link" href="/settlements">
            Retry the settlement history
          </Link>
        </section>
      </AppShell>
    );
  }
}

const REVERSED_EXPLANATION =
  "A moderator granted a closed PR dispute about this issue, so the credits this settlement moved were taken back.";

function statusLabel(status: SettlementStatus): string {
  if (status === "SETTLED") {
    return "Settled";
  }
  if (status === "UNCLAIMED") {
    return "Awaiting a claim";
  }
  if (status === "DONATED") {
    return "Donated";
  }
  return "Found · scored zero";
}

function statusClassName(status: SettlementStatus): string {
  return `settlement-status settlement-status-${status.toLowerCase()}`;
}

function statusExplanation(status: SettlementStatus): string {
  if (status === "SETTLED") {
    return "Settled from the issue owner's actual-catalog label, or from a moderator's correction, less one point for each distinct review round.";
  }
  if (status === "UNCLAIMED") {
    return "Priced and recorded. Before credits move, the contributor must sign in with the GitHub account, or link the GitLab identity, that did the work.";
  }
  if (status === "DONATED") {
    return "Priced and recorded, and given away: the contributor marked the claim /donate before the merge, so no credits moved.";
  }
  return "Found and scored zero: the merge was recorded, but the settled label or its rationale comment was missing or landed outside the evidence window, so no credits moved.";
}
