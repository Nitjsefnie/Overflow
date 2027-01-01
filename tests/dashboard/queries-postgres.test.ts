import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Sql } from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { runMigrations } from "../../scripts/migrate";
import { startPostgresContainer } from "../support/postgres-container";
import { closeSql, getSql } from "@/lib/db/client";
import { getDashboard, listModerationRepositories } from "@/lib/dashboard/queries";
import { readPageNotices } from "@/lib/dashboard/page-notices";
import { listAuditCandidates } from "@/lib/dashboard/audit-candidates";

let container: StartedTestContainer | undefined;
let sql: Sql;
let externalId = 70_000;
const originalDatabaseUrl = process.env.OVERFLOW_DATABASE_URL;

/** Accounts seeded out of alphabetical order, so a projection that keeps insertion order is visible. */
const seeded = {
  carolId: "",
  aliceId: "",
  bobId: "",
  daveId: "",
  erinId: "",
  openAuditId: "",
  activeRepositoryIds: [] as string[],
  inactiveRepositoryId: "",
};

describe("audit targeting against PostgreSQL", () => {
  beforeAll(async () => {
    const started = await startPostgresContainer({
      database: "overflow_audit_targeting_test",
      user: "overflow_audit_targeting_test",
      password: "overflow_audit_targeting_test",
    });
    container = started.container;
    process.env.OVERFLOW_DATABASE_URL = started.databaseUrl;
    sql = getSql();
    await runMigrations();
  });

  beforeEach(async () => {
    await sql`truncate users cascade`;
    externalId = 70_000;
    await seedAuditTargetingWorld();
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

  it("projects every account by login with its own pair counts and its open audit", async () => {
    const candidates = await listAuditCandidates();

    expect(candidates).toEqual([
      {
        id: seeded.aliceId,
        githubLogin: "alice",
        githubUserId: 70003,
        enforcementState: "WARNED",
        selfWorkPairCount: 0,
        outsiderPairCount: 0,
        openAuditId: null,
      },
      {
        id: seeded.bobId,
        githubLogin: "bob",
        githubUserId: 70002,
        enforcementState: "RECALIBRATING",
        selfWorkPairCount: 0,
        outsiderPairCount: 0,
        openAuditId: null,
      },
      {
        id: seeded.carolId,
        githubLogin: "carol",
        githubUserId: 70001,
        enforcementState: "UNDER_AUDIT",
        selfWorkPairCount: 3,
        outsiderPairCount: 1,
        openAuditId: seeded.openAuditId,
      },
      {
        id: seeded.daveId,
        githubLogin: "dave",
        githubUserId: 70004,
        enforcementState: "BANNED",
        selfWorkPairCount: 0,
        outsiderPairCount: 0,
        openAuditId: null,
      },
      {
        id: seeded.erinId,
        githubLogin: "erin",
        githubUserId: 70005,
        enforcementState: "ACTIVE",
        selfWorkPairCount: 0,
        outsiderPairCount: 0,
        openAuditId: null,
      },
    ]);
  });

  it("keeps warned, recalibrating, banned, and already audited accounts available as audit targets", async () => {
    const candidates = await listAuditCandidates();

    expect(candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: seeded.aliceId, githubLogin: "alice", enforcementState: "WARNED", openAuditId: null }),
      expect.objectContaining({ id: seeded.bobId, githubLogin: "bob", enforcementState: "RECALIBRATING", openAuditId: null }),
      expect.objectContaining({ id: seeded.carolId, githubLogin: "carol", enforcementState: "UNDER_AUDIT", openAuditId: seeded.openAuditId }),
      expect.objectContaining({ id: seeded.daveId, githubLogin: "dave", enforcementState: "BANNED", openAuditId: null }),
    ]));
  });

  it("reports an open audit's id and nothing for an account whose only audit was dismissed", async () => {
    const auditStates = await sql<{ github_login: string; state: string }[]>`
      select users.github_login, calibration_audits.state::text
      from calibration_audits
      join users on users.id = calibration_audits.account_id
      order by users.github_login
    `;
    expect(auditStates).toEqual([
      { github_login: "alice", state: "DISMISSED" },
      { github_login: "carol", state: "OPEN" },
    ]);

    const candidates = await listAuditCandidates();

    expect(byLogin(candidates, "carol").openAuditId).toBe(seeded.openAuditId);
    expect(byLogin(candidates, "alice").openAuditId).toBeNull();
  });

  it("excludes a self-work row without settled points and one whose pull request has no proof", async () => {
    const [stored] = await sql<{ total: string }[]>`
      select count(*) as total from self_work_calibrations where user_id = ${seeded.carolId}
    `;
    expect(Number(stored.total)).toBe(5);

    const candidates = await listAuditCandidates();

    expect(byLogin(candidates, "carol").selfWorkPairCount).toBe(3);
  });

  it("excludes an unsettled and an unclaimed settlement from the outsider count", async () => {
    const statuses = await sql<{ status: string; creditor_id: string | null }[]>`
      select status::text, creditor_id from settlements where debtor_id = ${seeded.carolId} order by status
    `;
    expect(statuses).toEqual([
      { status: "SETTLED", creditor_id: seeded.bobId },
      { status: "UNCLAIMED", creditor_id: null },
      { status: "UNSETTLED", creditor_id: seeded.bobId },
    ]);

    const candidates = await listAuditCandidates();

    expect(byLogin(candidates, "carol").outsiderPairCount).toBe(1);
  });

  it("cannot count a settlement an account owes itself, because the schema forbids recording one", async () => {
    const { issueId, pullRequestId } = await insertMergedWork({
      repositoryId: seeded.activeRepositoryIds[0]!,
      authorId: seeded.carolId,
      withProof: true,
    });

    await expect(sql`
      insert into settlements (
        pull_request_id, issue_id, creditor_id, debtor_id, opening_comparison_points,
        settled_points, review_rounds, credits, proof_sha256, status
      )
      values (
        ${pullRequestId}, ${issueId}, ${seeded.carolId}, ${seeded.carolId}, 4, 7, 1, 6,
        ${proofFor(nextExternalId())}, ${"SETTLED"}
      )
    `).rejects.toThrow(/settlements_check2/);

    const candidates = await listAuditCandidates();

    expect(byLogin(candidates, "carol").outsiderPairCount).toBe(1);
  });

  it("lists active repositories by owner name and leaves a deactivated one out", async () => {
    const repositories = await listModerationRepositories();

    expect(repositories).toEqual([
      { id: seeded.activeRepositoryIds[0], ownerName: "example/anchor" },
      { id: seeded.activeRepositoryIds[1], ownerName: "example/harbour" },
    ]);
    expect(repositories.map((repository) => repository.id)).not.toContain(seeded.inactiveRepositoryId);
  });

  it("carries each registered repository's opening label names into the member dashboard", async () => {
    const sponsorId = await insertUser("henry");
    await insertRepository({ ownerName: "example/marker", sponsorId, active: false });

    const dashboard = await getDashboard(sponsorId);

    expect(dashboard.registeredRepositories.map((repository) => ({
      ownerName: repository.ownerName,
      openingLabels: repository.openingLabels,
    }))).toEqual([
      { ownerName: "example/marker", openingLabels: ["size/M"] },
    ]);
  });

  it("shows a contributor the open issues they claimed in other members' active repositories", async () => {
    const sponsorId = await insertUser("ines");
    const contributorId = await insertUser("joan");
    const [{ github_user_id: contributor }] = await sql<{ github_user_id: string }[]>`select github_user_id from users where id = ${contributorId}`;
    await sql`insert into user_forge_identities (user_id, provider, instance_url, forge_user_id, forge_login, encrypted_token)
      values (${contributorId}, 'gitlab', 'https://gitlab.example', 4242, 'joan-gl', 'token')`;
    const claim = async (number: number, ownerName: string, sponsor: string, assignee: string, { active = true, state = "OPEN", instance = null as string | null } = {}) => {
      const repositoryId = await insertRepository({ ownerName, sponsorId: sponsor, active });
      if (instance !== null) {
        await sql`update registered_repositories set provider = 'gitlab', instance_url = ${instance}, forge_project_id = ${number} where id = ${repositoryId}`;
      }
      await sql`insert into issues (github_issue_id, repository_id, issue_number, title, url, state, opening_label,
          opening_comparison_points, opening_reserve_points, claim_assignee_github_login, claim_assignee_github_user_id)
        values (${nextExternalId()}, ${repositoryId}, ${number}, 'Mend the net', ${`https://forge.example/${number}`}, ${state}, 'size/M', 4, 4, 'joan', ${assignee})`;
    };
    await claim(1, "example/quay", sponsorId, contributor);
    await claim(2, "example/own", contributorId, contributor);
    await claim(3, "example/gone", sponsorId, contributor, { active: false });
    await claim(4, "example/done", sponsorId, contributor, { state: "CLOSED" });
    await claim(5, "example/other", sponsorId, "999");
    await claim(6, "group/linked", sponsorId, "4242", { instance: "https://GitLab.example" });
    await claim(7, "group/elsewhere", sponsorId, "4242", { instance: "https://other.example" });
    await claim(8, "group/same-number", sponsorId, contributor, { instance: "https://gitlab.example" });
    await claim(9, "example/same-number", sponsorId, "4242");
    const reopened = await insertRepository({ ownerName: "example/reopened", sponsorId, active: true });
    await insertSettlement({ repositoryId: reopened, debtorId: sponsorId, creditorId: contributorId, status: "SETTLED" });
    await sql`update issues set state = 'OPEN', issue_number = 10, opening_label = 'size/M', claim_assignee_github_login = 'joan', claim_assignee_github_user_id = ${contributor} where repository_id = ${reopened}`;

    const { claimedIssues } = await getDashboard(contributorId);
    expect(claimedIssues.map(({ issueNumber, alreadySettled }) => [issueNumber, alreadySettled])).toEqual([[1, false], [6, false], [10, true]]);
    expect(claimedIssues[0]).toEqual({ id: expect.any(String), repositoryName: "example/quay", issueNumber: 1, title: "Mend the net",
      url: "https://forge.example/1", openingName: "Scope", openingLabel: "size/M", alreadySettled: false });
    expect((await getDashboard(sponsorId)).claimedIssues).toEqual([]);

    // A sanction also deactivates a repository, and is not the contributor's to read.
    const unregistered = async (claimant: string) => (await readPageNotices(claimant)).unregisteredClaims.map(({ issueNumber }) => issueNumber);
    expect(await unregistered(contributorId)).toEqual([]);
    await sql`update registered_repositories set unregistered_at = now() where owner_name = 'example/gone'`;
    expect(await unregistered(contributorId)).toEqual([3]);
    expect(await unregistered(sponsorId)).toEqual([]);
    await sql`update registered_repositories set unregistered_at = now() - interval '31 days' where owner_name = 'example/gone'`;
    expect(await unregistered(contributorId)).toEqual([]);
  });

  it("names merged work to both sides while its points can still be set", async () => {
    const sponsorId = await insertUser("kira");
    const contributorId = await insertUser("liam");
    const repositoryId = await insertRepository({ ownerName: "example/jetty", sponsorId, active: true });
    await insertSettlement({ repositoryId, debtorId: sponsorId, creditorId: contributorId, status: "UNSETTLED" });
    await insertSettlement({ repositoryId, debtorId: sponsorId, creditorId: contributorId, status: "SETTLED" });
    const merged = (ago: string) => sql`update pull_requests set merged_at = now() - ${ago}::interval where repository_id = ${repositoryId}`;
    const sides = async () => Promise.all([sponsorId, contributorId, await insertUser("mona")].map(async (id) =>
      (await readPageNotices(id)).awaitingPoints.map(({ repositoryName, sponsor }) => [repositoryName, sponsor])));

    await merged("14 minutes");
    expect(await sides()).toEqual([[["example/jetty", true]], [["example/jetty", false]], []]);
    await merged("16 minutes");
    expect(await sides()).toEqual([[], [], []]);
  });

  it("leaves a bot's work out of the credits that wait for a sign-in", async () => {
    const sponsorId = await insertUser("lena");
    const repositoryId = await insertRepository({ ownerName: "example/bots", sponsorId, active: true });
    for (const bot of [true, false]) await insertSettlement({ repositoryId, debtorId: sponsorId, creditorId: null, status: "UNCLAIMED", bot });

    const dashboard = await getDashboard(sponsorId);
    expect(dashboard.waitingCredits).toEqual({ credits: 6, settlements: 1 });
    expect(dashboard.recentSettlements.map((settlement) => settlement.neverClaimed).sort()).toEqual(["BOT", null]);
  });

  it("names the open issues without a price to their claimant and to their sponsor", async () => {
    const [sponsorId, contributorId] = [await insertUser("mona"), await insertUser("nils")];
    const [{ github_user_id: contributor }] = await sql<{ github_user_id: string }[]>`select github_user_id from users where id = ${contributorId}`;
    await sql`insert into user_forge_identities (user_id, provider, instance_url, forge_user_id, forge_login, encrypted_token)
      values (${contributorId}, 'gitlab', 'https://gitlab.example', 5151, 'nils-gl', 'token')`;
    const repository = async (ownerName: string, { active = true, instance = null as string | null } = {}) => {
      const id = await insertRepository({ ownerName, sponsorId, active });
      await sql`insert into repository_reconciliation_evidence (repository_id, version, format_version, checkpoint, last_full_pass_at)
        values (${id}, 1, 1, now(), now())`;
      if (instance !== null) await sql`update registered_repositories set provider = 'gitlab', instance_url = ${instance}, forge_project_id = ${nextExternalId()} where id = ${id}`;
      return id;
    };
    const unpriced = async (repositoryId: string, number: number, assignee: string | null, { code = "OPENING_LABEL_MISSING", state = "OPEN" } = {}) => {
      const id = 8_000 + number;
      await sql`insert into repository_policy_violations (repository_id, violation) values (${repositoryId}, ${sql.json({ code, githubIssueId: id, reason: "None." })})`;
      await sql`insert into repository_reconciliation_evidence_facts (repository_id, kind, subject_key, payload)
        values (${repositoryId}, 'issue', ${String(id)}, ${sql.json({ id, number, title: "Mend the net", url: `https://forge.example/${number}`, state,
          claimAssigneeGitHubLogin: assignee === null ? null : "holder", claimAssigneeGitHubUserId: assignee === null ? null : Number(assignee) })})`;
    };
    const [hub, gone, linked, elsewhere] = [await repository("example/hub"), await repository("example/closed-down", { active: false }),
      await repository("group/unpriced", { instance: "https://GitLab.example" }), await repository("group/foreign", { instance: "https://other.example" })];
    await unpriced(hub, 1, contributor);
    await unpriced(hub, 2, contributor, { code: "OPENING_LABEL_LATE" });
    await unpriced(hub, 3, contributor, { state: "CLOSED" });
    await unpriced(hub, 4, "999");
    await unpriced(gone, 5, contributor);
    await unpriced(linked, 6, "5151");
    await unpriced(elsewhere, 7, "5151");
    for (let number = 20; number < 31; number += 1) await unpriced(hub, number, null);

    const claimant = await getDashboard(contributorId);
    expect(claimant.unpricedClaims.map((claim) => claim.issueNumber)).toEqual([1, 2, 6]);
    expect(claimant.unpricedClaims[0]).toEqual({ repositoryName: "example/hub", issueNumber: 1, title: "Mend the net", url: "https://forge.example/1" });
    expect(claimant.unpricedIssues).toEqual({ total: 0, newest: [] });
    const sponsor = await getDashboard(sponsorId);
    expect(sponsor.unpricedClaims).toEqual([]);
    expect(sponsor.unpricedIssues.total).toBe(15);
    expect(sponsor.unpricedIssues.newest.map((issue) => issue.issueNumber)).toEqual([30, 29, 28, 27, 26, 25, 24, 23, 22, 21]);
  });

  it("shows a sponsor the open issues whose opening label the ledger refused", async () => {
    const sponsorId = await insertUser("kira");
    const repositoryId = await insertRepository({ ownerName: "example/slip", sponsorId, active: true });
    await sql`insert into repository_reconciliation_evidence (repository_id, version, format_version, checkpoint, last_full_pass_at)
      values (${repositoryId}, 1, 1, now(), now())`;
    const refuse = async (githubIssueId: number, code: string, state: string | null) => {
      await sql`insert into repository_policy_violations (repository_id, violation)
        values (${repositoryId}, ${sql.json({ code, githubIssueId, openingLabel: "size/M", openingSourceActorLogin: "triage-helper", reason: "Refused." })})`;
      if (state !== null) {
        await sql`insert into repository_reconciliation_evidence_facts (repository_id, kind, subject_key, payload)
          values (${repositoryId}, 'issue', ${String(githubIssueId)}, ${sql.json({ number: githubIssueId % 100, title: "Mend the net", url: "https://forge.example/1", state })})`;
      }
    };
    await refuse(9_901, "OPENING_LABEL_UNAUTHORIZED", "OPEN");
    await refuse(9_902, "OPENING_LABEL_LATE", null);
    await refuse(9_903, "OPENING_LABEL_LATE", "CLOSED");
    await refuse(9_904, "OPENING_LABEL_MISSING", "OPEN");

    const common = { repositoryName: "example/slip", openingLabel: "size/M", openingLabelActorLogin: "triage-helper", reason: "Refused." };
    expect((await getDashboard(sponsorId)).refusedOpeningLabels).toEqual([
      { ...common, forgeIssueId: 9_901, issueNumber: 1, issueTitle: "Mend the net", issueUrl: "https://forge.example/1" },
      { ...common, forgeIssueId: 9_902, issueNumber: null, issueTitle: null, issueUrl: null },
    ]);
    expect((await getDashboard(seeded.carolId)).refusedOpeningLabels).toEqual([]);
  });

  it("carries each registered repository's own unavailability into the member dashboard", async () => {
    const sponsorId = await insertUser("frank");
    // Registered inactive so the moderation repository listing above keeps its exact answer.
    await insertRepository({ ownerName: "example/beacon", sponsorId, active: false });
    await insertRepository({ ownerName: "example/lighthouse", sponsorId, active: false });
    await sql`
      update registered_repositories
      set unavailable_reason = ${"NOT_PUBLIC"}, unavailable_since = ${"2026-09-01T10:00:00.000Z"}
      where owner_name = ${"example/beacon"}
    `;

    const dashboard = await getDashboard(sponsorId);

    expect(dashboard.registeredRepositories.map((repository) => ({
      ownerName: repository.ownerName,
      unavailableReason: repository.unavailableReason,
    }))).toEqual([
      { ownerName: "example/beacon", unavailableReason: "NOT_PUBLIC" },
      { ownerName: "example/lighthouse", unavailableReason: null },
    ]);
  });

  it("carries each registered repository's outstanding reconciliation job into the member dashboard", async () => {
    const sponsorId = await insertUser("grace");
    // Registered inactive so the moderation repository listing above keeps its exact answer.
    for (const ownerName of ["example/dock", "example/jetty", "example/pier", "example/quay", "example/slip"]) {
      await insertRepository({ ownerName, sponsorId, active: false });
    }
    const failedAt = "2026-09-04T11:00:00.000Z";
    await insertJobFor("example/dock", { state: "FAILED", lastFailureAt: failedAt });
    await insertJobFor("example/jetty", { state: "PENDING", lastFailureAt: null });
    await insertJobFor("example/pier", { state: "PENDING", lastFailureAt: failedAt });
    await insertJobFor("example/slip", { state: "RUNNING", lastFailureAt: null });

    const dashboard = await getDashboard(sponsorId);

    // example/quay owns no job row at all, so it also proves the join keeps a repository the queue
    // has nothing to say about.
    expect(dashboard.registeredRepositories.map((repository) => ({
      ownerName: repository.ownerName,
      reconciliationState: repository.reconciliationState,
      reconciliationLastFailureAt: repository.reconciliationLastFailureAt,
    }))).toEqual([
      { ownerName: "example/dock", reconciliationState: "FAILED", reconciliationLastFailureAt: new Date(failedAt) },
      { ownerName: "example/jetty", reconciliationState: "PENDING", reconciliationLastFailureAt: null },
      { ownerName: "example/pier", reconciliationState: "PENDING", reconciliationLastFailureAt: new Date(failedAt) },
      { ownerName: "example/quay", reconciliationState: "IDLE", reconciliationLastFailureAt: null },
      { ownerName: "example/slip", reconciliationState: "RUNNING", reconciliationLastFailureAt: null },
    ]);
  });

  it("carries each recent settlement's ledger status into the member dashboard", async () => {
    const dashboard = await getDashboard(seeded.carolId);

    // The seeded world gives carol three settlements — SETTLED, UNSETTLED, UNCLAIMED, in that
    // insertion order — so this asserts the UNCLAIMED one arrives with its own status rather than
    // reading like the settled row beside it, and that the UNSETTLED one stays filtered out.
    expect(dashboard.recentSettlements.map((settlement) => ({
      status: settlement.status,
      credits: settlement.credits,
    }))).toEqual([
      { status: "UNCLAIMED", credits: 6 },
      { status: "SETTLED", credits: 6 },
    ]);
    expect(dashboard.waitingCredits).toEqual({ credits: 6, settlements: 1 });
  });

  it("carries the member's open audit onto the member dashboard projection", async () => {
    const dashboard = await getDashboard(seeded.carolId);

    expect(dashboard.openAudit).toEqual({ id: seeded.openAuditId, openedAt: expect.any(String) });
  });

  it("drops the audit from the projection once it is no longer OPEN", async () => {
    await sql`update calibration_audits set state = ${"DISMISSED"}, decided_at = now() where id = ${seeded.openAuditId}`;
    try {
      const dashboard = await getDashboard(seeded.carolId);

      expect(dashboard.openAudit).toBeNull();
    } finally {
      await sql`update calibration_audits set state = ${"OPEN"}, decided_at = null where id = ${seeded.openAuditId}`;
    }
  });

  it("carries an open audit for a BANNED account, so the notice does not depend on enforcement state", async () => {
    const [daveAudit] = await sql<{ id: string; opened_at: Date }[]>`
      insert into calibration_audits (
        account_id, reporter_id, state, rationale, sample_started_at, sample_ended_at, settled_sample_size
      )
      values (
        ${seeded.daveId}, ${seeded.bobId}, ${"OPEN"}, ${"A moderator opened an account audit."},
        ${"2026-01-01T00:00:00.000Z"}, ${"2026-02-01T00:00:00.000Z"}, 10
      )
      returning id, opened_at
    `;
    try {
      const dashboard = await getDashboard(seeded.daveId);

      expect(dashboard.openAudit).toEqual({
        id: daveAudit.id,
        openedAt: daveAudit.opened_at.toISOString(),
      });
    } finally {
      await sql`delete from calibration_audits where id = ${daveAudit.id}`;
    }
  });
});

it("offers a live account but excludes two distinct deleted accounts with the same tombstone login", async () => {
  const started = await startPostgresContainer({
    database: "overflow_deleted_audit_targets_test",
    user: "overflow_deleted_audit_targets_test",
  });
  process.env.OVERFLOW_DATABASE_URL = started.databaseUrl;
  try {
    sql = getSql();
    await runMigrations();
    const liveId = await insertUser("live-audit-target");
    const firstDeletedId = await insertUser("(deleted account)");
    const secondDeletedId = await insertUser("(deleted account)");
    await sql`update users set deleted_at = now() where id in (${firstDeletedId}, ${secondDeletedId})`;

    const candidates = await listAuditCandidates();

    expect(candidates.map((candidate) => candidate.id)).toEqual([liveId]);
  } finally {
    await closeSql();
    await started.container.stop();
    if (originalDatabaseUrl === undefined) {
      delete process.env.OVERFLOW_DATABASE_URL;
    } else {
      process.env.OVERFLOW_DATABASE_URL = originalDatabaseUrl;
    }
  }
});

/** The lease columns travel with RUNNING to satisfy repository_reconciliation_jobs_lease_check. */
async function insertJobFor(
  ownerName: string,
  job: { state: "PENDING" | "RUNNING" | "FAILED"; lastFailureAt: string | null },
): Promise<void> {
  const running = job.state === "RUNNING";
  await sql`
    insert into repository_reconciliation_jobs (
      repository_id, reason, state, last_failure_at, lease_token, lease_expires_at, lease_duration_ms
    )
    select
      repositories.id, ${"SWEEP"}, ${job.state}::repository_reconciliation_job_state, ${job.lastFailureAt},
      ${running ? "11111111-1111-4111-8111-111111111111" : null}, ${running ? "2026-09-04T12:00:00.000Z" : null}, ${running ? 20_000 : null}
    from registered_repositories as repositories
    where repositories.owner_name = ${ownerName}
  `;
}

function byLogin(candidates: Awaited<ReturnType<typeof listAuditCandidates>>, githubLogin: string) {
  const candidate = candidates.find((row) => row.githubLogin === githubLogin);
  if (candidate === undefined) {
    throw new Error(`No audit candidate was projected for ${githubLogin}.`);
  }
  return candidate;
}

/**
 * Carol is the audit target: three countable self-work pairs against one countable outsider
 * settlement, so a projection that crosses the two counts reports the wrong numbers rather than the
 * same number twice. Alice and Bob have neither, which is what exercises an account with no rows.
 */
async function seedAuditTargetingWorld(): Promise<void> {
  seeded.carolId = await insertUser("carol");
  seeded.bobId = await insertUser("bob");
  seeded.aliceId = await insertUser("alice");
  seeded.daveId = await insertUser("dave");
  seeded.erinId = await insertUser("erin");
  await sql`update users set enforcement_state = 'WARNED' where id = ${seeded.aliceId}`;
  await sql`update users set enforcement_state = 'RECALIBRATING' where id = ${seeded.bobId}`;
  await sql`update users set enforcement_state = 'UNDER_AUDIT' where id = ${seeded.carolId}`;
  await sql`update users set enforcement_state = 'BANNED' where id = ${seeded.daveId}`;

  const harbourId = await insertRepository({ ownerName: "example/harbour", sponsorId: seeded.bobId, active: true });
  const anchorId = await insertRepository({ ownerName: "example/anchor", sponsorId: seeded.bobId, active: true });
  seeded.activeRepositoryIds = [anchorId, harbourId];
  seeded.inactiveRepositoryId = await insertRepository({
    ownerName: "example/retired",
    sponsorId: seeded.bobId,
    active: false,
  });

  for (let index = 0; index < 3; index += 1) {
    await insertSelfWorkCalibration({ repositoryId: harbourId, userId: seeded.carolId, actualPoints: 5, withProof: true });
  }
  await insertSelfWorkCalibration({ repositoryId: harbourId, userId: seeded.carolId, actualPoints: null, withProof: true });
  await insertSelfWorkCalibration({ repositoryId: harbourId, userId: seeded.carolId, actualPoints: 5, withProof: false });

  await insertSettlement({
    repositoryId: harbourId,
    debtorId: seeded.carolId,
    creditorId: seeded.bobId,
    status: "SETTLED",
  });
  await insertSettlement({
    repositoryId: harbourId,
    debtorId: seeded.carolId,
    creditorId: seeded.bobId,
    status: "UNSETTLED",
  });
  await insertSettlement({
    repositoryId: harbourId,
    debtorId: seeded.carolId,
    creditorId: null,
    status: "UNCLAIMED",
  });

  const [openAudit] = await sql<{ id: string }[]>`
    insert into calibration_audits (
      account_id, reporter_id, state, rationale, sample_started_at, sample_ended_at, settled_sample_size
    )
    values (
      ${seeded.carolId}, ${seeded.bobId}, ${"OPEN"}, ${"A moderator opened an account audit."},
      ${"2026-01-01T00:00:00.000Z"}, ${"2026-02-01T00:00:00.000Z"}, 10
    )
    returning id
  `;
  seeded.openAuditId = openAudit.id;

  await sql`
    insert into calibration_audits (
      account_id, reporter_id, state, rationale, decision, sample_started_at, sample_ended_at,
      settled_sample_size, decided_at
    )
    values (
      ${seeded.aliceId}, ${seeded.bobId}, ${"DISMISSED"}, ${"A moderator opened an account audit."},
      ${"The pattern was not sustained."}, ${"2026-01-01T00:00:00.000Z"}, ${"2026-02-01T00:00:00.000Z"}, 10, now()
    )
  `;
}

async function insertUser(githubLogin: string): Promise<string> {
  const [user] = await sql<{ id: string }[]>`
    insert into users (github_user_id, github_login)
    values (${nextExternalId()}, ${githubLogin})
    returning id
  `;
  return user.id;
}

async function insertRepository(input: {
  ownerName: string;
  sponsorId: string;
  active: boolean;
}): Promise<string> {
  const [repository] = await sql<{ id: string }[]>`
    insert into registered_repositories (
      github_repository_id, owner_name, sponsor_id, visibility, github_webhook_id, active, difficulty_scheme
    )
    values (
      ${nextExternalId()}, ${input.ownerName}, ${input.sponsorId}, ${"PUBLIC"}, ${nextExternalId()},
      ${input.active}, ${sql.json(difficultyScheme())}
    )
    returning id
  `;
  return repository.id;
}

async function insertMergedWork(input: {
  repositoryId: string;
  authorId: string;
  withProof: boolean;
}): Promise<{ issueId: string; pullRequestId: string }> {
  const githubIssueId = nextExternalId();
  const [issue] = await sql<{ id: string }[]>`
    insert into issues (
      github_issue_id, repository_id, issue_number, title, body, url, state,
      opening_label, opening_comparison_points, opening_reserve_points
    )
    values (
      ${githubIssueId}, ${input.repositoryId}, ${nextExternalId()}, ${"An account calibration issue"},
      ${"Issue evidence"}, ${`https://github.com/example/overflow/issues/${githubIssueId}`}, ${"CLOSED"},
      ${"size/M"}, 4, 4
    )
    returning id
  `;
  const githubPullRequestId = nextExternalId();
  const [pullRequest] = await sql<{ id: string }[]>`
    insert into pull_requests (
      github_pull_request_id, repository_id, issue_id, pull_request_number, url, title, body,
      author_id, state, merged_at, proof_sha256
    )
    values (
      ${githubPullRequestId}, ${input.repositoryId}, ${issue.id}, ${nextExternalId()},
      ${`https://github.com/example/overflow/pull/${githubPullRequestId}`}, ${"A merged contribution"},
      ${"Pull request evidence"}, ${input.authorId}, ${"MERGED"}, now(),
      ${input.withProof ? proofFor(githubPullRequestId) : null}
    )
    returning id
  `;
  await sql`
    insert into pull_request_issues (pull_request_id, issue_id, repository_id)
    values (${pullRequest.id}, ${issue.id}, ${input.repositoryId})
  `;
  return { issueId: issue.id, pullRequestId: pullRequest.id };
}

async function insertSelfWorkCalibration(input: {
  repositoryId: string;
  userId: string;
  actualPoints: number | null;
  withProof: boolean;
}): Promise<void> {
  const { issueId, pullRequestId } = await insertMergedWork({
    repositoryId: input.repositoryId,
    authorId: input.userId,
    withProof: input.withProof,
  });
  await sql`
    insert into self_work_calibrations (pull_request_id, issue_id, user_id, opening_comparison_points, actual_points)
    values (${pullRequestId}, ${issueId}, ${input.userId}, 4, ${input.actualPoints})
  `;
}

async function insertSettlement(input: {
  repositoryId: string;
  debtorId: string;
  creditorId: string | null;
  status: "SETTLED" | "UNSETTLED" | "UNCLAIMED";
  bot?: boolean;
}): Promise<void> {
  const { issueId, pullRequestId } = await insertMergedWork({
    repositoryId: input.repositoryId,
    authorId: input.debtorId,
    withProof: true,
  });
  const settledPoints = input.status === "UNSETTLED" ? null : 7;
  const credits = settledPoints === null ? 0 : Math.max(0, settledPoints - 1);
  await sql`
    insert into settlements (
      pull_request_id, issue_id, creditor_id, creditor_github_login, creditor_github_user_id, debtor_id,
      opening_comparison_points, settled_points, review_rounds, credits, proof_sha256, status
    )
    values (
      ${pullRequestId}, ${issueId}, ${input.creditorId},
      ${input.status === "UNCLAIMED" ? "outsider-login" : null},
      ${input.status === "UNCLAIMED" && input.bot !== true ? nextExternalId() : null}, ${input.debtorId},
      4, ${settledPoints}, 1, ${credits}, ${proofFor(nextExternalId())}, ${input.status}
    )
  `;
}

function difficultyScheme() {
  return {
    openingName: "Scope",
    actualName: "Delivered difficulty",
    openingLabels: [{ label: "size/M", comparisonPoints: 4, reservePoints: 4 }],
    actualLabels: Array.from({ length: 10 }, (_, index) => ({
      label: `delivered/${index + 1}`,
      points: index + 1,
    })),
  };
}

function proofFor(identifier: number): string {
  return identifier.toString(16).padStart(64, "0");
}

function nextExternalId(): number {
  externalId += 1;
  return externalId;
}
