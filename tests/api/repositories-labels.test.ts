import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PostgresRepositoryStore } from "@/lib/repositories/postgres-store";
import { MAX_WALK_PAGES } from "@/lib/github/collection-walk-bound";
import { GitHubApiError } from "@/lib/github/errors";
import * as labelsRoute from "@/app/api/repositories/labels/route";

// Release stores evaluated with this file's mocked database client.
vi.hoisted(() => { vi.resetModules(); });
afterAll(() => { vi.resetModules(); });

const {
  readSession,
  getForgeToken,
  GitLabGateway,
  listRepositoryLabels,
  GitLabApiError,
  isUnclassifiedGitLabFailure,
} = vi.hoisted(() => {
  class GitLabApiError extends Error {
    public readonly body: string | null;
    public readonly status: number;

    public constructor(status: number, body: string | null = null) {
      super(`GitLab API request failed with status ${status}.`);
      this.status = status;
      this.name = "GitLabApiError";
      this.body = body === null ? null : body.slice(0, 500);
    }
  }
  // The same gate the real predicate applies (api-error.ts): not a
  // GitLabApiError at all, or a status none of the labels route's arms
  // classify. The route under test imports its predicate from
  // @/lib/gitlab/api-error, so this module is mocked over the SAME fake class
  // the gateway failures are built from — the real predicate's instanceof
  // would never recognize a fake instance and every failure would read as
  // unclassified.
  const isUnclassifiedGitLabFailure = (error: unknown): boolean =>
    !(error instanceof GitLabApiError) || ![401, 403, 404, 429].includes(error.status);
  return {
    readSession: vi.fn(),
    getForgeToken: vi.fn(),
    GitLabGateway: vi.fn(),
    listRepositoryLabels: vi.fn(),
    GitLabApiError,
    isUnclassifiedGitLabFailure,
  };
});
vi.mock("@/auth", () => ({ auth: readSession }));
vi.mock("@/lib/db/client", () => ({ getSql: () => vi.fn() }));
vi.mock("@/lib/forge/postgres-identities-store", () => ({
  PostgresForgeIdentityStore: class {
    public getForgeToken = getForgeToken;
  },
}));
vi.mock("@/lib/gitlab/client", () => ({ GitLabGateway, GitLabApiError }));
vi.mock("@/lib/gitlab/api-error", () => ({ GitLabApiError, isUnclassifiedGitLabFailure }));

