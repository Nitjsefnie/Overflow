import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createOwnedTempDirectoryRegistry } from "../support/owned-temp-directory";

const tempDirectories = createOwnedTempDirectoryRegistry([join(tmpdir(), "overflow-offhost-"), join(tmpdir(), "overflow-offhost-prune-"), join(tmpdir(), "overflow-offhost-sweep-"), join(tmpdir(), "overflow-offhost-token-")]);

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const scriptPath = join(repositoryRoot, "scripts", "db-offhost-backup.sh");

/** A syntactically valid age recipient public key, as nothing but a marker. */
const recipient = "age1qyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqs29ufrs";

/** The dedicated backups channel, numeric as Discord channel ids are. */
const channel = "123456789012345678";

const databaseUrl = "postgresql://backup:synthetic@127.0.0.1:1/overflow_offhost_test";

/** Not the identity the job used to hardcode, so a hardcoded name fails every mailbox pin. */
const identity = "offhost_bot_7";

/** The plain SQL the pg_dump stub writes, as one line for easy size math. */
const defaultDump = "overflow test dump payload\n";

/**
 * The argv the size-guard boundary is computed against: the stubs chain their
 * prefixes, so the installed file is `age|xz|` (7 bytes) plus the dump text.
 */
const stubOverheadBytes = "age|xz|".length;

const dumpShim = [
  "#!/bin/sh",
  `printf '%s\\n' "$@" > "$OFFHOST_TEST_DUMP_ARGV"`,
  `if [ "\${OFFHOST_TEST_DUMP_RC:-0}" -ne 0 ]; then`,
  `  if [ -n "\${OFFHOST_TEST_DUMP_FAILPARTIAL:-}" ]; then`,
  `    printf '%s' "$OFFHOST_TEST_DUMP_OUTPUT"`,
  "  fi",
  `  exit "$OFFHOST_TEST_DUMP_RC"`,
  "fi",
  `if [ -n "\${OFFHOST_TEST_DUMP_EMPTY:-}" ]; then`,
  "  exit 0",
  "fi",
  `printf '%s' "$OFFHOST_TEST_DUMP_OUTPUT"`,
  "",
].join("\n");

const xzShim = [
  "#!/bin/sh",
  `printf '%s\\n' "$@" > "$OFFHOST_TEST_XZ_ARGV"`,
  "{ printf 'xz|'; cat; }",
  "",
].join("\n");

const ageShim = [
  "#!/bin/sh",
  `printf '%s\\n' "$@" > "$OFFHOST_TEST_AGE_ARGV"`,
  "{ printf 'age|'; cat; }",
  "",
].join("\n");

const lnShim = [
  "#!/bin/sh",
  `printf '%s\\n' "$PPID" "$1" '---' >> "$OFFHOST_TEST_LN_LOG"`,
  "exec /bin/ln \"$@\"",
  "",
].join("\n");

const connectorStderrCanary = "OFFHOST_TEST_CONNECTOR_STDERR canary from the connector fake";

const mbFake = [
  "#!/bin/sh",

  `printf '%s\\n' "$@" '---' >> "$OFFHOST_TEST_MB_LOG"`,
  // The DISCORD_TOKEN the invocation's environment carried, recorded on every
  // call so a test can assert what the CLI observed (last write stands; every
  // call in one run sees the same environment).
  `printf '%s' "\${DISCORD_TOKEN:-}" > "\${OFFHOST_TEST_MB_TOKEN_SEEN:-/dev/null}"`,
  `case "\${1:-}" in`,
  "  list-agents)",
  `    if [ "\${OFFHOST_TEST_MB_LIST_RC:-0}" -ne 0 ]; then`,
  `      if [ -e "\${OFFHOST_TEST_CONNECTOR_LIVE:-/nonexistent}" ]; then`,
  "        exit 0",
  "      fi",
  `      exit "$OFFHOST_TEST_MB_LIST_RC"`,
  "    fi",
  "    exit 0 ;;",
  "  connector)",
  `    printf '%s\\n' "$$" > "\${OFFHOST_TEST_CONNECTOR_PID:-/dev/null}"`,
  // The canary rides the connector fake's stderr, written BEFORE the exec:
  // whether the bring-up succeeds or dies, the line reaches the job's stderr
  // unless the script's bring-up line discarded stderr.
  `    printf '%s\\n' "${connectorStderrCanary}" >&2`,
  `    if [ -z "\${OFFHOST_TEST_MB_CONNECTOR_MUTE:-}" ]; then`,
  `      : > "\${OFFHOST_TEST_CONNECTOR_LIVE:-/dev/null}" 2>/dev/null || :`,
  "    fi",
  // A 300-second body: a connector this run FAILED to stop is still alive
  // however long the reap of a killed one takes, so the process-gone asserts
  // below can only pass on a real kill.
  "    exec /bin/sleep 300 ;;",
  "  send)",
  `    if [ "\${OFFHOST_TEST_MB_SEND_RC:-0}" -ne 0 ]; then exit "$OFFHOST_TEST_MB_SEND_RC"; fi`,
  `    printf 'Sent to nobody: %s (msg_id=1111222233334444555 channel_id=9999888877776666555)\\n' "$4"`,
  "    exit 0 ;;",
  "  conversation)",
  `    if [ -n "\${OFFHOST_TEST_MB_CONVERSATION_JSON:-}" ]; then`,
  `      cat "$OFFHOST_TEST_MB_CONVERSATION_JSON"`,
  "    else",
  "      printf '[]\\n'",
  "    fi",
  "    exit 0 ;;",
  "  message)",
  `    if [ "\${OFFHOST_TEST_MB_DELETE_RC:-0}" -ne 0 ]; then exit "$OFFHOST_TEST_MB_DELETE_RC"; fi`,
  "    exit 0 ;;",
  "esac",
  // An unrecognized subcommand must not read as success: the fake answers
  // only what the script is contracted to call, and anything else is a run
  // drifting out from under the suite.
  "exit 64",
  "",
].join("\n");

