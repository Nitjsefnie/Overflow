import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Sql } from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { runMigrations } from "../../scripts/migrate";
import { startPostgresContainer } from "../support/postgres-container";
import { closeSql, getSql } from "@/lib/db/client";
import { PostgresFoldStore } from "@/lib/fold/postgres-store";
import type { ClaimedReconciliationJob } from "@/lib/fold/reconciliation-jobs";
import { reconcileRepository, type ReconciliationGateway } from "@/lib/fold/reconcile";
import type { GitHubIssue, GitHubPullRequest, GitHubPullRequestReview } from "@/lib/github/types";
import { PostgresSettlementOverrideStore } from "@/lib/overrides/postgres-store";
import { credentialBinding, encryptToken } from "@/lib/security/token-cipher";
import { verifiedRepositoryAt } from "../support/verified-repository";

let container: StartedTestContainer | undefined;
let sql: Sql;
const originalDatabaseUrl = process.env.OVERFLOW_DATABASE_URL;
const tokenEncryptionKey = Buffer.alloc(32, 21).toString("base64url");

const repositoryGitHubId = 8_300_001;
const repositoryOwnerName = "example/overrides";
const selfWorkGitHubId = 8_300_003;
const selfWorkOwnerName = "example/self-work";
const sponsorLogin = "override-sponsor";
const contributorLogin = "override-contributor";
const disputedIssueId = 8_100_001;
const disputedPullRequestId = 8_100_002;
const declinedIssueId = 8_100_003;
const declinedPullRequestId = 8_100_004;
const selfWorkSponsorLogin = "override-self-sponsor";
const correctedCalibrationIssueId = 8_100_005;
const correctedCalibrationPullRequestId = 8_100_006;
const uncorrectedCalibrationIssueId = 8_100_007;
const uncorrectedCalibrationPullRequestId = 8_100_008;
const queueConvergenceRepositoryGitHubId = 8_300_005;
const queueConvergenceOwnerName = "example/queue-convergence";
const queueConvergenceIssueId = 8_100_009;
const queueConvergencePullRequestId = 8_100_010;
const queueConvergenceSelfWorkRepositoryGitHubId = 8_300_007;
const queueConvergenceSelfWorkOwnerName = "example/queue-convergence-self-work";
const queueConvergenceSelfWorkIssueId = 8_100_011;
const queueConvergenceSelfWorkPullRequestId = 8_100_012;

beforeAll(async () => {
  const started = await startPostgresContainer({
    database: "overflow_override_fold_test",
    user: "overflow_override_fold_test",
    password: "overflow_override_fold_test",
  });
  container = started.container;
  process.env.OVERFLOW_DATABASE_URL = started.databaseUrl;
  sql = getSql();
  await runMigrations();
});

