/** @vitest-environment jsdom */

import { vi } from "vitest";

// The dashboard mounts the forge-identities panel, a client component that
// navigates/refreshes through the app router; the page is rendered here
// outside a router, so the hook is mocked like every component suite does.
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));

import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { emptyDashboard } from "../support/empty-dashboard";
import { DashboardContent } from "@/app/dashboard/page";
import { SettlementHistoryContent } from "@/app/settlements/page";
import { AppShell } from "@/components/app-shell";
import { SETTLEMENT_HISTORY_LIMIT, type SettlementHistoryProjection } from "@/lib/dashboard/settlement-calibration";

const settled: SettlementHistoryProjection = {
  id: "settlement-9",
  status: "SETTLED",
  repositoryName: "co-op/harbour",
  issueNumber: 9,
  issueTitle: "Close the lock",
  issueUrl: "https://github.com/co-op/harbour/issues/9",
  credits: 4,
  reviewRounds: 3,
  balanceEffect: 4, reversed: false, claimedAt: null, neverClaimed: null, teamName: null,
  settledAt: "2026-09-03T00:00:00.000Z",
};

const unsettled: SettlementHistoryProjection = {
  id: "settlement-8",
  status: "UNSETTLED",
  repositoryName: "co-op/harbour",
  issueNumber: 8,
  issueTitle: "Chart the shoal",
  issueUrl: "https://github.com/co-op/harbour/issues/8",
  credits: 0,
  reviewRounds: 1,
  balanceEffect: 0, reversed: false, claimedAt: null, neverClaimed: null, teamName: null,
  settledAt: "2026-09-02T00:00:00.000Z",
};

const unclaimed: SettlementHistoryProjection = {
  id: "settlement-7",
  status: "UNCLAIMED",
  repositoryName: "co-op/harbour",
  issueNumber: 7,
  issueTitle: "Dredge the channel",
  issueUrl: "https://github.com/co-op/harbour/issues/7",
  credits: 6,
  reviewRounds: 0,
  balanceEffect: -6, reversed: false, claimedAt: null, neverClaimed: null, teamName: null,
  settledAt: "2026-09-01T00:00:00.000Z",
};

const donated: SettlementHistoryProjection = {
  id: "settlement-6",
  status: "DONATED",
  repositoryName: "co-op/harbour",
  issueNumber: 6,
  issueTitle: "Light the buoy",
  issueUrl: "https://github.com/co-op/harbour/issues/6",
  credits: 6,
  reviewRounds: 1,
  balanceEffect: 0, reversed: false, claimedAt: null, neverClaimed: null, teamName: null,
  settledAt: "2026-08-31T00:00:00.000Z",
};

function renderHistory(settlements: SettlementHistoryProjection[]) {
  return render(<SettlementHistoryContent memberName="Ada Lovelace" isModerator={false} settlements={settlements} />);
}

function historyRows(): HTMLElement[] {
  const list = screen.getByRole("list", { name: "Settlement history" });
  return within(list).getAllByRole("listitem");
}

