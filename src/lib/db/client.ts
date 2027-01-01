import { readEnv } from "../env.ts";
import postgres from "postgres";
import type { SqlClient, TransactionCallback } from "@/lib/db/types";
import { replaceableClient, watchForStall, type ReplaceableClient, type StallWatch } from "./stall-watch.ts";
export { redactPostgresError } from "./redact-postgres-error.ts";

/** Connections available for ordinary application work. */
const WORK_POOL_MAX = 10;

/**
 * Connections reserved for reconciliation coordination.
 *
 * A session advisory lock lives on the connection that took it, so a
 * coordinator has to hold one for its whole critical section — which spans
 * every GitHub call the reconciliation makes. Taking that connection from the
 * work pool starves the work it is protecting: enough concurrent coordinators
 * and no connection is left for the queries they exist to serialize. Keeping
 * coordination on its own bounded client makes lock holding cost the work pool
 * nothing, and the bound keeps coordination from monopolizing the server.
 *
 * The bound is the work pool's own capacity because that is the coordinator
 * concurrency the shared pool already served: a coordinator that could once
 * have taken a work connection must still get a coordination connection, or
 * isolating coordination would trade starvation for a refusal at lower load.
 */
export const RECONCILIATION_COORDINATION_POOL_MAX = WORK_POOL_MAX;

/**
 * Seconds a connection attempt may take, counting from the socket connecting
 * to the server's first response. A database on the same host answers or it
 * is down, so anything above a few seconds is only the client waiting to
 * report a failure it already knows: the library default is 30 s, which is how
 * long every caller queued behind a dead database hangs.
 * DATABASE_CONNECT_TIMEOUT_SECONDS overrides it for a host too starved to
 * connect in 5 s; it has no disabled value, so a dead database never hangs.
 */
const CONNECT_TIMEOUT_SECONDS = 5;

/** Seconds a server that no longer answers gets beyond the connect deadline before waiting queries are given up. */
const STALL_ANSWER_SECONDS = 5;

/** The longest connect deadline whose milliseconds fit Node's 32-bit timer; a longer one would fire at once. */
const MAX_CONNECT_TIMEOUT_SECONDS = Math.floor(2147483647 / 1000);

/**
 * Seconds a pooled connection may sit fully idle before the client closes it.
 * The library default keeps every connection forever; 5 minutes retires the
 * ones a burst left behind without touching the steady-state set.
 */
const IDLE_TIMEOUT_SECONDS = 300;

/**
 * Seconds a pooled connection is kept before the client recycles it, bounded
 * so no connection outlives a bounded amount of server-side state. The
 * library default is a random 30-60 minutes.
 */
const MAX_LIFETIME_SECONDS = 1800;

/**
 * The statement deadline, in milliseconds, that every connection of the work
 * pool advertises through its startup packet, so the server — not a
 * client-side race — bounds a statement that runs too long.
 *
 * The bound this default exists for is not outage detection: a down database
 * is caught by connect_timeout (5 s) and an unreachable one fails every queued
 * caller anyway. It is a ceiling on a single statement's lifetime — lock waits
 * included — that still tolerates legitimate contention: the longest measured
 * lock-holding transaction is a fold publication at 10.6-26.3 s (seeded 6,000
 * issues plus 6,000 PRs), ~23x under this default; 600 s also exceeds the p95
 * 207 s of whole production reconciliation runs, yet still ends a stuck
 * statement or wait. Long statements opt out where they run: the migration
 * runner and the prune script lift the deadline on their own
 * connections/transactions (see those call sites).
 */
const DEFAULT_STATEMENT_TIMEOUT_MS = "600000";

/**
 * The coordination pool advertises NO statement deadline: its statements are
 * coordination primitives — advisory try-locks, unlock and session-identity
 * checks, the webhook-upgrade transaction lock — each fast on an uncontended
 * server, and the one blocking wait it can queue on (the webhook-upgrade lock
 * behind a slow holder) is a wait, not work. A deadline there could only cancel
 * a legitimate wait, so it is absent outright.
 */
const COORDINATION_STATEMENT_TIMEOUT_MS = "0";

type PostgresNotice = {
  severity?: string;
  severity_local?: string;
  message?: string;
};

/** Keeps PostgreSQL notices readable and separate from structured stdout. */
function reportPostgresNotice(notice: PostgresNotice): void {
  const severity = notice.severity_local ?? notice.severity ?? "NOTICE";
  const message = (notice.message ?? "PostgreSQL notice").replace(/[\r\n]+/g, " ");
  process.stderr.write(`${severity}: ${message}\n`);
}

