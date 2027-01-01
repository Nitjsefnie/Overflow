import { describe, expect, it, vi } from "vitest";
import { selectClosingPullRequest } from "@/lib/fold/closing-settlement";
import { MAX_WALK_ITEMS, MAX_WALK_PAGES } from "@/lib/gitlab/collection-walk-bound";
import { GitLabGateway, GitLabApiError, gitlabCollectionTotal } from "@/lib/gitlab/client";
import { toGitHubIssue } from "@/lib/gitlab/map";
import { logField } from "@/lib/webhooks/log-field";
import { AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN } from "@/lib/github/types";

const subscribed = { issues_events: true, confidential_issues_events: true, merge_requests_events: true, note_events: true };

describe("scoped GitLab hook configuration", () => {
  it.each([
    ["unchanged", {}, false],
    ["missing issues events", { issues_events: false }, true],
    ["missing confidential issue events", { confidential_issues_events: false }, true],
    ["missing merge request events", { merge_requests_events: false }, true],
    ["missing comment events", { note_events: false }, true],
    ["changed URL", { url: "https://old.test/hook" }, true],
  ])("reports whether %s changes the GitLab subscription", async (_name, differs, changed) => {
    const methods: string[] = [];
    let remote = { id: 81, url: "https://example.test/hook", ...subscribed, push_events: true, ...differs };
    const gateway = new GitLabGateway({ instanceUrl: "https://gitlab.test", token: "synthetic-pat", fetch: async (input, init) => {
      const request = new Request(input, init);
      methods.push(request.method);
      if (request.method === "PUT") remote = { ...remote, ...await request.json() };
      return Response.json(remote);
    } });
    expect(await gateway.configureWebhook({ owner: "group", name: "project" }, 81,
      { callbackUrl: "https://example.test/hook", secret: "fixture-secret" })).toBe(changed);
    expect(methods).toEqual(["GET", "PUT"]);
  });

  it("sanitizes upstream errors during scoped GitLab configuration", async () => {
    const gateway = new GitLabGateway({ instanceUrl: "https://gitlab.test", token: "token", fetch: async () =>
      new Response("synthetic-private-hook-secret", { status: 403 }) });
    const error = await gateway.configureWebhook({ owner: "group", name: "project" }, 81,
      { callbackUrl: "https://example.test", secret: "test-secret" }).catch((error: unknown) => error);
    expect(error).toMatchObject({ status: 403, body: null });
  });
  it("updates the callback and token together despite complete event subscriptions", async () => {
    let remote = { id: 81, url: "https://old.test/hook", token: "old", ...subscribed, push_events: true };
    const methods: string[] = [];
    const putBodies: unknown[] = [];
    const gateway = new GitLabGateway({ instanceUrl: "https://gitlab.test", token: "synthetic-pat", fetch: async (input, init) => {
      const request = new Request(input, init);
      methods.push(request.method);
      if (request.method === "PUT") {
        const body = await request.clone().json();
        putBodies.push(body);
        remote = { ...remote, ...body };
      }
      return Response.json({ ...remote, token: undefined });
    } });
    await gateway.configureWebhook?.({ owner: "group", name: "project" }, 81,
      { callbackUrl: "https://overflow.test/hook?hook=scoped", secret: "scoped-token" });
    expect(methods).toEqual(["GET", "PUT"]);
    expect(remote).toMatchObject({ url: "https://overflow.test/hook?hook=scoped", token: "scoped-token", push_events: true });
    // Exact parameter map: the flag GitLab declares is `issues_events`; a
    // singular `issue_events` alongside it would be dropped as undeclared.
    expect(putBodies[0]).toEqual({
      ...subscribed,
      push_events: true,
      url: "https://overflow.test/hook?hook=scoped",
      token: "scoped-token",
    });
  });

  it.each(["id", "url", "events", "preserved event"])("rejects a configured GitLab hook with incorrect %s", async (wrong) => {
    const before = { id: 81, url: "https://old.test", ...subscribed, push_events: true };
    const gateway = new GitLabGateway({ instanceUrl: "https://gitlab.test", token: "synthetic-pat", fetch: async (_input, init) => {
      if (init?.method !== "PUT") return Response.json(before);
      const config = JSON.parse(String(init.body));
      return Response.json({ ...before, id: wrong === "id" ? 82 : 81,
        url: wrong === "url" ? "https://wrong.test" : config.url, issues_events: wrong !== "events",
        push_events: wrong === "preserved event" ? "false" : true });
    } });
    await expect(gateway.configureWebhook?.({ owner: "group", name: "project" }, 81,
      { callbackUrl: "https://overflow.test/hook", secret: "synthetic-token" })).rejects.toThrow();
  });
});

/**
 * Fixtures model the contract's live-verified shapes: real field names from
 * the forge-evidence probe (an untracked working document, recoverable from
 * git history at commit cf1a5db), including the three-SHA merge evidence of
 * gap 5 and the absent state_reason of item 16.
 */

const project = {
  id: 278964,
  name: "gitlab",
  path: "gitlab",
  path_with_namespace: "gitlab-org/gitlab",
  visibility: "public",
  web_url: "https://gitlab.com/gitlab-org/gitlab",
  namespace: { id: 1, name: "GitLab.org", path: "gitlab-org", kind: "group" },
  permissions: { project_access: { access_level: 40 } },
};

const mergeRequest = {
  id: 5_500_001,
  iid: 17,
  project_id: 278964,
  title: "Fix the fold",
  description: "Closes #12",
  state: "merged",
  web_url: "https://gitlab.com/gitlab-org/gitlab/-/merge_requests/17",
  author: { id: 900, username: "contributor" },
  created_at: "2026-09-11T08:00:00.000Z",
  updated_at: "2026-09-11T12:00:00Z",
  merged_at: "2026-09-11T12:00:00.000+02:00",
  merge_commit_sha: "a".repeat(40),
  sha: "b".repeat(40),
  squash_commit_sha: "c".repeat(40),
  merge_status: "can_be_merged",
};

const issue = {
  id: 6_600_001,
  iid: 12,
  project_id: 278964,
  title: "Broken ledger",
  description: "It broke.",
  state: "opened",
  web_url: "https://gitlab.com/gitlab-org/gitlab/-/issues/12",
  author: { id: 901, username: "sponsor" },
  labels: ["delivered::6", "bug"],
  created_at: "2026-09-10T06:00:00.000Z",
  updated_at: "2026-09-11T09:30:00Z",
  closed_at: null,
  // Contract item 16: GitLab carries no state_reason. The field is absent.
  assignees: [{ id: 902, username: "claimer" }],
};

// Live-verified resource_label_events shape: the label travels as an embedded
// object and the action as "add" | "remove".
const addedLabelEvent = {
  id: 142,
  user: { id: 1, username: "sponsor" },
  created_at: "2026-09-10T08:00:00.000Z",
  resource_type: "Issue",
  resource_id: 253,
  label: { id: 73, name: "delivered::6", color: "#34495E", description: "" },
  action: "add",
};

const removedLabelEvent = {
  ...addedLabelEvent,
  id: 143,
  created_at: "2026-09-11T08:30:00Z",
  label: { id: 74, name: "offered::3", color: "#0033CC", description: "" },
  action: "remove",
};

// A label GitLab can no longer name (deleted since the event): no readable
// evidence, so the mapping must drop it rather than invent a label name.
const deletedLabelEvent = {
  ...addedLabelEvent,
  id: 144,
  label: null,
};

// The length-0 name arm: an event whose label object carries an empty name
// carries no readable evidence either, so the mapping must skip it.
const emptyNameLabelEvent = {
  ...addedLabelEvent,
  id: 145,
  label: { id: 75, name: "" },
};

// Live-verified notes shape: activity records carry `system: true` on the
// same endpoint, and `updated_at` is the only edit witness a note carries.
const systemNote = {
  id: 302,
  body: "closed",
  author: { id: 1, username: "sponsor" },
  created_at: "2026-09-10T09:22:45Z",
  updated_at: "2026-09-10T09:22:45Z",
  system: true,
  noteable_id: 377,
  noteable_type: "Issue",
  project_id: 5,
  resolvable: false,
  confidential: false,
  internal: false,
};

const note = {
  ...systemNote,
  id: 305,
  body: "Fixed by the merge request.",
  created_at: "2026-09-10T09:56:03Z",
  updated_at: "2026-09-10T09:56:03Z",
  system: false,
};

const editedNote = {
  ...note,
  id: 306,
  body: "corrected after the merge",
  created_at: "2026-09-10T10:00:00Z",
  updated_at: "2026-09-11T09:00:00Z",
};

// A note that omits the `system` field entirely: only `system: true` marks
// an activity record, so an unmarked note is a human comment.
const unmarkedNote = {
  id: 307,
  body: "posted before the system flag existed",
  author: { id: 2, username: "contributor" },
  created_at: "2026-09-10T11:00:00Z",
  updated_at: "2026-09-10T11:00:00Z",
};

function gateway(fetchImplementation: typeof fetch): GitLabGateway {
  return new GitLabGateway({
    instanceUrl: "https://gitlab.com",
    token: "glpat-test",
    fetch: fetchImplementation,
  });
}

function jsonRouter(routes: Array<[string, unknown] | [string, unknown, number]>): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const match = routes.find(([pattern]) => request.url.includes(pattern));
    if (match === undefined) {
      return new Response("no route", { status: 404 });
    }
    const [, body, status = 200] = match;
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
}