beforeEach(async () => {
  await sql`truncate users cascade`;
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

describe("a granted settlement override survives reconciliation", () => {
  let sponsorId: string;
  let contributorId: string;
  let moderatorId: string;
  let repositoryId: string;
  let store: PostgresFoldStore;
  let github: ReconciliationGateway;

  beforeEach(async () => {
    sponsorId = await insertUser(sponsorLogin, 1001);
    contributorId = await insertUser(contributorLogin, 2001);
    moderatorId = await insertUser("override-moderator", 3001);
    await giveAccessToken(sponsorId);
    repositoryId = await insertRepository(sponsorId, {
      githubRepositoryId: repositoryGitHubId,
      ownerName: repositoryOwnerName,
      githubWebhookId: 8_300_002,
    });
    store = new PostgresFoldStore(sql, tokenEncryptionKey);
    github = gateway();

    await reconcileRepository({ store, github }, repositoryId);
  });

  it("imports a repository whose forge reports another repository's issue and pull request numbers, and leaves the other alone", async () => {
    const stored = async (id: string) => [await sql`select * from issues where repository_id = ${id} order by id`,
      await sql`select * from pull_requests where repository_id = ${id} order by id`];
    const original = await stored(repositoryId);
    expect(original.map((rows) => rows.length)).toEqual([2, 2]);
    const other = await insertRepository(sponsorId, { githubRepositoryId: 8_300_009, ownerName: "example/other", githubWebhookId: 8_300_010 });
    const listIssues: ReconciliationGateway["listIssues"] = async (...args) => (await github.listIssues(...args)).map((issue) => ({ ...issue,
      closingPullRequests: issue.closingPullRequests.map((pull) => ({ ...pull, repositoryGitHubId: 8_300_009, repositoryNameWithOwner: "example/other" })) }));
    await reconcileRepository({ store, github: { ...github, getRepositoryById: verifiedRepositoryAt("example/other"), listIssues } }, other);
    expect((await stored(other)).map((rows) => rows.length)).toEqual([2, 2]);
    expect(await stored(repositoryId)).toEqual(original);
  });

  it("rebuilds the corrected settlement on every reconciliation, with credits recomputed from the rule", async () => {
    // The bookkeeping failed: the rationale comment is missing, so the fold
    // records an unsettled settlement with no credits even though the pull
    // request merged.
    await expect(settlementFacts(disputedIssueId)).resolves.toEqual({
      status: "UNSETTLED",
      settled_points: null,
      review_rounds: 1,
      credits: 0,
      creditor_id: contributorId,
      debtor_id: sponsorId,
    });

    const overrides = new PostgresSettlementOverrideStore(sql);
    const disputed = await settlementIdFor(disputedIssueId);
    const declined = await settlementIdFor(declinedIssueId);
    const disputedRequest = await overrides.createRequest({
      requesterId: contributorId,
      target: { kind: "settlement", settlementId: disputed },
      reason: "The delivered label was applied, but the rationale comment came later.",
    });
    const declinedRequest = await overrides.createRequest({
      requesterId: contributorId,
      target: { kind: "settlement", settlementId: declined },
      reason: "This one should not be corrected.",
    });
    if (disputedRequest.kind !== "ok" || declinedRequest.kind !== "ok") {
      throw new Error("Expected both correction requests to open.");
    }
    await overrides.decideRequest({
      actorId: moderatorId,
      requestId: disputedRequest.value.id,
      decision: "GRANT",
      settledPoints: 6,
      reason: "The merged work matches six delivered points.",
    });
    await overrides.decideRequest({
      actorId: moderatorId,
      requestId: declinedRequest.value.id,
      decision: "DECLINE",
      reason: "The issue was closed without the work being delivered.",
    });

    // Twice, because one reconciliation proves nothing: the fold deletes and
    // rewrites settlement rows from immutable history on every run.
    await reconcileRepository({ store, github }, repositoryId);
    const afterFirstReconciliation = await settlementFacts(disputedIssueId);
    await reconcileRepository({ store, github }, repositoryId);
    const afterSecondReconciliation = await settlementFacts(disputedIssueId);

    expect(afterFirstReconciliation).toEqual({
      status: "SETTLED",
      settled_points: 6,
      review_rounds: 1,
      credits: 5,
      creditor_id: contributorId,
      debtor_id: sponsorId,
    });
    expect(afterSecondReconciliation).toEqual(afterFirstReconciliation);

    // A declined request corrects nothing.
    await expect(settlementFacts(declinedIssueId)).resolves.toMatchObject({
      status: "UNSETTLED",
      settled_points: null,
      credits: 0,
    });

    // The correction reaches the ledger through the ordinary credits view.
    await expect(balanceOf(contributorId)).resolves.toBe(5);
    await expect(balanceOf(sponsorId)).resolves.toBe(-5);

    // The immutable evidence is untouched: the issue still carries no settled
    // label, because GitHub history never gained one.
    await expect(sql`
      select settled_label, settled_points, settled_label_event_id
      from issues where github_issue_id = ${disputedIssueId}
    `).resolves.toEqual([{ settled_label: null, settled_points: null, settled_label_event_id: null }]);

    // The correction itself survives reconciliation too.
    await expect(sql`
      select state::text as state, settled_points
      from settlement_override_requests where id = ${disputedRequest.value.id}
    `).resolves.toEqual([{ state: "GRANTED", settled_points: 6 }]);
  });

  it("applies the most recently granted correction when a settlement is corrected twice", async () => {
    const overrides = new PostgresSettlementOverrideStore(sql);
    const firstRequest = await overrides.createRequest({
      requesterId: contributorId,
      target: { kind: "settlement", settlementId: await settlementIdFor(disputedIssueId) },
      reason: "The rationale comment came later than the delivered label.",
    });
    if (firstRequest.kind !== "ok") {
      throw new Error("Expected the first correction request to open.");
    }
    await overrides.decideRequest({
      actorId: moderatorId,
      requestId: firstRequest.value.id,
      decision: "GRANT",
      settledPoints: 6,
      reason: "The merged work matches six delivered points.",
    });
    await reconcileRepository({ store, github }, repositoryId);

    const reopened = await overrides.createRequest({
      requesterId: contributorId,
      target: { kind: "settlement", settlementId: await settlementIdFor(disputedIssueId) },
      reason: "Six was still too generous.",
    });
    if (reopened.kind !== "ok") {
      throw new Error("Expected a second correction request to open once the first was decided.");
    }
    await overrides.decideRequest({
      actorId: moderatorId,
      requestId: reopened.value.id,
      decision: "GRANT",
      settledPoints: 3,
      reason: "Three points matches the delivered diff.",
    });

    await reconcileRepository({ store, github: gateway() }, repositoryId);

    await expect(settlementFacts(disputedIssueId)).resolves.toMatchObject({
      status: "SETTLED",
      settled_points: 3,
      review_rounds: 1,
      credits: 2,
    });
  });
});

describe("a grant schedules its own materialization through the reconciliation queue", () => {
  it("converges the corrected settlement when the queue is driven the way the worker drives it", async () => {
    const sponsorId = await insertUser("queue-sponsor", 5001);
    const contributorId = await insertUser("queue-contributor", 5002);
    const moderatorId = await insertUser("queue-moderator", 5003);
    await giveAccessToken(sponsorId);
    const repositoryId = await insertRepository(sponsorId, {
      githubRepositoryId: queueConvergenceRepositoryGitHubId,
      ownerName: queueConvergenceOwnerName,
      githubWebhookId: 8_300_006,
    });
    const store = new PostgresFoldStore(sql, tokenEncryptionKey);
    const github = queueConvergenceGateway();

    // The bookkeeping failure the correction answers: no rationale comment, so
    // the fold records an unsettled settlement worth nothing.
    await reconcileRepository({ store, github }, repositoryId);
    await expect(settlementFacts(queueConvergenceIssueId)).resolves.toMatchObject({
      status: "UNSETTLED",
      settled_points: null,
      credits: 0,
    });

    const overrides = new PostgresSettlementOverrideStore(sql);
    const request = await overrides.createRequest({
      requesterId: contributorId,
      target: { kind: "settlement", settlementId: await settlementIdFor(queueConvergenceIssueId) },
      reason: "The delivered work was eight points of difficulty.",
    });
    if (request.kind !== "ok") {
      throw new Error("Expected the correction request to open.");
    }
    await overrides.decideRequest({
      actorId: moderatorId,
      requestId: request.value.id,
      decision: "GRANT",
      settledPoints: 8,
      reason: "The delivered diff carries eight points of work.",
    });

    // The decision itself must not rewrite the settlement row: materialization
    // belongs to the fold, and the fold belongs to the queue.
    await expect(settlementFacts(queueConvergenceIssueId)).resolves.toMatchObject({
      status: "UNSETTLED",
      settled_points: null,
      credits: 0,
    });

    // Claim, fold and complete this test's job exactly as the worker does.
    const processed = await drainQueue(store, [[repositoryId, github]]);
    expect(processed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: "OVERRIDE", repositoryId }),
      ]),
    );

    await expect(settlementFacts(queueConvergenceIssueId)).resolves.toEqual({
      status: "SETTLED",
      settled_points: 8,
      review_rounds: 0,
      credits: 8,
      creditor_id: contributorId,
      debtor_id: sponsorId,
    });
    await expect(sql`
      select state::text as state from settlement_override_requests where id = ${request.value.id}
    `).resolves.toEqual([{ state: "GRANTED" }]);
  });
});

