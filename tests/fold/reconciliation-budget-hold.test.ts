import { memoryPass } from "./reconciliation-walk-fixture";
import { spawnSync } from "node:child_process";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ReconciliationSweepControl } from "@/lib/fold/sweep-pass";
import { createReconciliationBudgetGate, reconciliationBudgetHoldUntil } from "@/lib/fold/reconciliation-budget";
import { reconcileRepository, type ReconciliationDependencies, type ReconciliationStore } from "@/lib/fold/reconcile";
import { DEFAULT_DIFF_ONLY_BACKLOG, readDiffOnlyBacklogThreshold } from "@/lib/fold/repository-size";
import { validDifficultyScheme } from "../support/difficulty-scheme";
import {
  drainReconciliationJobs,
  runNextReconciliationJob,
  type ReconciliationWorkerDependencies,
  type ReconciliationWorkerStore,
} from "@/lib/fold/reconciliation-worker";
import * as budgets from "@/lib/github/rate-limit-budget";
import { GitHubApiError, GitHubGateway } from "@/lib/github/client";
import { RECONCILIATION_EVIDENCE_FORMAT } from "@/lib/fold/reconciliation-evidence";
import { verifiedRepositoryPayload } from "../support/verified-repository";

const now = new Date("2026-09-07T10:00:00Z");
const resetAt = new Date("2026-09-07T11:00:00Z");
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  vi.doUnmock("@/lib/fold/reconciliation-worker");
  vi.doUnmock("@/lib/fold/sweep");
  vi.doUnmock("@/lib/fold/postgres-store");
  vi.doUnmock("@/lib/fold/reconcile-as-sponsor");
  vi.doUnmock("@/lib/fold/abandoned-runs");
  vi.resetModules();
});

function reading(remaining: number, observedAt = now): budgets.GitHubGraphqlBudgetReading {
  return { remaining, limit: 5000, cost: 1, resetAt, observedAt };
}

function fixture(remaining?: number) {
  const budgetStore = budgets.createGitHubGraphqlBudgetStore();
  if (remaining !== undefined) budgetStore.record("sponsor-1", reading(remaining));
  const store = {
    claimNextReconciliationJob: vi.fn<ReconciliationWorkerStore["claimNextReconciliationJob"]>(async () => ({
      id: "job-1", repositoryId: "repository-1", reason: "SWEEP" as const,
      attemptCount: 1, leaseToken: "lease-1", rederivationRequestedAt: null, rederivationGeneration: 0, sweepGeneration: null,
    })),
    renewReconciliationJobLease: vi.fn(async () => true),
    completeReconciliationJob: vi.fn<ReconciliationWorkerStore["completeReconciliationJob"]>(async () => true),
    deferReconciliationJob: vi.fn(async () => true),
    retryReconciliationJob: vi.fn(async () => true),
    failReconciliationJob: vi.fn(async () => true),
    getReconciliationCooldown: vi.fn(async () => null),
  } satisfies ReconciliationWorkerStore;
  // This spy observes admitted GitHub work; every test goes through the real fold.
  const reconcile = vi.fn<ReconciliationDependencies["github"]["getRepositoryById"]>(async () => null);
  const onBudgetChange = vi.fn();
  const fold: ReconciliationDependencies = {
    store: {
      assessReconciliationFairness: vi.fn<ReconciliationStore["assessReconciliationFairness"]>(async () => ({
        state: "ADMITTED", holdUntil: null, usage: { debt: 0, measuredAt: now, ratePerSecond: 1 },
      })),
      getReconciliationEvidence: async () => null,
      getDirtyReconciliationSubjects: async () => [],
      discardDirtyReconciliationSubject: async () => {},
      withRepositoryReconciliation: async (_id, work) => work(),
      getRepository: async () => ({ disputePullRequests: [], id: "repository-1", githubRepositoryId: 4242, ownerName: "octo/overflow",
        registeredAt: "2026-09-07T09:00:00Z", active: true, difficultyScheme: validDifficultyScheme(),
        difficultySchemeVersions: [],
        sponsor: { id: "sponsor-1", githubUserId: 1, githubLogin: "octo", enforcementState: "ACTIVE" } }),
      getReconciliationCooldown: async () => null,
      setReconciliationCooldown: async () => {},
      getGitHubAccessToken: vi.fn<ReconciliationStore["getGitHubAccessToken"]>(async () => "test-token"),
      hasDerivedRowsBelowFoldRevision: async () => false,
      beginRun: vi.fn(async () => "run-1"), completeRun: async () => {},
      findUsersByGitHubUserIds: async () => [],
      materialize: async () => ({ adds: 0, changes: 0, removals: 0 }),
      failRun: vi.fn(async () => {}), holdRun: vi.fn<ReconciliationStore["holdRun"]>(async () => {}),
      recordVerifiedRepositoryIdentity: async () => {}, markRepositoryUnavailable: async () => {},
      findForgeIdentitiesByForgeUserIds: async () => [],
    },
    github: { getRepositoryById: reconcile, listIssues: async () => [], listOpenIssueIds: async () => [],
      getIssue: async () => null, getPullRequestClosingIssues: async () => [],
      getPullRequestReviews: async () => [], getPullRequestDiff: async () => "" },
    onBudgetChange, now: () => now,
    budget: createReconciliationBudgetGate({ store: budgetStore, reserve: 500 }),
  };
  const worker: ReconciliationWorkerDependencies = {
    store, reconcile: (id, options) => reconcileRepository(fold, id, options),
    now: () => fold.now!(), scheduleLeaseRenewal: () => () => {},
  };
  return { budgetStore, store, reconcile, onBudgetChange, fold, worker };
}

function pagedCostGateway(
  f: ReturnType<typeof fixture>,
  costs: readonly (number | null)[],
  finalRemaining = 4000,
  requests?: Array<{ operation: string; variables: Record<string, unknown> }>,
) {
  const materialize = vi.spyOn(f.fold.store, "materialize");
  let page = 0;
  f.fold.github = new GitHubGateway({ accessToken: "test-token", owner: "sponsor-1", budget: f.budgetStore,
    fetch: async (input, init) => {
      if (String(input).endsWith("/repositories/4242")) {
        return Response.json(verifiedRepositoryPayload(4242, "octo/overflow"));
      }
      if (new URL(String(input)).pathname.endsWith("/issues")) {
        requests?.push({ operation: "WalkSubjects", variables: Object.fromEntries(new URL(String(input)).searchParams) });
        return Response.json([]);
      }
      if (requests !== undefined && String(input).endsWith("/graphql")) {
        const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
        requests.push({ operation: /query (\w+)/.exec(body.query)![1]!, variables: body.variables });
      }
      const cost = costs[page++];
      const hasNextPage = page < costs.length;
      return Response.json({ data: {
        rateLimit: { remaining: hasNextPage ? 4000 : finalRemaining, limit: 5000,
          ...(cost === null ? {} : { cost }), resetAt: resetAt.toISOString() },
        repository: { issues: { nodes: [], pageInfo: { hasNextPage, endCursor: hasNextPage ? "next" : null } } },
      } });
    },
  });
  return materialize;
}

