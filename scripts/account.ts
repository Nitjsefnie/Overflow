import { pathToFileURL } from "node:url";
import { closeSql, getSql } from "../src/lib/db/client.ts";
import { deleteAccount } from "../src/lib/accounts/deletion.ts";
import { exportAccount, formatAccountExport } from "../src/lib/accounts/export.ts";
import { operatorUnregister } from "../src/lib/accounts/operator-unregister.ts";
import { exportForgePerson, forgePersonInstance, removeForgePerson } from "../src/lib/accounts/forge-person.ts";
import { distributeDeletedLeadTeam, listDeletedLeadTeams, type TeamAllocationEntry, type TeamRelease } from "../src/lib/accounts/led-teams.ts";
import type { SqlClient } from "../src/lib/db/types.ts";

export type AccountCliDependencies = { sql: SqlClient; write(line: string): void };

const usageLine = "Usage: account.ts export --github-user-id <id>"
  + " | delete --github-user-id <id> [--confirm] [--release-teams [--allocate <account-uuid>=<points>]...]"
  + " | export-forge --provider github|gitlab --forge-id <id> [--instance-url <https-origin>] [--login <login>]"
  + " | remove-forge --provider github|gitlab --forge-id <id> [--instance-url <https-origin>] [--login <login>] [--confirm]"
  + " [--release-teams [--allocate <account-uuid>=<points>]...]"
  + " | unregister --github-user-id <id> [--confirm]"
  + " | distribute-team [--team <uuid> [--allocate <account-uuid>=<points>]... [--confirm]]";
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

type ParsedCommand =
  | { command: "export"; githubUserId: number }
  | { command: "delete"; githubUserId: number; confirm: boolean; releaseTeams?: TeamRelease }
  | { command: "unregister"; githubUserId: number; confirm: boolean }
  | { command: "distribute-team"; teamId: string | null; confirm: boolean; allocation: TeamAllocationEntry[] }
  | { command: "export-forge"; provider: string; forgeId: number; instanceUrl: string; login: string | null }
  | { command: "remove-forge"; provider: string; forgeId: number; instanceUrl: string; login: string | null; confirm: boolean; releaseTeams?: TeamRelease };

/**
 * The argument grammar, parsed whole before anything touches the database:
 * `export|delete|unregister --github-user-id <positive safe integer>`, plus
 * `--confirm` on `delete` and `unregister` alone; `export-forge|remove-forge --provider github|gitlab
 * --forge-id <positive safe integer>`, plus `--instance-url <https-origin>`
 * (required for GitLab), `--login <nonblank>` and, on
 * `remove-forge` alone, `--confirm`. `delete` and `remove-forge` also take
 * `--release-teams` once and, with it, repeatable `--allocate
 * <account-uuid>=<points>`. `distribute-team` takes nothing, or `--team <uuid>` with
 * repeatable `--allocate` and `--confirm`. Anything else — a missing or unknown
 * subcommand, a missing, duplicated or malformed id, provider or login,
 * `--confirm` on `export` or `export-forge`, an account flag on a forge
 * command or a forge flag on an account command, any extra argument — is a
 * usage failure.
 */
function parseAccountCommand(argumentsList: readonly string[]): ParsedCommand | null {
  const [command, ...rest] = argumentsList;
  if (command !== "export" && command !== "delete" && command !== "export-forge" && command !== "remove-forge" && command !== "unregister"
    && command !== "distribute-team") {
    return null;
  }
  const forgeCommand = command === "export-forge" || command === "remove-forge";
  let githubUserId: number | undefined;
  let provider: string | undefined;
  let forgeId: number | undefined;
  let instanceUrl: string | undefined;
  let login: string | null = null;
  let confirm = false;
  let releaseTeams = false;
  let teamId: string | null = null;
  const allocation: TeamAllocationEntry[] = [];
  for (let index = 0; index < rest.length; index++) {
    const argument = rest[index]!;
    if (argument === "--github-user-id") {
      if (forgeCommand || command === "distribute-team" || githubUserId !== undefined) {
        return null;
      }
      const value = rest[++index];
      if (value === undefined || !/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) {
        return null;
      }
      githubUserId = Number(value);
    } else if (argument === "--provider") {
      if (!forgeCommand || provider !== undefined) {
        return null;
      }
      const value = rest[++index];
      if (value !== "github" && value !== "gitlab") {
        return null;
      }
      provider = value;
    } else if (argument === "--forge-id") {
      if (!forgeCommand || forgeId !== undefined) {
        return null;
      }
      const value = rest[++index];
      if (value === undefined || !/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) {
        return null;
      }
      forgeId = Number(value);
    } else if (argument === "--instance-url") {
      if (!forgeCommand || instanceUrl !== undefined) return null;
      const value = rest[++index];
      if (value === undefined || value.trim().length === 0) return null;
      instanceUrl = value;
    } else if (argument === "--login") {
      if (!forgeCommand || login !== null) {
        return null;
      }
      const value = rest[++index];
      if (value === undefined || value.trim().length === 0) {
        return null;
      }
      login = value.trim();
    } else if (argument === "--confirm") {
      if ((command !== "delete" && command !== "remove-forge" && command !== "unregister" && command !== "distribute-team") || confirm) {
        return null;
      }
      confirm = true;
    } else if (argument === "--release-teams") {
      if ((command !== "delete" && command !== "remove-forge") || releaseTeams) return null;
      releaseTeams = true;
    } else if (argument === "--team") {
      const value = rest[++index] ?? "";
      if (command !== "distribute-team" || teamId !== null || !new RegExp(`^${uuid}$`, "i").test(value)) return null;
      teamId = value.toLowerCase();
    } else if (argument === "--allocate") {
      const entry = new RegExp(`^(${uuid})=(0|[1-9][0-9]*)$`, "i").exec(rest[++index] ?? "");
      if (entry === null || !Number.isSafeInteger(Number(entry[2]))) return null;
      allocation.push({ accountId: entry[1]!.toLowerCase(), points: Number(entry[2]) });
    } else {
      return null;
    }
  }
  if (command === "distribute-team") {
    return teamId === null && (confirm || allocation.length > 0) ? null : { command, teamId, confirm, allocation };
  }
  // --release-teams is delete and remove-forge only, so this bars --allocate elsewhere.
  if (allocation.length > 0 && !releaseTeams) return null;
  const release = releaseTeams ? { releaseTeams: { allocation } } : {};
  if (forgeCommand) {
    if (provider === undefined || forgeId === undefined) {
      return null;
    }
    try {
      instanceUrl = forgePersonInstance({ provider, forgeId, instanceUrl });
    } catch {
      return null;
    }
    return command === "export-forge"
      ? { command, provider, forgeId, instanceUrl, login }
      : { command, provider, forgeId, instanceUrl, login, confirm, ...release };
  }
  if (githubUserId === undefined) {
    return null;
  }
  return command === "delete" ? { command, githubUserId, confirm, ...release } : { command, githubUserId, confirm };
}

