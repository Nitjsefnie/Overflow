import Link from "next/link";
import { Pager } from "@/components/pager";
import type {
  CalibrationComparison,
  CalibrationSummary,
  RepositoryCalibrationEntry,
} from "@/lib/calibration/statistics";
import { SELF_WORK_CALIBRATION_HISTORY_LIMIT, type SelfWorkCalibrationProjection } from "@/lib/dashboard/settlement-calibration";
import { settleableUntil } from "@/lib/dashboard/unsettled-status";
import { formatUnsigned } from "@/lib/format-signed";
import { formatInstant } from "@/lib/format-instant";
import { plural } from "@/lib/plural";

type CalibrationPanelProps = {
  comparison: CalibrationComparison;
  byRepository?: readonly RepositoryCalibrationEntry[];
  sponsorsRepository?: boolean;
};

export function CalibrationPanel({ comparison, byRepository = [], sponsorsRepository = true }: CalibrationPanelProps) {
  const noSamples = comparison.selfWork.count === 0 && comparison.outsider.count === 0;
  return (
    <>
      <section className="page-heading" aria-labelledby="calibration-heading">
        <p className="eyebrow">Your ratings</p>
        <h1 id="calibration-heading">Calibration comparison</h1>
        <p>
          This page is about the issues you sponsor. It compares the points you expected when you offered an issue with
          the points you gave at the end, once for issues you closed yourself and once for issues that other people
          closed. If you rate other people&apos;s work lower than your own, the two numbers drift apart, and moderators
          look at that when they review an account.
        </p>
      </section>
      {/* No accessible name: a named section is a landmark region, and naming
          this one after the page heading gave two regions one name (alert 907).
          An unnamed section is not a landmark, so the page heading keeps the
          only "Calibration comparison" region. */}
      <section className="calibration-panel surface shadow-offset">
        {noSamples ? (
          <p className="empty-copy">
            {sponsorsRepository
              ? "None of your issues has settled yet, so there is nothing to compare."
              : "You sponsor no repository, so there is nothing to compare."}
          </p>
        ) : null}
        <div className="calibration-grid">
          <section aria-labelledby="self-work-heading">
            <h2 id="self-work-heading">{ownWork} · {comparison.selfWork.count} {plural(comparison.selfWork.count, "issue")}</h2>
            <CohortFigures summary={comparison.selfWork} />
          </section>
          <section aria-labelledby="outsider-heading">
            <h2 id="outsider-heading">{outsideWork} · {comparison.outsider.count} {plural(comparison.outsider.count, "issue")}</h2>
            <CohortFigures summary={comparison.outsider} />
          </section>
        </div>
        {!noSamples ? (
          <p className="calibration-scale-limitation">
            Where a repository&apos;s opening labels leave gaps, for example 1, 3, 5, 8, 10, even a fair rating can
            differ from the offer: an issue worth 4 can only be offered at 3 or 5. These figures do not separate that
            difference from a misjudgement.
          </p>
        ) : null}
        <p className="calibration-difference">{differencePhrase(comparison.differenceBetweenMeans)}</p>
        {byRepository.length === 0 ? null : (
          <section aria-labelledby="calibration-by-repository-heading">
            <h2 id="calibration-by-repository-heading">Calibration by repository</h2>
            {byRepository.map((entry) => (
              <RepositoryCalibration key={entry.githubRepositoryId} entry={entry} />
            ))}
          </section>
        )}
      </section>
    </>
  );
}

/**
 * One repository's comparison, on that repository's own opening scale.
 *
 * The figure above pools both registered repositories, which do not offer the
 * same scale, so the pooled mean averages two different measurements. This
 * section is what lets a member read each one separately.
 */
function RepositoryCalibration({ entry }: { entry: RepositoryCalibrationEntry }) {
  const { repositoryName, comparison } = entry;
  return (
    <section aria-label={`${repositoryName} calibration`}>
      <h3>{repositoryName}</h3>
      <div className="calibration-grid">
        <RepositoryCohort
          label={`${repositoryName}: ${ownWork}`}
          heading={ownWork}
          summary={comparison.selfWork}
        />
        <RepositoryCohort
          label={`${repositoryName}: ${outsideWork}`}
          heading={outsideWork}
          summary={comparison.outsider}
        />
      </div>
      <p className="calibration-difference">{differencePhrase(comparison.differenceBetweenMeans)}</p>
    </section>
  );
}

type RepositoryCohortProps = {
  label: string;
  heading: string;
  summary: CalibrationSummary;
};

