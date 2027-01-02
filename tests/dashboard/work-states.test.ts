import { randomUUID } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Sql } from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { runMigrations } from "../../scripts/migrate";
import DashboardPage from "@/app/dashboard/page";
import SettlementsPage from "@/app/settlements/page";
import { getDashboard } from "@/lib/dashboard/queries";
import { closeSql, getSql } from "@/lib/db/client";
import { validDifficultyScheme } from "../support/difficulty-scheme";
import { startPostgresContainer } from "../support/postgres-container";

/**
 * One piece of work is put into every state it can reach, and both parties open their own pages on it.
 * No page's words are fixed here. Three rules hold for all of them: no page reads as if there were no work at all,
 * no entry reads the same in two states that pay differently, and only a claim that can pay reserves credits.
 * A feature that brings a new state adds it to STATES.
 */
vi.hoisted(() => { vi.resetModules(); });
const { reader } = vi.hoisted(() => ({ reader: { id: "" } }));
vi.mock("next/navigation", () => ({ redirect: vi.fn(), usePathname: () => "/", useSearchParams: () => new URLSearchParams(), useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("@/lib/dashboard/session", () => ({
  requireMemberPageSession: async () => ({ user: { id: reader.id, role: "MEMBER", name: "Reader", canAdministerWebhooks: false } }),
  isModeratorSession: () => false,
}));

const TITLE = "Mend the widget";
const MINUTE = 60_000;
let container: StartedTestContainer, sql: Sql, next = 91_000_000;
type Party = { id: string; number: number; login: string };
type Scene = { sponsor: Party; worker: Party; repository: string; issue: string; number: number };

beforeAll(async () => {
  const started = await startPostgresContainer({ database: "work_states", user: "work_states" });
  container = started.container;
  process.env.OVERFLOW_DATABASE_URL = started.databaseUrl;
  sql = getSql();
  await runMigrations();
});
afterAll(async () => { await closeSql(); await container?.stop(); });

async function party(): Promise<Party> {
  const number = next++, login = `member-${number}`;
  const [row] = await sql<{ id: string }[]>`insert into users (github_user_id, github_login) values (${number}, ${login}) returning id`;
  return { id: row!.id, number, login };
}

/** An open, priced issue that its worker has claimed: the state that every other one starts from. */
async function claimed(): Promise<Scene> {
  const [sponsor, worker, number] = [await party(), await party(), next++];
  const [repository] = await sql<{ id: string }[]>`
    insert into registered_repositories (github_repository_id, owner_name, sponsor_id, visibility, github_webhook_id, difficulty_scheme)
    values (${number}, ${`acme/widget-${number}`}, ${sponsor.id}, 'PUBLIC', ${number}, ${sql.json(validDifficultyScheme())}) returning id`;
  const [issue] = await sql<{ id: string }[]>`
    insert into issues (github_issue_id, repository_id, issue_number, title, body, url, state, opening_label, opening_comparison_points,
      opening_reserve_points, claim_assignee_github_login, claim_assignee_github_user_id)
    values (${number}, ${repository!.id}, ${number}, ${TITLE}, '', ${`https://example.test/issues/${number}`}, 'OPEN', 'M', 5, 5, ${worker.login}, ${worker.number}) returning id`;
  return { sponsor, worker, repository: repository!.id, issue: issue!.id, number };
}

type Outcome = { status: string; minutesAgo?: number; author?: "account" | "nobody yet" | "bot"; team?: string; reopened?: boolean };
async function merged(scene: Scene, { status, minutesAgo = 600, author = "account", team, reopened = false }: Outcome) {
  const at = new Date(Date.now() - minutesAgo * MINUTE), paid = status !== "UNSETTLED";
  const login = author === "bot" ? "widget[bot]" : author === "account" ? scene.worker.login : "stranger";
  const [pull] = await sql<{ id: string }[]>`
    insert into pull_requests (github_pull_request_id, repository_id, issue_id, pull_request_number, url, title, body, author_id, author_github_login, state, merged_at)
    values (${next++}, ${scene.repository}, ${scene.issue}, ${next++}, 'https://example.test/pull/2', 'Work', '',
      ${author === "account" ? scene.worker.id : null}, ${login}, 'MERGED', ${at}) returning id`;
  await sql`insert into pull_request_issues (pull_request_id, issue_id, repository_id) values (${pull!.id}, ${scene.issue}, ${scene.repository})`;
  if (!reopened) await sql`update issues set state = 'CLOSED' where id = ${scene.issue}`;
  await sql`insert into settlements (pull_request_id, issue_id, creditor_id, creditor_github_login, creditor_github_user_id, debtor_id,
      opening_comparison_points, settled_points, review_rounds, credits, proof_sha256, status, donation_comment_id, team_id)
    values (${pull!.id}, ${scene.issue}, ${author === "account" ? scene.worker.id : null}, ${login},
      ${author === "bot" ? null : author === "account" ? scene.worker.number : next++}, ${scene.sponsor.id},
      5, ${paid ? 7 : null}, 0, ${paid ? 7 : 0}, ${randomUUID().replaceAll("-", "").repeat(2)}, ${status}, ${status === "DONATED" ? "donation" : null}, ${team ?? null})`;
}

/** Fold drops an issue whose opening label does not count; what stays is its last read and the violation. */
async function unpriced(scene: Scene) {
  await sql`delete from issues where id = ${scene.issue}`;
  const violation = { code: "OPENING_LABEL_LATE", githubIssueId: scene.number, openingLabel: "M", openingSourceActorLogin: scene.sponsor.login, reason: "late" };
  const payload = { id: scene.number, number: scene.number, title: TITLE, url: "https://example.test/issues/1", state: "OPEN",
    claimAssigneeGitHubLogin: scene.worker.login, claimAssigneeGitHubUserId: scene.worker.number };
  await insertKnown("repository_reconciliation_evidence", { repository_id: scene.repository });
  await insertKnown("repository_reconciliation_evidence_facts", { repository_id: scene.repository, kind: "issue", subject_key: String(scene.number), payload: sql.json(payload) });
  await insertKnown("repository_policy_violations", { repository_id: scene.repository, violation: sql.json(violation) });
}

/** Fills what the table demands beside the given columns. */
async function insertKnown(table: string, given: Record<string, unknown>) {
  const needed = await sql<{ column_name: string; data_type: string }[]>`
    select column_name, data_type from information_schema.columns where table_schema = 'public' and table_name = ${table} and is_nullable = 'NO' and column_default is null and is_generated = 'NEVER'`;
  const row = { ...given };
  for (const { column_name: name, data_type: type } of needed) row[name] ??= /int|numeric/.test(type) ? 1 : /timestamp/.test(type) ? new Date() : type === "uuid" ? randomUUID() : "a".repeat(64);
  await sql`insert into ${sql(table)} ${sql(row as Record<string, never>)}`;
}

/** What each state pays the worker, said once and by hand: the only fixed values in this file. */
type State = { pays: "if merged" | "nothing" | "not yet known" | "paid" | "given away" | "waits for a person" | "waits for nobody"; of: "claim" | "merge"; enter: (scene: Scene) => Promise<unknown> };
const STATES: Record<string, State> = {
  "claimed": { of: "claim", pays: "if merged", enter: async () => {} },
  "claimed, then the sponsor unregistered": { of: "claim", pays: "nothing",
    enter: ({ repository }) => sql`update registered_repositories set active = false, unregistered_at = now() where id = ${repository}` },
  "claimed, then a sanction on the sponsor": { of: "claim", pays: "nothing", enter: async ({ repository, sponsor }) => {
    await sql`update users set enforcement_state = 'BANNED' where id = ${sponsor.id}`;
    await sql`update registered_repositories set active = false, sanction_deactivated_at = now() where id = ${repository}`;
  } },
  "claimed, then the repository out of reach": { of: "claim", pays: "nothing",
    enter: ({ repository }) => sql`update registered_repositories set unavailable_reason = 'NOT_FOUND', unavailable_since = now() where id = ${repository}` },
  "claimed without a counted price": { of: "claim", pays: "nothing", enter: unpriced },
  "claimed again after it was paid": { of: "claim", pays: "nothing", enter: (scene) => merged(scene, { status: "SETTLED", reopened: true }) },
  "merged a minute ago": { of: "merge", pays: "not yet known", enter: (scene) => merged(scene, { status: "UNSETTLED", minutesAgo: 1 }) },
  "merged, never settled": { of: "merge", pays: "nothing", enter: (scene) => merged(scene, { status: "UNSETTLED" }) },
  "settled": { of: "merge", pays: "paid", enter: (scene) => merged(scene, { status: "SETTLED" }) },
  "donated": { of: "merge", pays: "given away", enter: (scene) => merged(scene, { status: "DONATED" }) },
  "waiting for its author to sign in": { of: "merge", pays: "waits for a person", enter: (scene) => merged(scene, { status: "UNCLAIMED", author: "nobody yet" }) },
  "waiting for a bot": { of: "merge", pays: "waits for nobody", enter: (scene) => merged(scene, { status: "UNCLAIMED", author: "bot" }) },
};

/** What a reader reads, without what differs between any two scenes. */
function words(html: string): string {
  return html.replace(/<[^>]*>/g, " ").replace(/member-\d+|stranger|widget\[bot\]/g, "NAME").replace(/\d+/g, "N").replace(/N \w{3,9} N/g, "DAY").replace(/\s+/g, " ");
}

/** The smallest list entries or cards of a page that name the work. */
function entries(html: string): string[] {
  const blocks = [...html.matchAll(/<(li|article|tr)\b(?:(?!<(?:li|article|tr)\b)[^])*?<\/\1>/g)].map(([block]) => block);
  return blocks.filter((block) => block.includes(TITLE)).map(words);
}

const pages = { dashboard: () => DashboardPage(), history: () => SettlementsPage({}) };
async function open(who: Party) {
  reader.id = who.id;
  const html = { dashboard: "", history: "" };
  for (const page of ["dashboard", "history"] as const) {
    html[page] = renderToStaticMarkup(createElement("main", null, await pages[page]() as never));
    expect(html[page]).not.toMatch(/could not be loaded|unavailable right now/i);
  }
  return html;
}

it("shows both parties every state of their work, and no two that pay differently alike", async () => {
  const wrong: string[] = [], seen: { name: string; who: string; state: State; read: Record<keyof typeof pages, string[]> }[] = [];
  const idle = await claimed();
  await sql`delete from issues where id = ${idle.issue}`;
  const nothing = { sponsor: await open(idle.sponsor), worker: await open(idle.worker) };
  for (const [name, state] of Object.entries(STATES)) {
    const scene = await claimed();
    await state.enter(scene);
    const { reservedPoints } = await getDashboard(scene.sponsor.id);
    if ((reservedPoints > 0) !== (state.pays === "if merged")) wrong.push(`${name}: the sponsor has ${reservedPoints} credits reserved`);
    for (const who of ["sponsor", "worker"] as const) {
      if (who === "worker" && state.pays.startsWith("waits")) continue;
      const html = await open(scene[who]);
      for (const page of state.of === "merge" ? ["dashboard", "history"] as const : ["dashboard"] as const) {
        if (words(html[page]) === words(nothing[who][page])) wrong.push(`${name}: the ${who}'s ${page} reads as if there were no work`);
      }
      seen.push({ name, who, state, read: { dashboard: entries(html.dashboard), history: entries(html.history) } });
    }
  }
  for (const [index, one] of seen.entries()) {
    for (const other of seen.slice(index + 1)) {
      if (one.who !== other.who || one.state.of !== other.state.of || one.state.pays === other.state.pays) continue;
      for (const page of ["dashboard", "history"] as const) {
        if (one.read[page].some((entry) => other.read[page].includes(entry))) wrong.push(`an entry of the ${one.who}'s ${page} reads the same for "${one.name}" and "${other.name}"`);
      }
    }
  }
  expect(wrong).toEqual([]);
});
