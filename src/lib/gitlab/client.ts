import { walkGitLabReconciliation, type ForgeWalkInput } from "@/lib/fold/reconciliation-walk-adapters";
import type { ClaimPathEvidence } from "@/lib/domain/claim-path";
import type { GitHubIssueListOptions } from "@/lib/github/client";
import type {
  GitHubIssue,
  GitHubIssueComment,
  GitHubIssueHistoryEvent,
  GitHubIssueReference,
  GitHubPullRequest,
  GitHubPullRequestReview,
  GitHubRepository,
  GitHubRepositoryReference,
  GitHubSubject,
  GitHubWebhook,
  GitHubWebhookConfiguration,
} from "@/lib/github/types";
import { parseRetryAfterSeconds } from "@/lib/github/errors";
import { GitLabApiError, responseJson, responseJsonArray } from "@/lib/gitlab/api-error";
import { CollectionWalkBound } from "@/lib/gitlab/collection-walk-bound";
import {
  hasMalformedAssignee,
  isPublic,
  normalizeTimestamp,
  toGitHubIssue,
  toGitLabMergeRequest,
  type GitLabIssueObject,
  type GitLabMergeRequestObject,
} from "@/lib/gitlab/map";
import { checkSweepRequestBudget } from "@/lib/fold/sweep-request-budget";
import { gitlabApiFetch } from "@/lib/security/gitlab-api-fetch";
import { recordGraphqlResponseCost } from "@/lib/github/graphql-cost";
import { logField } from "@/lib/webhooks/log-field";
import { listGitLabSubjectsPage, type GitLabSubjectsPageOptions } from "@/lib/gitlab/subject-listing";

export { GitLabApiError } from "@/lib/gitlab/api-error";

const defaultTimeoutMs = 10_000;

/**
 * GitLab names three commit SHAs on a merged merge request (contract gap 5):
 * the branch head (`sha`), the merge commit (`merge_commit_sha`) and the
 * squash commit (`squash_commit_sha`). The GitHub-shaped MR carries the merge
 * commit as `mergeCommitOid`; the other two travel here so the evidence a
 * merge produced is never reduced to one of its three names.
 */
export type GitLabMergeRequest = GitHubPullRequest & {
  sourceSha: string | null;
  squashCommitSha: string | null;
};

type GitLabProject = {
  id: number;
  name: string;
  path: string;
  path_with_namespace: string;
  visibility: string;
  issues_access_level?: string;
  merge_requests_access_level?: string;
  web_url: string;
  namespace: { name: string; path: string; kind: string };
  permissions?: {
    project_access?: { access_level?: number } | null;
    group_access?: { access_level?: number } | null;
  };
};

// Live-verified shape (docs.gitlab.com resource_label_events): the label
// travels as an embedded object and the action as "add" | "remove".
type GitLabLabelEventObject = {
  id: number;
  user?: { id: number; username: string } | null;
  created_at: string;
  label?: { name?: string } | null;
  action?: string;
};

// Live-verified shape (docs.gitlab.com notes): activity records share the
// notes endpoint with a `system: true` flag, and `updated_at` is the only
// edit witness a note carries — GitLab exposes no edited-at attribute.
type GitLabNoteObject = {
  id: number;
  body: string;
  author?: { id: number; username: string } | null;
  created_at: string;
  updated_at: string;
  system?: boolean;
  internal?: boolean;
  confidential?: boolean;
};

type GitLabChange = { old_path: string; new_path: string; a_mode: string; b_mode: string; diff: string };

export type GitLabRestResponse = {
  status: number;
  headers: Headers;
  body: string;
};

type GitLabHookObject = {
  id: number;
  url: string;
  push_events: boolean;
} & Record<keyof typeof hookEvents, boolean>;

/** GitLab silently drops an undeclared flag such as `issue_events`. */
const hookEvents = {
  issues_events: true,
  // The only event that says an issue has just become confidential.
  confidential_issues_events: true,
  merge_requests_events: true,
  note_events: true,
} as const;

function sendsHookEvents(hook: GitLabHookObject): boolean {
  return (Object.keys(hookEvents) as (keyof typeof hookEvents)[]).every((event) => hook[event] === true);
}