describe("reconciliation budget holds under the repository lock", () => {
  it("publishes the current fold's summed observed costs with its captured sponsor", async () => {
    const f = fixture(4000);
    const materialize = pagedCostGateway(f, [2, 3]);
    await expect(runNextReconciliationJob(f.worker)).resolves.toBe("RECONCILED");
    expect(materialize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      repositoryId: "repository-1",
      cost: { sponsorId: "sponsor-1", completedAt: now, observedCost: 5, observedResponses: 2, unmeasuredResponses: 0 },
    }));
  });

  it("publishes unknown cost with coverage for both unmeasured responses", async () => {
    const f = fixture(4000);
    const materialize = pagedCostGateway(f, [null, null]);
    await expect(runNextReconciliationJob(f.worker)).resolves.toBe("RECONCILED");
    expect(materialize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      cost: { sponsorId: "sponsor-1", completedAt: now, observedCost: null, observedResponses: 0, unmeasuredResponses: 2 },
    }));
  });

  it("records accumulated costs when the final page reaches the reserve", async () => {
    const f = fixture(4000);
    const materialize = pagedCostGateway(f, [2, 3], 499);
    await expect(runNextReconciliationJob(f.worker)).resolves.toBe("BUDGET_HELD");
    expect(materialize).not.toHaveBeenCalled();
    expect(f.fold.store.holdRun).toHaveBeenCalledExactlyOnceWith("run-1", "Reconciliation held for GraphQL budget.", "GRAPHQL_BUDGET", {
      sponsorId: "sponsor-1", observedCost: 5, observedResponses: 2, unmeasuredResponses: 0,
    });
    expect(f.fold.store.failRun).not.toHaveBeenCalled();
    expect(f.store.deferReconciliationJob).toHaveBeenCalledExactlyOnceWith("job-1", "lease-1", resetAt, 1);
  });

  it("records the sweep request budget when an admitted crawl exhausts its requests", async () => {
    const f = fixture(4000);
    const materialize = pagedCostGateway(f, [2, 3]);
    let requests = 0;
    f.fold.sweep = {
      spend: async () => ++requests <= 2 ? null : resetAt,
      openPass: async (input) => ({ ...memoryPass(), ...input }),
      discardPass: async () => {},
    };
    await expect(runNextReconciliationJob(f.worker)).resolves.toBe("BUDGET_HELD");
    expect(f.fold.store.beginRun).toHaveBeenCalledExactlyOnceWith("repository-1", { rederivation: false });
    expect(f.fold.store.holdRun).toHaveBeenCalledExactlyOnceWith("run-1", "Reconciliation held for the sweep request budget.", "SWEEP_REQUEST_BUDGET", null);
    expect(f.fold.store.failRun).not.toHaveBeenCalled();
    expect(materialize).not.toHaveBeenCalled();
    expect(f.store.deferReconciliationJob).toHaveBeenCalledExactlyOnceWith("job-1", "lease-1", resetAt, 1, true);
  });

  it("records no cost when a budget recheck holds before any GraphQL response", async () => {
    const f = fixture(4000);
    pagedCostGateway(f, [2]);
    f.fold.store.recordVerifiedRepositoryIdentity = async () => {
      f.budgetStore.record("sponsor-1", reading(499));
    };
    await expect(runNextReconciliationJob(f.worker)).resolves.toBe("BUDGET_HELD");
    expect(f.fold.store.holdRun).toHaveBeenCalledExactlyOnceWith(
      "run-1", "Reconciliation held for GraphQL budget.", "GRAPHQL_BUDGET", null,
    );
  });

  it("records accumulated costs when publication fails after the crawl", async () => {
    const f = fixture(4000);
    pagedCostGateway(f, [2, 3]);
    vi.spyOn(f.fold.store, "materialize").mockRejectedValue(new Error("publication failed"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(reconcileRepository(f.fold, "repository-1")).rejects.toThrow("Unable to reconcile repository.");
    expect(f.fold.store.failRun).toHaveBeenCalledExactlyOnceWith("run-1", "Reconciliation failed.", {
      sponsorId: "sponsor-1", observedCost: 5, observedResponses: 2, unmeasuredResponses: 0,
    });
    logged.mockRestore();
  });

  it("defers fairness for 30 seconds before credentials or run creation and retains rederivation", async () => {
    const f = fixture(4000);
    const held = new Date(now.getTime() + 30_000);
    f.fold.store.assessReconciliationFairness = vi.fn<ReconciliationStore["assessReconciliationFairness"]>(async () => ({ state: "HELD", holdUntil: held,
      usage: { debt: 100, measuredAt: now, ratePerSecond: 1 } }));
    f.store.claimNextReconciliationJob.mockResolvedValueOnce({ id: "job-1", repositoryId: "repository-1",
      reason: "SWEEP", attemptCount: 1, leaseToken: "lease-1", rederivationRequestedAt: now, rederivationGeneration: 2, sweepGeneration: null });
    await expect(runNextReconciliationJob(f.worker)).resolves.toBe("DEFERRED");
    expect(f.store.deferReconciliationJob).toHaveBeenCalledExactlyOnceWith("job-1", "lease-1", held, 1);
    expect(f.fold.store.getGitHubAccessToken).not.toHaveBeenCalled();
    expect(f.fold.store.beginRun).not.toHaveBeenCalled();
    expect(f.fold.store.holdRun).not.toHaveBeenCalled();
    expect(f.reconcile).not.toHaveBeenCalled();
    expect(f.store.retryReconciliationJob).not.toHaveBeenCalled();
    expect(f.store.failReconciliationJob).not.toHaveBeenCalled();
    expect(f.store.completeReconciliationJob).not.toHaveBeenCalled();
  });

  it("continues draining a cheap repository after a fairness hold", async () => {
    const f = fixture(4000);
    const held = new Date(now.getTime() + 30_000);
    const expensive = { id: "job-1", repositoryId: "repository-1", reason: "SWEEP" as const,
      attemptCount: 1, leaseToken: "lease-1", rederivationRequestedAt: now, rederivationGeneration: 2, sweepGeneration: null };
    f.store.claimNextReconciliationJob.mockResolvedValueOnce(expensive)
      .mockResolvedValueOnce({ ...expensive, id: "job-2", repositoryId: "repository-2", leaseToken: "lease-2",
        rederivationRequestedAt: null, rederivationGeneration: 0, sweepGeneration: null }).mockResolvedValueOnce(null);
    const repository = (await f.fold.store.getRepository("repository-1"))!;
    f.fold.store.getRepository = async (id) => ({ ...repository, id, githubRepositoryId: id === "repository-1" ? 4242 : 4243 });
    f.fold.store.assessReconciliationFairness = vi.fn<ReconciliationStore["assessReconciliationFairness"]>()
      .mockResolvedValueOnce({ state: "HELD", holdUntil: held, usage: { debt: 100, measuredAt: now, ratePerSecond: 1 } })
      .mockResolvedValueOnce({ state: "ADMITTED", holdUntil: null, usage: { debt: 0, measuredAt: now, ratePerSecond: 1 } });
    await expect(drainReconciliationJobs(f.worker, { maxJobs: 3 })).resolves.toEqual(["DEFERRED", "RECONCILED"]);
    expect(f.store.deferReconciliationJob).toHaveBeenCalledExactlyOnceWith("job-1", "lease-1", held, 1);
    expect(f.store.completeReconciliationJob).toHaveBeenCalledExactlyOnceWith("job-2", "lease-2", 0, null, 1);
    expect(f.store.retryReconciliationJob).not.toHaveBeenCalled();
    expect(f.store.failReconciliationJob).not.toHaveBeenCalled();
    expect(f.fold.store.beginRun).toHaveBeenCalledExactlyOnceWith("repository-2", { rederivation: false });
    expect(f.reconcile).toHaveBeenCalledExactlyOnceWith(4243);
  });

  it("keeps the reserve deadline ahead of fairness", async () => {
    const f = fixture(499);
    await expect(runNextReconciliationJob(f.worker)).resolves.toBe("BUDGET_HELD");
    expect(f.store.deferReconciliationJob).toHaveBeenCalledExactlyOnceWith("job-1", "lease-1", resetAt, 1);
    expect(f.fold.store.assessReconciliationFairness).not.toHaveBeenCalled();
    expect(f.fold.store.getGitHubAccessToken).not.toHaveBeenCalled();
    expect(f.fold.store.beginRun).not.toHaveBeenCalled();
    expect(f.fold.store.holdRun).not.toHaveBeenCalled();
  });

  it("bypasses fairness debt when the sponsor budget is UNKNOWN", async () => {
    const f = fixture();
    f.fold.store.assessReconciliationFairness = vi.fn<ReconciliationStore["assessReconciliationFairness"]>(async () => ({ state: "HELD",
      holdUntil: new Date(now.getTime() + 30_000), usage: { debt: 100, measuredAt: now, ratePerSecond: 1 } }));
    await expect(runNextReconciliationJob(f.worker)).resolves.toBe("RECONCILED");
    expect(f.fold.store.assessReconciliationFairness).not.toHaveBeenCalled();
    expect(f.reconcile).toHaveBeenCalledExactlyOnceWith(4242);
  });

  it.each(["expired", "invalid Date", "unrepresentable reset", "throwing reset", "negative remaining", "invalid observation"])(
    "bypasses fairness for an AVAILABLE assessment with %s", async (fault) => {
      const f = fixture(4000);
      const observed = { ...reading(4000), resetAt: new Date(resetAt) };
      if (fault === "expired") observed.resetAt = now;
      if (fault === "invalid Date") observed.resetAt = new Date("invalid");
      if (fault === "unrepresentable reset") observed.resetAt.getTime = () => Number.MAX_VALUE;
      if (fault === "throwing reset") Object.defineProperty(observed, "resetAt", { get: () => { throw new Error("unreadable reset"); } });
      if (fault === "negative remaining") observed.remaining = -1;
      if (fault === "invalid observation") observed.observedAt = new Date("invalid");
      f.fold.budget = { check: () => ({ state: "AVAILABLE", reading: observed, reserve: 500, changed: false, owner: "sponsor-1" }) };
      await expect(runNextReconciliationJob(f.worker)).resolves.toBe("RECONCILED");
      expect(f.fold.store.assessReconciliationFairness).not.toHaveBeenCalled();
      expect(f.reconcile).toHaveBeenCalledExactlyOnceWith(4242);
    },
  );

  it.each([null, now, new Date(now.getTime() - 1), new Date("invalid")])(
    "ignores an unusable fairness deadline %s", async (holdUntil) => {
      const f = fixture(4000);
      f.fold.store.assessReconciliationFairness = vi.fn<ReconciliationStore["assessReconciliationFairness"]>(async () => ({
        state: "HELD", holdUntil, usage: { debt: 100, measuredAt: now, ratePerSecond: 1 },
      }));
      await expect(runNextReconciliationJob(f.worker)).resolves.toBe("RECONCILED");
      expect(f.store.deferReconciliationJob).not.toHaveBeenCalled();
      expect(f.reconcile).toHaveBeenCalledExactlyOnceWith(4242);
    },
  );

  it("leaves assessment capture untouched when the admission clock is invalid", () => {
    const f = fixture(499);
    const capture = vi.fn();
    expect(reconciliationBudgetHoldUntil(f.fold, "sponsor-1", () => new Date("invalid"), capture)).toBeNull();
    expect(capture).not.toHaveBeenCalled();
    expect(f.onBudgetChange).not.toHaveBeenCalled();
  });

  it("completes an inactive repository without fairness or credentials", async () => {
    const f = fixture(4000);
    const repository = (await f.fold.store.getRepository("repository-1"))!;
    f.fold.store.getRepository = async () => ({ ...repository, active: false });
    vi.mocked(f.fold.store.getGitHubAccessToken).mockResolvedValue(null);
    await expect(runNextReconciliationJob(f.worker)).resolves.toBe("RECONCILED");
    expect(f.fold.store.assessReconciliationFairness).not.toHaveBeenCalled();
    expect(f.fold.store.getGitHubAccessToken).not.toHaveBeenCalled();
    expect(f.reconcile).not.toHaveBeenCalled();
    expect(f.store.completeReconciliationJob).toHaveBeenCalledExactlyOnceWith("job-1", "lease-1", 0, null, 1);
  });

  it("uses the single guarded admission assessment before diagnostics", async () => {
    const f = fixture(4000);
    const check = vi.spyOn(f.fold.budget!, "check");
    f.fold.onBudgetChange = () => { f.budgetStore.record("sponsor-1", reading(499)); };
    await expect(runNextReconciliationJob(f.worker)).resolves.toBe("RECONCILED");
    expect(check).toHaveBeenCalledExactlyOnceWith("sponsor-1", now);
    expect(f.fold.store.assessReconciliationFairness).toHaveBeenCalledExactlyOnceWith({
      repositoryId: "repository-1", sponsorId: "sponsor-1", now,
      budget: expect.objectContaining({ state: "AVAILABLE", reading: reading(4000), reserve: 500 }),
    });
  });

  it("preserves a reserve hold and diagnostics when assessment capture throws", () => {
    const f = fixture(499);
    const capture = vi.fn(() => { throw new Error("capture failed"); });
    expect(reconciliationBudgetHoldUntil(f.fold, "sponsor-1", () => now, capture)).toEqual(resetAt);
    expect(capture).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ state: "BELOW_RESERVE" }));
    expect(f.onBudgetChange).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ state: "BELOW_RESERVE", changed: true }));
  });

  it.each(["unreadable", "expired"])("captures UNKNOWN for an %s assessment", (mode) => {
    const f = fixture(499);
    f.fold.budget = { check: () => {
      if (mode === "unreadable") throw new Error("cannot observe");
      return { owner: "sponsor-1", state: "BELOW_RESERVE", reading: { ...reading(499), resetAt: now }, reserve: 500, changed: true };
    } };
    const capture = vi.fn();
    expect(reconciliationBudgetHoldUntil(f.fold, "sponsor-1", () => now, capture)).toBeNull();
    expect(capture).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ state: "UNKNOWN", reading: null, reserve: 500 }));
  });

  it("rechecks immediately before transport when the budget falls after admission", async () => {
    const { fold, worker, budgetStore } = fixture(500);
    const requests: string[] = [];
    fold.store.recordVerifiedRepositoryIdentity = async () => {
      budgetStore.record("sponsor-1", reading(499));
    };
    fold.github = new GitHubGateway({ accessToken: "test-token", owner: "sponsor-1", budget: budgetStore,
      fetch: async (input) => {
        requests.push(String(input));
        if (String(input).endsWith("/repositories/4242")) {
          return Response.json(verifiedRepositoryPayload(4242, "octo/overflow"));
        }
        return Response.json({ data: { repository: { issues: {
          nodes: [], pageInfo: { hasNextPage: false, endCursor: null },
        } } } });
      },
    });
    await expect(runNextReconciliationJob(worker)).resolves.toBe("BUDGET_HELD");
    expect(requests).toEqual(["https://api.github.com/repositories/4242"]);
  });

  it.each(["read", "record"] as const)("keeps transport and folding available when the mid-pass observer %s fails", async (fault) => {
    const { fold, worker, budgetStore } = fixture(500);
    let requests = 0;
    const materialize = vi.fn(fold.store.materialize);
    fold.store.materialize = materialize;
    fold.store.recordVerifiedRepositoryIdentity = async () => {
      vi.spyOn(budgetStore, fault).mockImplementation(() => { throw new Error("observer unavailable"); });
    };
    fold.github = new GitHubGateway({ accessToken: "test-token", owner: "sponsor-1", budget: budgetStore,
      fetch: async (input) => {
        if (String(input).endsWith("/repositories/4242")) {
          return Response.json(verifiedRepositoryPayload(4242, "octo/overflow"));
        }
        requests++;
        return Response.json({ data: { rateLimit: { remaining: 499, resetAt: resetAt.toISOString() },
          repository: { issues: { nodes: [], pageInfo: { hasNextPage: requests === 1, endCursor: "next" } } },
        } });
      },
    });
    await expect(runNextReconciliationJob(worker)).resolves.toBe("RECONCILED");
    expect(requests).toBe(2);
    expect(materialize).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("holds an admitted crawl after a low response (more pages: %s) and refunds its attempt", async (hasNextPage) => {
    const { fold, worker, budgetStore } = fixture(500);
    let requests = 0;
    let attempts = 0;
    let state = "PENDING";
    let runAfter = now;
    const runStates: string[] = [];
    const materialize = vi.fn(fold.store.materialize);
    const cooldown = vi.fn(fold.store.setReconciliationCooldown);
    fold.store.materialize = materialize;
    fold.store.setReconciliationCooldown = cooldown;
    fold.store.beginRun = async () => { runStates.push("RUNNING"); return "run-1"; };
    fold.store.failRun = async () => { runStates.push("FAILED"); };
    fold.store.holdRun = vi.fn(async () => { runStates.push("HELD"); });
    fold.store.completeRun = async () => { runStates.push("COMPLETED"); };
    fold.github = new GitHubGateway({ accessToken: "test-token", owner: "sponsor-1", budget: budgetStore,
      fetch: async (input) => {
        if (String(input).endsWith("/repositories/4242")) {
          return Response.json(verifiedRepositoryPayload(4242, "octo/overflow"));
        }
        requests++;
        return Response.json({ data: {
          rateLimit: { remaining: 499, resetAt: resetAt.toISOString() },
          repository: { issues: { nodes: [], pageInfo: {
            hasNextPage: hasNextPage && requests === 1, endCursor: "next",
          } } },
        } });
      },
    });
    worker.store.claimNextReconciliationJob = async () => {
      if (state !== "PENDING" || runAfter > now) return null;
      state = "RUNNING";
      attempts++;
      return { id: "job-1", repositoryId: "repository-1", reason: "SWEEP", attemptCount: attempts,
        leaseToken: "lease-1", rederivationRequestedAt: null, rederivationGeneration: 0, sweepGeneration: null };
    };
    worker.store.deferReconciliationJob = async (_id, _lease, deadline) => {
      state = "PENDING"; attempts--; runAfter = deadline; return true;
    };
    const result = await runNextReconciliationJob(worker);
    expect(requests).toBe(1);
    expect(materialize).not.toHaveBeenCalled();
    expect(result).toBe("BUDGET_HELD");
    expect(runStates).toEqual(["RUNNING", "HELD"]);
    expect(fold.store.holdRun).toHaveBeenCalledExactlyOnceWith("run-1", "Reconciliation held for GraphQL budget.", "GRAPHQL_BUDGET", {
      sponsorId: "sponsor-1", observedCost: null, observedResponses: 0, unmeasuredResponses: 1,
    });
    expect({ state, attempts, runAfter }).toEqual({ state: "PENDING", attempts: 0, runAfter: resetAt });
    expect(cooldown).not.toHaveBeenCalled();
    expect(worker.store.retryReconciliationJob).not.toHaveBeenCalled();
    expect(worker.store.completeReconciliationJob).not.toHaveBeenCalled();
    await expect(runNextReconciliationJob(worker)).resolves.toBe("IDLE");
  });

  it.each(["expired verdict", "exact reset", "unrepresentable default reading"])(
    "admits a due job with an unusable deadline from %s", async (fault) => {
      const { fold, worker, budgetStore, reconcile, onBudgetChange } = fixture(42);
      const reset = fault === "exact reset" ? now : new Date("2026-09-07T09:00:00Z");
      if (fault === "unrepresentable default reading") {
        const hostileDate = new Date(resetAt);
        hostileDate.getTime = vi.fn(() => Number.MAX_VALUE);
        budgetStore.record("sponsor-1", { ...reading(42), resetAt: hostileDate });
        vi.spyOn(budgets, "gitHubGraphqlBudget").mockReturnValue(budgetStore);
        delete fold.budget;
      } else {
        fold.budget = { check: vi.fn(() => ({ owner: "sponsor-1", state: "BELOW_RESERVE" as const,
          reading: { ...reading(42), resetAt: reset }, reserve: 500, changed: true })) };
      }
      // Model due-time selection, lease release and attempt refund. A past hold
      // immediately reclaims this job; an invalid date fails the deferral write.
      let state = "PENDING";
      let runAfter = now;
      let attempts = 0;
      const claim = vi.fn<ReconciliationWorkerStore["claimNextReconciliationJob"]>(async () => {
        if (state !== "PENDING" || runAfter.getTime() > now.getTime()) return null;
        state = "RUNNING";
        attempts++;
        return { id: "job-1", repositoryId: "repository-1", reason: "SWEEP", attemptCount: attempts, leaseToken: "lease-1", rederivationRequestedAt: null, rederivationGeneration: 0, sweepGeneration: null };
      });
      const defer = vi.fn<ReconciliationWorkerStore["deferReconciliationJob"]>(async (_id, _lease, deadline) => {
        deadline.toISOString();
        runAfter = deadline;
        state = "PENDING";
        attempts--;
        return true;
      });
      worker.store = { ...worker.store, claimNextReconciliationJob: claim, deferReconciliationJob: defer,
        completeReconciliationJob: vi.fn<ReconciliationWorkerStore["completeReconciliationJob"]>(async () => { state = "COMPLETED"; return true; }) };
      const clock = vi.fn(() => now);
      fold.now = clock;
      await expect(drainReconciliationJobs(worker, { maxJobs: 3 })).resolves.toEqual(["RECONCILED"]);
      expect(state).toBe("COMPLETED");
      expect(attempts).toBe(1);
      expect(defer).not.toHaveBeenCalled();
      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(worker.store.retryReconciliationJob).not.toHaveBeenCalled();
      expect(onBudgetChange).toHaveBeenCalledExactlyOnceWith({
        owner: "sponsor-1", state: "UNKNOWN", reading: null, reserve: 500, changed: true,
      });
    },
  );

  it.each(["null result", "non-callable check"])("contains native admission TypeError from %s in strict Node", (mode) => {
    const child = spawnSync(process.execPath, [
      "--unhandled-rejections=strict",
      "--import", "./scripts/register-path-aliases.ts", "--input-type=module", "--eval", `
        import { reconciliationBudgetHoldUntil } from './src/lib/fold/reconciliation-budget.ts';
        let hookCalls = 0, observations = 0;
        const dependencies = {
          budget: { get check() {
            ${mode === "null result" ? "return () => { observations++; return null; };" : "observations++; return 42;"}
          } },
          onBudgetChange() { hookCalls++; },
        };
        const now = () => new Date('2026-09-07T10:00:00Z');
        const outcomes = [reconciliationBudgetHoldUntil(dependencies, 'sponsor-1', now),
          reconciliationBudgetHoldUntil(dependencies, 'sponsor-1', now)];
        await new Promise(resolve => setImmediate(resolve));
        process.stdout.write(JSON.stringify({ outcomes, hookCalls, observations }));
      `,
    ], { cwd: process.cwd(), encoding: "utf8", timeout: 10_000 });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({ outcomes: [null, null], hookCalls: 0, observations: 2 });
  });

  it.each([
    { mode: "sync", brokenStream: false }, { mode: "async", brokenStream: false },
    { mode: "sync", brokenStream: true }, { mode: "async", brokenStream: true },
  ])("preserves admission under $mode hook inspection failure (stream fault: $brokenStream)", ({ mode, brokenStream }) => {
    const child = spawnSync(process.execPath, [
      "--no-warnings", "--unhandled-rejections=strict",
      "--import", "./scripts/register-path-aliases.ts", "--input-type=module", "--eval", `
        import { reconciliationBudgetHoldUntil, createReconciliationBudgetGate } from './src/lib/fold/reconciliation-budget.ts';
        import { createGitHubGraphqlBudgetStore } from './src/lib/github/rate-limit-budget.ts';
        const store = createGitHubGraphqlBudgetStore();
        store.record('sponsor-1', { remaining: 1, limit: 5000, cost: 1,
          observedAt: new Date('2026-09-07T10:00:00Z'), resetAt: new Date('2026-09-07T11:00:00Z') });
        const nativeError = console.error;
        const stderrDescriptor = Object.getOwnPropertyDescriptor(console, '_stderr');
        let inspected = 0, streamAccesses = 0;
        const failure = { [Symbol.for('nodejs.util.inspect.custom')]() {
          inspected++;
          if (${brokenStream}) Object.defineProperty(console, '_stderr', { configurable: true, get() {
            streamAccesses++; throw new Error('native console stream unavailable');
          }});
          throw new Error('cannot inspect hook failure');
        }};
        const fail = () => { throw failure; };
        const dependencies = {
          budget: createReconciliationBudgetGate({ store, reserve: 500 }),
          onBudgetChange: ${mode === "async" ? "async () => { await Promise.resolve(); fail(); }" : "fail"},
        };
        const now = () => new Date('2026-09-07T10:00:00Z');
        const outcomes = [reconciliationBudgetHoldUntil(dependencies, 'sponsor-1', now)];
        await Promise.resolve(); await Promise.resolve();
        Object.defineProperty(console, '_stderr', stderrDescriptor);
        await new Promise(resolve => setImmediate(resolve));
        outcomes.push(reconciliationBudgetHoldUntil(dependencies, 'sponsor-1', now));
        process.stdout.write(JSON.stringify({ outcomes, inspected, streamAccesses, nativeErrorUnchanged: console.error === nativeError }));
      `,
    ], { cwd: process.cwd(), encoding: "utf8", timeout: 10_000 });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({
      outcomes: [resetAt.toISOString(), resetAt.toISOString()], inspected: 1,
      streamAccesses: brokenStream ? 1 : 0, nativeErrorUnchanged: true,
    });
    if (!brokenStream) {
      expect(child.stderr.trim()).not.toBe("");
      expect(child.stderr.trim().split("\n")).toHaveLength(1);
    }
  });

  it("contains failure of the primitive-only reporting fallback too", async () => {
    const { fold, store, reconcile, worker } = fixture(499);
    fold.onBudgetChange = () => { throw new Error("hook failed"); };
    const logged = vi.spyOn(console, "error").mockImplementation(() => { throw new Error("console failed"); });
    await expect(runNextReconciliationJob(worker)).resolves.toBe("BUDGET_HELD");
    await expect(runNextReconciliationJob(worker)).resolves.toBe("BUDGET_HELD");
    expect(logged).toHaveBeenCalledTimes(2);
    expect(logged.mock.calls[0]).toEqual([expect.any(String), expect.any(Error)]);
    expect(logged.mock.calls[1]).toEqual([expect.any(String)]);
    expect(store.deferReconciliationJob).toHaveBeenCalledWith("job-1", "lease-1", resetAt, 1);
    expect(reconcile).not.toHaveBeenCalled();
  });

  it.each(["budget getter", "check getter", "check call", "state getter"])(
    "continues consecutive polls after an unreadable %s",
    async (boundary) => {
      const { fold, store, reconcile, worker } = fixture();
      const fault = vi.fn(() => { throw new Error(boundary); });
      if (boundary === "budget getter") Object.defineProperty(fold, "budget", { get: fault });
      if (boundary === "check getter") Object.defineProperty(fold.budget!, "check", { get: fault });
      if (boundary === "check call") fold.budget = { check: fault };
      if (boundary === "state getter") fold.budget = {
        check: () => Object.defineProperty({
          owner: "sponsor-1", state: "UNKNOWN" as const, reading: null, reserve: 500, changed: false,
        }, "state", { get: fault }),
      };
      for (let poll = 0; poll < 2; poll += 1) {
        await expect(runNextReconciliationJob(worker)).resolves.toBe("RECONCILED");
      }
      expect(fault).toHaveBeenCalledTimes(2);
      expect(store.claimNextReconciliationJob).toHaveBeenCalledTimes(2);
      expect(reconcile).toHaveBeenCalledTimes(2);
    },
  );

  it("retrieves the budget member once per poll", async () => {
    const { fold, worker } = fixture(499);
    const gate = fold.budget;
    const acquired = vi.fn(() => gate);
    Object.defineProperty(fold, "budget", { get: acquired });
    await expect(runNextReconciliationJob(worker)).resolves.toBe("BUDGET_HELD");
    expect(acquired).toHaveBeenCalledTimes(1);
  });

  it.each(["read getter", "read call", "resetAt getter", "remaining getter"])(
    "normalizes an unreadable assessment at %s and continues polls",
    async (boundary) => {
      const { budgetStore, store, reconcile, onBudgetChange, worker } = fixture(499);
      const fault = vi.fn(() => { throw new Error(boundary); });
      if (boundary === "read getter") Object.defineProperty(budgetStore, "read", { get: fault });
      if (boundary === "read call") budgetStore.read = fault;
      if (boundary === "resetAt getter" || boundary === "remaining getter") {
        Object.defineProperty(budgetStore.read("sponsor-1")!, boundary.split(" ")[0], { get: fault });
      }
      for (let poll = 0; poll < 2; poll += 1) {
        await expect(runNextReconciliationJob(worker)).resolves.toBe("RECONCILED");
      }
      expect(fault).toHaveBeenCalledTimes(2);
      expect(store.claimNextReconciliationJob).toHaveBeenCalledTimes(2);
      expect(reconcile).toHaveBeenCalledTimes(2);
      expect(onBudgetChange).toHaveBeenCalledExactlyOnceWith({
        owner: "sponsor-1", state: "UNKNOWN", reading: null, reserve: 500, changed: true,
      });
    },
  );

  it.each(["noteState getter", "noteState call", "changed getter"])(
    "preserves a low assessment when %s fails and continues held polls",
    async (boundary) => {
      const { fold, budgetStore, store, reconcile, worker } = fixture(499);
      const fault = vi.fn(() => { throw new Error(boundary); });
      if (boundary === "noteState getter") Object.defineProperty(budgetStore, "noteState", { get: fault });
      if (boundary === "noteState call") budgetStore.noteState = fault;
      if (boundary === "changed getter") fold.budget = {
        check: () => Object.defineProperty({
          owner: "sponsor-1", state: "BELOW_RESERVE" as const, reading: reading(499), reserve: 500, changed: false,
        }, "changed", { get: fault }),
      };
      for (let poll = 0; poll < 2; poll += 1) {
        await expect(runNextReconciliationJob(worker)).resolves.toBe("BUDGET_HELD");
      }
      expect(fault).toHaveBeenCalledTimes(2);
      expect(store.deferReconciliationJob).toHaveBeenCalledWith("job-1", "lease-1", resetAt, 1);
      expect(reconcile).not.toHaveBeenCalled();
    },
  );

  it.each(["store option", "reserve option", "shared-store default", "reserve default"])(
    "contains factory acquisition failure at %s and retries on the next poll",
    async (boundary) => {
      const { fold, store, reconcile, worker } = fixture();
      const fault = vi.fn(() => { throw new Error(boundary); });
      const options = {};
      if (boundary === "store option") Object.defineProperty(options, "store", { get: fault });
      if (boundary === "reserve option") Object.defineProperty(options, "reserve", { get: fault });
      if (boundary === "shared-store default") vi.spyOn(budgets, "gitHubGraphqlBudget").mockImplementation(fault);
      if (boundary === "reserve default") vi.spyOn(budgets, "readGraphqlBudgetReserve").mockImplementation(fault);
      fold.budget = createReconciliationBudgetGate(options);
      for (let poll = 0; poll < 2; poll += 1) {
        await expect(runNextReconciliationJob(worker)).resolves.toBe("RECONCILED");
      }
      expect(fault).toHaveBeenCalledTimes(2);
      expect(store.claimNextReconciliationJob).toHaveBeenCalledTimes(2);
      expect(reconcile).toHaveBeenCalledTimes(2);
    },
  );

  it("contains the real shared-store assignment failure during factory acquisition", async () => {
    const key = Symbol.for("overflow.github.graphql-budget");
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    const fault = vi.fn(() => { throw new Error("shared store cannot be assigned"); });
    Object.defineProperty(globalThis, key, { configurable: true, get: () => undefined, set: fault });
    try {
      const { fold, store, reconcile, worker } = fixture();
      fold.budget = createReconciliationBudgetGate();
      for (let poll = 0; poll < 2; poll += 1) {
        await expect(runNextReconciliationJob(worker)).resolves.toBe("RECONCILED");
      }
      expect(fault).toHaveBeenCalledTimes(2);
      expect(store.claimNextReconciliationJob).toHaveBeenCalledTimes(2);
      expect(reconcile).toHaveBeenCalledTimes(2);
    } finally {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  it("reaches GitHub through the real gateway when the shared observer is broken and later recovers", async () => {
    const key = Symbol.for("overflow.github.graphql-budget");
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    const fault = vi.fn(() => { throw new Error("shared store cannot be assigned"); });
    Object.defineProperty(globalThis, key, { configurable: true, get: () => undefined, set: fault });
    const request = vi.fn(async () => Response.json({ data: {
      rateLimit: { remaining: 499, limit: 5000, cost: 1, resetAt: resetAt.toISOString() },
      repository: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
    } }));
    try {
      const { fold, store, reconcile, worker } = fixture();
      fold.budget = createReconciliationBudgetGate();
      let gateway: GitHubGateway | undefined;
      const results: unknown[] = [];
      reconcile.mockImplementation(async () => {
        gateway ??= new GitHubGateway({ owner: "sponsor-1", accessToken: "test-token", fetch: request });
        results.push(await gateway.listIssues({ owner: "octo", name: "overflow" }));
        return null;
      });
      await expect(runNextReconciliationJob(worker)).resolves.toBe("RECONCILED");
      expect(request).toHaveBeenCalledTimes(1);
      expect(fault).toHaveBeenCalledTimes(2);

      Reflect.deleteProperty(globalThis, key);
      await expect(runNextReconciliationJob(worker)).resolves.toBe("RECONCILED");
      expect(request).toHaveBeenCalledTimes(2);
      expect(results).toEqual([[], []]);
      expect(budgets.gitHubGraphqlBudget().read("sponsor-1")).toMatchObject({ remaining: 499, resetAt });
      await expect(runNextReconciliationJob(worker)).resolves.toBe("BUDGET_HELD");
      expect(store.claimNextReconciliationJob).toHaveBeenCalledTimes(3);
      expect(store.completeReconciliationJob).toHaveBeenCalledTimes(2);
      expect(store.retryReconciliationJob).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  it("contains acquisition of process.env before reading the default reserve", () => {
    const previous = Object.getOwnPropertyDescriptor(process, "env")!;
    const fault = vi.fn(() => { throw new Error("environment unavailable"); });
    let check;
    try {
      Object.defineProperty(process, "env", { configurable: true, get: fault });
      check = createReconciliationBudgetGate({ store: budgets.createGitHubGraphqlBudgetStore() }).check("sponsor-1", now);
    } finally {
      Object.defineProperty(process, "env", previous);
    }
    expect(check).toMatchObject({ state: "UNKNOWN", reading: null });
    expect(fault).toHaveBeenCalledTimes(1);
  });

  it("keeps a queue-store claim failure outside budget containment", async () => {
    const { store, reconcile, worker } = fixture();
    const failure = new Error("queue unavailable");
    store.claimNextReconciliationJob.mockRejectedValue(failure);
    await expect(runNextReconciliationJob(worker)).rejects.toBe(failure);
    expect(store.claimNextReconciliationJob).toHaveBeenCalledTimes(1);
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("defers a claimed job below the reserve without starting a run or reaching GitHub", async () => {
    const { fold, store, reconcile, worker } = fixture(499);
    await expect(runNextReconciliationJob(worker)).resolves.toBe("BUDGET_HELD");
    expect(store.deferReconciliationJob).toHaveBeenCalledWith("job-1", "lease-1", resetAt, 1);
    expect(reconcile).not.toHaveBeenCalled();
    expect(store.retryReconciliationJob).not.toHaveBeenCalled();
    expect(fold.store.beginRun).not.toHaveBeenCalled();
  });

  it("claims and reconciles at exactly the reserve", async () => {
    const { store, reconcile, worker } = fixture(500);
    await expect(runNextReconciliationJob(worker)).resolves.toBe("RECONCILED");
    expect(store.claimNextReconciliationJob).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledWith(4242);
    expect(store.completeReconciliationJob).toHaveBeenCalledWith("job-1", "lease-1", 0, null, 1);
  });

  it("claims when there has been no budget reading", async () => {
    const { store, worker } = fixture();
    await expect(runNextReconciliationJob(worker)).resolves.toBe("RECONCILED");
    expect(store.claimNextReconciliationJob).toHaveBeenCalledTimes(1);
  });

  it("releases a hold exactly at resetAt", async () => {
    const { fold, store, onBudgetChange, worker } = fixture(0);
    await expect(runNextReconciliationJob(worker)).resolves.toBe("BUDGET_HELD");
    fold.now = () => resetAt;
    await expect(runNextReconciliationJob(worker)).resolves.toBe("RECONCILED");
    expect(store.claimNextReconciliationJob).toHaveBeenCalledTimes(2);
    expect(onBudgetChange).toHaveBeenLastCalledWith(expect.objectContaining({
      state: "UNKNOWN", changed: true,
    }));
  });

  it("holds on a low default observation when no gate is injected", async () => {
    const { fold, store, budgetStore, worker } = fixture(42);
    vi.spyOn(budgets, "gitHubGraphqlBudget").mockReturnValue(budgetStore);
    const read = vi.spyOn(budgetStore, "read");
    delete fold.budget;
    await expect(runNextReconciliationJob(worker)).resolves.toBe("BUDGET_HELD");
    expect(read).toHaveBeenCalledExactlyOnceWith("sponsor-1", { reserve: 500, now });
    expect(store.claimNextReconciliationJob).toHaveBeenCalledTimes(1);
    expect(store.deferReconciliationJob).toHaveBeenCalledExactlyOnceWith("job-1", "lease-1", resetAt, 1);
  });

  it("reports only entering and leaving a hold across fresh drains", async () => {
    const { fold, budgetStore, store, onBudgetChange, worker } = fixture(499);
    for (let poll = 0; poll < 3; poll += 1) {
      fold.budget = createReconciliationBudgetGate({ store: budgetStore, reserve: 500 });
      await expect(drainReconciliationJobs(worker, { maxJobs: 1 })).resolves.toEqual(["BUDGET_HELD"]);
    }
    expect(onBudgetChange).toHaveBeenCalledTimes(1);
    expect(onBudgetChange).toHaveBeenLastCalledWith({
      owner: "sponsor-1", state: "BELOW_RESERVE", reading: reading(499), reserve: 500, changed: true,
    });
    expect(store.deferReconciliationJob).toHaveBeenCalledWith("job-1", "lease-1", resetAt, 1);

    budgetStore.record("sponsor-1", { ...reading(1000, new Date("2026-09-07T11:01:00Z")),
      resetAt: new Date("2026-09-07T12:00:00Z") });
    fold.now = () => new Date("2026-09-07T11:01:00Z");
    fold.budget = createReconciliationBudgetGate({ store: budgetStore, reserve: 500 });
    await expect(drainReconciliationJobs(worker, { maxJobs: 1 })).resolves.toEqual(["RECONCILED"]);
    await expect(drainReconciliationJobs(worker, { maxJobs: 1 })).resolves.toEqual(["RECONCILED"]);
    expect(onBudgetChange).toHaveBeenCalledTimes(2);
    expect(onBudgetChange).toHaveBeenLastCalledWith(expect.objectContaining({
      state: "AVAILABLE", changed: true,
    }));
  });

  it("contains and reports a throwing transition hook", async () => {
    const { fold, store, worker } = fixture(499);
    const failure = new Error("reporter unavailable");
    fold.onBudgetChange = () => { throw failure; };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(runNextReconciliationJob(worker)).resolves.toBe("BUDGET_HELD");
    expect(store.deferReconciliationJob).toHaveBeenCalledWith("job-1", "lease-1", resetAt, 1);
    expect(logged).toHaveBeenCalledWith(expect.any(String), failure);
  });

  it("allows an omitted transition hook", async () => {
    const { fold, worker } = fixture(499);
    delete fold.onBudgetChange;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(runNextReconciliationJob(worker)).resolves.toBe("BUDGET_HELD");
    expect(logged).not.toHaveBeenCalled();
  });

  it("continues a drain after a held job and records the deferral", async () => {
    const { fold, worker, store, reconcile } = fixture(499);
    const check = vi.spyOn(fold.budget!, "check");
    await expect(drainReconciliationJobs(worker, { maxJobs: 2 })).resolves.toEqual(["BUDGET_HELD", "BUDGET_HELD"]);
    expect(check).toHaveBeenNthCalledWith(1, "sponsor-1", now);
    expect(check).toHaveBeenCalledTimes(2);
    expect(store.claimNextReconciliationJob).toHaveBeenCalledTimes(2);
    expect(store.deferReconciliationJob).toHaveBeenCalledTimes(2);
    expect(reconcile).not.toHaveBeenCalled();
  });

  it("defers the next claimed repository when its budget falls during the preceding fold", async () => {
    const { fold, worker, budgetStore, store, reconcile } = fixture(500);
    const first = { id: "job-1", repositoryId: "repository-1", reason: "SWEEP" as const,
      attemptCount: 1, leaseToken: "lease-1", rederivationRequestedAt: null, rederivationGeneration: 0, sweepGeneration: null };
    store.claimNextReconciliationJob.mockResolvedValueOnce(first).mockResolvedValueOnce({ ...first,
      id: "job-2", repositoryId: "repository-2", leaseToken: "lease-2" });
    const repository = (await fold.store.getRepository("repository-1"))!;
    const getRepository = vi.fn(async (id: string) => ({ ...repository, id,
      githubRepositoryId: id === "repository-1" ? 4242 : 4243 }));
    fold.store.getRepository = getRepository;
    reconcile.mockImplementation(async () => {
      budgetStore.record("sponsor-1", reading(499, new Date("2026-09-07T10:01:00Z")));
      return null;
    });
    await expect(drainReconciliationJobs(worker, { maxJobs: 2 })).resolves.toEqual(["RECONCILED", "BUDGET_HELD"]);
    expect(store.claimNextReconciliationJob).toHaveBeenCalledTimes(2);
    expect(store.deferReconciliationJob).toHaveBeenCalledExactlyOnceWith("job-2", "lease-2", resetAt, 1);
    expect(getRepository).toHaveBeenNthCalledWith(1, "repository-1");
    expect(getRepository).toHaveBeenNthCalledWith(2, "repository-2");
    expect(fold.store.beginRun).toHaveBeenCalledExactlyOnceWith("repository-1", { rederivation: false });
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it("defaults to the shared budget and configured reserve", async () => {
    const { fold, budgetStore, store, worker } = fixture(600);
    vi.spyOn(budgets, "gitHubGraphqlBudget").mockReturnValue(budgetStore);
    vi.stubEnv("OVERFLOW_GITHUB_GRAPHQL_BUDGET_RESERVE", "700");
    fold.budget = createReconciliationBudgetGate();
    await expect(runNextReconciliationJob(worker)).resolves.toBe("BUDGET_HELD");
    expect(store.deferReconciliationJob).toHaveBeenCalledWith("job-1", "lease-1", resetAt, 1);
    expect(budgetStore.readState("sponsor-1")).toBe("BELOW_RESERVE");
  });

  it("logs per-owner transitions once while journaling each claimed deferral", async () => {
    const { budgetStore, fold, worker, store } = fixture();
    delete fold.onBudgetChange;
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const informed = vi.spyOn(console, "info").mockImplementation(() => {});
    await expect(runNextReconciliationJob(worker)).resolves.toBe("RECONCILED");
    expect(informed).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      owner: "sponsor-1", state: "UNKNOWN", remaining: undefined, reserve: 500, resetAt: undefined,
    });
    informed.mockClear();
    budgetStore.record("sponsor-1", reading(499));
    for (let pass = 0; pass < 3; pass += 1) {
      await expect(runNextReconciliationJob(worker)).resolves.toBe("BUDGET_HELD");
    }
    expect(warned).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      owner: "sponsor-1", state: "BELOW_RESERVE", remaining: 499, reserve: 500, resetAt,
    });
    expect(informed).not.toHaveBeenCalled();
    expect(store.deferReconciliationJob).toHaveBeenCalledTimes(3);
    fold.now = () => resetAt;
    await expect(runNextReconciliationJob(worker)).resolves.toBe("RECONCILED");
    expect(informed).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      owner: "sponsor-1", state: "UNKNOWN", remaining: 499, reserve: 500, resetAt,
    });
  });
  it("summarizes injected worker outcomes and stays silent for an idle drain", async () => {
    const { fold, worker, store } = fixture(42);
    const startWorker = vi.fn();
    vi.doMock("@/lib/fold/reconciliation-worker", () => ({
      startReconciliationWorker: startWorker,
      drainReconciliationJobs: () => drainReconciliationJobs(worker, { maxJobs: 1 }),
    }));
    vi.doMock("@/lib/fold/sweep", () => ({ shouldStartReconciliationBackground: () => true,
      startReconciliationSweep: vi.fn(), sweepReconciliations: vi.fn(), wasStartupRecoverySkipped: () => true }));
    vi.doMock("@/lib/fold/postgres-store", () => ({ PostgresFoldStore: class {} }));
    vi.doMock("@/lib/fold/reconcile-as-sponsor", () => ({ reconcileRepositoryAsSponsor: vi.fn() }));
    vi.doMock("@/lib/fold/abandoned-runs", () => ({ finalizeAbandonedRuns: vi.fn().mockResolvedValue({ finalized: 0, skippedLocked: 0 }) }));
    const informed = vi.spyOn(console, "info").mockImplementation(() => {});
    // register() checks the runtime literally, before any mocked predicate is
    // reachable, so the test presents the Node.js runtime it wires for.
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.resetModules();
    const { register } = await import("@/instrumentation");
    await register();
    const schedule = startWorker.mock.calls[0][0] as { drain(): Promise<unknown> };
    await expect(schedule.drain()).resolves.toEqual(["BUDGET_HELD"]);
    expect(informed).toHaveBeenCalledExactlyOnceWith(expect.any(String), { BUDGET_HELD: 1 });
    expect(store.deferReconciliationJob).toHaveBeenCalledExactlyOnceWith("job-1", "lease-1", resetAt, 1);
    expect(fold.store.beginRun).not.toHaveBeenCalled();
    informed.mockClear();
    worker.store = { ...store, claimNextReconciliationJob: vi.fn(async () => null) };
    await expect(schedule.drain()).resolves.toEqual([]);
    expect(informed).not.toHaveBeenCalled();
  });
});

describe("reconciliation drains concurrent GitHub reads before recording failure cost", () => {
  // Removing any gateway drain loses the late cost/counter or publishes before the secondary error settles.
  it.each(["listIssues", "getIssue", "fresh witnesses"] as const)(
    "drains started %s reads before recording a failed run", async (path) => {
      await assertDrainedFailure(path, "measured");
    },
  );
  it.each(["listIssues", "getIssue", "fresh witnesses"] as const)(
    "drains started %s reads that return an unmeasured response", async (path) => {
      await assertDrainedFailure(path, "unmeasured");
    },
  );
  it.each(["listIssues", "getIssue", "fresh witnesses"] as const)(
    "drains started %s reads that also fail while retaining the first error object", async (path) => {
      await assertDrainedFailure(path, "secondary failure");
    },
  );
});

async function assertDrainedFailure(
  path: "listIssues" | "getIssue" | "fresh witnesses",
  lateResult: "measured" | "unmeasured" | "secondary failure",
): Promise<void> {
  const f = fixture();
  let markLateStarted!: () => void;
  let markFailureReady!: () => void;
  let releaseLate!: () => void;
  const lateStarted = new Promise<void>((resolve) => { markLateStarted = resolve; });
  const failureReady = new Promise<void>((resolve) => { markFailureReady = resolve; });
  const lateReleased = new Promise<void>((resolve) => { releaseLate = resolve; });
  const firstError = new GitHubApiError(400);
  const secondaryError = new GitHubApiError(401);
  const pageInfo = { hasNextPage: false, endCursor: null };
  const nextPage = { hasNextPage: true, endCursor: "next" };
  const witnesses = path === "fresh witnesses";
  const node = {
    databaseId: 101, number: 1, title: "issue", body: "", state: "OPEN",
    updatedAt: "2026-09-01T12:05:00Z", createdAt: "2026-09-01T07:00:00Z",
    url: "https://github.com/octo/overflow/issues/1", author: { login: "octo" },
    labels: { nodes: [], pageInfo: witnesses ? pageInfo : nextPage }, assignees: { nodes: [] },
    timelineItems: { nodes: [], pageInfo: witnesses ? pageInfo : nextPage },
    closedByPullRequestsReferences: { nodes: [], pageInfo },
  };
  if (path === "getIssue") {
    f.fold.store.getReconciliationEvidence = async () => ({
      version: 1, formatVersion: RECONCILIATION_EVIDENCE_FORMAT, omittedOversizedFacts: 0,
      checkpoint: now, lastFullPassAt: now, lastOpenListingAt: null, issues: [], pullRequests: [],
    });
    f.fold.store.getDirtyReconciliationSubjects = async () => [{ kind: "ISSUE", id: 101, number: 1, generation: "1" }];
  }
  const fail = async () => {
    await lateStarted;
    markFailureReady();
    if (lateResult === "secondary failure") throw firstError;
    return new Response("bad request", { status: 400 });
  };
  const delayed = async (repository: unknown) => {
    markLateStarted();
    await lateReleased;
    if (lateResult === "secondary failure") throw secondaryError;
    return Response.json({ data: {
      rateLimit: lateResult === "measured" ? { cost: 5 } : {}, repository,
    } });
  };
  let counts = 0;
  f.fold.github = new GitHubGateway({ accessToken: "test-token", fetch: async (input, init) => {
    const url = String(input);
    if (url.endsWith("/repositories/4242")) return Response.json(verifiedRepositoryPayload(4242, "octo/overflow"));
    if (!url.endsWith("/graphql")) {
      if (witnesses && url.includes("/issues/1/events")) return fail();
      return Response.json([]);
    }
    const { query } = JSON.parse(String(init?.body)) as { query: string };
    const operation = /query (\w+)/.exec(query)?.[1];
    if (operation === "RepositoryIssues") return Response.json({ data: { rateLimit: { cost: 2 },
      repository: { issues: { nodes: path === "getIssue" ? [] : [node], pageInfo } },
    } });
    if (operation === "RepositoryIssue") return Response.json({ data: { rateLimit: { cost: 1 }, repository: { issue: node } } });
    if (operation === "IssueTimelineCounts") {
      counts++;
      const repository = { i1: { databaseId: 101, timelineItems: { totalCount: witnesses ? 1 : 0 } } };
      if (counts > 1) return delayed(repository);
      return Response.json({ data: { rateLimit: { cost: 1 }, repository } });
    }
    if (operation === "IssueLabels") return fail();
    if (operation === "IssueTimeline") {
      const repository = { issue: { timelineItems: { nodes: [], pageInfo } } };
      if (!witnesses) return delayed(repository);
      return Response.json({ data: { rateLimit: { cost: 0 }, repository } });
    }
    throw new Error(`Unexpected operation ${operation}`);
  } });
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const outcome = reconcileRepository(f.fold, "repository-1", path === "getIssue" ? { reason: "WEBHOOK" } : undefined)
    .catch((error: unknown) => error);
  try {
    await failureReady;
    // Let fail-fast rejection reach the terminal write while the sibling remains gated.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const earlyWrites = vi.mocked(f.fold.store.failRun).mock.calls.length;
    releaseLate();
    const failure = await outcome;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.fold.store.failRun).toHaveBeenCalledExactlyOnceWith("run-1", "Reconciliation failed.", {
      sponsorId: "sponsor-1", observedCost: lateResult === "measured" ? 8 : 3,
      observedResponses: (witnesses ? 3 : 2) + (lateResult === "measured" ? 1 : 0),
      unmeasuredResponses: lateResult === "unmeasured" ? 1 : 0,
    });
    expect(earlyWrites).toBe(0);
    expect(failure).toMatchObject({ cause: { status: 400 } });
    if (lateResult === "secondary failure") expect((failure as Error).cause).toBe(firstError);
    expect(f.fold.store.holdRun).not.toHaveBeenCalled();
  } finally {
    releaseLate();
    await outcome;
    logged.mockRestore();
  }
}

describe("the sweep request budget binds only the folds that run under it", () => {
  /**
   * Item 7 of the diff-only reconciliation plan: a fold whose reason is not
   * SWEEP never runs inside the sweep request budget — for every repository,
   * over or under the threshold — so its requests increment no spent, it is
   * never held as SWEEP_REQUEST_BUDGET, and it is never deferred to a sweep
   * window reset. The per-sponsor store's own spend path is what decides.
   */
  function safeEvidence() {
    return {
      version: 1, formatVersion: RECONCILIATION_EVIDENCE_FORMAT, omittedOversizedFacts: 0,
      checkpoint: now, lastFullPassAt: now, lastOpenListingAt: null, issues: [], pullRequests: [],
    };
  }

  const sweepControl = (spend: (sponsorId: string) => Promise<Date | null>): ReconciliationSweepControl => ({
    spend,
    openPass: async (input) => ({ ...memoryPass(), ...input }),
    discardPass: async () => {},
  });

  function job(reason: "WEBHOOK" | "SWEEP", index: number) {
    return {
      id: `job-${index}`, repositoryId: "repository-1", reason,
      attemptCount: 1, leaseToken: `lease-${index}`, rederivationRequestedAt: null, rederivationGeneration: 0, sweepGeneration: null,
    };
  }

  it("completes a webhook fold with every sponsor's sweep budget spent, charging nothing, and still holds a sweep fold", async () => {
    const f = fixture(4000);
    const materialize = pagedCostGateway(f, [1]);
    f.fold.store.getReconciliationEvidence = async () => safeEvidence();
    const spends: string[] = [];
    f.fold.sweep = sweepControl(async (sponsorId) => {
      spends.push(sponsorId);
      // Every sponsor is at its limit: a fold that runs under the budget is held.
      return resetAt;
    });
    f.fold.store.beginRun = vi.fn(async () => "run-1")
      .mockResolvedValueOnce("run-1").mockResolvedValueOnce("run-2");
    f.store.claimNextReconciliationJob = vi.fn<ReconciliationWorkerStore["claimNextReconciliationJob"]>()
      .mockResolvedValueOnce(job("WEBHOOK", 1)).mockResolvedValueOnce(job("SWEEP", 2)).mockResolvedValueOnce(null);

    await expect(runNextReconciliationJob(f.worker)).resolves.toBe("RECONCILED");
    // The webhook fold never entered the budget: no request spent, no hold,
    // and the crawl read incrementally.
    expect(spends).toEqual([]);
    expect(f.fold.store.holdRun).not.toHaveBeenCalled();
    expect(materialize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      repositoryId: "repository-1",
      synchronization: expect.objectContaining({ full: false, scanStartedAt: now }),
    }));

    await expect(runNextReconciliationJob(f.worker)).resolves.toBe("BUDGET_HELD");
    expect(spends).toEqual(["sponsor-1"]);
    expect(f.fold.store.holdRun).toHaveBeenCalledExactlyOnceWith(
      "run-2", "Reconciliation held for the sweep request budget.", "SWEEP_REQUEST_BUDGET", null,
    );
    expect(f.store.deferReconciliationJob).toHaveBeenLastCalledWith("job-2", "lease-2", resetAt, 1, true);
  });

  it("holds only the spent sponsor's sweep fold on the drain path, spending each fold's own sponsor", async () => {
    const f = fixture(4000);
    const repository = (await f.fold.store.getRepository("repository-1"))!;
    f.fold.store.getRepository = async (id) => ({
      ...repository, id,
      githubRepositoryId: id === "repository-1" ? 4242 : 4243,
      sponsor: { ...repository.sponsor, id: id === "repository-1" ? "sponsor-a" : "sponsor-b" },
    });
    const materialize = vi.spyOn(f.fold.store, "materialize");
    f.fold.github = new GitHubGateway({ accessToken: "test-token", owner: "sponsor-1", budget: f.budgetStore,
      fetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/repositories/4242")) return Response.json(verifiedRepositoryPayload(4242, "octo/overflow"));
        if (url.endsWith("/repositories/4243")) return Response.json(verifiedRepositoryPayload(4243, "octo/overflow-2"));
        if (new URL(url).pathname.endsWith("/issues")) return Response.json([]);
        return Response.json({ data: {
          rateLimit: { remaining: 4000, limit: 5000, cost: 1, resetAt: resetAt.toISOString() },
          repository: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
        } });
      },
    });
    // The spend double rejects any sponsor the fold did not derive from the
    // repository being folded, so a mutant that spends a crossed or fixed
    // sponsor cannot pass silently, and each sponsor's window answers only
    // for its own folds.
    const spent: Record<string, number> = { "sponsor-a": 0, "sponsor-b": 0 };
    const spendCalls: string[] = [];
    const spend = async (sponsorId: string) => {
      spendCalls.push(sponsorId);
      if (!(sponsorId in spent)) throw new Error(`spend was called for unknown sponsor ${sponsorId}`);
      // Sponsor A is at its limit; sponsor B admits and keeps spending.
      if (sponsorId === "sponsor-a") return resetAt;
      spent[sponsorId] += 1;
      return null;
    };
    f.fold.sweep = sweepControl(spend);
    f.fold.store.beginRun = vi.fn(async () => "run-1")
      .mockResolvedValueOnce("run-1").mockResolvedValueOnce("run-2");
    const claims = [
      { ...job("SWEEP", 1), repositoryId: "repository-1" },
      { ...job("SWEEP", 2), repositoryId: "repository-2" },
    ];
    f.store.claimNextReconciliationJob = vi.fn<ReconciliationWorkerStore["claimNextReconciliationJob"]>()
      .mockResolvedValueOnce(claims[0]).mockResolvedValueOnce(claims[1]).mockResolvedValueOnce(null);

    await expect(drainReconciliationJobs(f.worker, { maxJobs: 3 })).resolves.toEqual(["BUDGET_HELD", "RECONCILED"]);
    expect(spendCalls).toEqual(["sponsor-a", "sponsor-b", "sponsor-b", "sponsor-b"]);
    expect(spent["sponsor-b"]).toBe(3);
    expect(f.store.deferReconciliationJob).toHaveBeenCalledExactlyOnceWith("job-1", "lease-1", resetAt, 1, true);
    expect(f.store.completeReconciliationJob).toHaveBeenCalledExactlyOnceWith("job-2", "lease-2", 0, null, 1);
    expect(f.fold.store.holdRun).toHaveBeenCalledExactlyOnceWith(
      "run-1", "Reconciliation held for the sweep request budget.", "SWEEP_REQUEST_BUDGET", null,
    );
    expect(materialize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ repositoryId: "repository-2" }));
  });
});

