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

describe("what a sanctioned account is told", () => {
  it("does not tell a warned account that no sanction is in force on it", async () => {
    const accountId = await insertUser();
    await expect(confirmAudit(accountId, await insertUser("MODERATOR"))).resolves.toBe("WARNED");
    viewer.id = accountId;
    const { default: SanctionContestsPage } = await import("@/app/contests/page");
    const page = renderToStaticMarkup(await SanctionContestsPage());
    expect(page).not.toContain("There is no live sanction on this account");
    expect(page).toContain("A warning is in force on this account.");
  });
});

describe("work offered to an account whose work is not paid", () => {
  // The fold writes no settlement for a pull request whose author was recalibrating or banned at its merge.
  it("says so on the board of a recalibrating or banned contributor", async () => {
    const [accountId, moderatorId, sponsorId] = [await insertUser(), await insertUser("MODERATOR"), await insertUser()];
    const id = externalId++;
    await sql`
      with repository as (
        insert into registered_repositories (github_repository_id, owner_name, sponsor_id, visibility, github_webhook_id, difficulty_scheme)
        values (${id}, ${`owner/offered-${id}`}, ${sponsorId}, 'PUBLIC', ${id}, ${sql.json(validDifficultyScheme())}) returning id
      )
      insert into issues (github_issue_id, repository_id, issue_number, title, url, state, opening_label, opening_comparison_points, opening_reserve_points)
      select ${id}, id, 1, 'Offered work', 'https://example.test/issue', 'OPEN', 'M', 5, 5 from repository`;
    viewer.id = accountId;
    const { default: IssuesPage } = await import("@/app/issues/page");
    for (const [state, notice] of [["WARNED", null], ["RECALIBRATING", "Your account is recalibrating"], ["BANNED", "Your account is banned"]] as const) {
      await expect(confirmAudit(accountId, moderatorId)).resolves.toBe(state);
      const board = renderToStaticMarkup(await IssuesPage());
      expect(board).toContain("Offered work");
      if (notice === null) expect(board).not.toContain("earns no credits");
      else expect(board).toContain(notice);
    }
  });
});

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
