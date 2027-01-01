import { randomBytes } from "node:crypto";
import { readFileSync, writeSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import type { Readable } from "node:stream";
import { inject } from "vitest";
import { parse } from "yaml";
import { GenericContainer, Wait, getContainerRuntimeClient, type StartedTestContainer, type StoppedTestContainer, type WaitStrategy } from "testcontainers";
import postgres from "postgres";

export interface PostgresContainerOptions {
  database: string;
  user: string;
  /**
   * Optional: no test password is a secret worth committing,
   * so when omitted the helper generates a fresh random hex password for this
   * call — the per-suite role's password on the shared server, POSTGRES_PASSWORD
   * of a private container. A call site may still pass an explicit literal.
   */
  password?: string;
  /** Optional shell scripts copied into /docker-entrypoint-initdb.d/ before start. Test fixtures only. */
  initScripts?: ReadonlyArray<{ name: string; content: string }>;
}

export interface StartedPostgres {
  container: StartedTestContainer;
  /** postgresql://user:password@host:mappedPort/database; local URLs use a published IPv4 port. */
  databaseUrl: string;
}

/**
 * The connection facts for the ONE postgres server every DB suite in a run
 * shares. tests/support/global-setup.ts starts that container in
 * the main process; these facts are what crosses into each worker, so they
 * carry the container's id too — a worker never holds the container object
 * itself, and the id is how the facade forwards getId() (backup-restore execs
 * pg_dump and pg_restore through it). For a local Docker runtime, host is the
 * IPv4 loopback literal with its published port, so Node cannot fall back to
 * another family. IPv6-only publication is unsupported because the pinned
 * postgres client cannot parse a bracketed IPv6 URL host.
 */
export interface SharedPostgresFacts {
  host: string;
  port: number;
  adminUser: string;
  adminPassword: string;
  containerId: string;
}

/**
 * What global setup provides instead of facts when the shared container could
 * not start (no Docker, and so on). A message string, not an Error instance:
 * the provided context is JSON-serialised on its way to the workers, and an
 * Error would arrive as `{}`.
 */
export interface ParkedSharedPostgresFailure {
  error: string;
}

declare module "vitest" {
  interface ProvidedContext {
    sharedPostgres: SharedPostgresFacts | ParkedSharedPostgresFailure | undefined;
  }
}

const SHARED_POSTGRES_KEY = "sharedPostgres";
// POSTGRES_IMAGE exposes only 5432 inside the container. Docker's userland-proxy
// adds a second TCP leg whose local port is pg_stat_activity.client_port.
const CONTAINER_POSTGRES_PORT = 5432;
type DockerPortBinding = { HostIp: string; HostPort: string };

/** Selects a published IPv4 port locally; remote runtime endpoints pass through. */
function selectPostgresEndpoint(runtimeHost: string, bindings: readonly DockerPortBinding[] | null | undefined, mappedPort: number): { host: string; port: number } {
  if (runtimeHost !== "localhost" && runtimeHost !== "127.0.0.1" && runtimeHost !== "::1") {
    return { host: runtimeHost, port: mappedPort };
  }
  const usable = (bindings ?? []).filter(({ HostPort }) => {
    const port = Number(HostPort);
    return Number.isInteger(port) && port > 0 && port <= 65535;
  });
  if (usable.length === 0) {
    throw new Error(`no usable host-port binding for container port ${CONTAINER_POSTGRES_PORT}/tcp`);
  }
  const ipv4 = usable.find(({ HostIp }) => HostIp === "0.0.0.0" || HostIp === "127.0.0.1");
  const dualStack = usable.length === 1 && usable[0].HostIp === "" ? usable[0] : undefined;
  const selected = ipv4 ?? dualStack;
  if (selected === undefined) {
    throw new Error(`IPv6-only publication of container port ${CONTAINER_POSTGRES_PORT}/tcp is unsupported because the pinned postgres client cannot parse a bracketed IPv6 URL host`);
  }
  return { host: "127.0.0.1", port: Number(selected.HostPort) };
}

/** Inspect the started container rather than pairing a mapped port with an unrelated host family. */
export async function startedPostgresEndpoint(started: StartedTestContainer): Promise<{ host: string; port: number }> {
  const client = await getContainerRuntimeClient();
  const inspected = await client.container.inspect(client.container.getById(started.getId()));
  return selectPostgresEndpoint(started.getHost(), inspected.NetworkSettings.Ports?.[`${CONTAINER_POSTGRES_PORT}/tcp`], started.getMappedPort(CONTAINER_POSTGRES_PORT));
}

interface PostgresConnectionUrlOptions {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  clientMinMessagesWarning?: boolean;
}

export function postgresConnectionUrl({ host, port, user, password, database, clientMinMessagesWarning = false }: PostgresConnectionUrlOptions): string {
  const query = clientMinMessagesWarning ? "?client_min_messages=warning" : "";
  return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${database}${query}`;
}

type SurvivorAuditBranch = "calibrated" | "strict";
let survivorAuditBranchLogged = false;

/**
 * What the shared path has provisioned in THIS worker since the last reset:
 * one entry per startPostgresContainer call. vitest.setup.ts clears it at
 * each file's start (workers are reused across files under isolate:false)
 * and audits it in the file's afterAll — worker processes are reaped before
 * globalSetup teardown runs, so a worker-held leaked socket is only ever
 * visible to a probe that runs while the file's worker is alive.
 */
const provisionedShared: { role: string; database: string }[] = [];

/** The roles provisioned since the last reset, in provision order. */
export function provisionedSharedRoles(): readonly string[] {
  return provisionedShared.map((provision) => provision.role);
}

/** Forgets everything provisioned so far; the next file must audit only its own. */
export function resetSharedProvisions(): void {
  provisionedShared.splice(0);
}

export interface ClientTcpSocket {
  localPort: number;
  remotePort: number;
  state: number;
}

/** A null table means neither proc table could be read. */
function readClientTcpSockets(): readonly ClientTcpSocket[] | null {
  let readable = false;
  const sockets: ClientTcpSocket[] = [];
  for (const path of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let contents: string;
    try {
      contents = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    readable = true;
    for (const line of contents.split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields.length < 4) continue;
      const localPort = Number.parseInt(fields[1].slice(fields[1].lastIndexOf(":") + 1), 16);
      const remotePort = Number.parseInt(fields[2].slice(fields[2].lastIndexOf(":") + 1), 16);
      const state = Number.parseInt(fields[3], 16);
      sockets.push({ localPort, remotePort, state });
    }
  }
  return readable ? sockets : null;
}

/** A live pool can hand the next file its database only while its TCP socket is still established. */
function clientSocketIsEstablished(clientPort: number | null, serverPort: number, sockets: readonly ClientTcpSocket[] | null): boolean {
  if (clientPort === null || sockets === null) return true;
  return sockets.some((socket) =>
    socket.localPort === clientPort
    && (socket.remotePort === serverPort || socket.remotePort === CONTAINER_POSTGRES_PORT)
    && socket.state === 0x01);
}

export interface SharedActivityRow {
  usename: string;
  datname: string | null;
  client_port: number | null;
}

function sharedAuditCanRefine(adminPort: number | null, serverPort: number, sockets: readonly ClientTcpSocket[] | null): boolean {
  return adminPort !== null && sockets !== null && clientSocketIsEstablished(adminPort, serverPort, sockets);
}

function sharedAuditSurvivors(rows: readonly SharedActivityRow[], adminPort: number | null, serverPort: number, sockets: readonly ClientTcpSocket[] | null): SharedActivityRow[] {
  // Rootless Docker, remote DOCKER_HOST, or DNAT may make the backend's peer
  // invisible here even when /proc is readable. Use our own live admin socket
  // to prove the table covers this topology before trusting absent role sockets.
  if (!sharedAuditCanRefine(adminPort, serverPort, sockets)) {
    return [...rows];
  }
  return rows.filter((row) => clientSocketIsEstablished(row.client_port, serverPort, sockets));
}

/**
 * Throws when any role provisioned since the last reset still holds a client
 * backend on the shared server. vitest.setup.ts runs this in every file's
 * afterAll, so a suite that skipped closeSql() or client end() fails its own
 * file, loudly, in a real run. The audit's own connection is the admin's and
 * drops out of every query on the usename filter. Docker's proxy makes two
 * TCP legs, so the server-reported client port can lead to container port 5432.
 */
export async function assertNoSharedProvisionSurvivors(): Promise<void> {
  const roles = provisionedSharedRoles();
  if (roles.length === 0) {
    return;
  }
  const facts = sharedPostgresFacts();
  const admin = postgres(
    postgresConnectionUrl({ host: facts.host, port: facts.port, user: facts.adminUser, password: facts.adminPassword, database: "postgres" }),
    { max: 1 },
  );
  try {
    const ownRows = await admin<{ client_port: number | null }[]>`
      select client_port from pg_stat_activity where pid = pg_backend_pid()
    `;
    const adminPort = ownRows[0]?.client_port ?? null;
    const sockets = readClientTcpSockets();
    const branch: SurvivorAuditBranch = sharedAuditCanRefine(adminPort, facts.port, sockets) ? "calibrated" : "strict";
    if (!survivorAuditBranchLogged) {
      writeSync(2, branch === "calibrated"
        ? "survivor audit: calibrated refinement active\n"
        : "survivor audit: strict fallback (socket table cannot see this topology)\n");
      survivorAuditBranchLogged = true;
    }
    const survivors: { usename: string; datname: string | null }[] = [];
    for (const role of roles) {
      const rows = await admin<SharedActivityRow[]>`
        select usename, datname, client_port
        from pg_stat_activity
        where backend_type = 'client backend' and usename = ${role}
      `;
      survivors.push(...sharedAuditSurvivors(rows, adminPort, facts.port, sockets));
    }
    if (survivors.length > 0) {
      const summary = survivors.map((row) => `${row.usename}/${row.datname ?? "(no database)"}`).join(", ");
      throw new Error(`postgres survivor audit found ${survivors.length} connection(s) still held by this file's shared-postgres role(s) (${summary}): the suite skipped closeSql() or client end(), and its pool would hand the next file the previous suite's database`);
    }
  } finally {
    await admin.end();
  }
}

/**
 * Pins the container's published postgres port to the IPv4 loopback interface:
 * a test postgres reachable on every host interface hands
 * Postgres superuser to anyone who finds the port for the length of the run.
 * testcontainers 12.2.0 cannot express a HostIp through its public builder — PortWithBinding.host is a plain number (build/utils/port.d.ts) and
 * withExposedPorts writes PortBindings entries with HostIp unset
 * (build/generic-container/generic-container.js) — so the binding is
 * overwritten on the HostConfig the builder already passes to docker create.
 * That HostConfig lives in the instance's `hostConfig` field, declared
 * `protected` in the d.ts; the cast is the 12.2.0 API gap, and this comment is
 * its citation. Must run AFTER withExposedPorts, which writes the entry this
 * replaces.
 */
export function publishPostgresOnLoopback(container: GenericContainer, hostPort: string): void {
  const hostConfig = (container as unknown as {
    hostConfig: { PortBindings?: Record<string, { HostIp?: string; HostPort?: string }[] | undefined> | undefined };
  }).hostConfig;
  hostConfig.PortBindings = {
    ...hostConfig.PortBindings,
    [`${CONTAINER_POSTGRES_PORT}/tcp`]: [{ HostIp: "127.0.0.1", HostPort: hostPort }],
  };
}

/**
 * Pinned by digest so every DB suite runs the same postgres bytes;
 * read from docker-compose.yml — from vitest's cwd, not
 * import.meta.url: a page origin in DOM envs.
 */
export const POSTGRES_IMAGE = (
  parse(readFileSync(resolve("docker-compose.yml"), "utf8")) as {
    services: { postgres: { image: string } };
  }
).services.postgres.image;

/**
 * The official entrypoint initialises against a temporary server bound to a Unix socket only, which
 * logs this line first; the real server logs it again once it accepts connections on TCP 5432.
 * The wait only reads the log: a check run inside the container takes CPU from the initialisation.
 */
export function postgresWaitStrategy(): WaitStrategy {
  return Wait.forLogMessage(/database system is ready to accept connections/, 2);
}

// A registry that refuses or drops a pull answers so before any container exists; a pull cut off midway leaves no image.
const IMAGE_PULL_FAILURE = /failed to (?:resolve reference|authorize|do request|fetch|copy)|no such image|toomanyrequests/i;

/** Starts the container, and again after a wait while its image, or the library's own helper image, cannot be pulled. */
async function startAfterPull(container: GenericContainer): Promise<StartedTestContainer> {
  for (const wait of [2_000, 8_000]) {
    try {
      return await container.start();
    } catch (error) {
      if (!(error instanceof Error && IMAGE_PULL_FAILURE.test(error.message))) throw error;
      process.stderr.write(`image pull failed, next try in ${wait / 1000} s: ${error.message}\n`);
      await new Promise((resolve) => { setTimeout(resolve, wait); });
    }
  }
  return container.start();
}

/** Starts the container; a failure carries the timings and the container's log, which the library's cleanup deletes. */
export async function startWithFailureReport(container: GenericContainer): Promise<StartedTestContainer> {
  const startedAt = performance.now();
  let runningAt: number | undefined;
  let logStream: Readable | undefined;
  let log = "";
  container.withLogConsumer((stream) => {
    const running = performance.now();
    runningAt = running;
    logStream = stream;
    stream.on("data", (chunk: string) => {
      const stamp = `+${Math.round(performance.now() - running)}ms `;
      // A chunk can end inside a line, so only a line's first chunk stamps it.
      log += (log === "" || log.endsWith("\n") ? stamp : "") + chunk.replace(/\n(?!$)/g, `\n${stamp}`);
    });
    // Without a listener a broken log connection would crash the run.
    stream.on("error", () => {});
  });
  try {
    return await startAfterPull(container);
  } catch (error) {
    const failedAt = performance.now();
    const reason = error instanceof Error ? error.message : String(error);
    const report = runningAt === undefined
      ? `the start failed after ${Math.round(failedAt - startedAt)}ms, before the container's port was published`
      : `create and start took ${Math.round(runningAt - startedAt)}ms; the readiness wait, with the failed container's removal, ran ${Math.round(failedAt - runningAt)}ms; container log:\n${log}`;
    throw new Error(`${reason}\n${report}`, { cause: error });
  } finally {
    logStream?.destroy();
  }
}

