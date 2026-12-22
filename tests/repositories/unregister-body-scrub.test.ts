import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Sql } from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { runMigrations } from "../../scripts/migrate";
import { materializeRepositoryFixture } from "../support/materialized-repository";
import { startPostgresContainer } from "../support/postgres-container";
import { finishedUnblocked, holding, lockWaiters } from "../support/team-fixtures";
import { closeSql, getSql } from "@/lib/db/client";
import { PostgresRepositoryStore } from "@/lib/repositories/postgres-store";
import { RepositoryCoordinator } from "@/lib/fold/repository-coordination";
import {
  CACHED_COMMENT_BODY_PLACEHOLDER,
  narrowCachedIssueBodies,
  RECONCILIATION_EVIDENCE_FORMAT,
} from "@/lib/fold/reconciliation-evidence";

let container: StartedTestContainer | undefined;
let sql: Sql;
let store: PostgresRepositoryStore;
const originalDatabaseUrl = process.env.OVERFLOW_DATABASE_URL;
const tokenEncryptionKey = Buffer.alloc(32, 41).toString("base64url");
let externalId = 9_840_000;

const SCRUBBED_ISSUE_BODY = "Cached issue body the unregistration must scrub";
const SCRUBBED_PULL_REQUEST_BODY = "Cached pull request body the unregistration must scrub";
const SCRUBBED_COMMENT_BODY = "Cached comment body the unregistration must scrub";
// The cached reviews and raw diff are settlement evidence the unregistration
// must carry through untouched, so the fixture makes them distinctive.
const RAW_DIFF = "diff --git a/scrub b/scrub\n+bytes the unregistration must never touch\n";
const REVIEWS = [{
  id: 7_401,
  state: "APPROVED" as const,
  submittedAt: "2026-09-01T09:30:00.000Z",
  dismissal: null,
}];

beforeAll(async () => {
  const started = await startPostgresContainer({
    database: "unregister_scrub_test",
    user: "unregister_scrub_test",
    password: "unregister_scrub_test",
  });
  container = started.container;
  process.env.OVERFLOW_DATABASE_URL = started.databaseUrl;
  sql = getSql();
  await runMigrations();
  store = new PostgresRepositoryStore(sql, tokenEncryptionKey);
});

afterAll(async () => {
  await closeSql();
  await container?.stop();
  if (originalDatabaseUrl === undefined) {
    delete process.env.OVERFLOW_DATABASE_URL;
  } else {
    process.env.OVERFLOW_DATABASE_URL = originalDatabaseUrl;
  }
});