describe("a granted correction to a self-work calibration survives reconciliation", () => {
  it("rebuilds the corrected calibration on every reconciliation without inventing evidence", async () => {
    const selfWorkSponsorId = await insertUser(selfWorkSponsorLogin, 4001);
    const moderatorId = await insertUser("calibration-moderator", 4002);
    await giveAccessToken(selfWorkSponsorId);
    const repositoryId = await insertRepository(selfWorkSponsorId, {
      githubRepositoryId: selfWorkGitHubId,
      ownerName: selfWorkOwnerName,
      githubWebhookId: 8_300_004,
    });
    const store = new PostgresFoldStore(sql, tokenEncryptionKey);
    const github = selfWorkGateway();

    await reconcileOnce(store, github, repositoryId);

    // The sponsor closed their own issues, so the work is calibration rather
    // than a settlement — and with no rationale comment the fold finds no
    // delivered difficulty to calibrate the opening estimate against.
    await expect(calibrationFacts(correctedCalibrationIssueId)).resolves.toEqual({
      user_id: selfWorkSponsorId,
      opening_comparison_points: 5,
      actual_points: null,
      settled_label: null,
      settled_label_event_id: null,
      settled_rationale_comment_id: null,
    });

    const overrides = new PostgresSettlementOverrideStore(sql);
    const request = await overrides.createRequest({
      requesterId: selfWorkSponsorId,
      target: { kind: "calibration", calibrationId: await calibrationIdFor(correctedCalibrationIssueId) },
      reason: "The delivered work was harder than the opening estimate, but the rationale comment never landed.",
    });
    if (request.kind !== "ok") {
      throw new Error("Expected the calibration correction request to open.");
    }
    await overrides.decideRequest({
      actorId: moderatorId,
      requestId: request.value.id,
      decision: "GRANT",
      settledPoints: 8,
      reason: "Eight points matches the delivered diff.",
    });

    // Twice, because one reconciliation proves nothing: the fold rebuilds every
    // calibration from immutable history and materialization rewrites the row.
    const correctingRun = await reconcileOnce(store, github, repositoryId);
    const afterFirstReconciliation = await calibrationFacts(correctedCalibrationIssueId);
    const rebuildingRun = await reconcileOnce(store, github, repositoryId);
    const afterSecondReconciliation = await calibrationFacts(correctedCalibrationIssueId);

    expect(afterFirstReconciliation).toEqual({
      user_id: selfWorkSponsorId,
      opening_comparison_points: 5,
      actual_points: 8,
      // The grant priced the work; it did not claim GitHub recorded a label or
      // the rationale comment that would authorize one.
      settled_label: null,
      settled_label_event_id: null,
      settled_rationale_comment_id: null,
    });
    expect(afterSecondReconciliation).toEqual(afterFirstReconciliation);

    // The recorded reconciliation change and the written row agree: the run
    // that applied the correction records exactly one calibration change, and
    // the run that reads the same history again records none.
    await expect(calibrationChanges(correctingRun)).resolves.toEqual([
      { change_kind: "CHANGE", before_actual_points: null, after_actual_points: "8" },
    ]);
    await expect(calibrationChanges(rebuildingRun)).resolves.toEqual([]);

    // A calibration nobody corrected keeps the fold's answer.
    await expect(calibrationFacts(uncorrectedCalibrationIssueId)).resolves.toMatchObject({
      actual_points: null,
    });

    // Reopened, and closed again by an outsider's merge after the grant: the grant was about the sponsor's own work.
    const listIssues: ReconciliationGateway["listIssues"] = async (...args) => (await github.listIssues(...args)).map((issue) => ({ ...issue,
      updatedAt: "2099-01-01T12:05:00.000Z", closedAt: "2099-01-01T12:05:00.000Z", closingPullRequests: [...issue.closingPullRequests,
        { ...issue.closingPullRequests[0]!, id: issue.id + 1_000, number: issue.number + 100, mergedAt: "2099-01-01T12:00:00.000Z", authorLogin: "outsider", authorGitHubUserId: 4003 }] }));
    await reconcileOnce(store, { ...github, listIssues }, repositoryId);
    await expect(settlementFacts(correctedCalibrationIssueId)).resolves.toMatchObject({ status: "UNSETTLED", settled_points: null, credits: 0 });
  });

  it("converges the corrected calibration through the queue, without the moderator waiting on other traffic", async () => {
    const selfWorkSponsorId = await insertUser("queue-self-sponsor", 5004);
    const moderatorId = await insertUser("queue-self-moderator", 5005);
    await giveAccessToken(selfWorkSponsorId);
    const repositoryId = await insertRepository(selfWorkSponsorId, {
      githubRepositoryId: queueConvergenceSelfWorkRepositoryGitHubId,
      ownerName: queueConvergenceSelfWorkOwnerName,
      githubWebhookId: 8_300_008,
    });
    const store = new PostgresFoldStore(sql, tokenEncryptionKey);
    const github = queueConvergenceSelfWorkGateway();

    await reconcileRepository({ store, github }, repositoryId);
    await expect(calibrationFacts(queueConvergenceSelfWorkIssueId)).resolves.toMatchObject({
      actual_points: null,
    });

    const overrides = new PostgresSettlementOverrideStore(sql);
    const request = await overrides.createRequest({
      requesterId: selfWorkSponsorId,
      target: { kind: "calibration", calibrationId: await calibrationIdFor(queueConvergenceSelfWorkIssueId) },
      reason: "The delivered work was harder than the opening estimate.",
    });
    if (request.kind !== "ok") {
      throw new Error("Expected the calibration correction request to open.");
    }
    await overrides.decideRequest({
      actorId: moderatorId,
      requestId: request.value.id,
      decision: "GRANT",
      settledPoints: 8,
      reason: "Eight points matches the delivered diff.",
    });

    const processed = await drainQueue(store, [[repositoryId, github]]);
    expect(processed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: "OVERRIDE", repositoryId }),
      ]),
    );

    await expect(calibrationFacts(queueConvergenceSelfWorkIssueId)).resolves.toEqual({
      user_id: selfWorkSponsorId,
      opening_comparison_points: 5,
      actual_points: 8,
      settled_label: null,
      settled_label_event_id: null,
      settled_rationale_comment_id: null,
    });
    await expect(sql`
      select state::text as state from settlement_override_requests where id = ${request.value.id}
    `).resolves.toEqual([{ state: "GRANTED" }]);
  });
});

