import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  assessGraphqlBudget,
  createGitHubGraphqlBudgetStore,
  DEFAULT_GRAPHQL_BUDGET_RESERVE,
  gitHubGraphqlBudget,
  readGraphqlBudgetPayload,
  readGraphqlBudgetReserve,
  type GitHubGraphqlBudgetReading,
} from "@/lib/github/rate-limit-budget";
import { GitHubGraphqlClient } from "@/lib/github/graphql";
import { GitHubGateway } from "@/lib/github/client";
import { createReconciliationBudgetGate } from "@/lib/fold/reconciliation-budget";

const reset = new Date("2026-09-07T11:00:00.000Z");
const observed = new Date("2026-09-07T10:00:00.000Z");
const rateLimit = { cost: 1, limit: 5000, remaining: 42, resetAt: reset.toISOString() };
const reading: GitHubGraphqlBudgetReading = {
  cost: 1, limit: 5000, remaining: 42, resetAt: reset, observedAt: observed,
};

function deferredResponse() {
  let resolve!: (value: Response | PromiseLike<Response>) => void;
  const promise = new Promise<Response>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

const slot = Symbol.for("overflow.github.graphql-budget");
/** Runs with the process-wide store's slot set as described, and puts back what it held. */
async function withSlot(content: PropertyDescriptor, work: () => Promise<void>) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, slot);
  Object.defineProperty(globalThis, slot, { configurable: true, ...content });
  try {
    await work();
  } finally {
    if (previous) Object.defineProperty(globalThis, slot, previous);
    else Reflect.deleteProperty(globalThis, slot);
  }
}

describe("readGraphqlBudgetPayload", () => {
  it("keeps a well-formed payload", () => {
    expect(
      readGraphqlBudgetPayload(
        { cost: 1, limit: 5000, remaining: 4999, resetAt: reset.toISOString() },
        observed,
      ),
    ).toEqual({ cost: 1, limit: 5000, remaining: 4999, resetAt: reset, observedAt: observed });
  });

  it.each([
    ["null", null],
    ["a missing resetAt", { cost: 1, limit: 5000, remaining: 4999 }],
    ["an unparseable resetAt", { remaining: 1, resetAt: "not a date" }],
    ["a non-numeric remaining", { remaining: "1", resetAt: reset.toISOString() }],
    ["a negative remaining", { remaining: -1, resetAt: reset.toISOString() }],
    ["a missing remaining", { resetAt: reset.toISOString() }],
    ["NaN remaining", { remaining: NaN, resetAt: reset.toISOString() }],
    ["infinite remaining", { remaining: Infinity, resetAt: reset.toISOString() }],
    ["fractional remaining", { remaining: 1.5, resetAt: reset.toISOString() }],
    ["a non-string resetAt", { remaining: 1, resetAt: reset }],
    ["an empty resetAt", { remaining: 1, resetAt: "" }],
    ["an array with valid budget fields", Object.assign([], rateLimit)],
    ["a scalar", 1],
    ["undefined", undefined],
  ])("refuses %s", (_name, payload) => {
    expect(readGraphqlBudgetPayload(payload, observed)).toBeNull();
  });

  it.each([
    "September 7, 2099 11:00:00 GMT",
    "2099-09-07",
    "2099-09-07 11:00:00Z",
    "2099-09-07T11:00:00",
    "2099-09-07T11:00:00Z\n",
  ])("refuses non-ISO reset instant %j", (resetAt) => {
    expect(readGraphqlBudgetPayload({ ...rateLimit, resetAt }, observed)).toBeNull();
  });

  it.each([
    "2026-09-07T11:00:00Z",
    "2026-09-07T11:00:00.000Z",
    "2026-09-07T11:00:00.000000Z",
    "2026-09-07T13:00:00+02:00",
  ])("accepts ISO reset instant %j", (resetAt) => {
    expect(readGraphqlBudgetPayload({ ...rateLimit, resetAt }, observed)).toEqual(reading);
  });

  it.each(["remaining", "resetAt", "limit", "cost"])("contains a throwing %s getter", (field) => {
    const payload = Object.defineProperty({ ...rateLimit }, field, {
      get() { throw new Error("untrusted getter"); },
    });
    expect(readGraphqlBudgetPayload(payload, observed)).toBeNull();
  });

  it("contains a revoked proxy", () => {
    const { proxy, revoke } = Proxy.revocable({ ...rateLimit }, {});
    revoke();
    expect(readGraphqlBudgetPayload(proxy, observed)).toBeNull();
  });

  it.each([undefined, null, "5000", NaN, Infinity, -Infinity])(
    "normalizes invalid optional numbers %s to null",
    (value) => {
      expect(readGraphqlBudgetPayload({ ...rateLimit, remaining: 0, limit: value, cost: value }, observed))
        .toEqual({ ...reading, remaining: 0, limit: null, cost: null });
    },
  );

  it("keeps finite optional numbers without imposing integer or sign constraints", () => {
    expect(readGraphqlBudgetPayload({ ...rateLimit, limit: -1, cost: 0.5 }, observed))
      .toEqual({ ...reading, limit: -1, cost: 0.5 });
  });
});

