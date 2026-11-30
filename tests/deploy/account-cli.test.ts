import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runAccountCli, type AccountCliDependencies } from "../../scripts/account";
import { runMigrations } from "../../scripts/migrate";
import { closeSql, getSql } from "@/lib/db/client";
import type { SqlClient } from "@/lib/db/types";
import { DELETED_ACCOUNT_LOGIN } from "@/lib/accounts/deletion";
import { DATA_SUBJECT_TOMBSTONE_LOGIN } from "@/lib/accounts/forge-person";
import { validDifficultyScheme } from "../support/difficulty-scheme";
import { startPostgresContainer, type StartedPostgres } from "../support/postgres-container";
import { createOwnedTempDirectoryRegistry } from "../support/owned-temp-directory";
import { balancesOf, insertAccount, insertSettlement } from "../support/team-fixtures";

const tempDirectories = createOwnedTempDirectoryRegistry([join(tmpdir(), "account-cli-home-")]);

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const operating = readFileSync(new URL("../../OPERATING.md", import.meta.url), "utf8");

const usageLine = "Usage: account.ts export --github-user-id <id>"
  + " | delete --github-user-id <id> [--confirm] [--release-teams [--allocate <account-uuid>=<points>]...]"
  + " | export-forge --provider github|gitlab --forge-id <id> [--instance-url <https-origin>] [--login <login>]"
  + " | remove-forge --provider github|gitlab --forge-id <id> [--instance-url <https-origin>] [--login <login>] [--confirm]"
  + " [--release-teams [--allocate <account-uuid>=<points>]...]"
  + " | unregister --github-user-id <id> [--confirm]"
  + " | distribute-team [--team <uuid> [--allocate <account-uuid>=<points>]... [--confirm]]";
const someone = "6f1b9a52-0d2e-4c1e-9b77-3f2a8c5d7e10";

/**
 * An sql client that fails the case the moment anything reaches for the
 * database, on ANY property access or call, so a grammar violation can never
 * hide a database round trip behind a plausible outcome — and so the failure
 * itself carries this message instead of a generic shape mismatch.
 */
const refusingSql = new Proxy((() => undefined) as unknown as SqlClient, {
  get() {
    throw new Error("must not touch the database");
  },
  apply() {
    throw new Error("must not touch the database");
  },
});

/**
 * An sql client whose every member rejects with a connection string, so the
 * sanitized-failure cases exercise exactly the error they name instead of a
 * stray TypeError about a missing method.
 */
function leakingSql(): SqlClient {
  const connectionError = () => new Error("postgres://private:password@db");
  return new Proxy((() => undefined) as unknown as SqlClient, {
    get() {
      return () => Promise.reject(connectionError());
    },
    apply() {
      throw connectionError();
    },
  });
}

function fixture(sql: SqlClient): { lines: string[]; dependencies: AccountCliDependencies } {
  const lines: string[] = [];
  return { lines, dependencies: { sql, write: (line) => lines.push(line) } };
}