async function reconcileOnce(
  store: PostgresFoldStore,
  github: ReconciliationGateway,
  repositoryId: string,
): Promise<string> {
  const summary = await reconcileRepository({ store, github }, repositoryId);
  if (summary.skipped) {
    throw new Error("Reconciliation was skipped, so it materialized nothing.");
  }
  return summary.runId;
}

/**
 * Works the queue until it is empty exactly as the worker does — claim, fold,
 * complete — because a job that is never claimed corrects nothing, whatever the
 * decision that enqueued it said. Each claimed job is folded through the
 * gateway its repository is registered with.
 */
async function drainQueue(
  store: PostgresFoldStore,
  gateways: readonly (readonly [string, ReconciliationGateway])[],
): Promise<ClaimedReconciliationJob[]> {
  const gatewayByRepository = new Map(gateways);
  const processed: ClaimedReconciliationJob[] = [];
  for (;;) {
    const job = await store.claimNextReconciliationJob();
    if (job === null) {
      return processed;
    }
    const github = gatewayByRepository.get(job.repositoryId);
    if (github === undefined) {
      throw new Error(`No gateway was registered for queued repository ${job.repositoryId}.`);
    }
    await reconcileRepository({ store, github }, job.repositoryId);
    const completed = await store.completeReconciliationJob(job.id, job.leaseToken, job.rederivationGeneration, job.sweepGeneration, job.attemptCount);
    if (!completed) {
      throw new Error("Completing the claimed job failed, so the queue would never drain.");
    }
    processed.push(job);
  }
}