describe("GitHubGraphqlBudgetStore", () => {
  it("reports the first verdict and each change, but not repeats", () => {
    const budget = createGitHubGraphqlBudgetStore();
    expect(budget.readState("sponsor-1")).toBe("UNKNOWN");
    expect(budget.noteState("sponsor-1", "UNKNOWN")).toBe(true);
    expect(budget.noteState("sponsor-1", "UNKNOWN")).toBe(false);
    expect(budget.noteState("sponsor-1", "AVAILABLE")).toBe(true);
    expect(budget.readState("sponsor-1")).toBe("AVAILABLE");
    expect(budget.noteState("sponsor-1", "AVAILABLE")).toBe(false);
    expect(budget.noteState("sponsor-1", "BELOW_RESERVE")).toBe(true);
    expect(budget.readState("sponsor-1")).toBe("BELOW_RESERVE");
    expect(budget.noteState("sponsor-1", "UNKNOWN")).toBe(true);
    expect(budget.readState("sponsor-1")).toBe("UNKNOWN");
  });

  it("shares the symbol-backed store across separately loaded modules", async () => {
    const budget = gitHubGraphqlBudget();
    expect(Reflect.get(globalThis, slot)).toBe(budget);
    vi.resetModules();
    const otherBundle = await import("@/lib/github/rate-limit-budget");
    expect(otherBundle.gitHubGraphqlBudget()).toBe(budget);
  });

  it.each([
    ["zero", 0],
    ["false", false],
    ["a string", "occupied by a non-store"],
    ["an empty object", {}],
    ["a partial store", { record() {} }],
    ["a throwing method getter", Object.defineProperty({}, "record", {
      get() { throw new Error("unreadable store"); },
    })],
    ["a non-callable read", { ...createGitHubGraphqlBudgetStore(), read: 0 }],
    ["a non-callable noteState", { ...createGitHubGraphqlBudgetStore(), noteState: false }],
    ["a non-callable readState", { ...createGitHubGraphqlBudgetStore(), readState: null }],
    ["null", null],
    ["undefined", undefined],
  ])("replaces %s with a usable store shared across modules", async (_name, value) => {
    await withSlot({ value, writable: true }, async () => {
      const first = gitHubGraphqlBudget();
      first.record("sponsor-1", reading);
      expect(first.noteState("sponsor-1", "BELOW_RESERVE")).toBe(true);
      vi.resetModules();
      const otherBundle = await import("@/lib/github/rate-limit-budget");
      expect(otherBundle.gitHubGraphqlBudget).not.toBe(gitHubGraphqlBudget);
      const second = otherBundle.gitHubGraphqlBudget();
      expect(second).toBe(first);
      expect(second.read("sponsor-1")).toEqual(reading);
      expect(second.readState("sponsor-1")).toBe("BELOW_RESERVE");
    });
  });

  it("preserves a valid store supplied by another module", async () => {
    vi.resetModules();
    const otherBundle = await import("@/lib/github/rate-limit-budget");
    const existing = otherBundle.createGitHubGraphqlBudgetStore();
    existing.record("sponsor-1", reading);
    existing.noteState("sponsor-1", "BELOW_RESERVE");
    await withSlot({ value: existing }, async () => {
      const budget = gitHubGraphqlBudget();
      expect(budget).toBe(existing);
      expect(budget.read("sponsor-1")).toEqual(reading);
      expect(budget.readState("sponsor-1")).toBe("BELOW_RESERVE");
      budget.noteState("sponsor-1", "AVAILABLE");
      expect(otherBundle.gitHubGraphqlBudget().readState("sponsor-1")).toBe("AVAILABLE");
    });
  });
});

