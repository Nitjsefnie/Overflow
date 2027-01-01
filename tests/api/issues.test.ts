import { beforeEach, describe, expect, it, vi } from "vitest";
import { createIssuesGetHandler } from "@/app/api/issues/route";
import { AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN } from "@/lib/github/types";
import { DONE_WHEN_NOTICE, type EligibleIssueProjection } from "@/lib/dashboard/eligible-issues";
import { credentialRequired } from "@/lib/security/token-refusals";

const memberId = "00000000-0000-4000-8000-000000000001";

const eligibleIssue: EligibleIssueProjection = {
  id: "00000000-0000-4000-8000-00000000000a",
  repositoryName: "octo/overflow",
  issueNumber: 134,
  title: "Read API for the eligible issue board",
  url: "https://github.com/octo/overflow/issues/134",
  openingName: "Scope",
  openingLabel: "size/M",
  comparisonPoints: 5,
  reservePoints: 5,
  asksOutsideRepository: false,
  doneWhen: null,
  createdAt: "2026-09-09T00:00:00.000Z", recordedAt: "2026-09-06T00:00:00.000Z",
};

beforeEach(() => {
  vi.clearAllMocks();
});

/**
 * Direct-call harness: the query is a mock on the injected dependencies, so
 * each case drives one arm of the route against the member gate.
 */
function issueDependencies(overrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
  return {
    getSession: vi.fn().mockResolvedValue({ user: { id: memberId, role: "MEMBER" } }),
    findAccountByTokenHash: vi.fn().mockResolvedValue(null),
    getCurrentRole: vi.fn().mockResolvedValue("MEMBER"),
    listEligibleIssues: vi.fn().mockResolvedValue([]),
    ...overrides,
  };
}

function issuesRequest(query = ""): Request {
  return new Request(`https://overflow.example/api/issues${query}`);
}