interface BackupRun {
  status: number | null;
  stdout: string;
  stderr: string;
  /** Every mailbox CLI invocation in call order, each as its argv. */
  mbCalls: string[][];
  /** Every install invocation, as `[ppid-of-script-shell, partial-path]`. */
  lnCalls: string[][];
  dumpArgv: string[] | null;
  xzArgv: string[] | null;
  ageArgv: string[] | null;
  /** The backup path, as the script printed it on its last stdout line. */
  backupPath: string;
  /** The pid the connector fake recorded for itself, when it ran. */
  connectorPid: number | null;
  /** The DISCORD_TOKEN the fake last observed in its environment, if any call ran. */
  tokenSeen: string | null;
}

/**
 * Fixture trees live until the test has asserted on the files and processes a
 * run left behind, so cleanup happens here rather than inside runBackup.
 */
const runDirectories: string[] = [];

afterEach(() => {
  for (const directory of runDirectories.splice(0)) {
    tempDirectories.dispose(directory);
  }
});

function expectProcessGone(pid: number): void {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  throw new Error(`pid ${pid} is still running 5s after the job exited`);
}

function runBackup(
  options: {
    /** The plain SQL the pg_dump stub writes. */
    dumpOutput?: string;
    dumpEmpty?: boolean;
    dumpRc?: number;
    dumpFailPartial?: boolean;
    args?: string[];
    /** The posting limit, as OVERFLOW_BACKUP_MAX_BYTES. */
    maxBytes?: string;
    /** Forces the list-agents liveness probe to fail, driving the bring-up path. */
    listRc?: number;
    sendRc?: number;
    deleteRc?: number;
    /** Makes the connector fake start without flipping the liveness file. */
    connectorMute?: boolean;
    /** The messages the conversation stub answers with, as raw JSON text. */
    conversationJson?: string;
    identity?: string;
    /** OVERFLOW_BACKUP_DISCORD_TOKEN and OVERFLOW_BACKUP_DISCORD_TOKEN_FILE, set only when given. */
    token?: string;
    tokenFile?: string;
    /**
     * Runs against a backup directory the TEST made and seeded, so the run's
     * sweep and prune can be judged on real files afterwards. Absent: a fresh
     * scratch directory that dies with the run's fixture.
     */
    backupDirectory?: string;
    /** Leaves one of the required variables out of the environment entirely. */
    omit?: "OVERFLOW_DATABASE_URL" | "OVERFLOW_BACKUP_AGE_RECIPIENT" | "OVERFLOW_BACKUP_DISCORD_CHANNEL" | "OVERFLOW_BACKUP_DISCORD_IDENTITY";
    recipient?: string;
    channelValue?: string;
  } = {},
): BackupRun & { backupDirectory: string } {
  const directory = tempDirectories.create(join(tmpdir(), "overflow-offhost-"));
  runDirectories.push(directory);
  const backupDirectory = options.backupDirectory ?? join(directory, "backups");
  const connectorPidPath = join(directory, "connector-pid");
  {
    const bin = join(directory, "bin");
    mkdirSync(bin);
    const shim = (name: string, source: string): void => {
      const path = join(bin, name);
      writeFileSync(path, source);
      chmodSync(path, 0o755);
    };
    shim("pg_dump", dumpShim);
    shim("xz", xzShim);
    shim("age", ageShim);
    shim("ln", lnShim);
    const mbPath = join(directory, "mb-fake");
    writeFileSync(mbPath, mbFake);
    chmodSync(mbPath, 0o755);

    const dumpArgvPath = join(directory, "dump-argv");
    const xzArgvPath = join(directory, "xz-argv");
    const ageArgvPath = join(directory, "age-argv");
    const lnLogPath = join(directory, "ln-log");
    const mbLogPath = join(directory, "mb-log");
    const conversationPath = join(directory, "conversation.json");
    if (options.conversationJson !== undefined) {
      writeFileSync(conversationPath, options.conversationJson);
    }

    const childEnv = {
      NODE_ENV: "test" as const,
      OVERFLOW_DATABASE_URL: databaseUrl,
      OVERFLOW_BACKUP_AGE_RECIPIENT: options.recipient ?? recipient,
      OVERFLOW_BACKUP_DISCORD_CHANNEL: options.channelValue ?? channel,
      OVERFLOW_BACKUP_DISCORD_IDENTITY: options.identity ?? identity,
      OVERFLOW_BACKUP_DIR: backupDirectory,
      OVERFLOW_BACKUP_MAX_BYTES: options.maxBytes ?? "100000000",
      OVERFLOW_OFFHOST_MB: mbPath,
      OVERFLOW_OFFHOST_CONNECTOR_WAIT_SECONDS: "2",
      OFFHOST_TEST_DUMP_ARGV: dumpArgvPath,
      OFFHOST_TEST_DUMP_OUTPUT: options.dumpOutput ?? defaultDump,
      OFFHOST_TEST_DUMP_RC: String(options.dumpRc ?? 0),
      OFFHOST_TEST_DUMP_EMPTY: options.dumpEmpty ? "1" : "",
      OFFHOST_TEST_DUMP_FAILPARTIAL: options.dumpFailPartial ? "1" : "",
      OFFHOST_TEST_XZ_ARGV: xzArgvPath,
      OFFHOST_TEST_AGE_ARGV: ageArgvPath,
      OFFHOST_TEST_LN_LOG: lnLogPath,
      OFFHOST_TEST_MB_LOG: mbLogPath,
      OFFHOST_TEST_CONNECTOR_LIVE: join(directory, "connector-live"),
      OFFHOST_TEST_CONNECTOR_PID: connectorPidPath,
      OFFHOST_TEST_MB_LIST_RC: String(options.listRc ?? 0),
      OFFHOST_TEST_MB_SEND_RC: String(options.sendRc ?? 0),
      OFFHOST_TEST_MB_DELETE_RC: String(options.deleteRc ?? 0),
      OFFHOST_TEST_MB_CONNECTOR_MUTE: options.connectorMute ? "1" : "",
      OFFHOST_TEST_MB_TOKEN_SEEN: join(directory, "mb-token-seen"),
      ...(options.token !== undefined ? { OVERFLOW_BACKUP_DISCORD_TOKEN: options.token } : {}),
      ...(options.tokenFile !== undefined ? { OVERFLOW_BACKUP_DISCORD_TOKEN_FILE: options.tokenFile } : {}),
      ...(options.conversationJson !== undefined
        ? { OFFHOST_TEST_MB_CONVERSATION_JSON: conversationPath }
        : {}),
      PATH: `${bin}:/usr/bin:/bin`,
    };
    delete (childEnv as Record<string, unknown>)[options.omit ?? ""];

    const result = spawnSync("/bin/sh", [scriptPath, ...(options.args ?? [])], {
      env: childEnv,
      encoding: "utf8",
    });
    if (result.error) throw result.error;
    expect(result.signal, `killed by ${result.signal}: ${result.stderr}`).toBeNull();

    const mbLog = existsSync(mbLogPath) ? readFileSync(mbLogPath, "utf8") : "";
    const mbCalls = recordedCalls(mbLog);
    const lnLog = existsSync(lnLogPath) ? readFileSync(lnLogPath, "utf8") : "";
    const lnCalls = recordedCalls(lnLog);

    const readArgv = (path: string): string[] | null =>
      existsSync(path) ? readFileSync(path, "utf8").split("\n").slice(0, -1) : null;

    const stdoutLines = result.stdout.split("\n").filter((line) => line.length > 0);
    const connectorPid = existsSync(connectorPidPath)
      ? Number(readFileSync(connectorPidPath, "utf8").trim())
      : null;
    const tokenSeenPath = join(directory, "mb-token-seen");

    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      mbCalls,
      lnCalls,
      dumpArgv: readArgv(dumpArgvPath),
      xzArgv: readArgv(xzArgvPath),
      ageArgv: readArgv(ageArgvPath),
      backupPath: stdoutLines.at(-1) ?? "",
      connectorPid: connectorPid !== null && Number.isFinite(connectorPid) ? connectorPid : null,
      tokenSeen: existsSync(tokenSeenPath) ? readFileSync(tokenSeenPath, "utf8") : null,
      backupDirectory,
    };
  }
}

