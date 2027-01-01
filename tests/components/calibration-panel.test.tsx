/** @vitest-environment jsdom */

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterAll, describe, expect, it, vi } from "vitest";
import CalibrationProofPage from "@/app/calibration/[id]/page";
import CalibrationPage from "@/app/calibration/page";
import { CalibrationPanel, SelfWorkCalibrationList } from "@/components/calibration-panel";
import { SettlementOverrideQueue } from "@/components/settlement-override-queue";
import type { RepositoryCalibrationEntry } from "@/lib/calibration/statistics";
import { SELF_WORK_CALIBRATION_HISTORY_LIMIT, type SelfWorkCalibrationProjection } from "@/lib/dashboard/settlement-calibration";
import { formatSigned } from "@/lib/format-signed";
import { UNLABELLED_POINTS } from "@/lib/overrides/unlabelled-points";
// Undeclared under pnpm strict mode, so the import names the locked store
// path: it fails loudly on a dependency change and never silently falls back
// to a hand-rolled name algorithm. This is the same computation the role
// queries' `name` option applies.
import { computeAccessibleName } from "../../node_modules/.pnpm/dom-accessibility-api@0.5.16/node_modules/dom-accessibility-api";

// Rebind cached consumers to this file's mocks when workers are shared.
vi.hoisted(() => { vi.resetModules(); });
afterAll(() => { vi.resetModules(); });

const { redirect, refresh, sql } = vi.hoisted(() => ({ redirect: vi.fn(), refresh: vi.fn(), sql: vi.fn() }));

vi.mock("next/navigation", () => ({ redirect, useRouter: () => ({ refresh }) }));
vi.mock("@/lib/db/client", () => ({ getSql: () => sql }));
vi.mock("@/lib/dashboard/session", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/dashboard/session")>(),
  requireMemberPageSession: async () => ({
    user: { id: "sponsor-1", role: "MEMBER", name: "Sponsor" },
  }),
}));

const proof = "a".repeat(64);

/** The calibration row the sponsor owns, with a distinct number per source. */
const calibrationRow = {
  id: "calibration-1",
  repository_name: "co-op/harbour",
  opening_name: "Offer band",
  actual_name: "Delivered band",
  issue_number: 17,
  issue_title: "Repair the tide gate",
  issue_url: "https://github.com/co-op/harbour/issues/17",
  opening_label: "shoal",
  actual_label: "landed/4",
  pull_request_number: 18,
  pull_request_title: "Repair the gate myself",
  pull_request_url: "https://github.com/co-op/harbour/pull/18",
  merge_commit_oid: "0123456789abcdef0123456789abcdef01234567",
  merged_at: "2026-09-05T11:00:00.000Z",
  proof_sha256: proof,
  opening_comparison_points: 7,
  actual_points: 4,
};

/**
 * The value beside a term in the proof grid.
 *
 * Read from that one node rather than from the whole card: an assertion over
 * the card's text passes on a digit anywhere in it, including the merge SHA and
 * the merge timestamp, so a wrong figure would go unnoticed.
 */
function proofValue(term: string): string {
  const value = screen.getByText(term).nextElementSibling;
  if (value === null) {
    throw new Error(`The proof grid carries no value beside “${term}”.`);
  }
  return value.textContent ?? "";
}

/** Answers the calibration proof query, and whatever the corrections list does next. */
function respondWith(options: { calibration?: unknown[]; corrections?: unknown[] | Error } = {}) {
  sql.mockImplementation(async (strings: TemplateStringsArray) => {
    const text = strings.join("?");
    if (text.includes("from settlement_override_requests")) {
      if (options.corrections instanceof Error) {
        throw options.corrections;
      }
      return options.corrections ?? [];
    }
    if (text.includes("from self_work_calibrations")) {
      return options.calibration ?? [calibrationRow];
    }
    throw new Error(`Unexpected query: ${text}`);
  });
}

const calibrationParams = { params: Promise.resolve({ id: "calibration-1" }) };

