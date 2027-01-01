/** @vitest-environment jsdom */

import { render, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SettlementHistoryContent } from "@/app/settlements/page";
import { SelfWorkCalibrationList } from "@/components/calibration-panel";
import type { SettlementHistoryProjection } from "@/lib/dashboard/settlement-calibration";

const mergedAt = "2026-09-03T12:00:00.000Z";
const minute = 60_000;

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); });
afterEach(() => { vi.useRealTimers(); });

const closing = { repositoryName: "co-op/harbour", issueNumber: 8, issueTitle: "Chart the shoal" };
const settlement: SettlementHistoryProjection = {
  ...closing, id: "settlement-8", status: "UNSETTLED", issueUrl: "https://github.com/co-op/harbour/issues/8",
  credits: 0, reviewRounds: 0, balanceEffect: 0, reversed: false, claimedAt: null, neverClaimed: null, teamName: null, settledAt: mergedAt,
};

it.each<[string, () => ReactElement]>([
  ["Settlement history", () => <SettlementHistoryContent memberName="Ada" isModerator={false} settlements={[settlement]} />],
  ["Self-work calibrations", () => <SelfWorkCalibrationList calibrations={[{ ...closing, id: "calibration-8", openingComparisonPoints: 3, actualPoints: null, mergedAt }]} />],
])("does not give the final verdict in the %s while the sponsor can still settle the work", (name, page) => {
  /** What the list says about a merge without settled evidence, this long after the merge. */
  function verdictAfter(elapsed: number): string {
    vi.setSystemTime(Date.parse(mergedAt) + elapsed);
    const { unmount } = render(page());
    const verdict = within(screen.getByRole("list", { name })).getByRole("listitem").textContent;
    unmount();
    return verdict!;
  }
  const final = verdictAfter(16 * minute);

  expect(verdictAfter(60 * minute)).toBe(final);
  expect(verdictAfter(minute)).not.toBe(final);
  expect(verdictAfter(minute)).toContain("until 2026-09-03 12:15 UTC");
});