/** The recorded calls in a shim log: one call per `---` separator line. */
function recordedCalls(log: string): string[][] {
  const calls: string[][] = [];
  let current: string[] = [];
  for (const line of log.split("\n")) {
    if (line === "---") {
      calls.push(current);
      current = [];
      continue;
    }
    if (line.length > 0) current.push(line);
  }
  return calls;
}

/** The recorded `send` invocations, which a safe run has at most one of. */
function sendCalls(run: BackupRun): string[][] {
  return run.mbCalls.filter((argv) => argv[0] === "send");
}

/** The recorded message deletions, each as its full argv. */
function deleteCalls(run: BackupRun): string[][] {
  return run.mbCalls.filter((argv) => argv[0] === "message" && argv[2] === "delete");
}

/** Seed a file in a directory with an mtime age in days, before a run. */
function seedFile(directory: string, name: string, ageDays: number, content = "x\n"): string {
  const path = join(directory, name);
  writeFileSync(path, content);
  const when = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000);
  utimesSync(path, when, when);
  return path;
}

/** The Discord `created` stamp the conversation fixture carries for an age. */
function createdDaysAgo(ageDays: number): string {
  return new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000).toISOString();
}

describe("db-offhost-backup.sh environment validation", () => {
  it("refuses to run without OVERFLOW_DATABASE_URL, before anything runs", () => {
    const run = runBackup({ omit: "OVERFLOW_DATABASE_URL" });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("db-offhost-backup.sh: DATABASE_URL is not set; refusing to guess which database to dump");
    expect(run.dumpArgv, "nothing may be dumped on a refusal").toBeNull();
    expect(run.mbCalls, "and the mailbox must not be touched at all").toEqual([]);
  });

  it.each([
    ["absent", undefined],
    ["empty", ""],
  ])("refuses an %s age recipient before any posting step", (_label, recipientOverride) => {
    const run = runBackup(
      recipientOverride === undefined
        ? { omit: "OVERFLOW_BACKUP_AGE_RECIPIENT" }
        : { recipient: recipientOverride },
    );

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("OVERFLOW_BACKUP_AGE_RECIPIENT");
    expect(run.dumpArgv).toBeNull();
    expect(run.mbCalls, "an unencrypted backup must never be posted").toEqual([]);
  });

  it("refuses a missing Discord channel before any posting step", () => {
    const run = runBackup({ omit: "OVERFLOW_BACKUP_DISCORD_CHANNEL" });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("OVERFLOW_BACKUP_DISCORD_CHANNEL");
    expect(run.dumpArgv).toBeNull();
    expect(run.mbCalls).toEqual([]);
  });

  it.each([
    ["absent", undefined],
    ["empty", ""],
    ["uppercase", "Overflow"],
    ["hyphenated", "over-flow"],
    ["shell-bearing", "bot;id"],
    ["multi-line", "bot\nbot"],
  ])("refuses an %s Discord identity before anything runs", (_label, value) => {
    const run = runBackup(value === undefined ? { omit: "OVERFLOW_BACKUP_DISCORD_IDENTITY" } : { identity: value });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("OVERFLOW_BACKUP_DISCORD_IDENTITY");
    expect(run.dumpArgv).toBeNull();
    expect(run.mbCalls).toEqual([]);
  });

  it("refuses a non-numeric channel id", () => {
    const run = runBackup({ channelValue: "backups-chat; rm -rf /" });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("OVERFLOW_BACKUP_DISCORD_CHANNEL");
    expect(run.dumpArgv).toBeNull();
    expect(sendCalls(run)).toEqual([]);
  });

  it("refuses a non-numeric posting limit", () => {
    const run = runBackup({ maxBytes: "9.5 MB" });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("OVERFLOW_BACKUP_MAX_BYTES");
    expect(run.dumpArgv).toBeNull();
  });

  it("refuses an unexpected argument", () => {
    const run = runBackup({ args: ["--output-dir", "/tmp/nope"] });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("unknown argument");
    expect(run.dumpArgv).toBeNull();
    expect(run.mbCalls).toEqual([]);
  });
});

