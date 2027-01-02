import postgres, { type Sql } from "postgres";
import { startPostgresContainer, type StartedPostgres } from "../support/postgres-container";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  getDashboard,
  listEnforcementHistory,
  listModerationRepositories,
  listRecalibratingAccounts,
  listUnwritableClosures,
  type DashboardBegin,
  type DashboardSql,
} from "@/lib/dashboard/queries";
import { listAuditCandidates } from "@/lib/dashboard/audit-candidates";
import {
  getCalibrationComparison,
  getCalibrationComparisonByRepository,
  getSelfWorkCalibrationProof,
  getSettlementProof,
  listOpenAudits,
  listSelfWorkCalibrations,
  listSettlementHistory,
  loadCalibrationCohorts,
  SELF_WORK_CALIBRATION_HISTORY_LIMIT,
  SETTLEMENT_HISTORY_LIMIT,
} from "@/lib/dashboard/settlement-calibration";
import { listBannedAccounts } from "@/lib/moderation/banned-accounts";
import { listEligibleIssues } from "@/lib/dashboard/eligible-issues";
import { AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN } from "@/lib/github/types";

type QueryCapture = { text: string; values: unknown[] };

function sqlHarness(responses: unknown[][]): { sql: DashboardSql; captures: QueryCapture[] } {
  const captures: QueryCapture[] = [];
  const respond = (text: string, values: unknown[]) => {
    captures.push({ text, values });
    const response = responses.shift();
    if (response === undefined) {
      throw new Error("Unexpected dashboard query.");
    }
    return response;
  };
  const sql = Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) => respond(strings.join("?"), values),
    {
      // The board read serves through the unnamed-statement escape hatch; its
      // $1..$n placeholders normalize to the tagged template's "?" shape, so
      // every text assertion below stays driver-agnostic.
      unsafe: (text: string, values: unknown[] = []) => respond(text.replace(/\$\d+\b/g, "?"), values),
    },
  ) as unknown as DashboardSql;
  return { sql, captures };
}

const proof = "a".repeat(64);

describe("unwritable closure correction eligibility in PostgreSQL", () => {
  let database: StartedPostgres | undefined;
  let sql: Sql;

  beforeAll(async () => {
    database = await startPostgresContainer({ database: "eligibility", user: "test", password: "test" });
    sql = postgres(database.databaseUrl, { max: 1 });
    // Minimal relations let the complete production query run with independently chosen parties.
    await sql.unsafe(`
      create table users (id text, github_login text);
      create table registered_repositories (id text, owner_name text);
      create table issues (id text, repository_id text, issue_number integer, github_issue_id bigint, title text, url text);
      create table pull_requests (id text, pull_request_number integer, title text, url text);
      create table settlements (id text, issue_id text, creditor_id text, debtor_id text);
      create table self_work_calibrations (id text, issue_id text, user_id text);
      create table settlement_override_requests (id text, issue_id text, state text, created_at timestamptz);
      create table unwritable_closures (id text, issue_id text, pull_request_id text, kind text, reason text, created_at timestamptz, unlabelled_self_work boolean not null default false);
      insert into users values ('creditor', 'mira'), ('debtor', 'quinn'), ('sponsor', 'grace');
      insert into registered_repositories values ('repo', 'co-op/harbour');
      insert into issues
        select id, 'repo', n, n, 'Issue ' || n, 'https://github.com/co-op/harbour/issues/' || n
        from (values ('settlement', 1), ('null-creditor', 2), ('calibration', 3), ('neither', 4), ('both', 5)) as cases(id, n);
      insert into unwritable_closures
        select id, id, null, 'SETTLEMENT_EVIDENCE_REJECTED', 'Rejected evidence', now() from issues;
      insert into settlements values
        ('settlement', 'settlement', 'creditor', 'debtor'),
        ('null-creditor', 'null-creditor', null, 'debtor'),
        ('both', 'both', 'creditor', 'debtor');
      insert into self_work_calibrations values ('calibration', 'calibration', 'sponsor'), ('both', 'both', 'sponsor');
    `);
  });

  afterAll(async () => {
    await sql?.end();
    await database?.container.stop();
  });

  it.each([
    { viewer: "creditor", eligible: [true, false, false, false, true] },
    { viewer: "debtor", eligible: [true, true, false, false, true] },
    { viewer: "sponsor", eligible: [false, false, true, false, false] },
    { viewer: "unrelated", eligible: [false, false, false, false, false] },
    { viewer: "creditor' OR true --", eligible: [false, false, false, false, false] },
  ])("projects each row's eligibility for $viewer", async ({ viewer, eligible }) => {
    const closures = await listUnwritableClosures(viewer, { sql: sql as unknown as DashboardSql });

    expect(closures.queue.map((row) => row.id)).toEqual(["settlement", "null-creditor", "calibration", "neither", "both"]);
    expect(closures.queue.map((row) => row.viewerCanRequestCorrection)).toEqual(eligible);
  });

  it("mutes an unlabelled self-work closure from the queue, keeps a granted one in history, and lists it again once unmarked", async () => {
    const rolledBack = new Error("rolled back");
    await expect(sql.begin(async (transaction) => {
      await transaction.unsafe(`
        insert into issues select id, 'repo', n, n, 'Issue ' || n, 'https://github.com/co-op/harbour/issues/' || n
          from (values ('muted', 6), ('muted-open', 7), ('muted-declined', 8), ('muted-granted', 9)) as cases(id, n);
        insert into unwritable_closures select id, id, null, 'SETTLEMENT_EVIDENCE_REJECTED', 'Rejected evidence', now(), true from issues where issue_number > 5;
        insert into settlement_override_requests values ('open', 'muted-open', 'OPEN', now()), ('declined', 'muted-declined', 'DECLINED', now()), ('granted', 'muted-granted', 'GRANTED', now());
      `);
      const listed = async () => {
        const { queue, history } = await listUnwritableClosures("sponsor", { sql: transaction as unknown as DashboardSql });
        return { queue: queue.map((row) => row.id), history: history.map((row) => row.id) };
      };
      const unmuted = ["settlement", "null-creditor", "calibration", "neither", "both"];

      expect(await listed()).toEqual({ queue: unmuted, history: ["muted-granted"] });
      await transaction`update unwritable_closures set unlabelled_self_work = false where id = 'muted'`;
      expect(await listed()).toEqual({ queue: ["muted", ...unmuted], history: ["muted-granted"] });
      throw rolledBack;
    })).rejects.toBe(rolledBack);
  });
});

describe("unwritable closures", () => {
  const rejected = {
    id: "closure-1",
    kind: "SETTLEMENT_EVIDENCE_REJECTED",
    reason: "The settled label was applied after the evidence window.",
    recorded_at: new Date("2026-09-05T10:00:00.000Z"),
    repository_name: "co-op/harbour",
    issue_number: "17",
    issue_title: "Repair the tide gate",
    issue_url: "https://github.com/co-op/harbour/issues/17",
    pull_request_number: "18",
    pull_request_title: "Repair the gate",
    pull_request_url: "https://github.com/co-op/harbour/pull/18",
    settlement_id: "settlement-1",
    creditor_login: "mira",
    debtor_login: "quinn",
    calibration_id: null,
    calibration_owner_login: null,
    viewer_can_request_correction: true,
    correction_state: null,
    correction_requested_at: null,
  };

  it("projects both closure kinds and retains closures without a pull request or settlement", async () => {
    const { sql, captures } = sqlHarness([[
      rejected,
      {
        ...rejected,
        id: "closure-2",
        kind: "NO_CLOSING_PULL_REQUEST",
        reason: "No merged GitHub GraphQL closing pull request was found.",
        recorded_at: "2026-09-04T10:00:00.000Z",
        issue_number: 19,
        pull_request_number: null,
        pull_request_title: null,
        pull_request_url: null,
        settlement_id: null,
        creditor_login: null,
        debtor_login: null,
      },
      { ...rejected, id: "closure-3", settlement_id: null, creditor_login: null, debtor_login: null },
      { ...rejected, id: "closure-4", creditor_login: null },
    ]]);

    const closures = await listUnwritableClosures("creditor", { sql });

    expect(closures.queue).toEqual([
      {
        id: "closure-1",
        kind: "SETTLEMENT_EVIDENCE_REJECTED",
        reason: "The settled label was applied after the evidence window.",
        recordedAt: "2026-09-05T10:00:00.000Z",
        repositoryName: "co-op/harbour",
        issueNumber: 17,
        issueTitle: "Repair the tide gate",
        issueUrl: "https://github.com/co-op/harbour/issues/17",
        pullRequest: {
          number: 18,
          title: "Repair the gate",
          url: "https://github.com/co-op/harbour/pull/18",
        },
        settlementId: "settlement-1",
        settlementParties: { creditorLogin: "mira", debtorLogin: "quinn" },
        calibrationId: null,
        calibrationOwnerLogin: null,
        viewerCanRequestCorrection: true,
        latestCorrection: null,
      },
      expect.objectContaining({
        id: "closure-2",
        kind: "NO_CLOSING_PULL_REQUEST",
        reason: "No merged GitHub GraphQL closing pull request was found.",
        recordedAt: "2026-09-04T10:00:00.000Z",
        issueNumber: 19,
        pullRequest: null,
        settlementId: null,
        settlementParties: null,
        latestCorrection: null,
      }),
      expect.objectContaining({
        id: "closure-3",
        kind: "SETTLEMENT_EVIDENCE_REJECTED",
        pullRequest: { number: 18, title: "Repair the gate", url: "https://github.com/co-op/harbour/pull/18" },
        settlementId: null,
        settlementParties: null,
      }),
      expect.objectContaining({
        id: "closure-4",
        settlementId: "settlement-1",
        settlementParties: { creditorLogin: null, debtorLogin: "quinn" },
      }),
    ]);
    expect(closures.history).toEqual([]);
    const query = captures[0]?.text ?? "";
    const projection = query.match(/^\s*select\s+([\s\S]*?)\s+from\s+unwritable_closures\b/i)?.[1] ?? "";
    expect(projection).toMatch(/(?:^|,)\s*unwritable_closures\.reason(?:\s+as\s+reason)?\s*(?:,|$)/i);
    expect(projection).toMatch(/(?:^|,)\s*unwritable_closures\.kind::text(?:\s+as\s+kind)?\s*(?:,|$)/i);
    expect(projection).toMatch(/(?:^|,)\s*pull_requests\.pull_request_number(?:\s+as\s+pull_request_number)?\s*(?:,|$)/i);
    expect(projection).toMatch(/(?:^|,)\s*pull_requests\.title\s+as\s+pull_request_title\s*(?:,|$)/i);
    expect(projection).toMatch(/(?:^|,)\s*pull_requests\.url\s+as\s+pull_request_url\s*(?:,|$)/i);
    expect(projection).toMatch(/(?:^|,)\s*settlements\.id\s+as\s+settlement_id\s*(?:,|$)/i);
    expect(projection).toMatch(/(?:^|,)\s*creditors\.github_login\s+as\s+creditor_login\s*(?:,|$)/i);
    expect(projection).toMatch(/(?:^|,)\s*debtors\.github_login\s+as\s+debtor_login\s*(?:,|$)/i);
    expect.soft(projection).toMatch(/(?:^|,)\s*latest_correction\.state::text\s+as\s+correction_state\s*(?:,|$)/i);
    expect.soft(projection).toMatch(/(?:^|,)\s*latest_correction\.created_at\s+as\s+correction_requested_at\s*(?:,|$)/i);
    expect(query).toMatch(/left join pull_requests on pull_requests\.id = unwritable_closures\.pull_request_id/i);
    expect(query).toMatch(/left join settlements on settlements\.issue_id = issues\.id/i);
    expect(query).toMatch(/left join users as creditors on creditors\.id = settlements\.creditor_id/i);
    expect(query).toMatch(/left join users as debtors on debtors\.id = settlements\.debtor_id/i);
    expect(query).toMatch(/order by unwritable_closures\.created_at desc, issues\.github_issue_id asc/i);
  });

  it("carries the self-work calibration for a closure the sponsor closed themselves", async () => {
    const { sql, captures } = sqlHarness([[
      {
        ...rejected,
        settlement_id: null,
        creditor_login: null,
        debtor_login: null,
        calibration_id: "calibration-1",
        calibration_owner_login: "grace",
      },
    ]]);

    const closures = await listUnwritableClosures("creditor", { sql });

    expect(closures.queue[0]).toMatchObject({
      settlementId: null,
      settlementParties: null,
      calibrationId: "calibration-1",
      calibrationOwnerLogin: "grace",
    });
    const query = captures[0]?.text ?? "";
    const projection = query.match(/^\s*select\s+([\s\S]*?)\s+from\s+unwritable_closures\b/i)?.[1] ?? "";
    expect(projection).toMatch(/(?:^|,)\s*calibrations\.id\s+as\s+calibration_id\s*(?:,|$)/i);
    expect(projection).toMatch(/(?:^|,)\s*calibration_owners\.github_login\s+as\s+calibration_owner_login\s*(?:,|$)/i);
    expect(query).toMatch(/left join self_work_calibrations as calibrations on calibrations\.issue_id = issues\.id/i);
    expect(query).toMatch(/left join users as calibration_owners on calibration_owners\.id = calibrations\.user_id/i);
  });

  it("selects only the newest correction for the issue, including decided requests", async () => {
    const { sql, captures } = sqlHarness([[
      {
        ...rejected,
        correction_state: "GRANTED",
        correction_requested_at: new Date("2026-09-05T12:00:00.000Z"),
      },
    ]]);

    const closures = await listUnwritableClosures("creditor", { sql });

    expect(closures.history[0]?.latestCorrection).toEqual({ state: "GRANTED", requestedAt: "2026-09-05T12:00:00.000Z" });
    expect(closures.queue).toEqual([]);
    expect(captures).toHaveLength(1);
    const query = captures[0]?.text ?? "";
    expect(query).toMatch(/left join lateral\s*\([\s\S]*from settlement_override_requests\s+where settlement_override_requests\.issue_id = issues\.id\s+order by settlement_override_requests\.created_at desc, settlement_override_requests\.id desc\s+limit 1\s*\) as latest_correction on true/i);
    expect(query).not.toMatch(/state\s*=\s*'OPEN'/i);
  });

  it("partitions only latest grants into history while preserving each list's SQL order", async () => {
    const requestedAt = new Date("2026-09-05T12:00:00.000Z");
    const { sql, captures } = sqlHarness([[
      { ...rejected, id: "granted-settlement", correction_state: "GRANTED", correction_requested_at: requestedAt },
      { ...rejected, id: "no-request" },
      { ...rejected, id: "declined", correction_state: "DECLINED", correction_requested_at: requestedAt },
      {
        ...rejected,
        id: "granted-calibration",
        settlement_id: null,
        creditor_login: null,
        debtor_login: null,
        calibration_id: "calibration-1",
        calibration_owner_login: "grace",
        correction_state: "GRANTED",
        correction_requested_at: requestedAt,
      },
      { ...rejected, id: "open", correction_state: "OPEN", correction_requested_at: requestedAt },
    ]]);

    const closures = await listUnwritableClosures("creditor", { sql });

    expect(closures.queue?.map(({ id }) => id)).toEqual(["no-request", "declined", "open"]);
    expect(closures.history?.map(({ id }) => id)).toEqual(["granted-settlement", "granted-calibration"]);
    expect(closures.history[1]).toMatchObject({
      settlementId: null,
      settlementParties: null,
      calibrationId: "calibration-1",
      calibrationOwnerLogin: "grace",
      latestCorrection: { state: "GRANTED", requestedAt: "2026-09-05T12:00:00.000Z" },
    });
    expect(captures).toHaveLength(1);
  });

  it("returns two empty lists when there are no closures", async () => {
    const { sql, captures } = sqlHarness([[]]);

    expect(await listUnwritableClosures("creditor", { sql })).toEqual({ queue: [], history: [] });
    expect(captures).toHaveLength(1);
  });
});