describe("calibration comparison", () => {
  it("compares self-work samples against outsider settlements", () => {
    render(
      <CalibrationPanel
        comparison={{
          selfWork: { count: 12, meanDelta: -0.5, medianDelta: -1 },
          outsider: { count: 14, meanDelta: 1, medianDelta: 1 },
          differenceBetweenMeans: -1.5,
        }}
      />,
    );

    expect(screen.getByRole("heading", { name: "Calibration comparison" })).toBeVisible();
    expect(screen.getByText("Issues you closed yourself · 12 issues")).toBeVisible();
    expect(screen.getByText("Issues other people closed · 14 issues")).toBeVisible();
    expect(screen.getByText("On average 0.5 points below the offer")).toBeVisible();
    expect(screen.getByText("Difference: your own work is rated 1.5 points lower than other people's.")).toBeVisible();
    expect(screen.queryByText(/churn/i)).not.toBeInTheDocument();
  });

  // Every other page introduces itself with the eyebrow and heading in a
  // page-heading section on the page background, above the cards. The heading
  // inside the bordered card read as a different kind of page.
  it("introduces the page above the card, with the card as a following sibling", () => {
    render(
      <CalibrationPanel
        comparison={{
          selfWork: { count: 0, meanDelta: 0, medianDelta: 0 },
          outsider: { count: 0, meanDelta: 0, medianDelta: 0 },
          differenceBetweenMeans: null,
        }}
      />,
    );

    const heading = screen.getByRole("heading", { name: "Calibration comparison", level: 1 });
    const headingSection = heading.closest("section");
    expect(headingSection).toHaveClass("page-heading");
    expect(within(headingSection!).getByText("Your ratings")).toBeVisible();

    const card = headingSection!.nextElementSibling;
    expect(card).not.toBeNull();
    expect(card).toHaveClass("calibration-panel");
    expect(within(card as HTMLElement).queryByRole("heading", { name: "Calibration comparison", level: 1 })).toBeNull();
    expect(within(card as HTMLElement).queryByText("Your ratings")).toBeNull();
  });

  // Two landmark regions carrying one accessible name read as one region
  // twice: a screen reader's region list cannot distinguish them (axe's
  // landmark-unique rule). The names are computed the way
  // the role queries compute them and compared as a set, so a rename of any
  // one region stays green while a shared name fails.
  it("gives every landmark region a distinct accessible name", () => {
    render(
      <CalibrationPanel
        comparison={{
          selfWork: { count: 12, meanDelta: -0.5, medianDelta: -1 },
          outsider: { count: 14, meanDelta: 1, medianDelta: 1 },
          differenceBetweenMeans: -1.5,
        }}
      />,
    );

    const names = screen.getAllByRole("region").map((region) => computeAccessibleName(region));
    expect(new Set(names).size).toBe(names.length);
  });

  it("renders no difference-between-means figure when only the self-work sample has pairs", () => {
    render(
      <CalibrationPanel
        comparison={{
          selfWork: { count: 2, meanDelta: 3.5, medianDelta: 3.5 },
          outsider: { count: 0, meanDelta: 0, medianDelta: 0 },
          differenceBetweenMeans: null,
        }}
      />,
    );

    expect(screen.getByText("Issues you closed yourself · 2 issues")).toBeVisible();
    expect(screen.getByText("Issues other people closed · 0 issues")).toBeVisible();
    expect(screen.queryByText(/^Difference:/)).not.toBeInTheDocument();
  });

  // A zero-pair pooled cohort has no mean either: printing the fabricated
  // nought beneath a heading counting zero pairs reads as a measured perfect
  // calibration, so the absence is named there too.
  it.each([
    ["selfWork", "Issues you closed yourself · 0 issues"],
    ["outsider", "Issues other people closed · 0 issues"],
  ] as const)("names an empty pooled %s cohort as absent rather than as a delta of nought", (empty, name) => {
    const comparison = {
      selfWork: { count: 12, meanDelta: -0.5, medianDelta: -1 },
      outsider: { count: 14, meanDelta: 1, medianDelta: 1 },
      differenceBetweenMeans: null,
      [empty]: { count: 0, meanDelta: 0, medianDelta: 0 },
    };
    render(<CalibrationPanel comparison={comparison} />);

    const cohort = within(screen.getByRole("region", { name }));
    expect(cohort.getByText("None has settled yet")).toBeVisible();
    expect(cohort.queryByText(/On average/)).toBeNull();
    expect(cohort.queryByText(/Median:/)).toBeNull();
  });

  it.each([
    [-1, "On average 1 point below the offer", "your own work is rated 1 point lower"],
    [2, "On average 2 points above the offer", "your own work is rated 2 points higher"],
    [-0.004, "On average the same as the offer", "none"],
  ])("words a delta of %s by its direction and size", (delta, mean, difference) => {
    const summary = { count: 1, meanDelta: delta, medianDelta: 0 };
    render(<CalibrationPanel comparison={{ selfWork: summary, outsider: { ...summary, meanDelta: 0 }, differenceBetweenMeans: delta }} />);

    expect(within(screen.getByRole("region", { name: /closed yourself/ })).getByText(mean)).toBeVisible();
    expect(screen.getByText((text) => text.startsWith(`Difference: ${difference}`))).toBeVisible();
  });

  it("tells a member without a repository that the page does not concern them yet", () => {
    const empty = { count: 0, meanDelta: 0, medianDelta: 0 };
    render(<CalibrationPanel comparison={{ selfWork: empty, outsider: empty, differenceBetweenMeans: null }} sponsorsRepository={false} />);

    expect(screen.getByText("You sponsor no repository, so there is nothing to compare.")).toBeVisible();
  });

  it("renders each panel's median delta through the shared formatter", () => {
    render(
      <CalibrationPanel
        comparison={{
          selfWork: { count: 7, meanDelta: -0.5, medianDelta: -1.3333333333333333 },
          outsider: { count: 9, meanDelta: 2.5, medianDelta: 1.2676 },
          differenceBetweenMeans: -3,
        }}
      />,
    );

    expect(screen.getByText("Median: 1.33 points below the offer")).toBeVisible();
    expect(screen.getByText("Median: 1.27 points above the offer")).toBeVisible();
  });

  it("reads each sample's pair count with the plural its count takes", () => {
    render(
      <CalibrationPanel
        comparison={{
          selfWork: { count: 1, meanDelta: 0, medianDelta: 0 },
          outsider: { count: 1, meanDelta: 1, medianDelta: 1 },
          differenceBetweenMeans: 1,
        }}
      />,
    );

    expect(screen.queryByText("Issues you closed yourself · 1 issues")).toBeNull();
    expect(screen.getByText("Issues you closed yourself · 1 issue")).toBeVisible();
    expect(screen.queryByText("Issues other people closed · 1 issues")).toBeNull();
    expect(screen.getByText("Issues other people closed · 1 issue")).toBeVisible();

    cleanup();
    render(
      <CalibrationPanel
        comparison={{
          selfWork: { count: 2, meanDelta: 0, medianDelta: 0 },
          outsider: { count: 2, meanDelta: 1, medianDelta: 1 },
          differenceBetweenMeans: 1,
        }}
      />,
    );
    expect(screen.getByText("Issues you closed yourself · 2 issues")).toBeVisible();
    expect(screen.getByText("Issues other people closed · 2 issues")).toBeVisible();
  });

  it("names the next action when no paired samples exist", () => {
    render(
      <CalibrationPanel
        comparison={{
          selfWork: { count: 0, meanDelta: 0, medianDelta: 0 },
          outsider: { count: 0, meanDelta: 0, medianDelta: 0 },
          differenceBetweenMeans: null,
        }}
      />,
    );

    expect(screen.getByText("None of your issues has settled yet, so there is nothing to compare.")).toBeVisible();
    expect(screen.queryByText(/^Difference:/)).not.toBeInTheDocument();
  });

  // The statement qualifies every delta figure the panel prints, so its
  // presence is read structurally, through its class: a prose match would fail
  // on a faithful rewording and pass on a placement change.
  it("states the opening-scale limitation wherever a delta figure renders", () => {
    const { container } = render(
      <CalibrationPanel
        comparison={{
          selfWork: { count: 0, meanDelta: 0, medianDelta: 0 },
          outsider: { count: 14, meanDelta: 1, medianDelta: 1 },
          differenceBetweenMeans: null,
        }}
      />,
    );

    const limitation = container.querySelector(".calibration-scale-limitation");
    expect(limitation).not.toBeNull();
    expect(limitation).toBeVisible();
    // A statement that renders but carries no words still satisfies the class
    // query, so the element must hold text of its own — read as length, never
    // as wording.
    expect((limitation?.textContent ?? "").trim().length).toBeGreaterThan(0);
  });

  it("states no limitation in the no-samples state, where no delta figure renders", () => {
    const { container } = render(
      <CalibrationPanel
        comparison={{
          selfWork: { count: 0, meanDelta: 0, medianDelta: 0 },
          outsider: { count: 0, meanDelta: 0, medianDelta: 0 },
          differenceBetweenMeans: null,
        }}
      />,
    );

    expect(container.querySelector(".calibration-scale-limitation")).toBeNull();
  });
});