beforeEach(() => {
  readSession.mockReset().mockResolvedValue(null);
  getForgeToken.mockReset();
  GitLabGateway.mockReset();
  listRepositoryLabels.mockReset();
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

// A test whose subject legitimately emits server-side output (the
// collection-walk bound diagnostic) names the method here before acting, and
// the teardown skips it.
const consoleOutputAllowed = new Set<string>();

afterEach(() => {
  try {
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      if (!consoleOutputAllowed.has(method)) {
        expect(console[method]).not.toHaveBeenCalled();
      }
    }
  } finally {
    consoleOutputAllowed.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

const storedToken = "stored-github-oauth-token";

function labelsRequest(query = "?owner=octo&name=overflow"): Request {
  return new Request(`https://overflow.internal/api/repositories/labels${query}`);
}

describe("GET /api/repositories/labels", () => {
  it("exposes GET only, so other verbs never reach a handler", async () => {
    const verbs = labelsRoute as unknown as Record<string, unknown>;
    expect(verbs.GET).toBeTypeOf("function");
    for (const verb of ["POST", "PATCH", "PUT", "DELETE"]) {
      expect(verbs[verb], `${verb} must not be exported from the labels route`).toBeUndefined();
    }
  });

  it("returns a structured 401 without a session", async () => {
    const response = await labelsRoute.GET(labelsRequest());

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: { code: "UNAUTHENTICATED", message: "Sign in is required." },
    });
  });

  it("returns a structured 401 when the session user has no eligible role", async () => {
    readSession.mockResolvedValue({ user: { id: "sponsor-id" } });

    const response = await labelsRoute.GET(labelsRequest());

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: { code: "UNAUTHENTICATED", message: "Sign in is required." },
    });
  });

  it.each([
    ["a dot segment for the owner", "?owner=..&name=overflow"],
    ["a dot segment for the name", "?owner=octo&name=.."],
    ["a slash inside the owner", "?owner=octo/overflow&name=overflow"],
    ["a URL-encoded slash inside the owner", "?owner=octo%2Foverflow&name=overflow"],
    ["a URL-encoded slash inside the name", "?owner=octo&name=over%2Fflow"],
    ["an empty owner", "?owner=&name=overflow"],
    ["an empty name", "?owner=octo&name="],
    ["a missing owner", "?name=overflow"],
    ["a missing name", "?owner=octo"],
    ["an empty query", ""],
    ["a duplicated owner parameter", "?owner=octo&owner=other&name=overflow"],
    ["an unexpected parameter", "?owner=octo&name=overflow&per_page=1"],
  ])("returns a structured 400 for %s", async (_what, query) => {
    readSession.mockResolvedValue(memberSession());

    const response = await labelsRoute.GET(labelsRequest(query));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: { code: "INVALID_REQUEST", message: "Invalid repository labels request." },
    });
  });

  it("returns a structured 502 when the account has no stored GitHub token", async () => {
    readSession.mockResolvedValue(memberSession());
    vi.spyOn(PostgresRepositoryStore.prototype, "getGitHubAccessToken").mockResolvedValue(null);

    const response = await labelsRoute.GET(labelsRequest());

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({
      error: { code: "UPSTREAM_FAILURE", message: "Unable to read the repository labels on GitHub." },
    });
  });

  it("returns a structured 502 and hides the stored token when the token read fails", async () => {
    readSession.mockResolvedValue(memberSession());
    vi.spyOn(PostgresRepositoryStore.prototype, "getGitHubAccessToken")
      .mockRejectedValue(new Error(`read failed with ${storedToken}`));

    const response = await labelsRoute.GET(labelsRequest());
    const body = await response.json();

    expect(response.status).toBe(502);
    expect(body).toEqual({
      error: { code: "UPSTREAM_FAILURE", message: "Unable to read the repository labels on GitHub." },
    });
    expect(JSON.stringify(body)).not.toContain(storedToken);
  });

  it("passes a GitHub rate limit through as a 429 through the real gateway", async () => {
    readSession.mockResolvedValue(memberSession());
    stubStoredToken();
    const fetchGitHub = vi.fn<typeof fetch>(async () =>
      new Response("private-body access-token-should-not-leak", {
        status: 403,
        headers: { "retry-after": "60", "x-private": "private-header" },
      }));
    vi.stubGlobal("fetch", fetchGitHub);

    const response = await labelsRoute.GET(labelsRequest());
    const body = await response.json();

    expect(response.status).toBe(429);
    expect(body.error.code).toBe("GITHUB_RATE_LIMITED");
    expect(body.error.message).toContain("GitHub rate-limited the request to read the repository labels (HTTP 403).");
    expect(body.error.message).toContain("Retry after 60 seconds.");
    expect(JSON.stringify(body)).not.toMatch(/access-token-should-not-leak|private-body|private-header/);
  });

  it.each([
    ["1", "Retry after 1 second."],
    ["2", "Retry after 2 seconds."],
  ])("passes a GitHub rate limit retry-after of %s seconds through with the plural matching it", async (retryAfter, delay) => {
    readSession.mockResolvedValue(memberSession());
    stubStoredToken();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () =>
      new Response("private-body access-token-should-not-leak", {
        status: 403,
        headers: { "retry-after": retryAfter, "x-private": "private-header" },
      })));

    const response = await labelsRoute.GET(labelsRequest());
    const body = await response.json();

    expect(response.status).toBe(429);
    expect(body.error.code).toBe("GITHUB_RATE_LIMITED");
    expect(body.error.message).toContain("GitHub rate-limited the request to read the repository labels (HTTP 403).");
    expect(body.error.message).toContain(delay);
    expect(JSON.stringify(body)).not.toMatch(/access-token-should-not-leak|private-body|private-header/);
  });

  it("answers a 502 for another GitHub API failure through the real gateway", async () => {
    consoleOutputAllowed.add("error");
    readSession.mockResolvedValue(memberSession());
    stubStoredToken();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () =>
      new Response("private-body access-token-should-not-leak", {
        status: 500,
        headers: { "x-private": "private-header" },
      })));

    const response = await labelsRoute.GET(labelsRequest());
    const body = await response.json();

    expect(response.status).toBe(502);
    expect(body).toEqual({
      error: { code: "UPSTREAM_FAILURE", message: "Unable to read the repository labels on GitHub." },
    });
    expect(JSON.stringify(body)).not.toMatch(/access-token-should-not-leak|private-body|private-header/);
  });

  // No arm classifies a 5xx, so it reaches the generic 502 whose fixed string
  // names neither the status nor anything else about the failure. The answer is
  // unchanged; what an operator reads is the log, and the status is what it has
  // to name.
  it("names the unclassified GitHub status when the labels read answers a 5xx", async () => {
    consoleOutputAllowed.add("error");
    readSession.mockResolvedValue(memberSession());
    stubStoredToken();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () =>
      new Response("private-body access-token-should-not-leak", {
        status: 503,
        headers: { "x-private": "private-header" },
      })));

    await labelsRoute.GET(labelsRequest());

    // The recorded argument is the error itself, not a rendering of it: the
    // status is read off the object, and the upstream body rides along with it
    // — what GitHub actually said is what the operator log is for here (see
    // readRepositoryLabels' doc comment).
    const recorded = vi.mocked(console.error).mock.calls.flat();
    const failure = recorded.find((argument): argument is GitHubApiError => argument instanceof GitHubApiError);
    expect(failure).toBeDefined();
    expect(failure?.status).toBe(503);
    expect(failure?.body).toContain("private-body");
  });

  it("answers a GitHub credential rejection with an actionable 401 through the real gateway", async () => {
    readSession.mockResolvedValue(memberSession());
    stubStoredToken();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () =>
      new Response("private-body access-token-should-not-leak", {
        status: 401,
        headers: { "x-private": "private-header" },
      })));

    const response = await labelsRoute.GET(labelsRequest());
    const body = await response.json();

    expect(response.status).toBe(401);
    expect(body).toEqual({
      error: {
        code: "GITHUB_CREDENTIALS",
        message: "GitHub rejected the authorization Overflow holds for this account (HTTP 401) while trying to read the repository labels. To refresh the authorization, sign out of Overflow and sign in again with GitHub, then retry.",
      },
    });
    expect(JSON.stringify(body)).not.toMatch(/access-token-should-not-leak|private-body|private-header/);
  });

  it("answers a GitHub credential rejection with 401 even when it carries rate-limit headers", async () => {
    readSession.mockResolvedValue(memberSession());
    stubStoredToken();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () =>
      new Response("private-body access-token-should-not-leak", {
        status: 401,
        headers: { "retry-after": "60", "x-private": "private-header" },
      })));

    const response = await labelsRoute.GET(labelsRequest());
    const body = await response.json();

    expect(response.status).toBe(401);
    expect(body).toEqual({
      error: {
        code: "GITHUB_CREDENTIALS",
        message: "GitHub rejected the authorization Overflow holds for this account (HTTP 401) while trying to read the repository labels. To refresh the authorization, sign out of Overflow and sign in again with GitHub, then retry.",
      },
    });
    expect(JSON.stringify(body)).not.toMatch(/access-token-should-not-leak|private-body|private-header/);
  });

  it("answers a non-rate-limited GitHub 403 with the GITHUB_ACCESS guidance through the real gateway", async () => {
    readSession.mockResolvedValue(memberSession());
    stubStoredToken();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () =>
      new Response("private-body access-token-should-not-leak", {
        status: 403,
        headers: { "x-private": "private-header" },
      })));

    const response = await labelsRoute.GET(labelsRequest());
    const body = await response.json();

    expect(response.status).toBe(403);
    expect(body).toEqual({
      error: {
        code: "GITHUB_ACCESS",
        message: "GitHub refused to read the repository labels (HTTP 403). GitHub answers 403 both when the Overflow OAuth application is not yet authorized and when it is temporarily limiting requests, and this response carries nothing that separates the two causes. Wait a minute and retry before changing anything. This may be caused by missing authorization for the Overflow OAuth application. Review Overflow's authorization at https://github.com/settings/applications, then retry.",
      },
    });
    expect(JSON.stringify(body)).not.toMatch(/access-token-should-not-leak|private-body|private-header/);
  });

  it("answers a GitHub 404 with the GITHUB_ACCESS guidance through the real gateway", async () => {
    readSession.mockResolvedValue(memberSession());
    stubStoredToken();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () =>
      new Response("private-body access-token-should-not-leak", {
        status: 404,
        headers: { "x-private": "private-header" },
      })));

    const response = await labelsRoute.GET(labelsRequest());
    const body = await response.json();

    expect(response.status).toBe(403);
    expect(body).toEqual({
      error: {
        code: "GITHUB_ACCESS",
        message: "GitHub answered 404 for the request to read the repository labels. GitHub returns 404 rather than 403 when it will not reveal a resource, which can indicate missing authorization. The repository may also have been renamed, moved or deleted. This may be caused by missing authorization for the Overflow OAuth application. Review Overflow's authorization at https://github.com/settings/applications, then retry.",
      },
    });
    expect(JSON.stringify(body)).not.toMatch(/access-token-should-not-leak|private-body|private-header/);
  });

  it("reads the repository's labels with the account's stored token", async () => {
    readSession.mockResolvedValue(memberSession());
    stubStoredToken();
    const fetchGitHub = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/repos/octo/overflow/labels");
      return Response.json([{ name: "size/S" }, { name: "size/M" }]);
    });
    vi.stubGlobal("fetch", fetchGitHub);

    const response = await labelsRoute.GET(labelsRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ labels: ["size/S", "size/M"] });
    expect(fetchGitHub).toHaveBeenCalledTimes(1);
    const [, init] = fetchGitHub.mock.calls[0]!;
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${storedToken}`);
  });

  it("reads every label page before answering", async () => {
    readSession.mockResolvedValue(memberSession());
    stubStoredToken();
    const pages: string[][] = [["size/S", "size/M"], ["size/L"]];
    const fetchGitHub = vi.fn<typeof fetch>(async (input) => {
      const page = new URL(String(input)).searchParams.get("page");
      const index = Number(page) - 1;
      const labels = pages[index] ?? [];
      return new Response(JSON.stringify(labels.map((name) => ({ name }))), {
        status: 200,
        headers: index + 1 < pages.length ? { link: `<https://api.github.com/repos/octo/overflow/labels?per_page=100&page=${index + 2}>; rel="next"` } : {},
      });
    });
    vi.stubGlobal("fetch", fetchGitHub);

    const response = await labelsRoute.GET(labelsRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ labels: ["size/S", "size/M", "size/L"] });
    expect(fetchGitHub).toHaveBeenCalledTimes(2);
  });

  // A walk that trips the collection-walk bound answers the same generic 502
  // as any other upstream failure, and the bound's own message — the collection
  // it was reading and the ceiling it stopped at — is the only thing that tells
  // the two apart. The walk here is the real one: an instance that advertises a
  // continuation on every response never stops on its own.
  it("logs the collection-walk bound's error when a label walk trips the bound", async () => {
    consoleOutputAllowed.add("error");
    readSession.mockResolvedValue(memberSession());
    stubStoredToken();
    const fetchGitHub = vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify([{ name: "size/S" }]),
      { status: 200, headers: { link: '<https://api.github.com/repos/octo/overflow/labels?per_page=100&page=2>; rel="next"' } },
    ));
    vi.stubGlobal("fetch", fetchGitHub);

    const response = await labelsRoute.GET(labelsRequest());
    const body = await response.json();

    expect(response.status).toBe(502);
    expect(body).toEqual({ error: { code: "UPSTREAM_FAILURE", message: "Unable to read the repository labels on GitHub." } });
    expect(fetchGitHub).toHaveBeenCalledTimes(MAX_WALK_PAGES + 1);
    // The message IS the contract here: which collection was being walked and
    // which ceiling ended it are what an operator reads the log for.
    const logged = vi.mocked(console.error).mock.calls.flat();
    const boundError = logged.find((argument): argument is Error => argument instanceof Error);
    expect(boundError?.message).toContain("repository labels");
    expect(boundError?.message).toContain(String(MAX_WALK_PAGES));
  });

  it("strips a .git suffix from the name before reading the labels", async () => {
    readSession.mockResolvedValue(memberSession());
    stubStoredToken();
    const fetchGitHub = vi.fn<typeof fetch>(async (input) => {
      expect(new URL(String(input)).pathname).toBe("/repos/octo/overflow/labels");
      return Response.json([{ name: "size/S" }]);
    });
    vi.stubGlobal("fetch", fetchGitHub);

    const response = await labelsRoute.GET(labelsRequest("?owner=octo&name=overflow.git"));

    expect(response.status).toBe(200);
    expect(fetchGitHub).toHaveBeenCalledTimes(1);
  });

  // rejectUntrustedRequest refuses a request carrying no Origin header, but a
  // same-origin browser fetch() GET sends none, so guarding this verb would
  // refuse the read the registration form makes. The session gate is what
  // limits this route; see the moderation GET routes for the standing pattern.
  it("answers a browser-shaped request that carries no Origin header", async () => {
    readSession.mockResolvedValue(memberSession());
    stubStoredToken();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => Response.json([{ name: "size/S" }])));

    const response = await labelsRoute.GET(labelsRequest());

    expect(response.status).toBe(200);
  });
});