describe("db-offhost-backup.sh reduced dump", () => {
  /** The 9 tables the reduced set excludes data for, in the contract's order. */
  const excludedTables = [
    "repository_reconciliation_evidence_facts",
    "repository_reconciliation_evidence",
    "webhook_deliveries",
    "repository_policy_violations",
    "repository_reconciliation_dirty_subjects",
    "repository_reconciliation_jobs",
    "repository_reconciliation_usage",
    "reconciliation_sweep_pages",
    "reconciliation_sweep_walk_subjects",
  ];

  it("dumps plain format with exactly the 9 excluded tables and the database url", () => {
    const run = runBackup();

    expect(run.status).toBe(0);
    expect(run.dumpArgv).toEqual(["--format=plain", ...excludedTables.map((table) => `--exclude-table-data=${table}`), databaseUrl]);
  });

  it("compresses with xz -9e and encrypts to the recipient, in that order", () => {
    const run = runBackup();

    expect(run.status).toBe(0);
    expect(run.xzArgv).toEqual(["-9e"]);
    expect(run.ageArgv).toEqual(["-r", recipient]);
    // One open for mode and content alike: a stat-then-read by path would
    // re-resolve the name between the two and read whatever replaced it.
    const fd = openSync(run.backupPath, "r");
    try {
      const installed = fstatSync(fd);
      expect(installed.isFile()).toBe(true);
      expect(readFileSync(fd, "utf8").startsWith("age|xz|")).toBe(true);
      // The mode is the script's business: this file is what leaves the host.
      expect(installed.mode & 0o777).toBe(0o600);
    } finally {
      closeSync(fd);
    }
  });

  it("installs the encrypted file under its own name into a 0700 directory", () => {
    const run = runBackup();

    expect(run.status).toBe(0);
    expect(statSync(run.backupDirectory).mode & 0o777).toBe(0o700);
    expect(basename(run.backupPath)).toMatch(/^overflow-reduced-\d{8}T\d{6}Z\.sql\.xz\.age$/);
  });

  it("refuses an empty dump before compressing or posting anything", () => {
    const run = runBackup({ dumpEmpty: true });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("empty");
    expect(run.xzArgv, "no compression of an empty dump").toBeNull();
    expect(run.ageArgv, "no encryption of an empty dump").toBeNull();
    expect(sendCalls(run), "and no post").toEqual([]);
  });

  it("propagates a pg_dump failure as a nonzero exit", () => {
    const run = runBackup({ dumpRc: 1, dumpFailPartial: true });

    expect(run.status).not.toBe(0);
    expect(run.xzArgv).toBeNull();
    expect(sendCalls(run)).toEqual([]);
  });
});

