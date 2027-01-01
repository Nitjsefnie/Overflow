/** @vitest-environment jsdom */

import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DashboardContent } from "@/app/dashboard/page";
import { emptyDashboard } from "../support/empty-dashboard";
import { pinnedRule, rem } from "../support/stylesheet-rules";
import type { DashboardProjection } from "@/lib/dashboard/queries";
import type { RegisteredRepositoryProjection } from "@/lib/dashboard/registered-repositories";
import { AppShell } from "@/components/app-shell";
import { BalanceCard } from "@/components/balance-card";
import { AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN } from "@/lib/github/types";

// The registered-repositories rows carry a client unregister control whose
// router comes from the app-root provider in production; these tests render
// the server component directly, so the router is stubbed here.
const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn(), useRouter: () => ({ refresh }) }));

// The account controls' re-authentication form submits whatever sign-in the
// dashboard wires in; the mock observes that it is the deletion sign-in.
const { confirmSignInForAccountDeletion } = vi.hoisted(() => ({
  confirmSignInForAccountDeletion: vi.fn(async () => {}),
}));
vi.mock("@/lib/auth/account-deletion-sign-in-action", () => ({ confirmSignInForAccountDeletion }));

const OUT_OF_REACH = "Overflow cannot find this repository: it was deleted, renamed or made private. Its issues are off the board. They return by themselves once it is public again; otherwise unregister it. Unregister";