/**
 * GitLab timestamp normalization lives with the response mappers (map.ts), so
 * every mapped field reads the same normalized time.
 */
function segment(value: string): string {
  return encodeURIComponent(value);
}

/**
 * The collection total from the X-Total pagination header. GitLab omits the
 * header above 10,000 records, so absence — and an unparsable header — is
 * the known floor, not an empty answer.
 */
export function gitlabCollectionTotal(header: string | null): number {
  const value = /^\d+$/.test(header ?? "") ? Number(header) : NaN;
  return Number.isSafeInteger(value) && value >= 0 ? value : MAX_GITLAB_COLLECTION_TOTAL_FLOOR;
}

export const MAX_GITLAB_COLLECTION_TOTAL_FLOOR = 10_000;

export type GitLabGatewayOptions = {
  instanceUrl: string;
  token: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

export class GitLabGateway {
  private readonly instanceUrl: string;
  private readonly token: string;
  private readonly fetchImplementation: typeof fetch;
  private readonly timeoutMs: number;

  public constructor(options: GitLabGatewayOptions) {
    this.instanceUrl = options.instanceUrl.replace(/\/$/, "");
    this.token = options.token;
    this.fetchImplementation = options.fetch ?? gitlabApiFetch;
    this.timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  }

  public listSubjectsPage(reference: GitHubRepositoryReference, options: GitLabSubjectsPageOptions) {
    return listGitLabSubjectsPage({ request: (path) => this.request(path) }, reference, options);
  }

  public async listOpenIssueIds(repository: GitHubRepositoryReference): Promise<number[]> {
    const path = `/projects/${segment(`${repository.owner}/${repository.name}`)}/issues?state=opened`;
    return (await this.listAllPages<GitLabIssueObject>(path, "keyset", () => recordGraphqlResponseCost(null)))
      .filter(isPublic).map(({ id }) => id);
  }

  public walkReconciliation(reference: GitHubRepositoryReference, input: ForgeWalkInput) {
    return walkGitLabReconciliation(this, reference, input);
  }

  public async getRepository(repository: GitHubRepositoryReference): Promise<GitHubRepository> {
    const path = `/projects/${segment(`${repository.owner}/${repository.name}`)}`;
    const response = await this.request(path);
    return toGitHubRepository(await responseJson<GitLabProject>(response, path));
  }

  public async getRepositoryById(gitlabProjectId: number): Promise<GitHubRepository | null> {
    if (!Number.isSafeInteger(gitlabProjectId) || gitlabProjectId <= 0) {
      throw new Error("GitLab project id must be a positive safe integer.");
    }
    const path = `/projects/${gitlabProjectId}`;
    let response: GitLabRestResponse;
    try {
      response = await this.request(path);
    } catch (error) {
      // Only 404 answers "this id is unreachable". Every other failure is an
      // upstream problem, and reading one as a deleted project would retire a
      // live one.
      if (error instanceof GitLabApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
    return toGitHubRepository(await responseJson<GitLabProject>(response, path));
  }

  /**
   * Two reads: the issues statistics (exact at any size, every state) and the
   * merge-request X-Total (absent above 10,000 records — the floor; no
   * merge-request statistics endpoint exists). Only 404 answers null; every
   * other failure reaches the caller, which keeps the previous stored size.
   */
  public async getRepositoryHistoryCount(repository: GitHubRepositoryReference): Promise<number | null> {
    const project = segment(`${repository.owner}/${repository.name}`);
    const statisticsPath = `/projects/${project}/issues_statistics`;
    let statistics: GitLabRestResponse;
    try {
      statistics = await this.request(statisticsPath);
    } catch (error) {
      if (error instanceof GitLabApiError && error.status === 404) return null;
      throw error;
    }
    const counts = await responseJson<{ statistics?: { counts?: { all?: unknown } } }>(statistics, statisticsPath);
    const issues = counts.statistics?.counts?.all;
    if (typeof issues !== "number" || !Number.isSafeInteger(issues) || issues < 0) {
      throw new Error("GitLab issues statistics total was invalid.");
    }
    const mergeRequests = await this.request(`/projects/${project}/merge_requests?per_page=1`);
    return issues + gitlabCollectionTotal(mergeRequests.headers.get("x-total"));
  }

  public async listIssues(
    repository: GitHubRepositoryReference,
    options?: GitHubIssueListOptions,
  ): Promise<GitHubIssue[]> {
    // `since` — the reconciliation's incremental cursor — maps to GitLab's
    // `updated_after`. The targeting controls (`timelineCriticalLabels` /
    // `timelineWatchedLabels`) select embedded-timeline refreshes on GitHub;
    // GitLab embeds no timeline in its issue listing, so there is nothing
    // embedded to refresh and the controls stay unimplemented rather than
    // silently ignored. Instead every listed issue's evidence is read fresh
    // from the per-issue surfaces below — the N+1 decision: two requests per
    // issue plus one per merged closing merge request, the simple correct cost
    // on a reconciliation that runs on a budget hold, not a hard rate ceiling.
    const since = options?.since === undefined ? "" : `?updated_after=${encodeURIComponent(options.since)}`;
    const endpoint = `/projects/${segment(`${repository.owner}/${repository.name}`)}/issues`;
    const objects = await this.listAllPages<GitLabIssueObject>(`${endpoint}${since}`, "keyset");
    const issues: GitHubIssue[] = [];
    for (const object of objects.filter(isPublic)) {
      if (hasMalformedAssignee(object)) {
        throw new GitLabApiError(0, `GitLab returned a malformed assignee from ${endpoint}.`);
      }
      try {
        issues.push(await this.issueWithEvidence(repository, object));
      } catch (error) {
        // Only 404 answers "this issue is gone": definitive for that issue
        // alone, so the listing omits it and the run completes for the remaining
        // issues. The repository itself is not gone — any other status is an
        // upstream problem and still fails the run. The skip is logged because a
        // silent skip on a list endpoint is easy to misread as "no issues".
        // Every value in the line is the instance's own text — the issue number
        // and the repository path arrive from its responses — so each is encoded.
        if (error instanceof GitLabApiError && error.status === 404) {
          console.warn(
            `GitLab issue ${logField(String(object.iid))} in ${logField(`${repository.owner}/${repository.name}`)}`
              + " disappeared between the listing and its evidence reads; omitting it from the listing.",
          );
          continue;
        }
        throw error;
      }
    }
    return issues;
  }

  public async getIssue(repository: GitHubRepositoryReference, subject: GitHubSubject): Promise<GitHubIssue | null> {
    const path = `/projects/${segment(`${repository.owner}/${repository.name}`)}/issues/${subject.number}`;
    let response: GitLabRestResponse;
    try {
      response = await this.request(path);
    } catch (error) {
      if (error instanceof GitLabApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
    const object = await responseJson<GitLabIssueObject>(response, path);
    if (object.id !== subject.id) {
      throw new Error("GitLab issue identity did not match the dirty subject.");
    }
    if (!isPublic(object)) return null;
    if (hasMalformedAssignee(object)) {
      throw new GitLabApiError(0, `GitLab returned a malformed assignee from ${path}.`);
    }
    return this.issueWithEvidence(repository, object);
  }

  /**
   * The issue's label history, mapped onto the fold's LABELED/UNLABELED
   * vocabulary. GitLab carries no REST surface for assignment changes (the
   * resource event APIs cover labels, state, milestone, weight and iteration
   * — no assignee), so no history event is ever emitted for ASSIGNED or
   * UNASSIGNED: the fold reads a GitLab row as never assigned, which leaves
   * the opening window unbounded — the same shape a GitHub issue with no
   * recorded assignment folds from. Recorded here where the absence is made,
   * the way `stateReason: null` is (contract item 16).
   *
   * An event whose label GitLab can no longer name (the label was deleted)
   * carries no evidence any consumer can read, so it is skipped rather than
   * mapped onto a label name that was never supplied.
   */
  public async listIssueLabelEvents(
    repository: GitHubRepositoryReference,
    issueIid: number,
  ): Promise<GitHubIssueHistoryEvent[]> {
    const events = await this.listIssueCollection<GitLabLabelEventObject>(repository, issueIid, "resource_label_events");
    const history: GitHubIssueHistoryEvent[] = [];
    for (const event of events) {
      if (event.action !== "add" && event.action !== "remove") continue;
      if (typeof event.label?.name !== "string" || event.label.name.length === 0) continue;
      history.push({
        kind: event.action === "add" ? "LABELED" : "UNLABELED",
        id: String(event.id),
        actorLogin: event.user?.username ?? null,
        actorGitHubUserId: event.user?.id ?? null,
        label: event.label.name,
        createdAt: normalizeTimestamp(event.created_at),
      });
    }
    return history;
  }

  /**
   * The issue's human comments. GitLab records activity ("closed", "changed
   * the label") as system notes on the same notes endpoint — and some of
   * those as separate resource events instead — so a `system` note is not a
   * comment and is dropped at this boundary, as an internal note is.
   *
   * GitLab exposes no edited-at attribute for notes; `updated_at` differing
   * from `created_at` is the only edit witness the REST surface carries. The
   * fold reads `lastEditedAt` to refuse a rationale comment whose body
   * changed after the settlement evidence window closed, so the mapping
   * preserves that refusal (a non-null lastEditedAt when the timestamps
   * differ) rather than the never-edited null — the wrong direction to lose.
   */
  public async listIssueComments(
    repository: GitHubRepositoryReference,
    issueIid: number,
  ): Promise<GitHubIssueComment[]> {
    const notes = await this.listIssueCollection<GitLabNoteObject>(repository, issueIid, "notes");
    return notes.flatMap((note) => {
      if (note.system === true || note.internal === true || note.confidential === true) return [];
      const createdAt = normalizeTimestamp(note.created_at);
      const updatedAt = normalizeTimestamp(note.updated_at);
      return [{
        id: String(note.id),
        databaseId: note.id,
        authorLogin: note.author?.username ?? null,
        authorGitHubUserId: note.author?.id ?? null,
        body: note.body,
        createdAt,
        // String forms can differ for the same instant; compare normalized.
        lastEditedAt: updatedAt !== createdAt ? updatedAt : null,
      }];
    });
  }

  /**
   * One issue's full snapshot slice: the timeline surfaces read fresh, and
   * the closing merge requests through the public `getIssueClosingPullRequests`
   * surface — the same callable the issue-547 webhook + initial-import path
   * uses, so the issue-embedded shape and the standalone shape can never
   * drift apart.
   */
  private async issueWithEvidence(
    repository: GitHubRepositoryReference,
    object: GitLabIssueObject,
  ): Promise<GitHubIssue> {
    const [history, comments, closingPullRequests] = await Promise.all([
      this.listIssueLabelEvents(repository, object.iid),
      this.listIssueComments(repository, object.iid),
      this.getIssueClosingPullRequests(repository, object.iid, undefined, object.project_id),
    ]);
    return toGitHubIssue(object, history, comments, closingPullRequests);
  }

  /**
   * The per-issue event and note collections are walked with offset
   * pagination: keyset pagination is endpoint-specific on GitLab (live-verified
   * for the issues and closed_by walks), and a keyset walk on an endpoint that
   * ignores it stops after one page — silently truncating the evidence. The
   * `x-next-page` header works on every list endpoint; rows shifting between
   * pages costs at worst a boundary re-read, never a silent skip.
   */
  private async listIssueCollection<T>(
    repository: GitHubRepositoryReference,
    issueIid: number,
    collection: "resource_label_events" | "notes",
  ): Promise<T[]> {
    const items = new CollectionWalkBound<T>(`issue ${issueIid} ${collection}`);
    let page = 1;
    for (;;) {
      const response = await this.request(
        `/projects/${segment(`${repository.owner}/${repository.name}`)}/issues/${issueIid}/${collection}?per_page=100&page=${page}`,
      );
      items.add(await responseJsonArray<T>(response, `issues/${issueIid}/${collection}`));
      const next = response.headers.get("x-next-page");
      if (next === null || next === "") break;
      const nextPage = Number(next);
      if (!/^\d+$/.test(next) || !Number.isSafeInteger(nextPage) || nextPage <= page) {
        throw new Error(`GitLab returned an invalid x-next-page header: ${JSON.stringify(next)}.`);
      }
      page = nextPage;
    }
    return items.collected;
  }

  public async getPullRequest(repository: GitHubRepositoryReference, mergeRequestIid: number): Promise<GitLabMergeRequest> {
    const path = `/projects/${segment(`${repository.owner}/${repository.name}`)}/merge_requests/${mergeRequestIid}`;
    const response = await this.request(path);
    const mergeRequest = await responseJson<GitLabMergeRequestObject>(response, path);
    return this.withFinalCommitAt(repository, mergeRequestIid, mergeRequest);
  }

  /**
   * The fold's evidence window reads `finalCommitAt` (the last push before the
   * merge), and the MR object does not carry it — it lives on the MR's commits.
   * One bounded commit read supplies it; the read must succeed or its error
   * propagates, so credential failures reach the credential-failure handling
   * instead of silently refusing the MR as a closing pull request.
   */
  private async withFinalCommitAt(
    repository: GitHubRepositoryReference,
    mergeRequestIid: number,
    mergeRequest: GitLabMergeRequestObject,
  ): Promise<GitLabMergeRequest> {
    const mapped = toGitLabMergeRequest(mergeRequest);
    if (mergeRequest.merged_at === null) {
      return mapped;
    }
    const commits = await this.listAllPages<{ committed_at: string | null; committed_date: string }>(
      `/projects/${segment(`${repository.owner}/${repository.name}`)}/merge_requests/${mergeRequestIid}/commits`,
      "offset",
    ).catch((error: unknown) => {
      // A missing commits endpoint does not prove the MR itself is absent.
      if (error instanceof GitLabApiError && error.status === 404) {
        throw new Error("GitLab merge request commits were unavailable for a readable merge request.", { cause: error });
      }
      throw error;
    });
    // Normalize every timestamp first (unparsable input throws here); raw
    // committer offsets make lexical order differ from chronological order.
    const timestamps = commits
      .map((commit) => commit.committed_at ?? commit.committed_date)
      .filter((value): value is string => typeof value === "string")
      .map((value) => normalizeTimestamp(value));
    mapped.finalCommitAt = timestamps.length === 0 ? null
      : timestamps.reduce((latest, value) => (Date.parse(value) > Date.parse(latest) ? value : latest));
    return mapped;
  }

  public async getPullRequestClosingIssues(
    repository: GitHubRepositoryReference,
    subject: GitHubSubject,
  ): Promise<GitHubIssueReference[]> {
    const objects = await this.listAllPages<{ id: number; iid: number; project_id: number }>(
      `/projects/${segment(`${repository.owner}/${repository.name}`)}/merge_requests/${subject.number}/closes_issues`,
      "offset",
    );
    return objects.map((object) => ({ id: object.id, number: object.iid, repositoryGitHubId: object.project_id }));
  }

  public async getIssueClosingPullRequests(
    repository: GitHubRepositoryReference,
    issueIid: number,
    // The GitHub signature carries a GraphQL continuation page; GitLab has no
    // such page, so the parameter exists for seam parity and is never used.
    _initialPage?: unknown,
    projectId?: number,
  ): Promise<GitLabMergeRequest[]> {
    void _initialPage;
    const objects = await this.listAllPages<GitLabMergeRequestObject>(
      `/projects/${segment(`${repository.owner}/${repository.name}`)}/issues/${issueIid}/closed_by`,
      "offset",
    );
    const mapped: GitLabMergeRequest[] = [];
    for (const object of objects) {
      // Another project's iid means nothing here, and the fold reads no window from it.
      mapped.push(projectId !== undefined && object.project_id !== projectId
        ? toGitLabMergeRequest(object) : await this.withFinalCommitAt(repository, object.iid, object));
    }
    return mapped;
  }

  /**
   * GitLab approvals are not review rounds: contract decision 2 prices every
   * GitLab review round at zero, so the reviews list is permanently empty.
   * The seam stays honest by returning the empty verdict rather than mapping
   * approvals into a shape that would price them. Revisit only if the
   * contract's extension criterion — a GitLab-native round equivalent —
   * ever lands.
   */
  public async getPullRequestReviews(
    _repository: GitHubRepositoryReference,
    _pullRequestNumber: number,
  ): Promise<GitHubPullRequestReview[]> {
    void _repository;
    void _pullRequestNumber;
    return [];
  }

  /**
   * Contract item 30 is graded NOT SUPPLIED: GitLab CI has no issue-comment
   * pipeline source, so no in-repo workflow artifact can evidence claim
   * automation. A GitLab gateway's claim-path verdict is permanently
   * NOT_CHECKED.
   */
  public async listWorkflowFiles(_repository: GitHubRepositoryReference): Promise<ClaimPathEvidence[]> {
    void _repository;
    return [];
  }

  /**
   * Contract gap 8: the labels endpoint is auth-gated on at least one public
   * project, so a refusal here falls back to the union of labels embedded in
   * the issues the gateway can read.
   */
  public async listRepositoryLabels(repository: GitHubRepositoryReference): Promise<Set<string>> {
    let labels: Set<string>;
    try {
      const payload = await this.listAllPages<{ name: string }>(
        `/projects/${segment(`${repository.owner}/${repository.name}`)}/labels`,
        "offset",
      );
      labels = new Set(payload.filter((label) => typeof label.name === "string").map((label) => label.name));
    } catch (error) {
      if (!(error instanceof GitLabApiError) || (error.status !== 401 && error.status !== 403)) {
        throw error;
      }
      labels = new Set();
      const issues = await this.listIssues(repository);
      for (const gitlabIssue of issues) {
        for (const label of gitlabIssue.labels) labels.add(label);
      }
    }
    return labels;
  }

  public async getPullRequestDiff(repository: GitHubRepositoryReference, mergeRequestIid: number): Promise<string> {
    const path = `/projects/${segment(`${repository.owner}/${repository.name}`)}/merge_requests/${mergeRequestIid}`;
    try {
      return (await this.request(`${path}/raw_diffs`)).body;
    } catch (error) {
      if (!(error instanceof GitLabApiError) || error.status !== 404) throw error;
      // GitLab has `raw_diffs` since 17.9. A merge request that is gone answers 404 here too.
      const response = await this.request(`${path}/changes?access_raw_diffs=true`);
      const { changes } = await responseJson<{ changes: GitLabChange[] }>(response, `${path}/changes`);
      if (!Array.isArray(changes)) throw new GitLabApiError(0, `GitLab returned no changes from ${path}/changes.`);
      return changes.map(toUnifiedDiff).join("");
    }
  }

  public async createWebhook(
    repository: GitHubRepositoryReference,
    configuration: GitHubWebhookConfiguration,
  ): Promise<GitHubWebhook> {
    const path = `/projects/${segment(`${repository.owner}/${repository.name}`)}/hooks`;
    const response = await this.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: configuration.callbackUrl,
        token: configuration.secret,
        ...hookEvents,
        push_events: false,
      }),
    });
    const payload = await responseJson<{ id: number }>(response, path);
    return { id: payload.id };
  }

  /** GitLab answers 405 under a renamed project's old path; its id stays. */
  public async deleteWebhook(project: GitHubRepositoryReference | number, webhookId: number): Promise<void> {
    const address = typeof project === "number" ? String(project) : segment(`${project.owner}/${project.name}`);
    await this.request(`/projects/${address}/hooks/${webhookId}`, { method: "DELETE" });
  }

  public async configureWebhook(
    repository: GitHubRepositoryReference,
    webhookId: number,
    configuration: GitHubWebhookConfiguration,
  ): Promise<boolean> {
    try {
      const path = `/projects/${segment(`${repository.owner}/${repository.name}`)}/hooks/${webhookId}`;
      const before = await responseJson<GitLabHookObject>(await this.request(path), path);
      const subscriptions = Object.fromEntries(Object.entries(before)
        .filter(([key, value]) => key.endsWith("_events") && key !== "issues_events" && typeof value === "boolean"));
      const after = await responseJson<GitLabHookObject>(await this.request(path, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...subscriptions, ...hookEvents,
          url: configuration.callbackUrl, token: configuration.secret }),
      }), path);
      if (before.id !== webhookId || after.id !== webhookId || after.url !== configuration.callbackUrl
        || !sendsHookEvents(after)
        || Object.entries(subscriptions).some(([key, value]) => value === true && (after as unknown as Record<string, unknown>)[key] !== true)) {
        throw new Error("GitLab webhook configuration verification failed.");
      }
      return !sendsHookEvents(before) || before.url !== configuration.callbackUrl;
    } catch (error) {
      if (error instanceof GitLabApiError) throw new GitLabApiError(error.status, null, error.retryAfterSeconds);
      throw error;
    }
  }

  public async ensureWebhookEvents(
    repository: GitHubRepositoryReference,
    webhookId: number,
    existingSecret: string,
  ): Promise<void> {
    if (!Number.isSafeInteger(webhookId) || webhookId <= 0) {
      throw new Error("GitLab webhook id must be a positive safe integer.");
    }
    if (existingSecret.length === 0) {
      throw new Error("Existing webhook secret must be configured.");
    }
    const path = `/projects/${segment(`${repository.owner}/${repository.name}`)}/hooks/${webhookId}`;
    const hook = await responseJson<GitLabHookObject>(await this.request(path), path);
    if (sendsHookEvents(hook)) return;
    await this.request(path, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(hookEvents),
    });
  }

  private async request(path: string, init: RequestInit = {}): Promise<GitLabRestResponse> {
    await checkSweepRequestBudget();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    let status: number;
    let headers: Headers;
    let body: string;
    try {
      const response = await this.fetchImplementation(`${this.instanceUrl}/api/v4${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(init.headers as Record<string, string> | undefined),
        },
        signal: controller.signal,
      });
      status = response.status;
      headers = response.headers;
      body = await response.text();
    } catch {
      // Transport failure or refused destination: status 0 and one fixed body, never the cause.
      throw new GitLabApiError(0, "The instance could not be reached.");
    } finally {
      clearTimeout(timeout);
    }
    if (status < 200 || status >= 300) {
      throw new GitLabApiError(status, body, parseRetryAfterSeconds(headers));
    }
    return { status, headers, body };
  }

  private async listAllPages<T>(path: string, mode: "keyset" | "offset", onPage?: () => void): Promise<T[]> {
    // Pagination controls are endpoint-specific. A server Link is authoritative;
    // header fallbacks update the current query without losing opaque parameters.
    const items = new CollectionWalkBound<T>(path);
    const api = new URL(`${this.instanceUrl}/api/v4/`);
    const separator = path.includes("?") ? "&" : "?";
    const parameters = mode === "keyset"
      ? "per_page=100&pagination=keyset&order_by=created_at&sort=asc"
      : "per_page=100&page=1";
    let target = new URL(`${this.instanceUrl}/api/v4${path}${separator}${parameters}`);
    const collectionPath = target.pathname;
    const requested = new Set<string>();
    const cursors = new Set<string>();
    let page = 1;
    for (;;) {
      const normalized = new URL(target);
      normalized.searchParams.sort();
      if (requested.has(normalized.href)) throw new Error("GitLab returned a repeated pagination target.");
      requested.add(normalized.href);
      for (const cursor of target.searchParams.getAll("cursor")) {
        if (cursor === "") continue;
        if (cursors.has(cursor)) throw new Error("GitLab returned a repeated pagination cursor.");
        cursors.add(cursor);
      }
      const response = await this.request(`${target.pathname.slice(api.pathname.length - 1)}${target.search}`);
      onPage?.();
      items.add(await responseJsonArray<T>(response, path));
      const link = nextLink(response.headers.get("link"));
      if (link !== null) {
        let next: URL;
        try {
          next = new URL(link, target);
        } catch {
          throw new Error("GitLab returned an invalid pagination Link URL.");
        }
        if (/[\s\\#]/.test(link) || next.username !== "" || next.password !== ""
          || next.origin !== api.origin || !next.pathname.startsWith(api.pathname)
          || next.pathname !== collectionPath) {
          throw new Error("GitLab returned an unsafe pagination Link URL.");
        }
        const linkedPage = next.searchParams.get("page");
        if (mode === "offset" && linkedPage !== null) {
          const nextPage = Number(linkedPage);
          if (!/^\d+$/.test(linkedPage) || !Number.isSafeInteger(nextPage) || nextPage <= page) {
            throw new Error("GitLab returned an invalid pagination Link page.");
          }
          page = nextPage;
        }
        target = next;
        continue;
      }
      const next = response.headers.get(mode === "keyset" ? "x-next-cursor" : "x-next-page");
      if (next === null || next === "") break;
      if (mode === "offset") {
        const nextPage = Number(next);
        if (!/^\d+$/.test(next) || !Number.isSafeInteger(nextPage) || nextPage <= page) {
          throw new Error(`GitLab returned an invalid x-next-page header: ${JSON.stringify(next)}.`);
        }
        page = nextPage;
      }
      target.searchParams.set(mode === "keyset" ? "cursor" : "page", next);
    }
    return items.collected;
  }
}

function nextLink(header: string | null): string | null {
  if (header === null || header.trim() === "") return null;
  // Parse complete relation entries: commas in URI references or quoted
  // parameters are data, not separators. Reject ambiguous or partial entries.
  const entry = /\s*<([^<>]*)>((?:\s*;\s*[\w!#$%&'*+.^`|~-]+\s*=\s*(?:"(?:[^"\\]|\\.)*"|[\w!#$%&'*+.^`|~-]+))*)\s*(,|$)/gy;
  const parameter = /;\s*([\w!#$%&'*+.^`|~-]+)\s*=\s*("(?:[^"\\]|\\.)*"|[\w!#$%&'*+.^`|~-]+)/g;
  let next: string | null = null;
  while (entry.lastIndex < header.length) {
    const match = entry.exec(header);
    if (match === null || (match[3] === "," && header.slice(entry.lastIndex).trim() === "")) {
      throw new Error("GitLab returned a malformed pagination Link header.");
    }
    for (const attribute of match[2]!.matchAll(parameter)) {
      if (attribute[1]!.toLowerCase() !== "rel") continue;
      const value = attribute[2]!.replace(/^"|"$/g, "").replace(/\\(.)/g, "$1");
      if (!value.split(/\s+/).includes("next")) continue;
      if (next !== null || match[1] === "") throw new Error("GitLab returned an invalid pagination Link relation.");
      next = match[1]!;
    }
  }
  return next;
}

/** git's own form without the blob ids, which GitLab does not name here. */
function toUnifiedDiff(change: GitLabChange): string {
  const modes = change.a_mode === change.b_mode ? "" : `old mode ${change.a_mode}\nnew mode ${change.b_mode}\n`;
  const names = change.diff === "" ? "" : `--- a/${change.old_path}\n+++ b/${change.new_path}\n`;
  return `diff --git a/${change.old_path} b/${change.new_path}\n${modes}${names}${change.diff}`;
}

function toGitHubRepository(project: GitLabProject): GitHubRepository {
  const pathParts = project.path_with_namespace.split("/");
  const owner = pathParts.slice(0, -1).join("/");
  // GitLab reports the effective access level as the higher of the direct
  // project access and the access inherited through the namespace group:
  // a group Maintainer carries project_access === null and group_access at
  // Maintainer, so reading project_access alone would refuse someone who
  // genuinely holds the permission. Maintainer (40) or Owner (50) either way.
  const effectiveAccessLevel = Math.max(
    project.permissions?.project_access?.access_level ?? 0,
    project.permissions?.group_access?.access_level ?? 0,
  );
  return {
    id: project.id,
    owner,
    // GitLab's `name` is the display name and may differ from the path slug,
    // while every project endpoint is addressed owner/name. `name` is
    // therefore the last path segment, so owner/name joined always equals
    // path_with_namespace.
    name: pathParts[pathParts.length - 1],
    ownerType: project.namespace?.kind === "group" ? "ORGANIZATION" : "USER",
    fullName: project.path_with_namespace,
    // Overflow shows the titles of both, and "private" here is GitLab's "Only Project Members".
    visibility: project.visibility === "public" && project.issues_access_level !== "private"
      && project.merge_requests_access_level !== "private" ? "PUBLIC" : "PRIVATE",
    url: project.web_url,
    canAdminister: effectiveAccessLevel >= 40,
  };
}
