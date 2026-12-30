import { z } from "zod";
import type { IssueState } from "@/lib/db/types";

export type GitHubWebhookIssue = {
  state: IssueState;
  updatedAt: string;
  title: string;
  body: string;
  url: string;
};

export type SupportedGitHubWebhookEvent = keyof typeof supportedActions;

export type GitHubWebhookDelivery = {
  deliveryId: string;
  executionId: string;
  event: SupportedGitHubWebhookEvent;
  action: string;
  repositoryGitHubId: number;
  repositoryFullName: string;
  subject: { kind: "ISSUE" | "PULL_REQUEST"; id: number; number: number };
  pullRequestAuthorId?: number;
  /** Present only for genuine, PR-free issue envelopes; a PR-carrying envelope yields no subject at all. */
  issue?: GitHubWebhookIssue;
  /**
   * Present on a GitLab-origin delivery: the forge and the normalized instance
   * URL the repository is resolved through. A GitHub delivery never carries it
   * and keeps resolving by its numeric id; a GitLab delivery resolves by forge
   * identity — provider + instance + the forge project id in
   * `repositoryGitHubId` — never by the numeric id alone.
   */
  forge?: { provider: "gitlab"; instanceUrl: string };
  /**
   * True only when the payload itself asserts the repository is not public:
   * GitHub's `repository.private`, or a GitLab `project.visibility_level`
   * other than public (20) — internal (10) refuses too, matching
   * registration, which maps internal to PRIVATE and refuses. Absent when the
   * payload does not say — absence is unknown, and the payload alone never
   * refuses.
   */
  repositoryPrivate?: boolean;
};

export type GitHubWebhookParseResult =
  | { status: "ok"; delivery: GitHubWebhookDelivery }
  | { status: "ignored" }
  | { status: "invalid" };

const subjectSchema = z.object({ id: z.number().int().positive(), number: z.number().int().positive() });
const issueEnvelopeSchema = subjectSchema.extend({ pull_request: z.object({}).optional() });
const issueViewSchema = z.object({
  state: z.enum(["open", "closed"]),
  updated_at: z.iso.datetime({ offset: true }),
  title: z.string(),
  body: z.string().nullable(),
  html_url: z.url({ protocol: /^https?$/ }),
});
const issueStatusChangesSchema = z.object({
  state: z.object({ from: issueViewSchema.shape.state }).optional(),
  state_reason: z.object({ from: z.string().nullable() }).optional(),
});

const payloadSchema = z
  .object({
    action: z.string().trim().min(1),
    repository: z.object({
      id: z.number().int().positive(),
      full_name: z.string().trim().min(1),
      private: z.boolean().optional(),
    }),
  })
  .passthrough();

const supportedActions = {
  issues: new Set(["opened", "edited", "closed", "reopened", "labeled", "unlabeled", "assigned", "unassigned", "status_changed", "deleted", "transferred"]),
  pull_request: new Set(["opened", "edited", "closed", "reopened", "labeled", "unlabeled", "synchronize"]),
  pull_request_review: new Set(["submitted", "edited", "dismissed"]),
  issue_comment: new Set(["created", "edited", "deleted"]),
};

export const githubWebhookEvents = Object.keys(supportedActions) as SupportedGitHubWebhookEvent[];

export function parseGitHubWebhookDeliveryDetailed(
  eventName: string | null,
  deliveryId: string | null,
  payload: unknown,
): GitHubWebhookParseResult {
  if (
    eventName === null ||
    deliveryId === null ||
    deliveryId.trim().length === 0 ||
    deliveryId.trim().length > 255
  ) {
    return { status: "invalid" };
  }
  // GitHub cannot unsubscribe per action and pings every new webhook, so an event
  // or action Overflow does not use is acknowledged; invalid is malformed traffic.
  if (!isSupportedEvent(eventName)) return { status: "ignored" };

  const parsed = payloadSchema.safeParse(payload);
  if (!parsed.success) return { status: "invalid" };
  if (!supportedActions[eventName].has(parsed.data.action)) return { status: "ignored" };
  const isIssueEvent = eventName === "issues" || eventName === "issue_comment";
  const subject = subjectSchema.safeParse(isIssueEvent ? parsed.data.issue : parsed.data.pull_request);
  if (!subject.success) return { status: "invalid" };
  let issue: GitHubWebhookIssue | undefined;
  const kind = isIssueEvent ? "ISSUE" : "PULL_REQUEST";
  const author = eventName === "pull_request_review"
    ? z.object({ user: z.object({ id: z.number().int().positive() }) }).safeParse(parsed.data.pull_request)
    : undefined;
  if (isIssueEvent) {
    const envelope = issueEnvelopeSchema.safeParse(parsed.data.issue);
    if (!envelope.success) return { status: "invalid" };
    // A PR-carrying envelope's id is the issue surface's, not the PR database
    // id, and repository.issue(number:) cannot resolve a PR back. Enqueueing
    // it would poison reconciliation's evidence delete-key with an unresolvable
    // ISSUE row; the PR's true PULL_REQUEST row arrives from its lifecycle
    // events instead.
    if (envelope.data.pull_request !== undefined) return { status: "ignored" };
    const view = issueViewSchema.safeParse(parsed.data.issue);
    if (!view.success) return { status: "invalid" };
    if (eventName === "issues" && parsed.data.action === "status_changed") {
      const changes = issueStatusChangesSchema.safeParse(parsed.data.changes);
      if (!changes.success) return { status: "invalid" };
      // The issue view stores open/closed state, and reconciliation uses the
      // close reason. A change to the workflow status alone affects neither.
      if (!changes.data.state && !changes.data.state_reason) return { status: "ignored" };
    }
    issue = { state: view.data.state === "open" ? "OPEN" : "CLOSED", updatedAt: view.data.updated_at,
      title: view.data.title, body: view.data.body ?? "", url: view.data.html_url };
  }

  return {
    status: "ok",
    delivery: {
      deliveryId: deliveryId.trim(),
      executionId: deliveryId.trim(),
      event: eventName,
      action: parsed.data.action,
      repositoryGitHubId: parsed.data.repository.id,
      repositoryFullName: parsed.data.repository.full_name,
      subject: { kind, ...subject.data },
      ...(author?.success ? { pullRequestAuthorId: author.data.user.id } : {}),
      ...(issue === undefined ? {} : { issue }),
      ...(parsed.data.repository.private === true ? { repositoryPrivate: true } : {}),
    },
  };
}

function isSupportedEvent(value: string): value is SupportedGitHubWebhookEvent {
  return Object.hasOwn(supportedActions, value);
}