function setThresholdVariablesForSuite(prefixed: string | undefined, bare: string | undefined) {
  let originalPrefixedThreshold: string | undefined;
  let originalBareThreshold: string | undefined;
  beforeAll(() => {
    originalPrefixedThreshold = process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG;
    originalBareThreshold = process.env.RECONCILIATION_DIFF_ONLY_BACKLOG;
    if (prefixed === undefined) delete process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG; else process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG = prefixed;
    if (bare === undefined) delete process.env.RECONCILIATION_DIFF_ONLY_BACKLOG; else process.env.RECONCILIATION_DIFF_ONLY_BACKLOG = bare;
  });
  afterAll(() => {
    if (originalPrefixedThreshold === undefined) delete process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG; else process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG = originalPrefixedThreshold;
    if (originalBareThreshold === undefined) delete process.env.RECONCILIATION_DIFF_ONLY_BACKLOG; else process.env.RECONCILIATION_DIFF_ONLY_BACKLOG = originalBareThreshold;
  });
}

function removeThresholdVariablesForSuite() {
  setThresholdVariablesForSuite(undefined, undefined);
}

describe.each([
  { start: "both set to different values", prefixed: "7", bare: "11" },
  { start: "both set to empty strings", prefixed: "", bare: "" },
  { start: "only the prefixed name set", prefixed: "7", bare: undefined },
  { start: "only the bare name set", prefixed: undefined, bare: "11" },
  { start: "both absent", prefixed: undefined, bare: undefined },
])("removing the diff-only threshold variables for a suite, starting with $start", ({ prefixed, bare }) => {
  const found = { prefixed: process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG, bare: process.env.RECONCILIATION_DIFF_ONLY_BACKLOG };

  describe("the seeded suite", () => {
    setThresholdVariablesForSuite(prefixed, bare);

    describe("the suite", () => {
      removeThresholdVariablesForSuite();
      it("runs with neither name present", () => {
        expect(process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG).toBeUndefined();
        expect(process.env.RECONCILIATION_DIFF_ONLY_BACKLOG).toBeUndefined();
      });
    });

    it("leaves each name as the suite found it", () => {
      expect(process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG).toBe(prefixed);
      expect(process.env.RECONCILIATION_DIFF_ONLY_BACKLOG).toBe(bare);
    });
  });

  afterAll(() => {
    expect(process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG).toBe(found.prefixed);
    expect(process.env.RECONCILIATION_DIFF_ONLY_BACKLOG).toBe(found.bare);
  });
});