describe("db-offhost-backup.sh size guard", () => {
  /** The installed file's size for a given dump payload, under the stub chain. */
  const installedSize = (dump: string): number => stubOverheadBytes + Buffer.byteLength(dump);

  it("posts nothing when the encrypted file is exactly at the limit, keeping the local copy", () => {
    const dump = "0123456789";
    const run = runBackup({ dumpOutput: dump, maxBytes: String(installedSize(dump)) });

    expect(run.status, "the guard trips as a failure so OnFailure alerts").not.toBe(0);
    expect(run.stderr).toContain("posting limit");
    expect(sendCalls(run), "a file at the limit must not be posted").toEqual([]);
    // The local encrypted file stays: it is a good local copy.
    expect(run.backupPath).toBe("");
    expect(readdirSync(run.backupDirectory)).toEqual([expect.stringMatching(/^overflow-reduced-\d{8}T\d{6}Z\.sql\.xz\.age$/)]);
  });

  it("posts when the encrypted file is one byte under the limit", () => {
    const dump = "0123456789";
    const run = runBackup({ dumpOutput: dump, maxBytes: String(installedSize(dump) + 1) });

    expect(run.status).toBe(0);
    expect(sendCalls(run), "one byte under the limit posts").toHaveLength(1);
    expect(run.backupPath).not.toBe("");
  });
});