describe("account CLI grammar", () => {
  it.each([
    { args: [] },
    { args: ["export"] },
    { args: ["delete"] },
    { args: ["reconcile", "--github-user-id", "1"] },
    { args: ["--github-user-id", "1"] },
    { args: ["export", "--github-user-id"] },
    { args: ["export", "--github-user-id", ""] },
    { args: ["export", "--github-user-id", "abc"] },
    { args: ["export", "--github-user-id", "0"] },
    { args: ["export", "--github-user-id", "-1"] },
    { args: ["export", "--github-user-id", "1.5"] },
    { args: ["export", "--github-user-id", "9007199254740993"] },
    { args: ["export", "--github-user-id", "1", "--confirm"] },
    { args: ["export", "--github-user-id", "1", "extra"] },
    { args: ["delete", "--github-user-id"] },
    { args: ["delete", "--github-user-id", "0"] },
    { args: ["delete", "--confirm"] },
    { args: ["delete", "--github-user-id", "1", "extra"] },
    { args: ["delete", "--github-user-id", "1", "--confirm", "extra"] },
    { args: ["delete", "--github-user-id", "1", "--confirm", "--confirm"] },
    { args: ["delete", "--github-user-id", "1", "--github-user-id", "2"] },
    { args: ["export-forge"] },
    { args: ["export-forge", "--forge-id", "1"] },
    { args: ["export-forge", "--provider", "github"] },
    { args: ["export-forge", "--provider", "sourcehut", "--forge-id", "1"] },
    { args: ["export-forge", "--provider", "github", "--forge-id", "0"] },
    { args: ["export-forge", "--provider", "github", "--forge-id", "abc"] },
    { args: ["export-forge", "--provider", "github", "--forge-id"] },
    { args: ["export-forge", "--provider", "github", "--forge-id", "1", "--github-user-id", "2"] },
    { args: ["export-forge", "--provider", "github", "--forge-id", "1", "--confirm"] },
    { args: ["export-forge", "--provider", "github", "--forge-id", "1", "--login"] },
    { args: ["export-forge", "--provider", "github", "--forge-id", "1", "--login", ""] },
    { args: ["export-forge", "--provider", "github", "--forge-id", "1", "--login", "a", "--login", "b"] },
    { args: ["export-forge", "--provider", "github", "--forge-id", "1", "extra"] },
    { args: ["export", "--provider", "github", "--forge-id", "1"] },
    { args: ["export", "--github-user-id", "1", "--login", "a"] },
    { args: ["remove-forge", "--provider", "github", "--forge-id", "1", "--confirm", "--confirm"] },
    { args: ["remove-forge", "--provider", "github", "--forge-id", "1", "extra"] },
    { args: ["remove-forge", "--forge-id", "1", "--confirm"] },
    { args: ["remove-forge", "--provider", "gitlab", "--forge-id", "1", "--confirm"] },
    { args: ["export-forge", "--provider", "gitlab", "--forge-id", "1"] },
    { args: ["export-forge", "--provider", "gitlab", "--instance-url", "http://gitlab.example", "--forge-id", "1"] },
    { args: ["export-forge", "--provider", "github", "--instance-url", "https://other.example", "--forge-id", "1"] },
    { args: ["export-forge", "--provider", "gitlab", "--instance-url", "https://gitlab.example", "--instance-url", "https://other.example", "--forge-id", "1"] },
    { args: ["unregister"] },
    { args: ["unregister", "--github-user-id", "1", "extra"] },
    { args: ["unregister", "--github-user-id", "1", "--confirm", "--confirm"] },
    { args: ["unregister", "--github-user-id", "1", "--provider", "github"] },
    { args: ["unregister", "--github-user-id", "1", "--forge-id", "1"] },
    { args: ["unregister", "--github-user-id", "1", "--login", "a"] },
    { args: ["unregister", "--github-user-id", "1", "--instance-url", "https://gitlab.example"] },
    { args: ["delete", "--github-user-id", "1", "--allocate", `${someone}=1`] },
    { args: ["remove-forge", "--provider", "github", "--forge-id", "1", "--allocate", `${someone}=1`] },
    { args: ["delete", "--github-user-id", "1", "--release-teams", "--release-teams"] },
    { args: ["delete", "--github-user-id", "1", "--release-teams", "--allocate"] },
    { args: ["delete", "--github-user-id", "1", "--release-teams", "--allocate", someone] },
    { args: ["delete", "--github-user-id", "1", "--release-teams", "--allocate", "someone=1"] },
    { args: ["delete", "--github-user-id", "1", "--release-teams", "--allocate", `${someone}=-1`] },
    { args: ["delete", "--github-user-id", "1", "--release-teams", "--allocate", `${someone}=1.5`] },
    { args: ["delete", "--github-user-id", "1", "--release-teams", "--allocate", `${someone}=9007199254740993`] },
    { args: ["export", "--github-user-id", "1", "--release-teams"] },
    { args: ["export-forge", "--provider", "github", "--forge-id", "1", "--release-teams"] },
    { args: ["unregister", "--github-user-id", "1", "--release-teams"] },
    { args: ["distribute-team", "--confirm"] },
    { args: ["distribute-team", "--allocate", `${someone}=1`] },
    { args: ["distribute-team", "--team"] },
    { args: ["distribute-team", "--team", "not-a-uuid"] },
    { args: ["distribute-team", "--team", `${someone}0`] },
    { args: ["distribute-team", "--team", `0${someone}`] },
    { args: ["distribute-team", "--team", someone, "--team", someone] },
    { args: ["distribute-team", "--team", someone, "--confirm", "--confirm"] },
    { args: ["distribute-team", "--team", someone, "--allocate", `${someone}=-1`] },
    { args: ["distribute-team", "--team", someone, "--release-teams"] },
    { args: ["distribute-team", "--team", someone, "--github-user-id", "1"] },
    { args: ["distribute-team", "--team", someone, "--provider", "github"] },
    { args: ["distribute-team", "extra"] },
    { args: ["delete", "--github-user-id", "1", "--team", someone] },
  ])("rejects $args before touching the database", async ({ args }) => {
    const { lines, dependencies } = fixture(refusingSql);
    expect(await runAccountCli(args, dependencies)).toBe(2);
    expect(lines).toEqual([usageLine]);
  });

  it("reaches the database for a grammatically valid command, failing sanitized", async () => {
    const { lines, dependencies } = fixture(refusingSql);
    expect(await runAccountCli(["export", "--github-user-id", "42"], dependencies)).toBe(1);
    expect(lines).toEqual(['{"failure":"ACCOUNT_COMMAND_FAILED"}']);
  });

  it("resolves no database client for a usage error, even with no OVERFLOW_DATABASE_URL", async () => {
    // No sql supplied, so the only way to a client is the default getSql()
    // path — and with no OVERFLOW_DATABASE_URL that throws. closeSql() first empties
    // the module-level client cache, which earlier files in the same worker
    // (isolate: false) may have filled under their own OVERFLOW_DATABASE_URL: without
    // it, an eager getSql() before parsing would ride that cached client
    // instead of re-reading the deleted variable and throwing. Exit 2 with
    // the bare usage line therefore proves parsing happened before any
    // client was resolved.
    const lines: string[] = [];
    const writeOnlyDependencies = { write: (line: string) => lines.push(line) } as unknown as AccountCliDependencies;
    const previousDatabaseUrl = process.env.OVERFLOW_DATABASE_URL;
    await closeSql();
    delete process.env.OVERFLOW_DATABASE_URL;
    try {
      expect(await runAccountCli(["export", "--github-user-id", "0"], writeOnlyDependencies)).toBe(2);
    } finally {
      if (previousDatabaseUrl !== undefined) process.env.OVERFLOW_DATABASE_URL = previousDatabaseUrl;
    }
    expect(lines).toEqual([usageLine]);
  });

  it.each([
    { command: "export", arguments: ["export", "--github-user-id", "1"] },
    { command: "delete", arguments: ["delete", "--github-user-id", "1", "--confirm"] },
    { command: "export-forge", arguments: ["export-forge", "--provider", "github", "--forge-id", "1"] },
    { command: "remove-forge", arguments: ["remove-forge", "--provider", "gitlab", "--instance-url", "https://gitlab.example", "--forge-id", "1", "--confirm"] },
    { command: "unregister", arguments: ["unregister", "--github-user-id", "1", "--confirm"] },
    { command: "delete --release-teams", arguments: ["delete", "--github-user-id", "1", "--release-teams", "--allocate", `${someone}=1`] },
    { command: "remove-forge --release-teams", arguments: ["remove-forge", "--provider", "github", "--forge-id", "1", "--release-teams", "--allocate", `${someone}=0`, "--confirm"] },
    { command: "distribute-team listing", arguments: ["distribute-team"] },
    { command: "distribute-team", arguments: ["distribute-team", "--team", someone, "--allocate", `${someone}=1`, "--confirm"] },
  ])("sanitizes a failing $command instead of printing the connection string", async ({ arguments: argumentsList }) => {
    const { lines, dependencies } = fixture(leakingSql());
    expect(await runAccountCli(argumentsList, dependencies)).toBe(1);
    expect(lines).toEqual(['{"failure":"ACCOUNT_COMMAND_FAILED"}']);
    expect(lines.join("\n")).not.toContain("password");
  });
});