export async function startPostgresContainer(options: PostgresContainerOptions): Promise<StartedPostgres> {
  const { database, user, initScripts = [] } = options;
  const password = options.password ?? randomBytes(24).toString("hex");

  if (initScripts.length > 0) {
    return startPrivatePostgres({ database, user, password, initScripts });
  }
  return startOnSharedServer({ database, user, password });
}

/**
 * Reserves a host port by binding it, so the container's later explicit
 * binding of the same port collides loudly with anything else that holds it.
 * The reservation binds 127.0.0.1, the interface the container publishes on:
 * a reservation on 0.0.0.0 would keep out other all-interface
 * binds while the container it reserves for publishes loopback-only.
 */
export async function pickPrivateHostPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("could not determine the private postgres host port"));
        return;
      }
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

const PRIVATE_POSTGRES_ATTEMPT_LABEL = "overflow.private-postgres.attempt";

/** A failed start can leave a created container behind, even before fixture copying finishes. */
async function removeFailedPrivateContainers(attemptId: string): Promise<void> {
  try {
    const client = await getContainerRuntimeClient();
    const containers = await client.container.dockerode.listContainers({
      all: true,
      filters: { label: [`${PRIVATE_POSTGRES_ATTEMPT_LABEL}=${attemptId}`] },
    });
    for (const container of containers) {
      try {
        await client.container.getById(container.Id).remove({ force: true, v: true });
      } catch {
        // Cleanup is best-effort; keep the original start error.
      }
    }
  } catch {
    // Cleanup is best-effort; keep the original start error.
  }
}