describe("member dashboard", () => {
  it("shows independently calculated ledger totals and reserved headroom", () => {
    renderDashboard({
      settledBalance: 12,
      earnedTotal: 19,
      givenTotal: 7,
      reservedPoints: 4,
      availableHeadroom: 8,
      registeredRepositories: [registered("repository-1", "co-op/harbour")],
    });

    expect(screen.getByRole("heading", { name: "Balance" })).toBeVisible();
    expect(screen.getByText("+12")).toBeVisible();
    expect(ledgerTotalValues()).toEqual(["19", "7", "4", "8"]);
    expect(screen.getByText("settled credits · limit −10")).toBeVisible();
    expect(screen.queryByText(/churn/i)).not.toBeInTheDocument();
  });

  it("makes each recent settlement proof discoverable from the ledger", () => {
    renderDashboard({
      settledBalance: 12,
      earnedTotal: 19,
      givenTotal: 7,
      reservedPoints: 4,
      availableHeadroom: 8,
      recentSettlements: [
        {
          id: "settlement-9",
          status: "SETTLED", neverClaimed: null,
          repositoryName: "co-op/harbour",
          issueNumber: 9,
          issueTitle: "Close the lock",
          issueUrl: "https://github.com/co-op/harbour/issues/9",
          pullRequestNumber: 12,
          pullRequestTitle: "Seal the lock",
          pullRequestUrl: "https://github.com/co-op/harbour/pull/12",
          proofSha256: "a".repeat(64),
          credits: 4,
          reviewRounds: 3,
          settledAt: "2026-09-03T00:00:00.000Z",
        },
      ],
    });

    expect(screen.getByRole("heading", { name: "Recent settlement proofs" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Issue #9: Close the lock" })).toHaveAttribute(
      "href",
      "https://github.com/co-op/harbour/issues/9",
    );
    expect(screen.getByRole("link", { name: "Pull request #12: Seal the lock" })).toHaveAttribute(
      "href",
      "https://github.com/co-op/harbour/pull/12",
    );
    expect(screen.getByRole("link", { name: "View proof for issue #9" })).toHaveAttribute(
      "href",
      "/settlements/settlement-9",
    );
    expect(screen.getByText("4 credits · review deduction 3")).toBeVisible();
  });

  it("reads each settlement proof's credit count with the plural its count takes", () => {
    renderDashboard({
      settledBalance: 12,
      earnedTotal: 19,
      givenTotal: 7,
      reservedPoints: 4,
      availableHeadroom: 8,
      recentSettlements: [
        {
          id: "settlement-6",
          status: "SETTLED", neverClaimed: null,
          repositoryName: "co-op/harbour",
          issueNumber: 6,
          issueTitle: "Close the lock",
          issueUrl: "https://github.com/co-op/harbour/issues/6",
          pullRequestNumber: 11,
          pullRequestTitle: "Seal the lock",
          pullRequestUrl: "https://github.com/co-op/harbour/pull/11",
          proofSha256: "a".repeat(64),
          credits: 1,
          reviewRounds: 2,
          settledAt: "2026-09-04T00:00:00.000Z",
        },
        {
          id: "settlement-5",
          status: "SETTLED", neverClaimed: null,
          repositoryName: "co-op/harbour",
          issueNumber: 5,
          issueTitle: "Chart the shoal",
          issueUrl: "https://github.com/co-op/harbour/issues/5",
          pullRequestNumber: 10,
          pullRequestTitle: "Buoy the shoal",
          pullRequestUrl: "https://github.com/co-op/harbour/pull/10",
          proofSha256: "b".repeat(64),
          credits: 2,
          reviewRounds: 1,
          settledAt: "2026-09-05T00:00:00.000Z",
        },
      ],
    });

    expect(screen.getByText("1 credit · review deduction 2")).toBeVisible();
    expect(screen.getByText("2 credits · review deduction 1")).toBeVisible();
  });

  it("does not present an unclaimed settlement's credits as moved", () => {
    renderDashboard({
      settledBalance: 12,
      earnedTotal: 19,
      givenTotal: 7,
      reservedPoints: 4,
      availableHeadroom: 8,
      recentSettlements: [
        {
          id: "settlement-7",
          status: "UNCLAIMED", neverClaimed: null,
          repositoryName: "co-op/harbour",
          issueNumber: 7,
          issueTitle: "Dredge the channel",
          issueUrl: "https://github.com/co-op/harbour/issues/7",
          pullRequestNumber: 8,
          pullRequestTitle: "Dredge it yourself",
          pullRequestUrl: "https://github.com/co-op/harbour/pull/8",
          proofSha256: "a".repeat(64),
          credits: 6,
          reviewRounds: 0,
          settledAt: "2026-09-01T00:00:00.000Z",
        },
      ],
    });

    expect(screen.getByText("Waiting for the contributor to sign in · 6 credits · review deduction 0")).toBeVisible();
    // The figure stays in the projection for the proof page link, but the widget
    // must not read it as a balance that already moved.
    expect(screen.queryByText("6 credits · review deduction 0")).not.toBeInTheDocument();
  });

  it("tells a donated settlement's credits apart from paid ones with the same figures", () => {
    const paid = {
      id: "settlement-5",
      status: "SETTLED" as const, neverClaimed: null,
      repositoryName: "co-op/harbour",
      issueNumber: 5,
      issueTitle: "Chart the shoal",
      issueUrl: "https://github.com/co-op/harbour/issues/5",
      pullRequestNumber: 10,
      pullRequestTitle: "Buoy the shoal",
      pullRequestUrl: "https://github.com/co-op/harbour/pull/10",
      proofSha256: "b".repeat(64),
      credits: 6,
      reviewRounds: 1,
      settledAt: "2026-09-05T00:00:00.000Z",
    };
    renderDashboard({
      settledBalance: 12,
      earnedTotal: 19,
      givenTotal: 7,
      reservedPoints: 4,
      availableHeadroom: 8,
      recentSettlements: [paid, { ...paid, id: "settlement-4", status: "DONATED", issueNumber: 4 }],
    });

    const [paidFigures, donatedFigures] = screen.getAllByRole("article").map(
      (article) => [...article.querySelectorAll(".mono-meta")].at(-1)?.textContent,
    );
    expect(donatedFigures).not.toBe(paidFigures);
    expect(donatedFigures).toMatch(/\b6 credits\b/);
    expect(donatedFigures).toMatch(/review deduction 1/);
  });

  it("shows the dashboard operational queues and renders external text as text", () => {
    renderDashboard({
      settledBalance: -2,
      earnedTotal: 3,
      givenTotal: 5,
      reservedPoints: 7,
      availableHeadroom: -9,
      openClaims: [{
        id: "claim-1",
        repositoryName: "co-op/harbour",
        issueNumber: 17,
        title: "<script>untrusted claim</script>",
        url: "https://github.com/co-op/harbour/issues/17",
        assigneeGitHubLogin: "mira",
        openingName: "Offer band",
        openingLabel: "shoal",
        reservePoints: 7,
      }],
      registeredRepositories: [registered("repo-1", "co-op/harbour")],
      enforcementNotices: [{
        id: "notice-1",
        priorState: "UNDER_AUDIT",
        newState: "WARNED",
        reason: "Cohort review completed.",
        createdAt: "2026-09-03T00:00:00.000Z",
      }],
      balanceAdjustments: [
        { id: "dispute-1", kind: "DISPUTE", points: -6, reason: "The change landed.", createdAt: "2026-09-04T00:00:00.000Z",
          pullRequest: { repositoryName: "co-op/harbour", number: 23, url: "https://github.com/co-op/harbour/pull/23" } },
        { id: "adjustment-1", kind: "MODERATION", points: 4, reason: null, pullRequest: null, createdAt: "2026-09-02T00:00:00.000Z" },
      ],
    });

    expect(["Credits", "Decision", "Reason"].map((term) => cellValue("balance-adjustments-heading", "2026-09-04", term)))
      .toEqual(["−6", "Granted dispute of co-op/harbour pull request #23", "The change landed."]);
    expect(["Credits", "Decision", "Reason"].map((term) => cellValue("balance-adjustments-heading", "2026-09-02", term)))
      .toEqual(["+4", "Credit adjustment after an audit of ratings", null]);
    expect(screen.getByRole("heading", { name: "Claims on your issues" })).toBeVisible();
    expect(
      screen.getByRole("link", { name: /<script>untrusted claim<\/script>/ }),
    ).toBeVisible();
    expect(document.querySelector("script")).toBeNull();
    expect(screen.getByRole("heading", { name: "Registered repositories" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Enforcement notices" })).toBeVisible();
    expect(cellValue("enforcement-notices-heading", "2026-09-03", "Transition")).toBe(
      "Under audit → Warned",
    );
    expect(screen.queryByText(/UNDER_AUDIT|WARNED/)).not.toBeInTheDocument();
  });

  it.each([
    ["no repository", [], ["/issues", "/rules", "/repositories/new"]],
    ["an unregistered repository", [{ ...registered("repo-1", "co-op/harbour"), active: false }], ["/issues", "/rules", "/repositories/new"]],
    ["a registered repository", [registered("repo-1", "co-op/harbour")], ["/repositories/new"]],
    ["a registered repository and a balance at the limit", [registered("repo-1", "co-op/harbour")], ["/issues", "/rules", "/repositories/new"], -10],
  ])("leads a member with %s to their next move", (_label, registeredRepositories, links, settledBalance = -9) => {
    renderDashboard({ registeredRepositories, settledBalance });

    const move = within(screen.getByRole("complementary"));
    expect(move.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(links);
  });

  it.each([
    ["at the limit", { settledBalance: -12, creditLimit: 12, registeredRepositories: [registered("repo-1", "co-op/harbour")] }, 1],
    ["above the limit", { settledBalance: -11, creditLimit: 12, registeredRepositories: [registered("repo-1", "co-op/harbour")] }, 0],
    ["at the limit without an active repository", { settledBalance: -12, creditLimit: 12 }, 0],
  ])("says that issues left the board only to a sponsor whose balance is %s", (_label, overrides, notices) => {
    renderDashboard(overrides);

    expect(screen.queryAllByText(/^Your balance of −12 has reached your limit of −12\. Only one of your open, unclaimed issues stays on the board/)).toHaveLength(notices);
  });

  it("names the credits that wait for a sign-in on the balance card, and the last day of the token", () => {
    const { rerender } = renderDashboard();
    expect(screen.queryByText("Waiting for contributors to sign in")).not.toBeInTheDocument();
    expect(screen.queryByText("API token")).not.toBeInTheDocument();

    rerender(
      <DashboardContent memberName="Ada" isModerator={false} apiToken={{ expiresAt: new Date("2027-01-20T09:00:00Z"), expired: false }}
        dashboard={{ ...emptyDashboard(), waitingCredits: { credits: 122, settlements: 62 } }} />,
    );
    expect(screen.getByText("Waiting for contributors to sign in").parentElement).toHaveTextContent(
      "Waiting for contributors to sign in: 122 credits in 62 settlements. They leave your balance as each contributor signs in.",
    );
    expect(screen.getByText("API token").parentElement).toHaveTextContent("API token: expires 2027-01-20 09:00 UTC. Generate a new one");
  });

  it("announces an open audit in its own section whatever the enforcement state and notices say", () => {
    renderDashboard({
      enforcementState: "BANNED",
      openAudit: { id: "audit-9", openedAt: "2026-09-04T00:00:00.000Z" },
    });

    // Located structurally: the section carries its own heading id, and the
    // date the audit opened is shown. The section renders even though the
    // account is BANNED with no enforcement notices — the notice's presence
    // rides the open audit alone.
    const section = document.querySelector('section[aria-labelledby="account-audit-heading"]') as HTMLElement | null;
    expect(section).not.toBeNull();
    expect(section).toBeVisible();
    // The labelledby target is the heading itself: a refactor that drops or
    // renames its id would leave the section silently unlabelled.
    const heading = within(section!).getByRole("heading");
    expect(heading).toBeVisible();
    expect(heading).toHaveAttribute("id", "account-audit-heading");
    expect(within(section!).getByText(/2026-09-04 00:00 UTC/)).toBeVisible();
    // The day only: the raw timestamp form must not reach the page.
    expect(within(section!).queryByText(/2026-09-04T/)).not.toBeInTheDocument();
  });

  it("announces the open audit with no enforcement state present and notices standing", () => {
    renderDashboard({
      enforcementNotices: [{
        id: "notice-2",
        priorState: "ACTIVE",
        newState: "BANNED",
        reason: "Sustained overestimate pattern.",
        createdAt: "2026-09-02T00:00:00.000Z",
      }],
      openAudit: { id: "audit-7", openedAt: "2026-09-05T00:00:00.000Z" },
    });

    // No enforcementState key at all, and a standing notice: the section's
    // presence still rides the open audit alone.
    const section = document.querySelector('section[aria-labelledby="account-audit-heading"]') as HTMLElement | null;
    expect(section).not.toBeNull();
    // The labelledby target is the heading itself: a refactor that drops or
    // renames its id would leave the section silently unlabelled.
    const heading = within(section!).getByRole("heading");
    expect(heading).toBeVisible();
    expect(heading).toHaveAttribute("id", "account-audit-heading");
    expect(within(section!).getByText(/2026-09-05 00:00 UTC/)).toBeVisible();
    expect(within(section!).queryByText(/2026-09-05T/)).not.toBeInTheDocument();
  });

  it("renders no audit section when no audit is open on the account", () => {
    renderDashboard();

    expect(document.querySelector('section[aria-labelledby="account-audit-heading"]')).toBeNull();
  });

  it("reads an ambiguous claim assignee as a phrase, never the reserved sentinel login", () => {
    renderDashboard({
      reservedPoints: 6,
      availableHeadroom: -6,
      openClaims: [{
        id: "claim-2",
        repositoryName: "co-op/harbour",
        issueNumber: 21,
        title: "Chart the double crew",
        url: "https://github.com/co-op/harbour/issues/21",
        assigneeGitHubLogin: AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN,
        openingName: "Offer band",
        openingLabel: "shoal",
        reservePoints: 6,
      }],
    });

    expect(cellValue("open-claims-heading", "Chart the double crew", "Assignee")).toBe(
      "assignment ambiguous",
    );
    expect(screen.queryByText(/__overflow_ambiguous_claim__/)).not.toBeInTheDocument();
  });

  it("prints a perception catalog's name once in the claim row and still prefixes a numeric label", () => {
    renderDashboard({
      openClaims: [
        {
          id: "claim-3",
          repositoryName: "co-op/harbour",
          issueNumber: 23,
          title: "Chart the perceived catalog",
          url: "https://github.com/co-op/harbour/issues/23",
          assigneeGitHubLogin: "mira",
          openingName: "perceived difficulty",
          openingLabel: "perceived difficulty: 3",
          reservePoints: 5,
        },
        {
          id: "claim-4",
          repositoryName: "co-op/harbour",
          issueNumber: 24,
          title: "Chart the numeric catalog",
          url: "https://github.com/co-op/harbour/issues/24",
          assigneeGitHubLogin: "mira",
          openingName: "Offer band",
          openingLabel: "3",
          reservePoints: 4,
        },
      ],
    });

    // A perception catalog's stored label already carries the name prefix, so
    // the cell must not concatenate it a second time.
    const perceived = cellValue("open-claims-heading", "Chart the perceived catalog", "Catalog");
    expect(perceived).toBe("perceived difficulty: 3");
    expect(perceived?.match(/perceived difficulty/g)?.length).toBe(1);

    // A numeric catalog's label is the bare value, so the name is still owed.
    expect(cellValue("open-claims-heading", "Chart the numeric catalog", "Catalog")).toBe(
      "Offer band: 3",
    );
  });

  it("names why each unavailable repository went dark and says nothing extra for an available one", () => {
    renderDashboard({
      registeredRepositories: [
        { ...registered("repo-1", "co-op/harbour"), unavailableReason: "NOT_FOUND" },
        { ...registered("repo-2", "co-op/lighthouse"), unavailableReason: "NOT_PUBLIC" },
        { ...registered("repo-3", "co-op/breakwater"), unavailableReason: "IDENTITY_MISMATCH" },
        registered("repo-4", "co-op/seawall"),
        { ...registered("repo-5", "co-op/quay"), instanceUrl: "https://gitlab.com", unavailableReason: "NOT_PUBLIC" },
      ],
    });

    const repos = "registered-repositories-heading";
    expect(cellValue(repos, "co-op/quay on gitlab.com", "Status")).toMatch(/^This project is not public, or only its members may see its issues/);
    expect(cellValue(repos, "co-op/harbour", "Status")).toBe(OUT_OF_REACH);
    expect(cellValue(repos, "co-op/lighthouse", "Status")).toBe(OUT_OF_REACH);
    expect(cellValue(repos, "co-op/breakwater", "Status")).toMatch(/^Another repository now has this name\./);
    expect(cellValue(repos, "co-op/seawall", "Status")).toBe("Active Unregister");
    expect(screen.queryByText(/NOT_FOUND|NOT_PUBLIC|IDENTITY_MISMATCH/)).not.toBeInTheDocument();
  });

  it("keeps an unrecognized unavailability reason from reaching the sponsor as a raw value", () => {
    renderDashboard({
      registeredRepositories: [
        { ...registered("repo-1", "co-op/harbour"), unavailableReason: "ARCHIVED_UPSTREAM" },
      ],
    });

    expect(cellValue("registered-repositories-heading", "co-op/harbour", "Status")).toBe(OUT_OF_REACH);
    expect(screen.queryByText(/ARCHIVED_UPSTREAM/)).not.toBeInTheDocument();
  });

  it("renders no GitHub App offer row on a registered repository's facts grid", () => {
    renderDashboard({
      registeredRepositories: [registered("repo-offer", "co-op/beacon")],
    });

    // The install offer left with the OAuth-only fold and stays gone. The
    // repository's own Repository cell stands first, so the two absence
    // queries read a rendered grid rather than a failed page.
    expect(cellValue("registered-repositories-heading", "co-op/beacon", "Repository")).toBe(
      "co-op/beacon",
    );
    expect(screen.queryByRole("link", { name: "Install the GitHub App" })).not.toBeInTheDocument();
    expect(screen.queryByText("GitHub App")).not.toBeInTheDocument();
  });

  it("tells the sponsor which repositories the queue is behind on and stays silent about the rest", () => {
    const failedAt = new Date("2026-09-04T11:00:00.000Z");
    renderDashboard({
      registeredRepositories: [
        {
          ...registered("repo-1", "co-op/harbour"),
          reconciliationState: "FAILED",
          reconciliationLastFailureAt: failedAt,
        },
        {
          ...registered("repo-2", "co-op/lighthouse"),
          reconciliationState: "RUNNING",
          reconciliationLastFailureAt: failedAt,
        },
        {
          ...registered("repo-3", "co-op/breakwater"),
          reconciliationState: "PENDING",
          reconciliationLastFailureAt: failedAt,
        },
        { ...registered("repo-4", "co-op/jetty"), reconciliationState: "RUNNING" },
        { ...registered("repo-5", "co-op/quay"), reconciliationState: "PENDING" },
        registered("repo-6", "co-op/seawall"),
      ],
    });

    const repos = "registered-repositories-heading";
    expect(cellValue(repos, "co-op/harbour", "Reconciliation")).toBe(
      "reconciliation is failing (last failed 2026-09-04 11:00 UTC); Overflow keeps retrying",
    );
    expect(cellValue(repos, "co-op/lighthouse", "Reconciliation")).toBe(
      "retrying reconciliation after a failure",
    );
    expect(cellValue(repos, "co-op/breakwater", "Reconciliation")).toBe(
      "retrying reconciliation after a failure",
    );
    expect(cellValue(repos, "co-op/jetty", "Reconciliation")).toBe("reconciliation queued");
    expect(cellValue(repos, "co-op/quay", "Reconciliation")).toBe("reconciliation queued");
    expect(cellValue(repos, "co-op/seawall", "Reconciliation")).toBeNull();
    // The queue's own vocabulary is an implementation detail the sponsor is never shown.
    expect(screen.queryByText(/FAILED|RUNNING|PENDING|IDLE/)).not.toBeInTheDocument();
  });

  it("shows both the unavailability and the reconciliation clause on one repository's line", () => {
    renderDashboard({
      registeredRepositories: [
        {
          ...registered("repo-1", "co-op/harbour"),
          unavailableReason: "NOT_FOUND",
          reconciliationState: "FAILED",
          reconciliationLastFailureAt: new Date("2026-09-04T11:00:00.000Z"),
        },
      ],
    });

    const repos = "registered-repositories-heading";
    expect(cellValue(repos, "co-op/harbour", "Status")).toBe(OUT_OF_REACH);
    expect(cellValue(repos, "co-op/harbour", "Reconciliation")).toBe(
      "reconciliation is failing (last failed 2026-09-04 11:00 UTC); Overflow keeps retrying",
    );
  });

  it("keeps a failing repository readable when the queue holds no time for the failure", () => {
    renderDashboard({
      registeredRepositories: [
        { ...registered("repo-1", "co-op/harbour"), reconciliationState: "FAILED" },
      ],
    });

    expect(cellValue("registered-repositories-heading", "co-op/harbour", "Reconciliation")).toBe(
      "reconciliation is failing; Overflow keeps retrying",
    );
    expect(screen.queryByText(/last failed/)).not.toBeInTheDocument();
  });

  it("promises no retry for a failing repository that is no longer active", () => {
    const failedAt = new Date("2026-09-04T11:00:00.000Z");
    renderDashboard({
      registeredRepositories: [
        {
          ...registered("repo-1", "co-op/harbour"),
          active: false,
          reconciliationState: "FAILED",
          reconciliationLastFailureAt: failedAt,
        },
        {
          ...registered("repo-2", "co-op/lighthouse"),
          active: true,
          reconciliationState: "FAILED",
          reconciliationLastFailureAt: failedAt,
        },
        // A queued job still drains for an inactive repository, because claiming one does not
        // consult `active`; only the sweep's revival of a FAILED job does.
        { ...registered("repo-3", "co-op/breakwater"), active: false, reconciliationState: "PENDING" },
        {
          ...registered("repo-4", "co-op/seawall"),
          active: false,
          reconciliationState: "FAILED",
        },
      ],
    });

    // Only the sweep revives a FAILED job and it enqueues active repositories only, so promising
    // a retry here would be a plain untruth.
    const repos = "registered-repositories-heading";
    expect(cellValue(repos, "co-op/harbour", "Reconciliation")).toBe(
      "reconciliation is failing (last failed 2026-09-04 11:00 UTC); it will not be retried while the repository is inactive",
    );
    expect(cellValue(repos, "co-op/lighthouse", "Reconciliation")).toBe(
      "reconciliation is failing (last failed 2026-09-04 11:00 UTC); Overflow keeps retrying",
    );
    expect(cellValue(repos, "co-op/breakwater", "Reconciliation")).toBe("reconciliation queued");
    expect(cellValue(repos, "co-op/seawall", "Reconciliation")).toBe(
      "reconciliation is failing; it will not be retried while the repository is inactive",
    );
  });

  it("lays every dashboard list section out as labelled grids of terms above values", () => {
    renderDashboard({
      openClaims: [{
        id: "claim-1",
        repositoryName: "co-op/harbour",
        issueNumber: 17,
        title: "Close the lock",
        url: "https://github.com/co-op/harbour/issues/17",
        assigneeGitHubLogin: "mira",
        openingName: "Offer band",
        openingLabel: "shoal",
        reservePoints: 7,
      }],
      registeredRepositories: [registered("repo-1", "co-op/harbour")],
      enforcementNotices: [{
        id: "notice-1",
        priorState: "ACTIVE",
        newState: "BANNED",
        reason: "Sustained overestimate pattern.",
        createdAt: "2026-09-02T00:00:00.000Z",
      }],
    });

    // Every list in the three sections is a grid: each list item's cells pair
    // exactly one term above its value — the bordered-grid treatment the
    // dashboard's other multi-value blocks use.
    for (const labelledBy of [
      "open-claims-heading",
      "registered-repositories-heading",
      "enforcement-notices-heading",
    ]) {
      const section = sectionFor(labelledBy);
      // The list itself carries the class that drops the browser's default
      // marker; without it a disc or ordinal sits beside each bordered grid.
      expect(within(section).getByRole("list")).toHaveClass("facts-list");
      const items = within(section).getAllByRole("listitem");
      expect(items).toHaveLength(1);
      for (const item of items) {
        const cells = item.querySelectorAll("dl > div");
        expect(cells.length).toBeGreaterThan(0);
        for (const cell of cells) {
          expect(cell.querySelectorAll("dt")).toHaveLength(1);
          expect(cell.querySelectorAll("dd")).toHaveLength(1);
          expect(cell.children[0].tagName).toBe("DT");
          expect(cell.children[1].tagName).toBe("DD");
        }
      }
    }
    expect(cellValue("open-claims-heading", "co-op/harbour", "Catalog")).toBe("Offer band: shoal");
    expect(cellValue("open-claims-heading", "co-op/harbour", "Reserve")).toBe("7");
    expect(cellValue("registered-repositories-heading", "co-op/harbour", "Catalog")).toBe(
      "Offer band / Delivered band; an issue is listed once you, its sponsor, apply one of the opening labels (shoal, delta) to it, no later than 15 minutes after its first assignment. Change the catalog",
    );
    expect(cellValue("registered-repositories-heading", "co-op/harbour", "On the board")).toBe("3 of 12 open, unclaimed issues");
    expect(screen.getByRole("link", { name: "Change the catalog" })).toHaveAttribute("href", "/repositories/new?catalog=co-op%2Fharbour#catalog-change");
    expect(cellValue("enforcement-notices-heading", "2026-09-02", "Recorded")).toBe("2026-09-02 00:00 UTC");
    expect(cellValue("enforcement-notices-heading", "2026-09-02", "Transition")).toBe(
      "Active → Banned",
    );
  });

  it("ships a facts-list rule that drops the marker and spaces the grids", () => {
    // jsdom performs no layout, so the markup test above cannot see a marker;
    // what is pinned is the stylesheet text the class resolves to.
    const rule = pinnedRule(".facts-list");
    expect(rule.declarations["list-style"]).toBe("none");
    expect(rule.declarations.padding).toBe("0");
    expect(rule.declarations.margin).toBe("0");
    expect(rule.declarations.display).toBe("grid");
    expect(rem(rule.declarations.gap, "the gap between facts grids")).toBeGreaterThan(0);
  });

  it("says what became of a repository that is not active, and offers only what still applies to it", () => {
    renderDashboard({
      registeredRepositories: [
        registered("repo-1", "co-op/harbour"),
        { ...registered("repo-4", "co-op/harbour"), instanceUrl: "https://gitlab.com" },
        { ...registered("repo-2", "co-op/lighthouse"), active: false },
        { ...registered("repo-3", "co-op/breakwater"), active: false, unregisteredAt: "2026-12-31T18:04:00.000Z" },
      ],
    });

    const repos = "registered-repositories-heading";
    expect(cellValue(repos, "co-op/lighthouse", "Status")).toBe("Switched off by the sanction on your account. Contest the sanction Unregister");
    expect(cellValue(repos, "co-op/breakwater", "Status")).toBe("Unregistered on 2026-12-31 18:04 UTC. Register it again ");
    expect(cellValue(repos, "co-op/breakwater", "On the board")).toBeNull();
    for (const ownerName of ["co-op/lighthouse", "co-op/breakwater"]) {
      expect(cellValue(repos, ownerName, "Catalog")).toBe("Offer band / Delivered band");
    }
    expect(screen.getAllByRole("button", { name: /^Unregister / }).map((button) => button.getAttribute("aria-label")))
      .toEqual(["Unregister co-op/harbour", "Unregister co-op/harbour on gitlab.com", "Unregister co-op/lighthouse"]);
  });

  it("shows repository visibility as display text, never the stored form", () => {
    renderDashboard({
      registeredRepositories: [
        registered("repo-1", "co-op/harbour"),
        { ...registered("repo-2", "co-op/lighthouse"), visibility: "PRIVATE" },
      ],
    });

    const repos = "registered-repositories-heading";
    expect(cellValue(repos, "co-op/harbour", "Visibility")).toBe("Public");
    expect(cellValue(repos, "co-op/lighthouse", "Visibility")).toBe("Private");
    expect(screen.queryByText(/PUBLIC|PRIVATE/)).not.toBeInTheDocument();
  });

  it("renders the Account audit section beside the three list grids when an audit is open", () => {
    renderDashboard({
      openClaims: [{
        id: "claim-1",
        repositoryName: "co-op/harbour",
        issueNumber: 17,
        title: "Close the lock",
        url: "https://github.com/co-op/harbour/issues/17",
        assigneeGitHubLogin: "mira",
        openingName: "Offer band",
        openingLabel: "shoal",
        reservePoints: 7,
      }],
      registeredRepositories: [registered("repo-1", "co-op/harbour")],
      enforcementNotices: [{
        id: "notice-1",
        priorState: "RECALIBRATING",
        newState: "ACTIVE",
        reason: "Sustained overestimate pattern.",
        createdAt: "2026-09-02T00:00:00.000Z",
      }],
      openAudit: { id: "audit-1", openedAt: "2026-09-06T00:00:00.000Z" },
    });

    // The audit section's presence rides the open audit alone; the three
    // grids render beside it, and the audit keeps its own heading.
    const section = sectionFor("account-audit-heading");
    expect(within(section).getByRole("heading", { name: "Account audit" })).toBeVisible();
  });

  it("lists the issues the member claimed and the opening labels that do not count", () => {
    renderDashboard({
      claimedIssues: [{ id: "issue-5", repositoryName: "co-op/quay", issueNumber: 5, title: "Mend the net",
        url: "https://github.com/co-op/quay/issues/5", openingName: "Offer band", openingLabel: "shoal", alreadySettled: false },
        { id: "issue-6", repositoryName: "co-op/quay", issueNumber: 6, title: "Mend it again",
          url: "https://github.com/co-op/quay/issues/6", openingName: "Offer band", openingLabel: "shoal", alreadySettled: true }],
      refusedOpeningLabels: [
        { repositoryName: "co-op/harbour", forgeIssueId: 71, issueNumber: 7, issueTitle: "Chart the reef", issueUrl: "https://github.com/co-op/harbour/issues/7",
          openingLabel: "deep", openingLabelActorLogin: null, reason: "Applied too late." },
        { repositoryName: "co-op/unread", forgeIssueId: 72, issueNumber: null, issueTitle: null, issueUrl: null,
          openingLabel: "deep", openingLabelActorLogin: "helper", reason: "Applied by `helper`." },
      ],
    });

    expect(cellValue("claimed-issues-heading", "Mend the net", "Catalog")).toBe("Offer band: shoal");
    expect(cellValue("claimed-issues-heading", "Mend it again", "Credits")).toMatch(/^None: the issue is already settled/);
    expect(screen.getAllByText(/the issue is already settled/)).toHaveLength(1);
    expect(cellValue("refused-opening-labels-heading", "Chart the reef", "Reason")).toBe("Applied too late.");
    expect(cellValue("refused-opening-labels-heading", "co-op/unread", "Reason")).toBe("Applied by `helper`.");
    expect(screen.getByRole("link", { name: "co-op/harbour #7: Chart the reef" })).toHaveAttribute("href", "https://github.com/co-op/harbour/issues/7");
  });

  it("lists claimed issues without a price, and a sponsor's own with their total", () => {
    renderDashboard({
      unpricedClaims: [{ repositoryName: "co-op/quay", issueNumber: 8, title: "Splice the rope", url: "https://github.com/co-op/quay/issues/8" }],
      unpricedIssues: { total: 12, newest: [
        { repositoryName: "co-op/harbour", issueNumber: 9, title: "Paint the pier", url: "https://github.com/co-op/harbour/issues/9", assigneeGitHubLogin: "holder" }] },
    });

    expect(cellValue("claimed-issues-heading", "Splice the rope", "Credits")).toMatch(/^None: the issue has no opening label that counts/);
    expect(screen.queryByText("No open issue of another member is assigned to you.")).toBeNull();
    expect(cellValue("unpriced-issues-heading", "Paint the pier", "Assignee")).toBe("holder");
    expect(sectionFor("unpriced-issues-heading")).toHaveTextContent(/12 of your open issues have no opening label/);
  });

  it("keeps the three list sections' empty states rendering without any list item", () => {
    renderDashboard();

    // Structurally: each section still stands, carries its rendered empty
    // copy, and holds no grid rows.
    for (const labelledBy of [
      "open-claims-heading",
      "registered-repositories-heading",
      "enforcement-notices-heading",
    ]) {
      const section = sectionFor(labelledBy);
      expect(within(section).queryAllByRole("listitem")).toHaveLength(0);
      expect(section.querySelectorAll("p").length).toBeGreaterThan(0);
    }
  });

  it("renders positive, negative, and zero balances without inventing a floor", () => {
    const { rerender } = render(
      <BalanceCard sponsoring
        dashboard={{
          ...emptyDashboard(),
          settledBalance: 3,
          earnedTotal: 3,
          givenTotal: 0,
          reservedPoints: 0,
          availableHeadroom: 3,
        }}
      />,
    );
    expect(screen.getByText("+3")).toBeVisible();

    rerender(
      <BalanceCard sponsoring
        dashboard={{
          ...emptyDashboard(),
          settledBalance: -2,
          earnedTotal: 1,
          givenTotal: 3,
          reservedPoints: 4,
          availableHeadroom: -6,
        }}
      />,
    );
    expect(screen.getByText("−2")).toBeVisible();
    expect(ledgerTotalValues()).toEqual(["1", "3", "4", "−6"]);

    rerender(
      <BalanceCard sponsoring
        dashboard={{
          ...emptyDashboard(),
          settledBalance: 0,
          earnedTotal: 5,
          givenTotal: 5,
          reservedPoints: 0,
          availableHeadroom: 0,
        }}
      />,
    );
    expect(document.querySelector(".balance-number")?.textContent).toBe("0");
    expect(ledgerTotalValues()).toEqual(["5", "5", "0", "0"]);
  });

  it("renders a negative balance whose magnitude rounds to zero as a bare 0", () => {
    render(
      <BalanceCard sponsoring
        dashboard={{
          ...emptyDashboard(),
          settledBalance: -0.004,
          earnedTotal: 1,
          givenTotal: 0,
          reservedPoints: 0,
          availableHeadroom: 1,
        }}
      />,
    );

    // The magnitude formats to "0" at two fractional digits, so prefixing the
    // minus sign reads "−0" — the shared formatter pins that case to a bare 0.
    expect(document.querySelector(".balance-number")?.textContent).toBe("0");
  });

  it("renders negative headroom whose magnitude rounds to zero as a bare 0", () => {
    render(
      <BalanceCard sponsoring
        dashboard={{
          ...emptyDashboard(),
          settledBalance: 0,
          earnedTotal: 1,
          givenTotal: 0,
          reservedPoints: 0,
          availableHeadroom: -0.004,
        }}
      />,
    );

    // The headroom's magnitude formats to "0" at two fractional digits, so
    // prefixing the minus sign reads "−0" — the unsigned formatter carries the
    // same zero-magnitude pin as its signed twin.
    expect(ledgerTotalValues()).toEqual(["1", "0", "0", "0"]);
  });

  it("renders each ledger total's value alone under its term", () => {
    render(
      <BalanceCard sponsoring
        dashboard={{
          ...emptyDashboard(),
          settledBalance: 12,
          earnedTotal: 19,
          givenTotal: 7,
          reservedPoints: 4,
          availableHeadroom: 8,
        }}
      />,
    );

    // The term carries the field name and the value carries only the value —
    // the figure itself never repeats the term as a prefix.
    expect(ledgerTotalTerms()).toEqual(["Earned", "Given", "Reserved", "Available headroom"]);
    expect(ledgerTotalValues()).toEqual(["19", "7", "4", "8"]);
  });

  it("keeps moderator navigation and controls out of member sessions", () => {
    const { rerender } = render(
      <AppShell memberName="Lin" isModerator={false}>
        <h1>Member view</h1>
      </AppShell>,
    );
    expect(screen.queryByRole("link", { name: "Moderation" })).not.toBeInTheDocument();

    rerender(
      <AppShell memberName="Lin" isModerator>
        <h1>Moderator view</h1>
      </AppShell>,
    );
    expect(screen.getByRole("link", { name: "Moderation" })).toHaveAttribute("href", "/moderation");
  });

  it("places the account controls after the forge identities panel", () => {
    renderDashboard();

    const forge = sectionFor("forge-identities-heading");
    const controls = document.querySelector('section[aria-labelledby="account-controls-heading"]');
    expect(controls).not.toBeNull();
    expect(
      forge.compareDocumentPosition(controls!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      within(controls as HTMLElement).getByRole("button", { name: "Download export" }),
    ).toBeVisible();
    expect(
      within(controls as HTMLElement).getByRole("button", { name: "Delete account" }),
    ).toBeVisible();
  });

  it("wires the deletion sign-in into the account controls' re-authentication form", async () => {
    // Only the delete request answers; every other request stays pending so
    // no unrelated state lands during the case.
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === "/api/account" && init?.method === "DELETE"
        ? Promise.resolve(Response.json({ error: {
          code: "REAUTHENTICATION_REQUIRED", message: "route-message-sentinel",
        } }, { status: 403 }))
        : new Promise<Response>(() => {})));
    try {
      renderDashboard();
      const controls = sectionFor("account-controls-heading");
      fireEvent.change(within(controls).getByLabelText("Type your GitHub login to confirm"), {
        target: { value: "Ada" },
      });

      fireEvent.click(within(controls).getByRole("button", { name: "Delete account" }));
      fireEvent.click(await within(controls).findByRole("button", { name: "Confirm GitHub sign-in" }));

      await vi.waitFor(() => expect(confirmSignInForAccountDeletion).toHaveBeenCalledTimes(1), 30_000);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // The pre-confirm warning's seam: the page computes the two
  // booleans and passes them down; the controls panel renders the warning from
  // them alone.

  it("passes the last-live-moderator booleans through to the account controls' warning", () => {
    render(
      <DashboardContent
        memberName="Ada Lovelace"
        isModerator={false}
        isLastLiveModerator
        moderatorFloorConfigured={false}
        dashboard={emptyDashboard()}
      />,
    );

    const warning = within(sectionFor("account-controls-heading")).getByRole("status");
    expect(warning).toBeVisible();
    expect(warning.textContent).toContain("an operator adds a GitHub user id to MODERATOR_GITHUB_USER_IDS");
    expect(warning.textContent).toContain("No GitHub user id is configured");
  });

  it("shows no moderator warning on the dashboard for an ordinary account", () => {
    renderDashboard();

    expect(within(sectionFor("account-controls-heading")).queryByRole("status")).not.toBeInTheDocument();
  });
});

/** Renders the member's dashboard over the empty ledger, with only the fields a test states changed. */
function renderDashboard(overrides: Partial<DashboardProjection> = {}) {
  return render(
    <DashboardContent memberName="Ada Lovelace" isModerator={false} dashboard={{ ...emptyDashboard(), ...overrides }} />,
  );
}

function ledgerTotalTerms(): string[] {
  return Array.from(document.querySelectorAll("dl.ledger-totals dt")).map((dt) => dt.textContent);
}

function ledgerTotalValues(): string[] {
  return Array.from(document.querySelectorAll("dl.ledger-totals dd")).map((dd) => dd.textContent);
}

function registered(id: string, ownerName: string): RegisteredRepositoryProjection {
  return {
    id,
    ownerName,
    instanceUrl: null,
    visibility: "PUBLIC",
    active: true,
    unregisteredAt: null,
    openUnclaimedIssues: 12,
    issuesOnBoard: 3,
    openingName: "Offer band",
    actualName: "Delivered band",
    openingLabels: ["shoal", "delta"],
    unavailableReason: null,
    reconciliationState: "IDLE",
    reconciliationLastFailureAt: null,
  };
}

function sectionFor(labelledBy: string): HTMLElement {
  const section = document.querySelector(`section[aria-labelledby="${labelledBy}"]`);
  if (section === null) throw new Error(`no section labelled by ${labelledBy}`);
  return section as HTMLElement;
}

function listItem(labelledBy: string, rowKey: string): HTMLElement {
  const item = Array.from(sectionFor(labelledBy).querySelectorAll("li")).find(
    (li) => li.textContent?.includes(rowKey),
  );
  if (item === undefined) throw new Error(`no list item containing "${rowKey}" in ${labelledBy}`);
  return item;
}

/** The value under `term` in the row holding `rowKey`, or null when that row has no such cell. */
function cellValue(labelledBy: string, rowKey: string, term: string): string | null {
  for (const cell of listItem(labelledBy, rowKey).querySelectorAll("dl > div")) {
    if (cell.querySelector("dt")?.textContent === term) {
      return cell.querySelector("dd")?.textContent ?? "";
    }
  }
  return null;
}