/** The select list of a query over `self_work_calibrations`, with its sources intact. */
function calibrationProjection(query: string): string {
  return query.match(/^\s*select\s+([\s\S]*?)\s+from\s+self_work_calibrations\b/i)?.[1] ?? "";
}

describe("self-work calibrations", () => {
  const calibrationRow = {
    id: "calibration-1",
    repository_name: "co-op/harbour",
    opening_name: "Offer band",
    actual_name: "Delivered band",
    issue_number: "17",
    issue_title: "Repair the tide gate",
    issue_url: "https://github.com/co-op/harbour/issues/17",
    opening_label: "shoal",
    actual_label: "landed/4",
    pull_request_number: "18",
    pull_request_title: "Repair the gate myself",
    pull_request_url: "https://github.com/co-op/harbour/pull/18",
    merge_commit_oid: "0123456789abcdef0123456789abcdef01234567",
    merged_at: "2026-09-05T11:00:00.000Z",
    proof_sha256: proof,
    opening_comparison_points: "7",
    actual_points: "4",
  };

  it("withholds a calibration that belongs to another account", async () => {
    const { sql, captures } = sqlHarness([[]]);

    const calibration = await getSelfWorkCalibrationProof("member-1", "calibration-1", { sql });

    expect(calibration).toBeNull();
    const query = captures[0]?.text ?? "";
    expect(query).toMatch(/where self_work_calibrations\.id = \?\s+and self_work_calibrations\.user_id = \?/i);
    expect(captures[0]?.values).toEqual(["calibration-1", "member-1"]);
  });

  it("returns the owner's calibration evidence with the closing-link proof", async () => {
    const { sql, captures } = sqlHarness([[calibrationRow]]);

    const calibration = await getSelfWorkCalibrationProof("member-1", "calibration-1", { sql });

    expect(calibration).toEqual({
      id: "calibration-1",
      repositoryName: "co-op/harbour",
      issueNumber: 17,
      issueTitle: "Repair the tide gate",
      issueUrl: "https://github.com/co-op/harbour/issues/17",
      pullRequestNumber: 18,
      pullRequestTitle: "Repair the gate myself",
      pullRequestUrl: "https://github.com/co-op/harbour/pull/18",
      proofSha256: proof,
      openingComparisonPoints: 7,
      actualPoints: 4,
      openingName: "Offer band",
      actualName: "Delivered band",
      openingLabel: "shoal",
      actualLabel: "landed/4",
      mergeCommitOid: "0123456789abcdef0123456789abcdef01234567",
      mergedAt: "2026-09-05T11:00:00.000Z",
    });
    // The harness returns one flat row keyed by output alias, so a projection
    // reading the right name off the wrong table would answer identically. The
    // sources are asserted directly instead: the points are the calibration's
    // own, and the label is the settled one the fold wrote on the issue.
    const projection = calibrationProjection(captures[0]?.text ?? "");
    expect(projection).toMatch(
      /(?:^|,)\s*self_work_calibrations\.opening_comparison_points(?:\s+as\s+opening_comparison_points)?\s*(?:,|$)/i,
    );
    expect(projection).toMatch(/(?:^|,)\s*self_work_calibrations\.actual_points(?:\s+as\s+actual_points)?\s*(?:,|$)/i);
    expect(projection).toMatch(/(?:^|,)\s*issues\.settled_label\s+as\s+actual_label\s*(?:,|$)/i);
    expect(projection).toMatch(/(?:^|,)\s*issues\.opening_label(?:\s+as\s+opening_label)?\s*(?:,|$)/i);
    expect(projection).toMatch(/(?:^|,)\s*pull_requests\.proof_sha256(?:\s+as\s+proof_sha256)?\s*(?:,|$)/i);
    expect(projection).toMatch(/(?:^|,)\s*pull_requests\.merge_commit_oid(?:\s+as\s+merge_commit_oid)?\s*(?:,|$)/i);
  });

  it("keeps the calibration whose settled evidence was rejected, with no actual figure", async () => {
    const { sql } = sqlHarness([[{ ...calibrationRow, actual_label: null, actual_points: null, proof_sha256: null }]]);

    const calibration = await getSelfWorkCalibrationProof("member-1", "calibration-1", { sql });

    expect(calibration).toMatchObject({ openingComparisonPoints: 7, actualLabel: null, actualPoints: null, proofSha256: null });
  });

  it("refuses an actual label that is not text, and keeps the absent one", async () => {
    const { sql } = sqlHarness([[{ ...calibrationRow, actual_label: 4 }]]);

    await expect(getSelfWorkCalibrationProof("member-1", "calibration-1", { sql })).rejects.toThrow("Actual label was not text.");
  });

  it("lists the account's calibrations without a figure first, then newest merge first, one page at a time", async () => {
    const { sql, captures } = sqlHarness([[
      {
        id: "calibration-1",
        repository_name: "co-op/harbour",
        issue_number: "17",
        issue_title: "Repair the tide gate",
        opening_comparison_points: "7",
        actual_points: null,
        merged_at: "2026-09-05T11:00:00.000Z",
      },
      {
        id: "calibration-2",
        repository_name: "co-op/harbour",
        issue_number: "12",
        issue_title: "Dredge the channel",
        opening_comparison_points: "3",
        actual_points: "5",
        merged_at: new Date("2026-09-01T11:00:00.000Z"),
      },
    ]]);

    const calibrations = await listSelfWorkCalibrations("member-1", { sql, page: 3 });

    expect(calibrations).toEqual([
      {
        id: "calibration-1",
        repositoryName: "co-op/harbour",
        issueNumber: 17,
        issueTitle: "Repair the tide gate",
        openingComparisonPoints: 7,
        actualPoints: null,
        mergedAt: "2026-09-05T11:00:00.000Z",
      },
      {
        id: "calibration-2",
        repositoryName: "co-op/harbour",
        issueNumber: 12,
        issueTitle: "Dredge the channel",
        openingComparisonPoints: 3,
        actualPoints: 5,
        mergedAt: "2026-09-01T11:00:00.000Z",
      },
    ]);
    const query = captures[0]?.text ?? "";
    const projection = calibrationProjection(query);
    expect(projection).toMatch(
      /(?:^|,)\s*self_work_calibrations\.opening_comparison_points(?:\s+as\s+opening_comparison_points)?\s*(?:,|$)/i,
    );
    expect(projection).toMatch(/(?:^|,)\s*self_work_calibrations\.actual_points(?:\s+as\s+actual_points)?\s*(?:,|$)/i);
    expect(projection).toMatch(/(?:^|,)\s*pull_requests\.merged_at(?:\s+as\s+merged_at)?\s*(?:,|$)/i);
    expect(query).toMatch(/where self_work_calibrations\.user_id = \?/i);
    expect(query).toMatch(/order by self_work_calibrations\.actual_points is not null,\s*pull_requests\.merged_at desc nulls last, self_work_calibrations\.id desc/i);
    expect(query).toMatch(/limit \? offset \?/i);
    expect(captures[0]?.values).toEqual(["member-1", SELF_WORK_CALIBRATION_HISTORY_LIMIT, 2 * SELF_WORK_CALIBRATION_HISTORY_LIMIT]);
    expect(SELF_WORK_CALIBRATION_HISTORY_LIMIT).toBeGreaterThan(5);
  });
});