describe("GET /api/issues", () => {
  it("does not name the internal placeholder of an issue with several assignees as a GitHub login", async () => {
    const dependencies = issueDependencies({ listEligibleIssues: vi.fn().mockResolvedValue([
      { ...eligibleIssue, claimState: "CLAIMED", assigneeGitHubLogin: AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN },
    ]) });

    const response = await createIssuesGetHandler(dependencies)(issuesRequest("?claimState=ALL"));

    await expect(response.text()).resolves.not.toContain(AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN);
  });

  it("answers an anonymous request with the 401 sign-in refusal, before the query runs", async () => {
    const dependencies = issueDependencies({
      getSession: vi.fn().mockResolvedValue(null),
    });

    const response = await createIssuesGetHandler(dependencies)(issuesRequest());

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: { code: "UNAUTHENTICATED", message: credentialRequired() },
    });
    expect(dependencies.listEligibleIssues).not.toHaveBeenCalled();
  });

  it("answers a member whose account no longer exists with the 403 member refusal, before the query runs", async () => {
    const dependencies = issueDependencies({
      getCurrentRole: vi.fn().mockResolvedValue(null),
    });

    const response = await createIssuesGetHandler(dependencies)(issuesRequest());

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: { code: "FORBIDDEN", message: "A member account is required." },
    });
    expect(dependencies.listEligibleIssues).not.toHaveBeenCalled();
  });

  it("answers 200 with the eligible issue board the query returned", async () => {
    const dependencies = issueDependencies({
      listEligibleIssues: vi.fn().mockResolvedValue([eligibleIssue]),
    });

    const response = await createIssuesGetHandler(dependencies)(issuesRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([{ ...eligibleIssue, assignmentAmbiguous: false }]);
    expect(dependencies.listEligibleIssues).toHaveBeenCalledExactlyOnceWith(
      memberId,
      { repository: undefined, openingLabel: undefined, claimState: "OPEN", page: undefined, pageSize: undefined },
    );
  });

  it("answers each row's outside-repository mark as the query projected it", async () => {
    const markedIssue = { ...eligibleIssue, id: "00000000-0000-4000-8000-00000000000b", asksOutsideRepository: true };
    const dependencies = issueDependencies({
      listEligibleIssues: vi.fn().mockResolvedValue([markedIssue, eligibleIssue]),
    });

    const response = await createIssuesGetHandler(dependencies)(issuesRequest());

    const rows = (await response.json()) as EligibleIssueProjection[];
    expect(rows.map((row) => [row.id, row.asksOutsideRepository])).toEqual([
      [markedIssue.id, true],
      [eligibleIssue.id, false],
    ]);
  });

  it("answers each row's done-when statement as the query projected it", async () => {
    const doneWhen = { text: "Done when the board reads every row.", notice: DONE_WHEN_NOTICE };
    const statedIssue = { ...eligibleIssue, id: "00000000-0000-4000-8000-00000000000c", doneWhen };
    const dependencies = issueDependencies({
      listEligibleIssues: vi.fn().mockResolvedValue([statedIssue, eligibleIssue]),
    });

    const response = await createIssuesGetHandler(dependencies)(issuesRequest());

    const rows = (await response.json()) as EligibleIssueProjection[];
    expect(rows.map((row) => [row.id, row.doneWhen])).toEqual([
      [statedIssue.id, doneWhen],
      [eligibleIssue.id, null],
    ]);
  });

  it("passes the repository and opening label filters through to the query", async () => {
    const dependencies = issueDependencies();

    await createIssuesGetHandler(dependencies)(
      issuesRequest("?repository=octo/overflow&openingLabel=size/M"),
    );

    expect(dependencies.listEligibleIssues).toHaveBeenCalledExactlyOnceWith(
      memberId,
      { repository: "octo/overflow", openingLabel: "size/M", claimState: "OPEN", page: undefined, pageSize: undefined },
    );
  });

  it.each(["CLAIMED", "ALL"] as const)(
    "passes a recognized %s claim state through to the query",
    async (claimState) => {
      const dependencies = issueDependencies();

      await createIssuesGetHandler(dependencies)(issuesRequest(`?claimState=${claimState}`));

      expect(dependencies.listEligibleIssues).toHaveBeenCalledExactlyOnceWith(
        memberId,
        { repository: undefined, openingLabel: undefined, claimState, page: undefined, pageSize: undefined },
      );
    },
  );

  it.each(["OPEN", "open", "", "WHATEVER"] as const)(
    "answers the unclaimed board when the requested claim state is %s",
    async (requestedClaimState) => {
      const dependencies = issueDependencies();

      await createIssuesGetHandler(dependencies)(
        issuesRequest(`?claimState=${encodeURIComponent(requestedClaimState)}`),
      );

      expect(dependencies.listEligibleIssues).toHaveBeenCalledExactlyOnceWith(
        memberId,
        { repository: undefined, openingLabel: undefined, claimState: "OPEN", page: undefined, pageSize: undefined },
      );
    },
  );

  it("parses a repeated filter value as absent, as the issues page does", async () => {
    const dependencies = issueDependencies();

    await createIssuesGetHandler(dependencies)(
      issuesRequest("?repository=octo/overflow&repository=other/repo"),
    );

    expect(dependencies.listEligibleIssues).toHaveBeenCalledExactlyOnceWith(
      memberId,
      { repository: undefined, openingLabel: undefined, claimState: "OPEN" },
    );
  });

  it("answers a query failure with the route's 502", async () => {
    const dependencies = issueDependencies({
      listEligibleIssues: vi.fn().mockRejectedValue(new Error("ledger outage")),
    });

    const response = await createIssuesGetHandler(dependencies)(issuesRequest());

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({
      error: { code: "UPSTREAM_FAILURE", message: "Unable to load the eligible issues." },
    });
  });

  it("passes the requested page and page size through to the query", async () => {
    const dependencies = issueDependencies();

    await createIssuesGetHandler(dependencies)(issuesRequest("?page=3&pageSize=50"));

    expect(dependencies.listEligibleIssues).toHaveBeenCalledExactlyOnceWith(
      memberId,
      { repository: undefined, openingLabel: undefined, claimState: "OPEN", page: 3, pageSize: 50 },
    );
  });

  it.each(["page", "pageSize"] as const)(
    "reads %s as absent, so the query's defaults stand, when the value is not a number",
    async (name) => {
      const dependencies = issueDependencies();

      await createIssuesGetHandler(dependencies)(issuesRequest(`?${name}=abc`));

      expect(dependencies.listEligibleIssues).toHaveBeenCalledExactlyOnceWith(
        memberId,
        { repository: undefined, openingLabel: undefined, claimState: "OPEN", page: undefined, pageSize: undefined },
      );
    },
  );

  it("parses a repeated page value as absent, as the filters are", async () => {
    const dependencies = issueDependencies();

    await createIssuesGetHandler(dependencies)(issuesRequest("?page=2&page=3"));

    expect(dependencies.listEligibleIssues).toHaveBeenCalledExactlyOnceWith(
      memberId,
      { repository: undefined, openingLabel: undefined, claimState: "OPEN", page: undefined, pageSize: undefined },
    );
  });

  it("passes a fractional page through for the query to clamp", async () => {
    const dependencies = issueDependencies();

    await createIssuesGetHandler(dependencies)(issuesRequest("?page=2.5"));

    expect(dependencies.listEligibleIssues).toHaveBeenCalledExactlyOnceWith(
      memberId,
      { repository: undefined, openingLabel: undefined, claimState: "OPEN", page: 2.5, pageSize: undefined },
    );
  });

  it.each([
    ["1e17", 1e17],
    ["1e308", 1e308],
    ["9007199254740991", Number.MAX_SAFE_INTEGER],
  ] as const)(
    "passes a huge page written %s through for the query module to bound, answering 200",
    async (raw, parsed) => {
      const dependencies = issueDependencies();

      const response = await createIssuesGetHandler(dependencies)(issuesRequest(`?page=${raw}`));

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual([]);
      expect(dependencies.listEligibleIssues).toHaveBeenCalledExactlyOnceWith(
        memberId,
        { repository: undefined, openingLabel: undefined, claimState: "OPEN", page: parsed, pageSize: undefined },
      );
    },
  );
});
