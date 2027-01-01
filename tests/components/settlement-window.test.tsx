/** @vitest-environment jsdom */

import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SettlementHistoryContent } from "@/app/settlements/page";
import type { SettlementHistoryProjection } from "@/lib/dashboard/settlement-calibration";

const mergedAt = "2026-09-03T12:00:00.000Z";
const minute = 60_000;

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); });
afterEach(() => { vi.useRealTimers(); });

/** What the history says about a merge without settled evidence, this long after the merge. */
function verdictAfter(elapsed: number): string {
  vi.setSystemTime(Date.parse(mergedAt) + elapsed);
  const settlement: SettlementHistoryProjection = {
    id: "settlement-8", status: "UNSETTLED", repositoryName: "co-op/harbour", issueNumber: 8, issueTitle: "Chart the shoal",
    issueUrl: "https://github.com/co-op/harbour/issues/8", credits: 0, reviewRounds: 0, balanceEffect: 0, reversed: false, claimedAt: null, settledAt: mergedAt,
  };
  const { unmount } = render(<SettlementHistoryContent memberName="Ada" isModerator={false} settlements={[settlement]} />);
  const verdict = within(screen.getByRole("list", { name: "Settlement history" })).getByRole("listitem").textContent;
  unmount();
  return verdict!;
}

it("does not give the final zero verdict while the sponsor can still settle the work", () => {
  const final = verdictAfter(16 * minute);

  expect(verdictAfter(60 * minute)).toBe(final);
  expect(verdictAfter(minute)).not.toBe(final);
});