async function calibrationFacts(githubIssueId: number) {
  const [row] = await sql<
    {
      user_id: string;
      opening_comparison_points: number;
      actual_points: number | null;
      settled_label: string | null;
      settled_label_event_id: string | null;
      settled_rationale_comment_id: string | null;
    }[]
  >`
    select
      self_work_calibrations.user_id, self_work_calibrations.opening_comparison_points,
      self_work_calibrations.actual_points,
      issues.settled_label, issues.settled_label_event_id, issues.settled_rationale_comment_id
    from self_work_calibrations
    join issues on issues.id = self_work_calibrations.issue_id
    where issues.github_issue_id = ${githubIssueId}
  `;
  if (row === undefined) {
    throw new Error(`No self-work calibration was materialized for issue ${githubIssueId}.`);
  }
  return row;
}

async function calibrationIdFor(githubIssueId: number): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    select self_work_calibrations.id
    from self_work_calibrations
    join issues on issues.id = self_work_calibrations.issue_id
    where issues.github_issue_id = ${githubIssueId}
  `;
  if (row === undefined) {
    throw new Error(`No self-work calibration was materialized for issue ${githubIssueId}.`);
  }
  return row.id;
}

function calibrationChanges(runId: string) {
  return sql<{ change_kind: string; before_actual_points: string | null; after_actual_points: string | null }[]>`
    select
      reconciliation_changes.change_kind,
      reconciliation_changes.before_state->>'actualPoints' as before_actual_points,
      reconciliation_changes.after_state->>'actualPoints' as after_actual_points
    from reconciliation_changes
    where reconciliation_changes.reconciliation_run_id = ${runId}
      and reconciliation_changes.entity_kind = 'SELF_WORK_CALIBRATION'
  `;
}

async function settlementFacts(githubIssueId: number) {
  const [row] = await sql<
    {
      status: string;
      settled_points: number | null;
      review_rounds: number;
      credits: number;
      creditor_id: string | null;
      debtor_id: string;
    }[]
  >`
    select
      settlements.status::text as status, settlements.settled_points, settlements.review_rounds,
      settlements.credits, settlements.creditor_id, settlements.debtor_id
    from settlements
    join issues on issues.id = settlements.issue_id
    where issues.github_issue_id = ${githubIssueId}
  `;
  if (row === undefined) {
    throw new Error(`No settlement was materialized for issue ${githubIssueId}.`);
  }
  return row;
}

async function settlementIdFor(githubIssueId: number): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    select settlements.id
    from settlements
    join issues on issues.id = settlements.issue_id
    where issues.github_issue_id = ${githubIssueId}
  `;
  return row.id;
}