describe("settlement history page", () => {
  it("shows every settlement with the record behind its contribution to the balance", () => {
    renderHistory([settled, unsettled, unclaimed]);

    const rows = historyRows();
    expect(rows).toHaveLength(3);
    const first = within(rows[0] as HTMLElement);
    expect(first.getByRole("link", { name: "Issue #9: Close the lock" })).toHaveAttribute(
      "href",
      "https://github.com/co-op/harbour/issues/9",
    );
    expect(first.getByText(/co-op\/harbour/)).toBeVisible();
    expect(first.getByText(/4 credits/)).toBeVisible();
    expect(first.getByText(/review deduction 3/)).toBeVisible();
    expect(first.getByText(/2026-09-03 00:00 UTC/)).toBeVisible();
    expect(first.getByRole("link", { name: "View proof for issue #9" })).toHaveAttribute(
      "href",
      "/settlements/settlement-9",
    );
  });

  it("R4 clause 4: marks a donated settlement apart from every other status, with its figures", () => {
    renderHistory([settled, unsettled, unclaimed, donated]);

    const rows = historyRows();
    const statuses = rows.map((row) => row.querySelector(".settlement-status")?.textContent);
    const notes = rows.map((row) => row.querySelector(".settlement-history-note")?.textContent);
    expect(new Set(statuses).size).toBe(4);
    expect(new Set(notes).size).toBe(4);
    const donatedRow = rows[3] as HTMLElement;
    expect(donatedRow.querySelector(".settlement-status")).toHaveClass("settlement-status-donated");
    expect(within(donatedRow).getByText("6 credits · review deduction 1 · balance effect 0")).toBeVisible();
  });

  it("says who holds the credits of a team member's work, and that a bot's work moves none", () => {
    renderHistory([{ ...settled, balanceEffect: 0, teamName: "Harbour crew" }, { ...unclaimed, balanceEffect: 0, neverClaimed: "BOT" }]);

    const [team, bot] = historyRows();
    expect(team?.querySelector(".settlement-history-note")).toHaveTextContent(/^4 credits went to the balance of the team Harbour crew/);
    expect(bot?.querySelector(".settlement-status")).toHaveTextContent("Done by a bot");
    expect(bot?.querySelector(".settlement-history-note")).toHaveTextContent(/no credits move/);
    expect(bot).not.toHaveTextContent(/signs in/);
  });

  it("keeps unsettled work visible as found and scored zero rather than as an error", () => {
    renderHistory([unsettled]);

    const [row] = historyRows();
    expect(row).toBeDefined();
    expect(within(row as HTMLElement).getByText("Found · scored zero")).toBeVisible();
    expect(within(row as HTMLElement).getByText(/0 credits/)).toBeVisible();
    expect(within(row as HTMLElement).getByText(/settled label or its rationale comment/i)).toBeVisible();
    expect(within(row as HTMLElement).queryByText(/error|failed|broken/i)).not.toBeInTheDocument();
    expect(within(row as HTMLElement).getByRole("link", { name: "View proof for issue #8" })).toHaveAttribute(
      "href",
      "/settlements/settlement-8",
    );
  });

  it("names each settlement's signed effect on the member's balance", () => {
    renderHistory([settled, unsettled, unclaimed]);

    const rows = historyRows();
    expect(within(rows[0] as HTMLElement).getByText(/\+4/)).toBeVisible();
    expect(within(rows[1] as HTMLElement).getByText(/balance effect 0/i)).toBeVisible();
    expect(within(rows[2] as HTMLElement).getByText(/−6/)).toBeVisible();
  });

  it.each([
    { figures: { credits: 1, reviewRounds: 2, balanceEffect: 1 }, line: "1 credit · review deduction 2 · balance effect +1" },
    { figures: { credits: 2, reviewRounds: 1, balanceEffect: 2 }, line: "2 credits · review deduction 1 · balance effect +2" },
    { figures: { credits: 3, balanceEffect: -4 / 7 }, line: "3 credits · review deduction 3 · balance effect −0.57" },
    { figures: { credits: 3, balanceEffect: 1234.5 }, line: "3 credits · review deduction 3 · balance effect +1,234.5" },
    { figures: { credits: 3, balanceEffect: 0, reversed: true }, line: "3 credits · review deduction 3 · balance effect 0 · reversed by a dispute" },
  ])("reads the figures $figures as a reader writes them", ({ figures, line }) => {
    renderHistory([{ ...settled, ...figures }]);

    expect(screen.getByText(line)).toBeVisible();
  });

  it("links a full page to the next one, and an empty later page back", () => {
    const full = Array.from({ length: SETTLEMENT_HISTORY_LIMIT }, (_, index) => ({ ...settled, id: `settlement-${index}` }));
    const { rerender } = renderHistory(full);
    expect(screen.getByRole("link", { name: "Next page" })).toHaveAttribute("href", "/settlements?page=2");

    rerender(<SettlementHistoryContent memberName="Ada Lovelace" isModerator={false} settlements={[]} page={2} />);
    expect(screen.getByRole("link", { name: "Previous page" })).toHaveAttribute("href", "/settlements");
    expect(screen.queryByRole("heading", { name: "No settlement is recorded against this account yet." })).toBeNull();
  });

  it("renders external issue titles as text", () => {
    renderHistory([{ ...settled, issueTitle: "<script>untrusted title</script>" }]);

    expect(screen.getByRole("link", { name: /<script>untrusted title<\/script>/ })).toBeVisible();
    expect(document.querySelector("script")).toBeNull();
  });

  it("uses the shared empty-state treatment when no settlement is party to the account", () => {
    const { container } = renderHistory([]);

    expect(
      screen.getByRole("heading", { name: "No settlement is recorded against this account yet." }),
    ).toBeVisible();
    expect(container.querySelector(".empty-state")).not.toBeNull();
    expect(screen.getByRole("link", { name: "Find eligible issues" })).toHaveAttribute("href", "/issues");
  });

  it("is reachable from the dashboard settlement card and the member navigation", () => {
    const { unmount } = render(
      <DashboardContent
        memberName="Ada Lovelace"
        isModerator={false}
        dashboard={emptyDashboard()}
      />,
    );
    expect(screen.getByRole("link", { name: "See the full settlement history" })).toHaveAttribute(
      "href",
      "/settlements",
    );
    unmount();

    render(
      <AppShell memberName="Ada Lovelace" isModerator={false}>
        <p>content</p>
      </AppShell>,
    );
    expect(screen.getByRole("link", { name: "Settlements" })).toHaveAttribute("href", "/settlements");
  });
});