/**
 * The initScripts fixtures must run during the entrypoint's first boot, so
 * these suites get a container of their own rather than the shared server.
 */
export async function startPrivatePostgres({ database, user, password, initScripts = [] }: {
  database: string;
  user: string;
  password: string;
  initScripts?: ReadonlyArray<{ name: string; content: string }>;
}): Promise<StartedPostgres> {

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const hostPort = await pickPrivateHostPort();
    const attemptId = randomBytes(16).toString("hex");
    let container = new GenericContainer(POSTGRES_IMAGE)
      .withLabels({ [PRIVATE_POSTGRES_ATTEMPT_LABEL]: attemptId })
      .withEnvironment({
        POSTGRES_DB: database,
        POSTGRES_PASSWORD: password,
        POSTGRES_USER: user,
      })
      .withExposedPorts({ container: 5432, host: hostPort })
      .withWaitStrategy(postgresWaitStrategy());
    publishPostgresOnLoopback(container, String(hostPort));

    for (const { name: scriptName, content } of initScripts) {
      container = container.withCopyContentToContainer([
        { content, target: `/docker-entrypoint-initdb.d/${scriptName}`, mode: 0o755 },
      ]);
    }

    try {
      const started = await startWithFailureReport(container);
      const endpoint = await startedPostgresEndpoint(started);
      return {
        container: started,
        databaseUrl: postgresConnectionUrl({ ...endpoint, user, password, database, clientMinMessagesWarning: true }),
      };
    } catch (error) {
      await removeFailedPrivateContainers(attemptId);
      if (!(error instanceof Error && /(?:userland proxy:|failed to bind host port ).*address already in use/i.test(error.message)) || attempt === 3) {
        throw error;
      }
    }
  }

  throw new Error("private postgres port retry limit exceeded");
}