async function balanceOf(accountId: string): Promise<number> {
  const [row] = await sql<{ balance: number }[]>`
    select balance from balances where account_id = ${accountId}
  `;
  return row?.balance ?? 0;
}

async function insertUser(githubLogin: string, githubUserId: number): Promise<string> {
  const [user] = await sql<{ id: string }[]>`
    insert into users (github_user_id, github_login)
    values (${githubUserId}, ${githubLogin})
    returning id
  `;
  return user.id;
}

async function insertRepository(
  sponsorId: string,
  input: { githubRepositoryId: number; ownerName: string; githubWebhookId: number },
): Promise<string> {
  const [repository] = await sql<{ id: string }[]>`
    insert into registered_repositories (
      github_repository_id, owner_name, sponsor_id, visibility, github_webhook_id, difficulty_scheme
    )
    values (
      ${input.githubRepositoryId}, ${input.ownerName}, ${sponsorId}, ${"PUBLIC"}, ${input.githubWebhookId},
      ${sql.json(difficultyScheme())}::jsonb
    )
    returning id
  `;
  return repository.id;
}

/**
 * Reconciliation reads the repository through its sponsor's stored token, so a
 * sponsor without one never reaches the fold.
 */
async function giveAccessToken(userId: string): Promise<void> {
  const [{ github_user_id: githubUserId }] = await sql<{ github_user_id: string }[]>`
    select github_user_id from users where id = ${userId}
  `;
  await sql`
    update users
    set encrypted_oauth_token = ${Buffer.from(
      encryptToken("override-token", tokenEncryptionKey, credentialBinding.userOAuthToken(githubUserId)), "utf8",
    )}
    where id = ${userId}
  `;
}

function difficultyScheme() {
  return {
    openingName: "Scope",
    actualName: "Delivered difficulty",
    openingLabels: [
      { label: "S", comparisonPoints: 2, reservePoints: 2 },
      { label: "M", comparisonPoints: 5, reservePoints: 5 },
      { label: "L", comparisonPoints: 8, reservePoints: 8 },
    ],
    actualLabels: Array.from({ length: 10 }, (_, index) => ({
      label: `delivered/${index + 1}`,
      points: index + 1,
    })),
  };
}

const settlementParticipants = {
  repository: repositoryOwnerName,
  ownerLogin: sponsorLogin,
  assigneeLogin: contributorLogin,
};