describe("dashboard projections", () => {
  it("projects open claims, registered repositories, and enforcement notices without credentials", async () => {
    const { sql, captures } = sqlHarness([
      [{ settled_balance: -4, earned_total: 2, given_total: 6, reserved_points: 5, enforcement_state: "WARNED" }],
      [],
      [
        {
          id: "claim-1",
          repository_name: "co-op/harbour",
          issue_number: 17,
          title: "Repair the tide gate",
          url: "https://github.com/co-op/harbour/issues/17",
          assignee_github_login: "member",
          opening_name: "Offer band",
          opening_label: "shoal",
          reserve_points: 5,
        },
      ],
      [
        {
          id: "repo-1",
          owner_name: "co-op/harbour",
          visibility: "PUBLIC",
          active: true,
          unregistered_at: null,
          open_unclaimed_issues: 0,
          repayment_repository: false,
          opening_name: "Offer band",
          actual_name: "Delivered band",
          opening_labels: [{ label: "shoal", comparisonPoints: 3, reservePoints: 4 }],
          unavailable_reason: null,
          reconciliation_state: null,
          reconciliation_last_failure_at: null,
        },
      ],
      [
        {
          id: "event-1",
          prior_state: "UNDER_AUDIT",
          new_state: "WARNED",
          reason: "Persistent calibration pattern confirmed.",
          created_at: "2026-09-03T00:00:00.000Z",
        },
      ],
      [],
    ]);

    const dashboard = await getDashboard("member-1", { sql });

    expect(dashboard).toMatchObject({
      enforcementState: "WARNED",
      openClaims: [
        expect.objectContaining({
          id: "claim-1",
          assigneeGitHubLogin: "member",
          openingName: "Offer band",
          openingLabel: "shoal",
        }),
      ],
      registeredRepositories: [
        expect.objectContaining({
          id: "repo-1",
          ownerName: "co-op/harbour",
          openingName: "Offer band",
          actualName: "Delivered band",
        }),
      ],
      enforcementNotices: [
        expect.objectContaining({ id: "event-1", newState: "WARNED" }),
      ],
    });
    expect(captures.map((capture) => capture.text).join("\n").toLowerCase()).not.toMatch(
      /encrypted_oauth_token|access_token|webhook_secret|credential/,
    );
  });

  it("projects why a registered repository is unavailable and keeps an available one null", async () => {
    const { sql, captures } = sqlHarness([
      [{ settled_balance: 0, earned_total: 0, given_total: 0, reserved_points: 0 }],
      [],
      [],
      [
        {
          id: "repo-1",
          owner_name: "co-op/harbour",
          visibility: "PUBLIC",
          active: true,
          unregistered_at: null,
          open_unclaimed_issues: 0,
          repayment_repository: false,
          opening_name: "Offer band",
          actual_name: "Delivered band",
          opening_labels: [{ label: "shoal", comparisonPoints: 3, reservePoints: 4 }],
          unavailable_reason: "NOT_PUBLIC",
          reconciliation_state: null,
          reconciliation_last_failure_at: null,
        },
        {
          id: "repo-2",
          owner_name: "co-op/lighthouse",
          visibility: "PUBLIC",
          active: true,
          unregistered_at: null,
          open_unclaimed_issues: 0,
          repayment_repository: false,
          opening_name: "Offer band",
          actual_name: "Delivered band",
          opening_labels: [{ label: "shoal", comparisonPoints: 3, reservePoints: 4 }],
          unavailable_reason: null,
          reconciliation_state: null,
          reconciliation_last_failure_at: null,
        },
      ],
      [],
      [],
    ]);

    const dashboard = await getDashboard("member-1", { sql });

    expect(dashboard.registeredRepositories).toEqual([
      expect.objectContaining({ id: "repo-1", unavailableReason: "NOT_PUBLIC" }),
      expect.objectContaining({ id: "repo-2", unavailableReason: null }),
    ]);
    expect(captures[3]?.text ?? "").toMatch(/repositories\.unavailable_reason/i);
  });

  it("refuses a registered repository whose unavailability reason is neither text nor null", async () => {
    const { sql } = sqlHarness([
      [{ settled_balance: 0, earned_total: 0, given_total: 0, reserved_points: 0 }],
      [],
      [],
      [
        {
          id: "repo-1",
          owner_name: "co-op/harbour",
          visibility: "PUBLIC",
          active: true,
          unregistered_at: null,
          open_unclaimed_issues: 0,
          repayment_repository: false,
          opening_name: "Offer band",
          actual_name: "Delivered band",
          opening_labels: [{ label: "shoal", comparisonPoints: 3, reservePoints: 4 }],
        },
      ],
      [],
      [],
    ]);

    await expect(getDashboard("member-1", { sql })).rejects.toThrow("Repository unavailability reason was not text.");
  });

  it("refuses a registered repository whose reconciliation job state is not one the queue can hold", async () => {
    const { sql } = sqlHarness([
      [{ settled_balance: 0, earned_total: 0, given_total: 0, reserved_points: 0 }],
      [],
      [],
      [
        {
          id: "repo-1",
          owner_name: "co-op/harbour",
          visibility: "PUBLIC",
          active: true,
          unregistered_at: null,
          open_unclaimed_issues: 0,
          repayment_repository: false,
          opening_name: "Offer band",
          actual_name: "Delivered band",
          opening_labels: [{ label: "shoal", comparisonPoints: 3, reservePoints: 4 }],
          unavailable_reason: null,
          reconciliation_state: "SUCCEEDED",
          reconciliation_last_failure_at: null,
        },
      ],
      [],
      [],
    ]);

    await expect(getDashboard("member-1", { sql })).rejects.toThrow("Repository reconciliation state was not a known job state.");
  });

  it("reads a reconciliation failure time given as text", async () => {
    const { sql } = sqlHarness(failingRepositoryResponses("2026-09-04T11:00:00.000Z"));

    const dashboard = await getDashboard("member-1", { sql });

    expect(dashboard.registeredRepositories[0]?.reconciliationLastFailureAt).toEqual(new Date("2026-09-04T11:00:00.000Z"));
  });

  it("projects each registered repository's opening label names in stored order", async () => {
    const { sql } = sqlHarness([
      [{ settled_balance: 0, earned_total: 0, given_total: 0, reserved_points: 0 }],
      [],
      [],
      [
        {
          id: "repo-1",
          owner_name: "co-op/harbour",
          visibility: "PUBLIC",
          active: true,
          unregistered_at: null,
          open_unclaimed_issues: 0,
          repayment_repository: false,
          opening_name: "Offer band",
          actual_name: "Delivered band",
          opening_labels: [
            { label: "moonlit ridge", comparisonPoints: 3, reservePoints: 4 },
            { label: "granite path", comparisonPoints: 6, reservePoints: 8 },
          ],
          unavailable_reason: null,
          reconciliation_state: null,
          reconciliation_last_failure_at: null,
        },
      ],
      [],
      [],
    ]);

    const dashboard = await getDashboard("member-1", { sql });

    expect(dashboard.registeredRepositories).toEqual([
      expect.objectContaining({
        id: "repo-1",
        openingLabels: ["moonlit ridge", "granite path"],
      }),
    ]);
  });

  it("refuses a registered repository whose opening labels are not a list of label entries", async () => {
    const { sql } = sqlHarness([
      [{ settled_balance: 0, earned_total: 0, given_total: 0, reserved_points: 0 }],
      [],
      [],
      [
        {
          id: "repo-1",
          owner_name: "co-op/harbour",
          visibility: "PUBLIC",
          active: true,
          unregistered_at: null,
          open_unclaimed_issues: 0,
          repayment_repository: false,
          opening_name: "Offer band",
          actual_name: "Delivered band",
          opening_labels: "moonlit ridge",
          unavailable_reason: null,
          reconciliation_state: null,
          reconciliation_last_failure_at: null,
        },
      ],
      [],
      [],
    ]);

    await expect(getDashboard("member-1", { sql })).rejects.toThrow("Repository opening labels was not a list of label entries.");
  });

  it("refuses a reconciliation failure time that is not a time at all", async () => {
    const { sql } = sqlHarness(failingRepositoryResponses("the day it broke"));

    await expect(getDashboard("member-1", { sql })).rejects.toThrow("Repository reconciliation failure time was not a timestamp.");
  });

  it("derives headroom from settled balance minus outsider reservations without a default floor", async () => {
    const { sql } = sqlHarness([[{ settled_balance: -2, earned_total: 3, given_total: 5, reserved_points: 7 }], [], [], [], [], []]);

    const dashboard = await getDashboard("member-1", { sql });

    expect(dashboard).toEqual({
      settledBalance: -2,
      creditLimit: 10,
      waitingCredits: { credits: 0, settlements: 0 },
      earnedTotal: 3,
      givenTotal: 5,
      reservedPoints: 7,
      availableHeadroom: -9,
      recentSettlements: [],
      openClaims: [],
      claimedIssues: [],
      unpricedClaims: [],
      unpricedIssues: { total: 0, newest: [] },
      refusedOpeningLabels: [],
      registeredRepositories: [],
      enforcementNotices: [],
      balanceAdjustments: [],
      openAudit: null,
    });
  });

  it("routes every read through the snapshot scope supplied as dependencies.begin", async () => {
    const { sql, captures } = sqlHarness([
      [{ settled_balance: -4, earned_total: 2, given_total: 6, reserved_points: 5 }],
      [],
      [],
      [],
      [],
      [],
    ]);
    const events: string[] = [];
    const begin: DashboardBegin = async (run) => {
      events.push("begin");
      const result = await run(sql);
      events.push("end");
      return result;
    };

    const dashboard = await getDashboard("member-1", { sql, begin });

    expect(events).toEqual(["begin", "end"]);
    expect(dashboard.settledBalance).toBe(-4);
    // All six reads ran inside the supplied scope, through the sql it handed on.
    expect(captures).toHaveLength(6);
  });

  it("projects the account's open audit, and null when none is open", async () => {
    const { sql, captures } = sqlHarness([
      [{ settled_balance: 0, earned_total: 0, given_total: 0, reserved_points: 0 }],
      [],
      [],
      [],
      [],
      [{ id: "audit-1", opened_at: "2026-09-04T00:00:00.000Z" }],
    ]);

    const dashboard = await getDashboard("member-1", { sql });

    expect(dashboard.openAudit).toEqual({ id: "audit-1", openedAt: "2026-09-04T00:00:00.000Z" });
    const auditSql = captures[5]?.text ?? "";
    expect(auditSql).toMatch(/from calibration_audits/i);
    expect(auditSql).toMatch(/where calibration_audits\.account_id = \?\s+and calibration_audits\.state = 'OPEN'/i);
    // The notice rides the open audit alone: nothing in the read consults the
    // enforcement state or any moderator-facing column.
    expect(auditSql).not.toMatch(/enforcement_state|rationale|decision|cohort_|sample_|reporter|moderator/i);
    expect(auditSql).not.toMatch(/encrypted_oauth_token|access_token|webhook_secret|credential/i);
    expect(captures[5]?.values).toEqual(["member-1"]);
  });

  it("leaves the open audit out of the projection when no audit is open", async () => {
    const { sql } = sqlHarness([[{ settled_balance: 0, earned_total: 0, given_total: 0, reserved_points: 0 }], [], [], [], [], []]);

    const dashboard = await getDashboard("member-1", { sql });

    expect(dashboard.openAudit).toBeNull();
  });

  it("projects recent settlement proof links without credentials, secrets, or churn fields", async () => {
    const { sql, captures } = sqlHarness([
      [{ settled_balance: 12, earned_total: 19, given_total: 7, reserved_points: 4 }],
      [
        {
          id: "settlement-9",
          status: "SETTLED",
          repository_name: "co-op/harbour",
          issue_number: 9,
          issue_title: "Close the lock",
          issue_url: "https://github.com/co-op/harbour/issues/9",
          pull_request_number: 12,
          pull_request_title: "Seal the lock",
          pull_request_url: "https://github.com/co-op/harbour/pull/12",
          proof_sha256: proof,
          credits: 4,
          review_rounds: 3,
          settled_at: "2026-09-03T00:00:00.000Z",
        },
      ],
      [],
      [],
      [],
      [],
    ]);

    const dashboard = await getDashboard("member-1", { sql });

    expect(dashboard.recentSettlements).toEqual([
      {
        id: "settlement-9",
        status: "SETTLED", neverClaimed: null,
        repositoryName: "co-op/harbour",
        issueNumber: 9,
        issueTitle: "Close the lock",
        issueUrl: "https://github.com/co-op/harbour/issues/9",
        pullRequestNumber: 12,
        pullRequestTitle: "Seal the lock",
        pullRequestUrl: "https://github.com/co-op/harbour/pull/12",
        proofSha256: proof,
        credits: 4,
        reviewRounds: 3,
        settledAt: "2026-09-03T00:00:00.000Z",
      },
    ]);
    const projectionSql = captures[1]?.text.toLowerCase() ?? "";
    expect(projectionSql).toMatch(/from settlements/);
    expect(projectionSql).not.toMatch(/encrypted_oauth_token|access_token|auth_secret|webhook_secret|credential|churn/);
  });

  it("carries the ledger status into the recent settlement projection, unclaimed included", async () => {
    const { sql, captures } = sqlHarness([
      [{ settled_balance: 12, earned_total: 19, given_total: 7, reserved_points: 4 }],
      [
        {
          id: "settlement-9",
          status: "SETTLED",
          repository_name: "co-op/harbour",
          issue_number: 9,
          issue_title: "Close the lock",
          issue_url: "https://github.com/co-op/harbour/issues/9",
          pull_request_number: 12,
          pull_request_title: "Seal the lock",
          pull_request_url: "https://github.com/co-op/harbour/pull/12",
          proof_sha256: proof,
          credits: 4,
          review_rounds: 3,
          settled_at: "2026-09-03T00:00:00.000Z",
        },
        {
          id: "settlement-7",
          status: "UNCLAIMED",
          repository_name: "co-op/harbour",
          issue_number: 7,
          issue_title: "Dredge the channel",
          issue_url: "https://github.com/co-op/harbour/issues/7",
          pull_request_number: 8,
          pull_request_title: "Dredge it yourself",
          pull_request_url: "https://github.com/co-op/harbour/pull/8",
          proof_sha256: proof,
          credits: 6,
          review_rounds: 0,
          settled_at: "2026-09-01T00:00:00.000Z",
        },
      ],
      [],
      [],
      [],
      [],
    ]);

    const dashboard = await getDashboard("member-1", { sql });

    expect(dashboard.recentSettlements).toEqual([
      expect.objectContaining({ id: "settlement-9", status: "SETTLED", credits: 4 }),
      expect.objectContaining({ id: "settlement-7", status: "UNCLAIMED", credits: 6 }),
    ]);
    const projection = (captures[1]?.text ?? "").match(/^\s*select\s+([\s\S]*?)\s+from\s+settlements\b/i)?.[1] ?? "";
    expect(projection).toMatch(/(?:^|,)\s*settlements\.status::text\s+as\s+status\s*(?:,|$)/i);
  });

  it("rejects a recent settlement row whose status is not a ledger status", async () => {
    const { sql } = sqlHarness([
      [{ settled_balance: 0, earned_total: 0, given_total: 0, reserved_points: 0 }],
      [
        {
          id: "settlement-9",
          status: "MYSTERY",
          repository_name: "co-op/harbour",
          issue_number: 9,
          issue_title: "Close the lock",
          issue_url: "https://github.com/co-op/harbour/issues/9",
          pull_request_number: 12,
          pull_request_title: "Seal the lock",
          pull_request_url: "https://github.com/co-op/harbour/pull/12",
          proof_sha256: proof,
          credits: 4,
          review_rounds: 3,
          settled_at: "2026-09-03T00:00:00.000Z",
        },
      ],
      [],
      [],
      [],
      [],
    ]);

    await expect(getDashboard("member-1", { sql })).rejects.toThrow("Settlement status was invalid.");
  });

  it("orders eligible work by settled sponsor balance descending, then reserve descending and age ascending", async () => {
    const { sql, captures } = sqlHarness([
      [
        {
          id: "issue-old-high",
          repository_name: "co-op/harbour",
          issue_number: 3,
          title: "Older high reserve",
          url: "https://github.com/co-op/harbour/issues/3",
          opening_name: "Promise band",
          opening_label: "delta",
          opening_comparison_points: 6,
          opening_reserve_points: 9,
          asks_outside_repository: false, done_when: null,
          created_at: "2026-09-01T00:00:00.000Z", recorded_at: "2026-09-01T00:00:00.000Z",
        },
        {
          id: "issue-new-high",
          repository_name: "co-op/harbour",
          issue_number: 4,
          title: "Newer high reserve",
          url: "https://github.com/co-op/harbour/issues/4",
          opening_name: "Promise band",
          opening_label: "delta",
          opening_comparison_points: 6,
          opening_reserve_points: 9,
          asks_outside_repository: false, done_when: null,
          created_at: "2026-09-02T00:00:00.000Z", recorded_at: "2026-09-02T00:00:00.000Z",
        },
        {
          id: "issue-low",
          repository_name: "co-op/harbour",
          issue_number: 5,
          title: "Lower reserve",
          url: "https://github.com/co-op/harbour/issues/5",
          opening_name: "Promise band",
          opening_label: "stream",
          opening_comparison_points: 2,
          opening_reserve_points: 4,
          asks_outside_repository: false, done_when: null,
          created_at: "2026-08-30T00:00:00.000Z", recorded_at: "2026-08-30T00:00:00.000Z",
        },
      ],
    ]);

    const issues = await listEligibleIssues("member-1", {}, { sql });

    expect(issues.map((issue) => issue.id)).toEqual(["issue-old-high", "issue-new-high", "issue-low"]);
    // Strip line comments before checking the complete final ordering clause.
    const normalizedQuery = (captures[0]?.text ?? "")
      .split("\n")
      .map((line) => line.split("--", 1)[0])
      .join(" ")
      .trim()
      .replace(/\s+/g, " ")
      .toLowerCase();
    expect(normalizedQuery.slice(normalizedQuery.lastIndexOf("order by "))).toBe(
      "order by ranked.settled_balance desc, ranked.opening_reserve_points desc, ranked.created_at asc, ranked.id asc limit ? offset ?",
    );
    // An unpaginated client sees the first page: default limit 200, offset 0.
    expect(captures[0]?.values?.slice(-2)).toEqual([200, 0]);
  });

  it("derives limit and offset from the requested board page", async () => {
    const { sql, captures } = sqlHarness([[]]);

    await listEligibleIssues("member-1", { page: 3, pageSize: 50 }, { sql });

    expect(captures[0]?.values?.slice(-2)).toEqual([50, 100]);
  });

  it("refuses a board row whose outside-repository mark is not a boolean", async () => {
    const { sql } = sqlHarness([[{
      id: "issue-1", repository_name: "co-op/harbour", issue_number: 1, title: "Mark", url: "https://github.com/co-op/harbour/issues/1",
      opening_name: "Promise band", opening_label: "delta", opening_comparison_points: 1, opening_reserve_points: 1,
      asks_outside_repository: "true", created_at: "2026-09-01T00:00:00.000Z",
    }]]);

    await expect(listEligibleIssues("member-1", {}, { sql })).rejects.toThrow("Outside-repository mark was not a boolean.");
  });

  it.each([7, undefined])("refuses a board row whose done-when statement is %s, neither text nor null", async (doneWhen) => {
    const { sql } = sqlHarness([[{
      id: "issue-1", repository_name: "co-op/harbour", issue_number: 1, title: "Statement", url: "https://github.com/co-op/harbour/issues/1",
      opening_name: "Promise band", opening_label: "delta", opening_comparison_points: 1, opening_reserve_points: 1,
      asks_outside_repository: false, done_when: doneWhen, created_at: "2026-09-01T00:00:00.000Z",
    }]]);

    await expect(listEligibleIssues("member-1", {}, { sql })).rejects.toThrow("Done-when statement was neither text nor null.");
  });

  it("caps the board page size at the documented maximum and floors fractional pages", async () => {
    const { sql, captures } = sqlHarness([[]]);

    await listEligibleIssues("member-1", { page: 2.5, pageSize: 99_999 }, { sql });

    expect(captures[0]?.values?.slice(-2)).toEqual([500, 500]);
  });

  it("clamps a non-positive board page or page size to the smallest page", async () => {
    const { sql, captures } = sqlHarness([[]]);

    await listEligibleIssues("member-1", { page: 0, pageSize: -5 }, { sql });

    expect(captures[0]?.values?.slice(-2)).toEqual([1, 0]);
  });

  it("bounds a huge page's offset to the largest page cut the statement can receive exactly", async () => {
    // At the default size the largest servable page is
    // floor(MAX_SAFE_INTEGER / 200) + 1 = 45035996273705, whose offset
    // 9007199254740800 is the largest safe-integer page cut. A page past the
    // board's end reads as an empty page, never as a query the server rejects
    // (alert 1066's 502 UPSTREAM_FAILURE).
    const { sql, captures } = sqlHarness([[]]);

    await listEligibleIssues("member-1", { page: 1e17 }, { sql });

    expect(captures[0]?.values?.slice(-2)).toEqual([200, 9_007_199_254_740_800]);
  });

  it.each([1e308, Number.MAX_SAFE_INTEGER])(
    "bounds the offset for a page of %s to the same largest page cut",
    async (page) => {
      const { sql, captures } = sqlHarness([[]]);

      await listEligibleIssues("member-1", { page }, { sql });

      expect(captures[0]?.values?.slice(-2)).toEqual([200, 9_007_199_254_740_800]);
    },
  );

  it("applies repository, offered-label, and claim-state filters server side and projects operational context", async () => {
    const { sql, captures } = sqlHarness([
      [
        {
          id: "issue-claimed",
          repository_name: "co-op/harbour",
          sponsor_login: "sponsor",
          issue_number: 8,
          title: "Chart the shoal",
          url: "https://github.com/co-op/harbour/issues/8",
          opening_name: "Offer band",
          opening_label: "shoal",
          opening_comparison_points: 4,
          opening_reserve_points: 6,
          asks_outside_repository: false, done_when: null,
          claim_assignee_github_login: "contributor",
          available_headroom: -3,
          created_at: "2026-09-01T00:00:00.000Z", recorded_at: "2026-09-01T00:00:00.000Z",
        },
      ],
    ]);

    const issues = await listEligibleIssues(
      "member-1",
      { repository: "co-op/harbour", openingLabel: "shoal", claimState: "CLAIMED" },
      { sql },
    );

    expect(issues).toEqual([
      expect.objectContaining({
        sponsorLogin: "sponsor",
        assigneeGitHubLogin: "contributor",
        claimState: "CLAIMED",
        availableHeadroom: -3,
        openingName: "Offer band",
        openingLabel: "shoal",
      }),
    ]);
    expect(captures[0]?.values).toContain("co-op/harbour");
    expect(captures[0]?.values).toContain("shoal");
    expect(captures[0]?.values).toContain("CLAIMED");
  });

  it("returns issue and pull-request proof with the hand-calculated review deduction", async () => {
    const { sql } = sqlHarness([
      [
        {
          id: "settlement-1",
          status: "SETTLED",
          repository_name: "co-op/harbour",
          issue_number: 9,
          issue_title: "Close the lock",
          issue_url: "https://github.com/co-op/harbour/issues/9",
          pull_request_number: 12,
          pull_request_title: "Seal the lock",
          pull_request_url: "https://github.com/co-op/harbour/pull/12",
          proof_sha256: proof,
          opening_comparison_points: 9,
          settled_points: 7,
          review_rounds: 3,
          credits: 4,
          settled_at: "2026-09-03T00:00:00.000Z",
        },
      ],
    ]);

    const settlement = await getSettlementProof("member-1", "settlement-1", { sql });

    expect(settlement).toEqual({
      id: "settlement-1",
      status: "SETTLED",
      repositoryName: "co-op/harbour",
      issueNumber: 9,
      issueTitle: "Close the lock",
      issueUrl: "https://github.com/co-op/harbour/issues/9",
      pullRequestNumber: 12,
      pullRequestTitle: "Seal the lock",
      pullRequestUrl: "https://github.com/co-op/harbour/pull/12",
      proofSha256: proof,
      openingComparisonPoints: 9,
      settledPoints: 7,
      reviewRounds: 3,
      credits: 4,
      settledAt: "2026-09-03T00:00:00.000Z", claimedAt: null, neverClaimed: null, teamName: null,
    });
  });

  it("projects configured rating names, authoritative event evidence, merge SHA, and signed balance effect", async () => {
    const { sql } = sqlHarness([
      [
        {
          id: "settlement-1",
          status: "SETTLED",
          repository_name: "co-op/harbour",
          opening_name: "Offer band",
          actual_name: "Delivered band",
          issue_number: 9,
          issue_title: "Close the lock",
          issue_url: "https://github.com/co-op/harbour/issues/9",
          opening_label: "shoal",
          settled_label: "landed/7",
          settled_label_event_id: "label-event-7",
          settled_label_actor_login: "owner",
          settled_label_applied_at: "2026-09-03T10:00:00.000Z",
          settled_rationale_comment_id: "comment-7",
          settled_rationale_actor_login: "owner",
          settled_rationale_commented_at: "2026-09-03T10:30:00.000Z",
          pull_request_number: 12,
          pull_request_title: "Seal the lock",
          pull_request_url: "https://github.com/co-op/harbour/pull/12",
          merge_commit_oid: "0123456789abcdef0123456789abcdef01234567",
          merged_at: "2026-09-03T11:00:00.000Z",
          proof_sha256: proof,
          opening_comparison_points: 9,
          settled_points: 7,
          review_rounds: 3,
          credits: 4,
          balance_effect: -4,
          settled_at: "2026-09-03T11:00:00.000Z",
        },
      ],
    ]);

    const settlement = await getSettlementProof("member-1", "settlement-1", { sql });

    expect(settlement).toMatchObject({
      openingName: "Offer band",
      actualName: "Delivered band",
      openingLabel: "shoal",
      settledLabel: "landed/7",
      settledLabelEventId: "label-event-7",
      settledRationaleCommentId: "comment-7",
      mergeCommitOid: "0123456789abcdef0123456789abcdef01234567",
      mergedAt: "2026-09-03T11:00:00.000Z",
      balanceEffect: -4,
    });
  });

  it("compares independently returned self-work and outsider calibration samples", async () => {
    const { sql } = sqlHarness([
      [
        {
          github_repository_id: 1,
          github_issue_id: 10,
          github_pull_request_id: 100,
          merged_at: "2026-01-03T00:00:00.000Z",
          proof_sha256: proof,
          offered_difficulty: 5,
          settled_difficulty: 6,
        },
        {
          github_repository_id: 1,
          github_issue_id: 11,
          github_pull_request_id: 101,
          merged_at: "2026-01-04T00:00:00.000Z",
          proof_sha256: proof,
          offered_difficulty: 7,
          settled_difficulty: 5,
        },
      ],
      [
        {
          github_repository_id: 1,
          github_issue_id: 12,
          github_pull_request_id: 102,
          merged_at: "2026-01-05T00:00:00.000Z",
          proof_sha256: proof,
          offered_difficulty: 4,
          settled_difficulty: 7,
        },
        {
          github_repository_id: 1,
          github_issue_id: 13,
          github_pull_request_id: 103,
          merged_at: "2026-01-06T00:00:00.000Z",
          proof_sha256: proof,
          offered_difficulty: 8,
          settled_difficulty: 7,
        },
      ],
    ]);

    const cohorts = await loadCalibrationCohorts("member-1", { sql });
    const comparison = getCalibrationComparison(cohorts);

    expect(comparison).toEqual({
      selfWork: { count: 2, meanDelta: -0.5, medianDelta: -0.5 },
      outsider: { count: 2, meanDelta: 1, medianDelta: 1 },
      differenceBetweenMeans: -1.5,
    });
  });

  it("projects open audits without credential columns", async () => {
    const { sql, captures } = sqlHarness([
      [
        {
          id: "audit-1",
          target_account_id: "account-1",
          target_login: "mira",
          reporter_login: "moderator",
          repository_name: "co-op/harbour",
          opened_at: "2026-09-04T00:00:00.000Z",
          settled_sample_size: 20,
          cohort_statistics: { differenceBetweenMeans: -1.5 },
        },
        { id: "audit-2", target_account_id: "account-2", target_login: "lee", reporter_login: "moderator", repository_name: null,
          opened_at: "2026-09-05T00:00:00.000Z", settled_sample_size: null, cohort_statistics: {}, sample_started_at: null,
          sample_ended_at: null, cited_records: [{ kind: "settlement", id: "settlement-1" }] },
      ],
    ]);

    const audits = await listOpenAudits({ sql });

    expect(audits).toEqual([
      {
        id: "audit-1",
        targetAccountId: "account-1",
        targetLogin: "mira",
        reporterLogin: "moderator",
        repositoryName: "co-op/harbour",
        openedAt: "2026-09-04T00:00:00.000Z",
        settledSampleSize: 20,
        differenceBetweenMeans: -1.5,
        cohortStatistics: { differenceBetweenMeans: -1.5 },
      },
      { id: "audit-2", targetAccountId: "account-2", targetLogin: "lee", reporterLogin: "moderator", repositoryName: null,
        openedAt: "2026-09-05T00:00:00.000Z", settledSampleSize: null, differenceBetweenMeans: 0, cohortStatistics: {},
        citedRecords: [{ kind: "settlement", id: "settlement-1" }] },
    ]);
    const projectedSql = captures.map((capture) => capture.text).join("\n").toLowerCase();
    expect(projectedSql).not.toMatch(/encrypted_oauth_token|access_token|auth_secret|webhook_secret|credential/);
  });

  it("projects reproducible audit evidence, enforcement history, and recalibrating accounts", async () => {
    const cohortDefinition = {
      sampleStartedAt: "2026-01-01T00:00:00.000Z",
      sampleEndedAt: "2026-02-01T00:00:00.000Z",
      selfWorkPairs: [{ githubIssueId: 1, mergedAt: "2026-01-03T00:00:00.000Z" }],
      outsiderSettlementPairs: [{ githubIssueId: 2, mergedAt: "2026-01-04T00:00:00.000Z" }],
    };
    const cohortStatistics = {
      selfWork: { count: 1, meanDelta: 1, medianDelta: 1 },
      outsider: { count: 1, meanDelta: -1, medianDelta: -1 },
      differenceBetweenMeans: 2,
    };
    const { sql, captures } = sqlHarness([
      [
        {
          id: "audit-1",
          target_account_id: "account-1",
          target_login: "mira",
          reporter_login: "moderator",
          repository_name: null,
          state: "OPEN",
          prior_enforcement_state: "ACTIVE",
          opened_at: "2026-09-04T00:00:00.000Z",
          sample_started_at: "2026-01-01T00:00:00.000Z",
          sample_ended_at: "2026-02-01T00:00:00.000Z",
          settled_sample_size: 1,
          cohort_definition: cohortDefinition,
          cohort_statistics: cohortStatistics,
        },
      ],
      [
        {
          id: "event-1",
          target_account_id: "account-1",
          target_login: "mira",
          actor_login: "moderator",
          prior_state: "ACTIVE",
          new_state: "UNDER_AUDIT",
          reason: "Review opened.",
          recalibration_plan: null,
          created_at: "2026-09-04T00:00:00.000Z",
        },
      ],
      [
        {
          id: "account-2",
          github_login: "quinn",
          confirmed_miscalibration_count: 2,
        },
      ],
      [
        {
          id: "account-3",
          github_login: "riley",
          confirmed_miscalibration_count: 3,
        },
      ],
      [{ enforcement_state: "RECALIBRATING", id: "event-2", prior_state: "ACTIVE", new_state: "RECALIBRATING",
        owner_sanction_event_id: "event-1", owner_id: "account-4", owner_login: "lead", confirmed_audit_id: null, contested_event_id: null }],
      [{ enforcement_state: "BANNED", id: null }],
    ]);

    const [audits, history, recalibrating, banned] = await Promise.all([
      listOpenAudits({ sql }),
      listEnforcementHistory({ sql }),
      listRecalibratingAccounts({ sql }),
      listBannedAccounts({ sql }),
    ]);

    expect(audits[0]).toMatchObject({
      cohortDefinition,
      cohortStatistics,
      sampleStartedAt: "2026-01-01T00:00:00.000Z",
      sampleEndedAt: "2026-02-01T00:00:00.000Z",
    });
    expect(history[0]).toMatchObject({ targetLogin: "mira", newState: "UNDER_AUDIT" });
    expect(recalibrating[0]).toEqual({ id: "account-2", githubLogin: "quinn", confirmedPatternCount: 2, ownSanction: false, ownerLogins: ["lead"] });
    expect(banned[0]).toEqual({ id: "account-3", githubLogin: "riley", confirmedPatternCount: 3, ownSanction: true, ownerLogins: [] });
    expect(captures.map((capture) => capture.text).join("\n").toLowerCase()).not.toMatch(
      /encrypted_oauth_token|access_token|webhook_secret|credential/,
    );
  });
});

