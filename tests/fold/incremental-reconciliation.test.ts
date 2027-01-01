import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import postgres, { type Sql } from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { runMigrations } from "../../scripts/migrate";
import { closeSql, getSql } from "@/lib/db/client";
import { PostgresFoldStore } from "@/lib/fold/postgres-store";
import { CACHED_COMMENT_BODY_PLACEHOLDER, RECONCILIATION_EVIDENCE_FORMAT } from "@/lib/fold/reconciliation-evidence";
import { parseGitHubWebhookDeliveryDetailed } from "@/lib/github/webhook-schema";
import * as repositoryFold from "@/lib/fold/repository-fold";
import { reconcileRepository, type ReconciliationGateway } from "@/lib/fold/reconcile";
import { reconcileRepositoryAsSponsor } from "@/lib/fold/reconcile-as-sponsor";
import { CLOSURE_RECHECK_LIMIT } from "@/lib/fold/closure-recheck";
import { RECONCILIATION_FULL_REPAIR_MS } from "@/lib/fold/full-repair-interval";
import { runNextReconciliationJob } from "@/lib/fold/reconciliation-worker";
import { PostgresRepositorySizeStore } from "@/lib/fold/repository-size";
import { PostgresSponsorSweepRoundStore } from "@/lib/fold/sponsor-sweep-round-store";
import { sweepReconciliations } from "@/lib/fold/sweep";
import type { GitHubIssue, GitHubIssueReference, GitHubPullRequest, GitHubPullRequestReview, GitHubSubject } from "@/lib/github/types";
import { credentialBinding, encryptToken } from "@/lib/security/token-cipher";
import { GitHubGateway } from "@/lib/github/client";
import { recordGraphqlResponseCost } from "@/lib/github/graphql-cost";
import { validDifficultyScheme } from "../support/difficulty-scheme";
import { startPostgresContainer } from "../support/postgres-container";

let sql: Sql;
let container: StartedTestContainer;
let externalId = 9_800_000;
const originalDatabaseUrl = process.env.OVERFLOW_DATABASE_URL;
const encryptionKey = Buffer.alloc(32, 31).toString("base64url");
const start = new Date("2026-09-08T10:00:00Z");

beforeAll(async () => {
  const started = await startPostgresContainer({ database: "incremental", user: "incremental", password: "incremental" });
  container = started.container;
  process.env.OVERFLOW_DATABASE_URL = started.databaseUrl;
  sql = getSql();
  await runMigrations();
});
afterAll(async () => {
  await closeSql();
  await container?.stop();
  if (originalDatabaseUrl === undefined) delete process.env.OVERFLOW_DATABASE_URL;
  else process.env.OVERFLOW_DATABASE_URL = originalDatabaseUrl;
});