const settlementAuthor = {
  repositoryGitHubId,
  repository: repositoryOwnerName,
  authorLogin: contributorLogin,
  authorGitHubUserId: 2001,
};

/**
 * Two closed issues whose pull requests merged, neither carrying the rationale
 * comment the settlement rules require, so both fold to `UNSETTLED`.
 */
function gateway(): ReconciliationGateway {
  const issues: GitHubIssue[] = [
    unsettledIssue({ id: disputedIssueId, number: 1, ...settlementParticipants }),
    unsettledIssue({ id: declinedIssueId, number: 2, ...settlementParticipants }),
  ];
  const pullRequests = new Map<number, GitHubPullRequest[]>([
    [1, [mergedPullRequest({ id: disputedPullRequestId, number: 11, ...settlementAuthor })]],
    [2, [mergedPullRequest({ id: declinedPullRequestId, number: 12, ...settlementAuthor })]],
  ]);
  const reviews: GitHubPullRequestReview[] = [
    { id: 8_400_001, state: "CHANGES_REQUESTED", submittedAt: "2026-09-01T11:00:00.000Z", dismissal: null },
  ];
  return {
    getRepositoryById: verifiedRepositoryAt(repositoryOwnerName),
    getIssue: async () => null,
    getPullRequestClosingIssues: async () => [], listOpenIssueIds: async () => issues.filter(({ state }) => state === "OPEN").map(({ id }) => id),
    listIssues: async () => issues.map((issue) => ({
      ...issue, closingPullRequests: pullRequests.get(issue.number) ?? [],
    })),
    getPullRequestReviews: async (_repository, pullRequestNumber) => (
      reviews.map((review) => ({ ...review, id: review.id + pullRequestNumber }))
    ),
    getPullRequestDiff: async (_repository, pullRequestNumber) => `override diff ${pullRequestNumber}`,
  };
}

function unsettledIssue(input: {
  id: number;
  number: number;
  repository: string;
  ownerLogin: string;
  assigneeLogin: string;
}): GitHubIssue {
  return {
    id: input.id,
    number: input.number,
    title: `An issue settled by the wrong bookkeeping ${input.number}`,
    updatedAt: "2026-09-01T12:05:00.000Z",
    body: "Issue evidence",
    url: `https://github.com/${input.repository}/issues/${input.number}`,
    state: "CLOSED",
    stateReason: "COMPLETED",
    createdAt: "2026-09-01T08:00:00.000Z",
    closedAt: "2026-09-01T12:05:00.000Z",
    authorLogin: input.ownerLogin,
    authorGitHubUserId: null,
    labels: ["M"],
    claimAssigneeGitHubLogin: input.assigneeLogin,
    claimAssigneeGitHubUserId: null,
    history: [
      {
        kind: "LABELED",
        id: `opening-${input.id}`,
        actorLogin: input.ownerLogin,
        actorGitHubUserId: null,
        label: "M",
        createdAt: "2026-09-01T08:01:00.000Z",
      },
    ],
    comments: [],
    closingPullRequests: [],
  };
}

function mergedPullRequest(input: {
  id: number;
  number: number;
  repositoryGitHubId: number;
  repository: string;
  authorLogin: string;
  authorGitHubUserId: number;
}): GitHubPullRequest {
  return {
    id: input.id,
    number: input.number,
    title: `A merged pull request ${input.number}`,
    body: "Pull request evidence",
    url: `https://github.com/${input.repository}/pull/${input.number}`,
    state: "MERGED",
    mergedAt: "2026-09-01T12:00:00.000Z",
    mergeCommitOid: input.id.toString(16).padStart(40, "0"),
    finalCommitAt: "2026-09-01T10:00:00.000Z",
    authorLogin: input.authorLogin,
    authorGitHubUserId: input.authorGitHubUserId,
    repositoryGitHubId: input.repositoryGitHubId,
    repositoryNameWithOwner: input.repository,
  };
}

/**
 * Two closed issues of the sponsor's own, each merged by the sponsor, so both
 * fold to a self-work calibration rather than to a settlement. Neither carries
 * the rationale comment that would give the fold a delivered difficulty.
 */