describe("GET /api/repositories/labels (GitLab)", () => {
  it("reads the GitLab project's labels through the linked identity's token", async () => {
    readSession.mockResolvedValue(memberSession());
    stubLinkedIdentity("gitlab-pat");
    stubGitLabGatewayLabels(["bug", "feature"]);

    const response = await labelsRoute.GET(gitlabLabelsRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ labels: ["bug", "feature"] });
    expect(JSON.stringify(body)).not.toContain("gitlab-pat");
    expect(getForgeToken).toHaveBeenCalledTimes(1);
    expect(getForgeToken).toHaveBeenCalledWith("sponsor-id", "https://gitlab.example");
    expect(GitLabGateway).toHaveBeenCalledTimes(1);
    expect(GitLabGateway).toHaveBeenCalledWith({ instanceUrl: "https://gitlab.example", token: "gitlab-pat" });
    expect(listRepositoryLabels).toHaveBeenCalledTimes(1);
    expect(listRepositoryLabels).toHaveBeenCalledWith({ owner: "group", name: "proj" });
  });

  it("answers a structured 404 when no GitLab identity is linked for the instance", async () => {
    readSession.mockResolvedValue(memberSession());
    stubLinkedIdentity();
    getForgeToken.mockResolvedValue(null);

    const response = await labelsRoute.GET(gitlabLabelsRequest());
    const body = await response.json();

    expect(response.status).toBe(404);
    expect(body.error.code).toBe("NOT_FOUND");
    expect(body.error.message).toContain("https://gitlab.example");
    expect(body.error.message.endsWith("Link one on the dashboard's Forge identities page, then retry.")).toBe(true);
  });

  it.each([
    ["only two keys", "?provider=gitlab&instance=https://gitlab.example"],
    ["four keys", "?provider=gitlab&instance=https://gitlab.example&project=group/proj&extra=1"],
    ["a non-gitlab provider", "?provider=github&instance=https://gitlab.example&project=group/proj"],
  ])("returns a structured 400 for a GitLab query carrying %s", async (_what, query) => {
    readSession.mockResolvedValue(memberSession());
    stubLinkedIdentity();

    const response = await labelsRoute.GET(labelsRequest(query));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: { code: "INVALID_REQUEST", message: "Invalid repository labels request." },
    });
    expect(getForgeToken).not.toHaveBeenCalled();
  });

  // A 500 has its own test below — no arm classifies it, so it is the route's
  // one logged GitLab failure. These rows are exactly the classified set, and
  // classified failures stay silent: each row's message already names the
  // remedy, so the only operator-facing record is the answer itself. The
  // assertion pins that silence on each row (and the file's afterEach harness
  // fails any run where unexpected console output leaks anywhere).
  it.each([
    [401, 403, "FORBIDDEN", "GitLab refused the labels read through your linked identity (HTTP 401). The identity may have been revoked; re-link it on the dashboard's Forge identities page, then retry."],
    [403, 403, "FORBIDDEN", "GitLab refused the labels read through your linked identity (HTTP 403). The identity may have been revoked; re-link it on the dashboard's Forge identities page, then retry."],
    [404, 404, "NOT_FOUND", "No GitLab project with that id or path is visible through your linked identity. Check the project id or path and that the identity still has access, then retry."],
    [429, 429, "RATE_LIMITED", "GitLab rate-limited the labels read (HTTP 429). Please retry later."],
  ])("maps a GitLab HTTP %s upstream failure to %s %s and logs nothing", async (upstreamStatus, expectedStatus, expectedCode, expectedMessage) => {
    readSession.mockResolvedValue(memberSession());
    stubLinkedIdentity();
    stubGitLabGatewayFailure(new GitLabApiError(upstreamStatus));

    const response = await labelsRoute.GET(gitlabLabelsRequest());
    const body = await response.json();

    expect(response.status).toBe(expectedStatus);
    expect(body).toEqual({ error: { code: expectedCode, message: expectedMessage } });
    expect(console.error).not.toHaveBeenCalled();
  });

  // No arm classifies a 5xx, so it reaches the generic 502 whose fixed string
  // names neither the status nor anything else about the failure. The answer is
  // unchanged; what an operator reads is the log, and the status is what it has
  // to name.
  it("logs the unclassified GitLab status when the labels read answers a 5xx", async () => {
    consoleOutputAllowed.add("error");
    readSession.mockResolvedValue(memberSession());
    stubLinkedIdentity();
    stubGitLabGatewayFailure(new GitLabApiError(500, "gitlab-500-upstream-diagnostic"));

    const response = await labelsRoute.GET(gitlabLabelsRequest());
    const body = await response.json();

    expect(response.status).toBe(502);
    expect(body).toEqual({
      error: { code: "UPSTREAM_FAILURE", message: "Unable to read the repository labels on GitLab." },
    });
    expect(console.error).toHaveBeenCalledTimes(1);
    // The log line itself is part of the contract — the fixed phrase an
    // operator greps the service log for — so it is pinned exactly.
    expect(vi.mocked(console.error).mock.calls[0]![0]).toBe("Reading the repository labels on GitLab failed.");
    // The recorded argument is the error itself, not a rendering of it: the
    // status is read off the object, and the upstream body rides along with
    // it — what GitLab actually said is what the operator log is for here
    // (see readGitLabLabels' doc comment).
    const failure = vi.mocked(console.error).mock.calls.flat()
      .find((argument): argument is InstanceType<typeof GitLabApiError> => argument instanceof GitLabApiError);
    expect(failure).toBeDefined();
    expect(failure?.status).toBe(500);
    expect(failure?.body).toContain("gitlab-500-upstream-diagnostic");
  });

  // The collection-walk bound throws a plain Error — no status, no endpoint —
  // so it matches no arm either, and it logs the same way while the answer
  // stays the generic 502 (the GitHub-side walk-bound test's mirror).
  it("logs the collection-walk bound's plain error when the GitLab labels walk trips it", async () => {
    consoleOutputAllowed.add("error");
    readSession.mockResolvedValue(memberSession());
    stubLinkedIdentity();
    stubGitLabGatewayFailure(new Error("repository labels: walked past the ceiling of 500 pages"));

    const response = await labelsRoute.GET(gitlabLabelsRequest());
    const body = await response.json();

    expect(response.status).toBe(502);
    expect(body).toEqual({
      error: { code: "UPSTREAM_FAILURE", message: "Unable to read the repository labels on GitLab." },
    });
    const boundError = vi.mocked(console.error).mock.calls.flat()
      .find((argument): argument is Error => argument instanceof Error);
    expect(boundError?.message).toContain("repository labels");
    expect(boundError?.message).toContain("ceiling");
  });

  // Status 0 is the client's transport rank — an unreachable instance, an
  // unparsable body, a structurally wrong success body — never an HTTP status
  // GitLab sent, so no arm explains it and it logs like any other
  // unclassified failure.
  it("logs a transport-rank GitLab failure (status 0) like any other unclassified failure", async () => {
    consoleOutputAllowed.add("error");
    readSession.mockResolvedValue(memberSession());
    stubLinkedIdentity();
    stubGitLabGatewayFailure(
      new GitLabApiError(0, "GitLab returned an unparsable body from /projects/group%2Fproj/labels."),
    );

    const response = await labelsRoute.GET(gitlabLabelsRequest());
    const body = await response.json();

    expect(response.status).toBe(502);
    expect(body).toEqual({
      error: { code: "UPSTREAM_FAILURE", message: "Unable to read the repository labels on GitLab." },
    });
    const failure = vi.mocked(console.error).mock.calls.flat()
      .find((argument): argument is InstanceType<typeof GitLabApiError> => argument instanceof GitLabApiError);
    expect(failure).toBeDefined();
    expect(failure?.status).toBe(0);
    expect(failure?.body).toContain("unparsable body");
  });

  it("returns a structured 400 carrying the normalization refusal for a malformed instance URL", async () => {
    readSession.mockResolvedValue(memberSession());
    stubLinkedIdentity();

    const response = await labelsRoute.GET(labelsRequest("?provider=gitlab&instance=not%20a%20url&project=group%2Fproj"));
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body).toEqual({
      error: { code: "INVALID_REQUEST", message: "The instance URL must be an absolute URL." },
    });
    expect(getForgeToken).not.toHaveBeenCalled();
  });

  it("refuses an http instance as a structured 400 before any token lookup or outbound request", async () => {
    readSession.mockResolvedValue(memberSession());
    // Everything past the scheme gate is stubbed to succeed, so a missing
    // refusal would read labels over http with the member's token.
    stubLinkedIdentity("gitlab-pat");
    stubGitLabGatewayLabels(["bug"]);
    const outbound = vi.fn(async () => new Response("[]", { status: 200 }));
    vi.stubGlobal("fetch", outbound);

    const response = await labelsRoute.GET(
      labelsRequest("?provider=gitlab&instance=http%3A%2F%2Fgitlab.example&project=group%2Fproj"),
    );
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body).toEqual({
      error: { code: "INVALID_REQUEST", message: "The instance URL must use https." },
    });
    expect(getForgeToken).not.toHaveBeenCalled();
    expect(GitLabGateway).not.toHaveBeenCalled();
    expect(listRepositoryLabels).not.toHaveBeenCalled();
    expect(outbound).not.toHaveBeenCalled();
  });

  it("answers a structured 503 when token encryption is not configured", async () => {
    readSession.mockResolvedValue(memberSession());
    // The pin controls the variable it pins: the verify job exports
    // OVERFLOW_TOKEN_ENCRYPTION_KEY for every test it runs, so absence cannot be read
    // from the ambient environment — it is deleted here and restored whatever
    // the case answers.
    const previousKey = process.env.OVERFLOW_TOKEN_ENCRYPTION_KEY;
    delete process.env.OVERFLOW_TOKEN_ENCRYPTION_KEY;
    try {
      stubGitLabGatewayLabels(["bug"]);
      getForgeToken.mockResolvedValue({ token: "gitlab-pat", identityId: "identity-1" });

      const response = await labelsRoute.GET(gitlabLabelsRequest());
      const body = await response.json();

      expect(response.status).toBe(503);
      expect(body).toEqual({
        error: { code: "CONFIGURATION", message: "Token encryption is not configured." },
      });
      expect(getForgeToken).not.toHaveBeenCalled();
    } finally {
      if (previousKey === undefined) delete process.env.OVERFLOW_TOKEN_ENCRYPTION_KEY;
      else process.env.OVERFLOW_TOKEN_ENCRYPTION_KEY = previousKey;
    }
  });

  it("answers the shared 404 when a numeric project id resolves to no project", async () => {
    readSession.mockResolvedValue(memberSession());
    stubLinkedIdentity("gitlab-pat");
    const getRepositoryById = vi.fn();
    GitLabGateway.mockImplementation(function () {
      return { getRepositoryById, listRepositoryLabels };
    });
    getRepositoryById.mockResolvedValue(null);

    const response = await labelsRoute.GET(gitlabLabelsRequest("4242"));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "NOT_FOUND",
        message: "No GitLab project with that id or path is visible through your linked identity. Check the project id or path and that the identity still has access, then retry.",
      },
    });
    expect(getRepositoryById).toHaveBeenCalledTimes(1);
    expect(getRepositoryById).toHaveBeenCalledWith(4242);
    expect(listRepositoryLabels).not.toHaveBeenCalled();
  });

  it("resolves a numeric project id through the gateway before reading its labels", async () => {
    readSession.mockResolvedValue(memberSession());
    stubLinkedIdentity("gitlab-pat");
    const getRepositoryById = vi.fn();
    GitLabGateway.mockImplementation(function () {
      return { getRepositoryById, listRepositoryLabels };
    });
    getRepositoryById.mockResolvedValue({ id: 4242, owner: "group", name: "proj" });
    listRepositoryLabels.mockResolvedValue(new Set(["bug"]));

    const response = await labelsRoute.GET(gitlabLabelsRequest("4242"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ labels: ["bug"] });
    expect(getRepositoryById).toHaveBeenCalledTimes(1);
    expect(getRepositoryById).toHaveBeenCalledWith(4242);
    expect(listRepositoryLabels).toHaveBeenCalledTimes(1);
    expect(listRepositoryLabels).toHaveBeenCalledWith({ owner: "group", name: "proj" });
  });

  it("answers a GitLab-worded 502 when the identity store read fails", async () => {
    readSession.mockResolvedValue(memberSession());
    stubLinkedIdentity();
    getForgeToken.mockRejectedValue(new Error("identity store exploded"));

    const response = await labelsRoute.GET(gitlabLabelsRequest());

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({
      error: { code: "UPSTREAM_FAILURE", message: "Unable to read the repository labels on GitLab." },
    });
  });

  it.each([
    ["a zero id", "0", "The GitLab project id must be a positive integer."],
    ["an id beyond the safe-integer range", "99999999999999999999999999999999", "The GitLab project id must be a positive integer."],
    ["a bare word with no namespace", "justaproject", "Submit the GitLab project as a positive numeric id or a path with namespace, like group/project."],
    ["an address on another server", "https://git.example.org/acme/widget", "That address is not on https://gitlab.example. Choose the GitLab instance that holds the project, or submit its id or path."],
  ])("returns a structured 400 for %s", async (_what, project, expectedMessage) => {
    readSession.mockResolvedValue(memberSession());
    stubLinkedIdentity();

    const response = await labelsRoute.GET(gitlabLabelsRequest(project));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: { code: "INVALID_REQUEST", message: expectedMessage },
    });
  });
});