describe("db-offhost-backup.sh local retention", () => {
  it("prunes reduced backups older than 14 days and only those", () => {
    const directory = tempDirectories.create(join(tmpdir(), "overflow-offhost-prune-"));
    try {
      const backupDirectory = join(directory, "backups");
      mkdirSync(backupDirectory);
      const oldReduced = seedFile(backupDirectory, "overflow-reduced-20260901T000000Z.sql.xz.age", 20);
      const freshReduced = seedFile(backupDirectory, "overflow-reduced-20260929T000000Z.sql.xz.age", 1);
      const oldFullDump = seedFile(backupDirectory, "overflow-20260901T000000Z.dump", 20);
      const unrelated = seedFile(backupDirectory, "notes.txt", 20);

      const run = runBackup({ backupDirectory });

      expect(run.status).toBe(0);
      expect(existsSync(oldReduced), "a reduced backup past 14 days is pruned").toBe(false);
      expect(existsSync(freshReduced), "a fresh reduced backup stays").toBe(true);
      expect(existsSync(oldFullDump), "the full backup's files are not ours to delete").toBe(true);
      expect(existsSync(unrelated), "nothing else is ours to delete").toBe(true);
    } finally {
      tempDirectories.dispose(directory);
    }
  });

  it("sweeps leftover partials older than 24 hours, keeping fresh ones", () => {
    const directory = tempDirectories.create(join(tmpdir(), "overflow-offhost-sweep-"));
    try {
      const backupDirectory = join(directory, "backups");
      mkdirSync(backupDirectory);
      const stalePartial = seedFile(backupDirectory, ".overflow-reduced-20260901T000000Z.sql.xz.age.incomplete", 2);
      const stalePlain = seedFile(backupDirectory, ".overflow-reduced-20260901T000000Z.sql.incomplete", 2);
      const staleDeflated = seedFile(backupDirectory, ".overflow-reduced-20260901T000000Z.sql.xz.incomplete", 2);
      const freshPlain = seedFile(backupDirectory, ".overflow-reduced-20260930T000000Z.sql.incomplete", 1 / 24);

      const run = runBackup({ backupDirectory });

      expect(run.status).toBe(0);
      expect(existsSync(stalePartial), "a partial past 24 hours is swept").toBe(false);
      // The staged intermediates of a SIGKILLed run are reclaimed too: they
      // are plaintext of the reduced dump and must not outlive the run.
      expect(existsSync(stalePlain), "a stale plain-stage intermediate is swept").toBe(false);
      expect(existsSync(staleDeflated), "a stale compressed intermediate is swept").toBe(false);
      expect(existsSync(freshPlain), "a fresh partial stays").toBe(true);
    } finally {
      tempDirectories.dispose(directory);
    }
  });
});

describe("db-offhost-backup.sh scratch naming", () => {
  it("stems the staged partial with the run's own pid, inside the sweep grammar", () => {
    const run = runBackup();

    expect(run.status).toBe(0);
    expect(run.lnCalls, "one install per run").toHaveLength(1);
    const [ppid, partial] = run.lnCalls[0]!;
    // The ln shim runs as a child of the script's own shell, so the parent
    // pid it recorded IS the $$ the script stems its staged names with.
    expect(ppid, "the stem is a pid").toMatch(/^\d+$/);
    expect(
      basename(partial),
      "the partial the install linked from carries the run's pid stem",
    ).toBe(`.overflow-reduced-${ppid}.sql.xz.age.incomplete`);
    expect(
      basename(partial),
      "the pid-stemmed name stays inside what the leftover sweep matches",
    ).toMatch(/^\.overflow-reduced-.+\.incomplete$/);
  });
});

const backupCopy = { attachments: [{ filename: "overflow-reduced-20261114T021003Z.sql.xz.age" }] };