/**
 * The shared path: one server per run (started by tests/support/global-setup.ts),
 * one role and database per call. The role stays SUPERUSER, mirroring the
 * POSTGRES_USER of a private container; the privilege that is load-bearing is
 * CREATEDB — tests/db/backup-restore.test.ts has the suite role create and
 * drop scratch databases. (The CREATE EXTENSION in 001_initial.sql does not
 * need it: pgcrypto is TRUSTED since PG13 and installs without superuser.)
 */
async function startOnSharedServer({ database, user, password }: {
  database: string;
  user: string;
  password: string;
}): Promise<StartedPostgres> {
  const shared = sharedPostgresFacts();
  const suffix = randomBytes(4).toString("hex");
  const role = `${user}_${suffix}`;
  const databaseName = `${database}_${suffix}`;

  // The postgres maintenance database always exists, whatever POSTGRES_DB the
  // shared container was booted with.
  const admin = postgres(
    postgresConnectionUrl({ host: shared.host, port: shared.port, user: shared.adminUser, password: shared.adminPassword, database: "postgres" }),
    { max: 1 },
  );
  try {
    // Utility statements take no bind parameters, so identifiers and the
    // password literal go in with explicit quoting.
    await admin.unsafe(`create role ${quoteIdentifier(role)} superuser login password ${quoteLiteral(password)}`);
    await admin.unsafe(`create database ${quoteIdentifier(databaseName)} owner ${quoteIdentifier(role)}`);
  } finally {
    await admin.end();
  }

  // Registered only after the DDL succeeded, so the audit never probes for a
  // role that was never created.
  provisionedShared.push({ role, database: databaseName });

  return {
    container: sharedServerFacade(shared),
    databaseUrl: postgresConnectionUrl({ host: shared.host, port: shared.port, user: role, password, database: databaseName, clientMinMessagesWarning: true }),
  };
}

