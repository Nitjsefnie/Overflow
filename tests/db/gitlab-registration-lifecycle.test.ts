/** @vitest-environment jsdom */

import { createElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Sql } from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { runMigrations } from "../../scripts/migrate";
import { startPostgresContainer } from "../support/postgres-container";
import { validDifficultyScheme } from "../support/difficulty-scheme";

// Rebind cached consumers to this file's mocks when workers are shared.
vi.hoisted(() => { vi.resetModules(); });
afterAll(() => { vi.resetModules(); });
vi.mock("next/navigation", () => ({ redirect: vi.fn(), useRouter: () => ({ refresh: vi.fn() }) }));

const { createRepositoryDeleteHandler } = await import("@/app/api/repositories/route");
const { DashboardContent } = await import("@/app/dashboard/page");
const { getDashboard } = await import("@/lib/dashboard/queries");
const { closeSql, getSql } = await import("@/lib/db/client");
const { GitHubGateway } = await import("@/lib/github/client");
const { PostgresRepositoryStore } = await import("@/lib/repositories/postgres-store");

const ORIGIN = "https://overflow.example";
let container: StartedTestContainer | undefined;
let sql: Sql;
let externalId = 88_000_000;
const originalDatabaseUrl = process.env.OVERFLOW_DATABASE_URL;

beforeAll(async () => {
  const started = await startPostgresContainer({ database: "gitlab_lifecycle", user: "gitlab_lifecycle" });
  container = started.container;
  process.env.OVERFLOW_DATABASE_URL = started.databaseUrl;
  sql = getSql();
  await runMigrations();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
afterAll(async () => {
  await closeSql(); await container?.stop();
  if (originalDatabaseUrl === undefined) delete process.env.OVERFLOW_DATABASE_URL;
  else process.env.OVERFLOW_DATABASE_URL = originalDatabaseUrl;
});

async function insertSponsor(): Promise<string> {
  const id = externalId++;
  const [row] = await sql<{ id: string }[]>`
    insert into users (github_user_id, github_login) values (${id}, ${`sponsor-${id}`}) returning id`;
  return row!.id;
}

/** A registered GitLab project with the hook registration installed. */
async function insertProject(sponsorId: string, ownerName: string) {
  const projectId = externalId++;
  await sql`
    insert into registered_repositories (github_repository_id, owner_name, sponsor_id, visibility, github_webhook_id,
      difficulty_scheme, provider, instance_url, forge_project_id)
    values (${projectId}, ${ownerName}, ${sponsorId}, 'PUBLIC', ${projectId}, ${sql.json(validDifficultyScheme())},
      'gitlab', 'https://gitlab.example.com', ${projectId})`;
  return projectId;
}

/** The DELETE route over the real store; GitLab answers 405 to a DELETE under any path but the project's current one. */
function unregisterRoute(sponsorId: string, project: { id: number; path: string }) {
  const forgeFetch: typeof fetch = async (input, init) => {
    const { method, url } = new Request(input, init);
    const addressed = /\/projects\/([^/]+)\/hooks\/\d+$/.exec(new URL(url).pathname)?.[1];
    const known = addressed !== undefined && [String(project.id), project.path].includes(decodeURIComponent(addressed));
    return method === "DELETE" && known ? new Response(null, { status: 204 }) : new Response("405", { status: 405 });
  };
  return createRepositoryDeleteHandler({
    getSession: async () => ({ user: { id: sponsorId, role: "MEMBER" } }),
    findAccountByTokenHash: async () => null,
    getCurrentRole: async () => "MEMBER",
    createRegistrationDependencies: async () => ({
      actor: { id: sponsorId, role: "MEMBER" },
      github: new GitHubGateway({ accessToken: "unused", fetch: async () => new Response("404", { status: 404 }) }),
      store: new PostgresRepositoryStore(sql),
      forgeIdentity: { instanceUrl: "https://gitlab.example.com", token: "fixture-token" },
      getForgeToken: async () => ({ token: "fixture-token", identityId: "identity-1" }),
      forgeFetch,
    }),
  });
}

function deleteRequest(body: string): Request {
  return new Request(`${ORIGIN}/api/repositories`, { method: "DELETE", body, headers: { origin: ORIGIN, "content-type": "application/json" } });
}

describe("unregistering a GitLab project", () => {
  it.each(["gl-group/widgets", "gl-group/tools/widgets"])("works from the dashboard's own control for %s", async (ownerName) => {
    vi.stubEnv("OVERFLOW_APP_URL", ORIGIN);
    const sponsorId = await insertSponsor();
    const id = await insertProject(sponsorId, ownerName);
    const route = unregisterRoute(sponsorId, { id, path: ownerName });
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) =>
      url === "/api/repositories" ? route(deleteRequest(String(init?.body))) : Response.json({ identities: [], subscription: null }));

    render(createElement(DashboardContent, { memberName: "Sponsor", isModerator: false, dashboard: await getDashboard(sponsorId) }));
    fireEvent.click(screen.getByRole("button", { name: `Unregister ${ownerName} on gitlab.example.com` }));
    fireEvent.click(screen.getByRole("button", { name: "Unregister it" }));

    await waitFor(async () => {
      const refusal = screen.queryAllByRole("alert").map((alert) => alert.textContent);
      const [row] = await sql<{ unregistered: boolean }[]>`
        select unregistered_at is not null as unregistered from registered_repositories where github_repository_id = ${id}`;
      expect({ refusal, unregistered: row!.unregistered }).toEqual({ refusal: [], unregistered: true });
    });
    const [repository] = (await getDashboard(sponsorId)).registeredRepositories;
    expect(repository).toMatchObject({ active: false, unregisteredAt: expect.any(String), issuesOnBoard: 0 });
  });

  // GitLab redirects GET and HEAD alone from a moved project's old path, and its documentation says to use the id.
  it("deletes the hook of a project that was renamed since the last reconciliation", async () => {
    vi.stubEnv("OVERFLOW_APP_URL", ORIGIN);
    const sponsorId = await insertSponsor();
    const id = await insertProject(sponsorId, "gl-group/old-name");
    const response = await unregisterRoute(sponsorId, { id, path: "gl-group/new-name" })(deleteRequest(JSON.stringify(
      { provider: "gitlab", instanceUrl: "https://gitlab.example.com", project: "gl-group/old-name" })));
    expect({ status: response.status, body: await response.json() }).toMatchObject({ status: 200, body: { webhookDeleted: true } });
  });
});