/**
 * Reads the statement deadline the environment names, falling back to the
 * default only when the variable is UNSET. A set-but-invalid value — empty,
 * non-numeric, negative, or zero — throws at client construction, naming the
 * variable and the problem: the value rides the startup packet of every
 * connection this client opens, so an empty string is rejected rather than
 * read as no deadline.
 */
function statementTimeoutMs(): string {
  return positiveWholeNumberFromEnv("DATABASE_STATEMENT_TIMEOUT_MS",
    "milliseconds, the statement deadline every connection of the work pool advertises to the server") ?? DEFAULT_STATEMENT_TIMEOUT_MS;
}

/** The connect deadline the environment names, else CONNECT_TIMEOUT_SECONDS; validated as statementTimeoutMs is. */
function connectTimeoutSeconds(): number {
  const raw = positiveWholeNumberFromEnv("DATABASE_CONNECT_TIMEOUT_SECONDS",
    `seconds up to ${MAX_CONNECT_TIMEOUT_SECONDS}, the deadline for a pool connection to become ready`, MAX_CONNECT_TIMEOUT_SECONDS);
  return raw === undefined ? CONNECT_TIMEOUT_SECONDS : Number.parseInt(raw, 10);
}

/** The variable's value when unset or a positive whole number up to max; anything else set throws, naming the variable. */
function positiveWholeNumberFromEnv(name: string, meaning: string, max = Infinity): string | undefined {
  const raw = readEnv(name);
  if (raw !== undefined && (!/^[0-9]+$/.test(raw) || Number.parseInt(raw, 10) === 0 || Number.parseInt(raw, 10) > max)) {
    throw new Error(`${name} is set but invalid: "${raw}". It must be a positive whole number of ${meaning}.`);
  }
  return raw;
}

/**
 * Builds one of the shared pools with the deadlines the pools carry: a bounded
 * connect phase, an idle cap, a bounded lifetime, and a server-enforced
 * statement deadline delivered as a startup parameter — the server applies it
 * session-wide, so it reaches every statement the pool serves, including ones
 * queued behind a stuck lock.
 */
function openPool(databaseUrl: string, max: number, statementTimeout: string): SqlClient {
  return postgres(databaseUrl, {
    max,
    connect_timeout: connectTimeoutSeconds(),
    idle_timeout: IDLE_TIMEOUT_SECONDS,
    max_lifetime: MAX_LIFETIME_SECONDS,
    onnotice: reportPostgresNotice,
    connection: {
      // The startup packet carries every parameter as text (the library
      // renders each one with `k + N + v`), so the value stays the string the
      // environment names; the library's ConnectionParameters type declares
      // number for this key, hence the widening assertion.
      statement_timeout: statementTimeout,
    } as unknown as postgres.ConnectionParameters,
  });
}

let client: ReplaceableClient | undefined;
let coordinationClient: ReplaceableClient | undefined;
let stallWatch: StallWatch | undefined;

/** One watch serves both pools, since they share the server; a stall gives up what either waits for. */
function openWatchedPool(max: number, statementTimeout: string): ReplaceableClient {
  // Read once: a later probe or replacement must reach the server this pool was opened on.
  const databaseUrl = requireDatabaseUrl();
  const watch = stallWatch ??= watchForStall({
    openProbe: () => openPool(databaseUrl, 1, COORDINATION_STATEMENT_TIMEOUT_MS),
    answerWithinSeconds: () => STALL_ANSWER_SECONDS + connectTimeoutSeconds(),
    onStall: () => { client?.replace(); coordinationClient?.replace(); },
  });
  return replaceableClient(() => openPool(databaseUrl, max, statementTimeout), watch.onUse);
}

function requireDatabaseUrl(): string {
  const databaseUrl = readEnv("DATABASE_URL");
  if (databaseUrl === undefined || databaseUrl.length === 0) {
    throw new Error("DATABASE_URL must be configured before using the database.");
  }
  return databaseUrl;
}

export function getSql(): SqlClient {
  if (client === undefined) {
    client = openWatchedPool(WORK_POOL_MAX, statementTimeoutMs());
  }

  return client.sql;
}

export function getCoordinationSql(): SqlClient {
  if (coordinationClient === undefined) {
    coordinationClient = openWatchedPool(RECONCILIATION_COORDINATION_POOL_MAX, COORDINATION_STATEMENT_TIMEOUT_MS);
  }

  return coordinationClient.sql;
}

export function withTransaction<T>(fn: TransactionCallback<T>): Promise<T> {
  return getSql().begin(fn) as Promise<T>;
}

export async function closeSql(): Promise<void> {
  const activeClient = client;
  const activeCoordinationClient = coordinationClient;
  const activeStallWatch = stallWatch;
  client = undefined;
  coordinationClient = undefined;
  stallWatch = undefined;
  await Promise.all([activeClient?.end(), activeCoordinationClient?.end(), activeStallWatch?.end()]);
}
