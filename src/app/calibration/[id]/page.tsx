import type { Metadata } from "next";
import Link from "next/link";
import { AppShell } from "@/components/app-shell";
import { SettlementCorrections } from "@/components/settlement-corrections";
import { isModeratorSession, requireMemberPageSession } from "@/lib/dashboard/session";
import { settleableUntil } from "@/lib/dashboard/unsettled-status";
import { formatInstant } from "@/lib/format-instant";
import type { SettlementOverrideRequest } from "@/lib/overrides/service";
import { UNLABELLED_POINTS } from "@/lib/overrides/unlabelled-points";
import { stripNamePrefix } from "@/lib/strip-name-prefix";
import { READ_FAILURE } from "@/lib/read-failure";

export const metadata: Metadata = { title: "Calibration proof" };

type CalibrationProofPageProps = {
  params: Promise<{ id: string }>;
};

/**
 * The proof behind a closure the sponsor was calibrated on, and their recourse
 * against it.
 *
 * A sponsor who closes their own issue is both parties, so the fold records a
 * calibration instead of a settlement and no credits move. Nothing else on the
 * product shows that row, so this page is the one way the account entitled to
 * correct it reaches it.
 */
export default async function CalibrationProofPage({ params }: CalibrationProofPageProps) {
  const session = await requireMemberPageSession(`/calibration/${encodeURIComponent((await params).id)}`);
  const { id } = await params;
  try {
    const { getSelfWorkCalibrationProof } = await import("@/lib/dashboard/settlement-calibration");
    const calibration = await getSelfWorkCalibrationProof(session.user.id, id);
    if (calibration === null) {
      return (
        <AppShell memberName={session.user.name} isModerator={isModeratorSession(session)}>
          <section className="empty-state" aria-labelledby="calibration-proof-not-found-heading">
            <h1 id="calibration-proof-not-found-heading">Calibration proof is not available.</h1>
            <p>Return to your calibration and choose a closure your own account was calibrated on.</p>
            <Link className="text-link" href="/calibration">
              Return to the calibration comparison
            </Link>
          </section>
        </AppShell>
      );
    }
    const corrections = await listCorrections(session.user.id, calibration.id);
    const until = settleableUntil(calibration.mergedAt);
    return (
      <AppShell memberName={session.user.name} isModerator={isModeratorSession(session)}>
        <article className="proof-card surface shadow-offset" aria-labelledby="calibration-proof-heading">
          <p className="eyebrow">Self-work calibration proof</p>
          <h1 id="calibration-proof-heading">{calibration.repositoryName} calibration</h1>
          <dl className="proof-grid">
            <div>
              <dt>Issue</dt>
              <dd>
                <a href={calibration.issueUrl}>
                  #{calibration.issueNumber} {calibration.issueTitle}
                </a>
              </dd>
            </div>
            <div>
              <dt>Pull request</dt>
              <dd>
                <a href={calibration.pullRequestUrl}>
                  #{calibration.pullRequestNumber} {calibration.pullRequestTitle}
                </a>
              </dd>
            </div>
            <div>
              <dt>{calibration.openingName ?? "Opening comparison"}</dt>
              <dd>{stripNamePrefix(calibration.openingLabel ?? "Unknown label", calibration.openingName)} · {calibration.openingComparisonPoints}</dd>
            </div>
            <div>
              <dt>{calibration.actualName ?? "Actual difficulty"}</dt>
              <dd>
                {calibration.actualPoints === null
                  ? until === null ? "Never recorded" : "Not recorded yet"
                  : `${stripNamePrefix(calibration.actualLabel ?? UNLABELLED_POINTS, calibration.actualName)} · ${calibration.actualPoints}`}
              </dd>
            </div>
            <div>
              <dt>Merged</dt>
              <dd>{calibration.mergedAt != null ? formatInstant(calibration.mergedAt) : "Unavailable"}</dd>
            </div>
            <div>
              <dt>Merge commit</dt>
              <dd><code>{calibration.mergeCommitOid ?? "Unavailable"}</code></dd>
            </div>
          </dl>
          <p className="proof-fingerprint">
            You closed this issue yourself, so the fold recorded a calibration and no credits moved. The figures
            above are the pair your calibration comparison is drawn from.
          </p>
          {calibration.actualPoints === null ? (
            <p className="proof-fingerprint">
              {until === null
                ? "The settled evidence for this closure was rejected, so no actual figure was ever recorded and this closure is missing from your comparison. A moderator can record one on a correction request."
                : `You can settle this closure until ${until}. Without the settled label and its rationale comment by then it gets no actual figure and stays missing from your comparison.`}
            </p>
          ) : null}
          <p className="proof-fingerprint">
            GitHub closing-link proof <code>{calibration.proofSha256 ?? "Unavailable"}</code>
          </p>
        </article>
        <SettlementCorrections
          target={{ kind: "calibration", calibrationId: calibration.id }}
          requests={corrections}
        />
      </AppShell>
    );
  } catch {
    return (
      <AppShell memberName={session.user.name} isModerator={isModeratorSession(session)}>
        <section className="empty-state" aria-labelledby="calibration-proof-error-heading">
          <h1 id="calibration-proof-error-heading">Calibration proof could not be loaded.</h1>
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
 * The correction requests already raised against this calibration.
 *
 * Null means the correction history could not be read. The page still renders
 * its proof and names the history failure in the corrections section.
 */
async function listCorrections(
  viewerId: string,
  calibrationId: string,
): Promise<SettlementOverrideRequest[] | null> {
  try {
    const { PostgresSettlementOverrideStore } = await import("@/lib/overrides/postgres-store");
    const { SettlementOverrideService } = await import("@/lib/overrides/service");
    const service = new SettlementOverrideService(new PostgresSettlementOverrideStore());
    return await service.listRequestsForCalibration({ id: viewerId }, calibrationId);
  } catch {
    return null;
  }
}
