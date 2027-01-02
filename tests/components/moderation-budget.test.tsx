/** @vitest-environment jsdom */

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const loaders = vi.hoisted(() => ({
  audits: vi.fn(async () => []),
  history: vi.fn(async () => []),
  recalibrating: vi.fn(async () => []),
  banned: vi.fn(async () => []),
  openContests: vi.fn(async () => []),
  disputes: vi.fn<() => Promise<import("@/lib/moderation/closed-pr-dispute-service").ClosedPrDisputeRequest[]>>(async () => []),
  moderators: vi.fn<() => Promise<{ accountId: string; githubLogin: string; isConfigured: boolean }[]>>(async () => []),
  candidates: vi.fn<() => Promise<import("@/lib/dashboard/audit-candidates").AuditCandidateProjection[]>>(async () => []),
  repositories: vi.fn(async () => []),
  closures: vi.fn(async () => ({ queue: [], history: [] })),
  corrections: vi.fn(async () => []),
  creditIssued: vi.fn(async () => []),
  pickup: vi.fn(async () => ({
    outsideAssignedPostedPrice: 0, unassignedPostedPrice: 0,
    outsideAssignedIssueCount: 0, unassignedIssueCount: 0,
  })),
}));

vi.mock("next/navigation", async (importOriginal) => ({
  ...await importOriginal<typeof import("next/navigation")>(),
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("@/lib/auth/sign-out-action", () => ({ signOutAction: async () => {} }));
vi.mock("@/lib/dashboard/session", () => ({
  requireMemberPageSession: async () => ({
    user: { id: "moderator-1", role: "MODERATOR", name: "Moderator" },
  }),
  isModeratorSession: (session: { user: { role: string } }) => session.user.role === "MODERATOR",
}));
vi.mock("@/lib/dashboard/queries", () => ({
  listEnforcementHistory: loaders.history,
  listRecalibratingAccounts: loaders.recalibrating,
  listModerationRepositories: loaders.repositories,
  listUnwritableClosures: loaders.closures,
}));
vi.mock("@/lib/dashboard/settlement-calibration", () => ({ listOpenAudits: loaders.audits }));
vi.mock("@/lib/dashboard/audit-candidates", () => ({ listAuditCandidates: loaders.candidates }));
vi.mock("@/lib/dashboard/ledger-panels", () => ({ listCreditIssued: loaders.creditIssued, listPickup: loaders.pickup }));
vi.mock("@/lib/moderation/banned-accounts", () => ({ listBannedAccounts: loaders.banned }));
vi.mock("@/lib/moderation/sanction-contest-store", () => ({
  PostgresSanctionContestStore: class { listOpenContestRequests = loaders.openContests; },
}));
vi.mock("@/lib/moderation/closed-pr-dispute-store", () => ({
  PostgresClosedPrDisputeStore: class { listRequestsForModeration = loaders.disputes; },
}));
vi.mock("@/lib/moderation/postgres-store", () => ({
  PostgresModerationStore: class { listModerators = loaders.moderators; },
}));
vi.mock("@/lib/overrides/postgres-store", () => ({ PostgresSettlementOverrideStore: class {} }));
vi.mock("@/lib/overrides/service", () => ({
  SettlementOverrideService: class { listOpenRequests = loaders.corrections; },
}));

const storeKey = Symbol.for("overflow.github.graphql-budget");
let previousStore: PropertyDescriptor | undefined;
const reading = (remaining: number, limit: number | null, observedAt: string, resetAt: string) =>
  ({ remaining, limit, cost: 1, observedAt: new Date(observedAt), resetAt: new Date(resetAt) });
const candidate = (id: string, githubLogin: string) => ({ id, githubLogin, githubUserId: 1, enforcementState: "ACTIVE", selfWorkPairCount: 0, outsiderPairCount: 0, openAuditId: null });

beforeEach(async () => {
  previousStore = Object.getOwnPropertyDescriptor(globalThis, storeKey);
  vi.resetModules();
  vi.clearAllMocks();
  loaders.candidates.mockResolvedValue([]);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-07T14:15:00.000Z"));
  vi.stubEnv("OVERFLOW_GITHUB_GRAPHQL_BUDGET_RESERVE", "600");
  const { createGitHubGraphqlBudgetStore } = await import("@/lib/github/rate-limit-budget");
  const store = createGitHubGraphqlBudgetStore();
  store.record("sponsor-1", reading(42, 5000, "2026-09-07T14:15:00.000Z", "2026-09-07T15:00:00.000Z"));
  Reflect.set(globalThis, storeKey, store);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  if (previousStore) Object.defineProperty(globalThis, storeKey, previousStore);
  else Reflect.deleteProperty(globalThis, storeKey);
  // Release components dynamically loaded with this file's navigation mock.
  vi.resetModules();
});

describe("moderation budget integration", () => {
  it("contains a throwing assessment in the budget section alone", async () => {
    const budget = await import("@/lib/github/rate-limit-budget");
    vi.spyOn(budget, "assessGraphqlBudget").mockImplementation(() => {
      throw new Error("assessment failed");
    });
    const { default: ModerationPage } = await import("@/app/moderation/page");
    const { container } = render(await ModerationPage());

    expect(Array.from(container.querySelectorAll("section"), node => node.getAttribute("aria-labelledby"))).toEqual([
      "moderation-title", "open-audit-heading", "no-audits-heading",
      "settlement-corrections-heading", "unwritable-closures-heading",
      "recalibrating-heading", "banned-heading", "sanction-contests-heading",
      "closed-pr-disputes-heading", "moderators-heading",
      "unwritable-closure-history-heading", "enforcement-history-heading", "credit-issued-heading", "pickup-heading", "github-budget-heading",
    ]);
    expect(screen.queryByTestId("github-budget-panel")).toBeNull();
    const indicator = container.querySelector('[aria-labelledby="github-budget-heading"] > p');
    expect(indicator).toBeVisible();
    expect((indicator?.textContent ?? "").trim()).not.toBe("");
    // The sanction-contests section keeps its intro paragraph directly after
    // its heading and ahead of the queue it introduces — the region's
    // structure only, never the paragraph's wording: it is hand-written prose
    // (it states what a granted contest does to the sanction, matching the
    // decision control beside the queue), and this pin holds its place, not
    // its sentence.
    const contestsSection = container.querySelector('[aria-labelledby="sanction-contests-heading"]');
    expect(contestsSection).not.toBeNull();
    const contestsIntro = contestsSection!.querySelector("h2 + p");
    expect(contestsIntro).not.toBeNull();
    expect((contestsIntro?.textContent ?? "").trim()).not.toBe("");
    for (const loader of Object.values(loaders)) expect(loader).toHaveBeenCalledTimes(1);
  });

  it("renders a cited audit as its record count with the records and no sample window", async () => {
    loaders.audits.mockResolvedValueOnce([{
      id: "audit-1", targetAccountId: "account-1", targetLogin: "target", reporterLogin: "reporter", repositoryName: null,
      openedAt: "2026-09-07T14:00:00.000Z", settledSampleSize: null, differenceBetweenMeans: 0,
      citedRecords: [{ id: "record-a" }, { id: "record-b" }],
    }] as never);
    const { default: ModerationPage } = await import("@/app/moderation/page");
    const { container } = render(await ModerationPage());
    const row = container.querySelector('[aria-labelledby="open-audits-heading"] li') as HTMLElement;
    expect(row).toHaveTextContent("target · reported by reporter · 2 cited records · all repositories");
    expect(within(row).queryByText(/Window:/)).toBeNull();
    expect(within(row).getByText("Cited evidence")).toBeInTheDocument();
    expect(row.querySelector("pre")).toHaveTextContent(/record-a[\s\S]*record-b/);
  });

  it.each([
    ["recalibrating", "recalibrating-heading", "Reactivate account", 1],
    ["banned", "banned-heading", "Reverse ban", 0],
  ] as const)("offers the lift of a %s account only where the sanction is its own, and otherwise names the owner", async (list, heading, lift, adjustments) => {
    vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise(() => {}));
    loaders[list].mockResolvedValueOnce([
      { id: "account-1", githubLogin: "own", confirmedPatternCount: 2, ownSanction: true, ownerLogins: ["lead"] },
      { id: "account-2", githubLogin: "derived", confirmedPatternCount: 1, ownSanction: false, ownerLogins: ["lead"] },
    ] as never);
    const { default: ModerationPage } = await import("@/app/moderation/page");
    const { container } = render(await ModerationPage());
    const rows = [...container.querySelectorAll<HTMLElement>(`[aria-labelledby="${heading}"] li`)];
    expect(rows.map((row) => within(row).queryAllByRole("button", { name: lift }).length)).toEqual([1, 0]);
    expect(rows.map((row) => within(row).queryAllByText("lead").length)).toEqual([0, 1]);
    expect(rows.map((row) => within(row).queryAllByRole("region", { name: /credit adjustment/ }).length)).toEqual([adjustments, adjustments]);
    expect(rows[1]).toHaveTextContent("derived · 1 confirmed patterns");
  });

  it("expires a hold using the clock of each page render", async () => {
    const { default: ModerationPage } = await import("@/app/moderation/page");
    render(await ModerationPage());
    expect(screen.getByTestId("github-budget-panel")).toHaveAttribute("data-budget-state", "BELOW_RESERVE");

    cleanup();
    vi.setSystemTime(new Date("2026-09-07T15:00:00.001Z"));
    render(await ModerationPage());
    expect(screen.getByTestId("github-budget-panel")).toHaveAttribute("data-budget-state", "UNKNOWN");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("reads the current store and reserve on every page render", async () => {
    const { gitHubGraphqlBudget } = await import("@/lib/github/rate-limit-budget");
    const store = gitHubGraphqlBudget();
    const read = vi.spyOn(store, "read");
    const shows = (state: string, remaining: number, reserve: number, times: [string, string][]) => {
      expect(screen.getByTestId("github-budget-panel")).toHaveAttribute("data-budget-state", state);
      expect(screen.getByTestId("github-budget-remaining").textContent).toBe(String(remaining));
      expect(screen.getByTestId("github-budget-reserve").textContent).toBe(String(reserve));
      const shown = [...screen.getByTestId("github-budget-panel").querySelectorAll("dl > dd > time")];
      expect(shown.map((time) => [time.textContent, time.getAttribute("datetime")])).toEqual(times);
      for (const time of shown) expect(time).toBeVisible();
    };
    const { default: ModerationPage } = await import("@/app/moderation/page");
    render(await ModerationPage());

    expect(read).toHaveBeenCalledExactlyOnceWith("sponsor-1", { reserve: 600, now: new Date("2026-09-07T14:15:00.000Z") });
    shows("BELOW_RESERVE", 42, 600, [["2026-09-07 15:00 UTC", "2026-09-07T15:00:00.000Z"], ["2026-09-07 14:15 UTC", "2026-09-07T14:15:00.000Z"]]);
    expect(screen.getByTestId("github-budget-limit")).toHaveTextContent(/^5000$/);

    cleanup();
    vi.stubEnv("OVERFLOW_GITHUB_GRAPHQL_BUDGET_RESERVE", "800");
    vi.setSystemTime(new Date("2026-09-07T15:01:00.000Z"));
    store.record("sponsor-1", reading(4200, null, "2026-09-07T15:01:00.000Z", "2026-09-07T16:00:00.000Z"));
    render(await ModerationPage());

    expect(read).toHaveBeenCalledTimes(2);
    shows("AVAILABLE", 4200, 800, [["2026-09-07 16:00 UTC", "2026-09-07T16:00:00.000Z"], ["2026-09-07 15:01 UTC", "2026-09-07T15:01:00.000Z"]]);
    expect(screen.queryByTestId("github-budget-limit")).toBeNull();
  });
  it("attributes each reading and distinguishes no owners from a known unobserved owner", async () => {
    const { gitHubGraphqlBudget, createGitHubGraphqlBudgetStore } = await import("@/lib/github/rate-limit-budget");
    const store = gitHubGraphqlBudget();
    store.record("sponsor-2", { remaining: 4200, limit: null, cost: 1,
      resetAt: new Date("2026-09-07T16:00:00Z"), observedAt: new Date("2026-09-07T14:16:00Z") });
    store.noteState("sponsor-3", "UNKNOWN");
    loaders.candidates.mockResolvedValue([candidate("sponsor-1", "octocat"), candidate("sponsor-2", "hubot")]);
    const { default: ModerationPage } = await import("@/app/moderation/page");
    render(await ModerationPage());
    const panels = screen.getAllByTestId("github-budget-panel");
    expect(panels).toHaveLength(3);
    for (const [index, owner, name, state, remaining] of [
      [0, "sponsor-1", "octocat", "BELOW_RESERVE", "42"],
      [1, "sponsor-2", "hubot", "AVAILABLE", "4200"],
      [2, "sponsor-3", "a deleted account", "UNKNOWN", null],
    ] as const) {
      const panel = panels[index];
      expect(panel).toHaveAttribute("data-budget-owner", owner);
      expect(panel).toHaveAttribute("data-budget-state", state);
      expect(within(panel).getByTestId("github-budget-owner")).toHaveTextContent(name);
      expect(within(panel).getByTestId("github-budget-owner")).toBeVisible();
      if (remaining === null) expect(within(panel).queryByTestId("github-budget-remaining")).toBeNull();
      else expect(within(panel).getByTestId("github-budget-remaining").textContent).toBe(remaining);
    }
    cleanup();
    Reflect.set(globalThis, storeKey, createGitHubGraphqlBudgetStore());
    render(await ModerationPage());
    expect(screen.queryByTestId("github-budget-panel")).toBeNull();
    const empty = screen.getByTestId("github-budget-empty");
    expect(empty).toBeVisible();
    expect(empty).toHaveAttribute("data-budget-state", "UNKNOWN");
    expect((empty.textContent ?? "").trim()).not.toBe("");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("does not show an account's id when the logins cannot be read", async () => {
    loaders.candidates.mockRejectedValue(new Error("no database"));
    const { default: ModerationPage } = await import("@/app/moderation/page");
    render(await ModerationPage());
    expect(screen.getByTestId("github-budget-panel")).toHaveAttribute("data-budget-owner", "sponsor-1");
    expect(screen.getByTestId("github-budget-owner")).not.toHaveTextContent("sponsor-1");
    expect(screen.getByTestId("github-budget-owner")).toBeVisible();
  });
});