describe("db-offhost-backup.sh discord posting", () => {
  it("posts exactly once, as the configured identity, to the channel, with the file attached and --wait", () => {
    const run = runBackup();
    const calls = sendCalls(run);

    expect(run.status).toBe(0);
    expect(calls, "exactly one send").toHaveLength(1);
    const [subject, body, attachFlag, attachedPath, channelFlag, channelValue, waitFlag] =
      calls[0]!.slice(3);
    expect(calls[0]!.slice(0, 3)).toEqual(["send", identity, "nobody"]);
    expect(subject).toBe(basename(run.backupPath));
    expect(attachFlag).toBe("--attach");
    expect(attachedPath).toBe(run.backupPath);
    expect(channelFlag).toBe("--channel");
    expect(channelValue).toBe(channel);
    expect(waitFlag).toBe("--wait");
    const size = statSync(run.backupPath).size;
    expect(body).toBe(`${subject} ${size} bytes ${new Date().toISOString().slice(0, 10)}`);
    expect(body, "the recipient key is not part of the message").not.toContain(recipient);
  });

  it("prints the sent line and ends stdout with the installed path", () => {
    const run = runBackup();

    expect(run.status).toBe(0);
    expect(run.stdout).toContain("msg_id=");
    expect(run.stdout.trimEnd().endsWith(run.backupPath)).toBe(true);
  });

  it("brings up its own connector when none is running, and stops it afterwards", () => {
    const run = runBackup({ listRc: 1 });
    const connectorCalls = run.mbCalls.filter((argv) => argv[0] === "connector");

    expect(run.status).toBe(0);
    expect(connectorCalls, "one connector for the job").toHaveLength(1);
    expect(connectorCalls[0]!.slice(0, 2)).toEqual(["connector", identity]);
    expect(connectorCalls[0]![2]).toBe("--claude-pid");
    expect(connectorCalls[0]![3], "the pid is the job's own, as a number").toMatch(/^\d+$/);
    expect(sendCalls(run)).toHaveLength(1);

    // The connector is gone: the script killed the pid it started, rather than
    // leaving a gateway process behind. The pid asserted is the one the fake
    // recorded for itself - the same process the script was handed by $!.
    expect(run.connectorPid).not.toBeNull();
    expectProcessGone(run.connectorPid!);
  });

  it("fails without posting when the connector never comes up", () => {
    const run = runBackup({ listRc: 1, connectorMute: true });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("connector");
    expect(sendCalls(run), "no post through a connector that is not up").toEqual([]);
    expect(run.connectorPid).not.toBeNull();
    expectProcessGone(run.connectorPid!);
  });

  it("lets the connector's stderr reach the journal, so a bring-up death names its cause", () => {
    // A connector that starts and never comes up. Its own stderr carries
    // the reason, which the script must keep: discarding it leaves the journal
    // with only the final failure line and not the cause.
    const run = runBackup({ listRc: 1, connectorMute: true });

    expect(run.status).not.toBe(0);
    expect(run.stderr, "the connector's own stderr survives the bring-up redirect").toContain(
      connectorStderrCanary,
    );
  });

  /** A scratch token file holding `content`; with no content, a path that does not exist. */
  const tokenFile = (content?: string): string => {
    const directory = tempDirectories.create(join(tmpdir(), "overflow-offhost-token-"));
    runDirectories.push(directory);
    const path = join(directory, "token");
    if (content !== undefined) writeFileSync(path, content);
    return path;
  };
  const secret = "canary-token-value";

  it.each([
    ["the token variable", () => ({ token: secret })],
    ["the token file, trailing newline stripped", () => ({ tokenFile: tokenFile(`${secret}\n`) })],
    ["the token file beside an empty token variable", () => ({ token: "", tokenFile: tokenFile(secret) })],
  ])("exports %s as DISCORD_TOKEN, never on argv or in the output", (_label, options) => {
    const run = runBackup(options());

    expect(run.status, run.stderr).toBe(0);
    expect(run.tokenSeen, "the CLI observed the token in DISCORD_TOKEN").toBe(secret);
    expect(JSON.stringify(run.mbCalls) + run.stdout + run.stderr, "the token rides only the environment").not.toContain(secret);
  });

  it("exports nothing when neither token variable is set, leaving the lookup to the CLI", () => {
    const run = runBackup();

    expect(run.status).toBe(0);
    expect(run.tokenSeen).toBe("");
  });

  it.each([
    ["both token variables set", () => ({ token: secret, tokenFile: tokenFile(secret) }), "both"],
    ["a missing token file", () => ({ tokenFile: tokenFile() }), "cannot read"],
    ["a directory as the token file", () => ({ tokenFile: dirname(tokenFile()) }), "cannot read"],
    ["an empty token file", () => ({ tokenFile: tokenFile("") }), "is empty"],
    ["a token file holding only a newline", () => ({ tokenFile: tokenFile("\n") }), "is empty"],
  ])("refuses %s before anything runs", (_label, options, message) => {
    const run = runBackup(options());

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(message);
    expect(run.stderr, "a refusal never prints the token").not.toContain(secret);
    expect(run.dumpArgv).toBeNull();
    expect(run.mbCalls).toEqual([]);
  });

  it("speaks as the configured identity on every mailbox call", () => {
    const stale = { msg_id: "1111111111111111111", from: identity, created: createdDaysAgo(20), ...backupCopy };
    const run = runBackup({ listRc: 1, conversationJson: JSON.stringify([stale]) });

    expect(run.status).toBe(0);
    expect(new Set(run.mbCalls.map((argv) => argv[0]))).toEqual(new Set(["list-agents", "connector", "send", "conversation", "message"]));
    expect(run.mbCalls.filter((argv) => argv[1] !== identity)).toEqual([]);
    expect(deleteCalls(run), "the sweep deletes as the same identity").toHaveLength(1);
  });

  it("propagates a failed send as a nonzero exit", () => {
    const run = runBackup({ sendRc: 1 });

    expect(run.status).not.toBe(0);
    expect(sendCalls(run)).toHaveLength(1);
  });

  it("deletes the backup copies older than 14 days, whoever posted them, and nothing else", () => {
    const stale = "1111111111111111111";
    const thirteenDays = "2222222222222222222";
    const earlierIdentity = "3333333333333333333";
    const fresh = "4444444444444444444";
    const conversationJson = JSON.stringify([
      { msg_id: stale, from: identity, created: createdDaysAgo(20), ...backupCopy },
      { msg_id: thirteenDays, from: identity, created: createdDaysAgo(13), ...backupCopy },
      { msg_id: earlierIdentity, from: "overflow", created: createdDaysAgo(30), ...backupCopy },
      { msg_id: fresh, from: identity, created: createdDaysAgo(0), ...backupCopy },
      { msg_id: "5555555555555555555", from: identity, created: createdDaysAgo(30), attachments: [{ filename: "notes.txt" }] },
      { msg_id: "6666666666666666666", from: "overflow", created: createdDaysAgo(30), attachments: [] },
    ]);

    const run = runBackup({ conversationJson });

    expect(run.status).toBe(0);
    const sweep = run.mbCalls.filter((argv) => argv[0] === "conversation");
    expect(sweep, "one page, generously sized, json, in the backups channel").toEqual([["conversation", identity, "100", "--channel", channel, "--json"]]);
    expect(deleteCalls(run)).toEqual([stale, earlierIdentity].map((id) => ["message", identity, "delete", id, "--channel", channel]));
  });

  it("propagates a failed sweep deletion as a nonzero exit", () => {
    const stale = { msg_id: "1111111111111111111", from: identity, created: createdDaysAgo(20), ...backupCopy };
    const run = runBackup({ conversationJson: JSON.stringify([stale]), deleteRc: 1 });

    expect(run.status).not.toBe(0);
    expect(deleteCalls(run), "the deletion was attempted").toHaveLength(1);
  });

  it("probes liveness with the deployed timeouts: 10s once, then 2s inside the bring-up loop", () => {
    const single = runBackup();

    expect(single.status).toBe(0);
    expect(
      single.mbCalls.filter((argv) => argv[0] === "list-agents"),
      "a running connector costs exactly one 10-second probe",
    ).toEqual([["list-agents", identity, "--timeout", "10"]]);

    const brought = runBackup({ listRc: 1 });

    expect(brought.status).toBe(0);
    const probes = brought.mbCalls.filter((argv) => argv[0] === "list-agents");
    expect(probes[0], "the liveness probe is the 10-second one").toEqual(["list-agents", identity, "--timeout", "10"]);
    for (const probe of probes.slice(1)) {
      expect(probe, "every bring-up probe is the short one").toEqual(["list-agents", identity, "--timeout", "2"]);
    }
    expect(probes.length, "the bring-up loop probed at least once").toBeGreaterThan(1);

    // A bring-up that never comes up burns its whole budget on the short
    // probe, and nothing else.
    const exhausted = runBackup({ listRc: 1, connectorMute: true });

    expect(exhausted.status).not.toBe(0);
    const exhaustProbes = exhausted.mbCalls.filter((argv) => argv[0] === "list-agents");
    expect(exhaustProbes[0]).toEqual(["list-agents", identity, "--timeout", "10"]);
    expect(exhaustProbes.slice(1)).toEqual(
      exhaustProbes.slice(1).map(() => ["list-agents", identity, "--timeout", "2"]),
    );
    expect(exhaustProbes).toHaveLength(3);
  });

  it("keeps a message whose stamp will not parse, rather than deleting on a guess", () => {
    const run = runBackup({
      conversationJson: JSON.stringify([
        { msg_id: "1111111111111111111", from: identity, created: "not-a-timestamp", ...backupCopy },
        { msg_id: "2222222222222222222", from: identity, ...backupCopy },
        { msg_id: "3333333333333333333", from: identity, created: createdDaysAgo(30), ...backupCopy },
      ]),
    });

    expect(run.status).toBe(0);
    expect(deleteCalls(run)).toEqual([["message", identity, "delete", "3333333333333333333", "--channel", channel]]);
  });
});