describe("scrubbing free text when a repository is unregistered", () => {
  it("nulls the materialized issue and pull request bodies and the done-when statement while keeping every row", async () => {
    const repository = await registeredRepository();
    await materializedRows(repository.repositoryId);
    expect(await sql`update issues set done_when = 'Done when the suite passes.' where repository_id = ${repository.repositoryId} returning id`)
      .toHaveLength(1);

    await expect(store.unregisterRepository(registrationOf(repository))).resolves.toMatchObject({
      kind: "UNREGISTERED",
    });
    expect(await issueBodies(repository.repositoryId)).toEqual([{ body: null }]);
    expect(await sql`select done_when from issues where repository_id = ${repository.repositoryId}`).toEqual([{ done_when: null }]);
    expect(await pullRequestBodies(repository.repositoryId)).toEqual([{ body: null }]);
    expect(await rowCount("issues", repository.repositoryId)).toBe(1);
    expect(await rowCount("pull_requests", repository.repositoryId)).toBe(1);
  });

  it("keeps the done-when statement off an unregistered repository's issues when a pass that started before the unregistration publishes after it", async () => {
    const fixture = await materializeRepositoryFixture(sql);
    const [registration] = await sql<{ owner_name: string; sponsor_id: string }[]>`
      select owner_name, sponsor_id from registered_repositories where id = ${fixture.repositoryId}
    `;
    const [fresh, cached, older] = fixture.fold.issues;
    const inserted = { ...older!, githubIssueId: older!.githubIssueId + 900_000_000, number: 99,
      doneWhen: { text: "Done when inserted", commentId: "c2" } };
    fixture.fold.issues = [{ ...fresh!, updatedAt: "2026-09-08T11:00:00Z", doneWhen: { text: "Done when fresh", commentId: "c1" } },
      cached!, { ...older!, updatedAt: "2026-08-01T00:00:00Z", doneWhen: { text: "Done when older", commentId: "c3" } }, inserted];
    const publication = RepositoryCoordinator.prototype.withRepositoryPublication;
    // The sponsor unregisters on another connection at the last moment the race allows: the pass has read
    // its issues and entered the publisher, which has not yet locked the registration row.
    const interleaved = vi.spyOn(RepositoryCoordinator.prototype, "withRepositoryPublication").mockImplementationOnce(
      async function (this: RepositoryCoordinator, ...args: Parameters<typeof publication>) {
        await expect(store.unregisterRepository(registrationOf({ ownerName: registration!.owner_name, sponsorId: registration!.sponsor_id })))
          .resolves.toMatchObject({ kind: "UNREGISTERED" });
        // However a statement came to be stored, neither a cached pass nor a read older than the stored view keeps it.
        await sql`update issues set done_when = 'Done when stored' where github_issue_id in ${sql([cached!.githubIssueId, older!.githubIssueId])}`;
        return publication.apply(this, args);
      } as typeof publication);
    try {
      await fixture.store.withRepositoryReconciliation(fixture.repositoryId, async () => fixture.store.materialize({
        repositoryId: fixture.repositoryId, runId: await fixture.store.beginRun(fixture.repositoryId), fold: fixture.fold }));
      expect(interleaved).toHaveBeenCalledOnce();
    } finally {
      interleaved.mockRestore();
    }
    expect(await sql`
      select issues.github_issue_id::text as id, issues.done_when, repositories.active from issues
      join registered_repositories repositories on repositories.id = issues.repository_id
      where issues.repository_id = ${fixture.repositoryId} order by issues.github_issue_id
    `).toEqual(fixture.fold.issues.map((issue) => ({ id: String(issue.githubIssueId), done_when: null, active: false })));
  });

  // The first is held open after its repository lock: a publication on the overrides table, an unregistration on an issue row.
  it.each([
    ["publication", (tx: Sql) => tx`lock table settlement_override_requests in access exclusive mode`],
    ["unregistration", (tx: Sql) => tx`select id from issues for update`],
  ] as const)("keeps the done-when statement off when an unregistration and a publication overlap, the %s first", async (first, hold) => {
    const { repositoryId, store: folds, fold } = await materializeRepositoryFixture(sql);
    const [registration] = await sql<{ ownerName: string; sponsorId: string }[]>`
      select owner_name as "ownerName", sponsor_id as "sponsorId" from registered_repositories where id = ${repositoryId}`;
    const runId = await folds.beginRun(repositoryId);
    const race = [() => folds.materialize({ repositoryId, runId,
      fold: { ...fold, issues: fold.issues.map((issue) => ({ ...issue, doneWhen: { text: "Done when raced", commentId: "c1" } })) } }),
    () => store.unregisterRepository(registrationOf(registration!))];
    if (first === "unregistration") race.reverse();
    const finished = await folds.withRepositoryReconciliation(repositoryId, async () => {
      const release = await holding(sql, hold);
      const holder = race[0]!();
      await lockWaiters(sql, 1, () => false);
      const second = race[1]!();
      const early = await finishedUnblocked(sql, second);
      await release();
      await Promise.all([holder, second]);
      return early;
    });
    expect(finished).toBe(false);
    expect(await sql`select distinct issues.done_when, repositories.active from issues
      join registered_repositories repositories on repositories.id = issues.repository_id where repository_id = ${repositoryId}`)
      .toEqual([{ done_when: null, active: false }]);
  });

  it("narrows the evidence cache in place: comment bodies become the placeholder, issue bodies vanish, the diff stays byte-identical", async () => {
    const repository = await registeredRepository();
    const before = await seedWideEvidenceCache(repository.repositoryId);

    await store.unregisterRepository(registrationOf(repository));

    const after = await evidenceCache(repository.repositoryId);
    const [cachedIssue] = after.issues;
    // The scrub leaves exactly the narrowing: every other cached field — ids,
    // logins, timestamps, history, the diff and reviews — passes through
    // unchanged.
    expect(after.issues).toEqual(narrowCachedIssueBodies(before.issues));
    // The issue's and its nested pull request's own bodies are gone outright,
    // while every nonblank comment body is the placeholder and the blank one
    // stays blank.
    expect(Object.hasOwn(cachedIssue!, "body")).toBe(false);
    expect(Object.hasOwn(cachedIssue!.closingPullRequests[0]!, "body")).toBe(false);
    expect(cachedIssue!.comments.map(({ body }) => body)).toEqual([
      CACHED_COMMENT_BODY_PLACEHOLDER, "",
    ]);
    // The cached reviews and raw diff pass through byte for byte.
    expect(after.pullRequestsRaw).toBe(before.pullRequestsRaw);
  });

  it.each(["PENDING", "RUNNING"] as const)(
    "leaves the evidence cache untouched while a %s job could still fold the repository",
    async (state) => {
      const repository = await registeredRepository();
      await materializedRows(repository.repositoryId);
      const before = await seedWideEvidenceCache(repository.repositoryId);
      await insertReconciliationJob(repository.repositoryId, state);

      await store.unregisterRepository(registrationOf(repository));

      const after = await evidenceCache(repository.repositoryId);
      expect(after.issuesRaw).toBe(before.issuesRaw);
      expect(after.pullRequestsRaw).toBe(before.pullRequestsRaw);
      // The body columns carry no reader, so they are scrubbed regardless.
      expect(await issueBodies(repository.repositoryId)).toEqual([{ body: null }]);
      expect(await pullRequestBodies(repository.repositoryId)).toEqual([{ body: null }]);
      // The job is neither cancelled nor deleted.
      expect(await rowCount("repository_reconciliation_jobs", repository.repositoryId)).toBe(1);
    },
  );

  it("leaves the evidence cache untouched while a fresh merge is inside the settlement evidence window", async () => {
    const repository = await registeredRepository();
    await materializedRows(repository.repositoryId, {
      mergedAt: new Date(Date.now() - 5 * 60 * 1000),
    });
    const before = await seedWideEvidenceCache(repository.repositoryId);

    await store.unregisterRepository(registrationOf(repository));

    const after = await evidenceCache(repository.repositoryId);
    expect(after.issuesRaw).toBe(before.issuesRaw);
    expect(after.pullRequestsRaw).toBe(before.pullRequestsRaw);
  });

  it("scrubs the evidence cache once the fresh merge already carries its settlement", async () => {
    const repository = await registeredRepository();
    const { issueId, pullRequestId } = await materializedRows(repository.repositoryId, {
      mergedAt: new Date(Date.now() - 5 * 60 * 1000),
    });
    await insertSettlement(repository.repositoryId, pullRequestId, issueId);
    const before = await seedWideEvidenceCache(repository.repositoryId);

    await store.unregisterRepository(registrationOf(repository));

    const after = await evidenceCache(repository.repositoryId);
    const [cachedIssue] = after.issues;
    expect(after.issues).toEqual(narrowCachedIssueBodies(before.issues));
    expect(Object.hasOwn(cachedIssue!, "body")).toBe(false);
    expect(cachedIssue!.comments.map(({ body }) => body)).toEqual([
      CACHED_COMMENT_BODY_PLACEHOLDER, "",
    ]);
  });
});