describe("a diff-only repository's re-derivation re-derives under the sweep request budget", () => {
  /**
   * A REDERIVATION job of a repository whose sponsor's backlog is strictly
   * over the threshold runs as one full re-deriving pass inside the sweep
   * request budget — charged to its sponsor, held at the limit, deferred to
   * that sponsor's reset — while an under-threshold repository's
   * re-derivation stays exactly what it was: never full, never charged, never
   * held. Every leg drives the real spend path: the gateway is the real
   * client, whose request wrappers call the budget check that spends from the
   * wrapped sponsor's round.
   */
  // The legs below sit at the code default diff-only threshold,
  // DEFAULT_DIFF_ONLY_BACKLOG, and one over it: over runs full and charged, at
  // or under stays incremental and uncharged. The fold's read resolves the
  // prefixed name first, so a value exported in the shell would replace the
  // default: remove both names here and restore them afterwards so the outcome does
  // not depend on the environment, and the legs follow the default.
  const overThreshold = DEFAULT_DIFF_ONLY_BACKLOG + 1;
  removeThresholdVariablesForSuite();

  function safeEvidence() {
    return {
      version: 1, formatVersion: RECONCILIATION_EVIDENCE_FORMAT, omittedOversizedFacts: 0,
      checkpoint: now, lastFullPassAt: now, lastOpenListingAt: null, issues: [], pullRequests: [],
    };
  }

  const sweepControl = (spend: (sponsorId: string) => Promise<Date | null>): ReconciliationSweepControl => ({
    spend,
    openPass: async (input) => ({ ...memoryPass(), ...input }),
    discardPass: async () => {},
  });

  function rederivationJob(index: number) {
    return {
      id: `job-${index}`, repositoryId: "repository-1", reason: "REDERIVATION" as const,
      attemptCount: 1, leaseToken: `lease-${index}`, rederivationRequestedAt: now, rederivationGeneration: 1, sweepGeneration: null,
    };
  }

  function webhookJob(index: number) {
    return {
      id: `job-${index}`, repositoryId: "repository-1", reason: "WEBHOOK" as const,
      attemptCount: 1, leaseToken: `lease-${index}`, rederivationRequestedAt: null, rederivationGeneration: 0, sweepGeneration: null,
    };
  }

  /**
   * The spend double rejects any sponsor the fold did not derive from the
   * repository being folded, so a mutant that spends a crossed or fixed
   * foreign id cannot pass silently.
   */
  function sponsorRound(f: ReturnType<typeof fixture>, atLimit: boolean) {
    const spends: string[] = [];
    f.fold.sweep = sweepControl(async (sponsorId) => {
      if (sponsorId !== "sponsor-1") throw new Error(`spend was called for unknown sponsor ${sponsorId}`);
      spends.push(sponsorId);
      return atLimit ? resetAt : null;
    });
    return spends;
  }

  function queued(f: ReturnType<typeof fixture>, job: ReturnType<typeof rederivationJob | typeof webhookJob>) {
    f.store.claimNextReconciliationJob = vi.fn<ReconciliationWorkerStore["claimNextReconciliationJob"]>()
      .mockResolvedValueOnce(job).mockResolvedValueOnce(null);
  }

  it("re-derives a diff-only repository in one full pass charged to its sponsor", async () => {
    const f = fixture(4000);
    const requests: Array<{ operation: string; variables: Record<string, unknown> }> = [];
    const materialize = pagedCostGateway(f, [1], 4000, requests);
    f.fold.store.getReconciliationEvidence = async () => safeEvidence();
    f.fold.store.getSponsorBacklog = vi.fn(async () => overThreshold);
    const spends = sponsorRound(f, false);
    queued(f, rederivationJob(1));

    await expect(runNextReconciliationJob(f.worker)).resolves.toBe("RECONCILED");
    expect(f.fold.store.beginRun).toHaveBeenCalledExactlyOnceWith("repository-1", { rederivation: true });
    expect(materialize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      repositoryId: "repository-1",
      synchronization: expect.objectContaining({ full: true }),
    }));
    const list = requests.filter(({ operation }) => operation === "WalkSubjects");
    expect(list).toHaveLength(2);
    // A full pass lists every issue: the request carries no since bound at all.
    expect(list.every(({ variables }) => variables.since === undefined)).toBe(true);
    // Charged through the real budget check: the verification and two listings each spent
    // from this repository's own sponsor's round.
    expect(spends).toEqual(["sponsor-1", "sponsor-1", "sponsor-1"]);
    expect(f.fold.store.holdRun).not.toHaveBeenCalled();
    expect(f.fold.store.failRun).not.toHaveBeenCalled();
    expect(f.store.completeReconciliationJob).toHaveBeenCalledExactlyOnceWith("job-1", "lease-1", 1, null, 1);
  });

  const sponsorBacklog = 6;
  const runsFullUnder = (threshold: string | undefined) =>
    sponsorBacklog > readDiffOnlyBacklogThreshold({ RECONCILIATION_DIFF_ONLY_BACKLOG: threshold });

  it("takes a threshold equal to the sponsor's backlog as not over it", () => {
    expect(runsFullUnder(String(sponsorBacklog))).toBe(false);
  });

  it("resolves the documented OVERFLOW_-prefixed threshold variable through the fold's diff-only read", async () => {
    const f = fixture(4000);
    const requests: Array<{ operation: string; variables: Record<string, unknown> }> = [];
    const materialize = pagedCostGateway(f, [1], 4000, requests);
    f.fold.store.getReconciliationEvidence = async () => safeEvidence();
    f.fold.store.getSponsorBacklog = vi.fn(async () => sponsorBacklog);
    const spends = sponsorRound(f, false);
    queued(f, rederivationJob(1));
    const originalPrefixed = process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG;
    const originalUnprefixed = process.env.RECONCILIATION_DIFF_ONLY_BACKLOG;
    process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG = "5";
    process.env.RECONCILIATION_DIFF_ONLY_BACKLOG = "1000000";
    try {
      expect(runsFullUnder(process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG)).toBe(true);
      expect(process.env.RECONCILIATION_DIFF_ONLY_BACKLOG).toBeDefined();
      expect(runsFullUnder(process.env.RECONCILIATION_DIFF_ONLY_BACKLOG)).toBe(false);
      await expect(runNextReconciliationJob(f.worker)).resolves.toBe("RECONCILED");
      // The prefixed knob is the documented one: a backlog of 6 is over a
      // threshold of 5 but under the default, so this re-derivation is
      // full and charged only while the fold's read resolves the prefix. The
      // bare name sits above the backlog, so it decides the other way if it wins.
      expect(f.fold.store.beginRun).toHaveBeenCalledExactlyOnceWith("repository-1", { rederivation: true });
      expect(materialize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        repositoryId: "repository-1",
        synchronization: expect.objectContaining({ full: true }),
      }));
      expect(spends).toEqual(["sponsor-1", "sponsor-1", "sponsor-1"]);
      expect(f.fold.store.holdRun).not.toHaveBeenCalled();
      expect(f.fold.store.failRun).not.toHaveBeenCalled();
      expect(f.store.completeReconciliationJob).toHaveBeenCalledExactlyOnceWith("job-1", "lease-1", 1, null, 1);
    } finally {
      if (originalPrefixed === undefined) delete process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG; else process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG = originalPrefixed;
      if (originalUnprefixed === undefined) delete process.env.RECONCILIATION_DIFF_ONLY_BACKLOG; else process.env.RECONCILIATION_DIFF_ONLY_BACKLOG = originalUnprefixed;
    }
  });

  describe.each([
    { names: "the bare name alone, over the backlog", prefixed: undefined, bare: "5", full: true, winner: "bare", blank: false, losingFull: undefined },
    { names: "an empty prefixed name and a bare name over the backlog", prefixed: "", bare: "5", full: false, winner: "prefixed", blank: true, losingFull: true },
    { names: "a prefixed name above the backlog and a bare name under it", prefixed: "1000000", bare: "5", full: false, winner: "prefixed", blank: false, losingFull: true },
  ])("the fold's diff-only read with $names", ({ prefixed, bare, full, winner, blank, losingFull }) => {
    setThresholdVariablesForSuite(prefixed, bare);

    it(`re-derives a backlog of ${sponsorBacklog} ${full ? "in one full pass" : "incrementally"}`, async () => {
      const winning = winner === "prefixed" ? process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG : process.env.RECONCILIATION_DIFF_ONLY_BACKLOG;
      const losing = winner === "prefixed" ? process.env.RECONCILIATION_DIFF_ONLY_BACKLOG : process.env.OVERFLOW_RECONCILIATION_DIFF_ONLY_BACKLOG;
      expect(winning).toBeDefined();
      expect(winning === "").toBe(blank);
      expect(runsFullUnder(winning)).toBe(full);
      expect(losing === undefined ? undefined : runsFullUnder(losing)).toBe(losingFull);
      const f = fixture(4000);
      const materialize = pagedCostGateway(f, [1]);
      f.fold.store.getReconciliationEvidence = async () => safeEvidence();
      f.fold.store.getSponsorBacklog = vi.fn(async () => sponsorBacklog);
      const spends = sponsorRound(f, false);
      expect(f.fold.sweep).toBeDefined();
      queued(f, rederivationJob(1));

      await expect(runNextReconciliationJob(f.worker)).resolves.toBe("RECONCILED");
      expect(f.fold.store.beginRun).toHaveBeenCalledExactlyOnceWith("repository-1", { rederivation: full });
      expect(materialize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        synchronization: expect.objectContaining({ full }),
      }));
      expect(spends).toEqual(full ? ["sponsor-1", "sponsor-1", "sponsor-1"] : []);
    });
  });

  it.each([
    { name: "an under-threshold sponsor's", backlog: 10 as number | undefined },
    { name: "a backlog exactly at the threshold's", backlog: DEFAULT_DIFF_ONLY_BACKLOG },
    { name: "a fold store without the backlog member's", backlog: undefined },
  ])("leaves $name re-derivation incremental and uncharged", async ({ backlog }) => {
    const f = fixture(4000);
    const requests: Array<{ operation: string; variables: Record<string, unknown> }> = [];
    const materialize = pagedCostGateway(f, [1], 4000, requests);
    f.fold.store.getReconciliationEvidence = async () => safeEvidence();
    if (backlog === undefined) {
      delete (f.fold.store as { getSponsorBacklog?: unknown }).getSponsorBacklog;
    } else {
      f.fold.store.getSponsorBacklog = vi.fn(async () => backlog);
    }
    const spends = sponsorRound(f, false);
    queued(f, rederivationJob(1));

    await expect(runNextReconciliationJob(f.worker)).resolves.toBe("RECONCILED");
    expect(f.fold.store.beginRun).toHaveBeenCalledExactlyOnceWith("repository-1", { rederivation: false });
    expect(materialize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      repositoryId: "repository-1",
      synchronization: expect.objectContaining({ full: false }),
    }));
    const list = requests.filter(({ operation }) => operation === "RepositoryIssues");
    expect(list).toHaveLength(1);
    expect(typeof list[0]!.variables.since).toBe("string");
    expect(spends).toEqual([]);
    expect(f.fold.store.holdRun).not.toHaveBeenCalled();
    expect(f.fold.store.failRun).not.toHaveBeenCalled();
  });

  it("keeps a diff-only repository's webhook fold out of the budget and never full", async () => {
    const f = fixture(4000);
    const requests: Array<{ operation: string; variables: Record<string, unknown> }> = [];
    const materialize = pagedCostGateway(f, [1], 4000, requests);
    // The fold's cache-miss skip arm is the witness: a WEBHOOK fold that gains
    // allowsFull against the plan would skip nothing and crawl a full pass.
    f.fold.store.getSponsorBacklog = vi.fn(async () => overThreshold);
    const spends = sponsorRound(f, false);
    queued(f, webhookJob(1));

    // The cache-miss skip completes the job (the sweep re-offers it later);
    // what the pin discriminates is the skipped shape below.
    await expect(runNextReconciliationJob(f.worker)).resolves.toBe("RECONCILED");
    expect(f.store.completeReconciliationJob).toHaveBeenCalledExactlyOnceWith("job-1", "lease-1", 0, null, 1);
    expect(materialize).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
    expect(spends).toEqual([]);
    expect(f.fold.store.holdRun).not.toHaveBeenCalled();
    expect(f.fold.store.failRun).not.toHaveBeenCalled();
  });

  it("holds a diff-only re-derivation at the sponsor's limit and defers it to the reset without a retry", async () => {
    const f = fixture(4000);
    const materialize = pagedCostGateway(f, [1]);
    f.fold.store.getReconciliationEvidence = async () => safeEvidence();
    f.fold.store.getSponsorBacklog = vi.fn(async () => overThreshold);
    const spends = sponsorRound(f, true);
    queued(f, rederivationJob(1));

    await expect(runNextReconciliationJob(f.worker)).resolves.toBe("BUDGET_HELD");
    expect(spends).toEqual(["sponsor-1"]);
    expect(f.fold.store.holdRun).toHaveBeenCalledExactlyOnceWith(
      "run-1", "Reconciliation held for the sweep request budget.", "SWEEP_REQUEST_BUDGET", null,
    );
    expect(f.store.deferReconciliationJob).toHaveBeenCalledExactlyOnceWith("job-1", "lease-1", resetAt, 1, true);
    expect(f.store.retryReconciliationJob).not.toHaveBeenCalled();
    expect(f.store.failReconciliationJob).not.toHaveBeenCalled();
    expect(materialize).not.toHaveBeenCalled();
  });
});
