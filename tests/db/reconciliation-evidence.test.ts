import { randomBytes } from "node:crypto";
import { readFileSync, writeSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Sql } from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { runMigrations } from "../../scripts/migrate";
import { closeSql, getSql } from "@/lib/db/client";
import { diffFingerprint } from "@/lib/fold/diff-fingerprint";
import { readReconciliationEvidence } from "@/lib/fold/evidence-facts";
import { RECONCILIATION_EVIDENCE_FORMAT, type ReconciliationPullRequestEvidence } from "@/lib/fold/reconciliation-evidence";
import { PostgresFoldStore } from "@/lib/fold/postgres-store";
import type { FoldIssue, FoldResult } from "@/lib/fold/repository-fold";
import type { GitHubIssue } from "@/lib/github/types";
import type { GitHubWebhookDelivery } from "@/lib/github/webhook-schema";
import { materializeRepositoryFixture } from "../support/materialized-repository";
import { startPostgresContainer } from "../support/postgres-container";
import { finishedUnblocked, holding, lockWaiters } from "../support/team-fixtures";
import { traceTableWrites } from "../support/write-trace";

let container: StartedTestContainer;
let sql: Sql;
const originalDatabaseUrl = process.env.OVERFLOW_DATABASE_URL;
const first = new Date("2026-09-08T09:00:00Z");
const second = new Date("2026-09-08T09:02:00Z");