describe("incremental reconciliation", () => {
  it("sanitizes a dirty issue fetched through getIssue before updating rows and evidence", async () => {
    const f = await fixture();
    const issue = f.issues[0]!;
    issue.updatedAt = "2026-09-08T09:00:00Z";
    await f.run();

    issue.title = "Dirty\u0000title";
    issue.body = "Dirty\u0000body";
    issue.updatedAt = "2026-09-08T09:58:00Z";
    await f.dirty("ISSUE", issue);
    await f.runAt("2026-09-08T10:02:00Z");

    expect(f.issueReads).toEqual([issue.number]);
    const [issueRow] = await sql`select title, body from issues where repository_id = ${f.id} and github_issue_id = ${issue.id}`;
    // The row stops holding body text, and the cache write drops the issue
    // body outright, so the sanitized title is the surviving check.
    expect(issueRow).toMatchObject({ title: "Dirty\uFFFDtitle", body: null });
    const [cachedFact] = await sql<{ payload: { title: string; body?: string } }[]>`
      select payload from repository_reconciliation_evidence_facts where repository_id = ${f.id} and kind = 'issue' and subject_key = ${String(issue.id)}`;
    expect(cachedFact!.payload).toMatchObject({ title: "Dirty\uFFFDtitle" });
    expect("body" in cachedFact!.payload).toBe(false);
  });

  it("replaces NUL in forge evidence and derived rows before hashing, including a cached second run", async () => {
    const f = await fixture();
    const issue = f.issues[0]!;
    issue.updatedAt = "2026-09-08T09:00:00Z";
    issue.title = "Issue\u0000title";
    issue.body = "Issue\u0000body";
    issue.comments = [{ id: "comment-nul", databaseId: 90001, authorLogin: null, authorGitHubUserId: null,
      body: "Comment\u0000body", createdAt: "2026-09-01T09:00:00Z", lastEditedAt: null }];
    const pr = issue.closingPullRequests[0]!;
    pr.title = "PR\u0000title";
    pr.body = "PR\u0000body";
    f.diff = "diff\u0000body";

    await f.run();
    const [issueRow] = await sql`select title, body from issues where repository_id = ${f.id} and github_issue_id = ${issue.id}`;
    const [prRow] = await sql`select title, body, proof_sha256 from pull_requests where repository_id = ${f.id} and github_pull_request_id = ${pr.id}`;
    // The rows stop holding body text; the evidence keeps it, so the
    // sanitized values are still asserted below against the evidence.
    expect(issueRow).toMatchObject({ title: "Issue\uFFFDtitle", body: null });
    expect(prRow).toMatchObject({ title: "PR\uFFFDtitle", body: null, proof_sha256: createHash("sha256").update("diff\uFFFDbody").digest("hex") });
    const [cachedIssueFact] = await sql<{ payload: { body?: string; comments: Array<{ body: string }>; closingPullRequests: Array<Record<string, unknown>> } }[]>`
      select payload from repository_reconciliation_evidence_facts where repository_id = ${f.id} and kind = 'issue' and subject_key = ${String(issue.id)}`;
    const [cachedPrFact] = await sql<{ payload: { id: number; rawDiff: string } }[]>`
      select payload || jsonb_strip_nulls(jsonb_build_object('rawDiff', raw_diff)) as payload from repository_reconciliation_evidence_facts where repository_id = ${f.id} and kind = 'pull_request' and subject_key = ${String(pr.id)}`;
    expect(cachedIssueFact).toBeDefined();
    expect(cachedPrFact).toBeDefined();
    // New cache writes stop holding body text: comment bodies
    // become the fixed placeholder, issue and nested pull request bodies are
    // dropped, and everything else — sanitized titles and the raw diff — still
    // round-trips.
    const cachedIssue = cachedIssueFact!.payload;
    expect(cachedIssue).toMatchObject({
      title: "Issue\uFFFDtitle", comments: [{ body: CACHED_COMMENT_BODY_PLACEHOLDER }],
      closingPullRequests: [{ title: "PR\uFFFDtitle" }],
    });
    expect("body" in cachedIssue).toBe(false);
    expect("body" in cachedIssue.closingPullRequests[0]!).toBe(false);
    expect(cachedPrFact!.payload).toMatchObject({ id: pr.id, rawDiff: "diff\uFFFDbody" });

    await f.runAt("2026-09-08T10:02:00Z");
    const [secondPrRow] = await sql`select proof_sha256 from pull_requests where repository_id = ${f.id} and github_pull_request_id = ${pr.id}`;
    expect(secondPrRow!.proof_sha256).toBe(prRow!.proof_sha256);
    expect(f.diffReads.filter((number) => number === pr.number)).toHaveLength(1);
  });

  it("sets the done-when statement from fresh reads only: a cached pass keeps it, a fresh one without it clears it", async () => {
    const f = await fixture();
    const issue = f.issues[0]!;
    issue.updatedAt = "2026-09-08T09:58:00Z";
    const statement = { id: "done-when", databaseId: 90002, authorLogin: issue.authorLogin,
      authorGitHubUserId: issue.authorGitHubUserId, body: "Done when the suite passes.", createdAt: "2026-09-01T09:00:00Z", lastEditedAt: null };
    issue.comments = [statement];
    const doneWhen = async () => (await sql`select done_when from issues
      where repository_id = ${f.id} and github_issue_id = ${issue.id}`)[0]!.done_when;
    const freshPass = async (minute: number) => {
      issue.updatedAt = `2026-09-08T10:${minute}:00Z`;
      await f.runAt(`2026-09-08T10:${minute + 1}:00Z`);
      expect(f.scans.at(-1)).toBeDefined();
      return doneWhen();
    };
    await f.run();
    expect(await doneWhen()).toBe("Done when the suite passes.");
    await f.runAt("2026-09-08T10:04:00Z");
    expect(f.scans.at(-1)).toBeDefined();
    expect(f.issueReads).toEqual([]);
    expect(await doneWhen()).toBe("Done when the suite passes.");

    issue.comments = [];
    expect(await freshPass(10)).toBeNull();
    issue.comments = [statement];
    expect(await freshPass(20)).toBe("Done when the suite passes.");
    issue.history.push({ kind: "ASSIGNED", id: "assigned", actorLogin: issue.authorLogin, actorGitHubUserId: issue.authorGitHubUserId,
      assigneeLogin: "contributor", createdAt: "2026-09-02T00:00:00Z" });
    issue.comments = [{ ...statement, lastEditedAt: "2026-09-03T00:00:00Z" }];
    expect(await freshPass(30)).toBeNull();
  });

  it("drops a suppressed sponsor's done-when statement at publication, and no later pass restores it", async () => {
    const f = await fixture();
    const issue = f.issues[0]!;
    issue.updatedAt = "2026-09-08T09:58:00Z";
    issue.comments = [{ id: "done-when", databaseId: 90003, authorLogin: issue.authorLogin, authorGitHubUserId: issue.authorGitHubUserId,
      body: "Done when the suite passes.", createdAt: "2026-09-01T09:00:00Z", lastEditedAt: null }];
    const statements = () => sql`select github_issue_id, done_when from issues where repository_id = ${f.id} and done_when is not null`;
    // Every pass after the suppression is a full listing: the sponsor's cache is never folded.
    const pass = async (updatedAt: string | null, clock: string) => {
      if (updatedAt !== null) issue.updatedAt = updatedAt;
      await f.runAt(clock);
      expect(f.scans.at(-1)).toBeUndefined();
    };
    await f.run();
    expect(await statements()).toEqual([{ github_issue_id: String(issue.id), done_when: "Done when the suite passes." }]);
    await sql`insert into data_subject_suppressions (provider, instance_url, forge_id, logins)
      values ('github', 'https://github.com', ${issue.authorGitHubUserId}, ${sql.array([issue.authorLogin])})`;

    await pass("2026-09-08T10:04:00Z", "2026-09-08T10:06:00Z");
    expect(await sql`select done_when from issues where repository_id = ${f.id} and github_issue_id = ${issue.id}`)
      .toEqual([{ done_when: null }]);
    await pass(null, "2026-09-08T10:20:00Z");
    expect(f.issueReads).toEqual([]);
    expect(await statements()).toEqual([]);
    expect(await sql`select issue_number from issues where repository_id = ${f.id} order by 1`).toEqual([{ issue_number: 1 }, { issue_number: 2 }]);
    await pass("2026-09-08T10:30:00Z", "2026-09-08T10:31:00Z");
    expect(await sql`select done_when from issues where repository_id = ${f.id} and github_issue_id = ${issue.id}`)
      .toEqual([{ done_when: null }]);
  });

  it("folds a suppressed sponsor's repository only from fresh reads, so no cached pass drops its rows", async () => {
    const f = await fixture();
    const rows = async () => [await sql`select github_issue_id from issues where repository_id = ${f.id} order by 1`, await sql`select github_pull_request_id
      from pull_requests where repository_id = ${f.id} order by 1`, await sql`select s.status, pr.github_pull_request_id from settlements s
      join pull_requests pr on pr.id = s.pull_request_id where pr.repository_id = ${f.id} order by 2`];
    await f.run();
    const before = await rows();
    expect(before.map((table) => table.length)).toEqual([2, 2, 2]);
    await sql`insert into data_subject_suppressions (provider, instance_url, forge_id, logins)
      values ('github', 'https://github.com', ${f.issues[0]!.authorGitHubUserId}, ${sql.array([f.issues[0]!.authorLogin])})`;
    for (const clock of ["2026-09-08T10:04:00Z", "2026-09-08T10:20:00Z"]) {
      expect(await f.runAt(clock)).toMatchObject({ skipped: false, removed: 0 });
      expect(await rows()).toEqual(before);
    }
    expect(await f.runAt("2026-09-08T10:30:00Z", { reason: "WEBHOOK" })).toMatchObject({ skipped: true, sweepPending: true });
    expect(await rows()).toEqual(before);
    expect(f.scans).toEqual([undefined, undefined, undefined]);
  });

  it("reads the sponsor's own forge ids, and a suppression by them, only within the repository's provider and origin", async () => {
    const f = await fixture();
    const [sponsor, linked] = [f.issues[0]!.authorGitHubUserId!, externalId++];
    await sql`insert into user_forge_identities (user_id, provider, instance_url, forge_user_id, forge_login)
      values (${(await f.store.getRepository(f.id))!.sponsor.id}, 'gitlab', 'https://GitLab.test', ${linked}, 'sponsor')`;
    // Each refused row differs from an accepted one in one of provider, origin and forge id.
    const cases: Array<[string, string | null, string, string, number, boolean]> = [["github", null, "github", "https://github.com", sponsor, true],
      ["github", null, "github", "https://github.com", f.contributorGitHubId, false], ["github", null, "github", "https://github.example", sponsor, false],
      ["github", null, "gitlab", "https://github.com", sponsor, false], ["github", null, "github", "https://github.com", linked, false],
      ["gitlab", "https://GitLab.test", "gitlab", "https://gitlab.test", linked, true], ["gitlab", "https://gitlab.test", "gitlab", "https://gitlab.test", sponsor, false],
      ["gitlab", "https://other.test", "gitlab", "https://other.test", linked, false]];
    for (const [provider, instanceUrl, suppressedProvider, suppressedOrigin, forgeId, expected] of cases) {
      await sql`update registered_repositories set provider = ${provider}, instance_url = ${instanceUrl} where id = ${f.id}`;
      await sql`insert into data_subject_suppressions (provider, instance_url, forge_id) values (${suppressedProvider}, ${suppressedOrigin}, ${forgeId})`;
      const { sponsorSuppressed, sponsorForgeUserIds } = (await f.store.getRepository(f.id))!;
      expect([provider, suppressedOrigin, forgeId, sponsorSuppressed, sponsorForgeUserIds]).toEqual([provider, suppressedOrigin, forgeId, expected,
        provider === "github" ? [sponsor] : instanceUrl === "https://other.test" ? [] : [linked]]);
      await sql`delete from data_subject_suppressions where forge_id = ${forgeId}`;
    }
  });

  it("charges quiet retained history only for current observations", async () => {
    const f = await fixture();
    f.issues[0]!.updatedAt = "2026-09-08T09:58:00Z";
    f.measuredIssueCost = 1;
    f.measuredReviewCost = 5;
    const full = await f.run();
    expect(full.skipped).toBe(false);
    const quiet = await f.runAt("2026-09-08T10:04:00Z");
    expect(quiet.skipped).toBe(false);
    expect(f.reviewReads).toEqual([11, 12]);
    f.issues[0]!.updatedAt = "2026-09-08T10:05:00Z";
    const active = await f.runAt("2026-09-08T10:06:00Z");
    expect(active.skipped).toBe(false);
    expect(await runCosts([full, quiet, active])).toEqual([11, 1, 6]);
  });

  it("charges one current scan for a larger retained history and only refreshed reviews after a dirty event", async () => {
    const f = await fixture();
    f.issues[0]!.updatedAt = "2026-09-08T09:58:00Z";
    const template = f.issues[0]!;
    for (let index = 0; index < 20; index++) {
      const issue = structuredClone(template);
      issue.id = externalId++;
      issue.number = 100 + index;
      issue.closingPullRequests[0]!.id = externalId++;
      issue.closingPullRequests[0]!.number = 200 + index;
      f.issues.push(issue);
    }
    f.measuredIssueCost = 1;
    f.measuredReviewCost = 5;
    const full = await f.run();
    const quiet = await f.runAt("2026-09-08T10:04:00Z");
    expect((await f.store.getReconciliationEvidence(f.id))?.issues).toHaveLength(23);
    expect(f.reviewReads).toHaveLength(22);
    await f.dirty("ISSUE", f.issues[0]!);
    const dirty = await f.runAt("2026-09-08T10:06:00Z");
    expect(f.issueReads).toEqual([1]);
    expect(f.reviewReads).toHaveLength(23);
    expect(f.reviewReads.at(-1)).toBe(11);
    expect(await runCosts([full, quiet, dirty])).toEqual([111, 1, 6]);
  });

  it("refreshes legacy evidence and removes a stale not-planned closure on the next pass", async () => {
    const f = await fixture();
    const issue = f.issues[1]!;
    issue.closingPullRequests = [];
    await f.run();
    const closures = () => closuresOf(f.id, issue.id);
    expect(await closures()).toEqual([{ kind: "NO_CLOSING_PULL_REQUEST" }]);
    // Version 1 retained issues without a closure reason. Keep the upstream
    // timestamp unchanged so only cache invalidation can recover the reason.
    await sql`update repository_reconciliation_evidence set format_version = 1 where repository_id = ${f.id}`;
    await sql`update repository_reconciliation_evidence_facts
      set payload = payload - 'stateReason'
      where repository_id = ${f.id} and kind = 'issue'`;
    issue.stateReason = "NOT_PLANNED";
    f.clock = new Date("2026-09-08T10:02:00Z");

    await f.run();

    expect(await closures()).toEqual([]);
    expect(f.scans.at(-1)).toBeUndefined();
    expect((await f.store.getReconciliationEvidence(f.id))?.issues.find(({ id }) => id === issue.id))
      .toMatchObject({ stateReason: "NOT_PLANNED" });
  });

  it("removes a persisted missing closing PR for a duplicate closure using current evidence", async () => {
    const f = await fixture();
    const issue = f.issues[1]!;
    issue.stateReason = "DUPLICATE";
    issue.closingPullRequests = [];
    await f.run();

    // Seed a row in the legacy fold format while retaining the current-format
    // cached DUPLICATE reason. The insert is a no-op until the guard is fixed.
    await sql`
      insert into unwritable_closures (issue_id, pull_request_id, kind, reason)
      select id, null, 'NO_CLOSING_PULL_REQUEST', 'No merged GitHub GraphQL closing pull request was found.'
      from issues where repository_id = ${f.id} and github_issue_id = ${issue.id}
      on conflict (issue_id) do nothing
    `;
    const closures = () => closuresOf(f.id, issue.id);
    expect(await closures()).toEqual([{ kind: "NO_CLOSING_PULL_REQUEST" }]);
    const [evidence] = await sql`select format_version from repository_reconciliation_evidence where repository_id = ${f.id}`;
    expect(evidence!.format_version).toBe(RECONCILIATION_EVIDENCE_FORMAT);
    expect((await f.store.getReconciliationEvidence(f.id))?.issues.find(({ id }) => id === issue.id))
      .toMatchObject({ stateReason: "DUPLICATE" });

    await f.runAt("2026-09-08T10:02:00Z");

    expect(f.issueReads).toEqual([]);
    expect(await closures()).toEqual([]);
  });

  it.each([1, 2])("refreshes legacy evidence format %s before an unchanged timeline can reach the fold", async (format) => {
    const f = await fixture();
    await f.run();
    await sql`update repository_reconciliation_evidence set format_version = ${format} where repository_id = ${f.id}`;
    f.issues = [f.issues[0]!];
    await f.runAt("2026-09-08T10:05:00Z");
    expect(f.scans.at(-1)).toBeUndefined();
    expect((await f.store.getReconciliationEvidence(f.id))?.issues).toHaveLength(1);
    expect((await derived(f.id)).issues).toHaveLength(1);
  });

  // Mutants: DROP_MIDPASS_INVALIDATION, ISSUE_WATERMARK_GATES_DIRTY_FETCH.
  it("retains a mid-pass invalidation and repairs its issue through the sponsor gateway on the next quiet pass", async () => {
    const f = await fixture();
    f.issues[0]!.updatedAt = "2026-09-01T00:00:00Z";
    await f.run();
    f.clock = new Date("2026-09-08T10:03:00Z");
    f.afterList = async () => {
      f.issues[0]!.title = "arrived after scan";
      await f.dirty("ISSUE", f.issues[0]!);
      f.clock = new Date("2026-09-08T10:04:00Z");
      f.afterList = async () => {};
    };
    await f.run();
    expect((await f.store.getReconciliationEvidence(f.id))?.checkpoint).toEqual(new Date("2026-09-08T10:03:00Z"));
    expect(await f.store.getDirtyReconciliationSubjects(f.id)).toHaveLength(1);
    expect((await derived(f.id)).issues[0]?.title).toBe("Issue 1");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-08T10:05:00Z"));
    try { await f.runAsSponsor(); } finally { vi.useRealTimers(); }
    expect(f.issueReads).toEqual([1]);
    expect((await derived(f.id)).issues[0]?.title).toBe("arrived after scan");
    expect(await f.store.getDirtyReconciliationSubjects(f.id)).toEqual([]);
  });

  // Mutants: MAX_UPDATED_AT_REHYDRATES_FOREVER, REFETCH_ALL_PR_EVIDENCE,
  // FULL_AFTER_RESTART, CACHE_ONLY_PRICED_ISSUES, FOLD_DELTA_ONLY, DROP_UNCHANGED_PR_DIFF.
  it("bootstraps, refreshes the overlap, then performs quiet passes across a store restart", async () => {
    const f = await fixture();
    await f.run();
    expect(f.scans).toEqual([undefined]);
    expect((await f.store.getReconciliationEvidence(f.id))?.issues).toHaveLength(3);
    const initial = await derived(f.id);
    expect(initial.issues).toHaveLength(2);
    expect(initial.pullRequests).toHaveLength(2);
    await f.runAt("2026-09-08T10:02:00Z");
    await f.runAt("2026-09-08T10:04:00Z");
    f.store = new PostgresFoldStore(sql, encryptionKey);
    await f.runAt("2026-09-08T10:05:00Z");
    expect(f.scans).toEqual([undefined, "2026-09-08T09:59:00.000Z", "2026-09-08T10:01:00.000Z", "2026-09-08T10:03:00.000Z"]);
    expect(f.reviewReads).toEqual([11, 12, 11]);
    expect(f.diffReads).toEqual([11, 12, 11]);
    expect(f.issueReads).toEqual([]);
    expect(await derived(f.id)).toEqual(initial);
    expect(await f.store.getReconciliationEvidence(f.id)).toMatchObject({ version: 4, checkpoint: f.clock, lastFullPassAt: start });
  });

  // Mutants: FOLD_DELTA_ONLY, EQUAL_TIMESTAMP_MEANS_UNCHANGED, CACHE_ONLY_PRICED_ISSUES.
  it("replaces changed evidence at an equal update timestamp while retaining unchanged and unpriced issues", async () => {
    const f = await fixture();
    await f.run();
    f.issues[0] = { ...f.issues[0]!, body: "edited body", comments: [], title: "edited title" };
    await f.runAt("2026-09-08T10:02:00Z");
    const cache = await f.store.getReconciliationEvidence(f.id);
    expect(cache?.issues.map((issue) => ({ number: issue.number, hasBody: "body" in issue }))).toEqual([
      { number: 1, hasBody: false }, { number: 2, hasBody: false }, { number: 3, hasBody: false },
    ]);
    expect((await derived(f.id)).issues.map(({ title }) => title)).toEqual(["edited title", "Issue 2"]);
  });

  // Mutants: FREEZE_LOCAL_USERS, CACHE_ONLY_PRICED_ISSUES.
  it("uses fresh local accounts and repository labels while folding retained upstream evidence", async () => {
    const f = await fixture();
    await f.run();
    expect((await derived(f.id)).pullRequests[0]?.author_id).toBeNull();
    const [user] = await sql`insert into users (github_user_id, github_login) values (${f.contributorGitHubId}, 'new-account') returning id`;
    const scheme = validDifficultyScheme();
    scheme.openingLabels.push({ label: "future", comparisonPoints: 4, reservePoints: 4 });
    await sql`update registered_repositories set difficulty_scheme = ${sql.json(scheme)} where id = ${f.id}`;
    await f.runAt("2026-09-08T10:03:00Z");
    await f.runAt("2026-09-08T10:05:00Z");
    const rows = await derived(f.id);
    expect(rows.pullRequests.every(({ author_id }) => author_id === user.id)).toBe(true);
    expect(rows.issues.map(({ title }) => title)).toEqual(["Issue 1", "Issue 2", "Issue 3"]);
  });

  // Mutants: NEW_REFERENCES_ONLY, OLD_REFERENCES_ONLY, ISSUE_WATERMARK_GATES_DIRTY_FETCH,
  // IGNORE_MERGED_PR_REVIEW, FOREIGN_NUMBER_COLLISION.
  it("refreshes old and new PR-referenced issues below the checkpoint and preserves foreign-number boundaries", async () => {
    const f = await fixture();
    f.issues[0]!.updatedAt = "2026-09-01T00:00:00Z";
    await f.run();
    const changedPr = f.issues[0]!.closingPullRequests[0]!;
    f.issues[0] = { ...f.issues[0]!, title: "old reference removed", closingPullRequests: [] };
    f.issues[1] = { ...f.issues[1]!, title: "new reference added", closingPullRequests: [changedPr] };
    f.references = [{ id: f.issues[1]!.id, number: 2, repositoryGitHubId: f.githubRepositoryId },
      { id: 999, number: 1, repositoryGitHubId: f.githubRepositoryId + 1 }];
    f.reviews = [{ id: 401, state: "DISMISSED", submittedAt: "2026-09-01T09:00:00Z",
      dismissal: { at: "2026-09-01T13:00:00Z", previousState: "CHANGES_REQUESTED" } }];
    await f.dirty("PULL_REQUEST", changedPr);
    f.clock = new Date("2026-09-08T10:03:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(f.clock);
    try { await f.runAsSponsor(); } finally { vi.useRealTimers(); }
    expect(f.issueReads).toEqual([1, 2]);
    expect(f.reverseReads).toEqual([11]);
    const cache = await f.store.getReconciliationEvidence(f.id);
    expect(cache?.issues.slice(0, 2).map(({ title }) => title)).toEqual(["old reference removed", "new reference added"]);
    expect(cache?.pullRequests.find(({ id }) => id === changedPr.id)?.reviews).toEqual(f.reviews);
    expect(await f.store.getDirtyReconciliationSubjects(f.id)).toEqual([]);
  });

  // Mutants: DROP_UNCHANGED_PR_DIFF, IGNORE_MERGED_PR_REVIEW,
  // SHARED_PR_EVIDENCE_FIRST_ISSUE_ONLY (the deduplicated PR row alone cannot detect this).
  it("applies shared PR evidence refreshed through one changed issue to every retained reference", async () => {
    const f = await fixture();
    f.issues[1]!.closingPullRequests = f.issues[0]!.closingPullRequests;
    await f.run();
    f.diff = "replacement diff";
    f.reviews = [{ id: 501, state: "CHANGES_REQUESTED", submittedAt: "2026-09-01T09:00:00Z", dismissal: null }];
    f.clock = new Date("2026-09-08T10:02:00Z");
    // Observe the real fold boundary without replacing its implementation or materialization.
    const fold = vi.spyOn(repositoryFold, "foldRepository");
    try {
      await f.run();
      expect(fold).toHaveBeenCalledOnce();
      const issueInputs = fold.mock.calls[0]![0].issues.filter(({ number }) => number === 1 || number === 2);
      expect(issueInputs.map(({ number, closingPullRequests }) => ({
        number,
        closingPullRequests: closingPullRequests.map(({ number, reviews, rawDiff }) => ({ number, reviews, rawDiff })),
      }))).toEqual([1, 2].map((number) => ({ number, closingPullRequests: [{ number: 11, rawDiff: "replacement diff",
        reviews: [{ id: 501, state: "CHANGES_REQUESTED", submittedAt: "2026-09-01T09:00:00Z", dismissal: null }] }] })));
    } finally {
      fold.mockRestore();
    }
    expect(f.diffReads).toEqual([11, 11]);
    const [pr] = await sql`select pr.proof_sha256, (select count(*)::int from review_rounds r where r.pull_request_id = pr.id) as reviews
      from pull_requests pr where pr.repository_id = ${f.id}`;
    expect(pr).toEqual({ proof_sha256: createHash("sha256").update("replacement diff").digest("hex"), reviews: 1 });
    expect((await f.store.getReconciliationEvidence(f.id))?.pullRequests).toMatchObject([{ proofSha256: pr!.proof_sha256, reviews: [{ id: 501 }] }]);
  });

  // Mutants: IGNORE_REDERIVE, NEVER_REPAIR_MISSED_WEBHOOK, KEEP_FULL_PASS_ABSENT_ISSUE.
  it.each(["rederive", "six hours", "incompatible cache"])("performs full repair for %s and removes absent closed issues only then", async (reason) => {
    const f = await fixture();
    await f.run();
    f.issues = [f.issues[0]!];
    await sql`update repository_reconciliation_evidence set last_open_listing_at = null where repository_id = ${f.id}`;
    await f.runAt("2026-09-08T10:02:00Z");
    expect((await f.store.getReconciliationEvidence(f.id))?.issues).toHaveLength(2);
    if (reason === "six hours") f.clock = new Date("2026-09-08T16:00:00Z");
    if (reason === "incompatible cache") await sql`update repository_reconciliation_evidence set format_version = 99 where repository_id = ${f.id}`;
    await f.run({ rederive: reason === "rederive" });
    expect(f.scans.at(-1)).toBeUndefined();
    expect((await f.store.getReconciliationEvidence(f.id))?.issues).toHaveLength(1);
    expect((await derived(f.id)).issues).toHaveLength(1);
    expect((await f.store.getReconciliationEvidence(f.id))?.lastFullPassAt).toEqual(f.clock);
  });

  it("keeps every stored proof and records no settlement change when a full pass reads the change at another blob-id length", async () => {
    const f = await fixture();
    const diffAt = (length: number) => `diff --git a/f b/f\nindex ${"c57eff55e1".slice(0, length)}..${"719be62e91".slice(0, length)} 100644\n+x\n`;
    const settled = () => sql`select settlements.proof_sha256 from settlements join issues on issues.id = settlements.issue_id
      where issues.repository_id = ${f.id} order by issues.issue_number`;
    f.diff = diffAt(8);
    await f.run();
    const [before, proofs] = [await derived(f.id), await settled()];
    expect(proofs).toHaveLength(2);
    f.diff = diffAt(9);
    f.clock = new Date("2026-09-08T16:00:00Z");
    const full = await f.run();
    if (full.skipped) throw new Error("Expected a completed full pass.");
    expect(f.scans.at(-1)).toBeUndefined();
    expect(await sql`select raw_diff from repository_reconciliation_evidence_facts where repository_id = ${f.id} and kind = 'pull_request'`).toEqual([{ raw_diff: diffAt(9) }, { raw_diff: diffAt(9) }]);
    expect([full.changes, await derived(f.id), await settled()]).toEqual([0, before, proofs]);
    expect(await sql`select count(*)::int as count from reconciliation_changes
      where reconciliation_run_id = ${full.runId} and entity_kind = 'SETTLEMENT'`).toEqual([{ count: 0 }]);
  });

  // Mutant: OMITTED_OVERSIZED_DOES_NOT_FORCE_FULL — a fact omitted as
  // oversized leaves a hole in the evidence cache, and a quiet partial pass
  // reading that hole as upstream absence would destroy the subject's
  // materialized rows (the C1 shape). While any write omitted facts, the
  // repository folds FULL passes: the view is complete, nothing is removed,
  // and the cache-hole state never survives into a decision.
  it("keeps folding full passes while an omitted oversized fact holds the cache hole", async () => {
    const f = await fixture();
    // 600 bytes: both priced issues' facts (each carries nested PR evidence)
    // cross the limit; the label-"future" issue's fact stays under it.
    f.store = new PostgresFoldStore(sql, encryptionKey, undefined, undefined, { reconciliationFactByteLimit: 600 });
    await f.run();
    expect((await derived(f.id)).issues).toHaveLength(2);
    expect((await f.store.getReconciliationEvidence(f.id))?.issues).toHaveLength(1);
    const [flagged] = await sql`select omitted_oversized_facts from repository_reconciliation_evidence where repository_id = ${f.id}`;
    expect(flagged!.omitted_oversized_facts).toBe(2);
    // Quiet partial pass five minutes later, no upstream change: the hole must
    // not read as absence, so the pass goes full (no `since` on the scan).
    await f.runAt("2026-09-08T10:05:00Z");
    expect(f.scans.at(-1)).toBeUndefined();
    expect((await derived(f.id)).issues).toHaveLength(2);
    expect((await f.store.getReconciliationEvidence(f.id))?.issues).toHaveLength(1);
    const [stillFlagged] = await sql`select omitted_oversized_facts from repository_reconciliation_evidence where repository_id = ${f.id}`;
    expect(stillFlagged!.omitted_oversized_facts).toBe(2);
  });

  // Mutants: ADVANCE_FULL_AGE_ON_FAILURE, WATERMARK_BEFORE_MATERIALIZE,
  // CACHE_OUTSIDE_TRANSACTION, DROP_MIDPASS_INVALIDATION.
  it.each([
    ["issue page two", null, 0, 3],
    ["PR evidence", "1", 1, 0],
    ["materialization", "11", 3, 0],
    ["cooldown", "11", 3, 0],
  ] as const)("keeps synchronization state unchanged after %s failure", async (failure, cost, observedResponses, unmeasuredResponses) => {
    const f = await fixture();
    const sponsorId = (await f.store.getRepository(f.id))!.sponsor.id;
    f.measuredIssueCost = 1;
    f.measuredReviewCost = 5;
    await f.run();
    const usageBefore = await sql`select * from repository_reconciliation_usage where repository_id = ${f.id}`;
    await f.dirty("ISSUE", f.issues[0]!);
    const before = await f.store.getReconciliationEvidence(f.id);
    const dirty = await f.store.getDirtyReconciliationSubjects(f.id);
    const rows = await derived(f.id);
    f.clock = new Date("2026-09-08T16:00:00Z");
    f.issues[0]!.title = "must roll back";
    f.failure = failure;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    let table: string | undefined;
    if (failure === "materialization" || failure === "cooldown") {
      table = failure === "materialization" ? "issues" : "registered_repositories";
      const column = failure === "materialization" ? "title" : "reconciliation_not_before";
      await sql`create function reject_incremental_test_write() returns trigger language plpgsql as $$
        begin raise exception 'injected incremental failure'; end $$`;
      await sql`create trigger reject_incremental_test_write before update of ${sql(column)} on ${sql(table)}
        for each row execute function reject_incremental_test_write()`;
    }
    try {
      await expect(f.run()).rejects.toThrow("Unable to reconcile repository.");
    } finally {
      errors.mockRestore();
      if (table !== undefined) {
        await sql`drop trigger reject_incremental_test_write on ${sql(table)}`;
        await sql`drop function reject_incremental_test_write()`;
      }
    }
    expect(await f.store.getReconciliationEvidence(f.id)).toEqual(before);
    expect(await f.store.getDirtyReconciliationSubjects(f.id)).toEqual(dirty);
    expect(await derived(f.id)).toEqual(rows);
    // A failed read restarts pagination on each of its three bounded attempts.
    if (failure === "issue page two") expect(f.failedPageCursors).toEqual([null, "page-two", null, "page-two", null, "page-two"]);
    expect(await sql`select status from reconciliation_runs where repository_id = ${f.id} order by started_at`)
      .toEqual([{ status: "COMPLETED" }, { status: "FAILED" }]);
    expect(await sql`select graphql_cost, graphql_cost_sponsor_id, graphql_observed_responses, graphql_unmeasured_responses
      from reconciliation_runs where repository_id = ${f.id} and status = 'FAILED'`)
      .toEqual([{ graphql_cost: cost, graphql_cost_sponsor_id: sponsorId,
        graphql_observed_responses: observedResponses, graphql_unmeasured_responses: unmeasuredResponses }]);
    expect(await sql`select * from repository_reconciliation_usage where repository_id = ${f.id}`).toEqual(usageBefore);
  });

  // Mutants: DIFF_ONLY_SLOT_ENQUEUES_SWEEP, DIFF_ONLY_SPONSOR_GETS_NO_SLOT.
  it("lands a closing pull request linked after its issue closed on a diff-only repository, with no delivery and no full pass", async () => {
    const f = await fixture();
    const [linked, issue] = [f.issues[0]!, f.issues[1]!];
    const pr = issue.closingPullRequests[0]!;
    issue.closingPullRequests = [];
    await f.run();
    expect(await closuresOf(f.id, issue.id)).toEqual([{ kind: "NO_CLOSING_PULL_REQUEST" }]);
    // The link moves no updated_at and records no dirty subject: only the slot's fold can see it.
    issue.closingPullRequests = [pr];
    f.clock = new Date(start.getTime() + RECONCILIATION_FULL_REPAIR_MS);
    await sql`insert into repository_reconciliation_sizes (repository_id, total_count, measured_at) values (${f.id}, 5000, ${f.clock})`;
    await sql`delete from repository_reconciliation_jobs`;
    const sponsorId = (await f.store.getRepository(f.id))!.sponsor.id;
    await sweepReconciliations({ listActiveRepositorySponsors: async () => [{ repositoryId: f.id, sponsorId }], now: () => f.clock,
      round: new PostgresSponsorSweepRoundStore(sql), sizeStore: new PostgresRepositorySizeStore(sql),
      enqueue: (repositoryId, reason) => f.store.enqueueReconciliationJob(repositoryId, reason) });
    expect(await sql`select reason from repository_reconciliation_jobs where repository_id = ${f.id}`).toEqual([{ reason: "WEBHOOK" }]);
    expect(await runNextReconciliationJob({ store: f.store, now: () => f.clock, scheduleLeaseRenewal: () => () => {}, onFailure: () => {},
      reconcile: (_id, options) => f.run(options) })).toBe("RECONCILED");
    expect(f.scans).toEqual([undefined, "2026-09-08T09:59:00.000Z"]);
    expect(f.issueReads).toEqual([issue.number]);
    expect(f.diffReads).toContain(pr.number);
    // The fixture's evidence is rejected for its catalog label: the fold's own derivation, as for an issue linked from the start.
    expect(await closuresOf(f.id, issue.id)).toEqual(await closuresOf(f.id, linked.id));
    expect(await closuresOf(f.id, issue.id)).toEqual([{ kind: "SETTLEMENT_EVIDENCE_REJECTED" }]);
    expect(await sql`select pr.github_pull_request_id::int as id from settlements s join pull_requests pr on pr.id = s.pull_request_id
      where pr.repository_id = ${f.id} order by 1`).toEqual([{ id: linked.closingPullRequests[0]!.id }, { id: pr.id }]);
  });

  // Mutants: RECHECK_CURSOR_NOT_PERSISTED, RECHECK_CURSOR_CLEARED_BY_A_QUIET_FOLD, RECHECK_ANY_KIND, RECHECK_ANY_REPOSITORY,
  // RECHECK_UNLIMITED, RECHECK_EVERY_FOLD, RECHECK_NO_WRAP_PAST_THE_HIGHEST_ID, RECHECK_UNSORTED.
  it("re-reads at most the limit of no-closing-pull-request closures per open-listing interval, rotating by issue id", async () => {
    const other = await fixture();
    other.issues[1]!.closingPullRequests = [];
    await other.run();
    expect(await closuresOf(other.id, other.issues[1]!.id)).toEqual([{ kind: "NO_CLOSING_PULL_REQUEST" }]);
    const f = await fixture();
    const template = f.issues[1]!;
    const issue = (number: number, closingPullRequests: GitHubPullRequest[]): GitHubIssue => {
      const id = externalId++;
      return { ...structuredClone(template), id, number, closingPullRequests, history: [{ ...template.history[0]!, id: `opening-${id}` }] };
    };
    // The lowest id holds another kind of closure: a foreign closing pull request.
    const foreign = issue(1, [{ ...template.closingPullRequests[0]!, repositoryGitHubId: f.githubRepositoryId + 1 }]);
    const limit = CLOSURE_RECHECK_LIMIT;
    // Numbers fall as ids rise, so the candidates reach the re-check out of id order.
    const closed = Array.from({ length: limit * 3 / 2 }, (_, index) => issue(limit * 3 / 2 + 1 - index, []));
    const byId = closed.map(({ number }) => number);
    f.issues = [foreign, ...closed];
    await f.run();
    expect(await closuresOf(f.id, foreign.id)).toEqual([{ kind: "CROSS_REPOSITORY_CLOSING_PULL_REQUEST" }]);
    const fold = async (clock: string, reads: number[]) => {
      f.issueReads.length = 0;
      await f.runAt(clock, { reason: "WEBHOOK" });
      expect(f.issueReads).toEqual(reads);
    };
    await fold("2026-09-08T10:02:00Z", []);
    await fold("2026-09-08T16:00:00Z", byId.slice(0, limit));
    // A fold that re-checks nothing keeps the stored cursor.
    await fold("2026-09-08T16:02:00Z", []);
    await fold("2026-09-08T22:00:00Z", [...byId.slice(limit), ...byId.slice(0, limit / 2)]);
    await fold("2026-09-09T04:00:00Z", byId.slice(limit / 2));
    // The cursor now holds the highest id, so the next re-check starts again from the lowest.
    await fold("2026-09-09T10:00:00Z", byId.slice(0, limit));
    expect([f.reviewReads, f.diffReads]).toEqual([[], []]);
  });

  // Mutants: ENQUEUE_PR_ENVELOPE_AS_ISSUE.
  // Mutants: a statement per row, a cached fact sent again, the stored diff read with the evidence.
  it("runs the same statements for one changed issue whatever the repository holds, sends that issue alone and reads no stored diff", async () => {
    const sent: { query: string; parameters: unknown[] }[] = [];
    const counted = postgres(process.env.OVERFLOW_DATABASE_URL!, { max: 1, onnotice: () => {}, debug: (_, query, parameters) => { sent.push({ query, parameters }); } });
    try {
      await counted`select 1`; // the connection's own startup reads are not the pass's
      const passes = [];
      for (const more of [0, 12]) {
        const f = await fixture();
        f.reviews = [{ id: 601, state: "CHANGES_REQUESTED", submittedAt: "2026-09-01T09:00:00Z", dismissal: null }];
        for (let index = 0; index < more; index += 1) {
          const issue = structuredClone(f.issues[1]!);
          Object.assign(issue, { id: externalId++, number: 20 + index });
          issue.history[0]!.id = `opening-${issue.id}`;
          Object.assign(issue.closingPullRequests[0]!, { id: externalId++, number: 40 + index });
          f.issues.push(issue);
        }
        f.issues[0]!.updatedAt = "2026-09-01T12:00:00Z";
        await f.run();
        const before = await derived(f.id);
        Object.assign(f.issues[0]!, { title: "Retitled", updatedAt: "2026-09-08T10:01:00Z" });
        f.store = new PostgresFoldStore(counted, encryptionKey);
        sent.length = 0;
        await f.runAt("2026-09-08T10:02:00Z");
        expect(await derived(f.id)).toEqual({ ...before, issues: before.issues.map((issue, index) => index === 0 ? { ...issue, title: "Retitled" } : issue) });
        const facts = sent.filter(({ query }) => query.includes("repository_reconciliation_evidence_facts"));
        expect(facts.filter(({ query }) => query.includes("raw_diff")).map(({ query, parameters }) => [/^\s*insert/.test(query), JSON.stringify(parameters).match(/subject_key[^,]*/g)?.length]))
          .toEqual([[true, 2]]);
        passes.push(sent.length);
      }
      expect(passes[1]).toBe(passes[0]);
    } finally {
      await counted.end();
    }
  });

  it("enqueues a genuine issue delivery but nothing for a PR-carrying issue envelope", async () => {
    const f = await fixture();
    // A full PR-carrying issues-event payload parses to no delivery at all, so
    // nothing reaches the reconciliation queue. The envelope's id is the issue
    // surface's, which would poison the evidence delete-key as an ISSUE row;
    // the true PULL_REQUEST row arrives from PR lifecycle events instead.
    const prEnvelope = parseGitHubWebhookDeliveryDetailed("issues", `pr-envelope-${f.id}`, {
      action: "edited",
      repository: { id: f.githubRepositoryId, full_name: `octo/repo-${f.githubRepositoryId}` },
      issue: { id: 5_393_690_180, number: 263, state: "open", updated_at: "2026-09-08T10:00:00Z",
        title: "PR title", body: null, html_url: "https://github.com/octo/repo/pull/263",
        pull_request: { url: `https://api.github.com/repos/octo/repo-${f.githubRepositoryId}/pulls/263` } },
    });
    if (prEnvelope.status === "ok") await f.store.enqueueWebhookReconciliation(f.id, prEnvelope.delivery);
    expect(await f.store.getDirtyReconciliationSubjects(f.id)).toEqual([]);
    // The fixture's genuine-issue delivery still enqueues.
    await f.dirty("ISSUE", f.issues[0]!);
    expect(await f.store.getDirtyReconciliationSubjects(f.id)).toEqual([
      { kind: "ISSUE", id: f.issues[0]!.id, number: f.issues[0]!.number, generation: expect.any(String) },
    ]);
  });

  // Mutants: DISCARD_IGNORING_GENERATION.
  it("discards a dirty subject only at its generation and lets a fresh generation re-enqueue", async () => {
    const f = await fixture();
    await f.dirty("ISSUE", f.issues[0]!);
    const [subject] = await f.store.getDirtyReconciliationSubjects(f.id);
    await f.store.discardDirtyReconciliationSubject({ repositoryId: f.id, kind: subject!.kind, githubSubjectId: subject!.id, generation: subject!.generation });
    expect(await f.store.getDirtyReconciliationSubjects(f.id)).toEqual([]);
    await f.dirty("ISSUE", f.issues[0]!);
    const [fresh] = await f.store.getDirtyReconciliationSubjects(f.id);
    expect(fresh).toMatchObject({ kind: "ISSUE", id: subject!.id, number: subject!.number });
    expect(BigInt(fresh!.generation)).toBeGreaterThan(BigInt(subject!.generation));
    // A stale generation must not delete a row a webhook re-enqueued meanwhile.
    await f.store.discardDirtyReconciliationSubject({ repositoryId: f.id, kind: subject!.kind, githubSubjectId: subject!.id, generation: subject!.generation });
    expect(await f.store.getDirtyReconciliationSubjects(f.id)).toEqual([fresh]);
    await f.store.discardDirtyReconciliationSubject({ repositoryId: f.id, kind: fresh!.kind, githubSubjectId: fresh!.id, generation: fresh!.generation });
    expect(await f.store.getDirtyReconciliationSubjects(f.id)).toEqual([]);
  });
});

async function fixture() {
  const sponsorGitHubId = externalId++;
  const contributorGitHubId = externalId++;
  const githubRepositoryId = externalId++;
  const [sponsor] = await sql`insert into users (github_user_id, github_login, encrypted_oauth_token)
    values (${sponsorGitHubId}, ${`sponsor-${sponsorGitHubId}`}, ${Buffer.from(encryptToken("test-token", encryptionKey, credentialBinding.userOAuthToken(sponsorGitHubId)), "utf8")}) returning id, github_login`;
  const [repository] = await sql`insert into registered_repositories
    (github_repository_id, owner_name, sponsor_id, visibility, github_webhook_id, difficulty_scheme, created_at)
    values (${githubRepositoryId}, ${`octo/repo-${githubRepositoryId}`}, ${sponsor.id}, 'PUBLIC', ${externalId++},
      ${sql.json(validDifficultyScheme())}, '2026-01-01T00:00:00Z') returning id`;
  const issues = [1, 2, 3].map((number): GitHubIssue => {
    const id = externalId++;
    const label = number === 3 ? "future" : "M";
    const pr: GitHubPullRequest = { id: externalId++, number: number + 10, title: `PR ${number}`, body: "body",
      url: "https://github.com/octo/repo/pull/11", state: "MERGED", mergedAt: "2026-09-01T12:00:00Z",
      mergeCommitOid: id.toString(16).padStart(40, "0"), finalCommitAt: "2026-09-01T10:00:00Z",
      authorLogin: "contributor", authorGitHubUserId: contributorGitHubId,
      repositoryGitHubId: githubRepositoryId, repositoryNameWithOwner: `octo/repo-${githubRepositoryId}` };
    return { id, number, title: `Issue ${number}`, body: "body", url: "https://github.com/octo/repo/issues/1",
      state: number === 3 ? "OPEN" : "CLOSED", stateReason: number === 3 ? null : "COMPLETED", createdAt: "2026-09-01T07:00:00Z",
      updatedAt: number === 1 ? "2026-09-08T09:59:30Z" : "2026-09-01T12:00:00Z",
      closedAt: number === 3 ? null : "2026-09-01T12:00:00Z", authorLogin: sponsor.github_login,
      authorGitHubUserId: sponsorGitHubId, labels: [label], claimAssigneeGitHubLogin: null,
      claimAssigneeGitHubUserId: null,
      history: [{ kind: "LABELED", id: `opening-${id}`, actorLogin: sponsor.github_login,
        actorGitHubUserId: sponsorGitHubId, createdAt: "2026-09-01T08:00:00Z", label }],
      comments: [], closingPullRequests: number === 3 ? [] : [pr] };
  });
  const f = { id: String(repository.id), githubRepositoryId, contributorGitHubId, issues,
    store: new PostgresFoldStore(sql, encryptionKey), clock: start, failure: "", diff: "initial diff",
    reviews: [] as GitHubPullRequestReview[], references: [] as GitHubIssueReference[],
    scans: [] as Array<string | undefined>, issueReads: [] as number[], reverseReads: [] as number[],
    reviewReads: [] as number[], diffReads: [] as number[],
    failedPageCursors: [] as Array<string | null>,
    measuredIssueCost: null as number | null, measuredReviewCost: null as number | null,
    afterList: async () => {},
    async dirty(kind: "ISSUE" | "PULL_REQUEST", subject: GitHubSubject) {
      await f.store.enqueueWebhookReconciliation(f.id, { deliveryId: `event-${f.id}`, executionId: `event-${f.id}`, event: kind === "ISSUE" ? "issues" : "pull_request_review",
        action: kind === "ISSUE" ? "edited" : "dismissed", repositoryGitHubId: githubRepositoryId,
        repositoryFullName: `octo/repo-${githubRepositoryId}`, subject: { kind, id: subject.id, number: subject.number } });
    },
    run: (options?: Parameters<typeof reconcileRepository>[2]) => reconcileRepository({ store: f.store, github, now: () => f.clock, onBudgetChange: () => {} }, f.id, options),
    runAt: (clock: string, options?: Parameters<typeof reconcileRepository>[2]) => { f.clock = new Date(clock); return f.run(options); },
    runAsSponsor: () => reconcileRepositoryAsSponsor(f.store, f.id, () => github),
  };
  const github: ReconciliationGateway = {
    getRepositoryById: async () => ({ id: githubRepositoryId, owner: "octo", name: `repo-${githubRepositoryId}`,
      fullName: `octo/repo-${githubRepositoryId}`, visibility: "PUBLIC", url: "https://github.com/octo/repo", canAdminister: true, ownerType: "USER" }),
    listIssues: async (reference, options) => {
      f.scans.push(options?.since);
      if (f.failure === "issue page two") {
        const paginated = new GitHubGateway({ accessToken: "test-token", fetch: async (_input, init) => {
          const { variables } = JSON.parse(String(init?.body));
          f.failedPageCursors.push(variables.cursor);
          if (variables.cursor !== null) throw new Error("second issue page failed");
          const issue = f.issues[0]!;
          const pageInfo = { hasNextPage: false, endCursor: null };
          return Response.json({ data: { repository: { issues: {
            nodes: [{ ...issue, databaseId: issue.id, author: { login: issue.authorLogin, databaseId: issue.authorGitHubUserId },
              labels: { nodes: issue.labels.map((name) => ({ name })), pageInfo }, assignees: { nodes: [] },
              timelineItems: { nodes: [], pageInfo }, closedByPullRequestsReferences: { nodes: [], pageInfo } }],
            pageInfo: { hasNextPage: true, endCursor: "page-two" },
          } } } });
        } });
        return paginated.listIssues(reference, options);
      }
      const issues = structuredClone(f.issues.filter((issue) => options?.since === undefined || Date.parse(issue.updatedAt) >= Date.parse(options.since)));
      await f.afterList();
      if (f.measuredIssueCost !== null) recordGraphqlResponseCost({ cost: f.measuredIssueCost });
      return issues;
    },
    listOpenIssueIds: async () => f.issues.filter(({ state }) => state === "OPEN").map(({ id }) => id),
    getIssue: async (_reference, subject) => {
      f.issueReads.push(subject.number);
      return structuredClone(f.issues.find(({ id }) => id === subject.id) ?? null);
    },
    getPullRequestClosingIssues: async (_reference, subject) => { f.reverseReads.push(subject.number); return structuredClone(f.references); },
    getPullRequestReviews: async (_reference, number) => {
      f.reviewReads.push(number);
      if (f.failure === "PR evidence") throw new Error("PR evidence failed");
      if (f.measuredReviewCost !== null) recordGraphqlResponseCost({ cost: f.measuredReviewCost });
      return structuredClone(f.reviews);
    },
    getPullRequestDiff: async (_reference, number) => { f.diffReads.push(number); return f.diff; },
  };
  return f;
}

function closuresOf(repositoryId: string, issueId: number) {
  return sql`select unwritable_closures.kind::text from unwritable_closures join issues on issues.id = unwritable_closures.issue_id
    where issues.repository_id = ${repositoryId} and issues.github_issue_id = ${issueId}`;
}

async function runCosts(results: Awaited<ReturnType<typeof reconcileRepository>>[]) {
  const costs = [];
  for (const result of results) {
    if (result.skipped) throw new Error("Expected a completed test fold.");
    const [row] = await sql<{ cost: number }[]>`select graphql_cost::int as cost from reconciliation_runs where id = ${result.runId}`;
    costs.push(row!.cost);
  }
  return costs;
}

async function derived(repositoryId: string) {
  const issues = await sql`select github_issue_id, title, body from issues where repository_id = ${repositoryId} order by issue_number`;
  const pullRequests = await sql`select github_pull_request_id, proof_sha256, author_id from pull_requests where repository_id = ${repositoryId} order by pull_request_number`;
  return { issues, pullRequests };
}