describe("GitLab collection pagination", () => {
  const repository = { owner: "gitlab-org", name: "gitlab" };
  const projectPath = "/api/v4/projects/gitlab-org%2Fgitlab";
  const issuesUrl = `https://gitlab.com${projectPath}/issues`;
  const closesUrl = `https://gitlab.com${projectPath}/merge_requests/17/closes_issues`;
  const json = (body: unknown, headers: HeadersInit = {}) => new Response(JSON.stringify(body), { headers });
  // A hard transport cap turns missing loop guards into prompt, visible failures.
  function collectionClient(
    pathname: string,
    respond: (request: Request, hit: number) => Response,
    cap = 3,
    instanceUrl = "https://gitlab.com",
  ) {
    const requests: Request[] = [];
    const client = new GitLabGateway({
      instanceUrl,
      token: "glpat-test",
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (new URL(request.url).pathname === pathname) {
          requests.push(request);
          if (requests.length > cap) return new Response("request cap exceeded", { status: 503 });
          return respond(request, requests.length);
        }
        if (new URL(request.url).pathname.endsWith("/merge_requests/17")) return json(mergeRequest);
        return json([]);
      },
    });
    return { client, requests };
  }

  it("reads catalog labels beyond the first 100 labels and stops after page two", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({ name: `label-${index}` }));
    const { client, requests } = collectionClient(`${projectPath}/labels`, (request) =>
      new URL(request.url).searchParams.get("page") === "2"
        ? json([{ name: "settled: 10" }])
        : json(firstPage, { "x-next-page": "2" }), 2);

    const labels = await client.listRepositoryLabels(repository);

    expect.soft(labels.size).toBe(101);
    expect.soft(labels.has("settled: 10")).toBe(true);
    expect.soft(requests).toHaveLength(2);
    expect(labels).toEqual(new Set([...firstPage.map((label) => label.name), "settled: 10"]));
  });

  it("stops after 100 labels when x-next-page is empty", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({ name: `label-${index}` }));
    const { client, requests } = collectionClient(`${projectPath}/labels`, (_, hit) => hit === 1
      ? json(firstPage, { "x-next-page": "" })
      : json([]), 2);

    const labels = await client.listRepositoryLabels(repository);

    expect(labels.size).toBe(100);
    expect(labels).toEqual(new Set(firstPage.map((label) => label.name)));
    expect(requests).toHaveLength(1);
  });

  it("follows the next Link relation and preserves opaque parameters", async () => {
    const next = `${issuesUrl}?pagination=keyset&order_by=created_at&sort=asc&per_page=100&created_at=opaque%2Bvalue&id_after=42&cursor=a%2Fb%3D`;
    const { client, requests } = collectionClient(`${projectPath}/issues`, (_, hit) => hit === 1
      ? json([issue], { link: `<${issuesUrl}>; rel="prev"; title="prior, page", <${next}>; title="next, page"; rel="next", <${issuesUrl}>; rel="last"`, "x-next-cursor": "wrong-fallback" })
      : json([{ ...issue, iid: 13 }]));
    const issues = await client.listIssues(repository);
    expect(issues.map((item) => item.number)).toEqual([12, 13]);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.url).toBe(next);
    expect(requests[1]!.headers.get("authorization")).toBe("Bearer glpat-test");
  });

  it("uses offset pagination for MR commits and reads the latest second-page timestamp", async () => {
    const pathname = `${projectPath}/merge_requests/17/commits`;
    const next = `https://gitlab.com${pathname}?per_page=100&page=2`;
    const { client, requests } = collectionClient(pathname, (_, hit) => hit === 1
      ? json([{ committed_date: "2026-09-11T08:00:00.000Z" }], { link: `<${next}>; rel="next"` })
      : json([{ committed_date: "2026-09-11T11:30:00.000Z" }, { committed_date: "2026-09-11T09:00:00.000Z" }]));
    expect((await client.getPullRequest(repository, 17)).finalCommitAt).toBe("2026-09-11T11:30:00.000Z");
    expect(requests.map((request) => new URL(request.url).search)).toEqual(["?per_page=100&page=1", "?per_page=100&page=2"]);
  });

  it("reads the chronologically latest commit across mixed UTC offsets", async () => {
    // 10:00+02:00 is 08:00Z — EARLIER than 09:30Z, though it sorts later as a
    // string. The lexical maximum would pick 08:00Z; the chronological
    // maximum must pick 09:30Z.
    const { client } = collectionClient(`${projectPath}/merge_requests/17/commits`, () => json([
      { committed_date: "2026-09-26T10:00:00+02:00" },
      { committed_date: "2026-09-26T09:30:00Z" },
    ]));
    expect((await client.getPullRequest(repository, 17)).finalCommitAt).toBe("2026-09-26T09:30:00.000Z");
  });

  it("uses offset pagination for closes_issues", async () => {
    const { client, requests } = collectionClient(`${projectPath}/merge_requests/17/closes_issues`, (_, hit) => hit === 1
      ? json([{ id: 6_600_001, iid: 12, project_id: 278964 }], { "x-next-page": "2" })
      : json([{ id: 6_600_002, iid: 13, project_id: 278964 }]));
    expect(await client.getPullRequestClosingIssues(repository, { id: 5_500_001, number: 17 })).toEqual([
      { id: 6_600_001, number: 12, repositoryGitHubId: 278964 },
      { id: 6_600_002, number: 13, repositoryGitHubId: 278964 },
    ]);
    expect(requests.map((request) => new URL(request.url).search)).toEqual(["?per_page=100&page=1", "?per_page=100&page=2"]);
  });

  it("uses offset pagination for closed_by", async () => {
    const pathname = `${projectPath}/issues/12/closed_by`;
    const { client, requests } = collectionClient(pathname, (_, hit) => {
      const body = [{ ...mergeRequest, iid: hit + 16, merged_at: null }];
      if (hit === 1) return json(body, { link: `<${pathname}?per_page=100&page=2&opaque=keep%2Bme>; rel="next"`, "x-next-page": "99" });
      if (hit === 2) return json(body, { "x-next-page": "3" });
      return json(body);
    });
    expect((await client.getIssueClosingPullRequests(repository, 12)).map((mr) => mr.number)).toEqual([17, 18, 19]);
    expect(requests.map((request) => new URL(request.url).search)).toEqual([
      "?per_page=100&page=1", "?per_page=100&page=2&opaque=keep%2Bme", "?per_page=100&page=3&opaque=keep%2Bme",
    ]);
  });

  it.each([
    ["keyset", {}], ["keyset", { "x-next-cursor": "" }], ["keyset", { "x-next-page": "2" }],
    ["offset", {}], ["offset", { "x-next-page": "" }], ["offset", { "x-next-cursor": "cursor" }],
  ] as const)("stops without a supported continuation (%s, %j)", async (mode, headers) => {
    const pathname = mode === "keyset" ? `${projectPath}/issues` : `${projectPath}/merge_requests/17/closes_issues`;
    const { client, requests } = collectionClient(pathname, () => json([], headers));
    const result = mode === "keyset" ? await client.listIssues(repository)
      : await client.getPullRequestClosingIssues(repository, { id: 5_500_001, number: 17 });
    expect(result).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it.each(["abc", "0", "-1", "1", "1.5", "2e0", "0x2", "9007199254740992"])("rejects invalid offset page headers (%s)", async (page) => {
    const { client, requests } = collectionClient(`${projectPath}/merge_requests/17/closes_issues`, () => json([], { "x-next-page": page }));
    await expect(client.getPullRequestClosingIssues(repository, { id: 5_500_001, number: 17 })).rejects.toThrow(/invalid x-next-page/);
    expect(requests).toHaveLength(1);
  });

  it("rejects repeated cursor values", async () => {
    const { client, requests } = collectionClient(`${projectPath}/issues`, () => json([], { "x-next-cursor": "same-cursor" }));
    await expect(client.listIssues(repository)).rejects.toThrow(/repeated.*(cursor|target)/i);
    expect(requests).toHaveLength(2);
  });

  it("rejects repeated normalized Link targets", async () => {
    const { client, requests } = collectionClient(`${projectPath}/issues`, () => json([], {
      link: `<${issuesUrl}?sort=asc&order_by=created_at&pagination=keyset&per_page=%31%30%30>; rel="next"`,
    }));
    await expect(client.listIssues(repository)).rejects.toThrow(/repeated.*target/i);
    expect(requests).toHaveLength(1);
  });

  it("rejects reused cursors on distinct Link targets", async () => {
    const { client, requests } = collectionClient(`${projectPath}/issues`, (_, hit) => json([], {
      link: `<${issuesUrl}?cursor=same&opaque=${hit}>; rel="next"`,
    }));
    await expect(client.listIssues(repository)).rejects.toThrow(/repeated.*cursor/i);
    expect(requests).toHaveLength(2);
  });

  it("rejects a header that moves backwards from the linked offset page", async () => {
    const { client, requests } = collectionClient(`${projectPath}/merge_requests/17/closes_issues`, (_, hit) => hit === 1
      ? json([], { link: `<${closesUrl}?per_page=100&page=5>; rel="next"` })
      : json([], { "x-next-page": "3" }));
    await expect(client.getPullRequestClosingIssues(repository, { id: 5_500_001, number: 17 })).rejects.toThrow(/invalid x-next-page/);
    expect(requests).toHaveLength(2);
  });

  it("follows relative Links under a configured instance prefix", async () => {
    const { client, requests } = collectionClient(`/gitlab${projectPath}/merge_requests/17/closes_issues`, (_, hit) => hit === 1
      ? json([{ id: 6_600_001, iid: 12, project_id: 278964 }], { link: '<?page=2&per_page=100>; rel="next"' })
      : json([{ id: 6_600_002, iid: 13, project_id: 278964 }]), 2, "https://gitlab.com/gitlab");
    expect((await client.getPullRequestClosingIssues(repository, { id: 5_500_001, number: 17 })).map((item) => item.number)).toEqual([12, 13]);
    expect(requests[1]!.url).toBe("https://gitlab.com/gitlab/api/v4/projects/gitlab-org%2Fgitlab/merge_requests/17/closes_issues?page=2&per_page=100");
  });

  it.each([
    `<https://user:pass@gitlab.com${projectPath}/issues?page=2>; rel="next"`,
    `<${issuesUrl}?page=2#fragment>; rel="next"`,
    `<${issuesUrl}?page=2#>; rel="next"`,
    `<https://other.example${projectPath}/issues?page=2>; rel="next"`,
    `<http://gitlab.com${projectPath}/issues?page=2>; rel="next"`,
    `<https://gitlab.com/api/v40/projects/gitlab-org%2Fgitlab/issues?page=2>; rel="next"`,
    `<${closesUrl}?page=2>; rel="next"`,
    `<https://gitlab.com/api/v4/../projects/gitlab-org%2Fgitlab/issues?page=2>; rel="next"`,
    `<https://[invalid>; rel="next"`,
    `${issuesUrl}?page=2; rel="next"`,
    `<${issuesUrl}?page=2>; rel="next`,
    `<${issuesUrl}?page=2>; rel="next", <${issuesUrl}?page=3>; rel="next"`,
  ])("rejects unsafe or malformed next Links (%s)", async (link) => {
    const requests: Request[] = [];
    const client = gateway(async (input, init) => {
      requests.push(new Request(input, init));
      if (requests.length > 2) return new Response("request cap exceeded", { status: 503 });
      return json([], { link });
    });
    await expect(client.listIssues(repository)).rejects.toThrow(/(invalid|unsafe|malformed).*link/i);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.headers.get("authorization")).toBe("Bearer glpat-test");
  });

  it("preserves API failures on continuation pages", async () => {
    const { client, requests } = collectionClient(`${projectPath}/merge_requests/17/closes_issues`, (_, hit) => hit === 1
      ? json([], { "x-next-page": "2" }) : new Response("forbidden", { status: 403 }));
    await expect(client.getPullRequestClosingIssues(repository, { id: 5_500_001, number: 17 })).rejects.toMatchObject({ name: "GitLabApiError", status: 403 });
    expect(requests).toHaveLength(2);
  });

  // A failed commit read propagates instead of degrading to null —
  // credential failures must reach the credential-failure handling.
  it("propagates a failure from commit pagination", async () => {
    const { client, requests } = collectionClient(`${projectPath}/merge_requests/17/commits`, (_, hit) => hit === 1
      ? json([{ committed_date: "2026-09-11T08:00:00.000Z" }], { "x-next-page": "2" })
      : new Response("unavailable", { status: 503 }));
    await expect(client.getPullRequest(repository, 17)).rejects.toMatchObject({ name: "GitLabApiError", status: 503 });
    expect(requests).toHaveLength(2);
  });

  // A walk ends only when the instance stops advertising a
  // continuation. Every guard above rejects a REPEATED continuation — a
  // repeated cursor, a repeated target, a non-advancing page — and none of
  // them can reject one that is fresh on EVERY response. The bound is what
  // makes such a walk terminate, and it terminates it loudly.
  describe("collection walk bound", () => {
    // GitLab clamps `per_page` at 100 on every list endpoint, and the walker
    // always asks for the maximum, so a full page is 100 rows.
    const fullPage = 100;
    const fullPagesToTheRowCeiling = MAX_WALK_ITEMS / fullPage;
    const overPages = new RegExp(`GitLab returned more than ${MAX_WALK_PAGES} pages`);
    const overRows = new RegExp(`GitLab returned more than ${MAX_WALK_ITEMS} rows`);

    it("stops a keyset walk whose cursor is fresh on every page", async () => {
      const { client, requests } = collectionClient(`${projectPath}/issues`, (_, hit) =>
        json([], { "x-next-cursor": `fresh-${hit}` }), MAX_WALK_PAGES + 5);

      await expect(client.listIssues(repository)).rejects.toThrow(overPages);
      expect(requests).toHaveLength(MAX_WALK_PAGES + 1);
    });

    it("stops an offset walk whose page number keeps increasing", async () => {
      const { client, requests } = collectionClient(`${projectPath}/merge_requests/17/closes_issues`, (_, hit) =>
        json([], { "x-next-page": String(hit + 1) }), MAX_WALK_PAGES + 5);

      await expect(client.getPullRequestClosingIssues(repository, { id: 5_500_001, number: 17 }))
        .rejects.toThrow(overPages);
      expect(requests).toHaveLength(MAX_WALK_PAGES + 1);
    });

    it("stops a per-issue notes walk whose page number keeps increasing", async () => {
      const { client, requests } = collectionClient(`${projectPath}/issues/12/notes`, (_, hit) =>
        json([], { "x-next-page": String(hit + 1) }), MAX_WALK_PAGES + 5);

      await expect(client.listIssueComments(repository, 12)).rejects.toThrow(overPages);
      expect(requests).toHaveLength(MAX_WALK_PAGES + 1);
    });

    it("stops a per-issue label-events walk whose page number keeps increasing", async () => {
      const { client, requests } = collectionClient(`${projectPath}/issues/12/resource_label_events`, (_, hit) =>
        json([], { "x-next-page": String(hit + 1) }), MAX_WALK_PAGES + 5);

      await expect(client.listIssueLabelEvents(repository, 12)).rejects.toThrow(overPages);
      expect(requests).toHaveLength(MAX_WALK_PAGES + 1);
    });

    it("stops on the row ceiling when the instance only ever sends full pages", async () => {
      // The page ceiling would allow twice this many requests, so only the row
      // ceiling can be the one that fires here.
      const { client, requests } = collectionClient(`${projectPath}/labels`, (_, hit) =>
        json(Array.from({ length: fullPage }, (_, index) => ({ name: `label-${hit}-${index}` })),
          { "x-next-page": String(hit + 1) }), MAX_WALK_PAGES + 5);

      await expect(client.listRepositoryLabels(repository)).rejects.toThrow(overRows);
      expect(requests).toHaveLength(fullPagesToTheRowCeiling + 1);
    });

    // The row check must run BEFORE the rows are appended: spreading a page
    // larger than the engine's argument limit dies with a RangeError long
    // before the typed error can be raised. The cliff sits around 125 000
    // elements — measured on one request — so every size listed here is past
    // both the ceiling and that cliff, and each must take the typed path.
    it.each([MAX_WALK_ITEMS + 1, 200_000, 250_000, 300_000])(
      "stops on a single page of %i rows with the typed error, not a stack overflow",
      async (rows) => {
        const { client, requests } = collectionClient(`${projectPath}/labels`, () =>
          json(Array.from({ length: rows }, (_, index) => ({ name: `label-${index}` }))));

        await expect(client.listRepositoryLabels(repository)).rejects.toThrow(overRows);
        expect(requests).toHaveLength(1);
      });

    // The other side of the same boundary: a walk that lands EXACTLY on the
    // ceiling has done nothing wrong, and its whole collection comes back.
    // This is the retained-whole cost the ceiling's comment claims, asserted.
    it("returns a single page that lands exactly on the row ceiling", async () => {
      const { client, requests } = collectionClient(`${projectPath}/labels`, () =>
        json(Array.from({ length: MAX_WALK_ITEMS }, (_, index) => ({ name: `label-${index}` }))));

      const labels = await client.listRepositoryLabels(repository);
      expect(labels.size).toBe(MAX_WALK_ITEMS);
      expect(requests).toHaveLength(1);
    });

    // The two ceilings are a POLICY choice, not a runtime derivation, and both
    // request-count assertions above are built FROM the constants — so a mutant
    // that quietly lowers either one shrinks what a legitimate walk may read
    // while every behavioural test stays green. Pin the values, and pin the
    // invariant that keeps the row ceiling reachable at all.
    it("pins the walk ceilings this module ships", () => {
      expect(MAX_WALK_PAGES).toBe(2_000);
      expect(MAX_WALK_ITEMS).toBe(150_000);
      // A full page holds 100 rows, so on a full-page walk the row ceiling must
      // fire before the page ceiling. If it does not, the row ceiling is
      // shadowed by the page ceiling and can never throw.
      expect(MAX_WALK_ITEMS).toBeLessThan(MAX_WALK_PAGES * 100);
    });

    it("walks a legitimate three-page offset collection to its end", async () => {
      const { client, requests } = collectionClient(`${projectPath}/merge_requests/17/closes_issues`, (_, hit) => hit < 3
        ? json([{ id: 6_600_000 + hit, iid: 20 + hit, project_id: 278964 }], { "x-next-page": String(hit + 1) })
        : json([{ id: 6_600_003, iid: 23, project_id: 278964 }]), 3);

      const closing = await client.getPullRequestClosingIssues(repository, { id: 5_500_001, number: 17 });
      expect(closing.map((item) => item.number)).toEqual([21, 22, 23]);
      expect(requests).toHaveLength(3);
    });

    it("walks a legitimate three-page per-issue collection to its end", async () => {
      const { client, requests } = collectionClient(`${projectPath}/issues/12/notes`, (_, hit) => hit < 3
        ? json([{ ...note, id: 300 + hit }], { "x-next-page": String(hit + 1) })
        : json([{ ...note, id: 303 }]), 3);

      const comments = await client.listIssueComments(repository, 12);
      expect(comments.map((comment) => comment.id)).toEqual(["301", "302", "303"]);
      expect(requests).toHaveLength(3);
    });
  });

  // A 200 whose JSON body parses but is not an array — an object
  // like {"message":"hi"}, or the JSON literal null — must surface as the
  // module's typed error at the instance-misbehaved rank (status 0, the same
  // rank as the transport catch) with the endpoint in `.body`, never as a raw
  // TypeError from the walk's `for...of` with no status and no endpoint.
  describe("non-array success body", () => {
    const rawBody = (body: string) => new Response(body, { status: 200, headers: { "content-type": "application/json" } });

    it.each([
      ["an object body", `{"message":"hi"}`],
      ["a null body", `null`],
    ])("rejects listRepositoryLabels with the typed error on %s", async (_shape, body) => {
      const { client, requests } = collectionClient(`${projectPath}/labels`, () => rawBody(body));
      const error = await client.listRepositoryLabels(repository).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(GitLabApiError);
      expect(error).toMatchObject({ name: "GitLabApiError", status: 0 });
      expect((error as GitLabApiError).body).toContain("/labels");
      expect(requests).toHaveLength(1);
    });

    it.each([
      ["an object body", `{"message":"hi"}`],
      ["a null body", `null`],
    ])("rejects getPullRequestClosingIssues with the typed error on %s", async (_shape, body) => {
      const { client, requests } = collectionClient(`${projectPath}/merge_requests/17/closes_issues`, () => rawBody(body));
      const error = await client.getPullRequestClosingIssues(repository, { id: 5_500_001, number: 17 })
        .catch((error: unknown) => error);
      expect(error).toBeInstanceOf(GitLabApiError);
      expect(error).toMatchObject({ name: "GitLabApiError", status: 0 });
      expect((error as GitLabApiError).body).toContain("closes_issues");
      expect(requests).toHaveLength(1);
    });

    it.each([
      ["an object body", `{"message":"hi"}`],
      ["a null body", `null`],
    ])("rejects listIssueLabelEvents with the typed error on %s", async (_shape, body) => {
      const { client, requests } = collectionClient(`${projectPath}/issues/12/resource_label_events`, () => rawBody(body));
      const error = await client.listIssueLabelEvents(repository, 12).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(GitLabApiError);
      expect(error).toMatchObject({ name: "GitLabApiError", status: 0 });
      expect((error as GitLabApiError).body).toContain("resource_label_events");
      expect(requests).toHaveLength(1);
    });

    // The control side of the guard: every walker still resolves a valid
    // array page, so the guard cannot be the reason a good body fails.
    it("still resolves a valid array body on every guarded walker", async () => {
      const labels = collectionClient(`${projectPath}/labels`, () => json([{ name: "settled: 10" }]));
      await expect(labels.client.listRepositoryLabels(repository)).resolves.toEqual(new Set(["settled: 10"]));

      const closing = collectionClient(`${projectPath}/merge_requests/17/closes_issues`, () =>
        json([{ id: 6_600_001, iid: 12, project_id: 278964 }]));
      await expect(closing.client.getPullRequestClosingIssues(repository, { id: 5_500_001, number: 17 }))
        .resolves.toEqual([{ id: 6_600_001, number: 12, repositoryGitHubId: 278964 }]);

      const events = collectionClient(`${projectPath}/issues/12/resource_label_events`, () => json([addedLabelEvent]));
      await expect(events.client.listIssueLabelEvents(repository, 12)).resolves.toEqual([{
        kind: "LABELED",
        id: String(addedLabelEvent.id),
        actorLogin: addedLabelEvent.user.username,
        actorGitHubUserId: addedLabelEvent.user.id,
        label: addedLabelEvent.label.name,
        createdAt: "2026-09-10T08:00:00.000Z",
      }]);
    });
  });

  // A 200 whose body is not valid JSON at all — an HTML error page
  // from an intermediary, or an empty body — escapes the taxonomy as a raw
  // SyntaxError from an unguarded JSON.parse. Every success-body parse must
  // fold a parse failure into the module's typed error at the same rank as a
  // transport failure (status 0, endpoint in `.body`), so a caller's 404-only
  // catch keeps seeing only 404s and run failure records name the boundary.
  describe("non-JSON success body", () => {
    const rawBody = (body: string) => new Response(body, { status: 200, headers: { "content-type": "application/json" } });

    it.each([
      ["an HTML error page", `<html>gateway error page</html>`],
      ["an empty body", ""],
    ])("rejects the labels walk with the typed error on %s", async (_shape, body) => {
      const { client, requests } = collectionClient(`${projectPath}/labels`, () => rawBody(body));
      const error = await client.listRepositoryLabels(repository).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(GitLabApiError);
      expect(error).toMatchObject({ name: "GitLabApiError", status: 0 });
      expect((error as GitLabApiError).body).toContain("/labels");
      expect(requests).toHaveLength(1);
    });

    it("rejects getRepository with the typed error on an HTML error page", async () => {
      const { client, requests } = collectionClient(projectPath, () => rawBody(`<html>gateway error page</html>`));
      const error = await client.getRepository(repository).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(GitLabApiError);
      expect(error).toMatchObject({ name: "GitLabApiError", status: 0 });
      expect((error as GitLabApiError).body).toContain("/projects/gitlab-org%2Fgitlab");
      expect(requests).toHaveLength(1);
    });

    // The control side of the guard: valid JSON 200s must parse exactly as
    // before through both parse paths — the array walker and the object read.
    it("still resolves valid JSON through both parse paths", async () => {
      const labels = collectionClient(`${projectPath}/labels`, () => json([{ name: "settled: 10" }]));
      await expect(labels.client.listRepositoryLabels(repository)).resolves.toEqual(new Set(["settled: 10"]));

      const byPath = collectionClient(projectPath, () => json(project));
      await expect(byPath.client.getRepository(repository)).resolves.toMatchObject({ id: 278964, fullName: "gitlab-org/gitlab" });
    });
  });

  // A 200 whose body parses as JSON but is not an object — the
  // literal null, a quoted string, a number — walks straight through the
  // single-object parse path into the mappers and dies as a raw TypeError
  // outside the taxonomy (no status, no endpoint). The single-object path
  // gets the same shape guard as the array path: anything that is not a
  // non-null object folds into the typed error at the instance-misbehaved
  // rank (status 0, the endpoint in `.body`), so the module's 404-only
  // callers never see it.
  describe("non-object success body", () => {
    const rawBody = (body: string) => new Response(body, { status: 200, headers: { "content-type": "application/json" } });

    it("rejects getRepository with the typed error on a null body", async () => {
      const { client, requests } = collectionClient(projectPath, () => rawBody(`null`));
      const error = await client.getRepository(repository).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(GitLabApiError);
      expect(error).toMatchObject({ name: "GitLabApiError", status: 0 });
      expect((error as GitLabApiError).body).toContain("/projects/gitlab-org%2Fgitlab");
      expect(requests).toHaveLength(1);
    });

    it("rejects getRepository with the typed error on a JSON string body", async () => {
      const { client, requests } = collectionClient(projectPath, () => rawBody(`"a string"`));
      const error = await client.getRepository(repository).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(GitLabApiError);
      expect(error).toMatchObject({ name: "GitLabApiError", status: 0 });
      expect((error as GitLabApiError).body).toContain("/projects/gitlab-org%2Fgitlab");
      expect(requests).toHaveLength(1);
    });

    // The control side of the guard: a valid object body still resolves
    // exactly as before through the guarded single-object read.
    it("still resolves a valid object body through the guarded read", async () => {
      const byPath = collectionClient(projectPath, () => json(project));
      await expect(byPath.client.getRepository(repository)).resolves.toMatchObject({ id: 278964, fullName: "gitlab-org/gitlab" });
    });
  });
});

