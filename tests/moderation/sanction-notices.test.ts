import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Sql } from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { runMigrations } from "../../scripts/migrate";
import { validDifficultyScheme } from "../support/difficulty-scheme";
import { materializeRepositoryFixture } from "../support/materialized-repository";
import { startPostgresContainer } from "../support/postgres-container";

// Rebind cached consumers to this file's mocks when workers are shared.
vi.hoisted(() => { vi.resetModules(); });
afterAll(() => { vi.resetModules(); });
vi.mock("next/navigation", () => ({ redirect: vi.fn(), useRouter: () => ({ refresh: vi.fn() }) }));
const { viewer } = vi.hoisted(() => ({ viewer: { id: "" } }));
vi.mock("@/lib/dashboard/session", () => ({
  requireMemberPageSession: async () => ({ user: { id: viewer.id, role: "MEMBER", name: "Member", canAdministerWebhooks: false } }),
  isModeratorSession: () => false,
}));

const { closeSql, getSql } = await import("@/lib/db/client");
const { PostgresModerationStore } = await import("@/lib/moderation/postgres-store");

let container: StartedTestContainer | undefined;
let sql: Sql;
let externalId = 89_000_000;
let citedSettlement: string;
const originalDatabaseUrl = process.env.OVERFLOW_DATABASE_URL;

beforeAll(async () => {
  const started = await startPostgresContainer({ database: "sanction_notices", user: "sanction_notices" });
  container = started.container;
  process.env.OVERFLOW_DATABASE_URL = started.databaseUrl;
  sql = getSql();
  await runMigrations();
  await materializeRepositoryFixture(sql);
  const [settlement] = await sql<{ id: string }[]>`select id from settlements`;
  citedSettlement = settlement!.id;
});
afterAll(async () => {
  await closeSql(); await container?.stop();
  if (originalDatabaseUrl === undefined) delete process.env.OVERFLOW_DATABASE_URL;
  else process.env.OVERFLOW_DATABASE_URL = originalDatabaseUrl;
});

async function insertUser(role: "MEMBER" | "MODERATOR" = "MEMBER"): Promise<string> {
  const id = externalId++;
  const [row] = await sql<{ id: string }[]>`
    insert into users (github_user_id, github_login, role) values (${id}, ${`member-${id}`}, ${role}) returning id`;
  return row!.id;
}

/** Confirms one more audit of the account through the store: the first warns, the second recalibrates, the third bans. */
async function confirmAudit(accountId: string, actorId: string) {
  const store = new PostgresModerationStore(sql);
  const opened = await store.openCitedAccountAudit({ actorId, targetAccountId: accountId, credential: null,
    reason: "Audit opened on the cited record.", citedRecords: [{ kind: "settlement", id: citedSettlement }] });
  if (opened.kind !== "ok") throw new Error(`Expected an open audit, got ${opened.kind}.`);
  const confirmed = await store.substantiateAccountAudit({ actorId, auditId: opened.value.id, reason: "Pattern confirmed.", credential: null });
  if (confirmed.kind !== "ok") throw new Error(`Expected a confirmed audit, got ${confirmed.kind}.`);
  return confirmed.value.targetState;
}

describe("lifting a sanction", () => {
  // Webhooks had no effect while the repository was inactive, so its stored issues are those of the day it went down.
  it.each(["RECALIBRATING", "BANNED"] as const)("queues a fold for each repository that comes back from %s", async (state) => {
    const [accountId, moderatorId] = [await insertUser(), await insertUser("MODERATOR")];
    const id = externalId++;
    const [repository] = await sql<{ id: string }[]>`
      insert into registered_repositories (github_repository_id, owner_name, sponsor_id, visibility, github_webhook_id, difficulty_scheme)
      values (${id}, ${`owner/lifted-${id}`}, ${accountId}, 'PUBLIC', ${id}, ${sql.json(validDifficultyScheme())}) returning id`;
    let reached: string;
    do reached = await confirmAudit(accountId, moderatorId); while (reached !== state);

    const lift = { actorId: moderatorId, targetAccountId: accountId, credential: null };
    const store = new PostgresModerationStore(sql);
    await expect(state === "BANNED" ? store.reverseBan({ ...lift, reason: "Reversed." }) : store.closeRecalibration({ ...lift, plan: "Closed." }))
      .resolves.toMatchObject({ kind: "ok", value: { targetState: "ACTIVE" } });
    expect(await sql`select active from registered_repositories where id = ${repository!.id}`).toEqual([{ active: true }]);
    expect(await sql`select state::text from repository_reconciliation_jobs where repository_id = ${repository!.id}`).toEqual([{ state: "PENDING" }]);
  });
});