describe("formatSigned", () => {
  it.each([
    { value: 1.2676, expected: "+1.27" },
    { value: -0.5, expected: "−0.5" },
    { value: -0.5714285714285714, expected: "−0.57" },
    { value: 0, expected: "0" },
    { value: 4, expected: "+4" },
    { value: -4, expected: "−4" },
    { value: -0.004, expected: "0" },
    { value: 2.675, expected: "+2.68" },
  ])("formats $value as $expected", ({ value, expected }) => {
    expect(formatSigned(value)).toBe(expected);
  });

  it("renders a negative whose magnitude rounds to zero as a bare zero", () => {
    expect(formatSigned(-0.004)).toBe("0");
    expect(formatSigned(-0.004)).not.toContain("−");
  });
});

describe("calibration comparison per repository", () => {
  // The two registered repositories do not share an opening scale, so the
  // pooled figure above mixes two measurements. Each entry is read through its
  // own labelled region: an assertion over the whole panel would pass on a
  // figure rendered under the wrong repository.
  const byRepository: RepositoryCalibrationEntry[] = [
    {
      githubRepositoryId: 2,
      repositoryName: "co-op/harbour",
      comparison: {
        selfWork: { count: 2, meanDelta: -0.5, medianDelta: -1 },
        outsider: { count: 3, meanDelta: 1, medianDelta: 1 },
        differenceBetweenMeans: -1.5,
      },
    },
    {
      githubRepositoryId: 7,
      repositoryName: "co-op/lighthouse",
      comparison: {
        selfWork: { count: 1, meanDelta: 4, medianDelta: 4 },
        outsider: { count: 0, meanDelta: 0, medianDelta: 0 },
        differenceBetweenMeans: null,
      },
    },
  ];

  const pooled = {
    selfWork: { count: 3, meanDelta: 1, medianDelta: 1 },
    outsider: { count: 3, meanDelta: 1, medianDelta: 1 },
    differenceBetweenMeans: 0,
  } as const;

  function renderBreakdown(entries: readonly RepositoryCalibrationEntry[] = byRepository) {
    render(<CalibrationPanel comparison={pooled} byRepository={entries} />);
  }

  it("gives every repository its own labelled region, in the order the query returned", () => {
    renderBreakdown();

    expect(screen.getByRole("heading", { name: "Calibration by repository" })).toBeVisible();
    expect(
      screen.getAllByRole("region", { name: /calibration$/ }).map((region) => region.getAttribute("aria-label")),
    ).toEqual(["co-op/harbour calibration", "co-op/lighthouse calibration"]);
    expect(screen.getByRole("heading", { name: "co-op/harbour" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "co-op/lighthouse" })).toBeVisible();
  });

  it("reads each cohort's count, mean and median inside that repository's region", () => {
    renderBreakdown();

    const harbour = within(screen.getByRole("region", { name: "co-op/harbour calibration" }));
    const selfWork = within(harbour.getByRole("region", { name: "co-op/harbour: Issues you closed yourself" }));
    expect(selfWork.getByRole("heading", { name: "Issues you closed yourself · 2 issues" })).toBeVisible();
    expect(selfWork.getByText("On average 0.5 points below the offer")).toBeVisible();
    expect(selfWork.getByText("Median: 1 point below the offer")).toBeVisible();

    const outsider = within(harbour.getByRole("region", { name: "co-op/harbour: Issues other people closed" }));
    expect(outsider.getByRole("heading", { name: "Issues other people closed · 3 issues" })).toBeVisible();
    expect(outsider.getByText("On average 1 point above the offer")).toBeVisible();
    expect(outsider.getByText("Median: 1 point above the offer")).toBeVisible();

    expect(harbour.getByText("Difference: your own work is rated 1.5 points lower than other people's.")).toBeVisible();
  });

  // A zero-pair cohort has no mean: printing “Mean delta 0” there reads as a
  // measured figure of nought rather than as an absent measurement.
  it("names an empty cohort as absent rather than as a delta of nought", () => {
    renderBreakdown();

    const lighthouse = within(screen.getByRole("region", { name: "co-op/lighthouse calibration" }));
    const outsider = within(
      lighthouse.getByRole("region", { name: "co-op/lighthouse: Issues other people closed" }),
    );
    expect(outsider.getByText("None has settled yet")).toBeVisible();
    expect(outsider.queryByText(/On average/)).toBeNull();
    expect(outsider.queryByText(/Median:/)).toBeNull();

    const selfWork = within(lighthouse.getByRole("region", { name: "co-op/lighthouse: Issues you closed yourself" }));
    expect(selfWork.getByText("On average 4 points above the offer")).toBeVisible();
    expect(selfWork.queryByText(/None has settled yet/)).toBeNull();
  });

  it("names an empty self-work cohort as absent too", () => {
    renderBreakdown([
      {
        githubRepositoryId: 7,
        repositoryName: "co-op/lighthouse",
        comparison: {
          selfWork: { count: 0, meanDelta: 0, medianDelta: 0 },
          outsider: { count: 2, meanDelta: 1, medianDelta: 1 },
          differenceBetweenMeans: null,
        },
      },
    ]);

    const selfWork = within(
      screen.getByRole("region", { name: "co-op/lighthouse: Issues you closed yourself" }),
    );
    expect(selfWork.getByText("None has settled yet")).toBeVisible();
    expect(selfWork.queryByText(/On average/)).toBeNull();
    expect(selfWork.queryByText(/Median:/)).toBeNull();
  });

  it("refuses a difference between means for a repository with an empty cohort, in the pooled section's words", () => {
    renderBreakdown();

    const lighthouse = within(screen.getByRole("region", { name: "co-op/lighthouse calibration" }));
    expect(
      lighthouse.getByText(/^A difference needs/),
    ).toBeVisible();
    expect(lighthouse.queryByText(/^Difference:/)).toBeNull();
  });

  it("renders no breakdown at all when no repository has a pair", () => {
    renderBreakdown([]);

    expect(screen.queryByRole("heading", { name: "Calibration by repository" })).toBeNull();
    expect(screen.queryByRole("region", { name: /calibration$/ })).toBeNull();
  });

  it("leaves the pooled section reading its own figures beside the breakdown", () => {
    renderBreakdown();

    expect(screen.getByText("Issues you closed yourself · 3 issues")).toBeVisible();
    expect(screen.getByText(/^Difference: none/)).toBeVisible();
  });
});