describe("calibration comparison per repository", () => {
  // The two registered repositories do not share an opening scale, so a pooled
  // mean mixes two measurements. These fixtures keep every repository's rows
  // distinguishable so a mis-grouped row lands in the wrong entry loudly.
  function selfWorkRow(
    repositoryId: number,
    repositoryName: string,
    issueId: number,
    offered: number,
    settled: number,
  ) {
    return {
      github_repository_id: repositoryId,
      repository_name: repositoryName,
      github_issue_id: issueId,
      github_pull_request_id: issueId + 900,
      merged_at: "2026-01-03T00:00:00.000Z",
      proof_sha256: proof,
      offered_difficulty: offered,
      settled_difficulty: settled,
    };
  }

  const harbour = "co-op/harbour";
  const lighthouse = "co-op/lighthouse";
  // Alphabetically first but identified last: a grouping or sort by
  // repository_name instead of github_repository_id reorders this repository
  // to the front, which is what makes this test able to tell the two apart.
  const anchor = "co-op/anchor";

  it("returns one entry per repository, ordered by GitHub repository identifier", async () => {
    const { sql } = sqlHarness([
      [
        selfWorkRow(9, anchor, 30, 4, 6),
        selfWorkRow(7, lighthouse, 20, 4, 8),
        selfWorkRow(2, harbour, 10, 5, 6),
      ],
      [selfWorkRow(2, harbour, 12, 4, 7)],
    ]);

    const cohorts = await loadCalibrationCohorts("member-1", { sql });
    const entries = getCalibrationComparisonByRepository(cohorts);

    expect(entries.map((entry) => entry.repositoryName)).toEqual([harbour, lighthouse, anchor]);
  });

  it("counts each repository's pairs against that repository's rows alone", async () => {
    const { sql } = sqlHarness([
      [
        selfWorkRow(2, harbour, 10, 5, 6),
        selfWorkRow(2, harbour, 11, 7, 5),
        selfWorkRow(7, lighthouse, 20, 4, 8),
      ],
      [
        selfWorkRow(2, harbour, 12, 4, 7),
        selfWorkRow(2, harbour, 13, 8, 7),
      ],
    ]);

    const cohorts = await loadCalibrationCohorts("member-1", { sql });
    const entries = getCalibrationComparisonByRepository(cohorts);

    expect(entries).toEqual([
      {
        githubRepositoryId: 2,
        repositoryName: harbour,
        comparison: {
          selfWork: { count: 2, meanDelta: -0.5, medianDelta: -0.5 },
          outsider: { count: 2, meanDelta: 1, medianDelta: 1 },
          differenceBetweenMeans: -1.5,
        },
      },
      {
        githubRepositoryId: 7,
        repositoryName: lighthouse,
        comparison: {
          selfWork: { count: 1, meanDelta: 4, medianDelta: 4 },
          outsider: { count: 0, meanDelta: 0, medianDelta: 0 },
          differenceBetweenMeans: null,
        },
      },
    ]);
  });

  it("keeps a repository whose outsider cohort is empty, with no difference between means", async () => {
    const { sql } = sqlHarness([
      [
        selfWorkRow(2, harbour, 10, 5, 6),
        selfWorkRow(7, lighthouse, 20, 4, 8),
      ],
      [selfWorkRow(2, harbour, 12, 4, 7)],
    ]);

    const cohorts = await loadCalibrationCohorts("member-1", { sql });
    const entries = getCalibrationComparisonByRepository(cohorts);

    const lighthouseEntry = entries.find((entry) => entry.repositoryName === lighthouse);
    expect(lighthouseEntry?.comparison.outsider.count).toBe(0);
    expect(lighthouseEntry?.comparison.differenceBetweenMeans).toBeNull();
    expect(lighthouseEntry?.comparison.selfWork.count).toBe(1);
  });

  it("keeps a repository the account has only outsider settlements in", async () => {
    const { sql } = sqlHarness([[selfWorkRow(2, harbour, 10, 5, 6)], [selfWorkRow(7, lighthouse, 20, 4, 7)]]);

    const cohorts = await loadCalibrationCohorts("member-1", { sql });
    const entries = getCalibrationComparisonByRepository(cohorts);

    const lighthouseEntry = entries.find((entry) => entry.repositoryName === lighthouse);
    expect(lighthouseEntry?.comparison.selfWork.count).toBe(0);
    expect(lighthouseEntry?.comparison.outsider.count).toBe(1);
    expect(lighthouseEntry?.comparison.differenceBetweenMeans).toBeNull();
  });

  // The breakdown is a partition of the pooled comparison, not a second
  // selection: every pooled pair belongs to exactly one repository entry, and
  // the pooled mean is the per-repository means weighted by their counts. Both
  // views derive from the one selection, so these properties pin the
  // derivation arithmetic itself.
  describe("as a partition of the pooled comparison", () => {
    const selfWorkRows = [selfWorkRow(2, harbour, 10, 5, 6), selfWorkRow(2, harbour, 11, 7, 5), selfWorkRow(7, lighthouse, 20, 4, 8)];
    const outsiderRows = [
      selfWorkRow(2, harbour, 12, 4, 7),
      selfWorkRow(2, harbour, 13, 8, 7),
      selfWorkRow(7, lighthouse, 21, 4, 6),
      selfWorkRow(7, lighthouse, 22, 4, 6),
    ];

    async function bothViews() {
      const cohorts = await loadCalibrationCohorts("member-1", { sql: sqlHarness([selfWorkRows, outsiderRows]).sql });
      const pooled = getCalibrationComparison(cohorts);
      const entries = getCalibrationComparisonByRepository(cohorts);
      return { pooled, entries };
    }

    it("sums each cohort's per-repository counts back to the pooled count", async () => {
      const { pooled, entries } = await bothViews();

      const summed = (cohort: "selfWork" | "outsider") => entries.reduce((total, entry) => total + entry.comparison[cohort].count, 0);
      expect(summed("selfWork")).toBe(pooled.selfWork.count);
      expect(summed("outsider")).toBe(pooled.outsider.count);
    });

    it("recovers the pooled mean as the count-weighted mean of the per-repository means", async () => {
      const { pooled, entries } = await bothViews();

      for (const cohort of ["selfWork", "outsider"] as const) {
        const counts = entries.map((entry) => entry.comparison[cohort].count);
        expect(counts.every((count) => count > 0)).toBe(true);
        const weighted =
          entries.reduce(
            (total, entry) => total + entry.comparison[cohort].count * entry.comparison[cohort].meanDelta,
            0,
          ) / counts.reduce((total, count) => total + count, 0);
        expect(weighted).toBeCloseTo(pooled[cohort].meanDelta, 12);
      }
    });
  });

  // The projections derive from the one selection loadCalibrationCohorts
  // runs, so the predicates are identical by construction. What a pin can
  // still lose is the account the selection binds: placeholder-rendered SQL
  // text cannot see a bound value — the harness records strings.join("?") —
  // so the captured bound values are asserted outright. The member's own
  // account id is bound once in the self-work query (user_id = account) and
  // twice in the outsider one (debtor_id = account and creditor_id <>
  // account); a selection reading another member's rows fails here.
  it("selects both cohorts under the account's own predicates", async () => {
    const capturedValues = async (
      run: (accountId: string, dependencies: { sql: DashboardSql }) => Promise<unknown>,
    ) => {
      const { sql, captures } = sqlHarness([[], []]);
      await run("member-1", { sql });
      return captures.map((capture) => capture.values);
    };

    expect(await capturedValues(loadCalibrationCohorts)).toEqual([["member-1"], ["member-1", "member-1"]]);
  });

  // Both projections derive from one cohort loader, so neither runs a
  // selection of its own: each request runs the two cohort selections once,
  // not once per projection. The stub records every statement and scripts
  // exactly one answer pair: a second selection has no answer left and fails
  // the harness loudly, and the count below pins that outright.
  describe("one cohort selection for both projections", () => {
    it("reads each cohort once and derives both projections from that one selection", async () => {
      const selfWorkRows = [selfWorkRow(2, harbour, 10, 5, 6), selfWorkRow(7, lighthouse, 20, 4, 8)];
      const outsiderRows = [selfWorkRow(2, harbour, 12, 4, 7), selfWorkRow(7, lighthouse, 21, 4, 6)];
      const { sql, captures } = sqlHarness([selfWorkRows, outsiderRows]);

      const cohorts = await loadCalibrationCohorts("member-1", { sql });
      const pooled = getCalibrationComparison(cohorts);
      const entries = getCalibrationComparisonByRepository(cohorts);

      expect(captures).toHaveLength(2);
      expect(
        captures.map((capture) =>
          capture.text.includes("from self_work_calibrations")
            ? "self_work_calibrations"
            : capture.text.includes("from settlements")
              ? "settlements"
              : "unknown",
        ),
      ).toEqual(["self_work_calibrations", "settlements"]);

      // Both projections consumed the loader's own result — the same object,
      // handed to each unchanged, so the breakdown is a partition of a
      // comparison drawn from one committed state.
      expect(cohorts.selfWorkRows).toEqual(selfWorkRows);
      expect(cohorts.outsiderRows).toEqual(outsiderRows);
      expect(pooled.selfWork.count).toBe(2);
      expect(pooled.outsider.count).toBe(2);
      expect(entries.map((entry) => entry.repositoryName)).toEqual([harbour, lighthouse]);
      expect(entries.map((entry) => entry.comparison.selfWork.count)).toEqual([1, 1]);
      expect(entries.map((entry) => entry.comparison.outsider.count)).toEqual([1, 1]);
    });
  });
});

