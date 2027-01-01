import type { Metadata } from "next";
import Link from "next/link";
import { AppShell } from "@/components/app-shell";
import { SettlementCorrections } from "@/components/settlement-corrections";
import { isModeratorSession, requireMemberPageSession } from "@/lib/dashboard/session";
import { creditsTerm, settlementStatusLabel, signInExplanation, teamExplanation, waitingExplanation } from "@/lib/dashboard/labels";
import { unsettledStatus } from "@/lib/dashboard/unsettled-status";
import { formatSigned } from "@/lib/format-signed";
import { stripNamePrefix } from "@/lib/strip-name-prefix";
import type { SettlementOverrideRequest } from "@/lib/overrides/service";
import { UNLABELLED_POINTS } from "@/lib/overrides/unlabelled-points";
import { READ_FAILURE } from "@/lib/read-failure";

export const metadata: Metadata = { title: "Settlement proof" };

type SettlementPageProps = {
  params: Promise<{ id: string }>;
};

export default async function SettlementPage({ params }: SettlementPageProps) {
  const session = await requireMemberPageSession(`/settlements/${encodeURIComponent((await params).id)}`);
  const { id } = await params;
  try {
    const { getSettlementProof } = await import("@/lib/dashboard/settlement-calibration");
    const settlement = await getSettlementProof(session.user.id, id);
    if (settlement === null) {
      return (
        <AppShell memberName={session.user.name} isModerator={isModeratorSession(session)}>
          <section className="empty-state" aria-labelledby="proof-not-found-heading">
            <h1 id="proof-not-found-heading">Settlement proof is not available.</h1>
            <p>Return to your dashboard and choose a settlement that belongs to your account.</p>
            <Link className="text-link" href="/dashboard">
              Return to the dashboard
            </Link>
          </section>
        </AppShell>
      );
    }
    const mayCorrect = settlement.viewerCanRequestCorrection !== false;
    const corrections = mayCorrect ? await listCorrections(session.user.id, settlement.id) : null;
    const unsettled = settlement.status === "UNSETTLED" ? unsettledStatus(settlement.settledAt) : null;
    const explanation = unsettled?.explanation
      ?? (settlement.status === "UNCLAIMED" ? waitingExplanation(settlement) : signInExplanation(settlement));
    const teamWork = teamExplanation(settlement);
    const unlabelled = settlement.settledPoints === null ? unsettled?.label ?? "Awaiting settlement" : UNLABELLED_POINTS;
    return (
      <AppShell memberName={session.user.name} isModerator={isModeratorSession(session)}>
        <article className="proof-card surface shadow-offset" aria-labelledby="settlement-proof-heading">
          <p className="eyebrow">Settlement proof · {settlementStatusLabel(settlement)}</p>
          <h1 id="settlement-proof-heading">{settlement.repositoryName} settlement</h1>
          <dl className="proof-grid">
            <div>
              <dt>Issue</dt>
              <dd>
                <a href={settlement.issueUrl}>
                  #{settlement.issueNumber} {settlement.issueTitle}
                </a>
              </dd>
            </div>
            <div>
              <dt>Pull request</dt>
              <dd>
                <a href={settlement.pullRequestUrl}>
                  #{settlement.pullRequestNumber} {settlement.pullRequestTitle}
                </a>
              </dd>
            </div>
            <div>
              <dt>{settlement.openingName ?? "Opening comparison"}</dt>
              <dd>{stripNamePrefix(settlement.openingLabel ?? "Unknown label", settlement.openingName)} · {settlement.openingComparisonPoints}</dd>
            </div>
            <div>
              <dt>{settlement.actualName ?? "Settled points"}</dt>
              <dd>{stripNamePrefix(settlement.settledLabel ?? unlabelled, settlement.actualName)}{settlement.settledPoints === null ? null : ` · ${settlement.settledPoints}`}</dd>
            </div>
            <div>
              <dt>Review deduction</dt>
              <dd>{settlement.reviewRounds}</dd>
            </div>
            <div>
              <dt>{creditsTerm(settlement)}</dt>
              <dd>{settlement.credits}</dd>
            </div>
            <div>
              <dt>Your signed balance effect</dt>
              <dd>{settlement.balanceEffect === undefined ? "Unavailable" : formatSigned(settlement.balanceEffect)}{settlement.reversed ? " · reversed by a granted closed PR dispute" : null}</dd>
            </div>
            <div>
              <dt>Merge commit</dt>
              <dd><code>{settlement.mergeCommitOid ?? "Unavailable"}</code></dd>
            </div>
          </dl>
          {teamWork === null ? null : <p>{teamWork}</p>}
          {explanation === null ? null : <p>{explanation}</p>}
          {settlement.settledLabel === null && settlement.settledPoints !== null ? (
            <p className="proof-fingerprint">
              A moderator granted a correction that set this figure, so the issue records no settled label for it.
            </p>
          ) : settlement.settledLabelEventId !== undefined ? (
            <p className="proof-fingerprint">
              Issue-owned settlement evidence <code>{settlement.settledLabelEventId ?? "unsettled"}</code>
              {settlement.settledRationaleCommentId === undefined ? null : <> · rationale <code>{settlement.settledRationaleCommentId ?? "unsettled"}</code></>}
            </p>
          ) : null}
          <p className="proof-fingerprint">
            GitHub closing-link proof <code>{settlement.proofSha256}</code>
          </p>
        </article>
        {mayCorrect ? <SettlementCorrections target={{ kind: "settlement", settlementId: settlement.id }} requests={corrections} /> : null}
      </AppShell>
    );
  } catch {
    return (
      <AppShell memberName={session.user.name} isModerator={isModeratorSession(session)}>
        <section className="empty-state" aria-labelledby="proof-error-heading">
          <h1 id="proof-error-heading">Settlement proof could not be loaded.</h1>
          <p>{READ_FAILURE}</p>
          <Link className="text-link" href="/dashboard">
            Return to the dashboard
          </Link>
        </section>
      </AppShell>
    );
  }
}

/**
 * The correction requests already raised against this settlement.
 *
 * Null means the correction history could not be read. The page still renders
 * its proof and names the history failure in the corrections section.
 */
async function listCorrections(
  viewerId: string,
  settlementId: string,
): Promise<SettlementOverrideRequest[] | null> {
  try {
    const { PostgresSettlementOverrideStore } = await import("@/lib/overrides/postgres-store");
    const { SettlementOverrideService } = await import("@/lib/overrides/service");
    const service = new SettlementOverrideService(new PostgresSettlementOverrideStore());
    return await service.listRequestsForSettlement({ id: viewerId }, settlementId);
  } catch {
    return null;
  }
}