describe("assessGraphqlBudget", () => {
  it("has no verdict about an absent reading", () => {
    expect(assessGraphqlBudget(null, { reserve: 500, now: observed }))
      .toEqual({ state: "UNKNOWN", reading: null, reserve: 500 });
  });

  it.each([
    ["2026-09-07T10:59:59.999Z", "BELOW_RESERVE"],
    ["2026-09-07T11:00:00.000Z", "UNKNOWN"],
    ["2026-09-07T11:00:00.001Z", "UNKNOWN"],
  ])("assesses the reset boundary at %s", (now, state) => {
    expect(assessGraphqlBudget(reading, { reserve: 500, now: new Date(now) }))
      .toEqual({ state, reading, reserve: 500 });
  });

  it.each([
    [499, 500, "BELOW_RESERVE"],
    [500, 500, "AVAILABLE"],
    [501, 500, "AVAILABLE"],
    [0, 0, "AVAILABLE"],
  ])("assesses %i remaining against reserve %i", (remaining, reserve, state) => {
    const current = { ...reading, remaining };
    expect(assessGraphqlBudget(current, { reserve, now: observed }))
      .toEqual({ state, reading: current, reserve });
  });
});

describe("readGraphqlBudgetReserve", () => {
  it("uses the default when unset", () => {
    expect(readGraphqlBudgetReserve({} as NodeJS.ProcessEnv)).toBe(500);
    expect(readGraphqlBudgetReserve({} as NodeJS.ProcessEnv)).toBe(DEFAULT_GRAPHQL_BUDGET_RESERVE);
  });

  it.each([
    ["0", 0], ["250", 250], ["-1", 500], ["1.5", 500], ["many", 500],
    ["", 500], ["   ", 500], ["Infinity", 500], ["NaN", 500],
  ])("reads %s as %i", (value, expected) => {
    expect(readGraphqlBudgetReserve({ NODE_ENV: "test", GITHUB_GRAPHQL_BUDGET_RESERVE: value })).toBe(expected);
  });

  it.each([
    ["the prefixed name alone", { OVERFLOW_GITHUB_GRAPHQL_BUDGET_RESERVE: "250" }, 250],
    ["the bare name alone", { GITHUB_GRAPHQL_BUDGET_RESERVE: "250" }, 250],
    ["the prefixed name over the bare one", { OVERFLOW_GITHUB_GRAPHQL_BUDGET_RESERVE: "250", GITHUB_GRAPHQL_BUDGET_RESERVE: "300" }, 250],
  ])("reads %s", (_name, env, expected) => {
    expect(readGraphqlBudgetReserve({ NODE_ENV: "test", ...env })).toBe(expected);
  });
});

