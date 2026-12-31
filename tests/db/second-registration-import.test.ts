import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { Sql } from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { runMigrations } from "../../scripts/migrate";
import { closeSql, getSql } from "@/lib/db/client";
import { reconcileRepository, type ReconciliationGateway } from "@/lib/fold/reconcile";
import { drainReconciliationJobs } from "@/lib/fold/reconciliation-worker";
import { PostgresFoldStore } from "@/lib/fold/postgres-store";
import { startPostgresContainer } from "../support/postgres-container";
import { validDifficultyScheme } from "../support/difficulty-scheme";
import { verifiedRepositoryAt } from "../support/verified-repository";

let sql: Sql;
let container: StartedTestContainer;
const original = process.env.OVERFLOW_DATABASE_URL;

beforeAll(async () => {
  const started = await startPostgresContainer({ database: "second_import", user: "second_import", password: randomUUID() });
  container = started.container;
  process.env.OVERFLOW_DATABASE_URL = started.databaseUrl;
  sql = getSql();
  await runMigrations();
});
afterAll(async () => {
  await closeSql(); await container?.stop();
  if (original === undefined) delete process.env.OVERFLOW_DATABASE_URL; else process.env.OVERFLOW_DATABASE_URL = original;
});

// API.md: "the import runs after the response". A sponsor's sweep slots are a whole window apart, so no sweep runs here.
it("imports each repository a sponsor registers from its own registration job", async () => {
  const [sponsor] = await sql<{ id: string }[]>`insert into users (github_user_id, github_login) values (6100001, 'sponsor') returning id`;
  const store = new PostgresFoldStore(sql);
  store.getGitHubAccessToken = async () => "synthetic-token";
  const gateway: ReconciliationGateway = {
    getRepositoryById: (key) => verifiedRepositoryAt(`owner/repo-${key}`)(key),
    listIssues: async () => [], listOpenIssueIds: async () => [], getIssue: async () => null,
    getPullRequestClosingIssues: async () => [], getPullRequestReviews: async () => [], getPullRequestDiff: async () => "",
  };
  for (const key of [6_200_001, 6_200_002]) {
    const [row] = await sql<{ id: string }[]>`insert into registered_repositories
      (github_repository_id, owner_name, sponsor_id, visibility, github_webhook_id, difficulty_scheme)
      values (${key}, ${`owner/repo-${key}`}, ${sponsor!.id}, 'PUBLIC', ${key}, ${sql.json(validDifficultyScheme())}) returning id`;
    await store.enqueueReconciliationJob(row!.id, "REGISTRATION");
    await drainReconciliationJobs({ store, reconcile: (id, options) => reconcileRepository({ store, github: gateway }, id, options) });
    expect(await store.getReconciliationEvidence(row!.id)).not.toBeNull();
  }
});