describe("createLabelsGetHandler (the injected factory)", () => {
  it("serves the labels read through its injected dependencies", async () => {
    const handler = labelsRoute.createLabelsGetHandler({
      getSession: async () => ({ user: { id: "sponsor-id", role: "MEMBER" as const } }),
      getGitHubAccessToken: async () => "stored-github-oauth-token",
      createGitHubGateway: () => ({
        listRepositoryLabels: async () => new Set(["opening:medium", "actual:light"]),
      }),
      createForgeIdentityStore: () => ({
        getForgeToken: async () => ({ token: "gitlab-pat", identityId: "identity-1" }),
      }),
    });

    const response = await handler(labelsRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ labels: ["opening:medium", "actual:light"] });
  });

  it("answers the same structured 401 without a session", async () => {
    const handler = labelsRoute.createLabelsGetHandler({
      getSession: async () => null,
      getGitHubAccessToken: async () => null,
      createGitHubGateway: () => ({ listRepositoryLabels: async () => new Set() }),
      createForgeIdentityStore: () => ({
        getForgeToken: async () => null,
      }),
    });

    const response = await handler(labelsRequest());

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: { code: "UNAUTHENTICATED", message: "Sign in is required." },
    });
  });
});

function gitlabLabelsRequest(project = "group/proj"): Request {
  return labelsRequest(`?provider=gitlab&instance=https://gitlab.example&project=${project}`);
}

function stubLinkedIdentity(token = "gitlab-pat"): void {
  vi.stubEnv("OVERFLOW_TOKEN_ENCRYPTION_KEY", "token-encryption-key");
  getForgeToken.mockResolvedValue({ token, identityId: "identity-1" });
}

function stubGitLabGatewayLabels(labels: string[]): void {
  // The implementation must be a `function` (not an arrow): the route calls
  // `new GitLabGateway(...)`, and vitest refuses to construct a mock whose
  // implementation is not a constructor — returning the instance object from
  // a plain function is the supported shape.
  GitLabGateway.mockImplementation(function () {
    return { listRepositoryLabels };
  });
  listRepositoryLabels.mockResolvedValue(new Set(labels));
}

function stubGitLabGatewayFailure(error: Error): void {
  GitLabGateway.mockImplementation(function () {
    return { listRepositoryLabels };
  });
  listRepositoryLabels.mockRejectedValue(error);
}

function memberSession() {
  return { user: { id: "sponsor-id", role: "MEMBER" as const } };
}

function stubStoredToken() {
  vi.spyOn(PostgresRepositoryStore.prototype, "getGitHubAccessToken").mockResolvedValue(storedToken);
}