function registrationOf(repository: { ownerName: string; sponsorId: string }): {
  ownerName: string;
  sponsorId: string;
  provider: "github";
} {
  return { ownerName: repository.ownerName, sponsorId: repository.sponsorId, provider: "github" };
}

async function registeredRepository(): Promise<{ repositoryId: string; ownerName: string; sponsorId: string }> {
  const githubUserId = externalId++;
  const [user] = await sql<{ id: string }[]>`
    insert into users (github_user_id, github_login)
    values (${githubUserId}, ${`scrub-sponsor-${githubUserId}`})
    returning id
  `;
  const githubRepositoryId = externalId++;
  const ownerName = `scrub/repo-${githubRepositoryId}`;
  const [repository] = await sql<{ id: string }[]>`
    insert into registered_repositories (
      github_repository_id, owner_name, sponsor_id, visibility, github_webhook_id, difficulty_scheme
    )
    values (
      ${githubRepositoryId}, ${ownerName}, ${user!.id}, ${"PUBLIC"}, ${externalId++},
      ${sql.json(difficultyScheme())}::jsonb
    )
    returning id
  `;
  return { repositoryId: repository!.id, ownerName, sponsorId: user!.id };
}

async function materializedRows(
  repositoryId: string,
  overrides: { mergedAt?: Date | null } = {},
): Promise<{ issueId: string; pullRequestId: string }> {
  const mergedAt = overrides.mergedAt === undefined ? "2026-09-01T12:00:00.000Z" : overrides.mergedAt;
  const [issue] = await sql<{ id: string }[]>`
    insert into issues (
      github_issue_id, repository_id, issue_number, title, body, url, state,
      opening_label, opening_comparison_points, opening_reserve_points
    )
    values (
      ${externalId++}, ${repositoryId}, 1, 'Issue title',
      'Issue body text the unregistration must scrub',
      ${`https://github.com/scrub/issues/${externalId}`}, ${"CLOSED"}, ${"M"}, 5, 5
    )
    returning id
  `;
  const [pullRequest] = await sql<{ id: string }[]>`
    insert into pull_requests (
      github_pull_request_id, repository_id, issue_id, pull_request_number, url, title, body,
      state, merged_at
    )
    values (
      ${externalId++}, ${repositoryId}, ${issue!.id}, 11,
      ${`https://github.com/scrub/pull/${externalId}`}, 'Pull request title',
      'Pull request body text the unregistration must scrub', ${"MERGED"}, ${mergedAt}
    )
    returning id
  `;
  return { issueId: issue!.id, pullRequestId: pullRequest!.id };
}

/**
 * A legacy (pre-narrowing) evidence cache: wide bodies, a review and a raw
 * diff, seeded straight into the facts storage the cache now holds.
 */
async function seedWideEvidenceCache(
  repositoryId: string,
): Promise<{
  issues: Array<{ body?: string; comments: Array<{ body: string }>; closingPullRequests: Array<Record<string, unknown>> }>;
  issuesRaw: string;
  pullRequestsRaw: string;
}> {
  const issues = [{
    id: externalId,
    number: 1,
    title: "Cached issue",
    body: SCRUBBED_ISSUE_BODY,
    url: `https://github.com/scrub/issues/${externalId}`,
    state: "CLOSED",
    stateReason: "COMPLETED",
    createdAt: "2026-08-30T09:00:00.000Z",
    closedAt: "2026-09-01T12:05:00.000Z",
    updatedAt: "2026-09-01T12:05:00.000Z",
    authorLogin: null,
    authorGitHubUserId: null,
    labels: ["M"],
    claimAssigneeGitHubLogin: null,
    claimAssigneeGitHubUserId: null,
    history: [],
    comments: [
      {
        id: `comment-${externalId}`,
        databaseId: externalId,
        authorLogin: null,
        authorGitHubUserId: null,
        body: SCRUBBED_COMMENT_BODY,
        createdAt: "2026-09-01T11:30:00.000Z",
        lastEditedAt: null,
      },
      {
        id: `comment-blank-${externalId}`,
        databaseId: externalId + 1,
        authorLogin: null,
        authorGitHubUserId: null,
        body: "   \n\t ",
        createdAt: "2026-09-01T11:40:00.000Z",
        lastEditedAt: null,
      },
    ],
    closingPullRequests: [{
      id: externalId + 2,
      number: 11,
      title: "Cached pull request",
      body: SCRUBBED_PULL_REQUEST_BODY,
      url: `https://github.com/scrub/pull/11`,
      state: "MERGED",
      mergedAt: "2026-09-01T12:00:00.000Z",
      mergeCommitOid: "c".repeat(40),
      finalCommitAt: "2026-09-01T10:00:00.000Z",
      authorLogin: null,
      authorGitHubUserId: null,
      repositoryGitHubId: externalId - 1,
      repositoryNameWithOwner: "scrub/example",
    }],
  }];
  const pullRequests = [{ id: externalId + 2, reviews: REVIEWS, rawDiff: RAW_DIFF }];
  await sql`
    insert into repository_reconciliation_evidence
      (repository_id, version, format_version, checkpoint, last_full_pass_at)
    values (${repositoryId}, 1, ${RECONCILIATION_EVIDENCE_FORMAT}, now(), now())
  `;
  await sql`
    insert into repository_reconciliation_evidence_facts (repository_id, kind, subject_key, payload)
    values
      (${repositoryId}, 'issue', ${String(issues[0]!.id)}, ${sql.json(issues[0])}::jsonb),
      (${repositoryId}, 'pull_request', ${String(pullRequests[0]!.id)}, ${sql.json(pullRequests[0])}::jsonb)
  `;
  // jsonb canonicalises key order, so byte-identity is judged on the stored
  // text read back from the database, not on the fixture's own JSON.
  const [stored] = await sql<{ issues_raw: string; pull_requests_raw: string }[]>`
    select
      (select payload::text from repository_reconciliation_evidence_facts
        where repository_id = ${repositoryId} and kind = 'issue') as issues_raw,
      (select payload::text from repository_reconciliation_evidence_facts
        where repository_id = ${repositoryId} and kind = 'pull_request') as pull_requests_raw
  `;
  return { issues, issuesRaw: stored!.issues_raw, pullRequestsRaw: stored!.pull_requests_raw };
}