/**
 * One cohort of one repository's comparison.
 *
 * A cohort with no pairs carries a mean of nought only because there is nothing
 * to average; printing that nought here would read as a measured perfect
 * calibration, so the absence is named instead.
 */
function RepositoryCohort({ label, heading, summary }: RepositoryCohortProps) {
  return (
    <section aria-label={label}>
      <h4>
        {heading} · {summary.count} {plural(summary.count, "issue")}
      </h4>
      <CohortFigures summary={summary} />
    </section>
  );
}

const ownWork = "Issues you closed yourself";
const outsideWork = "Issues other people closed";

function CohortFigures({ summary }: { summary: CalibrationSummary }) {
  return summary.count === 0 ? <p>None has settled yet</p> : (
    <>
      <p>On average {offerPhrase(summary.meanDelta)}</p>
      <p>Median: {offerPhrase(summary.medianDelta)}</p>
    </>
  );
}

function pointsPhrase(delta: number): string | null {
  const points = formatUnsigned(Math.abs(delta));
  return points === "0" ? null : `${points} ${points === "1" ? "point" : "points"}`;
}

/** A delta is the final points less the points of the opening label. */
function offerPhrase(delta: number): string {
  const points = pointsPhrase(delta);
  return points === null ? "the same as the offer" : `${points} ${delta < 0 ? "below" : "above"} the offer`;
}

/** The difference is the mean of the sponsor's own work less that of outside work. */
function differencePhrase(difference: number | null): string {
  if (difference === null) return "A difference needs at least one settled issue of each kind.";
  const points = pointsPhrase(difference);
  return points === null ? "Difference: none. Your own work and other people's are rated alike."
    : `Difference: your own work is rated ${points} ${difference < 0 ? "lower" : "higher"} than other people's.`;
}

type SelfWorkCalibrationListProps = {
  calibrations: readonly SelfWorkCalibrationProjection[];
  /** The resolved page the reader is on, 1-based. */
  page?: number;
};

/**
 * The closures the account was calibrated on, each linking to its proof.
 *
 * The comparison above is an aggregate, so a closure that recorded no actual
 * figure is invisible in it: it contributes no pair. Listing the closures
 * individually is what lets the sponsor find that one and correct it.
 */
export function SelfWorkCalibrationList({ calibrations, page = 1 }: SelfWorkCalibrationListProps) {
  if (calibrations.length === 0 && page === 1) {
    return (
      <section className="empty-state" aria-labelledby="no-self-work-calibrations-heading">
        <h2 id="no-self-work-calibrations-heading">No closure of your own has been calibrated yet.</h2>
        <p>A calibration is recorded when a merged pull request of yours closes an issue you sponsored.</p>
      </section>
    );
  }

  return (
    <section className="surface shadow-offset settlement-history-card" aria-labelledby="self-work-calibrations-heading">
      <h2 id="self-work-calibrations-heading">Closures calibrated against your own work</h2>
      <p>Closures with no actual figure come first, then the newest merge.</p>
      {calibrations.length === 0 ? <p className="mono-meta">There are no further closures.</p> : null}
      <ol className="settlement-history-list" aria-label="Self-work calibrations">
        {calibrations.map((calibration) => {
          const until = settleableUntil(calibration.mergedAt);
          return (
          <li key={calibration.id}>
            <article className="settlement-history-row">
              <p className="settlement-history-status">
                <span className="mono-meta">
                  {calibration.repositoryName} · {calibration.mergedAt === null ? "merge date unavailable" : formatInstant(calibration.mergedAt)}
                </span>
              </p>
              <p className="settlement-history-links">
                Issue #{calibration.issueNumber}: {calibration.issueTitle}
              </p>
              <p className="mono-meta">
                Opening comparison {calibration.openingComparisonPoints} · actual{" "}
                {calibration.actualPoints ?? (until === null ? "never recorded" : "not recorded yet")}
              </p>
              {calibration.actualPoints === null ? (
                <p className="settlement-history-note">
                  {until === null
                    ? "The settled evidence for this closure was rejected, so no actual figure was recorded. Open the proof to request a correction."
                    : `You can settle this closure until ${until}. Without the settled label and its rationale comment by then it gets no actual figure.`}
                </p>
              ) : null}
              <Link className="text-link" href={`/calibration/${calibration.id}`}>
                View proof for issue #{calibration.issueNumber}
              </Link>
            </article>
          </li>
          );
        })}
      </ol>
      <Pager
        label="Self-work calibration pages"
        path="/calibration"
        page={page}
        pageSize={SELF_WORK_CALIBRATION_HISTORY_LIMIT}
        rowCount={calibrations.length}
      />
    </section>
  );
}
