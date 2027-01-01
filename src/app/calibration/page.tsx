import type { Metadata } from "next";
import Link from "next/link";
import { AppShell } from "@/components/app-shell";
import { CalibrationPanel, SelfWorkCalibrationList } from "@/components/calibration-panel";
import { SELF_WORK_CALIBRATION_HISTORY_LIMIT, type SelfWorkCalibrationProjection } from "@/lib/dashboard/settlement-calibration";
import { isModeratorSession, requireMemberPageSession } from "@/lib/dashboard/session";
import { numericParam, type PageQuery } from "@/lib/page-query";
import { READ_FAILURE } from "@/lib/read-failure";

export const metadata: Metadata = { title: "Calibration" };

type CalibrationPageProps = {
  searchParams?: Promise<PageQuery>;
};

export default async function CalibrationPage({ searchParams }: CalibrationPageProps = {}) {
  const session = await requireMemberPageSession("/calibration", await searchParams);
  const query = searchParams === undefined ? {} : await searchParams;
  try {
    const { loadCalibrationCohorts, getCalibrationComparison, getCalibrationComparisonByRepository } =
      await import("@/lib/dashboard/settlement-calibration");
    const { sponsorsRepository } = await import("@/lib/dashboard/sponsored-repositories");
    // The breakdown shares the comparison's arm: it is the same measurement read
    // per repository, so a page that lost it would show a pooled mean over two
    // opening scales with nothing saying so. Both views derive from one cohort
    // selection, so the page reads each cohort once per request.
    const cohorts = await loadCalibrationCohorts(session.user.id);
    const comparison = getCalibrationComparison(cohorts);
    const byRepository = getCalibrationComparisonByRepository(cohorts);
    const sponsors = await sponsorsRepository(session.user.id);
    const { resolveIssuesBoardPage } = await import("@/lib/dashboard/eligible-issues");
    const { page } = resolveIssuesBoardPage(numericParam(query.page), SELF_WORK_CALIBRATION_HISTORY_LIMIT);
    const calibrations = await listCalibrations(session.user.id, page);
    return (
      <AppShell memberName={session.user.name} isModerator={isModeratorSession(session)}>
        <CalibrationPanel comparison={comparison} byRepository={byRepository} sponsorsRepository={sponsors} />
        {calibrations === null ? (
          <p className="mono-meta">Your calibrated closures could not be loaded.</p>
        ) : (
          <SelfWorkCalibrationList calibrations={calibrations} page={page} />
        )}
      </AppShell>
    );
  } catch {
    return (
      <AppShell memberName={session.user.name} isModerator={isModeratorSession(session)}>
        <section className="empty-state" aria-labelledby="calibration-error-heading">
          <h1 id="calibration-error-heading">Calibration samples could not be loaded.</h1>
          <p>{READ_FAILURE}</p>
          <Link className="text-link" href="/calibration">
            Retry calibration
          </Link>
        </section>
      </AppShell>
    );
  }
}

/**
 * The closures this account was calibrated on, or null when they could not be
 * read.
 *
 * A failure here loses the list, not the comparison above it: the aggregate is
 * what the page is for, and it is already in hand by the time this runs.
 */
async function listCalibrations(accountId: string, page: number): Promise<SelfWorkCalibrationProjection[] | null> {
  try {
    const { listSelfWorkCalibrations } = await import("@/lib/dashboard/settlement-calibration");
    return await listSelfWorkCalibrations(accountId, { page });
  } catch {
    return null;
  }
}