async function evidenceCache(
  repositoryId: string,
): Promise<{
  issues: Array<{ body?: string; comments: Array<{ body: string }>; closingPullRequests: Array<Record<string, unknown>> }>;
  pullRequests: Array<unknown>;
  issuesRaw: string;
  pullRequestsRaw: string;
}> {
  const [row] = await sql<{
    issues: { body?: string; comments: Array<{ body: string }>; closingPullRequests: Array<Record<string, unknown>> } | null;
    pull_requests: unknown;
    issues_raw: string | null;
    pull_requests_raw: string | null;
  }[]>`
    select
      (select payload from repository_reconciliation_evidence_facts
        where repository_id = ${repositoryId} and kind = 'issue') as issues,
      (select payload from repository_reconciliation_evidence_facts
        where repository_id = ${repositoryId} and kind = 'pull_request') as pull_requests,
      (select payload::text from repository_reconciliation_evidence_facts
        where repository_id = ${repositoryId} and kind = 'issue') as issues_raw,
      (select payload::text from repository_reconciliation_evidence_facts
        where repository_id = ${repositoryId} and kind = 'pull_request') as pull_requests_raw
  `;
  // The subselects always produce exactly one row; nulls mean the seeded facts
  // did not survive whatever this test just did to the repository.
  if (row === undefined || row.issues_raw === null || row.pull_requests_raw === null) {
    throw new Error("The evidence cache rows did not survive the unregistration.");
  }
  // One issue fact and one pull-request fact are seeded; surface the issue
  // payload as the single-element array the assertions were written against.
  return {
    issues: [row.issues!],
    pullRequests: [row.pull_requests],
    issuesRaw: row.issues_raw,
    pullRequestsRaw: row.pull_requests_raw,
  };
}