/**
 * The operator's account-deletion, account-export, sponsor-unregistration, deleted-lead team and forge-keyed
 * data-subject entry point. Grammar violations are answered with
 * the usage line and exit 2 before any dependency, pooled client or database
 * access; every command failure is reported sanitized as
 * ACCOUNT_COMMAND_FAILED, never with a connection string.
 */
export async function runAccountCli(
  argumentsList: readonly string[] = process.argv.slice(2),
  dependencies?: AccountCliDependencies,
): Promise<number> {
  const write = dependencies?.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const parsed = parseAccountCommand(argumentsList);
  if (parsed === null) {
    write(usageLine);
    return 2;
  }
  try {
    const sql = dependencies?.sql ?? getSql();
    if (parsed.command === "export") {
      const document = await exportAccount(sql, parsed.githubUserId);
      if (document === null) {
        write(JSON.stringify({ failure: "UNKNOWN_ACCOUNT", githubUserId: parsed.githubUserId }));
        return 1;
      }
      write(formatAccountExport(document));
      return 0;
    }
    if (parsed.command === "export-forge") {
      write(JSON.stringify(await exportForgePerson(sql, {
        provider: parsed.provider, instanceUrl: parsed.instanceUrl, forgeId: parsed.forgeId, login: parsed.login,
      })));
      return 0;
    }
    if (parsed.command === "remove-forge") {
      const outcome = await removeForgePerson(sql, {
        provider: parsed.provider, instanceUrl: parsed.instanceUrl, forgeId: parsed.forgeId, login: parsed.login,
      }, { confirm: parsed.confirm, releaseTeams: parsed.releaseTeams });
      write(JSON.stringify(outcome));
      switch (outcome.kind) {
        case "SPONSOR_BLOCKED":
        case "TEAM_LEAD_BLOCKED":
        case "ALLOCATION_REFUSED":
          return 1;
        case "PLANNED":
          return 3;
        case "REMOVED":
          return 0;
        default: {
          const unreachable: never = outcome;
          return unreachable;
        }
      }
    }
    if (parsed.command === "unregister") {
      const outcome = await operatorUnregister(sql, parsed.githubUserId, { confirm: parsed.confirm });
      write(JSON.stringify(outcome));
      switch (outcome.kind) {
        case "UNKNOWN_ACCOUNT":
        case "UNREGISTER_INCOMPLETE":
          return 1;
        case "PLANNED":
          return 3;
        case "UNREGISTERED":
          return 0;
        default: {
          const unreachable: never = outcome;
          return unreachable;
        }
      }
    }
    if (parsed.command === "distribute-team") {
      if (parsed.teamId === null) {
        write(JSON.stringify({ teams: await listDeletedLeadTeams(sql) }));
        return 0;
      }
      const outcome = await distributeDeletedLeadTeam(sql, parsed.teamId, { allocation: parsed.allocation }, parsed.confirm);
      write(JSON.stringify(outcome));
      switch (outcome.kind) {
        case "UNKNOWN_TEAM":
        case "LEAD_NOT_DELETED":
        case "ALLOCATION_REFUSED":
          return 1;
        case "PLANNED":
          return 3;
        case "DISTRIBUTED":
          return 0;
        default: {
          const unreachable: never = outcome;
          return unreachable;
        }
      }
    }
    if (parsed.command === "delete") {
      const outcome = await deleteAccount(sql, parsed.githubUserId, { confirm: parsed.confirm, releaseTeams: parsed.releaseTeams });
      write(JSON.stringify(outcome));
      switch (outcome.kind) {
        case "UNKNOWN_ACCOUNT":
        case "SPONSOR_BLOCKED":
        case "TEAM_LEAD_BLOCKED":
        case "ALLOCATION_REFUSED":
          return 1;
        case "PLANNED":
          return 3;
        case "DELETED":
          return 0;
        default: {
          const unreachable: never = outcome;
          return unreachable;
        }
      }
    }
    // A branch falling out of its switch fails here, never reaching another command.
    throw new Error("Unhandled account command outcome.");
  } catch {
    write(JSON.stringify({ failure: "ACCOUNT_COMMAND_FAILED" }));
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await runAccountCli();
  } finally {
    try {
      await closeSql();
    } catch {
      process.stdout.write(`${JSON.stringify({ failure: "CLOSE_FAILED" })}\n`);
      process.exitCode = 1;
    }
  }
}
