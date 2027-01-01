import type {
  GitHubIssue,
  GitHubIssueComment,
  GitHubIssueHistoryEvent,
  GitHubPullRequest,
} from "@/lib/github/types";
import { AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN } from "@/lib/github/types";
import type { GitLabMergeRequest } from "@/lib/gitlab/client";
import { logField } from "@/lib/webhooks/log-field";

export type GitLabMergeRequestObject = {
  id: number;
  iid: number;
  project_id: number;
  title: string;
  description: string | null;
  state: string;
  web_url: string;
  author: { id: number; username: string };
  created_at: string;
  updated_at: string;
  merged_at: string | null;
  merge_commit_sha: string | null;
  sha: string | null;
  squash_commit_sha: string | null;
};

export type GitLabAssignee = { id: number; username: string };

export type GitLabIssueObject = {
  id: number;
  iid: number;
  project_id: number;
  title: string;
  description: string | null;
  state: string;
  web_url: string;
  author: { id: number; username: string };
  labels: string[];
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  assignees?: Array<GitLabAssignee>;
  assignee?: GitLabAssignee | null;
  confidential?: boolean;
  moved_to_id?: number | null;
  _links?: { closed_as_duplicate_of?: string | null };
};

export function isPublic(object: Pick<GitLabIssueObject, "confidential">): boolean {
  return object.confidential !== true;
}

function isGitLabAssignee(entry: unknown): entry is GitLabAssignee {
  if (typeof entry !== "object" || entry === null) return false;
  const candidate = entry as { id?: unknown; username?: unknown };
  return typeof candidate.username === "string"
    && typeof candidate.id === "number"
    && Number.isSafeInteger(candidate.id)
    && candidate.id > 0;
}

/** Whether an assignee field holds anything besides GitLab user entries. */
export function hasMalformedAssignee(object: GitLabIssueObject): boolean {
  if (object.assignees != null) {
    return !Array.isArray(object.assignees) || object.assignees.some((entry) => !isGitLabAssignee(entry));
  }
  return object.assignee !== undefined && object.assignee !== null && !isGitLabAssignee(object.assignee);
}

/** Normalized once at the boundary, so every field a caller reads is ISO UTC. */
export function normalizeTimestamp(value: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    // The value is the instance's own text: encoded, it can neither forge a
    // second journal line where the message is logged raw nor drive the
    // operator's terminal.
    throw new Error(`GitLab returned an unparsable timestamp: ${logField(value)}`);
  }
  return parsed.toISOString();
}

/** claimAssigneeLogin in src/lib/github/client.ts, for a GitLab issue. */
function claimAssignee(object: GitLabIssueObject): {
  login: string | null;
  gitHubUserId: number | null;
} {
  // The client throws GitLabApiError first. This fallback protects direct callers of toGitHubIssue.
  if (hasMalformedAssignee(object)) {
    return { login: null, gitHubUserId: null };
  }
  const assignees = object.assignees ?? (object.assignee ? [object.assignee] : []);
  if (assignees.length >= 2) {
    return { login: AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN, gitHubUserId: null };
  }
  const only = assignees[0];
  if (only === undefined) {
    return { login: null, gitHubUserId: null };
  }
  const login = only.username.trim();
  if (login.length === 0) {
    return { login: null, gitHubUserId: null };
  }
  return { login, gitHubUserId: only.id };
}

/** GitLab has no reason field: a moved or duplicate issue names its other issue, and any other closure stays without. */
function closeReason(object: GitLabIssueObject): "NOT_PLANNED" | "DUPLICATE" | null {
  if (object.state === "opened") return null;
  if (object._links?.closed_as_duplicate_of != null) return "DUPLICATE";
  return object.moved_to_id != null ? "NOT_PLANNED" : null;
}

export function toGitHubIssue(
  object: GitLabIssueObject,
  history: GitHubIssueHistoryEvent[],
  comments: GitHubIssueComment[],
  closingPullRequests: GitLabMergeRequest[],
): GitHubIssue {
  const claim = claimAssignee(object);
  return {
    id: object.id,
    number: object.iid,
    title: object.title,
    body: object.description ?? "",
    url: object.web_url,
    // GitLab's two states map onto the ledger's two.
    state: object.state === "opened" ? "OPEN" : "CLOSED",
    stateReason: closeReason(object),
    createdAt: normalizeTimestamp(object.created_at),
    updatedAt: normalizeTimestamp(object.updated_at),
    closedAt: object.closed_at === null ? null : normalizeTimestamp(object.closed_at),
    authorLogin: object.author?.username ?? null,
    authorGitHubUserId: object.author?.id ?? null,
    labels: object.labels ?? [],
    claimAssigneeGitHubLogin: claim.login,
    claimAssigneeGitHubUserId: claim.gitHubUserId,
    // Evidence read fresh by the caller (`issueWithEvidence`), so the
    // issue-embedded shape and the standalone shape cannot drift apart.
    history,
    comments,
    closingPullRequests,
  };
}

export function toGitLabMergeRequest(object: GitLabMergeRequestObject): GitLabMergeRequest {
  return {
    id: object.id,
    number: object.iid,
    title: object.title,
    body: object.description ?? "",
    url: object.web_url,
    state: object.state === "merged" ? "MERGED" : object.state === "closed" ? "CLOSED" : "OPEN",
    mergedAt: object.merged_at === null ? null : normalizeTimestamp(object.merged_at),
    // Fast-forward: null
    mergeCommitOid: object.merge_commit_sha ?? (object.state === "merged" ? object.squash_commit_sha ?? object.sha : null),
    finalCommitAt: null,
    authorLogin: object.author?.username ?? null,
    authorGitHubUserId: object.author?.id ?? null,
    repositoryGitHubId: object.project_id,
    repositoryNameWithOwner: object.web_url
      .replace(/^https?:\/\//, "")
      .split("/-")[0]!
      .split("/api/")[0]!
      .split("/")
      .slice(1)
      .join("/"),
    sourceSha: object.sha,
    squashCommitSha: object.squash_commit_sha,
  };
}