async function insertReconciliationJob(repositoryId: string, state: "PENDING" | "RUNNING"): Promise<void> {
  if (state === "RUNNING") {
    // An expired lease leaves the job in the state the runner reclaims and
    // executes, which is the pending shape this test pins.
    await sql`
      insert into repository_reconciliation_jobs
        (repository_id, reason, state, lease_token, lease_duration_ms, lease_expires_at)
      values (${repositoryId}, ${"WEBHOOK"}, ${"RUNNING"}, gen_random_uuid(), 20000, now() - interval '1 minute')
    `;
    return;
  }
  await sql`
    insert into repository_reconciliation_jobs (repository_id, reason)
    values (${repositoryId}, ${"WEBHOOK"})
  `;
}

async function insertSettlement(
  repositoryId: string,
  pullRequestId: string,
  issueId: string,
): Promise<void> {
  const [creditor] = await sql<{ id: string }[]>`
    insert into users (github_user_id, github_login)
    values (${externalId++}, ${`scrub-creditor-${externalId}`})
    returning id
  `;
  const [debtor] = await sql<{ id: string }[]>`
    insert into users (github_user_id, github_login)
    values (${externalId++}, ${`scrub-debtor-${externalId}`})
    returning id
  `;
  // The settlement's issue link goes through pull_request_issues, which carries
  // the repository id, so the settlement's composite foreign key reads the link
  // table, not the issue column on the pull request.
  await sql`
    insert into pull_request_issues (pull_request_id, issue_id, repository_id)
    values (${pullRequestId}, ${issueId}, ${repositoryId})
  `;
  await sql`
    insert into settlements (
      pull_request_id, issue_id, creditor_id, debtor_id, opening_comparison_points,
      settled_points, review_rounds, credits, proof_sha256, status
    )
    values (
      ${pullRequestId}, ${issueId}, ${creditor!.id}, ${debtor!.id}, 5, 6, 1, 5,
      ${createHash("sha256").update(String(externalId)).digest("hex")}, ${"SETTLED"}
    )
  `;
}

async function issueBodies(repositoryId: string): Promise<Array<{ body: string | null }>> {
  return await sql<{ body: string | null }[]>`
    select body from issues where repository_id = ${repositoryId} order by issue_number
  `;
}

async function pullRequestBodies(repositoryId: string): Promise<Array<{ body: string | null }>> {
  return await sql<{ body: string | null }[]>`
    select body from pull_requests where repository_id = ${repositoryId} order by pull_request_number
  `;
}

async function rowCount(table: string, repositoryId: string): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    select count(*)::int as count from ${sql(table)} where repository_id = ${repositoryId}
  `;
  return row!.count;
}

function difficultyScheme() {
  return {
    openingName: "Size",
    actualName: "Delivered",
    openingLabels: [{ label: "M", comparisonPoints: 5, reservePoints: 5 }],
    actualLabels: Array.from({ length: 10 }, (_, index) => ({
      label: `delivered/${index + 1}`,
      points: index + 1,
    })),
  };
}