describe("self-work calibration proof page", () => {
  it("shows the sponsor's own evidence and offers the calibration correction", async () => {
    respondWith();

    render(await CalibrationProofPage(calibrationParams));

    expect(screen.getByRole("heading", { name: "co-op/harbour calibration", level: 1 })).toBeVisible();
    expect(screen.getByRole("link", { name: "#" + "17 Repair the tide gate" })).toHaveAttribute(
      "href",
      "https://github.com/co-op/harbour/issues/17",
    );
    expect(screen.getByRole("link", { name: "#" + "18 Repair the gate myself" })).toHaveAttribute(
      "href",
      "https://github.com/co-op/harbour/pull/18",
    );
    expect(proofValue("Offer band")).toBe("shoal · 7");
    expect(proofValue("Delivered band")).toBe("landed/4 · 4");
    expect(proofValue("Merged")).toBe("2026-09-05 11:00 UTC");
    expect(proofValue("Merge commit")).toBe("0123456789abcdef0123456789abcdef01234567");
    expect(within(screen.getByText(/GitHub closing-link proof/)).getByText(proof)).toBeVisible();
    expect(screen.getByText(/no credits moved/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Report this calibration as incorrect" })).toBeVisible();
  });

  // A perception-based catalog stores its labels as "<name>: <value>", so a
  // value cell beneath a name-carrying term printed the name twice — once in
  // the term, once at the head of the value. The value is read beside its own
  // term, never off the whole card, where the term itself would satisfy the
  // "not contains" assertion.
  it("drops a data-carried catalog name from both proof cells' values", async () => {
    respondWith({
      calibration: [{
        ...calibrationRow,
        opening_name: "perceived difficulty",
        actual_name: "difficulty experienced",
        opening_label: "perceived difficulty: 3",
        actual_label: "difficulty experienced: 4",
      }],
    });

    render(await CalibrationProofPage(calibrationParams));

    const opening = proofValue("perceived difficulty");
    expect(opening).toBe("3 · 7");
    expect(opening).not.toContain("perceived difficulty");

    const actual = proofValue("difficulty experienced");
    expect(actual).toBe("4 · 4");
    expect(actual).not.toContain("difficulty experienced");
  });

  // The fallback terms are the page's words, not catalog data: a label that
  // merely repeats one of them carries the catalog's own text and must survive
  // whole rather than be stripped by the term the page invented.
  it("leaves a label whole when only the fallback term would name its prefix", async () => {
    respondWith({
      calibration: [{
        ...calibrationRow,
        opening_name: undefined,
        actual_name: undefined,
        opening_label: "Opening comparison: 3",
        actual_label: "Actual difficulty: 4",
        opening_comparison_points: 3,
        actual_points: 4,
      }],
    });

    render(await CalibrationProofPage(calibrationParams));

    expect(proofValue("Opening comparison")).toBe("Opening comparison: 3 · 3");
    expect(proofValue("Actual difficulty")).toBe("Actual difficulty: 4 · 4");
  });

  it("calls the evidence rejected only once the label can no longer be set", async () => {
    respondWith({ calibration: [{ ...calibrationRow, merged_at: new Date().toISOString(), actual_label: null, actual_points: null }] });
    render(await CalibrationProofPage(calibrationParams));

    expect(proofValue("Delivered band")).toBe("Not recorded yet");
    expect(screen.getByText(/^You can settle this closure until /)).toBeVisible();
    expect(screen.queryByText(/was rejected/)).toBeNull();
  });

  it("names the missing actual figure as the thing a correction repairs", async () => {
    respondWith({
      calibration: [{ ...calibrationRow, actual_label: null, actual_points: null, proof_sha256: null }],
    });

    render(await CalibrationProofPage(calibrationParams));

    expect(proofValue("Delivered band")).toBe("Never recorded");
    expect(proofValue("Offer band")).toBe("shoal · 7");
    expect(screen.getByText(/The settled evidence for this closure was rejected/)).toBeVisible();
    expect(within(screen.getByText(/GitHub closing-link proof/)).getByText("Unavailable")).toBeVisible();
    expect(screen.getByRole("button", { name: "Report this calibration as incorrect" })).toBeVisible();
  });

  it("reads a granted correction back as the calibration's actual points", async () => {
    respondWith({
      corrections: [{
        id: "request-1",
        issue_id: "issue-1",
        requester_id: "sponsor-1",
        reason: "The label landed nine minutes after the window.",
        state: "GRANTED",
        settled_points: 6,
        decided_by_id: "moderator-1",
        decision_reason: "The merged work matches six delivered points.",
        created_at: "2026-09-05T12:00:00.000Z",
        decided_at: "2026-09-05T13:00:00.000Z",
      }],
    });

    render(await CalibrationProofPage(calibrationParams));

    expect(screen.getByText("Granted at 6 actual points")).toBeVisible();
    expect(screen.getByText(/The label landed nine minutes after the window./)).toBeVisible();
  });

  // The sponsor and the moderator deciding their request read the same state on
  // two different surfaces, so the two are compared against each other rather
  // than each against its own copy of the words: pinning them separately is what
  // lets a rename pass green twice while the product says two things.
  it("reads a corrected figure exactly as the moderator's queue reads it", async () => {
    respondWith({ calibration: [{ ...calibrationRow, actual_label: null, actual_points: 6 }] });

    render(await CalibrationProofPage(calibrationParams));
    const sponsorReads = proofValue("Delivered band");

    cleanup();
    render(
      <SettlementOverrideQueue
        requests={[{
          id: "request-1",
          reason: "The rationale comment never landed.",
          requestedAt: "2026-09-05T10:00:00.000Z",
          requesterLogin: "grace",
          repositoryName: "co-op/harbour",
          issueNumber: 17,
          issueTitle: "Repair the tide gate",
          issueUrl: "https://github.com/co-op/harbour/issues/17",
          settlement: null,
          calibration: {
            calibrationId: "calibration-1",
            ownerLogin: "grace",
            openingComparisonPoints: 7,
            actualLabel: null,
            actualPoints: 6,
            pullRequestNumber: 18,
            pullRequestTitle: "Repair the gate myself",
            pullRequestUrl: "https://github.com/co-op/harbour/pull/18",
          },
        }]}
      />,
    );
    const moderatorReads = screen.getByText("Actual difficulty").nextElementSibling?.textContent;

    expect(sponsorReads).toBe(moderatorReads);
    expect(sponsorReads).toBe(`${UNLABELLED_POINTS} · 6`);
  });

  it("withholds a calibration recorded against another account", async () => {
    respondWith({ calibration: [] });

    render(await CalibrationProofPage(calibrationParams));

    expect(screen.getByRole("heading", { name: "Calibration proof is not available." })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Report this calibration as incorrect" })).toBeNull();
  });

  it("distinguishes declined, empty, and unreadable correction history while keeping the proof and recourse", async () => {
    respondWith({ corrections: [{
      id: "request-1",
      issue_id: "issue-1",
      requester_id: "sponsor-1",
      reason: "The actual label was recorded late.",
      state: "DECLINED",
      settled_points: null,
      decided_by_id: "moderator-1",
      decision_reason: "The recorded evidence stands.",
      created_at: "2026-09-05T12:00:00.000Z",
      decided_at: "2026-09-05T13:00:00.000Z",
    }] });
    render(await CalibrationProofPage(calibrationParams));
    expect(screen.getByText("Declined")).toBeVisible();
    expect(screen.getByRole("article", { name: "co-op/harbour calibration" })).toBeVisible();

    cleanup();
    respondWith({ corrections: [] });
    render(await CalibrationProofPage(calibrationParams));
    const emptyRecourse = screen.getByRole("region", { name: "Is this calibration wrong?" }).textContent;
    const emptyHistoryProof = screen.getByRole("article", { name: "co-op/harbour calibration" }).outerHTML;
    expect(screen.getByText("No correction has been requested for this calibration.")).toBeVisible();
    expect(screen.getByRole("article", { name: "co-op/harbour calibration" })).toBeVisible();

    cleanup();
    respondWith({ corrections: new Error("Correction history unavailable") });
    render(await CalibrationProofPage(calibrationParams));

    const failedRecourse = screen.getByRole("region", { name: "Is this calibration wrong?" });
    expect.soft(failedRecourse.textContent).not.toBe(emptyRecourse);
    expect.soft(within(failedRecourse).queryByText(/correction history.*calibration.*could not be loaded/i)).toBeVisible();
    expect.soft(within(failedRecourse).queryByText(/No correction has been requested/)).toBeNull();
    const proof = screen.getByRole("article", { name: "co-op/harbour calibration" });
    expect(proof).toBeVisible();
    expect(proof.outerHTML).toBe(emptyHistoryProof);
    expect(screen.getByRole("button", { name: "Report this calibration as incorrect" })).toBeVisible();
  });

  it("falls back to the ledger when the calibration cannot be read", async () => {
    sql.mockImplementation(async () => {
      throw new Error("Calibration query unavailable");
    });

    render(await CalibrationProofPage(calibrationParams));

    expect(screen.getByRole("heading", { name: "Calibration proof could not be loaded." })).toBeVisible();
    expect(screen.getByRole("link", { name: "Return to the dashboard" })).toHaveAttribute("href", "/dashboard");
  });
});

/** A calibration with no actual figure: the closure this whole path exists for. */
const uncalibrated: SelfWorkCalibrationProjection = {
  id: "calibration-1",
  repositoryName: "co-op/harbour",
  issueNumber: 17,
  issueTitle: "Repair the tide gate",
  openingComparisonPoints: 7,
  actualPoints: null,
  mergedAt: "2026-09-05T11:00:00.000Z",
};

const calibrated: SelfWorkCalibrationProjection = {
  id: "calibration-2",
  repositoryName: "co-op/quay",
  issueNumber: 12,
  issueTitle: "Dredge the channel",
  openingComparisonPoints: 3,
  actualPoints: 5,
  mergedAt: "2026-09-01T11:00:00.000Z",
};

/** A merge time the fold never recorded; the row still lists. */
const unmerged: SelfWorkCalibrationProjection = {
  id: "calibration-3",
  repositoryName: "co-op/breakwater",
  issueNumber: 21,
  issueTitle: "Chart the shallows",
  openingComparisonPoints: 4,
  actualPoints: 2,
  mergedAt: null,
};

describe("self-work calibration list", () => {
  it("links each closure to its proof page in the order it was given", () => {
    render(<SelfWorkCalibrationList calibrations={[uncalibrated, calibrated]} />);

    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByRole("link", { name: "View proof for issue #" + "17" })).toHaveAttribute(
      "href",
      "/calibration/calibration-1",
    );
    expect(within(rows[1]).getByRole("link", { name: "View proof for issue #" + "12" })).toHaveAttribute(
      "href",
      "/calibration/calibration-2",
    );
    expect(within(rows[0]).getByText("co-op/harbour · 2026-09-05 11:00 UTC")).toBeVisible();
    expect(within(rows[1]).getByText("Issue #" + "12: Dredge the channel")).toBeVisible();
    expect(within(rows[1]).getByText("Opening comparison 3 · actual 5")).toBeVisible();
  });

  it("names the merge date unavailable when the fold recorded none", () => {
    render(<SelfWorkCalibrationList calibrations={[unmerged]} />);

    const row = screen.getByRole("listitem");
    expect(within(row).getByText("co-op/breakwater · merge date unavailable")).toBeVisible();
    expect(within(row).queryByText(/UTC/)).not.toBeInTheDocument();
  });

  it("says an uncalibrated closure was rejected and can be corrected", () => {
    render(<SelfWorkCalibrationList calibrations={[uncalibrated]} />);

    const row = screen.getByRole("listitem");
    expect(within(row).getByText("Opening comparison 7 · actual never recorded")).toBeVisible();
    expect(within(row).getByText(
      "The settled evidence for this closure was rejected, so no actual figure was recorded. Open the proof "
      + "to request a correction.",
    )).toBeVisible();
  });

  it("leaves a calibrated closure without the rejection note", () => {
    render(<SelfWorkCalibrationList calibrations={[calibrated]} />);

    expect(screen.queryByText(/was rejected/)).toBeNull();
  });

  it("names what produces a calibration when the account has none", () => {
    render(<SelfWorkCalibrationList calibrations={[]} />);

    expect(screen.getByRole("heading", { name: "No closure of your own has been calibrated yet." })).toBeVisible();
    expect(screen.queryByRole("list")).toBeNull();
  });
});

describe("calibration page", () => {
  it("pages past a full page of calibrated closures, and back from one past the last", async () => {
    const closures = Array.from({ length: SELF_WORK_CALIBRATION_HISTORY_LIMIT }, (_, index) => ({ ...calibrationRow, id: `calibration-${index}` }));
    const windows: unknown[][] = [];
    sql.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (!strings.join("?").includes("limit")) return [];
      windows.push(values.slice(-2));
      return windows.length === 1 ? closures : [];
    });
    render(await CalibrationPage());
    expect(screen.getByRole("link", { name: "Next page" })).toHaveAttribute("href", "/calibration?page=2");
    cleanup();
    render(await CalibrationPage({ searchParams: Promise.resolve({ page: "2" }) }));

    expect(screen.getByRole("link", { name: "Previous page" })).toHaveAttribute("href", "/calibration");
    expect(screen.queryByRole("link", { name: "Next page" })).toBeNull();
    expect(windows).toEqual([[SELF_WORK_CALIBRATION_HISTORY_LIMIT, 0], [SELF_WORK_CALIBRATION_HISTORY_LIMIT, SELF_WORK_CALIBRATION_HISTORY_LIMIT]]);
  });

  function respondToCalibrationPage(options: { calibrations?: unknown[] | Error } = {}) {
    sql.mockImplementation(async (strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("as offered_difficulty") || text.includes("as sponsors")) {
        return [];
      }
      if (options.calibrations instanceof Error) {
        throw options.calibrations;
      }
      return options.calibrations ?? [];
    });
  }

  it("lists the account's calibrations beneath the comparison", async () => {
    respondToCalibrationPage({
      calibrations: [{
        id: "calibration-1",
        repository_name: "co-op/harbour",
        issue_number: 17,
        issue_title: "Repair the tide gate",
        opening_comparison_points: 7,
        actual_points: null,
        merged_at: "2026-09-05T11:00:00.000Z",
      }],
    });

    render(await CalibrationPage());

    expect(screen.getByRole("heading", { name: "Calibration comparison", level: 1 })).toBeVisible();
    expect(screen.getByText(/^You sponsor no repository/)).toBeVisible();
    expect(screen.getByText("Issues you closed yourself · 0 issues")).toBeVisible();
    expect(screen.getByRole("link", { name: "View proof for issue #" + "17" })).toHaveAttribute(
      "href",
      "/calibration/calibration-1",
    );
  });

  // The page reads the pooled comparison and the breakdown from separate
  // selections; this pins that it actually renders the second one rather than
  // the pooled figure twice.
  it("breaks the comparison down by repository beneath the pooled figure", async () => {
    const settledPair = (repositoryId: number, repositoryName: string, issueId: number) => ({
      github_repository_id: repositoryId,
      repository_name: repositoryName,
      github_issue_id: issueId,
      github_pull_request_id: issueId + 900,
      merged_at: "2026-09-05T11:00:00.000Z",
      proof_sha256: proof,
      offered_difficulty: 5,
      settled_difficulty: 7,
    });
    sql.mockImplementation(async (strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("as offered_difficulty")) {
        if (!text.includes("as repository_name")) {
          return [];
        }
        return text.includes("from self_work_calibrations")
          ? [settledPair(2, "co-op/harbour", 10)]
          : [];
      }
      return [];
    });

    render(await CalibrationPage());

    expect(screen.getByRole("heading", { name: "Calibration by repository" })).toBeVisible();
    const harbour = within(screen.getByRole("region", { name: "co-op/harbour calibration" }));
    expect(harbour.getByRole("heading", { name: "Issues you closed yourself · 1 issue" })).toBeVisible();
    expect(harbour.getByText("None has settled yet")).toBeVisible();
  });

  it("keeps the comparison when the calibration list cannot be read", async () => {
    respondToCalibrationPage({ calibrations: new Error("Calibration list unavailable") });

    render(await CalibrationPage());

    expect(screen.getByRole("heading", { name: "Calibration comparison", level: 1 })).toBeVisible();
    expect(screen.getByText("Your calibrated closures could not be loaded.")).toBeVisible();
    expect(screen.queryByRole("link", { name: /View proof for issue/ })).toBeNull();
  });
});
