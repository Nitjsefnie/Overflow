/** @vitest-environment jsdom */

import { render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { DashboardContent } from "@/app/dashboard/page";
import { emptyDashboard } from "../support/empty-dashboard";

vi.mock("next/navigation", () => ({ redirect: vi.fn(), useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/auth/account-deletion-sign-in-action", () => ({ confirmSignInForAccountDeletion: vi.fn() }));

function renderDashboard(notices?: Parameters<typeof DashboardContent>[0]["notices"], claimedIssues: ReturnType<typeof emptyDashboard>["claimedIssues"] = []) {
  return render(<DashboardContent memberName="Ada Lovelace" isModerator={false} dashboard={{ ...emptyDashboard(), claimedIssues }} notices={notices} />);
}

it("leaves what only a sponsor needs out of the card of a member without a repository", () => {
  renderDashboard();
  expect(Array.from(document.querySelectorAll("dl.ledger-totals dt"), (term) => term.textContent)).toEqual(["Earned", "Given"]);
  expect(screen.queryByText(/limit|headroom/i)).not.toBeInTheDocument();
});

it.each([
  [true, "Put a result label on it and then write a comment by 2026-09-05 11:15 UTC"],
  [false, "The sponsor has until 2026-09-05 11:15 UTC"],
])("says at the top until when merged work can get its points (to its sponsor: %s)", (sponsor, text) => {
  const merged = { settlementId: "settlement-1", repositoryName: "co-op/harbour", issueNumber: 1, issueUrl: "https://github.com/co-op/harbour/issues/1", until: "2026-09-05 11:15 UTC", sponsor };
  renderDashboard({ awaitingPoints: [merged], haltedClaims: [] });
  expect(screen.getByText(new RegExp(text))).toContainElement(screen.getByRole("link", { name: "co-op/harbour #1" }));
  expect(screen.queryByText(/No settlement yet/)).not.toBeInTheDocument();
});

it.each([["UNREGISTERED", "the repository is unregistered"], ["SWITCHED_OFF", "the repository is switched off"], ["UNREACHABLE", "Overflow cannot reach the repository"]] as const)(
  "keeps a claim listed once, without credits, while its repository is %s", (halt, text) => {
    const claim = { id: "issue-3", repositoryName: "co-op/gone", issueNumber: 3, title: "Mend the net",
      url: "https://github.com/co-op/gone/issues/3", openingName: "Scope", openingLabel: "size/M", alreadySettled: false };
    renderDashboard({ awaitingPoints: [], haltedClaims: [{ ...claim, halt }] }, [claim]);
    const entry = screen.getByRole("link", { name: "co-op/gone #3: Mend the net" }).closest("li")!;
    expect(within(entry).getByText(new RegExp(`^None while ${text}`))).toBeVisible();
  });