describe("GitHubGraphqlClient budget recording", () => {
  it.each([
    { name: "a delayed higher balance in the same window", early: 499, late: 501, earlyReset: "2026-09-07T11:00:00Z",
      lateReset: "2026-09-07T11:00:00Z", laterNow: "2026-09-07T10:01:00Z", expected: 499, state: "BELOW_RESERVE" },
    { name: "a lower balance received in the same millisecond", early: 500, late: 499, earlyReset: "2026-09-07T11:00:00Z",
      lateReset: "2026-09-07T11:00:00Z", laterNow: "2026-09-07T10:00:00Z", expected: 499, state: "BELOW_RESERVE" },
    { name: "a delayed expired window", early: 499, late: 1, earlyReset: "2026-09-07T11:00:00Z",
      lateReset: "2026-09-07T10:00:00Z", laterNow: "2026-09-07T10:01:00Z", expected: 499, state: "BELOW_RESERVE" },
    { name: "a replenished newer window", early: 499, late: 4900, earlyReset: "2026-09-07T11:00:00Z",
      lateReset: "2026-09-07T12:00:00Z", laterNow: "2026-09-07T11:00:00Z", expected: 4900, state: "AVAILABLE" },
  ])("merges $name through the transport and admission gate", async (scenario) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-07T10:00:00Z"));
    try {
      const budget = createGitHubGraphqlBudgetStore();
      const gate = createReconciliationBudgetGate({ store: budget, reserve: 500 });
      const delayed = deferredResponse(), early = deferredResponse();
      const responses = [delayed.promise, early.promise];
      const client = new GitHubGraphqlClient({ owner: "sponsor-1", accessToken: "test-token", budget, fetch: () => responses.shift()! });
      const delayedQuery = client.query("query { rateLimit { remaining resetAt } }", {});
      const earlyQuery = client.query("query { rateLimit { remaining resetAt } }", {});
      early.resolve(Response.json({ data: { rateLimit: { ...rateLimit, remaining: scenario.early, resetAt: scenario.earlyReset } } }));
      await earlyQuery;
      expect(gate.check("sponsor-1", new Date("2026-09-07T10:00:00Z"))).toMatchObject({
        state: scenario.early === 500 ? "AVAILABLE" : "BELOW_RESERVE",
        reading: { remaining: scenario.early, resetAt: new Date(scenario.earlyReset) },
      });

      vi.setSystemTime(new Date(scenario.laterNow));
      delayed.resolve(Response.json({ data: { rateLimit: { ...rateLimit, remaining: scenario.late, resetAt: scenario.lateReset } } }));
      await delayedQuery;
      expect(gate.check("sponsor-1", new Date(scenario.laterNow))).toMatchObject({
        state: scenario.state,
        reading: { remaining: scenario.expected,
          resetAt: new Date(scenario.state === "AVAILABLE" ? scenario.lateReset : scenario.earlyReset) },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("records a successful reading and returns the data unchanged", async () => {
    const budget = createGitHubGraphqlBudgetStore();
    const data = { repository: null, rateLimit };
    const client = new GitHubGraphqlClient({ owner: "sponsor-1", accessToken: "test-token", budget, fetch: async () => Response.json({ data }) });

    expect(await client.query("query { repository { id } }", {})).toEqual(data);
    expect(budget.read("sponsor-1")).toEqual({ ...reading, observedAt: expect.any(Date) });
  });

  it.each([
    { repository: null },
    { repository: null, rateLimit: { remaining: 42 } },
    null,
  ])("does not invent a reading from data %j", async (data) => {
    const budget = createGitHubGraphqlBudgetStore();
    const client = new GitHubGraphqlClient({ owner: "sponsor-1", accessToken: "test-token", budget, fetch: async () => Response.json({ data }) });

    expect(await client.query("query { repository { id } }", {})).toEqual(data);
    expect(budget.read("sponsor-1")).toBeNull();
  });

  it("returns the data even when recording fails", async () => {
    const data = { repository: null, rateLimit };
    const record = vi.fn(() => { throw new Error("recorder failed"); });
    const client = new GitHubGraphqlClient({
      owner: "sponsor-1", accessToken: "test-token",
      budget: { ...createGitHubGraphqlBudgetStore(), record },
      fetch: async () => Response.json({ data }),
    });

    await expect(client.query("query { repository { id } }", {})).resolves.toEqual(data);
    expect(record).toHaveBeenCalledExactlyOnceWith("sponsor-1", { ...reading, observedAt: expect.any(Date) });
  });

  it.each(["reject", "pending"])("contains async recorder %s without delaying the query or crashing Node", (mode) => {
    // A separate Node process has no Vitest rejection listener. Its exit status
    // catches unhandled rejections, and a pending recorder catches accidental await.
    const child = spawnSync(process.execPath, [
      "--unhandled-rejections=strict",
      "--import", "./scripts/register-path-aliases.ts",
      "--input-type=module",
      "--eval", `
        import { GitHubGraphqlClient } from './src/lib/github/graphql.ts';
        import { createGitHubGraphqlBudgetStore } from './src/lib/github/rate-limit-budget.ts';
        const data = ${JSON.stringify({ repository: null, rateLimit })};
        let calls = 0;
        const budget = {
          ...createGitHubGraphqlBudgetStore(),
          async record() {
            calls++;
            await Promise.resolve();
            if (${JSON.stringify(mode)} === 'reject') throw new Error('async recorder rejected');
            return new Promise(() => {});
          },
        };
        const client = new GitHubGraphqlClient({
          owner: 'sponsor-1', accessToken: 'test-token', budget,
          fetch: async () => Response.json({ data }),
        });
        const result = await client.query('query { rateLimit { remaining resetAt } }', {});
        process.stdout.write(JSON.stringify({ result, calls }));
        await new Promise(resolve => setImmediate(resolve));
      `,
    ], { cwd: process.cwd(), encoding: "utf8", timeout: 10_000 });

    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({ result: { repository: null, rateLimit }, calls: 1 });
  });

  it.each([
    [500, { data: { repository: null, rateLimit } }],
    [200, { data: { repository: null, rateLimit }, errors: [{ type: "RATE_LIMIT" }] }],
  ])("does not record a failed request with HTTP %i", async (status, payload) => {
    const budget = createGitHubGraphqlBudgetStore();
    const client = new GitHubGraphqlClient({ owner: "sponsor-1", accessToken: "test-token", budget, fetch: async () => Response.json(payload, { status }) });

    await expect(client.query("query { repository { id } }", {})).rejects.toBeInstanceOf(Error);
    expect(budget.read("sponsor-1")).toBeNull();
  });

  it("uses the global store when none is injected", async () => {
    const budget = createGitHubGraphqlBudgetStore();
    await withSlot({ value: budget }, async () => {
      const client = new GitHubGraphqlClient({ owner: "sponsor-1", accessToken: "test-token", fetch: async () => Response.json({ data: { rateLimit } }) });
      await client.query("query { rateLimit { remaining resetAt } }", {});
      expect(budget.read("sponsor-1")?.remaining).toBe(42);
    });
  });

  it("constructs and queries through a broken default observer, then observes after recovery", async () => {
    const fault = vi.fn(() => { throw new Error("shared store cannot be assigned"); });
    const data = { repository: null, rateLimit };
    const request = vi.fn(async () => Response.json({ data }));
    await withSlot({ get: () => undefined, set: fault }, async () => {
      const client = new GitHubGraphqlClient({ owner: "sponsor-1", accessToken: "test-token", fetch: request });
      expect(fault).not.toHaveBeenCalled();
      await expect(client.query("query { rateLimit { remaining resetAt } }", {})).resolves.toEqual(data);
      expect(request).toHaveBeenCalledTimes(1);
      expect(fault).toHaveBeenCalledTimes(1);

      Reflect.deleteProperty(globalThis, slot);
      await expect(client.query("query { rateLimit { remaining resetAt } }", {})).resolves.toEqual(data);
      expect(request).toHaveBeenCalledTimes(2);
      expect(gitHubGraphqlBudget().read("sponsor-1")).toMatchObject({ remaining: 42, resetAt: reset });
    });
  });

  it("records through the gateway's injected store and requests the full budget first", async () => {
    const budget = createGitHubGraphqlBudgetStore();
    const queries: string[] = [];
    const gateway = new GitHubGateway({
      owner: "sponsor-1", accessToken: "test-token", budget,
      fetch: async (_input, init) => {
        queries.push(JSON.parse(String(init?.body)).query);
        return Response.json({ data: {
          rateLimit,
          repository: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
        } });
      },
    });

    expect(await gateway.listIssues({ owner: "octo", name: "overflow" })).toEqual([]);
    expect(budget.read("sponsor-1")?.remaining).toBe(42);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(/query RepositoryIssues\([^)]*\)\s*\{\s*rateLimit\s*\{\s*cost\s+limit\s+remaining\s+resetAt\s*\}/);
  });

  it("requests the full budget first in all six gateway operations", async () => {
    const queries = new Map<string, string>();
    const page = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
    const repository = { owner: "octo", name: "overflow" };
    const responses: Record<string, unknown> = {
      RepositoryIssues: { repository: { issues: {
        ...page,
        nodes: [{
          databaseId: 101, number: 1, title: "Issue", body: "", url: "https://github.com/octo/overflow/issues/1",
          state: "OPEN", createdAt: observed.toISOString(), closedAt: null, author: null,
          updatedAt: observed.toISOString(),
          labels: { nodes: [], pageInfo: { hasNextPage: true, endCursor: "next-labels" } },
          assignees: { nodes: [] }, closedByPullRequestsReferences: page,
        }],
      } } },
      ClosingPullRequests: { repository: { issue: { closedByPullRequestsReferences: page } } },
      IssueLabels: { repository: { issue: { labels: page } } },
      IssueTimeline: { repository: { issue: { timelineItems: page } } },
      PullRequestReviews: { repository: { pullRequest: { reviews: page } } },
      PullRequestReviewDismissals: { repository: { pullRequest: { timelineItems: page } } },
    };
    const gateway = new GitHubGateway({
      owner: "sponsor-1", accessToken: "test-token", budget: createGitHubGraphqlBudgetStore(),
      fetch: async (_input, init) => {
        const { query } = JSON.parse(String(init?.body)) as { query: string };
        const operation = /query\s+(\w+)/.exec(query)?.[1];
        if (operation === undefined || !(operation in responses)) throw new Error(`Unexpected operation: ${operation}`);
        queries.set(operation, query);
        return Response.json({ data: responses[operation] });
      },
    });

    await gateway.listIssues(repository);
    await gateway.getIssueClosingPullRequests(repository, 1);
    await gateway.getPullRequestReviews(repository, 2);

    const operations = [
      "RepositoryIssues", "ClosingPullRequests", "IssueLabels", "IssueTimeline",
      "PullRequestReviews", "PullRequestReviewDismissals",
    ];
    expect([...queries.keys()].sort()).toEqual([...operations].sort());
    for (const operation of operations) {
      expect(queries.get(operation), `${operation} must request the full budget as its first selection`)
        .toMatch(new RegExp(`query\\s+${operation}\\([^)]*\\)\\s*\\{\\s*rateLimit\\s*\\{\\s*cost\\s+limit\\s+remaining\\s+resetAt\\s*\\}`));
    }
  });
});

describe("the account's two buckets", () => {
  const at = (time: string) => new Date(`2026-09-07T${time}Z`);
  it.each([
    ["the bucket with points left", "10:20:00", [[0, "10:30:00"], [4006, "11:00:00"]], "AVAILABLE", 4006],
    ["the same, read in the other order", "10:20:00", [[4006, "11:00:00"], [0, "10:30:00"]], "AVAILABLE", 4006],
    ["the earlier reset when both are low", "10:20:00", [[300, "11:00:00"], [20, "10:30:00"]], "BELOW_RESERVE", 20],
    ["one bucket for resets seconds apart", "10:20:00", [[900, "10:30:00"], [20, "10:30:04"]], "BELOW_RESERVE", 20],
    ["a refilled bucket over a low one", "10:40:00", [[0, "10:30:00"], [300, "11:00:00"]], "UNKNOWN", 0],
    ["a low bucket after the other's next window", "10:40:00", [[4000, "10:30:00"], [300, "11:00:00"], [20, "11:31:00"]], "BELOW_RESERVE", 300],
  ] as const)("decides on %s", (_name, now, readings, state, remaining) => {
    const store = createGitHubGraphqlBudgetStore();
    for (const [left, resetAt] of readings) store.record("a", { ...reading, remaining: left, resetAt: at(resetAt) });
    expect(createReconciliationBudgetGate({ store, reserve: 500 }).check("a", at(now))).toMatchObject({ state, reading: { remaining } });
  });

  const [first, second] = ["2099-09-07T10:30:00Z", "2099-09-07T11:00:00Z"];
  it.each([
    { name: "goes on with the other bucket", draws: [first, first, "served"], delays: [1000, 2000], served: true, left: 42, reset: second },
    { name: "stops once both are empty", draws: [second, first], delays: [1000], served: false, left: 0, reset: first },
    { name: "gives up on one bucket without holding the runs", draws: [first, first, first, first], delays: [1000, 2000, 4000], served: false, left: undefined, reset: first },
  ])("after a refusal $name", async ({ draws, delays, served, left, reset: expected }) => {
    const budget = createGitHubGraphqlBudgetStore(), waited: number[] = [], pending: string[] = [...draws];
    const client = new GitHubGraphqlClient({ owner: "a", accessToken: "test-token", budget, delay: async (ms) => { waited.push(ms); },
      fetch: async () => {
        const draw = pending.shift()!;
        return draw === "served" ? Response.json({ data: { rateLimit: { ...rateLimit, resetAt: second } } })
          : Response.json({ errors: [{ type: "RATE_LIMIT" }] }, { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Date.parse(draw) / 1000) } });
      } });
    const outcome: unknown = await client.query("query { viewer { login } }", {}).catch((error: unknown) => error);
    expect(outcome).toMatchObject(served ? { rateLimit: { remaining: 42 } }
      : { rateLimited: true, headers: { "x-ratelimit-reset": String(Date.parse(expected) / 1000) } });
    expect({ waited, unsent: pending }).toEqual({ waited: delays, unsent: [] });
    expect(budget.read("a", { reserve: 500, now: observed })?.remaining).toBe(served ? 0 : left);
  });
});

describe("quota ownership", () => {
  it("isolates readings, reset-window merges, and transitions by account id", () => {
    const store = createGitHubGraphqlBudgetStore();
    store.record("a", { ...reading, remaining: 42 });
    store.record("b", { ...reading, remaining: 4200 });
    store.record("a", { ...reading, remaining: 500 });
    expect(store.read("a")?.remaining).toBe(42);
    expect(store.read("b")?.remaining).toBe(4200);
    expect(store.read("c")).toBeNull();
    expect(store.noteState("a", "BELOW_RESERVE")).toBe(true);
    expect(store.noteState("b", "AVAILABLE")).toBe(true);
    expect(store.noteState("a", "BELOW_RESERVE")).toBe(false);
    expect(store.readState("a")).toBe("BELOW_RESERVE");
    expect(store.readState("b")).toBe("AVAILABLE");
    expect(store.owners()).toEqual(["a", "b"]);
    store.record("b", { ...reading, remaining: 1, resetAt: new Date("2026-09-07T10:00:00Z") });
    store.record("a", { ...reading, remaining: 4900, resetAt: new Date("2026-09-07T12:00:00Z") });
    expect(store.read("a")?.remaining).toBe(4900);
    expect(store.read("b")?.remaining).toBe(4200);
  });

  it("records nothing from an unowned gateway, including with an injected store", async () => {
    const budget = createGitHubGraphqlBudgetStore();
    const record = vi.spyOn(budget, "record");
    const gateway = new GitHubGateway({ accessToken: "test-token", budget,
      fetch: async () => Response.json({ data: { rateLimit,
        repository: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
      } }),
    });
    await expect(gateway.listIssues({ owner: "octo", name: "overflow" })).resolves.toEqual([]);
    expect(record).not.toHaveBeenCalled();
    expect(budget.owners()).toEqual([]);
  });
});