beforeAll(async () => {
  const started = await startPostgresContainer({ database: "evidence", user: "evidence", password: "evidence" });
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

describe("durable reconciliation evidence", () => {
  // Mutants: DROP_SUBJECT_ID, IGNORE_MERGED_PR_REVIEW, FOREIGN_NUMBER_COLLISION.
  it("persists issue and merged-PR review invalidations independently per repository", async () => {
    const one = await materializeRepositoryFixture(sql);
    const two = await materializeRepositoryFixture(sql);
    const issue = await delivery(one.repositoryId, "ISSUE");
    const review = await delivery(one.repositoryId, "PULL_REQUEST");
    await one.store.enqueueWebhookReconciliation(one.repositoryId, issue);
    await one.store.enqueueWebhookReconciliation(one.repositoryId, review);
    const captured = await one.store.getDirtyReconciliationSubjects(one.repositoryId);
    await one.store.enqueueWebhookReconciliation(one.repositoryId, review);
    await two.store.enqueueWebhookReconciliation(two.repositoryId, await delivery(two.repositoryId, "ISSUE"));
    const latest = await one.store.getDirtyReconciliationSubjects(one.repositoryId);
    expect(latest.map(({ kind, id, number }) => ({ kind, id, number }))).toEqual([
      { kind: "ISSUE", id: 101, number: 1 }, { kind: "PULL_REQUEST", id: 201, number: 1 },
    ]);
    expect(BigInt(latest[1]!.generation)).toBeGreaterThan(BigInt(captured[1]!.generation));
    expect(await sql`select repository_id, reason from repository_reconciliation_jobs order by repository_id`)
      .toEqual([one.repositoryId, two.repositoryId].sort().map((repository_id) => ({ repository_id, reason: "WEBHOOK" })));
    await one.store.withRepositoryReconciliation(one.repositoryId, async () => one.store.materialize({ repositoryId: one.repositoryId, runId: await one.store.beginRun(one.repositoryId),
      fold: one.fold, synchronization: { ...synchronization(), dirtySubjects: captured } }));
    expect(await one.store.getDirtyReconciliationSubjects(one.repositoryId)).toEqual([latest[1]]);
    expect(await two.store.getDirtyReconciliationSubjects(two.repositoryId)).toHaveLength(1);
    await expect(one.store.enqueueWebhookReconciliation(one.repositoryId, await delivery(two.repositoryId, "ISSUE")))
      .rejects.toThrow(/repository/i);
  });

  // Mutants: ENQUEUE_BEFORE_DIRTY_WRITE, CACHE_OUTSIDE_TRANSACTION.
  it.each(["repository_reconciliation_dirty_subjects", "repository_reconciliation_jobs"])(
    "commits neither invalidation nor enqueue when %s fails", async (table) => {
      const { store, repositoryId } = await materializeRepositoryFixture(sql);
      const event = await delivery(repositoryId, "ISSUE");
      await sql`create function reject_webhook_test_write() returns trigger language plpgsql as $$
        begin raise exception 'injected webhook write failure'; end $$`;
      await sql`create trigger reject_webhook_test_write before insert on ${sql(table)}
        for each row execute function reject_webhook_test_write()`;
      try {
        await expect(store.enqueueWebhookReconciliation(repositoryId, event)).rejects.toThrow(/injected webhook write failure/);
      } finally {
        await sql`drop trigger reject_webhook_test_write on ${sql(table)}`;
        await sql`drop function reject_webhook_test_write()`;
      }
      expect(await store.getDirtyReconciliationSubjects(repositoryId)).toEqual([]);
      expect(await sql`select id from repository_reconciliation_jobs where repository_id = ${repositoryId}`).toEqual([]);
    },
  );

  // Mutant: RESTART_LOSES_CACHE; derived rows must never stand in for upstream evidence.
  it("starts cold even when derived rows exist, and persists complete evidence across store restarts", async () => {
    const { store, repositoryId, fold } = await materializeRepositoryFixture(sql);
    expect(await store.getReconciliationEvidence(repositoryId)).toBeNull();
    expect(await store.getDirtyReconciliationSubjects(repositoryId)).toEqual([]);
    const runId = await store.beginRun(repositoryId);
    await store.withRepositoryReconciliation(repositoryId, async () => store.setReconciliationCooldown(repositoryId, second));
    await store.withRepositoryReconciliation(repositoryId, async () => store.materialize({ repositoryId, runId, fold, synchronization: synchronization() }));
    const restarted = new PostgresFoldStore(sql);
    const cached = await restarted.getReconciliationEvidence(repositoryId);
    expect(cached).toEqual({
      version: 1, formatVersion: RECONCILIATION_EVIDENCE_FORMAT, checkpoint: first, lastFullPassAt: first, lastOpenListingAt: first, omittedOversizedFacts: 0, closureRecheckCursor: null,
      issues: [{ ...rawIssue(), body: undefined }], pullRequests: [{ id: 201, reviews: [], proofSha256: diffFingerprint("retained diff") }],
    });
    expect(cached!.issues[0]).not.toHaveProperty("body");
    expect(await restarted.getReconciliationCooldown(repositoryId)).toBeNull();
    expect(await sql`select status from reconciliation_runs where id = ${runId}`).toEqual([{ status: "COMPLETED" }]);
  });

  // Mutants: KEEP_FULL_PASS_ABSENT_ISSUE, ADVANCE_FULL_AGE_ON_FAILURE.
  it("replaces the complete cache and advances full age only for a full synchronization", async () => {
    const { store, repositoryId, fold } = await materializeRepositoryFixture(sql);
    await store.withRepositoryReconciliation(repositoryId, async () => store.materialize({ repositoryId, runId: await store.beginRun(repositoryId), fold, synchronization: synchronization() }));
    await store.withRepositoryReconciliation(repositoryId, async () => store.materialize({ repositoryId, runId: await store.beginRun(repositoryId), fold,
      synchronization: { ...synchronization(), expectedVersion: 1, scanStartedAt: second, full: false,
        issues: [{ ...rawIssue(), body: "edited" }], pullRequests: [] } }));
    const replaced = await store.getReconciliationEvidence(repositoryId);
    expect(replaced).toMatchObject({
      version: 2, checkpoint: second, lastFullPassAt: first, lastOpenListingAt: first, pullRequests: [],
    });
    // The writer narrows whatever it is handed: the wide body above must not
    // reach the jsonb.
    expect(replaced!.issues).toEqual([{ ...rawIssue(), body: undefined }]);
    expect(replaced!.issues[0]).not.toHaveProperty("body");
    await store.withRepositoryReconciliation(repositoryId, async () => store.materialize({ repositoryId, runId: await store.beginRun(repositoryId), fold,
      synchronization: { ...synchronization(), expectedVersion: 2, scanStartedAt: second, issues: [], pullRequests: [] } }));
    expect(await store.getReconciliationEvidence(repositoryId)).toMatchObject({
      version: 3, checkpoint: second, lastFullPassAt: second, lastOpenListingAt: second, issues: [], pullRequests: [],
    });
  });

  // Mutants: an unchanged row reaching ON CONFLICT DO UPDATE, which locks it (a WAL record and a new
  // xmax) even when nothing changes, and every review round deleted and re-inserted.
  it("writes no WAL and locks no row for an unchanged publication, and writes exactly what changed", async () => {
    const { store, repositoryId, fold: fixture } = await materializeRepositoryFixture(sql);
    const tables = ["issues", "pull_requests", "pull_request_issues", "review_rounds", "repository_reconciliation_evidence_facts"];
    const untouched = Object.fromEntries(tables.map((table) => [table, { wal: [], moved: [] }]));
    let version: number | null = null;
    const publish = async (fold: FoldResult, issue = rawIssue()) => {
      const trace = await traceTableWrites(sql, tables);
      const deltas = await store.withRepositoryReconciliation(repositoryId, async () => store.materialize({ repositoryId,
        runId: await store.beginRun(repositoryId), fold, synchronization: { ...synchronization(), expectedVersion: version, issues: [issue] } }));
      version = (version ?? 0) + 1;
      return Object.assign(await trace(), { deltas });
    };
    const [title, updatedAt] = ["Retitled issue", "2026-09-01T12:06:00.000Z"];
    const round = (githubReviewId: number, submittedAt = "2026-09-01T09:00:00.000Z") => ({ githubReviewId, submittedAt });
    const fold = (reviewRounds: FoldResult["pullRequests"][number]["reviewRounds"], ...changes: Partial<FoldIssue>[]): FoldResult => ({
      ...fixture, issues: fixture.issues.map((issue, index) => ({ ...issue, ...changes[index] })),
      pullRequests: fixture.pullRequests.map((pullRequest, index) => index === 0 ? pullRequest : { ...pullRequest, reviewRounds }) });
    const unchanged = { deltas: { adds: 0, changes: 0, removals: 0 }, ...untouched };
    const rounds = [round(901), round(902), round(904)];
    await publish(fold(rounds, {}, {}, { doneWhen: { text: "Ship it", commentId: "done" } }));
    // Unchanged by assignment, not by raw value: issue 1 an older raw view, issue 2 held from cache.
    expect(await publish(fold(rounds, {}, { title: "Stale", updatedAt: "2026-01-01T00:00:00.000Z" }))).toEqual(unchanged);
    const ids = (await sql<{ id: string }[]>`select id from issues where repository_id = ${repositoryId} order by issue_number`).map(({ id }) => id);
    const changes: Array<[Partial<FoldIssue>, Record<string, unknown>]> = [[{ title, updatedAt }, { title }],
      [{ settledPoints: 7 }, { settled_points: 7 }], [{ doneWhen: null }, { done_when: null }]];
    for (const [index, [, stored]] of changes.entries()) {
      const { issues, ...rest } = await publish(fold(rounds, ...changes.slice(0, index + 1).map(([change]) => change)));
      // An update moves one row twice: its new version appears, its old one vanishes.
      expect(issues!.moved.map(({ id }) => id), JSON.stringify(stored)).toEqual([ids[index], ids[index]]);
      expect(issues!.moved[0], JSON.stringify(stored)).toMatchObject(stored);
      expect(rest, JSON.stringify(stored)).toEqual({ ...unchanged, issues: undefined });
    }
    const last = fold([round(901), round(903), round(904, "2026-09-01T09:30:00.000Z")], ...changes.map(([change]) => change));
    last.pullRequests[1] = { ...last.pullRequests[1]!, finalCommitAt: "2026-09-01T10:30:00.000Z" };
    const { pull_requests: pulls, review_rounds: reviews, repository_reconciliation_evidence_facts: facts } = await publish(last, { ...rawIssue(), title: "Retitled raw issue" });
    expect(pulls!.moved.map(({ final_commit_at }) => final_commit_at)).toEqual(["2026-09-01T10:30:00+00:00", "2026-09-01T10:00:00+00:00"]);
    // The kept review round's tuple never moves, so its id and created_at stay; a resubmitted one is replaced.
    expect(reviews!.moved.map(({ github_review_id, submitted_at }) => `${String(github_review_id)}@${String(submitted_at)}`).sort())
      .toEqual(["902@2026-09-01T09:00:00+00:00", "903@2026-09-01T09:00:00+00:00", "904@2026-09-01T09:00:00+00:00", "904@2026-09-01T09:30:00+00:00"]);
    expect(facts!.moved.map(({ kind, subject_key, payload }) => `${String(kind)}:${String(subject_key)}:${String((payload as GitHubIssue).title)}`))
      .toEqual(["issue:101:Retitled raw issue", "issue:101:Unpriced raw issue"]);
    expect(facts!.wal).toContainEqual(expect.stringMatching(/^Heap\/(HOT_)?UPDATE/));
  });

  // Mutant: an unwritten issue skipping the opening-evidence check. Control: the shipped upsert locked rows first.
  it.each([{ openingLabel: "L" }, { openingSourceEventId: "rewritten" }, { openingSourceAt: "2026-09-01T08:02:00.000Z" }])(
    "refuses an issue whose opening evidence alone differs from its stored row: %o", async (opening) => {
      const { store, repositoryId, fold } = await materializeRepositoryFixture(sql);
      const trace = await traceTableWrites(sql, ["issues"]);
      await expect(store.withRepositoryReconciliation(repositoryId, async () => store.materialize({ repositoryId, runId: await store.beginRun(repositoryId),
        fold: { ...fold, issues: fold.issues.map((issue, index) => index === 2 ? { ...issue, ...opening } : issue) } })))
        .rejects.toThrow("Issue opening evidence did not match immutable GitHub history.");
      expect(await trace()).toEqual({ issues: { wal: [], moved: [] } });
    });

  // Mutant: the split silently dropping an oversized fact without flagging it, or the
  // store attempting the oversized write anyway.
  it("omits a fact over the injected byte limit, flags the count, and keeps the rest of the cache", async () => {
    const { repositoryId, fold } = await materializeRepositoryFixture(sql);
    // A limit between the small issue's payload size and the oversized one's:
    // only the large fact crosses it.
    const store = new PostgresFoldStore(sql, undefined, undefined, undefined, { reconciliationFactByteLimit: 600 });
    const oversizedIssue = { ...rawIssue(), id: 102, number: 2, title: "x".repeat(1000) };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    let errorCalls: unknown[][] = [];
    try {
      await store.withRepositoryReconciliation(repositoryId, async () => store.materialize({ repositoryId, runId: await store.beginRun(repositoryId), fold,
        synchronization: { ...synchronization(), issues: [rawIssue(), oversizedIssue], pullRequests: [{ id: 201, reviews: [], rawDiff: "retained diff" }] } }));
    } finally {
      errorCalls = logged.mock.calls.slice();
      logged.mockRestore();
    }
    expect(errorCalls).toHaveLength(1);
    expect(String(errorCalls[0]?.[0])).toContain(repositoryId);
    expect(String(errorCalls[0]?.[0])).toContain("102");
    expect(await sql`select omitted_oversized_facts from repository_reconciliation_evidence where repository_id = ${repositoryId}`)
      .toEqual([{ omitted_oversized_facts: 1 }]);
    expect(await sql`select kind, subject_key from repository_reconciliation_evidence_facts where repository_id = ${repositoryId} order by kind, subject_key`)
      .toEqual([{ kind: "issue", subject_key: "101" }, { kind: "pull_request", subject_key: "201" }]);
    const cached = await store.getReconciliationEvidence(repositoryId);
    expect(cached?.issues.map(({ id }) => id)).toEqual([101]);
    expect(cached?.pullRequests.map(({ id }) => id)).toEqual([201]);
  });

  it("migrates a stored diff beside the fingerprint the fold computes for it, whatever its index lines look like", async () => {
    const { store, repositoryId, fold } = await materializeRepositoryFixture(sql);
    await store.withRepositoryReconciliation(repositoryId, async () => store.materialize({ repositoryId, runId: await store.beginRun(repositoryId), fold, synchronization: synchronization() }));
    const index = "index c57eff55e1..719be62e91";
    const diffs = ["", "no index line", `${index} 100644\n+x\n`, `a\n${index}\nb`, `${index}\r\n${index}`, `a\r${index}`, `a\u2028${index}`, ` ${index}`, `${index} 100644 x`,
      `+${index}\n${index} 100755`, "index c5..71 100644", "index ABCDEF..123456", "ž\n" + index];
    const rolledBack = new Error("rolled back");
    await expect(sql.begin(async (transaction) => {
      await transaction`alter table repository_reconciliation_evidence_facts drop column raw_diff, drop column proof_sha256`;
      await transaction`update repository_reconciliation_evidence set format_version = 4`;
      await transaction`delete from repository_reconciliation_evidence_facts where kind = 'pull_request'`;
      for (const [id, rawDiff] of diffs.entries()) await transaction`insert into repository_reconciliation_evidence_facts
        values (${repositoryId}, 'pull_request', ${String(id)}, ${transaction.json({ id, reviews: [], rawDiff })})`;
      await transaction.unsafe(readFileSync("db/migrations/109_stored_diff_columns.sql", "utf8"));
      expect(await transaction`select payload, raw_diff, proof_sha256 from repository_reconciliation_evidence_facts where kind = 'pull_request' order by subject_key::int`)
        .toEqual(diffs.map((rawDiff, id) => ({ payload: { id, reviews: [] }, raw_diff: rawDiff, proof_sha256: diffFingerprint(rawDiff) })));
      expect(await transaction`select distinct format_version, (select payload->>'title' from repository_reconciliation_evidence_facts where repository_id = ${repositoryId}
        and kind = 'issue') as title from repository_reconciliation_evidence`).toEqual([{ format_version: RECONCILIATION_EVIDENCE_FORMAT, title: rawIssue().title }]);
      throw rolledBack;
    })).rejects.toBe(rolledBack);
  });

  it("stores the fingerprint of a diff no dispute names, and keeps a stored text only until the diff is read again", async () => {
    const { store, repositoryId, fold } = await materializeRepositoryFixture(sql);
    const publish = async (expectedVersion: number | null, pullRequests: ReconciliationPullRequestEvidence[]) => store.withRepositoryReconciliation(repositoryId,
      async () => store.materialize({ repositoryId, runId: await store.beginRun(repositoryId), fold, synchronization: { ...synchronization(), expectedVersion, pullRequests } }));
    const stored = () => sql`select payload, raw_diff, proof_sha256 from repository_reconciliation_evidence_facts where repository_id = ${repositoryId} and kind = 'pull_request'`;
    await publish(null, synchronization().pullRequests);
    const reviews = [{ id: 9, state: "APPROVED" as const, submittedAt: null, dismissal: null }];
    const proof = diffFingerprint("retained diff");
    expect(await stored()).toEqual([{ payload: { id: 201, reviews: [] }, raw_diff: null, proof_sha256: proof }]);
    await sql`update repository_reconciliation_evidence_facts set raw_diff = 'retained diff' where repository_id = ${repositoryId} and kind = 'pull_request'`;
    await publish(1, [{ id: 201, reviews, proofSha256: proof }]);
    expect(await stored()).toEqual([{ payload: { id: 201, reviews }, raw_diff: "retained diff", proof_sha256: proof }]);
    await publish(2, [{ id: 201, reviews, rawDiff: "retained diff" }]);
    expect(await stored()).toEqual([{ payload: { id: 201, reviews }, raw_diff: null, proof_sha256: proof }]);
  });

  // A fold committing between the read's metadata and facts selects would
  // hand the fold a metadata/facts pair from different writes. The version
  // fence turns such a pairing into a wasted pass, never a wrong publish, but
  // the read is one statement — one round trip, one snapshot — so no commit
  // can interleave inside it.
  //
  // The statement returns ROWS, never a single jsonb aggregate: aggregating
  // all of a repository's facts into one jsonb value would put them under
  // jsonb's 268,435,455-byte total ceiling, past which the read fails
  // permanently. The row-count assertion below pins that: an aggregate-based
  // read would resolve ONE row here, not one per fact plus the metadata row.
  it("reads metadata and facts in one statement, so no write can interleave between them", async () => {
    const { store, repositoryId, fold } = await materializeRepositoryFixture(sql);
    await store.withRepositoryReconciliation(repositoryId, async () => store.materialize({ repositoryId, runId: await store.beginRun(repositoryId), fold, synchronization: synchronization() }));
    let statements = 0;
    const resultRowCounts: number[] = [];
    const countingSql: Sql = new Proxy(sql, {
      apply(target, thisArgument, argumentsList) {
        statements += 1;
        const query = Reflect.apply(target, thisArgument, argumentsList) as Promise<unknown[]>;
        // Record without consuming the read's own await; a rejection here is
        // already the read's rejection.
        void query.then((rows) => resultRowCounts.push(rows.length), () => {});
        return query;
      },
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const document = await readReconciliationEvidence(countingSql, repositoryId);
    expect(document).toEqual({
      version: 1, formatVersion: RECONCILIATION_EVIDENCE_FORMAT, checkpoint: first, lastFullPassAt: first, lastOpenListingAt: first, omittedOversizedFacts: 0, closureRecheckCursor: null,
      issues: [{ ...rawIssue(), body: undefined }], pullRequests: [{ id: 201, reviews: [], proofSha256: diffFingerprint("retained diff") }],
    });
    expect(statements).toBe(1);
    // Two facts joined to their metadata row: one row per fact. An
    // aggregate-based read would resolve a single row here.
    expect(resultRowCounts).toEqual([2]);
  });

  // Mutant: a no-op guard that lets an unchanged document rewrite fact rows
  // regrows the storage measured here. A single-document shape fails this
  // property outright: it rewrites the whole jsonb on every fold and orphans
  // the old version's TOAST each time.
  it("keeps the evidence storage byte-identical across repeated no-op folds", async () => {
    const { store, repositoryId, fold } = await materializeRepositoryFixture(sql);
    // Incompressible hex keeps the rawDiff large through TOAST compression,
    // so the facts table's TOAST is inside the measured set. pg_total_relation_size
    // covers heap, indexes, TOAST and the TOAST index of each relation.
    const rawDiff = randomBytes(65_536).toString("hex");
    const payload = { ...synchronization(), pullRequests: [{ id: 201, reviews: [], rawDiff }] };
    const storageSize = async (): Promise<{ evidence: number; facts: number }> => {
      const [row] = await sql<{ evidence_bytes: string; facts_bytes: string }[]>`
        select pg_total_relation_size('repository_reconciliation_evidence'::regclass)::int8 as evidence_bytes,
          pg_total_relation_size('repository_reconciliation_evidence_facts'::regclass)::int8 as facts_bytes
      `;
      return { evidence: Number(row!.evidence_bytes), facts: Number(row!.facts_bytes) };
    };
    await store.withRepositoryReconciliation(repositoryId, async () => store.materialize({ repositoryId, runId: await store.beginRun(repositoryId), fold, synchronization: payload }));
    const afterFirstWrite = await storageSize();
    for (let pass = 1; pass <= 5; pass += 1) {
      await store.withRepositoryReconciliation(repositoryId, async () => store.materialize({ repositoryId, runId: await store.beginRun(repositoryId), fold,
        synchronization: { ...payload, expectedVersion: pass } }));
      expect(await storageSize()).toEqual(afterFirstWrite);
    }
    // The passes themselves committed: only the metadata version advanced.
    expect(await sql`select version from repository_reconciliation_evidence where repository_id = ${repositoryId}`)
      .toEqual([{ version: 6 }]);
    writeSync(2, `evidence storage after first write (${repositoryId.slice(0, 8)}): `
      + `evidence=${afterFirstWrite.evidence} facts=${afterFirstWrite.facts} bytes — byte-identical through 5 no-op folds\n`);
  });

  // Mutant: ACCEPT_STALE_CACHE_VERSION.
  it.each([null, 0, 2])("rejects a stale publisher expecting version %s without modifying any committed state", async (expectedVersion) => {
    const { store, repositoryId, fold } = await materializeRepositoryFixture(sql);
    await store.withRepositoryReconciliation(repositoryId, async () => store.materialize({ repositoryId, runId: await store.beginRun(repositoryId), fold, synchronization: synchronization() }));
    const before = await store.getReconciliationEvidence(repositoryId);
    const runId = await store.beginRun(repositoryId);
    await expect(store.withRepositoryReconciliation(repositoryId, async () => store.materialize({ repositoryId, runId, fold: { ...fold, issues: [], pullRequests: [],
      settlements: [], selfWorkCalibrations: [], unwritableClosures: [] },
    synchronization: { ...synchronization(), expectedVersion, scanStartedAt: second } }))).rejects.toThrow(/stale/i);
    expect(await store.getReconciliationEvidence(repositoryId)).toEqual(before);
    expect(await sql`select status from reconciliation_runs where id = ${runId}`).toEqual([{ status: "PENDING" }]);
    expect(await sql`select count(*)::int as count from issues where repository_id = ${repositoryId}`).toEqual([{ count: 3 }]);
  });

  // Mutants: ACK_ALL_DIRTY_GENERATIONS, DROP_MIDPASS_INVALIDATION.
  it("acknowledges exact captured generations while preserving newer and newly arrived subjects", async () => {
    const { store, repositoryId, fold } = await materializeRepositoryFixture(sql);
    const firstGeneration = await dirty(repositoryId, 101);
    await dirty(repositoryId, 102);
    const captured = await store.getDirtyReconciliationSubjects(repositoryId);
    expect(captured).toEqual(expect.arrayContaining([{ kind: "ISSUE", id: 101, number: 1, generation: firstGeneration }]));
    const newer = await dirty(repositoryId, 101);
    await dirty(repositoryId, 103);
    await store.withRepositoryReconciliation(repositoryId, async () => store.materialize({ repositoryId, runId: await store.beginRun(repositoryId), fold,
      synchronization: { ...synchronization(), dirtySubjects: captured } }));
    expect((await store.getDirtyReconciliationSubjects(repositoryId)).map(({ id, generation }) => ({ id, generation })))
      .toEqual([{ id: 101, generation: newer }, { id: 103, generation: String(BigInt(newer) + 1n) }]);
    // Delete/reinsert must not recycle a generation an older pass still holds.
    const current = await store.getDirtyReconciliationSubjects(repositoryId);
    await store.withRepositoryReconciliation(repositoryId, async () => store.materialize({ repositoryId, runId: await store.beginRun(repositoryId), fold,
      synchronization: { ...synchronization(), expectedVersion: 1, dirtySubjects: current } }));
    const reinserted = await dirty(repositoryId, 101);
    expect(BigInt(reinserted)).toBeGreaterThan(BigInt(newer));
    await store.withRepositoryReconciliation(repositoryId, async () => store.materialize({ repositoryId, runId: await store.beginRun(repositoryId), fold,
      synchronization: { ...synchronization(), expectedVersion: 2, dirtySubjects: current } }));
    expect(await store.getDirtyReconciliationSubjects(repositoryId)).toEqual([
      { kind: "ISSUE", id: 101, number: 1, generation: reinserted },
    ]);
  });

  // Mutants: a publication lock that conflicts with a foreign-key insert; an acknowledgement before the derived writes.
  it("records a new and a consumed subject while a publication is held open in its derived writes", async () => {
    const { store, repositoryId, fold } = await materializeRepositoryFixture(sql);
    const generation = await dirty(repositoryId, 101);
    await dirty(repositoryId, 102);
    const dirtySubjects = await store.getDirtyReconciliationSubjects(repositoryId);
    const [fresh, consumed] = [await delivery(repositoryId, "PULL_REQUEST"), await delivery(repositoryId, "ISSUE")];
    const release = await holding(sql, (tx) => tx`select id from issues where repository_id = ${repositoryId} for update`);
    const publication = store.withRepositoryReconciliation(repositoryId, async () => store.materialize({ repositoryId, runId: await store.beginRun(repositoryId),
      fold: { ...fold, issues: fold.issues.map((issue) => ({ ...issue, settledPoints: 7 })) }, synchronization: { ...synchronization(), dirtySubjects } }));
    await lockWaiters(sql, 1, () => false, "%insert into issues%");
    const recorded = [];
    for (const event of [fresh, consumed]) recorded.push(await finishedUnblocked(sql, store.enqueueWebhookReconciliation(repositoryId, event)));
    await release();
    await publication;
    expect(recorded).toEqual([true, true]);
    const remaining = await store.getDirtyReconciliationSubjects(repositoryId);
    expect(remaining.map(({ kind, id }) => `${kind} ${id}`)).toEqual(["ISSUE 101", "PULL_REQUEST 201"]);
    expect(BigInt(remaining[0]!.generation)).toBeGreaterThan(BigInt(generation));
  });

  // Mutants: CACHE_OUTSIDE_TRANSACTION, WATERMARK_BEFORE_MATERIALIZE,
  // POSTCOMMIT_COOLDOWN_RELABELS_SUCCESS_FAILED, CHECKPOINT_COMMITS_BEFORE_RUN_SUCCESS.
  it.each(["materialization", "cooldown", "run completion"])("rolls back evidence, acknowledgements and derived changes on %s failure", async (failure) => {
    const { store, repositoryId, fold } = await materializeRepositoryFixture(sql);
    await store.withRepositoryReconciliation(repositoryId, async () => store.materialize({ repositoryId, runId: await store.beginRun(repositoryId), fold, synchronization: synchronization() }));
    await store.withRepositoryReconciliation(repositoryId, async () => store.setReconciliationCooldown(repositoryId, second));
    await dirty(repositoryId, 101);
    const captured = await store.getDirtyReconciliationSubjects(repositoryId);
    const before = await store.getReconciliationEvidence(repositoryId);
    const runId = await store.beginRun(repositoryId);
    const table = failure === "materialization" ? "issues" : failure === "cooldown" ? "registered_repositories" : "reconciliation_runs";
    const column = failure === "materialization" ? "title" : failure === "cooldown" ? "reconciliation_not_before" : "status";
    await sql`create function reject_evidence_test_write() returns trigger language plpgsql as $$
      begin raise exception 'injected atomic completion failure'; end $$`;
    await sql`create trigger reject_evidence_test_write before update of ${sql(column)} on ${sql(table)}
      for each row execute function reject_evidence_test_write()`;
    try {
      await expect(store.withRepositoryReconciliation(repositoryId, async () => store.materialize({ repositoryId, runId,
        fold: { ...fold, issues: fold.issues.map((issue) => ({ ...issue, title: "changed" })) },
        synchronization: { ...synchronization(), expectedVersion: 1, scanStartedAt: second,
          issues: [], dirtySubjects: captured } }))).rejects.toThrow(/injected atomic completion failure/);
    } finally {
      await sql`drop trigger reject_evidence_test_write on ${sql(table)}`;
      await sql`drop function reject_evidence_test_write()`;
    }
    expect(await store.getReconciliationEvidence(repositoryId)).toEqual(before);
    expect(await store.getDirtyReconciliationSubjects(repositoryId)).toEqual(captured);
    expect(await store.getReconciliationCooldown(repositoryId)).toEqual(second);
    expect(await sql`select distinct title from issues where repository_id = ${repositoryId}`).toEqual([{ title: "Revision fixture" }]);
    expect(await sql`select status from reconciliation_runs where id = ${runId}`).toEqual([{ status: "PENDING" }]);
  });
});

function synchronization() {
  return { expectedVersion: null as number | null, scanStartedAt: first, full: true, openListed: false,
    issues: [rawIssue()], pullRequests: [{ id: 201, reviews: [], rawDiff: "retained diff" }],
    dirtySubjects: [] as Array<{ kind: "ISSUE" | "PULL_REQUEST"; id: number; number: number; generation: string }> };
}

function rawIssue(): GitHubIssue {
  return { id: 101, number: 1, title: "Unpriced raw issue", body: "Raw body", url: "https://github.com/octo/repo/issues/1",
    state: "OPEN", stateReason: null, createdAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-08T08:00:00Z", closedAt: null,
    authorLogin: null, authorGitHubUserId: null, labels: [], claimAssigneeGitHubLogin: null,
    claimAssigneeGitHubUserId: null,
    history: [], comments: [], closingPullRequests: [] };
}

async function dirty(repositoryId: string, id: number): Promise<string> {
  const [row] = await sql`insert into repository_reconciliation_dirty_subjects
    (repository_id, kind, github_subject_id, subject_number) values (${repositoryId}, 'ISSUE', ${id}, 1)
    on conflict (repository_id, kind, github_subject_id) do update
    set generation = nextval('repository_reconciliation_dirty_generation') returning generation`;
  return row.generation;
}

async function delivery(repositoryId: string, kind: "ISSUE" | "PULL_REQUEST"): Promise<GitHubWebhookDelivery> {
  const [repository] = await sql`select github_repository_id, owner_name from registered_repositories where id = ${repositoryId}`;
  return { deliveryId: `delivery-${repositoryId}-${kind}`, executionId: `delivery-${repositoryId}-${kind}`, event: kind === "ISSUE" ? "issues" : "pull_request_review",
    action: kind === "ISSUE" ? "edited" : "dismissed", repositoryGitHubId: Number(repository.github_repository_id),
    repositoryFullName: repository.owner_name, subject: { kind, id: kind === "ISSUE" ? 101 : 201, number: 1 } };
}