describe("ambiguous claim assignee sentinel", () => {
  // The reserved sentinel login marks an issue GitHub reports with two or more
  // assignees. These pins hold the conservative contract where they can fail:
  // no sentinel reference in the captured SQL text or in the captured bound
  // values — the fake sql interpolates parameters out of the text — and the
  // nullity contract itself behaviorally pinned against real Postgres below.
  it("keeps a sentinel-assigned issue off the open available-work board and projects it as claimed", async () => {
    const { sql, captures } = sqlHarness([
      [
        {
          id: "issue-ambiguous",
          repository_name: "co-op/harbour",
          sponsor_login: "sponsor",
          issue_number: 8,
          title: "Chart the double crew",
          url: "https://github.com/co-op/harbour/issues/8",
          opening_name: "Promise band",
          opening_label: "delta",
          opening_comparison_points: 3,
          opening_reserve_points: 6,
          asks_outside_repository: false, done_when: null,
          claim_assignee_github_login: AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN,
          available_headroom: -3,
          created_at: "2026-09-01T00:00:00.000Z", recorded_at: "2026-09-01T00:00:00.000Z",
        },
      ],
    ]);

    const issues = await listEligibleIssues("member-1", {}, { sql });

    expect(issues).toEqual([expect.objectContaining({ claimState: "CLAIMED", assigneeGitHubLogin: AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN })]);
    // The OPEN board's exclusion runs on the column's nullity, and the sentinel
    // is a non-null value, so it never passes this filter. Special-casing the
    // sentinel here would wave an ambiguous claim back onto the board — in the
    // SQL text or as a bound value, which the text alone cannot see.
    const openBoardSql = captures[0]?.text.toLowerCase() ?? "";
    expect(openBoardSql).toContain("claim_assignee_github_login is null");
    expect(openBoardSql).not.toContain(AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN);
    expect(captures[0]?.values).not.toContain(AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN);
  });

  it("reserves the sponsor's exposure for an ambiguous claim as an outsider reservation", async () => {
    const { sql, captures } = sqlHarness([
      [{ settled_balance: 0, earned_total: 0, given_total: 0, reserved_points: 0 }],
      [],
      [],
      [],
      [],
      [],
    ]);

    await getDashboard("sponsor-1", { sql });

    // The reservation totals every non-null assignee that is not the sponsor,
    // and the sentinel login is never the sponsor's, so it reserves. A
    // carve-out for the sentinel would release exposure the claim already
    // took — in the SQL text or as a bound value, which the text alone
    // cannot see.
    const reservedSql = captures[0]?.text.toLowerCase() ?? "";
    expect(reservedSql).toContain("issues.claim_assignee_github_login is not null");
    // WHO claims is the immutable account id: the sentinel is a non-null login
    // whose id is null, and null is distinct from the sponsor's id, so an
    // ambiguous claim reserves without the SQL ever naming the sentinel.
    expect(reservedSql).toContain("issues.claim_assignee_github_user_id is distinct from sponsors.github_user_id");
    expect(reservedSql).not.toContain(AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN);
    expect(captures[0]?.values).not.toContain(AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN);
  });

  it("reserves exposure for an ambiguous claim inside the eligible-work headroom projection", async () => {
    const { sql, captures } = sqlHarness([
      [
        {
          id: "issue-ambiguous",
          repository_name: "co-op/harbour",
          sponsor_login: "sponsor",
          issue_number: 8,
          title: "Chart the double crew",
          url: "https://github.com/co-op/harbour/issues/8",
          opening_name: "Promise band",
          opening_label: "delta",
          opening_comparison_points: 3,
          opening_reserve_points: 6,
          asks_outside_repository: false, done_when: null,
          claim_assignee_github_login: AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN,
          available_headroom: -3,
          created_at: "2026-09-01T00:00:00.000Z", recorded_at: "2026-09-01T00:00:00.000Z",
        },
      ],
    ]);

    await listEligibleIssues("member-1", {}, { sql });

    // The headroom subquery mirrors the dashboard reservation over the sponsor's
    // repositories; the same no-carve-out pin applies there, in the SQL text
    // and in the captured bound values.
    const headroomSql = captures[0]?.text.toLowerCase() ?? "";
    expect(headroomSql).toContain("issues.claim_assignee_github_login is not null");
    // Same identity pricing as the dashboard reservation: the sentinel login's
    // null id is distinct from the sponsor's id, so it reserves.
    expect(headroomSql).toContain("issues.claim_assignee_github_user_id is distinct from sponsors.github_user_id");
    expect(headroomSql).not.toContain(AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN);
    expect(captures[0]?.values).not.toContain(AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN);
  });
});