/** The provided facts, or the parked failure global setup left in their place. */
function resolveSharedPostgresFacts(provided: SharedPostgresFacts | ParkedSharedPostgresFailure | undefined): SharedPostgresFacts {
  if (provided === undefined) {
    throw new Error("no shared postgres was provided for this run; is tests/support/global-setup.ts registered as the vitest globalSetup?");
  }
  if ("error" in provided) {
    throw new Error(provided.error);
  }
  return provided;
}

function sharedPostgresFacts(): SharedPostgresFacts {
  return resolveSharedPostgresFacts(inject(SHARED_POSTGRES_KEY));
}

/**
 * A StartedTestContainer view of the shared server. stop() is a no-op —
 * stopping "your postgres" on the shared server must not kill the server out
 * from under every other suite in the run — and so is async disposal, which
 * would stop the container too. Every other member a suite uses forwards from
 * the shared facts: getHost/getMappedPort serve reserve-stranded's upstream
 * config, getId serves backup-restore's docker exec. Members that manipulate
 * the container itself (restart, commit, exec, logs, copies) have no meaning
 * for a server shared by a whole run; they throw, loudly, instead of pretending.
 */
function sharedServerFacade(shared: SharedPostgresFacts): StartedTestContainer {
  const unsupported = (member: string): never => {
    throw new Error(`the shared postgres facade does not support ${member}(): a server shared by the whole run is not a suite's container to manipulate; pass initScripts to startPostgresContainer for a container of your own`);
  };
  // Under this file's TS lib (es2022) the async-disposal symbol cannot be
  // named; Node's Symbol.asyncDispose at runtime is the same symbol
  // testcontainers declares. Disposal would stop the container — exactly what
  // the facade must not do — so it is neutralised like stop().
  const asyncDispose = (Symbol as unknown as { asyncDispose?: symbol }).asyncDispose;
  const stoppedFacade: StoppedTestContainer = {
    getId: () => shared.containerId,
    copyArchiveFromContainer: () => unsupported("copyArchiveFromContainer on the stopped facade"),
  };
  const facade = {
    stop: () => Promise.resolve(stoppedFacade),
    restart: () => unsupported("restart"),
    commit: () => unsupported("commit"),
    getHost: () => shared.host,
    getHostname: () => shared.containerId.slice(0, 12),
    getFirstMappedPort: () => shared.port,
    getMappedPort: (port: number) => {
      if (port !== 5432) {
        // The real container exposes only 5432; testcontainers throws the
        // same way for a port with no mapping.
        throw new Error(`port ${port} is not mapped by the shared postgres container`);
      }
      return shared.port;
    },
    getName: () => unsupported("getName"),
    getLabels: () => unsupported("getLabels"),
    getId: () => shared.containerId,
    getNetworkNames: () => unsupported("getNetworkNames"),
    getNetworkId: () => unsupported("getNetworkId"),
    getIpAddress: () => unsupported("getIpAddress"),
    copyArchiveFromContainer: () => unsupported("copyArchiveFromContainer"),
    copyArchiveToContainer: () => Promise.resolve(unsupported("copyArchiveToContainer")),
    copyDirectoriesToContainer: () => Promise.resolve(unsupported("copyDirectoriesToContainer")),
    copyFilesToContainer: () => Promise.resolve(unsupported("copyFilesToContainer")),
    copyContentToContainer: () => Promise.resolve(unsupported("copyContentToContainer")),
    exec: () => Promise.resolve(unsupported("exec")),
    logs: () => Promise.resolve(unsupported("logs")),
  };

  // The wide cast covers the unnameable disposal member only; every named
  // member above is type-checked against its own explicit signature.
  const withDisposal = { ...facade, ...(asyncDispose === undefined ? {} : { [asyncDispose]: () => Promise.resolve() }) };
  return withDisposal as unknown as StartedTestContainer;
}

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