function selfWorkGateway(): ReconciliationGateway {
  const participants = {
    repository: selfWorkOwnerName,
    ownerLogin: selfWorkSponsorLogin,
    assigneeLogin: selfWorkSponsorLogin,
  };
  const author = {
    repositoryGitHubId: selfWorkGitHubId,
    repository: selfWorkOwnerName,
    authorLogin: selfWorkSponsorLogin,
    authorGitHubUserId: 4001,
  };
  const issues: GitHubIssue[] = [
    unsettledIssue({ id: correctedCalibrationIssueId, number: 3, ...participants }),
    unsettledIssue({ id: uncorrectedCalibrationIssueId, number: 4, ...participants }),
  ];
  const pullRequests = new Map<number, GitHubPullRequest[]>([
    [3, [mergedPullRequest({ id: correctedCalibrationPullRequestId, number: 13, ...author })]],
    [4, [mergedPullRequest({ id: uncorrectedCalibrationPullRequestId, number: 14, ...author })]],
  ]);
  return {
    getRepositoryById: verifiedRepositoryAt(selfWorkOwnerName),
    getIssue: async () => null,
    getPullRequestClosingIssues: async () => [], listOpenIssueIds: async () => issues.filter(({ state }) => state === "OPEN").map(({ id }) => id),
    listIssues: async () => issues.map((issue) => ({
      ...issue, closingPullRequests: pullRequests.get(issue.number) ?? [],
    })),
    getPullRequestReviews: async () => [],
    getPullRequestDiff: async (_repository, pullRequestNumber) => `self-work diff ${pullRequestNumber}`,
  };
}

/**
 * One closed issue whose pull request merged without the rationale comment, so
 * the fold records an unsettled settlement the correction can then reprice.
 */
function queueConvergenceGateway(): ReconciliationGateway {
  const participants = {
    repository: queueConvergenceOwnerName,
    ownerLogin: "queue-sponsor",
    assigneeLogin: "queue-contributor",
  };
  const author = {
    repositoryGitHubId: queueConvergenceRepositoryGitHubId,
    repository: queueConvergenceOwnerName,
    authorLogin: "queue-contributor",
    authorGitHubUserId: 5002,
  };
  return {
    getRepositoryById: verifiedRepositoryAt(queueConvergenceOwnerName),
    getIssue: async () => null,
    getPullRequestClosingIssues: async () => [], listOpenIssueIds: async () => [],
    listIssues: async () => [
      unsettledIssue({ id: queueConvergenceIssueId, number: 1, ...participants }),
    ].map((issue) => ({
      ...issue,
      closingPullRequests: [mergedPullRequest({ id: queueConvergencePullRequestId, number: 11, ...author })],
    })),
    getPullRequestReviews: async () => [],
    getPullRequestDiff: async (_repository, pullRequestNumber) => `queue convergence diff ${pullRequestNumber}`,
  };
}

/**
 * The same bookkeeping failure for a sponsor who closed their own issue, so the
 * fold records a self-work calibration rather than a settlement.
 */
function queueConvergenceSelfWorkGateway(): ReconciliationGateway {
  const participants = {
    repository: queueConvergenceSelfWorkOwnerName,
    ownerLogin: "queue-self-sponsor",
    assigneeLogin: "queue-self-sponsor",
  };
  const author = {
    repositoryGitHubId: queueConvergenceSelfWorkRepositoryGitHubId,
    repository: queueConvergenceSelfWorkOwnerName,
    authorLogin: "queue-self-sponsor",
    authorGitHubUserId: 5004,
  };
  return {
    getRepositoryById: verifiedRepositoryAt(queueConvergenceSelfWorkOwnerName),
    getIssue: async () => null,
    getPullRequestClosingIssues: async () => [], listOpenIssueIds: async () => [],
    listIssues: async () => [
      unsettledIssue({ id: queueConvergenceSelfWorkIssueId, number: 1, ...participants }),
    ].map((issue) => ({
      ...issue,
      closingPullRequests: [mergedPullRequest({ id: queueConvergenceSelfWorkPullRequestId, number: 11, ...author })],
    })),
    getPullRequestReviews: async () => [],
    getPullRequestDiff: async (_repository, pullRequestNumber) => `queue convergence diff ${pullRequestNumber}`,
  };
}