describe("ambiguous claim sentinel against PostgreSQL", () => {
  let database: StartedPostgres | undefined;
  let sql: Sql;

  beforeAll(async () => {
    database = await startPostgresContainer({ database: "sentinel", user: "test", password: "test" });
    sql = postgres(database.databaseUrl, { max: 1 });
    // Minimal relations let the production queries run with independently chosen parties.
    await sql.unsafe(`
      create table users (id text primary key, github_login text, github_user_id bigint, enforcement_state text);
      create table user_forge_identities (id text primary key, user_id text, provider text, instance_url text, forge_user_id bigint);
      create table registered_repositories (
        id text primary key,
        github_repository_id bigint default 1,
        provider text default 'github',
        instance_url text,
        forge_project_id bigint,
        owner_name text,
        sponsor_id text,
        active boolean, unregistered_at timestamptz, sanction_deactivated_at timestamptz,
        visibility text,
        unavailable_reason text,
        difficulty_scheme jsonb
      );
      create table issues (
        id text primary key,
        repository_id text,
        issue_number integer,
        title text,
        url text,
        state text,
        opening_label text,
        opening_comparison_points integer,
        opening_reserve_points integer,
        claim_assignee_github_login text,
        claim_assignee_github_user_id bigint,
        created_at timestamptz, forge_created_at timestamptz,
        asks_outside_repository boolean not null default false, done_when text
      );
      create table balances (account_id text, balance integer);
      create table repository_policy_violations (repository_id text, violation jsonb);
      create table repository_reconciliation_evidence_facts (repository_id text, kind text, subject_key text, payload jsonb);
      create table account_credit_limits (account_id text, repaid_debt numeric, credit_limit numeric);
      create table ledger_entries (account_id text, amount integer);
      create table settlements (
        id text primary key,
        issue_id text,
        pull_request_id text,
        creditor_github_login text, creditor_github_user_id bigint,
        creditor_id text,
        debtor_id text,
        status text,
        proof_sha256 text,
        opening_comparison_points integer,
        settled_points integer,
        review_rounds integer,
        credits integer,
        created_at timestamptz, claimed_at timestamptz,
        team_id text
      );
      create table pull_requests (
        id text primary key,
        repository_id text,
        pull_request_number integer,
        title text,
        url text,
        merge_commit_oid text,
        merged_at timestamptz,
        proof_sha256 text
      );
      create table moderation_credit_adjustments (
        id text primary key,
        moderation_event_id text,
        target_account_id text,
        reason text,
        created_at timestamptz
      );
      create table moderation_credit_adjustment_lines (
        adjustment_id text,
        settlement_id text,
        creditor_id text,
        team_id text,
        amount integer
      );
      create table team_distributions (id text primary key, team_id text, member_id text, points integer, created_at timestamptz);
      create table closed_pr_dispute_requests (id text primary key, pull_request_id text, issue_id text, landed_pull_request_id text, decision text, decided_reason text, decided_at timestamptz);
      create table dispute_credit_adjustments (
        id text primary key, dispute_id text, target_account_id text, created_at timestamptz
      );
      create table dispute_credit_adjustment_lines (
        id text primary key, adjustment_id text, settlement_id text, creditor_id text, amount integer
      );
      create table repository_reconciliation_jobs (repository_id text, state text, last_failure_at timestamptz);
      create table moderation_events (
        id text primary key,
        target_user_id text,
        actor_id text,
        prior_state text,
        new_state text,
        reason text,
        recalibration_plan jsonb,
        dispute_request_id text, contest_request_id text,
        created_at timestamptz
      );
      create table calibration_audits (
        id text primary key,
        account_id text,
        state text,
        opened_at timestamptz
      );
    `);
  });

  beforeEach(async () => {
    await sql.unsafe(`
      truncate users, registered_repositories, issues, balances;
      insert into users values ('sponsor', 'grace', 901, 'ACTIVE'), ('member', 'ada', 902, 'ACTIVE');
      insert into registered_repositories (id, owner_name, sponsor_id, active, visibility, difficulty_scheme) values
        ('repo', 'co-op/harbour', 'sponsor', true, 'PUBLIC', '{"openingName":"Promise band","actualName":"Delivered band","openingLabels":[{"label":"shoal","comparisonPoints":3,"reservePoints":4}]}');
      insert into issues values
        ('open', 'repo', 1, 'Open work', 'https://github.com/co-op/harbour/issues/1', 'OPEN', 'delta', 3, 5, null, null, '2026-09-01T00:00:00Z'),
        ('claimed', 'repo', 2, 'Outsider work', 'https://github.com/co-op/harbour/issues/2', 'OPEN', 'delta', 3, 6, 'outsider', 202, '2026-09-01T00:00:00Z'),
        ('ambiguous', 'repo', 3, 'Ambiguous work', 'https://github.com/co-op/harbour/issues/3', 'OPEN', 'delta', 3, 9, '${AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN}', null, '2026-09-01T00:00:00Z'),
        ('closed-ambiguous', 'repo', 4, 'Closed ambiguous work', 'https://github.com/co-op/harbour/issues/4', 'CLOSED', 'delta', 3, 99, '${AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN}', null, '2026-09-01T00:00:00Z');
      insert into balances values ('sponsor', 100);
    `);
  });

  afterAll(async () => {
    await sql?.end();
    await database?.container.stop();
  });

  it("keeps a sentinel-assigned issue off the open board, claims it, and reserves it against the sponsor", async () => {
    const openBoard = await listEligibleIssues("member", {}, { sql: sql as unknown as DashboardSql });
    expect(openBoard.map((row) => row.id)).toEqual(["open"]);
    // The sentinel counts as outsider exposure inside the sponsor headroom: the
    // sponsor's 100 balance minus the claimed (6) and ambiguous (9) reserves.
    expect(openBoard.map((row) => row.availableHeadroom)).toEqual([85]);

    const claimedBoard = await listEligibleIssues("member", { claimState: "CLAIMED" }, { sql: sql as unknown as DashboardSql });
    expect(claimedBoard.map((row) => row.id)).toEqual(["ambiguous", "claimed"]);
    expect(claimedBoard.map((row) => row.claimState)).toEqual(["CLAIMED", "CLAIMED"]);
    expect(claimedBoard.map((row) => row.assigneeGitHubLogin)).toEqual([AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN, "outsider"]);

    const dashboard = await getDashboard("sponsor", { sql: sql as unknown as DashboardSql });
    // claimed (6) + ambiguous (9) reserve; the closed ambiguous issue releases.
    expect(dashboard.reservedPoints).toBe(15);
    expect(dashboard.availableHeadroom).toBe(85);
    const ambiguousClaim = dashboard.openClaims.find((claim) => claim.id === "ambiguous");
    expect(ambiguousClaim?.assigneeGitHubLogin).toBe(AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN);
  });

  it("keeps an unavailable repository's issue off the board and returns it when the repository recovers", async () => {
    // NOT_PUBLIC leaves active = true on purpose — flipping active would end
    // the sweep's crawl and with it the automatic recovery — so the board
    // filters on the unavailability word itself. Clearing it (the sweep does
    // this when the repository verifies public again) returns the issue,
    // simulated here with the direct update.
    await sql.unsafe(`
      insert into registered_repositories (id, github_repository_id, owner_name, sponsor_id, active, visibility, unavailable_reason, difficulty_scheme)
      values ('repo-unavailable', 921001, 'co-op/private-harbour', 'sponsor', true, 'PRIVATE', 'NOT_PUBLIC',
        '{"openingName":"Promise band","actualName":"Delivered band","openingLabels":[{"label":"shoal","comparisonPoints":3,"reservePoints":4}]}')
    `);
    await sql.unsafe(`
      insert into issues (id, repository_id, issue_number, title, url, state, opening_label,
        opening_comparison_points, opening_reserve_points, claim_assignee_github_login,
        claim_assignee_github_user_id, created_at)
      values ('unavailable-open', 'repo-unavailable', 10, 'Private harbour work',
        'https://github.com/co-op/private-harbour/issues/10', 'OPEN', 'delta', 3, 4, null, null, '2026-09-01T00:00:00Z')
    `);

    const boardWhileUnavailable = await listEligibleIssues("member", {}, { sql: sql as unknown as DashboardSql });
    expect(boardWhileUnavailable.map((row) => row.id)).toEqual(["open"]);

    await sql.unsafe(`update registered_repositories set unavailable_reason = null where id = 'repo-unavailable'`);

    const boardAfterRecovery = await listEligibleIssues("member", {}, { sql: sql as unknown as DashboardSql });
    expect(boardAfterRecovery.map((row) => row.id)).toEqual(["open", "unavailable-open"]);
  });

  it("does not spend an exhausted sponsor's repayment slot on an unavailable repository's issue", async () => {
    // The repayment CTE nominates before the presentation filters, so the
    // unavailability exclusion has to sit inside the CTE: otherwise an
    // unavailable repository's issue takes the one slot an exhausted sponsor
    // has and displaces the issue that should have been nominated.
    await sql.unsafe(`insert into users values ('exhausted', 'sol', 903, 'ACTIVE')`);
    await sql.unsafe(`insert into balances values ('exhausted', -50)`);
    await sql.unsafe(`
      insert into registered_repositories (id, github_repository_id, owner_name, sponsor_id, active, visibility, unavailable_reason, difficulty_scheme)
      values
        ('repo-repayment-available', 921002, 'co-op/open-bay', 'exhausted', true, 'PUBLIC', null,
          '{"openingName":"Promise band","actualName":"Delivered band","openingLabels":[{"label":"shoal","comparisonPoints":3,"reservePoints":4}]}'),
        ('repo-repayment-unavailable', 921003, 'co-op/closed-bay', 'exhausted', true, 'PRIVATE', 'NOT_PUBLIC',
          '{"openingName":"Promise band","actualName":"Delivered band","openingLabels":[{"label":"shoal","comparisonPoints":3,"reservePoints":4}]}')
    `);
    await sql.unsafe(`
      insert into issues (id, repository_id, issue_number, title, url, state, opening_label,
        opening_comparison_points, opening_reserve_points, claim_assignee_github_login,
        claim_assignee_github_user_id, created_at)
      values
        ('repayment-unavailable', 'repo-repayment-unavailable', 11, 'Closed bay work',
          'https://github.com/co-op/closed-bay/issues/11', 'OPEN', 'delta', 3, 2, null, null, '2026-08-31T00:00:00Z'),
        ('repayment-unavailable-claimed', 'repo-repayment-unavailable', 13, 'Closed bay outsider work',
          'https://github.com/co-op/closed-bay/issues/13', 'OPEN', 'delta', 3, 2, 'outsider', 203, '2026-08-30T00:00:00Z'),
        ('repayment-available', 'repo-repayment-available', 12, 'Open bay work',
          'https://github.com/co-op/open-bay/issues/12', 'OPEN', 'delta', 3, 5, null, null, '2026-09-01T00:00:00Z')
    `);

    const board = await listEligibleIssues("member", {}, { sql: sql as unknown as DashboardSql });

    // The available repository's issue takes the repayment slot; the
    // unavailable repository's unclaimed opening stays off the open board,
    // and its claimed issue stays off the claimed board — the unavailability
    // filter holds in both claim states, not only through the repayment
    // nomination.
    expect(board.map((row) => row.id)).toEqual(["open", "repayment-available"]);
    const claimedBoard = await listEligibleIssues("member", { claimState: "CLAIMED" }, { sql: sql as unknown as DashboardSql });
    expect(claimedBoard.map((row) => row.id)).toEqual(["ambiguous", "claimed"]);
  });
});