// ---------------------------------------------------------------------------
// The runbook. The documented commands must stay literal, loadable and
// working, so the runbook cannot drift from the script.
// ---------------------------------------------------------------------------

const accountScriptPrefix = "node --experimental-transform-types --import ./scripts/register-path-aliases.ts scripts/account.ts";

function extractAccountCommands(markdown: string): string[] {
  const section = markdown.split(/^## Account deletion and export\r?$/m)[1]?.split(/^## /m)[0] ?? "";
  return [...section.matchAll(/^```bash\r?\n([\s\S]*?)^```\s*$/gm)].flatMap((block) => block[1]!.split(/\r?\n/))
    .filter((line) => line.startsWith(accountScriptPrefix));
}

const documentedCommands = extractAccountCommands(operating);

/**
 * The documented line's words, with the placeholder replaced by a seeded id.
 * Any shell syntax that a shell would reinterpret fails the case instead of
 * being silently passed through.
 */
function documentedArgumentWords(command: string, githubUserId: number): string[] {
  const words = command.replaceAll("<github-user-id>", String(githubUserId)).replaceAll("<forge-id>", String(githubUserId))
    .replaceAll("<provider>", "github")
    .replaceAll("<forge-origin>", "https://github.com")
    .trim()
    .split(/\s+/);
  for (const word of words) {
    for (const character of word) {
      if ("$`\\;&|<>(){}*?[]~!'\"".includes(character)) {
        throw new Error(`Unsupported shell syntax ${JSON.stringify(character)} in documented command: ${command}`);
      }
    }
  }
  return words;
}

function spawnDocumented(words: readonly string[], environment: Record<string, string>) {
  const result = spawnSync(words[0]!, words.slice(1), {
    cwd: repositoryRoot,
    // Next requires NODE_ENV on ProcessEnv, but Node accepts an environment
    // without it. Keep the child's allowlist independent of that augmentation.
    env: environment as NodeJS.ProcessEnv,
    encoding: "utf8",
    timeout: 60_000,
  });
  if (result.error) throw result.error;
  expect(result.signal).toBeNull();
  return result;
}

describe("documented account commands", () => {
  it("documents exactly the account and forge-keyed invocations, in order", () => {
    expect(documentedCommands, "No account commands found in the OPERATING.md bash block").not.toHaveLength(0);
    const argumentShapes = documentedCommands.map((command) => command.slice(accountScriptPrefix.length).trim().split(/\s+/));
    expect(argumentShapes).toEqual([
      ["export", "--github-user-id", "<github-user-id>"],
      ["delete", "--github-user-id", "<github-user-id>"],
      ["delete", "--github-user-id", "<github-user-id>", "--confirm"],
      ["export-forge", "--provider", "<provider>", "--instance-url", "<forge-origin>", "--forge-id", "<forge-id>"],
      ["remove-forge", "--provider", "<provider>", "--instance-url", "<forge-origin>", "--forge-id", "<forge-id>"],
      ["remove-forge", "--provider", "<provider>", "--instance-url", "<forge-origin>", "--forge-id", "<forge-id>", "--confirm"],
    ]);
  });

  it("loads under the documented flags without a database and fails sanitized", () => {
    const home = tempDirectories.create(join(tmpdir(), "account-cli-home-"));
    try {
      const words = documentedArgumentWords(documentedCommands[0]!, 42);
      const result = spawnDocumented(words, { PATH: process.env.PATH!, HOME: home });
      expect(result.status).toBe(1);
      expect(result.stdout.trim()).toBe('{"failure":"ACCOUNT_COMMAND_FAILED"}');
      for (const loadingError of ["ERR_MODULE_NOT_FOUND", "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX", "Cannot find package", "SyntaxError"]) {
        expect(result.stderr).not.toContain(loadingError);
      }
    } finally {
      tempDirectories.dispose(home);
    }
  }, 120_000);
});

describe("account CLI with PostgreSQL", () => {
  let started: StartedPostgres;
  let sql: Sql;
  const originalDatabaseUrl = process.env.OVERFLOW_DATABASE_URL;

  let seedCounter = 0;

  function nextGithubUserId(): number {
    seedCounter += 1;
    return 9_650_000 + seedCounter;
  }

  async function seedUser(login: string): Promise<number> {
    const githubUserId = nextGithubUserId();
    await sql`
      insert into users (github_user_id, github_login)
      values (${githubUserId}, ${login})
    `;
    return githubUserId;
  }

  async function userRow(githubUserId: number) {
    const [row] = await sql<{ github_login: string; avatar_url: string | null; encrypted_oauth_token: Buffer | null; deleted_at: Date | null }[]>`
      select github_login, avatar_url, encrypted_oauth_token, deleted_at
      from users where github_user_id = ${githubUserId}
    `;
    return row!;
  }

  async function seedRegistration(sponsorId: string, ownerName: string) {
    await sql`
      insert into registered_repositories
        (github_repository_id, owner_name, sponsor_id, visibility, github_webhook_id,
         difficulty_scheme, reconciliation_not_before)
      values (${nextGithubUserId() + 10_000}, ${ownerName}, ${sponsorId}, 'PUBLIC',
        ${nextGithubUserId() + 10_000}, ${sql.json(validDifficultyScheme())}, now() + interval '1 day')
    `;
  }

  beforeAll(async () => {
    started = await startPostgresContainer({ database: "account_cli_test", user: "account_cli_test", password: "account_cli_test" });
    process.env.OVERFLOW_DATABASE_URL = started.databaseUrl;
    sql = getSql();
    await runMigrations();
  }, 120_000);

  afterAll(async () => {
    await closeSql();
    await started.container.stop();
    if (originalDatabaseUrl === undefined) delete process.env.OVERFLOW_DATABASE_URL;
    else process.env.OVERFLOW_DATABASE_URL = originalDatabaseUrl;
  }, 120_000);

  it("exports a seeded account", async () => {
    const githubUserId = await seedUser("export-me");
    const { lines, dependencies } = fixture(getSql());
    expect(await runAccountCli(["export", "--github-user-id", String(githubUserId)], dependencies)).toBe(0);
    expect(JSON.parse(lines[0]!).account.githubUserId).toBe(githubUserId);
  });

  it("reports an unknown account as a failure", async () => {
    const { lines, dependencies } = fixture(getSql());
    expect(await runAccountCli(["export", "--github-user-id", "9999999"], dependencies)).toBe(1);
    expect(JSON.parse(lines[0]!)).toEqual({ failure: "UNKNOWN_ACCOUNT", githubUserId: 9999999 });
  });

  it("plans the deletion without confirming and leaves the row unchanged", async () => {
    const githubUserId = await seedUser("planned-delete");
    const before = await userRow(githubUserId);
    const { lines, dependencies } = fixture(getSql());
    expect(await runAccountCli(["delete", "--github-user-id", String(githubUserId)], dependencies)).toBe(3);
    expect(JSON.parse(lines[0]!).kind).toBe("PLANNED");
    expect(await userRow(githubUserId)).toEqual(before);
  });

  it("deletes on --confirm, idempotently", async () => {
    const githubUserId = await seedUser("confirmed-delete");
    const { lines, dependencies } = fixture(getSql());
    expect(await runAccountCli(["delete", "--github-user-id", String(githubUserId), "--confirm"], dependencies)).toBe(0);
    expect(JSON.parse(lines[0]!).kind).toBe("DELETED");
    const repeat = fixture(getSql());
    expect(await runAccountCli(["delete", "--github-user-id", String(githubUserId), "--confirm"], repeat.dependencies)).toBe(0);
    expect(JSON.parse(repeat.lines[0]!).alreadyDeleted).toBe(true);
  });

  it("delete refuses a sponsor with SPONSOR_BLOCKED, naming the registration", async () => {
    const githubUserId = await seedUser("blocked-delete-SPONSOR_BLOCKED");
    const [account] = await sql<{ id: string }[]>`select id from users where github_user_id = ${githubUserId}`;
    await seedRegistration(account!.id, "octocat/hello-world");
    const { lines, dependencies } = fixture(getSql());
    expect(await runAccountCli(["delete", "--github-user-id", String(githubUserId), "--confirm"], dependencies)).toBe(1);
    expect(lines.map((line) => JSON.parse(line))).toEqual([{ kind: "SPONSOR_BLOCKED", repositories: [{ ownerName: "octocat/hello-world", provider: "github", instanceUrl: null }], githubUserId }]);
    expect(await userRow(githubUserId)).toMatchObject({ github_login: "blocked-delete-SPONSOR_BLOCKED", deleted_at: null });
  });

  it("unregister plans, then releases the sponsor's registrations on --confirm so the delete completes", async () => {
    const githubUserId = await seedUser("operator-unregister");
    const [account] = await sql<{ id: string }[]>`select id from users where github_user_id = ${githubUserId}`;
    await seedRegistration(account!.id, "octocat/unregister-me");
    const run = async (...args: string[]) => {
      const { lines, dependencies } = fixture(getSql());
      return { status: await runAccountCli([...args, "--github-user-id", String(githubUserId)], dependencies), outcome: JSON.parse(lines[0]!) };
    };
    expect(await run("unregister")).toMatchObject({ status: 3, outcome: { kind: "PLANNED", repositories: [{ ownerName: "octocat/unregister-me", queuesWebhookCleanup: true }] } });
    expect(await run("unregister", "--confirm")).toMatchObject({ status: 0, outcome: { kind: "UNREGISTERED", repositories: [{ outcome: "UNREGISTERED" }] } });
    expect(await run("delete", "--confirm")).toMatchObject({ status: 0, outcome: { kind: "DELETED" } });
  });

  it.each(["delete", "remove-forge"])("%s refuses a lead with TEAM_LEAD_BLOCKED, and with --release-teams plans the release, refuses a positive entry for an empty team and erases on --confirm", async (command) => {
    const githubUserId = await seedUser(`release-${command}`);
    const [lead, member] = await sql<{ id: string }[]>`select id from users where github_user_id in (${githubUserId}, ${await seedUser(`released-${command}`)}) order by github_user_id`;
    const [team] = await sql<{ id: string; name: string }[]>`insert into teams (lead_id, name) values (${lead!.id}, ${`release ${command}`}) returning id, name`;
    await sql`insert into team_memberships (team_id, user_id) values (${team!.id}, ${lead!.id}), (${team!.id}, ${member!.id})`;
    const target = command === "delete" ? ["--github-user-id", String(githubUserId)] : ["--provider", "github", "--forge-id", String(githubUserId)];
    const run = async (...args: string[]) => {
      const { lines, dependencies } = fixture(getSql());
      return { status: await runAccountCli([command, ...target, ...args], dependencies), outcome: lines.map((line) => JSON.parse(line)) };
    };
    expect(await run("--confirm")).toEqual({ status: 1, outcome: [{ kind: "TEAM_LEAD_BLOCKED", ...command === "delete" ? { githubUserId, team: { ...team } }
      : { provider: "github", instanceUrl: "https://github.com", forgeId: githubUserId, teams: [{ ...team }] } }] });
    expect(await run("--release-teams")).toMatchObject({ status: 3, outcome: [{ kind: "PLANNED", teamRelease: [{ id: team!.id, balance: 0, distributions: [], endedMemberships: [member!.id] }] }] });
    // The account id is accepted in either case, so the refusal names the sum, not the membership.
    expect(await run("--release-teams", "--allocate", `${member!.id.toUpperCase()}=1`)).toMatchObject({ status: 1, outcome: [{ kind: "ALLOCATION_REFUSED", reason: "SUM_MISMATCH" }] });
    expect(await userRow(githubUserId)).toMatchObject({ github_login: `release-${command}`, deleted_at: null });
    expect(await run("--release-teams", "--confirm")).toMatchObject({ status: 0, outcome: [{ kind: command === "delete" ? "DELETED" : "REMOVED", teamRelease: [{ endedMemberships: [member!.id] }] }] });
  });

  it("distribute-team lists a deleted lead's credited team, refuses or plans writing nothing, and distributes on --confirm", async () => {
    const [lead, member, debtor] = [await insertAccount(sql), await insertAccount(sql), await insertAccount(sql)];
    const [team, liveTeam] = await sql<{ id: string }[]>`insert into teams (lead_id, name) values (${lead.id}, 'deleted lead'), (${debtor.id}, 'live lead') returning id`;
    await sql`insert into team_memberships (team_id, user_id, joined_at) values (${team!.id}, ${lead.id}, '2026-01-01'), (${team!.id}, ${member.id}, '2026-02-01')`;
    await insertSettlement(sql, { author: member, debtor, credits: 6, teamId: team!.id });
    await sql`update users set deleted_at = now() where id = ${lead.id}`;
    const run = async (...args: string[]) => {
      const { lines, dependencies } = fixture(getSql());
      return { status: await runAccountCli(["distribute-team", ...args], dependencies), outcome: lines.map((line) => JSON.parse(line)) };
    };
    const view = { id: team!.id, name: "deleted lead", leadId: lead.id, balance: 6, recipients: [lead, member].map(({ id, login }) => ({ accountId: id, login, deleted: id === lead.id })) };
    const unknown = randomUUID();
    const planned = { team: view, distributions: [{ accountId: member.id, points: 6 }] };
    expect(await run()).toEqual({ status: 0, outcome: [{ teams: [view] }] });
    expect(await run("--team", unknown.toUpperCase())).toEqual({ status: 1, outcome: [{ kind: "UNKNOWN_TEAM", teamId: unknown }] });
    expect(await run("--team", liveTeam!.id)).toEqual({ status: 1, outcome: [{ kind: "LEAD_NOT_DELETED", teamId: liveTeam!.id }] });
    expect(await run("--team", team!.id, "--confirm")).toEqual({ status: 1, outcome: [{ kind: "ALLOCATION_REFUSED", reason: "SUM_MISMATCH", team: view }] });
    expect(await run("--team", team!.id, "--allocate", `${member.id}=6`)).toEqual({ status: 3, outcome: [{ kind: "PLANNED", ...planned }] });
    expect(await balancesOf(sql, team!.id, member.id)).toEqual([6, 0]);
    expect(await run("--team", team!.id, "--allocate", `${member.id}=6`, "--confirm")).toEqual({ status: 0, outcome: [{ kind: "DISTRIBUTED", ...planned }] });
    expect(await balancesOf(sql, team!.id, member.id)).toEqual([0, 6]);
    expect(await run()).toEqual({ status: 0, outcome: [{ teams: [] }] });
  });

  it("unregister exits 1 for an unknown account, and naming the row when the store refuses it", async () => {
    const unknown = fixture(getSql());
    expect(await runAccountCli(["unregister", "--github-user-id", "9999999", "--confirm"], unknown.dependencies)).toBe(1);
    expect(JSON.parse(unknown.lines[0]!)).toEqual({ kind: "UNKNOWN_ACCOUNT", githubUserId: 9999999 });
    const githubUserId = await seedUser("operator-unregister-raced");
    const [account, taker] = await sql<{ id: string }[]>`select id from users where github_user_id in (${githubUserId}, ${await seedUser("raced-taker")}) order by github_user_id`;
    await seedRegistration(account!.id, "octocat/raced-away");
    // The sponsor changes right after the command lists its rows, so the store's own sponsor check refuses the write.
    const racing = new Proxy(getSql(), {
      apply(target, thisArg, args: [TemplateStringsArray, ...unknown[]]) {
        const pending = Reflect.apply(target, thisArg, args);
        return args[0].join("?").includes("unregistered_at is null")
          ? pending.then(async (rows: unknown) => { await target`update registered_repositories set sponsor_id = ${taker!.id} where owner_name = 'octocat/raced-away'`; return rows; })
          : pending;
      },
    });
    const { lines, dependencies } = fixture(racing);
    expect(await runAccountCli(["unregister", "--github-user-id", String(githubUserId), "--confirm"], dependencies)).toBe(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ kind: "UNREGISTER_INCOMPLETE", repositories: [{ ownerName: "octocat/raced-away", outcome: "FORBIDDEN" }] });
  });

  it("runs the documented commands in document order against a seeded account", async () => {
    const githubUserId = await seedUser("documented-run");
    const home = tempDirectories.create(join(tmpdir(), "account-cli-home-"));
    try {
      const environment: Record<string, string> = { PATH: process.env.PATH!, HOME: home, OVERFLOW_DATABASE_URL: started.databaseUrl };
      const statuses: (number | null)[] = [];
      const results: ReturnType<typeof spawnDocumented>[] = [];
      for (const command of documentedCommands) {
        const words = documentedArgumentWords(command, githubUserId);
        const result = spawnDocumented(words, environment);
        results.push(result);
        statuses.push(result.status);
      }
      // export, delete dry-run, delete, forge export, forge removal dry-run,
      // forge removal --confirm. The forge commands key the same person by
      // their numeric forge id — for provider github that is the account's
      // own numeric id — and run after the account deletion, which the
      // pseudonymised row survives.
      expect(statuses, "The documented commands must export (0), dry-run (3), delete (0) in both grammars").toEqual([0, 3, 0, 0, 3, 0]);
      const exported = JSON.parse(results[0]!.stdout);
      expect(exported.account.githubUserId).toBe(githubUserId);
      const forgeExport = JSON.parse(results[3]!.stdout);
      expect(forgeExport.formatVersion).toBe(1);
      // The account deletion ran first, so the login copy the export resolves
      // from the surviving id-keyed row is the deletion tombstone.
      expect(forgeExport.logins).not.toContain(DELETED_ACCOUNT_LOGIN);
      const forgeRemoval = JSON.parse(results[5]!.stdout);
      expect(forgeRemoval.kind).toBe("REMOVED");
    } finally {
      tempDirectories.dispose(home);
    }
    const row = await userRow(githubUserId);
    // The forge removal ran last: its tombstone is the final login on the
    // pseudonymised row the account deletion stamped.
    expect(row.github_login).toBe(DATA_SUBJECT_TOMBSTONE_LOGIN);
    expect(row.deleted_at).not.toBeNull();
  }, 120_000);
});