const registered = { githubRepositoryId: 278964, provider: "gitlab" } as Parameters<typeof selectClosingPullRequest>[1];
describe("GitLabGateway", () => {
  it("reads an issue that a merge request of another project closed", async () => {
    // `Closes group/project#12` in a merge request of `gitlab-org/other`: closed_by lists it under that project's own iid.
    const foreign = { ...mergeRequest, id: 5_500_088, iid: 88, project_id: 999,
      web_url: "https://gitlab.com/gitlab-org/other/-/merge_requests/88" };
    const client = gateway(jsonRouter([
      ["/projects/gitlab-org%2Fgitlab/merge_requests/88/", { message: "404 Not found" }, 404],
      ["/merge_requests/88/commits", [{ committed_date: "2026-09-11T08:00:00.000Z" }]],
      ["/closed_by", [foreign]],
      ["/resource_label_events", []],
      ["/notes", []],
      ["/issues?", [issue]],
    ]));
    const [{ closingPullRequests }] = await client.listIssues({ owner: "gitlab-org", name: "gitlab" });
    expect(selectClosingPullRequest(closingPullRequests.map((entry) => ({ ...entry, reviews: [], rawDiff: "" })), registered, null, () => "PRICED"))
      .toMatchObject({ kind: "CROSS_REPOSITORY", pullRequest: { number: 88, repositoryGitHubId: 999, repositoryNameWithOwner: "gitlab-org/other" } });
  });

  // The sponsor's token reads more of a public project than the public does.
  it("reads neither the confidential issues nor the internal notes of a public project", async () => {
    const [hidden, repository] = [{ ...issue, id: 6_600_009, iid: 13, confidential: true }, { owner: "gitlab-org", name: "gitlab" }];
    const client = gateway(jsonRouter([["/closed_by", []], ["/resource_label_events", []],
      ["/notes", [{ ...note, id: 307, internal: true }, { ...note, id: 308, confidential: true }, note]], ["/issues?", [issue, hidden]], ["/issues/13", hidden]]));
    const [listed, ...others] = await client.listIssues(repository);
    expect([listed!.number, listed!.comments.map(({ id }) => id), others]).toEqual([12, ["305"], []]);
    await expect(client.listOpenIssueIds(repository)).resolves.toEqual([issue.id]);
    await expect(client.getIssue(repository, { id: hidden.id, number: 13 })).resolves.toBeNull();
  });

  it("looks a project up by numeric id and by urlencoded path", async () => {
    const requests: string[] = [];
    const byId = gateway(async (input, init) => {
      const request = new Request(input, init);
      requests.push(request.url);
      expect(request.headers.get("authorization")).toBe("Bearer glpat-test");
      return new Response(JSON.stringify(project), { status: 200, headers: { "content-type": "application/json" } });
    });
    const repository = await byId.getRepositoryById(278964);
    expect(repository).toMatchObject({
      id: 278964,
      owner: "gitlab-org",
      name: "gitlab",
      fullName: "gitlab-org/gitlab",
      visibility: "PUBLIC",
      url: "https://gitlab.com/gitlab-org/gitlab",
      ownerType: "ORGANIZATION",
      canAdminister: true,
    });

    const byPath = gateway(async (input) => {
      const request = new Request(input);
      requests.push(request.url);
      return new Response(JSON.stringify(project), { status: 200, headers: { "content-type": "application/json" } });
    });
    const fromPath = await byPath.getRepository({ owner: "gitlab-org", name: "gitlab" });
    expect(fromPath.id).toBe(278964);
    expect(requests.some((url) => url.includes("/projects/gitlab-org%2Fgitlab"))).toBe(true);
  });

  it("maps name to the path slug, not the display name", async () => {
    const displayNamed = {
      ...project,
      id: 42,
      name: "My Project",
      path: "my-project",
      path_with_namespace: "group/my-project",
      web_url: "https://gitlab.com/group/my-project",
      namespace: { id: 2, name: "Group", path: "group", kind: "group" },
    };
    const client = gateway(async () => new Response(JSON.stringify(displayNamed), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const repository = await client.getRepository({ owner: "group", name: "my-project" });
    expect(repository).toMatchObject({
      id: 42,
      owner: "group",
      name: "my-project",
      fullName: "group/my-project",
      ownerType: "ORGANIZATION",
    });
  });

  it("keeps the joined parent path as owner for a nested group, name as the slug", async () => {
    const nested = {
      ...project,
      id: 43,
      name: "My Project",
      path: "my-project",
      path_with_namespace: "group/sub/my-project",
      web_url: "https://gitlab.com/group/sub/my-project",
      namespace: { id: 3, name: "Sub", path: "sub", kind: "group" },
    };
    const client = gateway(async () => new Response(JSON.stringify(nested), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const repository = await client.getRepository({ owner: "group/sub", name: "my-project" });
    expect(repository.owner).toBe("group/sub");
    expect(repository.name).toBe("my-project");
    // owner/name joined addresses the project: it must equal the full path.
    expect(`${repository.owner}/${repository.name}`).toBe(repository.fullName);
    expect(repository.ownerType).toBe("ORGANIZATION");
  });

  // A group Maintainer carries project_access null and group_access at Maintainer, so project_access alone would falsely refuse them.
  it.each([
    ["an inherited Maintainer", { project_access: null, group_access: { access_level: 40 } }, true],
    ["an inherited Owner over a direct Developer", { project_access: { access_level: 30 }, group_access: { access_level: 50 } }, true],
    ["a direct Maintainer over an inherited Developer", { project_access: { access_level: 40 }, group_access: { access_level: 30 } }, true],
    ["a Developer on both", { project_access: { access_level: 30 }, group_access: { access_level: 30 } }, false],
    ["no access at all", { project_access: null, group_access: null }, false],
    ["no permissions field", undefined, false],
  ])("computes canAdminister for %s from the higher of both accesses", async (_name, permissions, canAdminister) => {
    const client = gateway(async () => Response.json({ ...project, permissions }));
    expect((await client.getRepositoryById(278964))!.canAdminister).toBe(canAdminister);
  });

  it.each([
    [{ visibility: "internal" }, "PRIVATE"], [{ issues_access_level: "private" }, "PRIVATE"], [{ merge_requests_access_level: "private" }, "PRIVATE"],
    [{ issues_access_level: "enabled", merge_requests_access_level: "disabled" }, "PUBLIC"],
  ])("maps the access %j to %s, so a project that hides its titles cannot register", async (access, visibility) => {
    const client = gateway(async () => Response.json({ ...project, ...access }));
    expect((await client.getRepositoryById(278964))!.visibility).toBe(visibility);
  });

  it("captures the merge evidence and all three SHAs from the MR object", async () => {
    // The merged fixture triggers the commit read.
    const client = gateway(jsonRouter([
      ["/merge_requests/17/commits", [{ committed_date: "2026-09-11T09:45:00.000Z" }]],
      ["/merge_requests/17", mergeRequest],
    ]));
    const pullRequest = await client.getPullRequest(
      { owner: "gitlab-org", name: "gitlab" },
      17,
    );
    expect(pullRequest).toMatchObject({
      id: 5_500_001,
      number: 17,
      repositoryGitHubId: 278964,
      repositoryNameWithOwner: "gitlab-org/gitlab",
      state: "MERGED",
      mergedAt: "2026-09-11T10:00:00.000Z",
      mergeCommitOid: "a".repeat(40),
      authorLogin: "contributor",
      authorGitHubUserId: 900,
    });
    // Gap 5: GitLab names three commit SHAs on a merged MR; all three travel.
    expect(pullRequest.sourceSha).toBe("b".repeat(40));
    expect(pullRequest.squashCommitSha).toBe("c".repeat(40));
    // Timestamp normalization happens once, at the gateway boundary: the
    // fixtures above carry all three GitLab timestamp shapes and come back ISO UTC.
    expect(pullRequest.mergedAt).toBe("2026-09-11T10:00:00.000Z");
  });

  // A project that merges by fast-forward creates no merge commit: GitLab answers `merge_commit_sha: null`
  // on every merged merge request there, with the landed commit in `squash_commit_sha` or `sha`.
  it.each([
    ["the squash commit", "c".repeat(40)],
    ["the branch head", null],
  ])("settles a fast-forward merge that landed %s", async (_name, squashCommitSha) => {
    const client = gateway(jsonRouter([
      ["/merge_requests/17/commits", [{ committed_date: "2026-09-11T09:45:00.000Z" }]],
      ["/merge_requests/17", { ...mergeRequest, merge_commit_sha: null, squash_commit_sha: squashCommitSha }],
    ]));
    const pullRequest = await client.getPullRequest({ owner: "gitlab-org", name: "gitlab" }, 17);
    const selection = selectClosingPullRequest([{ ...pullRequest!, reviews: [], rawDiff: "diff" }], registered, null, () => "PRICED");
    expect(selection).toMatchObject({ kind: "SELECTED", pullRequest: { mergeCommitOid: squashCommitSha ?? "b".repeat(40) } });
  });

  // Route order matters in jsonRouter: "/merge_requests/17" is a prefix of
  // the commits URL, so the commits route is listed first.
  it.each([401, 403, 500] as const)(
    "propagates a %d from the commit read of a merged merge request",
    async (status) => {
      const client = gateway(jsonRouter([
        ["/merge_requests/17/commits", { message: "refused" }, status],
        ["/merge_requests/17", mergeRequest],
      ]));
      await expect(client.getPullRequest({ owner: "gitlab-org", name: "gitlab" }, 17))
        .rejects.toMatchObject({ name: "GitLabApiError", status });
    },
  );

  it("propagates the unparsable-timestamp throw when a successful commit read carries one", async () => {
    // A malformed timestamp is a failure of the evidence, not evidence of no
    // timestamp: the normalization throw must leave `getPullRequest` as an
    // error, never collapse into a null finalCommitAt. The mutant that
    // neutralizes the throw (returning the raw value) fails here — the read
    // then resolves with `finalCommitAt: "not-a-timestamp"`. The offending
    // value travels encoded: the instance's own text can neither split the
    // message into forged journal lines nor carry raw escapes.
    const client = gateway(jsonRouter([
      ["/merge_requests/17/commits", [{ committed_date: "not-a-timestamp" }]],
      ["/merge_requests/17", mergeRequest],
    ]));
    await expect(client.getPullRequest({ owner: "gitlab-org", name: "gitlab" }, 17))
      .rejects.toThrow(`GitLab returned an unparsable timestamp: ${logField("not-a-timestamp")}`);
  });

  it("leaves finalCommitAt null when a successful commit read carries no commits", async () => {
    const client = gateway(jsonRouter([
      ["/merge_requests/17/commits", []],
      ["/merge_requests/17", mergeRequest],
    ]));
    const pullRequest = await client.getPullRequest({ owner: "gitlab-org", name: "gitlab" }, 17);
    expect(pullRequest.finalCommitAt).toBeNull();
  });

  it("maps issues with null state_reason, embedded labels and one or more assignees", async () => {
    // Issue #1911: deprecated singular `assignee` can claim too; rows use own ids, author 901 never claims.
    const unassigned = { ...issue, assignees: undefined };
    const shapes: Array<[Record<string, unknown>, string | null, number | null]> = [
      [{ assignees: [{ id: 101, username: "first" }, { id: 102, username: "second" }], assignee: { id: 101, username: "first" } }, AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN, null],
      [{ assignees: [{ id: 121, username: "trio-a" }, { id: 122, username: "trio-b" }, { id: 123, username: "trio-c" }], assignee: { id: 121, username: "trio-a" } }, AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN, null],
      [{ assignee: null }, null, null],
      [{ assignees: [], assignee: { id: 111, username: "solo" } }, null, null],
      [{ assignee: { id: 112, username: "singular" } }, "singular", 112],
      [{ assignees: [{ id: 113, username: "  padded  " }] }, "padded", 113],
      [{ assignees: [{ id: 114, username: "   " }] }, null, null],
      [{ assignees: null }, null, null], [{ assignees: null, assignee: null }, null, null], [{ assignees: null, assignee: { id: 115, username: "fallback" } }, "fallback", 115], [{}, null, null],
    ];
    const client = gateway(jsonRouter([
      ["/resource_label_events", []],
      ["/notes", []],
      ["/closed_by", []],
      ["/issues", [issue, ...shapes.map(([overrides], row) => ({ ...unassigned, ...overrides, id: 6_600_101 + row, iid: 101 + row }))]],
    ]));
    const issues = await client.listIssues({ owner: "gitlab-org", name: "gitlab" });
    expect(issues[0]).toMatchObject({
      id: 6_600_001, number: 12, state: "OPEN", stateReason: null,
      labels: ["delivered::6", "bug"], authorLogin: "sponsor", authorGitHubUserId: 901,
      claimAssigneeGitHubLogin: "claimer", claimAssigneeGitHubUserId: 902,
      updatedAt: "2026-09-11T09:30:00.000Z",
    });
    expect(issues.slice(1).map((mapped) => [mapped.number, mapped.claimAssigneeGitHubLogin, mapped.claimAssigneeGitHubUserId]))
      .toEqual(shapes.map(([, login, id], row) => [101 + row, login, id]));
  });
  it.each([
    ["a null assignee entry", { assignees: [null] }], ["a null username", { assignees: [{ id: 101, username: null }] }],
    ["a non-string username", { assignees: [{ id: 101, username: 7 }] }], ["a non-array assignees field", { assignees: "nope" }],
    ["a non-numeric assignee id", { assignees: [{ id: "101", username: "claimer" }] }], ["a negative id", { assignees: [{ id: -5, username: "claimer" }] }],
    ["a fractional id", { assignees: [{ id: 1.5, username: "claimer" }] }], ["a zero id", { assignees: [{ id: 0, username: "claimer" }] }], ["an unsafe id", { assignees: [{ id: 2 ** 53, username: "claimer" }] }],
    ["a malformed singular assignee", { assignees: undefined, assignee: { id: 101, username: null } }], ["a malformed singular assignee with null assignees", { assignees: null, assignee: { id: 101, username: null } }],
    ["a malformed entry after a well-formed one", { assignees: [{ id: 101, username: "claimer" }, null] }], ["a malformed username after a well-formed one", { assignees: [{ id: 101, username: "claimer" }, { id: 102, username: null }] }],
    ...[-5, 0, 1.5, 2 ** 53].flatMap((id) => [undefined, null].map((assignees): [string, object] => [`a singular id of ${id} with ${assignees} assignees`, { assignees, assignee: { id, username: "claimer" } }])),
  ])("rejects %s with the typed endpoint error", async (_name, overrides) => {
    const list = gateway(jsonRouter([["/resource_label_events", []], ["/notes", []], ["/closed_by", []],
      ["/issues", [{ ...issue, ...overrides }]]]));
    const error = await list.listIssues({ owner: "gitlab-org", name: "gitlab" }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(GitLabApiError);
    expect(error).toMatchObject({ status: 0 });
    expect((error as GitLabApiError).body).toContain("/projects/gitlab-org%2Fgitlab/issues");
    const single = gateway(jsonRouter([["/resource_label_events", []], ["/notes", []], ["/closed_by", []],
      ["/issues/12", { ...issue, ...overrides }]]));
    const one = await single.getIssue({ owner: "gitlab-org", name: "gitlab" }, { id: 6_600_001, number: 12 }).catch((error: unknown) => error);
    expect(one).toBeInstanceOf(GitLabApiError);
    expect(one).toMatchObject({ status: 0 });
    expect((one as GitLabApiError).body).toContain("/projects/gitlab-org%2Fgitlab/issues/12");
  });
  it("maps a single issue by iid, with a reason only for a moved or duplicate one", async () => {
    for (const [marks, reason] of [[{ moved_to_id: 777, _links: { closed_as_duplicate_of: null } }, "NOT_PLANNED"],
      [{ moved_to_id: null, _links: { closed_as_duplicate_of: "https://gitlab.com/api/v4/projects/58/issues/3" } }, "DUPLICATE"],
      [{ moved_to_id: null, _links: { closed_as_duplicate_of: null } }, null]] as const) {
      expect(toGitHubIssue({ ...issue, state: "closed", ...marks }, [], [], []).stateReason).toBe(reason);
    }
    const client = gateway(jsonRouter([
      ["/resource_label_events", [addedLabelEvent, removedLabelEvent, deletedLabelEvent]],
      ["/notes", [systemNote, note, editedNote]],
      ["/closed_by", [mergeRequest]],
      ["/merge_requests/17/commits", [{ committed_date: "2026-09-11T11:30:00.000Z" }]],
      ["/issues/12", issue],
    ]));
    const single = await client.getIssue({ owner: "gitlab-org", name: "gitlab" }, { id: 6_600_001, number: 12 });
    expect(single).not.toBeNull();
    expect(single!.stateReason).toBeNull();
    expect(single!.state).toBe("OPEN");
    expect(single!.history).toEqual([
      {
        kind: "LABELED",
        id: "142",
        actorLogin: "sponsor",
        actorGitHubUserId: 1,
        label: "delivered::6",
        createdAt: "2026-09-10T08:00:00.000Z",
      },
      {
        kind: "UNLABELED",
        id: "143",
        actorLogin: "sponsor",
        actorGitHubUserId: 1,
        label: "offered::3",
        createdAt: "2026-09-11T08:30:00.000Z",
      },
    ]);
    expect(single!.comments).toEqual([
      {
        id: "305",
        databaseId: 305,
        authorLogin: "sponsor",
        authorGitHubUserId: 1,
        body: "Fixed by the merge request.",
        createdAt: "2026-09-10T09:56:03.000Z",
        lastEditedAt: null,
      },
      {
        id: "306",
        databaseId: 306,
        authorLogin: "sponsor",
        authorGitHubUserId: 1,
        body: "corrected after the merge",
        createdAt: "2026-09-10T10:00:00.000Z",
        lastEditedAt: "2026-09-11T09:00:00.000Z",
      },
    ]);
    expect(single!.closingPullRequests).toHaveLength(1);
    expect(single!.closingPullRequests[0]).toMatchObject({ number: 17, state: "MERGED", finalCommitAt: "2026-09-11T11:30:00.000Z" });
  });
  it("supplies every listed issue's label events, comments and closing merge requests", async () => {
    const requests: string[] = [];
    const client = gateway(async (input) => {
      const request = new Request(input);
      requests.push(new URL(request.url).pathname);
      if (request.url.includes("/resource_label_events")) {
        return new Response(JSON.stringify([addedLabelEvent, removedLabelEvent, deletedLabelEvent]), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      if (request.url.includes("/notes")) {
        return new Response(JSON.stringify([systemNote, note, editedNote]), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      if (request.url.includes("/closed_by")) {
        return new Response(JSON.stringify([mergeRequest]), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      if (request.url.includes("/merge_requests/17/commits")) {
        return new Response(JSON.stringify([{ committed_date: "2026-09-11T11:30:00.000Z" }]), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      if (request.url.includes("/issues")) {
        return new Response(JSON.stringify([issue]), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      return new Response("no route", { status: 404 });
    });
    const issues = await client.listIssues({ owner: "gitlab-org", name: "gitlab" });
    expect(issues).toHaveLength(1);
    // Two requests per listed issue (label events + notes) plus one per merged
    // closing merge request: the always-fresh N+1 cost, counted here.
    expect(requests.filter((path) => path.endsWith("/resource_label_events")))
      .toEqual(["/api/v4/projects/gitlab-org%2Fgitlab/issues/12/resource_label_events"]);
    expect(requests.filter((path) => path.endsWith("/notes")))
      .toEqual(["/api/v4/projects/gitlab-org%2Fgitlab/issues/12/notes"]);
    expect(requests.filter((path) => path.endsWith("/closed_by")))
      .toEqual(["/api/v4/projects/gitlab-org%2Fgitlab/issues/12/closed_by"]);
    expect(requests.filter((path) => path.endsWith("/merge_requests/17/commits")))
      .toEqual(["/api/v4/projects/gitlab-org%2Fgitlab/merge_requests/17/commits"]);
    expect(issues[0]!.history).toHaveLength(2);
    expect(issues[0]!.comments).toHaveLength(2);
    expect(issues[0]!.closingPullRequests).toHaveLength(1);
  });
  it("reads timelines for every listed issue; the targeting controls do not gate the reads", async () => {
    const bareRequests: string[] = [];
    const optionedRequests: string[] = [];
    const routerFor = (record: string[]) => async (input: RequestInfo | URL) => {
      const request = new Request(input);
      record.push(new URL(request.url).pathname);
      const body = request.url.includes("/issues")
        && !request.url.includes("/resource_label_events")
        && !request.url.includes("/notes")
        && !request.url.includes("/closed_by")
        ? [issue] : [];
      return new Response(JSON.stringify(body), {
        status: 200, headers: { "content-type": "application/json" },
      });
    };
    const bare = await gateway(routerFor(bareRequests))
      .listIssues({ owner: "gitlab-org", name: "gitlab" });
    const optioned = await gateway(routerFor(optionedRequests)).listIssues(
      { owner: "gitlab-org", name: "gitlab" },
      {
        since: "2026-09-11T00:00:00.000Z",
        timelineCriticalLabels: new Set(["delivered::6"]),
        timelineWatchedLabels: new Set(["offered::3"]),
      },
    );
    // The targeting controls select embedded-timeline refreshes on GitHub;
    // GitLab embeds no timeline, so the per-issue reads happen either way.
    // The equalities are only meaningful against non-empty records: assert
    // the per-issue reads happened on BOTH sides before comparing them, so
    // an empty sweep (a mutant that returns empty slices without fetching)
    // cannot satisfy the differential.
    const bareLabelEventPaths = bareRequests.filter((path) => path.endsWith("/resource_label_events"));
    const optionedLabelEventPaths = optionedRequests.filter((path) => path.endsWith("/resource_label_events"));
    expect(bareLabelEventPaths).toHaveLength(1);
    expect(optionedLabelEventPaths).toHaveLength(1);
    expect(optionedLabelEventPaths).toEqual(bareLabelEventPaths);
    const bareNotePaths = bareRequests.filter((path) => path.endsWith("/notes"));
    const optionedNotePaths = optionedRequests.filter((path) => path.endsWith("/notes"));
    expect(bareNotePaths).toHaveLength(1);
    expect(optionedNotePaths).toHaveLength(1);
    expect(optionedNotePaths).toEqual(bareNotePaths);
    expect(bare).toHaveLength(1);
    expect(optioned).toHaveLength(1);
  });
  it("fails the issue read loudly when a timeline surface refuses", async () => {
    const client = gateway(jsonRouter([
      ["/resource_label_events", { message: "403 Forbidden" }, 403],
      ["/notes", []],
      ["/closed_by", []],
      ["/issues", [issue]],
    ]));
    await expect(client.listIssues({ owner: "gitlab-org", name: "gitlab" })).rejects.toMatchObject({ name: "GitLabApiError", status: 403 });
  });
  // A GitLab issue deleted between the listing request and its
  // per-issue evidence reads answers 404 on the evidence endpoint. That is
  // definitive for that issue alone — the listing resolves without it and the
  // reconciliation run completes for the remaining issues. The repository
  // itself is not gone, so the run must not be recorded as failed.
  it("resolves the listing without an issue whose evidence read answers 404 mid-pass", async () => {
    const client = gateway(jsonRouter([
      ["/issues/12/resource_label_events", []],
      ["/issues/12/notes", []],
      ["/issues/12/closed_by", []],
      ["/issues/13/resource_label_events", { message: "404 Not Found" }, 404],
      ["/issues/13/notes", []],
      ["/issues/13/closed_by", []],
      ["/issues?", [issue, { ...issue, iid: 13, id: 6_600_002 }]],
    ]));
    // The skip is logged, never silent: on a list endpoint a silent skip is
    // easy to misread as "no issues".
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const issues = await client.listIssues({ owner: "gitlab-org", name: "gitlab" });
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({ id: 6_600_001, number: 12 });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(errors).not.toHaveBeenCalled();
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain("gitlab-org/gitlab");
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain("13");
    } finally {
      warnSpy.mockRestore();
      errors.mockRestore();
    }
  });
  // The boundary the omission must not widen: the listing request's own 404
  // keeps its repository-level meaning (the repository is gone), so it still
  // fails the listing.
  it("fails the whole listing when the issues listing itself answers 404", async () => {
    const client = gateway(jsonRouter([
      ["/issues?", { message: "404 Not Found" }, 404],
    ]));
    await expect(client.listIssues({ owner: "gitlab-org", name: "gitlab" }))
      .rejects.toMatchObject({ name: "GitLabApiError", status: 404 });
  });
  // Negative control for the catch being 404-only: a server error on an
  // issue's evidence read is an upstream problem, not a deletion witness, so
  // it still propagates and fails the run.
  it("propagates a 500 from an issue's evidence read instead of omitting the issue", async () => {
    const client = gateway(jsonRouter([
      ["/issues/12/resource_label_events", []],
      ["/issues/12/notes", []],
      ["/issues/12/closed_by", []],
      ["/issues/13/resource_label_events", { message: "500 Internal Server Error" }, 500],
      ["/issues/13/notes", []],
      ["/issues/13/closed_by", []],
      ["/issues?", [issue, { ...issue, iid: 13, id: 6_600_002 }]],
    ]));
    await expect(client.listIssues({ owner: "gitlab-org", name: "gitlab" }))
      .rejects.toMatchObject({ name: "GitLabApiError", status: 500 });
  });
  it("walks a second page of a per-issue collection on the x-next-page header", async () => {
    const requests: string[] = [];
    const client = gateway(async (input) => {
      const request = new Request(input);
      requests.push(request.url);
      if (request.url.includes("/notes")) {
        if (request.url.includes("page=2")) {
          return new Response(JSON.stringify([editedNote]), {
            status: 200, headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify([note]), {
          status: 200,
          headers: { "content-type": "application/json", "x-next-page": "2" },
        });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
    });
    const comments = await client.listIssueComments({ owner: "gitlab-org", name: "gitlab" }, 12);
    expect(comments.map((comment) => comment.id)).toEqual(["305", "306"]);
    const notePages = requests.filter((url) => url.includes("/notes"));
    expect(notePages).toHaveLength(2);
    expect(notePages[0]).toContain("page=1");
    expect(notePages[1]).toContain("page=2");
  });
  it("throws loudly on a malformed x-next-page header instead of looping or truncating", async () => {
    // A bounded mock: under the guard deleted, a malformed header would loop
    // the walk forever; the mock 503s after three requests so the mutant
    // fails fast on a non-matching error instead of burning the test timeout.
    const serve = (header: string) => {
      let hits = 0;
      return gateway(async () => {
        hits += 1;
        if (hits > 3) return new Response("pagination loop", { status: 503 });
        return new Response(JSON.stringify([note]), {
          status: 200,
          headers: { "content-type": "application/json", "x-next-page": header },
        });
      });
    };
    const repository = { owner: "gitlab-org", name: "gitlab" };
    // Non-numeric, and non-advancing: neither may loop the walk nor end it.
    await expect(serve("abc").listIssueComments(repository, 12))
      .rejects.toThrow(/invalid x-next-page/);
    await expect(serve("1").listIssueComments(repository, 12))
      .rejects.toThrow(/invalid x-next-page/);
  });
  it("refuses an x-next-page header that is not canonical digits instead of jumping pages", async () => {
    // `Number("1e1")` is 10, so a walk that parses before checking the shape
    // jumps from page 1 straight to page 10, silently skipping pages 2 through
    // 9 while the run still reports success. Only page 1 carries the malformed
    // value and the rest of the walk advances normally — a mock that repeated
    // it would stop early on the strictly-advancing check instead, and this
    // test would pass on a walk without the shape check for the wrong reason.
    // Bounded mock: the mutant keeps walking past page 10, so it 503s here and
    // fails fast on a non-matching error instead of burning the test timeout.
    let hits = 0;
    const client = gateway(async (input) => {
      hits += 1;
      if (hits > 3) return new Response("pagination walk did not stop", { status: 503 });
      const requested = Number(new URL(new Request(input).url).searchParams.get("page"));
      return new Response(JSON.stringify([note]), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-next-page": requested === 1 ? "1e1" : String(requested + 1),
        },
      });
    });
    const repository = { owner: "gitlab-org", name: "gitlab" };
    await expect(client.listIssueComments(repository, 12))
      .rejects.toThrow('GitLab returned an invalid x-next-page header: "1e1".');
  });
  it("skips a label event whose label name is empty", async () => {
    const client = gateway(async (input) => {
      const request = new Request(input);
      if (request.url.includes("/resource_label_events")) {
        return new Response(JSON.stringify([addedLabelEvent, emptyNameLabelEvent, deletedLabelEvent]), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
    });
    const history = await client.listIssueLabelEvents({ owner: "gitlab-org", name: "gitlab" }, 12);
    // The union carries ASSIGNED/UNASSIGNED arms without a label field, so
    // the assertion matches on whole events rather than projecting .label.
    expect(history).toEqual([expect.objectContaining({ kind: "LABELED", id: "142", label: "delivered::6" })]);
  });
  it("keeps a note that omits the system field entirely; only system true drops", async () => {
    const client = gateway(async (input) => {
      const request = new Request(input);
      if (request.url.includes("/notes")) {
        return new Response(JSON.stringify([systemNote, unmarkedNote]), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
    });
    const comments = await client.listIssueComments({ owner: "gitlab-org", name: "gitlab" }, 12);
    expect(comments.map((comment) => comment.id)).toEqual(["307"]);
  });
  it("returns no reviews, ever, per contract decision 2", async () => {
    let requested = 0;
    const client = gateway(async () => {
      requested++;
      return new Response("[]", { status: 200 });
    });
    const reviews = await client.getPullRequestReviews({ owner: "gitlab-org", name: "gitlab" }, 17);
    expect(reviews).toEqual([]);
    expect(requested).toBe(0);
  });
  it("returns no workflow files, ever, per item 30's NOT SUPPLIED grade", async () => {
    let requested = 0;
    const client = gateway(async () => {
      requested++;
      return new Response("[]", { status: 200 });
    });
    const evidence = await client.listWorkflowFiles({ owner: "gitlab-org", name: "gitlab" });
    expect(evidence).toEqual([]);
    expect(requested).toBe(0);
  });
  it("falls back to the labels embedded in the issues list when the labels endpoint refuses", async () => {
    const client = gateway(jsonRouter([
      ["/labels", { message: "403 Forbidden" }, 403],
      ["/resource_label_events", []],
      ["/notes", []],
      ["/closed_by", []],
      ["/issues", [issue, { ...issue, iid: 13, labels: ["extra"] }]],
    ]));
    const labels = await client.listRepositoryLabels({ owner: "gitlab-org", name: "gitlab" });
    expect(labels).toEqual(new Set(["delivered::6", "bug", "extra"]));
  });
  it("reads the labels endpoint when it answers", async () => {
    const client = gateway(jsonRouter([
      ["/labels", [{ name: "delivered::6" }, { name: "bug" }]],
    ]));
    const labels = await client.listRepositoryLabels({ owner: "gitlab-org", name: "gitlab" });
    expect(labels).toEqual(new Set(["delivered::6", "bug"]));
  });
  it("reads closing issues and closing merge requests through the live-verified endpoints", async () => {
    // The merged closed_by fixture triggers a commit read per merge request.
    const client = gateway(jsonRouter([
      ["/merge_requests/17/commits", [{ committed_date: "2026-09-11T09:45:00.000Z" }]],
      ["/closes_issues", [{ id: 6_600_001, iid: 12, project_id: 278964 }]],
      ["/closed_by", [mergeRequest]],
    ]));
    const closingIssues = await client.getPullRequestClosingIssues(
      { owner: "gitlab-org", name: "gitlab" },
      { id: 5_500_001, number: 17 },
    );
    expect(closingIssues).toEqual([{ id: 6_600_001, number: 12, repositoryGitHubId: 278964 }]);
    const closingPullRequests = await client.getIssueClosingPullRequests(
      { owner: "gitlab-org", name: "gitlab" },
      12,
    );
    expect(closingPullRequests).toHaveLength(1);
    expect(closingPullRequests[0]).toMatchObject({ number: 17, state: "MERGED", mergeCommitOid: "a".repeat(40) });
  });
  it("keeps the issues route when passing since as updated_after", async () => {
    const requests: Request[] = [];
    const since = "2026-09-11T00:00:00.000Z";
    const client = gateway(async (input) => {
      const request = new Request(input);
      requests.push(request);
      const url = new URL(request.url);
      if (url.pathname !== "/api/v4/projects/gitlab-org%2Fgitlab/issues") {
        return new Response("unexpected pathname", { status: 404 });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
    });
    await client.listIssues({ owner: "gitlab-org", name: "gitlab" }, { since });
    expect(requests).toHaveLength(1);
    const url = new URL(requests[0]!.url);
    expect(url.pathname).toBe("/api/v4/projects/gitlab-org%2Fgitlab/issues");
    expect(url.searchParams.get("updated_after")).toBe(since);
    expect(url.searchParams.get("per_page")).toBe("100");
    expect(url.searchParams.get("pagination")).toBe("keyset");
    expect(url.searchParams.get("order_by")).toBe("created_at");
    expect(url.searchParams.get("sort")).toBe("asc");
  });
  it("uses created_at keyset ordering and follows x-next-cursor for 101 issues", async () => {
    const requests: string[] = [];
    const client = gateway(async (input) => {
      const request = new Request(input);
      requests.push(request.url);
      const listPage = request.url.includes("updated_after") || new URL(request.url).pathname.endsWith("/issues");
      if (!listPage) {
        return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (requests.filter((url) => new URL(url).pathname.endsWith("/issues")).length > 2) {
        return new Response("pagination loop", { status: 503 });
      }
      if (request.url.includes("cursor=")) {
        return new Response(JSON.stringify([{ ...issue, iid: 112 }]), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify(Array.from({ length: 100 }, (_, index) => ({ ...issue, iid: index + 12 }))), {
        status: 200,
        headers: { "content-type": "application/json", "x-next-cursor": "cursor-after-page-1" },
      });
    });
    const issues = await client.listIssues({ owner: "gitlab-org", name: "gitlab" });
    expect(issues).toHaveLength(101);
    expect(issues.at(-1)?.number).toBe(112);
    const issuePages = requests.filter((url) => new URL(url).pathname.endsWith("/issues"));
    expect(issuePages).toHaveLength(2);
    expect(new URL(issuePages[0]!).search).toBe("?per_page=100&pagination=keyset&order_by=created_at&sort=asc");
    expect(issuePages[1]).toContain("cursor=cursor-after-page-1");
  });

  it("returns the raw diff body", async () => {
    const rawDiffUrl = "https://gitlab.com/api/v4/projects/gitlab-org%2Fgitlab/merge_requests/17/raw_diffs";
    const rawDiff = `diff --git a/src/example.ts b/src/example.ts
index 0123456..789abcd 100644
--- a/src/example.ts
+++ b/src/example.ts
@@ -1,2 +1,2 @@
-old line
+new line
`;
    const client = gateway(async (input) => {
      const request = new Request(input);
      return request.url === rawDiffUrl
        ? new Response(rawDiff, { status: 200 })
        : new Response("not found", { status: 404 });
    });
    expect(await client.getPullRequestDiff({ owner: "gitlab-org", name: "gitlab" }, 17))
      .toBe(rawDiff);
    // A server older than 17.9 has only `changes`.
    const change = { old_path: "a", new_path: "a", a_mode: "100644", b_mode: "100644", diff: "@@ -1 +1 @@\n-old\n+new\n" };
    const older = gateway(jsonRouter([["/merge_requests/17/changes?access_raw_diffs=true", { changes: [change, { ...change, b_mode: "100755", diff: "" }] }]]));
    expect(await older.getPullRequestDiff({ owner: "gitlab-org", name: "gitlab" }, 17)).toBe(
      "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\ndiff --git a/a b/a\nold mode 100644\nnew mode 100755\n");
  });

  it("creates and deletes hooks with the project-scoped shapes, and ensures the event flags", async () => {
    const bodies: unknown[] = [];
    const client = gateway(async (input, init) => {
      const request = new Request(input, init);
      if (request.method === "POST" && request.url.includes("/hooks")) {
        bodies.push(await request.json());
        return new Response(JSON.stringify({ id: 77 }), { status: 201, headers: { "content-type": "application/json" } });
      }
      if (request.method === "GET" && request.url.includes("/hooks/77")) {
        return new Response(JSON.stringify({
          id: 77, url: "https://overflow.example/api/github/webhooks",
          issues_events: false, merge_requests_events: false, push_events: true,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (request.method === "PUT" && request.url.includes("/hooks/77")) {
        bodies.push(await request.json());
        return new Response(JSON.stringify({ id: 77 }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (request.method === "DELETE" && request.url.includes("/hooks/77")) {
        return new Response(null, { status: 204 });
      }
      return new Response("no route", { status: 404 });
    });
    const webhook = await client.createWebhook(
      { owner: "gitlab-org", name: "gitlab" },
      { callbackUrl: "https://overflow.example/api/github/webhooks", secret: "s3cret" },
    );
    expect(webhook).toEqual({ id: 77 });
    // Exact parameter map, not a subset: GitLab's "add a webhook" body declares
    // `issues_events` and has no `issue_events`, so an undeclared key is dropped
    // and the hook is created with the flag at its database default.
    expect(bodies[0]).toEqual({
      url: "https://overflow.example/api/github/webhooks",
      token: "s3cret",
      ...subscribed,
      push_events: false,
    });
    await client.ensureWebhookEvents({ owner: "gitlab-org", name: "gitlab" }, 77, "s3cret");
    expect(bodies[1]).toEqual(subscribed);
    await expect(client.deleteWebhook({ owner: "gitlab-org", name: "gitlab" }, 77)).resolves.toBeUndefined();
  });

  it("raises a typed error carrying the status on a non-2xx", async () => {
    const client = gateway(async () => new Response("unauthorized", { status: 401 }));
    await expect(client.getRepositoryById(278964)).rejects.toMatchObject({
      name: "GitLabApiError",
      status: 401,
    });
    await expect(client.getRepositoryById(278964)).rejects.toBeInstanceOf(GitLabApiError);
    const limited = gateway(async () => new Response("Retry later\n", { status: 429, headers: { "retry-after": "42" } }));
    await expect(limited.getRepositoryById(278964)).rejects.toMatchObject({ rateLimited: true, retryAfterSeconds: 42 });
  });

  it("encodes the instance-supplied issue number and repository path in the disappeared-issue line", async () => {
    // The issue number and the repository path are the instance's own text —
    // a member-chosen instance can make them carry line breaks and terminal
    // escapes — so the disappearance line encodes each.
    const hostileIid = "12\nPrivileged action {\n  action: 'moderator-role.grant'\n}\n\u001b[31mred";
    const warnings: unknown[][] = [];
    const warningLog = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => { warnings.push(args); });
    try {
      const client = gateway(async (input) => {
        const url = String(input);
        if (url.includes("/issues?")) return Response.json([{ ...issue, iid: hostileIid }]);
        // Every per-issue evidence read answers 404: the issue "disappeared".
        return new Response("gone", { status: 404 });
      });
      const listed = await client.listIssues({ owner: "evil\u001b[31m", name: "x\ny" });

      expect(listed).toEqual([]);
      expect(warnings).toHaveLength(1);
      const rendered = String(warnings[0]![0]);
      expect(rendered).not.toContain("\n");
      expect(rendered).not.toContain("\u001b");
      expect(rendered).toContain(logField(hostileIid));
      expect(rendered).toContain(logField("evil\u001b[31m/x\ny"));
    } finally {
      warningLog.mockRestore();
    }
  });

  it("encodes a hostile timestamp in the unparsable-timestamp error message", async () => {
    const hostile = "2026-01-01\nPrivileged action {\n  action: 'moderator-role.grant'\n}\n\u001b[2J\u001b[31mspoofed";
    const client = gateway(async (input) => {
      const url = String(input);
      // The issue listing carries the hostile payload; every per-issue evidence
      // collection reads back empty.
      if (url.includes("/issues?")) return Response.json([{ ...issue, updated_at: hostile }]);
      return Response.json([]);
    });
    const thrown = await client.listIssues({ owner: "gitlab-org", name: "gitlab" }).then(
      () => { throw new Error("expected the hostile timestamp to reject the listing"); },
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe(`GitLab returned an unparsable timestamp: ${logField(hostile)}`);
    expect((thrown as Error).message).not.toContain("\n");
    expect((thrown as Error).message).not.toContain("\u001b");
  });
});

describe("the GitLab repository history count", () => {
  const repository = { owner: "gitlab-org", name: "gitlab" };
  const json = (body: unknown, headers: HeadersInit = {}) => new Response(JSON.stringify(body), { headers });

  it("sums the issues statistics total and the merge requests X-Total, both every-state counts", async () => {
    const requests: string[] = [];
    const client = gateway(async (input) => {
      const request = new Request(input);
      requests.push(request.url);
      if (request.url.endsWith("/issues_statistics")) return json({ statistics: { counts: { all: 682, closed: 300, opened: 382 } } });
      if (request.url.includes("/merge_requests?")) return json([], { "x-total": "674" });
      throw new Error(`unexpected request ${request.url}`);
    });
    await expect(client.getRepositoryHistoryCount(repository)).resolves.toBe(1356);
    // Two reads: the statistics endpoint and a one-row merge-request page. No
    // issue or merge-request listing ever ran.
    expect(requests).toHaveLength(2);
    expect(requests.some((url) => url.endsWith("/issues_statistics"))).toBe(true);
    expect(requests.some((url) => url.includes("/merge_requests?"))).toBe(true);
  });

  it("clamps a merge-request collection whose X-Total is absent to the 10,000 floor", async () => {
    // GitLab omits x-total above 10,000 records (docs.gitlab.com/api/rest/,
    // "Pagination response headers"), so absence is the known floor.
    const client = gateway(async (input) => {
      const url = String(input);
      if (url.endsWith("/issues_statistics")) return json({ statistics: { counts: { all: 50 } } });
      if (url.includes("/merge_requests?")) return json([{}]);
      throw new Error(`unexpected request ${url}`);
    });
    await expect(client.getRepositoryHistoryCount(repository)).resolves.toBe(10050);
  });

  it("clamps an unparsable X-Total the same way", async () => {
    const client = gateway(async (input) => {
      const url = String(input);
      if (url.endsWith("/issues_statistics")) return json({ statistics: { counts: { all: 0 } } });
      if (url.includes("/merge_requests?")) return json([], { "x-total": "many" });
      throw new Error(`unexpected request ${url}`);
    });
    await expect(client.getRepositoryHistoryCount(repository)).resolves.toBe(10000);
  });

  it("answers null when the project is gone", async () => {
    const client = gateway(async () => new Response("gone", { status: 404 }));
    await expect(client.getRepositoryHistoryCount(repository)).resolves.toBeNull();
  });

  it("rejects when the issues statistics body is not the documented shape", async () => {
    const client = gateway(async (input) => {
      const url = String(input);
      if (url.endsWith("/issues_statistics")) return json({ statistics: { counts: { all: "many" } } });
      throw new Error(`unexpected request ${url}`);
    });
    await expect(client.getRepositoryHistoryCount(repository)).rejects.toThrow(/invalid/i);
  });

  it.each([
    ["absent", null, 10000],
    ["a plain count", "8", 8],
    ["a large count", "9999", 9999],
    ["unparsable text", "many", 10000],
    ["a negative count", "-3", 10000],
    ["a fractional count", "1.5", 10000],
  ])("the X-Total parser reads %s as %i", (_name, header, expected) => {
    expect(gitlabCollectionTotal(header)).toBe(expected);
  });
});