/** The five dashboard responses, carrying one failing repository whose failure time is the argument. */
function failingRepositoryResponses(lastFailureAt: unknown): unknown[][] {
  return [
    [{ settled_balance: 0, earned_total: 0, given_total: 0, reserved_points: 0 }],
    [],
    [],
    [
      {
        id: "repo-1",
        owner_name: "co-op/harbour",
        visibility: "PUBLIC",
        active: true, unregistered_at: null, open_unclaimed_issues: 0, repayment_repository: false,
        opening_name: "Offer band",
        actual_name: "Delivered band",
        opening_labels: [{ label: "shoal", comparisonPoints: 3, reservePoints: 4 }],
        unavailable_reason: null,
        reconciliation_state: "FAILED",
        reconciliation_last_failure_at: lastFailureAt,
      },
    ],
    [],
    [],
  ];
}

describe("settlement history", () => {
  it("lists every settlement the account is party to, newest first, without hiding unsettled work", async () => {
    const { sql, captures } = sqlHarness([
      [
        {
          id: "settlement-9",
          status: "SETTLED",
          repository_name: "co-op/harbour",
          issue_number: 9,
          issue_title: "Close the lock",
          issue_url: "https://github.com/co-op/harbour/issues/9",
          credits: 4,
          review_rounds: 3,
          balance_effect: 4,
          settled_at: "2026-09-03T00:00:00.000Z",
        },
        {
          id: "settlement-8",
          status: "UNSETTLED",
          repository_name: "co-op/harbour",
          issue_number: 8,
          issue_title: "Chart the shoal",
          issue_url: "https://github.com/co-op/harbour/issues/8",
          credits: 0,
          review_rounds: 1,
          balance_effect: 0,
          settled_at: "2026-09-02T00:00:00.000Z",
        },
        {
          id: "settlement-7",
          status: "UNCLAIMED",
          repository_name: "co-op/harbour",
          issue_number: 7,
          issue_title: "Dredge the channel",
          issue_url: "https://github.com/co-op/harbour/issues/7",
          credits: 6,
          review_rounds: 0,
          balance_effect: -6,
          settled_at: "2026-09-01T00:00:00.000Z",
        },
      ],
    ]);

    const settlements = await listSettlementHistory("member-1", { sql });

    expect(settlements).toEqual([
      {
        id: "settlement-9",
        status: "SETTLED",
        repositoryName: "co-op/harbour",
        issueNumber: 9,
        issueTitle: "Close the lock",
        issueUrl: "https://github.com/co-op/harbour/issues/9",
        credits: 4,
        reviewRounds: 3,
        balanceEffect: 4, reversed: false, claimedAt: null, neverClaimed: null, teamName: null,
        settledAt: "2026-09-03T00:00:00.000Z",
      },
      {
        id: "settlement-8",
        status: "UNSETTLED",
        repositoryName: "co-op/harbour",
        issueNumber: 8,
        issueTitle: "Chart the shoal",
        issueUrl: "https://github.com/co-op/harbour/issues/8",
        credits: 0,
        reviewRounds: 1,
        balanceEffect: 0, reversed: false, claimedAt: null, neverClaimed: null, teamName: null,
        settledAt: "2026-09-02T00:00:00.000Z",
      },
      {
        id: "settlement-7",
        status: "UNCLAIMED",
        repositoryName: "co-op/harbour",
        issueNumber: 7,
        issueTitle: "Dredge the channel",
        issueUrl: "https://github.com/co-op/harbour/issues/7",
        credits: 6,
        reviewRounds: 0,
        balanceEffect: -6, reversed: false, claimedAt: null, neverClaimed: null, teamName: null,
        settledAt: "2026-09-01T00:00:00.000Z",
      },
    ]);
    const query = captures[0]?.text ?? "";
    expect(query).not.toMatch(/status in/i);
    expect(captures[0]?.values).toContain("member-1");
  });

  it("selects both sides of the settlement and reads one page of the list", async () => {
    const { sql, captures } = sqlHarness([[]]);

    const settlements = await listSettlementHistory("member-1", { sql, page: 2 });

    expect(settlements).toEqual([]);
    const query = captures[0]?.text ?? "";
    expect(query).toMatch(/settlements\.creditor_id = \?/);
    expect(query).toMatch(/settlements\.debtor_id = \?/);
    expect(query).toMatch(/limit \? offset \?/i);
    expect(captures[0]?.values.slice(-2)).toEqual([SETTLEMENT_HISTORY_LIMIT, SETTLEMENT_HISTORY_LIMIT]);
    expect(SETTLEMENT_HISTORY_LIMIT).toBeGreaterThan(5);
  });

  it("rejects a settlement row whose status is not a ledger status", async () => {
    const { sql } = sqlHarness([
      [
        {
          id: "settlement-9",
          status: "MYSTERY",
          repository_name: "co-op/harbour",
          issue_number: 9,
          issue_title: "Close the lock",
          issue_url: "https://github.com/co-op/harbour/issues/9",
          credits: 4,
          review_rounds: 3,
          balance_effect: 4,
          settled_at: "2026-09-03T00:00:00.000Z",
        },
      ],
    ]);

    await expect(listSettlementHistory("member-1", { sql })).rejects.toThrow("Settlement status was invalid.");
  });
});

describe("audit targeting", () => {
  it("projects every account with its pair counts and any open audit, reading driver strings as numbers", async () => {
    const { sql } = sqlHarness([
      [
        {
          id: "account-1",
          github_login: "mira",
          github_user_id: "101",
          enforcement_state: "ACTIVE",
          self_work_pair_count: "12",
          outsider_pair_count: "11",
          open_audit_id: "audit-1",
        },
        {
          id: "account-2",
          github_login: "quinn",
          github_user_id: 102,
          enforcement_state: "RECALIBRATING",
          self_work_pair_count: 0,
          outsider_pair_count: 3,
          open_audit_id: null,
        },
      ],
    ]);

    const candidates = await listAuditCandidates({ sql });

    expect(candidates).toEqual([
      {
        id: "account-1",
        githubLogin: "mira",
        githubUserId: 101,
        enforcementState: "ACTIVE",
        selfWorkPairCount: 12,
        outsiderPairCount: 11,
        openAuditId: "audit-1",
      },
      {
        id: "account-2",
        githubLogin: "quinn",
        githubUserId: 102,
        enforcementState: "RECALIBRATING",
        selfWorkPairCount: 0,
        outsiderPairCount: 3,
        openAuditId: null,
      },
    ]);
  });

  it("counts the pairs the calibration comparison counts, unwindowed and unscoped, ordered by login", async () => {
    const { sql, captures } = sqlHarness([[]]);

    const candidates = await listAuditCandidates({ sql });

    expect(candidates).toEqual([]);
    const query = captures[0]?.text ?? "";
    expect(query).toMatch(/from users/i);
    expect(query).toMatch(/group by self_work_calibrations\.user_id/i);
    expect(query).toMatch(/as self_work on self_work\.user_id = users\.id/i);
    expect(query).toMatch(/self_work_calibrations\.actual_points is not null/i);
    expect(query).toMatch(/pull_requests\.proof_sha256 is not null/i);
    expect(query).toMatch(/group by settlements\.debtor_id/i);
    expect(query).toMatch(/as outsider on outsider\.debtor_id = users\.id/i);
    expect(query).toMatch(/settlements\.creditor_id is not null/i);
    expect(query).toMatch(/settlements\.creditor_id <> settlements\.debtor_id/i);
    expect(query).toMatch(/settlements\.status = 'SETTLED'/i);
    expect(query).toMatch(/settlements\.settled_points is not null/i);
    expect(query).toMatch(/calibration_audits\.state = 'OPEN'/i);
    expect(query).toMatch(/order by users\.github_login, users\.id/i);
    expect(query).not.toMatch(/sample_started_at|sample_ended_at|merged_at|repository_id = /i);
    expect(query).not.toMatch(/encrypted_oauth_token|access_token|auth_secret|webhook_secret|credential/i);
    expect(captures[0]?.values).toEqual([]);
  });

  it("rejects an account row whose pair count is not a number", async () => {
    const { sql } = sqlHarness([
      [
        {
          id: "account-1",
          github_login: "mira",
          github_user_id: "101",
          enforcement_state: "ACTIVE",
          self_work_pair_count: "many",
          outsider_pair_count: 11,
          open_audit_id: null,
        },
      ],
    ]);

    await expect(listAuditCandidates({ sql })).rejects.toThrow("Self-work pair count was not a number.");
  });

  it("lists only active repositories for the audit scope, ordered by owner name", async () => {
    const { sql, captures } = sqlHarness([
      [
        { id: "repository-1", owner_name: "co-op/harbour" },
        { id: "repository-2", owner_name: "co-op/lighthouse" },
      ],
    ]);

    const repositories = await listModerationRepositories({ sql });

    expect(repositories).toEqual([
      { id: "repository-1", ownerName: "co-op/harbour" },
      { id: "repository-2", ownerName: "co-op/lighthouse" },
    ]);
    const query = captures[0]?.text ?? "";
    expect(query).toMatch(/from registered_repositories/i);
    expect(query).toMatch(/where active = true/i);
    expect(query).toMatch(/order by owner_name, id/i);
    expect(query).not.toMatch(/encrypted_oauth_token|github_webhook_id|webhook_secret|credential/i);
  });
});
