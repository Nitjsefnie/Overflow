import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { chmod, cp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { pendingMigrationLines, readMigrationTree } from "../../scripts/deploy-migration-status";
import { migrationCompatibilityFixtures } from "../fixtures/migration-compatibility";

import {
  ALL_SHIMS,
  DEFAULT_LOCK,
  FIXTURE_HASH,
  FIXTURE_PINS,
  FIXTURE_REPO,
  FIXTURE_REMOTE_URL,
  IGNORED_LISTING,
  LISTING_REGEX,
  MAP_PATH,
  NEAR_MISS_IGNORED,
  OPERATIONAL_IGNORED,
  RELEASE_GRAMMAR,
  SHIM_DISPATCH,
  ShimLogEntry,
  cleanupLiveFixture,
  describeEntry,
  expectGateRefused,
  expectDiscoveryRefusal,
  expectTreeNotMoved,
  gateLog,
  gateReads,
  listedOffenders,
  makeFixture,
  missingGhPath,
  parser,
  pathWithoutNode,
  envReader,
  readLog,
  refusalFor,
  runDeploy,
  script,
  shimBody,
  writeBranchRules,
  writeCheckRuns,
  writeGateState,
  type Fixture,
  type GateJob,
  type GateRun,
} from "../support/deploy-revision-harness";
import { createOwnedTempDirectoryRegistry } from "../support/owned-temp-directory";

const tempDirectories = createOwnedTempDirectoryRegistry([path.join(tmpdir(), "overflow-deploy-revision-git-"), path.join(tmpdir(), "overflow-1055-deploy-fixtures-")]);

// Each suite cleans the shared fixture (tests/support/deploy-revision-harness.ts).
afterEach(cleanupLiveFixture);

const readme = fileURLToPath(new URL("../../deploy/README.md", import.meta.url));
const repoGitignore = fileURLToPath(new URL("../../.gitignore", import.meta.url));

/** Returns deploy/README.md's section 10, failing the surrounding test if the heading is gone. */
async function section10(): Promise<string> {
  const markdown = await readFile(readme, "utf8");
  const section = markdown.split("## 10. Deploying a new revision")[1];
  expect(section, "the section 10 heading").toBeDefined();
  return section!;
}

describe("scripts/deploy-revision.sh", () => {
  it("exists, parses as bash, and runs under strict mode with every knob declared", async () => {
    const source = await readFile(script, "utf8");
    expect(spawnSync("bash", ["-n", script], { encoding: "utf8" }).status).toBe(0);
    expect(source).toContain("set -euo pipefail");
    expect(source).not.toContain("< <(");
    expect(source).not.toContain('wait "$!"');
    for (const knob of [
      "OVERFLOW_DEPLOY_TREE",
      "OVERFLOW_DEPLOY_ENV_FILE",
      "OVERFLOW_DEPLOY_LOCK",
      "OVERFLOW_DEPLOY_UNIT",
      "OVERFLOW_DEPLOY_URL",
      "OVERFLOW_DEPLOY_LOG_DIR",
      "OVERFLOW_DEPLOY_CI_TIMEOUT",
      "OVERFLOW_DEPLOY_LEDGER_APP_ID",
    ]) {
      expect(source).toContain(knob);
    }
    expect(source).toMatch(/production sets none/);
    // The two re-exec handoff markers are env reads as well, but internal
    // ones: the script sets both itself across the exec and production never
    // seeds either, so the header comment declares them beside the operator
    // knobs without adding them to that list.
    const header = source.slice(0, source.indexOf("set -euo pipefail"));
    for (const marker of ["OVERFLOW_DEPLOY_HANDOFF_SHA", "OVERFLOW_DEPLOY_HANDOFF_SERVING"]) {
      expect(header, `${marker} declared in the header`).toContain(marker);
    }
  });

  it("defaults the deploy verification curl to the readiness endpoint", async () => {
    const source = await readFile(script, "utf8");
    const defaultUrl = "http://127.0.0.1:3000/api/readiness";
    expect(source).toContain(`OVERFLOW_DEPLOY_URL:-${defaultUrl}`);

    // deploy/README.md section 10 restates the same default in its env
    // listing; pin the pair so neither side can drift from the other.
    expect(await section10()).toContain(`OVERFLOW_DEPLOY_URL\` (default \`${defaultUrl}\`)`);
  });

  it("derives the sign-in smoke URL from the readiness URL knob and runs it after readiness", async () => {
    const source = await readFile(script, "utf8");
    // The derivation composes production's default into the smoke's URL:
    // http://127.0.0.1:3000/api/readiness -> http://127.0.0.1:3000/api/auth/providers.
    expect(source).toContain('providers_url="${url%/api/readiness}/api/auth/providers"');
    const atReadiness = source.indexOf('--retry-connrefused -fsS -o /dev/null -w \'%{http_code}\\n\' "$url"');
    const atSmoke = source.indexOf('"$providers_url"');
    expect(atReadiness, "the readiness curl present").toBeGreaterThan(-1);
    expect(atSmoke, "the sign-in smoke curl present").toBeGreaterThan(-1);
    expect(atSmoke, "the smoke runs after readiness").toBeGreaterThan(atReadiness);
  });

  it("completes when old-release readiness is 503 until restart, probing only after switch and restart", async () => {
    const fixture = await makeFixture();
    const restarted = path.join(fixture.dir, "restarted");
    await writeFile(path.join(fixture.bins, "systemctl"), shimBody("systemctl", [], `
if [ "$1" = restart ]; then touch "${restarted}"; fi
exit 0
`));
    await writeFile(path.join(fixture.bins, "curl"), shimBody("curl", [], `
if [ "\${!#}" = "${fixture.url}" ] && [ ! -f "${restarted}" ]; then
  printf '503\\n'
  exit 22
fi
printf '200\\n'
exit 0
`));
    await chmod(path.join(fixture.bins, "curl"), 0o755);
    await chmod(path.join(fixture.bins, "systemctl"), 0o755);

    const result = await runDeploy(fixture, {}, { omitShims: ["curl", "systemctl"] });

    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    const entries = await readLog(fixture.shimLog);
    const switchAt = entries.findIndex((entry) => entry.cmd === "pnpm" && entry.args[0] === "release:switch");
    const restartAt = entries.findIndex((entry) => entry.cmd === "systemctl" && entry.args[0] === "restart");
    const readinessProbes = entries.flatMap((entry, index) =>
      entry.cmd === "curl" && entry.args.at(-1) === fixture.url ? [index] : [],
    );
    expect(switchAt).toBeGreaterThan(-1);
    expect(restartAt).toBeGreaterThan(switchAt);
    expect(readinessProbes.length).toBeGreaterThan(0);
    for (const index of readinessProbes) expect(index).toBeGreaterThan(restartAt);
  });

  it("refuses at the fence without invoking git, pnpm or node when the lock is taken", async () => {
    const fixture = await makeFixture();
    const result = await runDeploy(fixture, { FLOCK_STATUS: "1" });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(refusalFor(fixture.lock));
    expect(refusalFor(DEFAULT_LOCK)).toBe(
      "Could not acquire the deploy lock on /run/overflow-deploy.lock; refusing to deploy. Consult the deploy procedure's serialization notes before re-running.",
    );
    const entries = await readLog(fixture.shimLog);
    expect(entries.map((entry) => entry.cmd)).toEqual(["flock"]);
  });

  it("refuses the phase-2 entry without a serving anchor, running nothing", async () => {
    for (const serving of [undefined, ""] as const) {
      const fixture = await makeFixture();
      await writeFile(fixture.shimLog, "");
      const extraEnv: Record<string, string> = { OVERFLOW_DEPLOY_HANDOFF_SHA: FIXTURE_HASH };
      if (serving !== undefined) extraEnv.OVERFLOW_DEPLOY_HANDOFF_SERVING = serving;
      const result = await runDeploy(fixture, extraEnv, { openFd9On: fixture.lock });

      expect(result.status, `${String(serving)}: ${result.stderr}`).not.toBe(0);
      expect(result.stderr, String(serving)).toContain("OVERFLOW_DEPLOY_HANDOFF_SERVING");
      expect(await readLog(fixture.shimLog), String(serving)).toEqual([]);
      await rm(fixture.dir, { recursive: true, force: true });
    }
  });

  it.each([
    // The handoff exec inherits fd 9 AS the deploy lock, so an entry without
    // it, or with it open on any other file, did not come from the handoff.
    ["without the deploy lock on fd 9", undefined, () => ["without the deploy lock on fd 9"]],
    ["when fd 9 is open on a file that is not the deploy lock", (f: Fixture) => f.envFile, (f: Fixture) => ["not on the deploy lock", f.envFile, f.lock]],
  ] as const)("refuses the phase-2 entry %s, running nothing", async (_name, fd9File, mentions) => {
    const fixture = await makeFixture();
    await writeFile(fixture.shimLog, "");
    const handoff = { OVERFLOW_DEPLOY_HANDOFF_SHA: FIXTURE_HASH, OVERFLOW_DEPLOY_HANDOFF_SERVING: realpathSync(fixture.prevDir) };
    const result = await runDeploy(fixture, handoff, fd9File && { openFd9On: fd9File(fixture) });

    expect(result.status, result.stderr).not.toBe(0);
    for (const mention of mentions(fixture)) expect(result.stderr).toContain(mention);
    expect(await readLog(fixture.shimLog), "nothing ran").toEqual([]);
  });

  it("runs the whole section 10 procedure in order under a successful fence", async () => {
    const fixture = await makeFixture();
    const result = await runDeploy(fixture);

    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    // The standard deploy parses the map with the tree's own parser; the
    // parser-skew notice belongs to the fallback alone and must stay absent
    // when no fallback ran.
    expect(result.stderr).not.toContain("parsed with the target SHA's own scripts/required-checks-parse.jq");
    const entries = await readLog(fixture.shimLog);
    const servingCache = `${realpathSync(fixture.prevDir)}/cache`;
    const nodeEntry = entries.find((entry) => entry.cmd === "node" && entry.args[0] === "scripts/release.ts")!;
    const release = nodeEntry.args[3]!;
    expect(release).toMatch(RELEASE_GRAMMAR);
    expect(release.endsWith(`-${FIXTURE_HASH}`)).toBe(true);
    expect(await readdir(fixture.tree)).toContain(release);

    // The retention listing is a pipeline, so its find and sort are started
    // concurrently and their log lines race; everything before it is strictly
    // ordered. Assert the sequential spine exactly, then pin the pipeline's
    // two entries on content and on the window they must fall inside.
    const received = entries.map(describeEntry);
    const listingFind = `find ${fixture.tree} -regextype posix-extended -mindepth 1 -maxdepth 1 -type d -regex ${LISTING_REGEX} -printf %f\\n`;
    const sequential = received.filter((line) => line !== listingFind && line !== "sort -r");
    expect(sequential).toEqual([
      `flock -w 900 9`,
      `git fetch origin main`,
      `git rev-parse --verify FETCH_HEAD^{commit}`,
      `git merge-base --is-ancestor HEAD ${FIXTURE_HASH}`,
      `git status --porcelain=v1 -uall`,
      IGNORED_LISTING,
      `git config --get remote.origin.url`,
      ...gateReads(FIXTURE_HASH),
      `git merge --ff-only ${FIXTURE_HASH}`,
      `git rev-parse HEAD`,
      `node --version`,
      `pnpm install --frozen-lockfile`,
      `node scripts/deploy-migration-status.ts`,
      `pnpm db:migrate`,
      `git rev-parse --short=7 HEAD`,
      `node scripts/release.ts prepare ${fixture.tree} ${release}`,
      `pnpm build`,
      `find ${fixture.tree} -path ${servingCache} -prune -o -exec chown -h root:overflow {} +`,
      `find ${fixture.tree} -path ${servingCache} -prune -o ! -type l -exec chmod u=rwX,g=rX,o= {} +`,
      `chown -R overflow:overflow ${release}/cache`,
      `chmod -R u=rwX,g=rX,o= ${release}/cache`,
      `pnpm release:switch ${fixture.tree} ${release} --expect-current ${realpathSync(fixture.prevDir)}`,
      `systemctl restart ${fixture.unit}`,
      `systemctl is-active ${fixture.unit}`,
      `curl --connect-timeout 5 --max-time 30 --retry 30 --retry-delay 1 --retry-connrefused -fsS -o /dev/null -w %{http_code}\\n ${fixture.url}`,
      `curl --connect-timeout 5 --max-time 30 --retry 30 --retry-delay 1 --retry-connrefused -fsS -o /dev/null -w %{http_code}\\n ${fixture.url}/api/auth/providers`,
      `pnpm --silent webhooks:upgrade`,
      `pnpm release:prune ${fixture.tree} --keep 3`,
    ]);
    const upgradeAt = received.indexOf(`pnpm --silent webhooks:upgrade`);
    const pruneAt = received.indexOf(`pnpm release:prune ${fixture.tree} --keep 3`);
    for (const pipelineEntry of [listingFind, "sort -r"]) {
      const at = received.indexOf(pipelineEntry);
      expect(at, pipelineEntry).toBeGreaterThan(upgradeAt);
      expect(at, pipelineEntry).toBeLessThan(pruneAt);
      expect(received.filter((line) => line === pipelineEntry)).toHaveLength(1);
    }

    const byCommand = (cmd: string) => entries.filter((entry) => entry.cmd === cmd);
    const [install] = byCommand("pnpm").filter((entry) => entry.args[0] === "install");
    const [migrate] = byCommand("pnpm").filter((entry) => entry.args[0] === "db:migrate");
    const [build] = byCommand("pnpm").filter((entry) => entry.args[0] === "build");
    expect(install!.env.pnpm_config_package_import_method).toBe("copy");
    expect(install!.env.OVERFLOW_FIXTURE_ENV_MARKER).toBe("");
    expect(migrate!.env.OVERFLOW_FIXTURE_ENV_MARKER).toBe("loaded");
    expect(build!.env.OVERFLOW_NEXT_DIST_DIR).toBe(release);
    const [listing] = byCommand("find").filter((entry) => entry.args.includes("-printf"));
    const [sort] = byCommand("sort");
    expect(listing!.env.LC_ALL).toBe("C");
    expect(sort!.env.LC_ALL).toBe("C");

    expect(result.stdout).toContain(`Previous build: ${realpathSync(fixture.prevDir)}`);
    expect(result.stdout).toContain(`New build: ${release}`);
    expect(result.stdout).toContain("Webhook upgrade exit status: 0");
    const upgradeLog = path.join(fixture.logDir, `webhook-upgrade-${release}.jsonl`);
    await expect(readFile(upgradeLog, "utf8")).resolves.toContain('{"upgradeFixture":true}');
  });

  it("prunes even when the retention listing exceeds the pipe buffer", async () => {
    const fixture = await makeFixture();
    const previous = path.basename(fixture.prevDir);
    // The find shim prints one line per release name; repeating the previous
    // release's own name past the 64 KiB pipe buffer forces the guard's
    // early-exit consumers to outlive their producer under pipefail. The
    // repeat count must stay small enough that the script's own stdout (it
    // prints the whole listing for the deploy record) stays under
    // spawnSync's 1 MiB default maxBuffer, or Node kills the script before
    // the guard is reached (200000 lines ends in SIGTERM/ENOBUFS).
    const result = await runDeploy(fixture, {
      FIND_SHIM_LISTING_REPEAT: "6000",
      FIND_SHIM_LISTING_REPEAT_NAME: previous,
    });

    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    const entries = await readLog(fixture.shimLog);
    expect(entries.map(describeEntry)).toContain(`pnpm release:prune ${fixture.tree} --keep 3`);
  });

  it("aborts when the serving release has no cache directory, before touching ownership", async () => {
    const fixture = await makeFixture({ servingCache: false });
    const result = await runDeploy(fixture);

    expect(result.status).not.toBe(0);
    const entries = await readLog(fixture.shimLog);
    expect(entries.some((entry) => entry.cmd === "find")).toBe(false);
    expect(entries.some((entry) => entry.cmd === "systemctl")).toBe(false);
    expect(entries.some((entry) => entry.args[0] === "release:switch")).toBe(false);
    expect(entries.some((entry) => entry.args.includes("webhooks:upgrade"))).toBe(false);
    expect(entries.some((entry) => entry.args[0] === "release:prune")).toBe(false);
  });

  it("prints the webhook upgrade's output to the transcript through its log", async () => {
    const fixture = await makeFixture();
    const result = await runDeploy(fixture);

    expect(result.status, result.stderr).toBe(0);
    const entries = await readLog(fixture.shimLog);
    const release = entries.find((entry) => entry.cmd === "node" && entry.args[0] === "scripts/release.ts")!.args[3]!;
    const upgradeLog = path.join(fixture.logDir, `webhook-upgrade-${release}.jsonl`);
    await expect(readFile(upgradeLog, "utf8")).resolves.toContain('{"upgradeFixture":true}');
    expect(result.stdout).toContain('{"upgradeFixture":true}');
  });

  it("prints the retention listing to the deploy record", async () => {
    const fixture = await makeFixture();
    const result = await runDeploy(fixture);

    expect(result.status, result.stderr).toBe(0);
    const entries = await readLog(fixture.shimLog);
    const release = entries.find((entry) => entry.cmd === "node" && entry.args[0] === "scripts/release.ts")!.args[3]!;
    // The captured listing is printed as one contiguous block, descending, so
    // the deploy record shows exactly what the prune guard decided from.
    const listing = [
      release,
      ".next-release-20260908T000000Z-abc1234",
      ".next-release-20260907T000000Z-def5678",
      ".next-release-20260906T000000Z-abc1234",
      ".next-release-20260801T000000Z-def5678",
    ].join("\n");
    expect(result.stdout).toContain(listing);
  });

  it("passes --expect-current the pre-fetch anchor, not a value re-read after the fetch", async () => {
    const fixture = await makeFixture({
      extraReleases: [
        ".next-release-20260701T000000Z-abc1234",
        ".next-release-20260601T000000Z-def5678",
        ".next-release-20260501T000000Z-abc1234",
      ],
    });
    // The fetch moves the serving release out from under the deploy, as a
    // concurrent off-procedure actor would: a re-read anchor would name the new
    // release, and the conditional switch must still receive the old one.
    const repointed = ".next-release-20260701T000000Z-abc1234";
    const result = await runDeploy(fixture, { GIT_SHIM_FETCH_REPOINT: repointed });

    expect(result.status, result.stderr).toBe(0);
    const entries = await readLog(fixture.shimLog);
    const [switchEntry] = entries.filter((entry) => entry.args[0] === "release:switch");
    expect(switchEntry!.args).toEqual([
      "release:switch",
      fixture.tree,
      expect.stringMatching(RELEASE_GRAMMAR),
      "--expect-current",
      realpathSync(fixture.prevDir),
    ]);
    expect(realpathSync(path.join(fixture.tree, repointed))).not.toBe(realpathSync(fixture.prevDir));
  });

  it.each([
    ["readiness check", { CURL_STATUS: "7" }, [] as string[]],
    ["sign-in smoke after readiness passed", { CURL_FAIL_MATCH: "/api/auth/providers" }, ["/api/auth/providers"]],
  ])("aborts on a failed %s before the webhook upgrade and the prune", async (_name, env, smoke) => {
    // Readiness certifies the database, not Auth.js trust, so the smoke check
    // that follows must refuse on its own; its providers URL is the only one
    // failing there, proving readiness ran first.
    const fixture = await makeFixture();
    const result = await runDeploy(fixture, env);

    expect(result.status, result.stderr).toBe(7);
    const entries = await readLog(fixture.shimLog);
    if (smoke.length) {
      expect(entries.filter((entry) => entry.cmd === "curl").map((entry) => entry.args.at(-1))).toEqual([fixture.url, `${fixture.url}${smoke[0]}`]);
    }
    expect(entries.some((entry) => entry.args.includes("webhooks:upgrade"))).toBe(false);
    expect(entries.some((entry) => entry.args[0] === "release:prune")).toBe(false);
    expect(entries.some((entry) => entry.args[0] === "restart")).toBe(true);
  });

  it("exits with the webhook upgrade's status after the restart, and never prunes", async () => {
    const fixture = await makeFixture();
    const result = await runDeploy(fixture, { UPGRADE_STATUS: "7" });

    expect(result.status).toBe(7);
    expect(result.stdout).toContain("Webhook upgrade exit status: 7");
    const entries = await readLog(fixture.shimLog);
    expect(entries.some((entry) => entry.args[0] === "release:prune")).toBe(false);
    const restartAt = entries.map(describeEntry).indexOf(`systemctl restart ${fixture.unit}`);
    const upgradeAt = entries.findIndex((entry) => entry.args.includes("webhooks:upgrade"));
    expect(restartAt).toBeGreaterThanOrEqual(0);
    expect(upgradeAt).toBeGreaterThan(restartAt);
  });

  it.each([
    ["falls outside the newest 3", ".next-release-20260101T000000Z-abc1234", [".next-release-20260907T000000Z-def5678", ".next-release-20260906T000000Z-abc1234", ".next-release-20260905T000000Z-def5678"]],
    // Two releases sort above the default previous release (20260910 and
    // 20260909 over 20260908), one past the boundary: the automated prune
    // would silently delete the just-replaced rollback target, so it warns.
    ["is exactly fourth-newest, the first name past the keep-3 boundary", undefined, [".next-release-20260910T000000Z-abc1234", ".next-release-20260909T000000Z-abc1234", ".next-release-20260907T000000Z-def5678"]],
  ])("skips the prune with a warning when the previous release %s", async (_name, prevRelease, extraReleases) => {
    const fixture = await makeFixture({ prevRelease, extraReleases });
    const result = await runDeploy(fixture);

    expect(result.status, result.stderr).toBe(0);
    const entries = await readLog(fixture.shimLog);
    expect(entries.some((entry) => entry.args[0] === "release:prune")).toBe(false);
    const previous = path.basename(fixture.prevDir);
    const warning = `${result.stdout}\n${result.stderr}`;
    for (const part of [previous, "pnpm release:prune", "--keep"]) expect(warning).toContain(part);
    expect(await readdir(fixture.tree)).toContain(previous);
  });

  it("prunes when the previous release is exactly third-newest, the keep-3 boundary's last kept name", async () => {
    // The deploy's own release name uses the real clock, so it sorts newest;
    // exactly one release sorts between it and the previous one (20260909
    // above the default 20260908), placing the previous release at the
    // boundary's last included position. The automated prune must fire: this
    // is the run whose `--keep 3` decides the just-replaced rollback target
    // survives, so both narrower and wider retention windows must fail here.
    const fixture = await makeFixture({
      extraReleases: [
        ".next-release-20260909T000000Z-abc1234",
        ".next-release-20260907T000000Z-def5678",
        ".next-release-20260906T000000Z-abc1234",
      ],
    });
    const result = await runDeploy(fixture);

    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    const entries = await readLog(fixture.shimLog);
    expect(entries.map(describeEntry)).toContain(`pnpm release:prune ${fixture.tree} --keep 3`);
  });

  it("satisfies the fence with the real flock binary, proving the fd 9 wiring", async () => {
    const fixture = await makeFixture();
    const result = await runDeploy(fixture, {}, { omitShims: ["flock"] });

    expect(result.status, result.stderr).toBe(0);
    const entries = await readLog(fixture.shimLog);
    expect(entries[0]!.cmd).toBe("git");
  });

  it("leaves no process a hung deploy started running once its timeout fires", async () => {
    const fixture = await makeFixture();
    const hang = path.join(fixture.dir, "hang.sh");
    const pidFile = path.join(fixture.dir, "pids");
    // Two background subshells and the script itself publish their PIDs, then all loop forever.
    await writeFile(hang, `for _ in 1 2; do (while :; do sleep 1; done) & echo $! >> "${pidFile}"; done\necho $$ >> "${pidFile}"\nwhile :; do sleep 1; done\n`);
    const result = await runDeploy(fixture, {}, { scriptPath: hang, timeoutMs: 3_000 });

    const pids = (await readFile(pidFile, "utf8")).trim().split("\n").map(Number);
    // Identity from /proc, not a bare PID: a killed process's cmdline reads empty, a reused PID's names no fixture.
    const running = () => pids.filter((pid) => { try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(hang); } catch { return false; } });
    // Teardown for a regression only, registered before any assertion so a failing one still reaps the survivors.
    onTestFinished(() => running().forEach((pid) => process.kill(pid, "SIGKILL")));
    expect([(result.error as NodeJS.ErrnoException | undefined)?.code, result.signal]).toEqual(["ETIMEDOUT", "SIGKILL"]);
    expect(new Set(pids).size, "the oracle is live: all three processes ran and recorded themselves").toBe(3);
    // SIGKILL lands asynchronously, so wait for it unbounded; survivors loop forever, so the test timeout fails it.
    while (running().length > 0) await new Promise((settle) => setTimeout(settle, 50));
  }, 30_000);

  it("builds the release name from UTC date and the 7-character head hash", async () => {
    const source = await readFile(script, "utf8");
    expect(source).toContain("date -u +%Y%m%dT%H%M%SZ");
    expect(source).toContain("git rev-parse --short=7 HEAD");
    expect(source).toContain('mkdir "$release"');
    expect(source).not.toContain('mkdir -p "$release"');
    expect(source).toContain('mkdir -p "$release/cache"');
  });

  it("only removes the temporary captures outside release:prune", async () => {
    const source = await readFile(script, "utf8");
    // Only mktemp captures may be removed here: the ignored listing, discovery
    // stderr, and fallback parser. Each failure and success cleanup is pinned;
    // release deletion happens only through release:prune.
    const cleanups: Array<[string, number]> = [
      ['rm -f "$ignored_listing"', 1],
      ['rm -f "$fallback_parser"', 2],
      ['rm -f "$required_stderr"', 3],
    ];
    const lines = source.split("\n").map((line) => line.trim());
    for (const [cleanup, count] of cleanups) {
      const found = lines.filter((line) => line === cleanup);
      expect(found, cleanup).toHaveLength(count);
      expect(new Set(found), cleanup).toEqual(new Set([cleanup]));
    }
    const remainingSource = lines
      .filter((line) => !cleanups.some(([cleanup]) => cleanup === line))
      .join("\n");
    expect(remainingSource).not.toMatch(/(^|[^\w])rm([^\w]|$)/);
    expect(source).not.toContain("-delete");
    expect(source).toContain("release:prune");
  });

  it("keeps the retention listing's LC_ALL=C and the incident-prone -regextype flag", async () => {
    const source = await readFile(script, "utf8");
    expect(source).toContain("-regextype posix-extended");
    expect(source).toContain("LC_ALL=C find");
    expect(source).toContain("LC_ALL=C sort");
    expect(source).toContain("-printf '%f\\n'");
    expect(source).toContain(".next-release-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{7,40}");
  });

  it("gates the deploy on main's required checks for the deployed SHA", async () => {
    const source = await readFile(script, "utf8");
    expect(source).toContain('gh api "repos/$repo/branches/main/protection"');
    expect(source).toContain('gh api "repos/$repo/rules/branches/main"');
    expect(source).toContain('git show "$full_sha:.github/required-checks.json"');
    // The parser is a tracked file beside the script, run as `jq -rs -f`
    // against the tree's copy; when that parse fails with jq itself present,
    // the gate falls back to the target SHA's own copy of the same file, so a
    // map-shape change cannot deadlock a tree whose parser predates it.
    expect(source).toContain("scripts/required-checks-parse.jq");
    expect(source).toContain('jq -rs -f "$tree/scripts/required-checks-parse.jq"');
    expect(source).toContain('git show "$full_sha:scripts/required-checks-parse.jq"');
    expect(source).toContain('"repos/$repo/commits/$full_sha/check-runs?filter=all&per_page=100"');
    expect(source).toContain('"repos/$repo/actions/runs?head_sha=$full_sha&per_page=100"');
    expect(source).toContain('"repos/$repo/actions/runs/$run_id/jobs?filter=all&per_page=100"');
    expect(source).toContain("--paginate");
    expect(source).toContain("OVERFLOW_DEPLOY_CI_TIMEOUT");
    expect(source).toContain("OVERFLOW_DEPLOY_CI_GATE");
    // The ledger App knob's production default, spelled in the gate's only
    // knob assignment: tests exercise it with the env unset, so the pin holds
    // the value itself.
    expect(source).toContain("OVERFLOW_DEPLOY_LEDGER_APP_ID:-5118623");
    expect(source).toContain("git rev-parse --verify 'FETCH_HEAD^{commit}'");
  });

  it("resolves a check's pins once per check, never once per job row", async () => {
    // Structural, and deliberately not a timing assertion: the rules forbid a
    // wall-clock margin, and the cost this guards is a command substitution per
    // row. A check's pin set does not vary by row, so reading it inside the row
    // loop is a pure waste — measured at ~40x the loop's time over 9000 rows,
    // charged against OVERFLOW_DEPLOY_CI_TIMEOUT in full because the deadline is
    // only checked after the loop.
    //
    // So the assertion is on the SHAPE of the loop: the row loop reads a
    // variable, and the line that fills that variable sits above the loop. Both
    // halves matter — dropping the hoist alone would fail on the undefined
    // variable, and moving the read back inside would fail here.
    const source = await readFile(script, "utf8");
    const lines = source.split("\n");
    const rowLoopStart = lines.findIndex((line) =>
      /^ {6}while IFS=\$'\\t' read -r job_run job_path/.test(line),
    );
    expect(rowLoopStart, "the producer row loop is gone from required_checks_gate").toBeGreaterThan(-1);
    const rowLoopEnd = lines.findIndex((line, index) => index > rowLoopStart && line === "      done <<<\"$jobs\"");
    expect(rowLoopEnd, "the producer row loop is unterminated").toBeGreaterThan(rowLoopStart);

    const rowLoop = lines.slice(rowLoopStart, rowLoopEnd).join("\n");
    expect(
      rowLoop,
      "the row loop must test the hoisted $check_pins, not re-read the pin map: a pins_for or " +
        "is_pinned_path_of call here costs a command substitution on every job row of every poll",
    ).not.toMatch(/pins_for|is_pinned_path_of/);

    const hoistLine = lines.findIndex((line) => line.trim() === 'check_pins=$(pins_for "$check")');
    expect(hoistLine, "a check's pins must be read before its row loop and kept in a variable").toBeGreaterThan(-1);
    expect(hoistLine).toBeLessThan(rowLoopStart);
  });

  it("refuses before install when a required check's latest run failed", async () => {
    const fixture = await makeFixture();
    const failed = await writeCheckRuns(fixture, "gate-failed", [
      ["verify", "completed", "failure"],
      ["deploy-gate", "completed", "success"],
    ]);
    const result = await runDeploy(fixture, { GH_SHIM_GATE_SEQUENCE: failed });

    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toContain("verify");
    expect(result.stderr).toContain("failure");
    const entries = await readLog(fixture.shimLog);
    const started = entries.filter(
      (entry) =>
        entry.cmd === "pnpm" &&
        ["install", "db:migrate", "build", "release:switch", "release:prune"].includes(entry.args[0]!),
    );
    expect(started).toEqual([]);
    expect(entries.some((entry) => entry.cmd === "systemctl" && entry.args[0] === "restart")).toBe(false);
    expect(gateLog(entries)).toEqual(gateReads(FIXTURE_HASH));
    expect(entries.some((entry) => entry.cmd === "sleep")).toBe(false);
    expectTreeNotMoved(entries);
  });

  it("waits for an absent required check run and proceeds once it appears and succeeds", async () => {
    const fixture = await makeFixture();
    const absent = await writeCheckRuns(fixture, "gate-absent", [
      ["verify", "completed", "success"],
      ["claim", "completed", "success"],
    ]);
    const result = await runDeploy(fixture, {
      GH_SHIM_GATE_SEQUENCE: `${absent}:${fixture.gateSuccess}`,
    });

    expect(result.status, result.stderr).toBe(0);
    const entries = await readLog(fixture.shimLog);
    const isCheckRuns = (entry: ShimLogEntry) =>
      entry.cmd === "gh" && entry.args.some((arg) => arg.includes("check-runs?filter=all&per_page=100"));
    const checkRunsCalls = entries.filter(isCheckRuns);
    expect(checkRunsCalls).toHaveLength(2);
    const checkRunsAt = entries.findIndex(isCheckRuns);
    const sleepBetween = entries
      .map(describeEntry)
      .filter((line, at) => line === "sleep 60" && at > checkRunsAt);
    expect(sleepBetween.length).toBeGreaterThanOrEqual(1);
    expect(entries.some((entry) => entry.cmd === "pnpm" && entry.args[0] === "release:switch")).toBe(true);
  });

  it("refuses on the timeout while a required check run stays absent, before mutating anything", async () => {
    const fixture = await makeFixture();
    const absent = await writeCheckRuns(fixture, "gate-absent", [
      ["verify", "completed", "success"],
      ["claim", "completed", "success"],
    ]);
    const result = await runDeploy(fixture, { GH_SHIM_GATE_SEQUENCE: absent, OVERFLOW_DEPLOY_CI_TIMEOUT: "1" });

    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toContain("deploy-gate (absent)");
    expect(result.stderr).toContain("HEAD, the index and the working tree are untouched; only the fetched refs moved");
    const entries = await readLog(fixture.shimLog);
    expectTreeNotMoved(entries);
    expect(entries.some((entry) => entry.cmd === "pnpm" && entry.args[0] === "install")).toBe(false);
    expect(entries.some((entry) => entry.cmd === "pnpm" && entry.args[0] === "db:migrate")).toBe(false);
    expect(entries.some((entry) => entry.cmd === "pnpm" && entry.args[0] === "build")).toBe(false);
    expect(entries.some((entry) => entry.args[0] === "release:switch")).toBe(false);
  });

  it("refuses immediately when an absent run appears and concludes non-success", async () => {
    const fixture = await makeFixture();
    const absent = await writeCheckRuns(fixture, "gate-absent", [
      ["verify", "completed", "success"],
      ["claim", "completed", "success"],
    ]);
    const appeared = await writeCheckRuns(fixture, "gate-appeared-failed", [
      ["verify", "completed", "success"],
      ["deploy-gate", "completed", "failure"],
    ]);
    const result = await runDeploy(fixture, {
      GH_SHIM_GATE_SEQUENCE: `${absent}:${appeared}`,
    });

    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toContain("deploy-gate");
    expect(result.stderr).toContain("concluded failure");
    const entries = await readLog(fixture.shimLog);
    const isCheckRuns = (entry: ShimLogEntry) =>
      entry.cmd === "gh" && entry.args.some((arg) => arg.includes("check-runs?filter=all&per_page=100"));
    expect(entries.filter(isCheckRuns)).toHaveLength(2);
    expect(entries.filter((entry) => entry.cmd === "sleep")).toHaveLength(1);
    expect(entries.some((entry) => entry.cmd === "pnpm" && entry.args[0] === "install")).toBe(false);
  });

  it("names unknown, never an empty conclusion, when a completed check carries no conclusion", async () => {
    const fixture = await makeFixture();
    const malformed = await writeCheckRuns(fixture, "gate-empty-conclusion", [
      ["verify", "completed", ""],
      ["deploy-gate", "completed", "success"],
    ]);
    const result = await runDeploy(fixture, { GH_SHIM_GATE_SEQUENCE: malformed, OVERFLOW_DEPLOY_CI_TIMEOUT: "30" });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("Required check verify concluded unknown");
    const entries = await readLog(fixture.shimLog);
    expectTreeNotMoved(entries);
    expect(entries.some((entry) => entry.args[0] === "release:switch")).toBe(false);
  });

  it("waits for a pending required check and proceeds once it succeeds", async () => {
    const fixture = await makeFixture();
    const pending = await writeCheckRuns(fixture, "gate-pending", [
      ["verify", "completed", "success"],
      ["deploy-gate", "in_progress"],
    ]);
    const result = await runDeploy(fixture, {
      GH_SHIM_GATE_SEQUENCE: `${pending}:${fixture.gateSuccess}`,
    });

    expect(result.status, result.stderr).toBe(0);
    const entries = await readLog(fixture.shimLog);
    const isCheckRuns = (entry: ShimLogEntry) =>
      entry.cmd === "gh" && entry.args.some((arg) => arg.includes("check-runs?filter=all&per_page=100"));
    const checkRunsCalls = entries.filter(isCheckRuns);
    expect(checkRunsCalls).toHaveLength(2);
    const checkRunsAt = entries.findIndex(isCheckRuns);
    const sleepBetween = entries
      .map(describeEntry)
      .filter((line, at) => line === "sleep 60" && at > checkRunsAt);
    expect(sleepBetween.length).toBeGreaterThanOrEqual(1);
    expect(entries.some((entry) => entry.cmd === "pnpm" && entry.args[0] === "release:switch")).toBe(true);
  });

  it.each([
    ["in_progress", undefined, 0, "c"],
    ["completed", "failure", 1, undefined],
  ])("deploys the newest green commit below a tip that is %s (%s), and none below a red one", async (status, conclusion, exit, deployed) => {
    const fixture = await makeFixture();
    const older = ["b", "c", "d"].map((digit) => digit.repeat(40));
    const tip = await writeCheckRuns(fixture, "gate-tip", [["verify", "completed", "success"], ["deploy-gate", status, conclusion]]);
    const red = await writeCheckRuns(fixture, "gate-older-red", [["verify", "completed", "failure"], ["deploy-gate", "completed", "success"]]);
    const result = await runDeploy(fixture, {
      GH_SHIM_GATE_SEQUENCE: `${tip}:${red}:${fixture.gateSuccess}`, GIT_SHIM_OLDER: `${older.join("\\n")}\\n`,
    });

    const entries = (await readLog(fixture.shimLog)).map(describeEntry);
    expect(entries.filter((line) => line.startsWith("git merge "))).toEqual(deployed === undefined ? [] : [`git merge --ff-only ${deployed.repeat(40)}`]);
    expect(entries.filter((line) => line.startsWith("sleep "))).toEqual([]);
    expect(entries.some((line) => line.includes(older[2]!))).toBe(false);
    if (deployed !== undefined) expect(result.stderr).toContain(`Deploying ${deployed.repeat(40)}, the newest commit of main below it`);
    else expect([result.status, result.stderr]).toEqual([exit, expect.stringContaining("deploy-gate concluded failure")]);
  });

  it("refuses on the timeout while a required check stays pending, before mutating anything", async () => {
    const fixture = await makeFixture();
    const pending = await writeCheckRuns(fixture, "gate-stuck-pending", [
      ["verify", "completed", "success"],
      ["deploy-gate", "in_progress"],
    ]);
    const result = await runDeploy(fixture, { GH_SHIM_GATE_SEQUENCE: pending, OVERFLOW_DEPLOY_CI_TIMEOUT: "1" });

    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toContain("deploy-gate");
    expect(result.stderr).toContain("pending");
    expect(result.stderr).toContain("HEAD, the index and the working tree are untouched; only the fetched refs moved");
    const entries = await readLog(fixture.shimLog);
    expectTreeNotMoved(entries);
    expect(entries.some((entry) => entry.cmd === "pnpm" && entry.args[0] === "install")).toBe(false);
    expect(entries.some((entry) => entry.args[0] === "release:switch")).toBe(false);
  });

  it.each(["failure", "success"])("waits without a ledger check when a ci-pr workflow_run verify job concluded %s", async (conclusion) => {
    const fixture = await makeFixture();
    await writeFile(fixture.requiredChecks, JSON.stringify({
      ...FIXTURE_PINS, verify: [FIXTURE_PINS.verify, ".github/workflows/ci-pr.yml"],
    }));
    const state = await writeGateState(fixture, "gate-pr-verify", [
      { id: 300, path: ".github/workflows/ci-pr.yml", event: "workflow_run",
        jobs: [{ id: 3001, name: "verify", status: "completed", conclusion }] },
      { id: 200, path: FIXTURE_PINS["deploy-gate"]!,
        jobs: [{ id: 2001, name: "deploy-gate", status: "completed", conclusion: "success" }] },
    ]);
    const result = await runDeploy(fixture, { GH_SHIM_GATE_SEQUENCE: state, OVERFLOW_DEPLOY_CI_TIMEOUT: "0" });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("verify (absent)");
    expect(result.stderr).not.toContain("concluded failure");
    expectGateRefused(await readLog(fixture.shimLog));
  });

  it.each(["pull_request", "pull_request_target"])("ignores a pinned %s verify job", async (event) => {
    const fixture = await makeFixture();
    const state = await writeGateState(fixture, "gate-pr-event", [
      { id: 100, path: FIXTURE_PINS.verify!, event,
        jobs: [{ id: 1001, name: "verify", status: "completed", conclusion: "success" }] },
      { id: 200, path: FIXTURE_PINS["deploy-gate"]!,
        jobs: [{ id: 2001, name: "deploy-gate", status: "completed", conclusion: "success" }] },
    ]);
    const result = await runDeploy(fixture, { GH_SHIM_GATE_SEQUENCE: state, OVERFLOW_DEPLOY_CI_TIMEOUT: "0" });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("verify (absent)");
    expectGateRefused(await readLog(fixture.shimLog));
  });

  it.each(["push", "schedule", "workflow_dispatch"])("accepts a ci.yml verify job from %s on main", async (event) => {
    const fixture = await makeFixture();
    const state = await writeGateState(fixture, "gate-main-event", [
      { id: 100, path: FIXTURE_PINS.verify!, event, headBranch: "main",
        jobs: [{ id: 1001, name: "verify", status: "completed", conclusion: "success" }] },
      { id: 200, path: FIXTURE_PINS["deploy-gate"]!,
        jobs: [{ id: 2001, name: "deploy-gate", status: "completed", conclusion: "success" }] },
    ]);
    const result = await runDeploy(fixture, { GH_SHIM_GATE_SEQUENCE: state, OVERFLOW_DEPLOY_CI_TIMEOUT: "0" });
    expect(result.status, result.stderr).toBe(0);
  });

  it("ignores dispatch from another ref whose verify job lands on a different SHA", async () => {
    const fixture = await makeFixture();
    const state = await writeGateState(fixture, "gate-dispatch-other-ref", [
      { id: 100, path: FIXTURE_PINS.verify!, event: "workflow_dispatch", headBranch: "feature/dispatch",
        jobs: [{ id: 1001, name: "verify", status: "completed", conclusion: "success" }] },
      { id: 200, path: FIXTURE_PINS["deploy-gate"]!,
        jobs: [{ id: 2001, name: "deploy-gate", status: "completed", conclusion: "success" }] },
    ]);
    const foreignJobs = path.join(fixture.dir, "dispatch-jobs.json");
    await writeFile(foreignJobs, JSON.stringify({ jobs: [{ id: 1001, name: "verify", run_attempt: 1,
      status: "completed", conclusion: "success", head_sha: "d".repeat(40) }] }));
    // The JSON carries a different SHA. Excluded jobs are read for attribution,
    // while their success cannot become main's decision evidence.
    await writeFile(path.join(fixture.bins, "gh"), shimBody("gh", [], `
if [[ "$2" == */actions/runs/100/jobs* ]]; then
  jq -r "\${!#}" "\${GH_SHIM_DISPATCH_JOBS:?}"
  exit "$?"
fi
${SHIM_DISPATCH.gh!.dispatch}`));
    await chmod(path.join(fixture.bins, "gh"), 0o755);
    const result = await runDeploy(fixture, { GH_SHIM_GATE_SEQUENCE: state,
      GH_SHIM_DISPATCH_JOBS: foreignJobs, OVERFLOW_DEPLOY_CI_TIMEOUT: "0" }, { omitShims: ["gh"] });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("verify (absent)");
    const entries = await readLog(fixture.shimLog);
    expect(entries.some((entry) => entry.cmd === "gh" && entry.args[1]?.includes("/runs/100/jobs?"))).toBe(true);
    expectGateRefused(entries);
  });

  it.each([null, ""])("refuses a dispatch run with missing head_branch (%s)", async (headBranch) => {
    const fixture = await makeFixture();
    const state = await writeGateState(fixture, "gate-dispatch-missing-branch", [
      { id: 100, path: FIXTURE_PINS.verify!, event: "workflow_dispatch", headBranch,
        jobs: [{ id: 1001, name: "verify", status: "completed", conclusion: "success" }] },
      { id: 200, path: FIXTURE_PINS["deploy-gate"]!,
        jobs: [{ id: 2001, name: "deploy-gate", status: "completed", conclusion: "success" }] },
    ]);
    const result = await runDeploy(fixture, { GH_SHIM_GATE_SEQUENCE: state, OVERFLOW_DEPLOY_CI_TIMEOUT: "0" });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toMatch(/run 100.*head_branch/);
    const entries = await readLog(fixture.shimLog);
    expect(entries.some((entry) => entry.cmd === "gh" && entry.args[1]?.includes("/runs/100/jobs?"))).toBe(false);
    expectGateRefused(entries);
  });

  it("refuses a pinned workflow run with no API event before reading its jobs", async () => {
    const fixture = await makeFixture();
    const state = await writeGateState(fixture, "gate-missing-event", [
      { id: 100, path: FIXTURE_PINS.verify!, event: null,
        jobs: [{ id: 1001, name: "verify", status: "completed", conclusion: "success" }] },
      { id: 200, path: FIXTURE_PINS["deploy-gate"]!,
        jobs: [{ id: 2001, name: "deploy-gate", status: "completed", conclusion: "success" }] },
    ]);
    const result = await runDeploy(fixture, { GH_SHIM_GATE_SEQUENCE: state, OVERFLOW_DEPLOY_CI_TIMEOUT: "0" });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toMatch(/run 100.*event/);
    const entries = await readLog(fixture.shimLog);
    expect(entries.some((entry) => entry.cmd === "gh" && entry.args[1]?.includes("/runs/100/jobs?"))).toBe(false);
    expectGateRefused(entries);
  });

  it.each([
    ["id", { event: "push", headBranch: "main", id: null }],
    ["path", { event: "push", headBranch: "main", path: "" }],
    ["event", { event: "", headBranch: "push" }],
    ["event", { event: "", headBranch: "schedule" }],
    ["head_branch", { event: "push", headBranch: "" }],
    ["head_branch", { event: "workflow_dispatch", headBranch: "" }],
  ])("refuses empty %s through real JSON, jq and Bash (%j)", async (field, metadata) => {
    const fixture = await makeFixture();
    const state = await writeGateState(fixture, "gate-empty-metadata", [
      { id: 100, path: FIXTURE_PINS.verify!, ...(metadata as { event: string; headBranch: string }),
        jobs: [{ id: 1001, name: "verify", status: "completed", conclusion: "success" }] },
      { id: 200, path: FIXTURE_PINS["deploy-gate"]!,
        jobs: [{ id: 2001, name: "deploy-gate", status: "completed", conclusion: "success" }] },
    ]);
    const result = await runDeploy(fixture, { GH_SHIM_GATE_SEQUENCE: state, OVERFLOW_DEPLOY_CI_TIMEOUT: "0" });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toMatch(new RegExp(`Workflow run .*${field}`));
    expectGateRefused(await readLog(fixture.shimLog));
  });

  it("refuses when a same-named job in another workflow succeeded while the pinned job failed", async () => {
    const fixture = await makeFixture();
    const state = await writeGateState(fixture, "gate-collision", [
      { id: 100, path: FIXTURE_PINS.verify!, jobs: [{ id: 1001, name: "verify", status: "completed", conclusion: "failure" }] },
      { id: 200, path: FIXTURE_PINS["deploy-gate"]!, jobs: [{ id: 2001, name: "deploy-gate", status: "completed", conclusion: "success" }] },
      { id: 400, path: ".github/workflows/claim.yml", jobs: [{ id: 4001, name: "verify", status: "completed", conclusion: "success" }] },
    ]);
    // A deadline so a regression toward waiting fails the assertions below
    // rather than spawnSync's kill; a correct gate refuses on the first poll.
    const result = await runDeploy(fixture, { GH_SHIM_GATE_SEQUENCE: state, OVERFLOW_DEPLOY_CI_TIMEOUT: "1" });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("verify");
    const entries = await readLog(fixture.shimLog);
    expect(entries.some((entry) => entry.cmd === "sleep")).toBe(false);
    expectGateRefused(entries);
  });

  it("never passes beside a same-named check-run no pinned job produced, and refuses at the deadline naming it", async () => {
    for (const [status, conclusion] of [["completed", "success"], ["in_progress", undefined]] as const) {
      const fixture = await makeFixture();
      const state = await writeGateState(
        fixture,
        "gate-unattributed",
        [
          { id: 100, path: FIXTURE_PINS.verify!, jobs: [{ id: 1001, name: "verify", status, conclusion }] },
          { id: 200, path: FIXTURE_PINS["deploy-gate"]!, jobs: [{ id: 2001, name: "deploy-gate", status: "completed", conclusion: "success" }] },
        ],
        // A check-run created through the Checks API: no job record carries its id.
        [{ id: 9999, name: "verify" }],
      );
      const result = await runDeploy(fixture, { GH_SHIM_GATE_SEQUENCE: state, OVERFLOW_DEPLOY_CI_TIMEOUT: "1" });

      expect(result.status, `${status}: ${result.stderr}`).toBe(1);
      expect(result.stderr, status).toContain("verify (unattributed check-run 9999)");
      expectGateRefused(await readLog(fixture.shimLog), status);
      await rm(fixture.dir, { recursive: true, force: true });
    }
  });

  it("passes once an unattributed check-run disappears or its pinned run appears on a later poll", async () => {
    for (const label of ["disappears", "run appears"]) {
      const fixture = await makeFixture();
      const deployGate: GateRun = {
        id: 200,
        path: FIXTURE_PINS["deploy-gate"]!,
        jobs: [{ id: 2001, name: "deploy-gate", status: "completed", conclusion: "success" }],
      };
      const olderVerify: GateRun = {
        id: 100,
        path: FIXTURE_PINS.verify!,
        jobs: [{ id: 1001, name: "verify", status: "completed", conclusion: "success" }],
      };
      const newerVerify: GateRun = {
        id: 150,
        path: FIXTURE_PINS.verify!,
        jobs: [{ id: 1501, name: "verify", status: "completed", conclusion: "success" }],
      };
      // First poll: check-run 1501 is listed but no listed run carries its job.
      const first = await writeGateState(fixture, "gate-unattributed-first", [olderVerify, deployGate], [{ id: 1501, name: "verify" }]);
      const second =
        label === "disappears"
          ? await writeGateState(fixture, "gate-unattributed-gone", [olderVerify, deployGate])
          : await writeGateState(fixture, "gate-unattributed-attributed", [newerVerify, olderVerify, deployGate]);
      // Short enough that a regression toward waiting refuses before
      // spawnSync's kill, long enough that the second poll always runs: a
      // one-second deadline can expire inside the first poll, since bash's
      // SECONDS ticks on whole wall-clock seconds.
      const result = await runDeploy(fixture, {
        GH_SHIM_GATE_SEQUENCE: `${first}:${second}`,
        OVERFLOW_DEPLOY_CI_TIMEOUT: "30",
      });

      expect(result.status, `${label}: ${result.stderr}`).toBe(0);
      const entries = await readLog(fixture.shimLog);
      const checkRunsReads = entries.filter(
        (entry) => entry.cmd === "gh" && entry.args.some((arg) => arg.includes("check-runs?filter=all&per_page=100")),
      );
      expect(checkRunsReads, label).toHaveLength(2);
      expect(entries.some((entry) => entry.args[0] === "release:switch"), label).toBe(true);
      await rm(fixture.dir, { recursive: true, force: true });
    }
  });

  it("does not count a same-named job of a different pinned workflow as the check's producer", async () => {
    const fixture = await makeFixture();
    const state = await writeGateState(fixture, "gate-pinned-impostor", [
      { id: 100, path: FIXTURE_PINS.verify!, jobs: [{ id: 1001, name: "verify", status: "completed", conclusion: "success" }] },
      {
        id: 200,
        path: FIXTURE_PINS["deploy-gate"]!,
        jobs: [
          { id: 2001, name: "deploy-gate", status: "completed", conclusion: "success" },
          { id: 2002, name: "verify", status: "completed", conclusion: "success" },
        ],
      },
    ]);
    const result = await runDeploy(fixture, { GH_SHIM_GATE_SEQUENCE: state, OVERFLOW_DEPLOY_CI_TIMEOUT: "1" });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("2002");
    expectGateRefused(await readLog(fixture.shimLog));
  });

  it("refuses immediately, naming it, when a required check has no pin in the map", async () => {
    const fixture = await makeFixture();
    const partial = path.join(fixture.dir, "required-checks-partial.json");
    await writeFile(partial, JSON.stringify({ verify: FIXTURE_PINS.verify }));
    const result = await runDeploy(fixture, { GIT_SHIM_REQUIRED_CHECKS: partial });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("deploy-gate");
    const entries = await readLog(fixture.shimLog);
    // Nothing is polled: both required-check sources and the map read, then refusal.
    expect(gateLog(entries)).toEqual(gateReads(FIXTURE_HASH).slice(0, 3));
    expectGateRefused(entries);
  });

  it("counts a producer job at a context's SECOND pinned path as that context's producer", async () => {
    // One required context can be produced by two
    // workflow files, and the gate resolves each required check through its
    // pin. Reading only the first path would leave the second file's check-run
    // unattributed: the gate would report `verify (unattributed check-run N)`
    // and hold a deploy on a context that had in fact been judged — a stall,
    // not a red, because the run itself concluded success.
    const fixture = await makeFixture();
    await writeFile(
      fixture.requiredChecks,
      JSON.stringify({
        ...FIXTURE_PINS,
        verify: [FIXTURE_PINS.verify, ".github/workflows/ci-pr.yml"],
      }),
    );
    // The verify job exists only at the SECOND path: nothing at the first can
    // mask a gate that still only reads the first.
    const state = await writeGateState(fixture, "gate-second-path", [
      {
        id: 100,
        path: ".github/workflows/ci-pr.yml",
        jobs: [{ id: 1001, name: "verify", status: "completed", conclusion: "success" }],
      },
      {
        id: 200,
        path: FIXTURE_PINS["deploy-gate"]!,
        jobs: [{ id: 2001, name: "deploy-gate", status: "completed", conclusion: "success" }],
      },
    ]);
    const result = await runDeploy(fixture, { GH_SHIM_GATE_SEQUENCE: state });

    expect(result.status, result.stderr).toBe(0);
    // The second path's run is read for jobs at all, so it is judged rather
    // than filtered out as a workflow nothing is pinned to.
    const jobsReads = (await readLog(fixture.shimLog))
      .filter((entry) => entry.cmd === "gh" && entry.args[1]?.includes("/jobs?"))
      .map((entry) => entry.args[1]);
    expect(jobsReads).toEqual(
      expect.arrayContaining([
        `repos/${FIXTURE_REPO}/actions/runs/100/jobs?filter=all&per_page=100`,
        `repos/${FIXTURE_REPO}/actions/runs/200/jobs?filter=all&per_page=100`,
      ]),
    );
  });

  it("still refuses a same-named job in a workflow the pin does NOT name", async () => {
    // The other half of the same guard, and the reason the pin is read as a
    // membership test rather than as "the list's first entry": widening what
    // counts as a producer would let an untrusted workflow attest a required
    // context.
    const fixture = await makeFixture();
    await writeFile(
      fixture.requiredChecks,
      JSON.stringify({
        ...FIXTURE_PINS,
        verify: [FIXTURE_PINS.verify, ".github/workflows/ci-pr.yml"],
      }),
    );
    const state = await writeGateState(fixture, "gate-unpinned-path", [
      {
        id: 100,
        path: FIXTURE_PINS.verify!,
        jobs: [{ id: 1001, name: "verify", status: "completed", conclusion: "success" }],
      },
      {
        id: 400,
        path: ".github/workflows/impostor.yml",
        jobs: [{ id: 4001, name: "verify", status: "completed", conclusion: "success" }],
      },
      {
        id: 200,
        path: FIXTURE_PINS["deploy-gate"]!,
        jobs: [{ id: 2001, name: "deploy-gate", status: "completed", conclusion: "success" }],
      },
    ]);
    const result = await runDeploy(fixture, { GH_SHIM_GATE_SEQUENCE: state, OVERFLOW_DEPLOY_CI_TIMEOUT: "1" });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("verify (unattributed check-run 4001)");
    expectGateRefused(await readLog(fixture.shimLog));
  });

  it("refuses when the pin map at the SHA is missing, unparsable or misshapen", async () => {
    const cases: Array<[string, Record<string, string>]> = [
      ["missing at the SHA", { GIT_SHIM_SHOW_RC: "128" }],
      ["invalid JSON", { map: "{ not json" }],
      ["not an object", { map: JSON.stringify(Object.values(FIXTURE_PINS)) }],
      ["a non-string value", { map: JSON.stringify({ ...FIXTURE_PINS, verify: 7 }) }],
      ["an empty list", { map: JSON.stringify({ ...FIXTURE_PINS, verify: [] }) }],
      [
        "a list holding a path outside .github/workflows/",
        { map: JSON.stringify({ ...FIXTURE_PINS, verify: [FIXTURE_PINS.verify, "scripts/ci.yml"] }) },
      ],
      ["a list holding a non-string", { map: JSON.stringify({ ...FIXTURE_PINS, verify: [FIXTURE_PINS.verify, 7] }) }],
      ["a nested list", { map: JSON.stringify({ ...FIXTURE_PINS, verify: [[FIXTURE_PINS.verify]] }) }],
      ["a value outside .github/workflows/", { map: JSON.stringify({ ...FIXTURE_PINS, verify: "scripts/ci.yml" }) }],
      ["a nested workflow path", { map: JSON.stringify({ ...FIXTURE_PINS, verify: ".github/workflows/x/ci.yml" }) }],
      ["a non-YAML file", { map: JSON.stringify({ ...FIXTURE_PINS, verify: ".github/workflows/ci.json" }) }],
      ["a trailing newline in a value", { map: JSON.stringify({ ...FIXTURE_PINS, verify: ".github/workflows/ci.yml\n" }) }],
      [
        "two concatenated documents",
        { map: JSON.stringify(FIXTURE_PINS) + JSON.stringify({ ...FIXTURE_PINS, verify: ".github/workflows/other.yml" }) },
      ],
    ];
    for (const [label, { map, ...env }] of cases) {
      const fixture = await makeFixture();
      if (map !== undefined) await writeFile(fixture.requiredChecks, map);
      const result = await runDeploy(fixture, env);

      expect(result.status, `${label}: ${result.stderr}`).toBe(1);
      expect(result.stderr, label).toContain(MAP_PATH);
      expect(result.stderr, label).toContain(FIXTURE_HASH);
      // The map refusal itself, not the unmapped-context refusal a map read
      // as empty or as the wrong keys would reach: no required check is named.
      for (const check of Object.keys(FIXTURE_PINS)) expect(result.stderr, label).not.toContain(check);
      const entries = await readLog(fixture.shimLog);
      // The gate's reads through the refusal: a map git cannot show refuses
      // before any parser read; a map that read but did not parse attempts
      // the fallback's parser read at the target SHA even when it finds
      // nothing there, and only then refuses.
      const expectedGateLog = [...gateReads(FIXTURE_HASH).slice(0, 3)];
      if (env.GIT_SHIM_SHOW_RC === undefined) {
        expectedGateLog.push(`git show ${FIXTURE_HASH}:scripts/required-checks-parse.jq`);
      }
      expect(gateLog(entries), label).toEqual(expectedGateLog);
      expectGateRefused(entries, label);
      await rm(fixture.dir, { recursive: true, force: true });
    }
  });

  /**
   * The parser-skew shape: the tree's parser copy predates the map's
   * shape, so the tree's parse fails and only the target SHA's own copy
   * of scripts/required-checks-parse.jq can read the map. The strict parser
   * below rejects EVERY map, standing in for a copy one shape behind.
   */
  const strictParser = 'error("strict parser: every map is too new")\n';

  function treeParser(fixture: Fixture): string { return path.join(fixture.tree, "scripts", "required-checks-parse.jq"); }

  function parserRead(sha: string): string {
    return `git show ${sha}:scripts/required-checks-parse.jq`;
  }

  it("parses the map with the target SHA's own parser when the tree's copy predates its shape, and deploys", async () => {
    const fixture = await makeFixture();
    await writeFile(treeParser(fixture), strictParser);
    // The real parser as the target SHA's copy: with the strict tree copy the
    // fallback is the only path through the gate.
    const result = await runDeploy(fixture, { GIT_SHIM_PARSER: parser });

    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    expect(result.stderr).toContain(
      `the map at ${FIXTURE_HASH} parsed with the target SHA's own scripts/required-checks-parse.jq; the tree's copy predates it`,
    );
    const entries = await readLog(fixture.shimLog);
    const reads = gateReads(FIXTURE_HASH);
    expect(gateLog(entries)).toEqual([...reads.slice(0, 3), parserRead(FIXTURE_HASH), ...reads.slice(3)]);
    expect(entries.some((entry) => entry.args[0] === "release:switch")).toBe(true);
  });

  it("refuses, naming the fallback, when the map fails the tree's parser and the target SHA carries no parser", async () => {
    const fixture = await makeFixture();
    await writeFile(treeParser(fixture), strictParser);
    const result = await runDeploy(fixture, { GIT_SHIM_PARSER_RC: "128" });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(`Could not read a valid .github/required-checks.json at ${FIXTURE_HASH}`);
    expect(result.stderr).toContain("the tree's scripts/required-checks-parse.jq exited");
    expect(result.stderr).toContain("the target SHA carries no copy of that file to fall back to (git show exited 128)");
    const entries = await readLog(fixture.shimLog);
    expect(gateLog(entries)).toEqual([...gateReads(FIXTURE_HASH).slice(0, 3), parserRead(FIXTURE_HASH)]);
    expectGateRefused(entries);
  });

  it("refuses when the target SHA's own parser also fails on the map", async () => {
    const fixture = await makeFixture();
    await writeFile(treeParser(fixture), strictParser);
    const broken = path.join(fixture.dir, "broken-parser.jq");
    await writeFile(broken, "this is not a jq program\n");
    const result = await runDeploy(fixture, { GIT_SHIM_PARSER: broken });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(`Could not read a valid .github/required-checks.json at ${FIXTURE_HASH}`);
    expect(result.stderr).toContain("the target SHA's own copy exited");
    const entries = await readLog(fixture.shimLog);
    expect(gateLog(entries)).toEqual([...gateReads(FIXTURE_HASH).slice(0, 3), parserRead(FIXTURE_HASH)]);
    expectGateRefused(entries);
  });

  it("refuses discovery when jq is not installed", async () => {
    const fixture = await makeFixture();
    // Every shim plus only the real binaries the run touches up to the gate:
    // bash and env for the shebangs, readlink for the anchor, cat for the
    // shims' canned output, and mktemp/rm for the ignored-listing capture. No
    // jq anywhere on this PATH.
    const noJqBins = path.join(fixture.dir, "bins-no-jq");
    await mkdir(noJqBins);
    for (const name of ALL_SHIMS) {
      const { envKeys, dispatch } = SHIM_DISPATCH[name]!;
      const file = path.join(noJqBins, name);
      await writeFile(file, shimBody(name, envKeys, dispatch));
      await chmod(file, 0o755);
    }
    for (const [link, target] of [
      ["bash", "/bin/bash"],
      ["env", "/usr/bin/env"],
      ["readlink", "/usr/bin/readlink"],
      ["grep", "/usr/bin/grep"],
      ["cat", "/usr/bin/cat"],
      ["mktemp", "/usr/bin/mktemp"],
      ["rm", "/usr/bin/rm"],
    ] as const) {
      await symlink(target, path.join(noJqBins, link));
    }
    expect(
      spawnSync("sh", ["-c", "command -v jq"], { encoding: "utf8", env: { ...process.env, PATH: noJqBins } }).status,
      "the premise: no jq on the PATH",
    ).not.toBe(0);

    const result = await runDeploy(fixture, { PATH: noJqBins });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("branch-protection read failed");
    const entries = await readLog(fixture.shimLog);
    expect(gateLog(entries)).toEqual(gateReads(FIXTURE_HASH).slice(0, 1));
    expectGateRefused(entries);
  });

  it("lets a rerun's latest attempt decide, wherever the jobs listing puts it", async () => {
    const attempts: GateJob[] = [
      { id: 1001, name: "verify", attempt: 1, status: "completed", conclusion: "failure" },
      { id: 1002, name: "verify", attempt: 2, status: "completed", conclusion: "success" },
    ];
    for (const [label, jobs] of [
      ["oldest first", attempts],
      ["newest first", [...attempts].reverse()],
    ] as const) {
      const fixture = await makeFixture();
      const state = await writeGateState(fixture, "gate-rerun", [
        { id: 100, path: FIXTURE_PINS.verify!, jobs: [...jobs] },
        { id: 200, path: FIXTURE_PINS["deploy-gate"]!, jobs: [{ id: 2001, name: "deploy-gate", status: "completed", conclusion: "success" }] },
      ]);
      const result = await runDeploy(fixture, { GH_SHIM_GATE_SEQUENCE: state });

      expect(result.status, `${label}: ${result.stderr}`).toBe(0);
      const entries = await readLog(fixture.shimLog);
      expect(entries.some((entry) => entry.args[0] === "release:switch"), label).toBe(true);
      await rm(fixture.dir, { recursive: true, force: true });
    }
  });

  it("refuses when a rerun's latest attempt failed after an earlier attempt passed", async () => {
    const fixture = await makeFixture();
    const state = await writeGateState(fixture, "gate-rerun-failed", [
      {
        id: 100,
        path: FIXTURE_PINS.verify!,
        jobs: [
          { id: 1001, name: "verify", attempt: 1, status: "completed", conclusion: "success" },
          { id: 1002, name: "verify", attempt: 2, status: "completed", conclusion: "failure" },
        ],
      },
      { id: 200, path: FIXTURE_PINS["deploy-gate"]!, jobs: [{ id: 2001, name: "deploy-gate", status: "completed", conclusion: "success" }] },
    ]);
    const result = await runDeploy(fixture, { GH_SHIM_GATE_SEQUENCE: state });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("verify");
    expect(result.stderr).toContain("failure");
    expectGateRefused(await readLog(fixture.shimLog));
  });

  it("refuses when two same-named pinned jobs in one attempt split, one failed and one passed", async () => {
    const failed: GateJob = { id: 1001, name: "verify", attempt: 1, status: "completed", conclusion: "failure" };
    const passed: GateJob = { id: 1002, name: "verify", attempt: 1, status: "completed", conclusion: "success" };
    for (const [label, jobs] of [
      ["failed first", [failed, passed]],
      ["passed first", [passed, failed]],
    ] as const) {
      const fixture = await makeFixture();
      const state = await writeGateState(fixture, "gate-tie", [
        { id: 100, path: FIXTURE_PINS.verify!, jobs: [...jobs] },
        { id: 200, path: FIXTURE_PINS["deploy-gate"]!, jobs: [{ id: 2001, name: "deploy-gate", status: "completed", conclusion: "success" }] },
      ]);
      const result = await runDeploy(fixture, { GH_SHIM_GATE_SEQUENCE: state });

      expect(result.status, `${label}: ${result.stderr}`).toBe(1);
      expect(result.stderr, label).toContain("failure");
      expectGateRefused(await readLog(fixture.shimLog), label);
      await rm(fixture.dir, { recursive: true, force: true });
    }
  });

  it("lets the newest run of the pinned workflow decide when it ran more than once on the SHA", async () => {
    for (const [label, older, newer, status] of [
      ["newer run passed", "failure", "success", 0],
      ["newer run failed", "success", "failure", 1],
    ] as const) {
      for (const newestFirst of [true, false]) {
        const fixture = await makeFixture();
        const newerRun: GateRun = {
          id: 150,
          path: FIXTURE_PINS.verify!,
          jobs: [{ id: 1501, name: "verify", status: "completed", conclusion: newer }],
        };
        const olderRun: GateRun = {
          id: 100,
          path: FIXTURE_PINS.verify!,
          jobs: [{ id: 1001, name: "verify", status: "completed", conclusion: older }],
        };
        const state = await writeGateState(fixture, "gate-two-runs", [
          ...(newestFirst ? [newerRun, olderRun] : [olderRun, newerRun]),
          { id: 200, path: FIXTURE_PINS["deploy-gate"]!, jobs: [{ id: 2001, name: "deploy-gate", status: "completed", conclusion: "success" }] },
        ]);
        const result = await runDeploy(fixture, { GH_SHIM_GATE_SEQUENCE: state });

        expect(result.status, `${label}, newest first ${newestFirst}: ${result.stderr}`).toBe(status);
        await rm(fixture.dir, { recursive: true, force: true });
      }
    }
  });

  it("waits as absent while the pinned run exists without the required job, then refuses at the deadline", async () => {
    const fixture = await makeFixture();
    const state = await writeGateState(fixture, "gate-job-absent", [
      { id: 100, path: FIXTURE_PINS.verify!, jobs: [{ id: 1001, name: "verify", status: "completed", conclusion: "success" }] },
      { id: 200, path: FIXTURE_PINS["deploy-gate"]!, jobs: [{ id: 2001, name: "setup", status: "completed", conclusion: "success" }] },
    ]);
    const result = await runDeploy(fixture, { GH_SHIM_GATE_SEQUENCE: state, OVERFLOW_DEPLOY_CI_TIMEOUT: "1" });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("deploy-gate (absent)");
    expectGateRefused(await readLog(fixture.shimLog));
  });

  it("refuses immediately when any poll read fails", async () => {
    for (const match of ["/check-runs", "/actions/runs?", "/jobs"]) {
      const fixture = await makeFixture();
      const result = await runDeploy(fixture, { GH_SHIM_FAIL_MATCH: match });

      expect(result.status, `${match}: ${result.stderr}`).toBe(1);
      expect(result.stderr, match).toContain(FIXTURE_HASH);
      const entries = await readLog(fixture.shimLog);
      expect(entries.some((entry) => entry.cmd === "sleep"), match).toBe(false);
      expectGateRefused(entries, match);
      await rm(fixture.dir, { recursive: true, force: true });
    }
  });

  it("refuses when the required-checks read itself fails", async () => {
    const fixture = await makeFixture();
    const result = await runDeploy(fixture, { GH_SHIM_STATUS: "1" });

    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toContain("could not determine required checks");
    expect(result.stderr).toContain("branch-protection read failed");
    const entries = await readLog(fixture.shimLog);
    expect(entries.filter((entry) => entry.cmd === "gh")).toHaveLength(1);
    expect(entries.some((entry) => entry.cmd === "pnpm" && entry.args[0] === "install")).toBe(false);
  });

  it("refuses fail-closed when the gh binary is missing entirely", async () => {
    const fixture = await makeFixture();
    // A PATH that reaches no gh anywhere: the shims minus gh itself, plus
    // symlinks for the only real binaries the script touches before the gate
    // (bash for spawnSync and the shims' shebangs, readlink for the anchor,
    // and mktemp/rm for the ignored-listing capture).
    // On this host gh also lives in /usr/bin, so dropping that directory is
    // required, not just /usr/local/bin.
    const gatePath = await missingGhPath(fixture);
    // The premise: with exactly this PATH, nothing named gh is reachable.
    expect(
      spawnSync("sh", ["-c", "command -v gh"], { encoding: "utf8", env: { ...process.env, PATH: gatePath } }).status,
    ).not.toBe(0);

    const result = await runDeploy(fixture, { PATH: gatePath });

    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toContain("could not determine required checks");
    const entries = await readLog(fixture.shimLog);
    expect(entries.filter((entry) => entry.cmd === "gh")).toHaveLength(0);
    expectTreeNotMoved(entries);
    const started = entries.filter(
      (entry) =>
        entry.cmd === "pnpm" &&
        ["install", "db:migrate", "build", "release:switch", "release:prune"].includes(entry.args[0]!),
    );
    expect(started).toEqual([]);
    expect(entries.some((entry) => entry.cmd === "systemctl" && entry.args[0] === "restart")).toBe(false);
  });

  it("refuses when main's protection reads but declares no required checks", async () => {
    const fixture = await makeFixture();
    const empty = path.join(fixture.dir, "protection-empty.txt");
    await writeFile(empty, JSON.stringify({ required_status_checks: { contexts: [], checks: [] } }));
    const result = await runDeploy(fixture, { GH_SHIM_PROTECTION_JSON: empty });

    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toContain("could not determine required checks");
    expect(result.stderr).toContain("main publishes no required checks in either source");
    const entries = await readLog(fixture.shimLog);
    expect(entries.filter((entry) => entry.cmd === "gh")).toHaveLength(2);
    expect(entries.some((entry) => entry.cmd === "pnpm" && entry.args[0] === "install")).toBe(false);
  });

  it("deploys from branch rules when classic protection is not found", async () => {
    const fixture = await makeFixture();
    const rules = await writeBranchRules(fixture, ["verify", "deploy-gate"]);
    const result = await runDeploy(fixture, { GH_SHIM_RULES_JSON: rules, GH_SHIM_PROTECTION_404: "1" });
    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    expect(result.stdout).toContain("Webhook upgrade exit status: 0");
    expect(result.stderr).not.toContain("HTTP 404");
  });

  it("unions overlapping protection and branch rules, listing a pending check only once", async () => {
    const fixture = await makeFixture();
    await writeFile(fixture.protectionJson, JSON.stringify({ required_status_checks: { contexts: ["deploy-gate", ""] } }));
    const rules = await writeBranchRules(fixture, ["verify", "deploy-gate", "verify", ""]);
    const pending = await writeCheckRuns(fixture, "gate-union-pending", [["verify", "in_progress"], ["deploy-gate", "in_progress"]]);
    const refused = await runDeploy(fixture, {
      GH_SHIM_RULES_JSON: rules, GH_SHIM_GATE_SEQUENCE: pending, OVERFLOW_DEPLOY_CI_TIMEOUT: "0",
    });

    expect(refused.status, refused.stderr).toBe(1);
    const pendingLine = refused.stderr.split("\n").find((line) => line.startsWith("Required checks still pending"));
    expect(pendingLine!.match(/deploy-gate \(in_progress\)/g)).toHaveLength(1);
    expect(pendingLine!.match(/verify \(in_progress\)/g)).toHaveLength(1);
    expectGateRefused(await readLog(fixture.shimLog));

    const result = await runDeploy(fixture, { GH_SHIM_RULES_JSON: rules });
    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
  });

  it("refuses when the branch rules read fails for a reason other than not-found", async () => {
    const fixture = await makeFixture();
    const result = await runDeploy(fixture, { GH_SHIM_RULES_ERROR: "1" });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("could not determine required checks for main");
    expect(result.stderr).toContain("rules read failed");
    const entries = await readLog(fixture.shimLog);
    expect(entries.filter((entry) => entry.cmd === "gh")).toHaveLength(2);
    expectGateRefused(entries);
  });

  describe.each(["script", "manual"])("%s discovery failures", (target) => {
    it.each(["protection-http500", "rules-http500", "protection-jq404", "rules-jq404", "malformed-rules", "protection-whitespace", "rules-whitespace"])(
      "refuses %s without shrinking the required set", async (failure) => {
        await expectDiscoveryRefusal(target, failure);
      },
    );
    it.each(["protection-empty", "rules-empty"])("keeps %s on the empty-union refusal", async (failure) => {
      await expectDiscoveryRefusal(target, failure);
    });
  });

  it("skips the entire gate under OVERFLOW_DEPLOY_CI_GATE=skip, with a loud warning", async () => {
    const fixture = await makeFixture();
    const result = await runDeploy(fixture, { OVERFLOW_DEPLOY_CI_GATE: "skip" });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("OVERFLOW_DEPLOY_CI_GATE=skip");
    expect(result.stderr).toContain(`skipping the required-checks gate for ${FIXTURE_HASH}`);
    expect(result.stderr).toContain("CI is NOT verified");
    const entries = await readLog(fixture.shimLog);
    expect(entries.some((entry) => entry.cmd === "gh")).toBe(false);
    expect(entries.some((entry) => entry.cmd === "pnpm" && entry.args[0] === "release:switch")).toBe(true);
  });

  it("refuses on any other OVERFLOW_DEPLOY_CI_GATE value, naming the accepted one", async () => {
    const fixture = await makeFixture();
    const result = await runDeploy(fixture, { OVERFLOW_DEPLOY_CI_GATE: "Skip" });

    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toContain("OVERFLOW_DEPLOY_CI_GATE");
    expect(result.stderr).toContain("skip");
    const entries = await readLog(fixture.shimLog);
    expectTreeNotMoved(entries);
    expect(entries.some((entry) => entry.cmd === "gh")).toBe(false);
    expect(entries.some((entry) => entry.cmd === "pnpm" && entry.args[0] === "install")).toBe(false);
  });

  it.each([
    "https://gitlab.com/overflow-fixture/overflow-fixture.git",
    "https://github.com/a/b\nc/d.git",
  ])("refuses when remote.origin.url does not parse to an owner/repo pair: %s", async (remoteUrl) => {
    const fixture = await makeFixture();
    const result = await runDeploy(fixture, { GIT_SHIM_REMOTE_URL: remoteUrl });

    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toContain("remote.origin.url");
    const entries = await readLog(fixture.shimLog);
    expectTreeNotMoved(entries);
    expect(entries.some((entry) => entry.cmd === "gh")).toBe(false);
    expect(entries.some((entry) => entry.cmd === "pnpm" && entry.args[0] === "install")).toBe(false);
  });

  /**
   * The tree-cleanliness gate's refusals are pre-mutation: nothing after the
   * gate — fast-forward, install, migrate, prepare, build, switch, restart,
   * upgrade, prune — may start, and the CI gate must not run either, since a
   * dirty tree fails fast without waiting on GitHub.
   */
  function expectNoDeployStepRan(entries: ShimLogEntry[], label: string): void {
    expectTreeNotMoved(entries, label);
    const started = entries.filter(
      (entry) =>
        entry.cmd === "pnpm" &&
        ["install", "db:migrate", "build", "release:switch", "release:prune"].includes(entry.args[0]!),
    );
    expect(started, label).toEqual([]);
    expect(entries.some((entry) => entry.cmd === "node" && entry.args[1] === "scripts/release.ts"), label).toBe(false);
    expect(entries.some((entry) => entry.cmd === "systemctl"), label).toBe(false);
    expect(entries.some((entry) => entry.args.includes("webhooks:upgrade")), label).toBe(false);
    expect(entries.some((entry) => entry.cmd === "gh"), label).toBe(false);
  }

  it("refuses before the CI gate when the tree deviates from HEAD, for every dirt class", async () => {
    for (const [label, dirt] of [
      ["staged", "M  src/x.ts\n"],
      ["modified", " M src/x.ts\n"],
      ["untracked", "?? scratch.txt\n"],
    ] as const) {
      const fixture = await makeFixture();
      const result = await runDeploy(fixture, { GIT_SHIM_STATUS: dirt });

      expect(result.status, `${label}: ${result.stderr}`).toBe(1);
      expect(result.stderr).toContain(
        `The working tree in ${fixture.tree} deviates from HEAD; fast-forwarding it to ${FIXTURE_HASH} would not make it that commit.`,
      );
      expect(result.stderr).toContain("refusing to build one from a tree that is not that commit");
      expect(result.stdout, label).toContain(dirt.trimEnd());
      expectNoDeployStepRan(await readLog(fixture.shimLog), label);
    }
  });

  it("refuses fail-closed when the working-tree state itself cannot be read", async () => {
    const fixture = await makeFixture();
    const result = await runDeploy(fixture, { GIT_SHIM_STATUS_RC: "1" });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(`Could not read the working-tree state in ${fixture.tree}`);
    expect(result.stderr).toContain("refusing to build a release whose source identity cannot be attested");
    expectNoDeployStepRan(await readLog(fixture.shimLog), "unreadable status");
  });

  /** The shim's GIT_SHIM_IGNORED value for these entries: each NUL-terminated, as -z prints them. */
  function ignoredListing(entries: readonly string[]): string {
    return entries.map((entry) => `${entry}\\0`).join("");
  }

  function expectIgnoredRefusal(stderr: string, tree: string, label: string): void {
    expect(stderr, label).toContain(`The tree in ${tree} holds the ignored untracked files above`);
    expect(stderr, label).toContain("ignored untracked files that git status does not show");
    expect(stderr, label).toContain(`a release named for ${FIXTURE_HASH}, a commit that does not contain them`);
    expect(stderr, label).toContain("HEAD, the index and the working tree are untouched; only the fetched refs moved");
    expect(stderr, label).toContain("Remove them, then re-run the deploy");
  }

  it("refuses before the CI gate when an ignored untracked entry lies outside the operational allowlist", async () => {
    // One fixture for every case; each run starts from an empty log.
    const fixture = await makeFixture();
    for (const offender of NEAR_MISS_IGNORED) {
      await writeFile(fixture.shimLog, "");
      const result = await runDeploy(fixture, { GIT_SHIM_IGNORED: ignoredListing([...OPERATIONAL_IGNORED, offender]) });

      expect(result.status, `${offender}: ${result.stderr}`).toBe(1);
      expectIgnoredRefusal(result.stderr, fixture.tree, offender);
      // Only the offender is listed: the operational entries beside it pass.
      expect(listedOffenders(result.stderr), offender).toEqual([offender]);
      expectNoDeployStepRan(await readLog(fixture.shimLog), offender);
    }
  });

  it("deploys when every ignored untracked entry is operational", async () => {
    const fixture = await makeFixture();
    const result = await runDeploy(fixture, { GIT_SHIM_IGNORED: ignoredListing(OPERATIONAL_IGNORED) });

    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    const entries = await readLog(fixture.shimLog);
    expect(entries.some((entry) => entry.cmd === "git" && entry.args[0] === "merge")).toBe(true);
  });

  it("reads the listing NUL-delimited, so a name containing a newline is judged whole", async () => {
    // Split on newlines, this one name would read as two allowlisted entries.
    const fixture = await makeFixture();
    const result = await runDeploy(fixture, { GIT_SHIM_IGNORED: ignoredListing(["next-env.d.ts\\nnode_modules/"]) });

    expect(result.status, result.stderr).toBe(1);
    expectIgnoredRefusal(result.stderr, fixture.tree, "newline name");
    expectNoDeployStepRan(await readLog(fixture.shimLog), "newline name");
  });

  it("refuses fail-closed when the ignored untracked files cannot be listed, even after partial output", async () => {
    for (const [label, listing] of [
      ["no output", ""],
      ["partial output", ignoredListing(["node_modules/"])],
    ] as const) {
      const fixture = await makeFixture();
      const result = await runDeploy(fixture, { GIT_SHIM_IGNORED: listing, GIT_SHIM_IGNORED_RC: "128" });

      expect(result.status, `${label}: ${result.stderr}`).toBe(1);
      expect(result.stderr, label).toContain(
        `Could not list the ignored untracked files in ${fixture.tree} (git ls-files exited 128)`,
      );
      expect(result.stderr, label).toContain("refusing to build a release whose source identity cannot be attested");
      expect(result.stderr, label).toContain(
        "HEAD, the index and the working tree are untouched; only the fetched refs moved",
      );
      expectNoDeployStepRan(await readLog(fixture.shimLog), label);
      await rm(fixture.dir, { recursive: true, force: true });
    }
  });

  it("refuses as undetermined, not as a non-ancestor, when the ancestry check itself errors", async () => {
    // merge-base --is-ancestor answers "no" with exit 1; anything else is git
    // failing to answer (128 for an unreadable object or repository), which
    // must not be reported as a verdict about the tree's history.
    const fixture = await makeFixture();
    const result = await runDeploy(fixture, { GIT_SHIM_ANCESTOR_RC: "128" });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(
      `Could not determine whether HEAD in ${fixture.tree} is an ancestor of the fetched main (${FIXTURE_HASH}): git merge-base exited 128`,
    );
    expect(result.stderr).not.toContain("is not an ancestor");
    expect(result.stderr).toContain("HEAD, the index and the working tree are untouched; only the fetched refs moved");
    expect((await readLog(fixture.shimLog)).map(describeEntry)).toEqual([
      `flock -w 900 9`,
      `git fetch origin main`,
      `git rev-parse --verify FETCH_HEAD^{commit}`,
      `git merge-base --is-ancestor HEAD ${FIXTURE_HASH}`,
    ]);
  });

  it("refuses before either gate when HEAD cannot fast-forward to the fetched commit", async () => {
    const fixture = await makeFixture();
    const result = await runDeploy(fixture, { GIT_SHIM_ANCESTOR_RC: "1" });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(`HEAD in ${fixture.tree} is not an ancestor of the fetched main (${FIXTURE_HASH})`);
    expect(result.stderr).toContain("HEAD, the index and the working tree are untouched; only the fetched refs moved");
    expect((await readLog(fixture.shimLog)).map(describeEntry)).toEqual([
      `flock -w 900 9`,
      `git fetch origin main`,
      `git rev-parse --verify FETCH_HEAD^{commit}`,
      `git merge-base --is-ancestor HEAD ${FIXTURE_HASH}`,
    ]);
  });

  it("records the exact source SHA in the release's REVISION, surviving the build's clean step, and prints it to the deploy record", async () => {
    // The shim's build branch wipes the release directory the way Next's
    // clean step does (everything outside cache|dev|lock|trace), so this is a
    // wipe-survival assertion: a record written before the build is deleted
    // before this reads it.
    const fixture = await makeFixture();
    const fullSha = "0123456789abcdef0123456789abcdef01234567";
    const result = await runDeploy(fixture, { GIT_SHIM_HASH_FULL: fullSha });

    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    const entries = await readLog(fixture.shimLog);
    const release = entries.find((entry) => entry.cmd === "node" && entry.args[0] === "scripts/release.ts")!.args[3]!;
    await expect(readFile(path.join(fixture.tree, release, "REVISION"), "utf8")).resolves.toBe(`${fullSha}\n`);
    expect(result.stdout).toContain(`Source revision: ${fullSha}`);
  });

  it("skips install, migrate and build when the fetched commit is the one already serving", async () => {
    const fixture = await makeFixture();
    await writeFile(path.join(fixture.prevDir, "REVISION"), `${FIXTURE_HASH}\n`);
    const result = await runDeploy(fixture);

    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    expect(result.stdout).toContain(`Already serving ${realpathSync(fixture.prevDir)} (${FIXTURE_HASH})`);
    // Nothing after the fast-forward runs: the log is exactly the fence, the
    // fetch, the SHA resolution, the ancestry check, the cleanliness read, the
    // gate's reads and the fast-forward itself.
    const entries = await readLog(fixture.shimLog);
    expect(entries.map(describeEntry)).toEqual([
      `flock -w 900 9`,
      `git fetch origin main`,
      `git rev-parse --verify FETCH_HEAD^{commit}`,
      `git merge-base --is-ancestor HEAD ${FIXTURE_HASH}`,
      `git status --porcelain=v1 -uall`,
      IGNORED_LISTING,
      `git config --get remote.origin.url`,
      ...gateReads(FIXTURE_HASH),
      `git merge --ff-only ${FIXTURE_HASH}`,
      `git rev-parse HEAD`,
    ]);
    const grammarNames = (await readdir(fixture.tree)).filter((name) => RELEASE_GRAMMAR.test(name));
    expect(grammarNames.sort()).toEqual(
      [
        ".next-release-20260801T000000Z-def5678",
        ".next-release-20260906T000000Z-abc1234",
        ".next-release-20260907T000000Z-def5678",
        ".next-release-20260908T000000Z-abc1234",
      ].sort(),
    );
  });

  it.each([["a different commit", "0000000000000000000000000000000000000000\n"], ["no REVISION at all", undefined]])(
    "proceeds with the full deploy when the serving release records %s",
    async (_name, revision) => {
      const fixture = await makeFixture();
      if (revision) await writeFile(path.join(fixture.prevDir, "REVISION"), revision);
      const result = await runDeploy(fixture);

      expect(result.status, result.stderr).toBe(0);
      const entries = await readLog(fixture.shimLog);
      for (const verb of ["install", "build"]) expect(entries.some((entry) => entry.cmd === "pnpm" && entry.args[0] === verb)).toBe(true);
    },
  );

  it("does not skip on a dangling anchor, and the run still refuses the unusable serving state downstream", async () => {
    const fixture = await makeFixture();
    await rm(path.join(fixture.tree, ".next"));
    await symlink(".next-release-20260101T000000Z-dead1234", path.join(fixture.tree, ".next"));
    const result = await runDeploy(fixture);

    // No skip: the install started. The run then refuses at the pre-existing
    // test -d on the dangling anchor's cache.
    expect(result.status, result.stdout).toBe(1);
    expect(result.stdout).not.toContain("Already serving");
    const entries = await readLog(fixture.shimLog);
    expect(entries.some((entry) => entry.cmd === "pnpm" && entry.args[0] === "install")).toBe(true);
  });

  it("matches real git: silent on a production-shaped ignored tree, loud once a tracked file changes", async () => {
    const repo = await tempDirectories.createAsync(path.join(tmpdir(), "overflow-deploy-revision-git-"));
    try {
      const git = (...args: string[]): string => {
        const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
        expect(result.status, result.stderr).toBe(0);
        return result.stdout;
      };
      const status = (): string =>
        spawnSync("git", ["status", "--porcelain=v1", "-uall"], { cwd: repo, encoding: "utf8" }).stdout;
      git("init");
      // The repo's .gitignore is tracked, so the fixture commits its copy:
      // the clean assertion below must read as the command's real semantics
      // (ignored operational state is silent), not as the ignore file's own
      // untracked status — the file unignores itself.
      await writeFile(path.join(repo, ".gitignore"), await readFile(repoGitignore, "utf8"));
      git("add", ".gitignore");
      git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "gitignore");
      const releaseDir = ".next-release-20260908T000000Z-abc1234";
      await mkdir(path.join(repo, releaseDir, "cache"), { recursive: true });
      await writeFile(path.join(repo, releaseDir, "BUILD_ID"), releaseDir);
      await symlink(releaseDir, path.join(repo, ".next"));
      await mkdir(path.join(repo, "node_modules", "x"), { recursive: true });
      await writeFile(path.join(repo, "node_modules", "x", "y"), "y");
      await writeFile(path.join(repo, "next-env.d.ts"), "regenerated\n");
      await writeFile(path.join(repo, `${releaseDir}.tsconfig.json`), "{}\n");
      await mkdir(path.join(repo, ".next-release-notes"));
      await writeFile(path.join(repo, ".next-release-notes", "note.txt"), "note\n");
      expect(status()).toBe("");
      // Invisible to status, yet all present: the ignored-files gate's listing
      // yields each in exactly the shape its allowlist names.
      const ignored = git("ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory")
        .split("\0")
        .filter((entry) => entry !== "");
      expect(ignored.sort()).toEqual(
        [".next", `${releaseDir}/`, `${releaseDir}.tsconfig.json`, ".next-release-notes/", "next-env.d.ts", "node_modules/"].sort(),
      );
      for (const entry of ignored) expect(OPERATIONAL_IGNORED, entry).toContain(entry);

      // README.md is a path the ignore file names back, as every tracked file
      // in the repo must be, so the mutation is the natural tracked shape.
      await writeFile(path.join(repo, "README.md"), "one\n");
      git("add", "README.md");
      git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "readme");
      await writeFile(path.join(repo, "README.md"), "two\n");
      expect(status()).not.toBe("");
    } finally {
      await tempDirectories.disposeAsync(repo);
    }
  });

  it("places both gates between the fetch and the fast-forward, and writes REVISION from the full SHA", async () => {
    const source = await readFile(script, "utf8");
    expect(source).toContain("git status --porcelain=v1 -uall");
    expect(source).toContain("printf '%s\\n' \"$full_sha\" > \"$release/REVISION\"");
    // A refused gate must leave the tree where it was, so nothing moves HEAD
    // before the last gate: fetch (which only writes refs), resolve, check the
    // fast-forward is possible, both gates, and only then the fast-forward.
    expect(source).not.toMatch(/git pull/);
    const atAnchor = source.indexOf("expected_serving=$(readlink -f");
    const atFetch = source.indexOf("git fetch origin main");
    const atSha = source.indexOf("full_sha=$(git rev-parse --verify 'FETCH_HEAD^{commit}')");
    const atAncestry = source.indexOf('git merge-base --is-ancestor HEAD "$full_sha"');
    const atGate = source.indexOf("git status --porcelain=v1 -uall");
    const atIgnoredGate = source.indexOf(
      "git ls-files -z --others --ignored --exclude-standard --directory --no-empty-directory",
    );
    const atCiGate = source.indexOf('case "${OVERFLOW_DEPLOY_CI_GATE:-}"');
    const atMerge = source.indexOf('git merge --ff-only "$full_sha"');
    const atEsac = source.lastIndexOf("esac", atMerge);
    const atSkip = source.indexOf("Already serving");
    expect(atAnchor, "the anchor present").toBeGreaterThanOrEqual(0);
    expect(atFetch, "the fetch after the anchor").toBeGreaterThan(atAnchor);
    expect(atSha, "full_sha from the fetched commit, after the fetch").toBeGreaterThan(atFetch);
    expect(atAncestry, "the ancestry check after full_sha").toBeGreaterThan(atSha);
    expect(atGate, "the cleanliness gate after the ancestry check").toBeGreaterThan(atAncestry);
    expect(atIgnoredGate, "the ignored-files gate after the cleanliness gate").toBeGreaterThan(atGate);
    expect(atCiGate, "the CI gate after the ignored-files gate").toBeGreaterThan(atIgnoredGate);
    expect(atEsac, "the CI gate's esac after its case").toBeGreaterThan(atCiGate);
    expect(atMerge, "the fast-forward after the CI gate").toBeGreaterThan(atEsac);
    expect(atSkip, "the redundant-deploy skip after the fast-forward").toBeGreaterThan(atMerge);
    // The record must be written after the build — the build's clean step
    // wipes the release directory (everything outside cache|dev|lock|trace) —
    // and after the webhook upgrade's status test: it attests a fully
    // deployed release, so a run that failed after the switch leaves no
    // record and its retry re-runs everything.
    const atRevision = source.indexOf("printf '%s\\n' \"$full_sha\" > \"$release/REVISION\"");
    const atUpgradeGate = source.indexOf('test "$upgrade_status" -eq 0 || exit "$upgrade_status"');
    expect(atRevision, "the REVISION write present").toBeGreaterThan(-1);
    expect(atUpgradeGate, "the upgrade-status test present").toBeGreaterThan(-1);
    expect(atRevision, "the REVISION write after the upgrade-status test").toBeGreaterThan(atUpgradeGate);
  });

  it("places the redundant-deploy skip after the CI-gate case and before the install", async () => {
    const source = await readFile(script, "utf8");
    expect(source).toContain('if [ "$(cat "$serving_release/REVISION")" = "$full_sha" ]; then');
    expect(source).toContain('[ -f "$serving_release/REVISION" ]');
    expect(source).toContain("Already serving");
    // After the required-checks gate, so the gate's refusal semantics are
    // untouched; before the install, so a skip mutates nothing. The esac that
    // matters is the CI-gate's own closing line, found searching back from
    // the install so the skip block's own text cannot confuse the pin.
    const atInstall = source.indexOf("pnpm_config_package_import_method=copy pnpm install");
    const atEsac = source.lastIndexOf("esac", atInstall);
    const atSkip = source.indexOf("Already serving");
    expect(atEsac, "the CI-gate esac present").toBeGreaterThan(-1);
    expect(atSkip, "the skip after the CI-gate case").toBeGreaterThan(atEsac);
    expect(atInstall, "the install after the skip").toBeGreaterThan(atSkip);
  });

  type NodeRefusal = [string, (f: Fixture, found: string) => Promise<{ env?: Record<string, string>; omitShims?: string[] }>, (f: Fixture, found: string) => string[], string[]];
  const nodeBin = (f: Fixture) => path.join(f.bins, "node");
  // Each row names what its own refusal prints and what a neighbouring branch's would print instead.
  it.each<NodeRefusal>([
    ["a different Node", async (_f, found) => ({ env: { NODE_SHIM_VERSION: `v${found}` } }), (f, found) => [f.nodeVersion, found, nodeBin(f)], ["--version"]],
    ["a Node whose --version fails", async () => ({ env: { NODE_SHIM_VERSION_RC: "1" } }), (f) => [nodeBin(f), "--version"], ["engines.node"]],
    ["no engines.node", async (f) => { await writeFile(path.join(f.tree, "package.json"), "{}"); return {}; }, () => ["package.json"], ["--version"]],
    ["no Node on PATH", async (f) => ({ env: { PATH: await pathWithoutNode(f) }, omitShims: ["node"] }), () => ["not on PATH"], ["--version", "engines.node"]],
    ["a Node whose version only starts with engines.node", async (f) => ({ env: { NODE_SHIM_VERSION: `v${f.nodeVersion}0` } }), (f) => [`v${f.nodeVersion}0`], ["--version"]],
  ])("refuses before the install when the shell resolves %s, running nothing after the guard", async (_name, setup, mentions, absent) => {
    const fixture = await makeFixture();
    const found = fixture.nodeVersion.replace(/\d+$/, (patch) => String(Number(patch) + 1));
    const { env, omitShims } = await setup(fixture, found);
    const result = await runDeploy(fixture, env, { omitShims });

    expect(result.status, result.stdout).toBe(1);
    for (const mention of mentions(fixture, found)) expect(result.stderr).toContain(mention);
    for (const other of absent) expect(result.stderr).not.toContain(other);
    const entries = await readLog(fixture.shimLog);
    expect(entries.filter((entry) => ["pnpm", "systemctl"].includes(entry.cmd))).toEqual([]);
    expect(entries.filter((entry) => entry.cmd === "node" && entry.args[0] !== "--version")).toEqual([]);
  });

  it.each<[string, (other: string, f: Fixture) => string]>([
    ["PATH", (other, f) => `PATH=${other}:${f.bins}:/usr/bin:/bin`],
    ["checked_path", (other, f) => `checked_path=${other}:${f.bins}:/usr/bin:/bin`],
    ["the script's own variable names", (other) => ["tree", "unit", "url", "log_dir", "full_sha", "expected_serving", "release_name_re"].map((name) => `${name}=${other}`).join("\n")],
  ])("keeps its own values when the environment file assigns %s", async (_name, assigned) => {
    const fixture = await makeFixture();
    const found = fixture.nodeVersion.replace(/\d+$/, (patch) => String(Number(patch) + 1));
    const other = path.join(fixture.dir, "other-bins");
    await mkdir(other);
    for (const name of ["node", "pnpm"]) {
      await writeFile(path.join(other, name), shimBody(`other-${name}`, [], `printf 'v${found}\\n'`), { mode: 0o755 });
    }
    await writeFile(fixture.envFile, `${assigned(other, fixture)}\nOVERFLOW_FIXTURE_ENV_MARKER=loaded\n`);

    const result = await runDeploy(fixture);

    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    const entries = await readLog(fixture.shimLog);
    expect(entries.filter((entry) => entry.cmd.startsWith("other-"))).toEqual([]);
    const step = (arg: string) => entries.findIndex((entry) => entry.args.includes(arg));
    for (const arg of ["scripts/deploy-migration-status.ts", "db:migrate", "build", "webhooks:upgrade", "scripts/release.ts", "release:switch", "release:prune"]) {
      expect(entries[step(arg)]?.env.OVERFLOW_FIXTURE_ENV_MARKER, arg).toBe("loaded");
    }
    expect(step("db:migrate")).toBeGreaterThan(step("scripts/deploy-migration-status.ts"));
    expect(entries[step("scripts/release.ts")]?.args[2]).toBe(fixture.tree);
    expect(entries[step("release:switch")]?.args.slice(1)).toEqual([fixture.tree, expect.any(String), "--expect-current", realpathSync(fixture.prevDir)]);
    expect(entries.map(describeEntry)).toContain(`systemctl restart ${fixture.unit}`);
    expect(entries.some((entry) => entry.cmd === "curl" && entry.args.at(-1) === fixture.url)).toBe(true);
    expect(await readdir(fixture.logDir)).toEqual([expect.stringMatching(/^webhook-upgrade-.*\.jsonl$/)]);
    expect(result.stdout).toContain(`Source revision: ${FIXTURE_HASH}`);
    const release = entries[step("release:switch")]!.args[2]!;
    expect(await readFile(path.join(fixture.tree, release, "REVISION"), "utf8")).toBe(`${FIXTURE_HASH}\n`);
  });
});

describe("deploy-revision.sh pending-migration gate", () => {
  const unmarkedMigration = "052_unmarked.sql";
  const markedMigration = "053_mixed_version_review.sql";
  let directory: string;

  beforeAll(async () => {
    directory = await tempDirectories.createAsync(path.join(tmpdir(), "overflow-1055-deploy-fixtures-"));
    for (const { name, contents } of migrationCompatibilityFixtures) {
      await writeFile(path.join(directory, name), contents);
    }
  });

  afterAll(async () => {
    if (directory) await tempDirectories.disposeAsync(directory);
  });

  async function fixtureStatus(name: string): Promise<string> {
    const tree = await readMigrationTree(directory);
    return pendingMigrationLines(new Map([[name, tree.get(name)!]]), new Set()).join("\n") + "\n";
  }

  type GateRow = [string, () => Promise<string> | string, Record<string, string>, number, string[], string[], boolean];
  const dropColumn = () => fixtureStatus("001_drop_column.sql");
  const dropColumnLine = "001_drop_column.sql\treview\tdrop column";
  // Each row: the listing and deploy env, then the status, stdout and stderr texts, and whether db:migrate ran.
  it.each<GateRow>([
    ["refuses a shape-classified review with a third column before applying migrations", dropColumn, {}, 1, [dropColumnLine], ["001_drop_column.sql"], false],
    ["applies a shape-classified review with a third column after acknowledgment", dropColumn, { OVERFLOW_DEPLOY_MIGRATION_ACK: "1" }, 0, [dropColumnLine], [], true],
    ["applies a safe-marker verdict with a third column without acknowledgment", () => fixtureStatus("015_safe_marker.sql"), {}, 0, ["015_safe_marker.sql\t-\toverflow: mixed-version safe:"], [], true],
    ["refuses a pending marked migration without acknowledgment, before migrate", () => `${markedMigration}\treview\n`, {}, 1, [], [markedMigration, "OVERFLOW_DEPLOY_MIGRATION_ACK=1"], false],
    ["lists a pending unmarked migration and proceeds to migrate", () => `${unmarkedMigration}\t-\n`, {}, 0, ["Pending migrations this deploy would apply:", `${unmarkedMigration}\t-`], [], true],
    ["proceeds with a marked migration when acknowledgment is exactly 1", () => `${markedMigration}\treview\n`, { OVERFLOW_DEPLOY_MIGRATION_ACK: "1" }, 0, [`${markedMigration}\treview`], [], true],
    ["rejects an unsupported acknowledgment even when pending migrations are unmarked", () => `${unmarkedMigration}\t-\n`, { OVERFLOW_DEPLOY_MIGRATION_ACK: "0" }, 1, [], ["OVERFLOW_DEPLOY_MIGRATION_ACK=0", "not a supported value"], false],
  ])("%s", async (_name, listing, env, status, stdout, stderr, migrates) => {
    const fixture = await makeFixture();
    const result = await runDeploy(fixture, { ...env, OVERFLOW_DEPLOY_MIGRATION_STATUS_TEST_OUTPUT: await listing() });
    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(status);
    for (const text of stdout) expect(result.stdout).toContain(text);
    for (const text of stderr) expect(result.stderr).toContain(text);
    const migrate = (await readLog(fixture.shimLog)).find((entry) => entry.cmd === "pnpm" && entry.args[0] === "db:migrate");
    expect(migrate !== undefined).toBe(migrates);
    expect(migrate?.env.OVERFLOW_DEPLOY_MIGRATION_ACK || undefined).toBe(migrates ? env.OVERFLOW_DEPLOY_MIGRATION_ACK : undefined);
  });

  it("completes when readiness is 503 until restart and probes only after switch and restart", async () => {
    const fixture = await makeFixture();
    const restarted = path.join(fixture.dir, "restarted");
    await writeFile(path.join(fixture.bins, "systemctl"), shimBody("systemctl", [], `
if [ "$1" = restart ]; then touch "${restarted}"; fi
exit 0
`));
    await writeFile(path.join(fixture.bins, "curl"), shimBody("curl", [], `
if [ ! -f "${restarted}" ]; then printf '503\\n'; exit 22; fi
printf '200\\n'
`));
    await chmod(path.join(fixture.bins, "systemctl"), 0o755);
    await chmod(path.join(fixture.bins, "curl"), 0o755);
    const readinessUrl = "http://127.0.0.1:39999/api/readiness";
    const result = await runDeploy(fixture, {
      OVERFLOW_DEPLOY_URL: readinessUrl,
      OVERFLOW_DEPLOY_MIGRATION_STATUS_TEST_OUTPUT: await fixtureStatus("001_drop_column.sql"),
      OVERFLOW_DEPLOY_MIGRATION_ACK: "1",
    }, { omitShims: ["systemctl", "curl"] });
    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    const entries = await readLog(fixture.shimLog);
    const switchAt = entries.findIndex((entry) => entry.cmd === "pnpm" && entry.args[0] === "release:switch");
    const restartAt = entries.findIndex((entry) => entry.cmd === "systemctl" && entry.args[0] === "restart");
    const readiness = entries.filter((entry) => entry.cmd === "curl" && entry.args.at(-1) === readinessUrl);
    expect(switchAt).toBeGreaterThan(-1);
    expect(restartAt).toBeGreaterThan(switchAt);
    expect(readiness).toHaveLength(1);
    for (const probe of readiness) expect(entries.indexOf(probe)).toBeGreaterThan(restartAt);
  });

  it("refuses when the migration-status script exits nonzero, before migrate", async () => {
    const fixture = await makeFixture();
    const result = await runDeploy(fixture, {
      OVERFLOW_DEPLOY_MIGRATION_STATUS_TEST_OUTPUT: `${unmarkedMigration}\t-\n`,
      OVERFLOW_DEPLOY_MIGRATION_STATUS_TEST_EXIT: "2",
    });

    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(1);
    expect(result.stderr).toContain("Could not list the pending migrations");
    expect(result.stderr).toContain("node scripts/deploy-migration-status.ts failed");
    const entries = await readLog(fixture.shimLog);
    expect(entries.some((entry) => entry.cmd === "pnpm" && entry.args[0] === "db:migrate")).toBe(false);
  });
});

// Real git reveals mutation before refusal, which the always-successful shims cannot see.
// Clone before advancing the local origin; only the deploy fetch can update its stale refs.
// Clone-local insteadOf and isolated git config keep fetches local and behavior deterministic.
const HERMETIC_GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
/** The one tracked source file makeGitFixture commits under src/. */
const SOURCE_PATH = "src/app/page.tsx";

async function makeGitFixture(): Promise<{ fixture: Fixture; behind: string; tip: string; git: (...args: string[]) => string }> {
  const fixture = await makeFixture();
  const origin = path.join(fixture.dir, "origin");
  const run = (cwd: string, args: string[]): string => {
    const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, ...HERMETIC_GIT_ENV },
    });
    expect(result.status, `git ${args.join(" ")}: ${result.stderr}`).toBe(0);
    return result.stdout.trim();
  };
  await mkdir(origin);
  run(origin, ["init", "-q", "-b", "main"]);
  await writeFile(path.join(origin, ".gitignore"), "/.next\n/.next-release-*\n");
  await writeFile(path.join(origin, "app.txt"), "stable\n");
  // Tracked source under src/app/, as production's tree has: without it git
  // reports an ignored path planted there as src/ itself, beside the path.
  await mkdir(path.join(origin, "src", "app"), { recursive: true });
  await writeFile(path.join(origin, SOURCE_PATH), "export default function Page() { return null; }\n");
  // The gate reads the pin map from the deployed commit itself.
  await mkdir(path.join(origin, ".github"));
  await writeFile(path.join(origin, MAP_PATH), await readFile(fixture.requiredChecks, "utf8"));
  // The post-fast-forward half executes the merged tree's own copy of the
  // deploy script, so the origin base commit carries the repository's current
  // bytes at that path: the exec target must exist in the fixture tree. The
  // gate parses the pin map with the tree's own copy of the parser beside it,
  // so that path is carried the same way.
  await mkdir(path.join(origin, "scripts"));
  await writeFile(path.join(origin, "scripts", "deploy-revision.sh"), await readFile(script, "utf8"));
  await writeFile(path.join(origin, "scripts", "required-checks-parse.jq"), await readFile(parser, "utf8"));
  await writeFile(path.join(origin, "scripts", "systemd-env-file.sh"), await readFile(envReader, "utf8"));
  // The deploy's Node guard reads the deployed commit's package.json.
  await cp(path.join(fixture.tree, "package.json"), path.join(origin, "package.json"));
  run(origin, ["add", ".gitignore", "app.txt", "package.json", SOURCE_PATH, MAP_PATH, "scripts/deploy-revision.sh", "scripts/required-checks-parse.jq", "scripts/systemd-env-file.sh"]);
  run(origin, ["commit", "-q", "-m", "base"]);
  const behind = run(origin, ["rev-parse", "HEAD"]);
  const git = (...args: string[]): string => run(fixture.tree, args);
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", FIXTURE_REMOTE_URL);
  git("config", `url.${origin}.insteadOf`, FIXTURE_REMOTE_URL);
  git("fetch", "-q", "origin", "main");
  // The base commit carries the deploy script and the parser, so the
  // checkout materializes the tree's own copies from git; makeFixture's
  // untracked placeholders would collide with them.
  await rm(path.join(fixture.tree, "scripts", "deploy-revision.sh"));
  await rm(path.join(fixture.tree, "scripts", "required-checks-parse.jq"));
  await rm(path.join(fixture.tree, "scripts", "systemd-env-file.sh"));
  await rm(path.join(fixture.tree, "package.json"));
  git("checkout", "-q", "-B", "main", behind);
  for (const n of [1, 2, 3]) {
    await writeFile(path.join(origin, "incoming.txt"), `${n}\n`);
    run(origin, ["add", "incoming.txt"]);
    run(origin, ["commit", "-q", "-m", `incoming ${n}`]);
  }
  const tip = run(origin, ["rev-parse", "HEAD"]);
  expect(git("status", "--porcelain=v1", "-uall"), "the fixture tree starts clean").toBe("");
  for (const ref of ["FETCH_HEAD", "origin/main"]) {
    expect(git("rev-parse", ref), `${ref} starts at the base, not the tip`).toBe(behind);
  }
  return { fixture, behind, tip, git };
}

describe("scripts/deploy-revision.sh against a real git tree", () => {
  const realGit = { omitShims: ["git"] };

  it("leaves HEAD where it was when the CI-gate setting is refused", async () => {
    const { fixture, behind, git } = await makeGitFixture();
    const result = await runDeploy(fixture, { ...HERMETIC_GIT_ENV, OVERFLOW_DEPLOY_CI_GATE: "bogus" }, realGit);

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("OVERFLOW_DEPLOY_CI_GATE=bogus is not a supported value");
    expect(git("rev-parse", "HEAD")).toBe(behind);
  });

  it("leaves HEAD where it was when a required check on the fetched commit concluded failure", async () => {
    const { fixture, behind, tip, git } = await makeGitFixture();
    const failed = await writeCheckRuns(fixture, "gate-failed", [
      ["verify", "completed", "failure"],
      ["deploy-gate", "completed", "success"],
    ]);
    const result = await runDeploy(fixture, { ...HERMETIC_GIT_ENV, GH_SHIM_GATE_SEQUENCE: failed }, realGit);

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(`Required check verify concluded failure on ${tip}`);
    expect(git("rev-parse", "HEAD")).toBe(behind);
  });

  it("leaves HEAD and the deviation where they were when the tree is dirty", async () => {
    const { fixture, behind, git } = await makeGitFixture();
    await writeFile(path.join(fixture.tree, "app.txt"), "edited in place\n");
    const result = await runDeploy(fixture, { ...HERMETIC_GIT_ENV, OVERFLOW_DEPLOY_CI_GATE: "skip" }, realGit);

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(`The working tree in ${fixture.tree} deviates from HEAD`);
    expect(git("rev-parse", "HEAD")).toBe(behind);
    expect(git("status", "--porcelain=v1", "-uall")).toBe("M app.txt");
  });

  it("refuses a tree that diverged from main before either gate, leaving HEAD where it was", async () => {
    const { fixture, tip, git } = await makeGitFixture();
    await writeFile(path.join(fixture.tree, "local.txt"), "local only\n");
    git("add", "local.txt");
    git("commit", "-q", "-m", "local commit not on main");
    const diverged = git("rev-parse", "HEAD");
    const result = await runDeploy(fixture, HERMETIC_GIT_ENV, realGit);

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(`HEAD in ${fixture.tree} is not an ancestor of the fetched main (${tip})`);
    expect(result.stderr).toContain("HEAD, the index and the working tree are untouched; only the fetched refs moved");
    expect(git("rev-parse", "HEAD")).toBe(diverged);
    expect((await readLog(fixture.shimLog)).some((entry) => entry.cmd === "gh"), "the CI gate never ran").toBe(false);
  });

  it("refuses a tree ahead of main before either gate, leaving HEAD where it was", async () => {
    const { fixture, tip, git } = await makeGitFixture();
    // The clone catches up to main, then carries one commit main does not
    // have: HEAD is a descendant of the fetched tip, never an ancestor.
    git("fetch", "-q", "origin", "main");
    git("merge", "-q", "--ff-only", tip);
    await writeFile(path.join(fixture.tree, "local.txt"), "local only\n");
    git("add", "local.txt");
    git("commit", "-q", "-m", "local commit ahead of main");
    const ahead = git("rev-parse", "HEAD");
    const result = await runDeploy(fixture, HERMETIC_GIT_ENV, realGit);

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(`HEAD in ${fixture.tree} is not an ancestor of the fetched main (${tip})`);
    expect(git("rev-parse", "HEAD")).toBe(ahead);
    expect(git("status", "--porcelain=v1", "-uall")).toBe("");
    expect((await readLog(fixture.shimLog)).some((entry) => entry.cmd === "gh"), "the CI gate never ran").toBe(false);
  });

  it("deploys what its own fetch retrieved even when no refspec maps main to origin/main", async () => {
    const { fixture, behind, tip, git } = await makeGitFixture();
    // A single-branch or custom-refspec clone: the fetch writes FETCH_HEAD but
    // leaves origin/main where it was, at the base.
    git("config", "--unset-all", "remote.origin.fetch");
    const result = await runDeploy(fixture, HERMETIC_GIT_ENV, realGit);

    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    expect(git("rev-parse", "origin/main"), "the premise: origin/main did not move").toBe(behind);
    expect(git("rev-parse", "HEAD")).toBe(tip);
  });

  it("fast-forwards to the fetched commit once the gates pass, and records it as the release's source", async () => {
    const { fixture, tip, git } = await makeGitFixture();
    const result = await runDeploy(fixture, HERMETIC_GIT_ENV, realGit);

    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    expect(git("rev-parse", "HEAD")).toBe(tip);
    const entries = await readLog(fixture.shimLog);
    // Real git logs nothing; its pin-map read is proved by the gate passing.
    expect(gateLog(entries)).toEqual(gateReads(tip).filter((line) => !line.startsWith("git ")));
    const release = entries.find((entry) => entry.cmd === "node" && entry.args[0] === "scripts/release.ts")!.args[3]!;
    expect(release.endsWith(`-${tip.slice(0, 7)}`)).toBe(true);
    await expect(readFile(path.join(fixture.tree, release, "REVISION"), "utf8")).resolves.toBe(`${tip}\n`);
  });

  it("executes the merged tree's own copy for the post-merge half, so a verification step the deployed commit adds runs in its own deploy", async () => {
    // bash reads a script incrementally and the fast-forward
    // rewrites the script file mid-run, so without the re-exec the tail after
    // `git merge --ff-only` runs from the pre-merge copy and a step commit B
    // appends never runs in B's own deploy. The tree's own copy is what
    // starts this run.
    const { fixture, tip, git } = await makeGitFixture();
    const originGit = (...args: string[]): string => {
      const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        cwd: path.join(fixture.dir, "origin"),
        encoding: "utf8",
        env: { ...process.env, ...HERMETIC_GIT_ENV },
      });
      expect(result.status, `git ${args.join(" ")}: ${result.stderr}`).toBe(0);
      return result.stdout.trim();
    };
    const originScript = path.join(fixture.dir, "origin", "scripts", "deploy-revision.sh");
    const current = await readFile(originScript, "utf8");
    await writeFile(originScript, `${current}printf '747-EXTRA-VERIFICATION ran\\n'\n`);
    originGit("add", "scripts/deploy-revision.sh");
    originGit("commit", "-q", "-m", "add the verification step the deploy must run");
    const withStep = originGit("rev-parse", "HEAD");
    expect(withStep).not.toBe(tip);

    // The premise: the tree's own copy at the behind commit is byte-identical
    // to the repository's script, so starting the run from it is the issue's
    // case.
    const treeCopy = path.join(fixture.tree, "scripts", "deploy-revision.sh");
    await expect(readFile(treeCopy, "utf8")).resolves.toBe(current);

    const result = await runDeploy(fixture, HERMETIC_GIT_ENV, { ...realGit, scriptPath: treeCopy });

    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    expect(git("rev-parse", "HEAD")).toBe(withStep);
    expect(result.stdout).toContain("747-EXTRA-VERIFICATION ran");
    const entries = await readLog(fixture.shimLog);
    const release = entries.find((entry) => entry.cmd === "node" && entry.args[0] === "scripts/release.ts")!.args[3]!;
    expect(release.endsWith(`-${withStep.slice(0, 7)}`)).toBe(true);
    await expect(readFile(path.join(fixture.tree, release, "REVISION"), "utf8")).resolves.toBe(`${withStep}\n`);
  });

  it("refuses the phase-2 entry when the tree is not at the handoff's gated commit", async () => {
    // The tree sits at the tip; the handoff claims the base is what the
    // gates blessed. The entry check reads HEAD with real git (unlogged),
    // refuses naming both SHAs, and nothing else runs.
    const { fixture, behind, tip, git } = await makeGitFixture();
    git("fetch", "-q", "origin", "main");
    git("merge", "-q", "--ff-only", tip);
    expect(git("rev-parse", "HEAD")).toBe(tip);
    await writeFile(fixture.shimLog, "");
    const result = await runDeploy(
      fixture,
      {
        ...HERMETIC_GIT_ENV,
        OVERFLOW_DEPLOY_HANDOFF_SHA: behind,
        OVERFLOW_DEPLOY_HANDOFF_SERVING: realpathSync(fixture.prevDir),
      },
      { ...realGit, openFd9On: fixture.lock },
    );

    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toContain("with HEAD at");
    expect(result.stderr).toContain(tip);
    expect(result.stderr).toContain(behind);
    expect(await readLog(fixture.shimLog), "nothing ran").toEqual([]);
  });

  /**
   * Gives the fixture tree the repository's own deny-by-default ignore rules
   * without a tracked change: info/exclude feeds both git status and
   * ls-files --exclude-standard, and the tree's HEAD stays exactly the base.
   */
  async function denyByDefault(tree: string, git: (...args: string[]) => string): Promise<void> {
    await writeFile(path.join(tree, ".git", "info", "exclude"), await readFile(repoGitignore, "utf8"));
    expect(git("status", "--porcelain=v1", "-uall"), "the deny-by-default tree starts clean").toBe("");
  }

  it("refuses an ignored untracked source file before the CI gate, leaving HEAD and the file where they were", async () => {
    const { fixture, behind, git } = await makeGitFixture();
    await denyByDefault(fixture.tree, git);
    const probe = path.join(fixture.tree, "src", "app", "zz-probe", "page.tsx");
    await mkdir(path.dirname(probe), { recursive: true });
    await writeFile(probe, "export default function Probe() { return null; }\n");
    // The premise: git status cannot see it, so only the new gate can.
    expect(git("status", "--porcelain=v1", "-uall")).toBe("");
    const result = await runDeploy(fixture, HERMETIC_GIT_ENV, realGit);

    expect(result.status, result.stderr).toBe(1);
    // The planted directory is the only offender: the tracked src/app/page.tsx
    // keeps git from reporting src/ itself, so nothing else can carry the refusal.
    expect(listedOffenders(result.stderr)).toEqual(["src/app/zz-probe/"]);
    expect(result.stderr).toContain(`The tree in ${fixture.tree} holds the ignored untracked files above`);
    expect(result.stderr).toContain("HEAD, the index and the working tree are untouched; only the fetched refs moved");
    expect(git("rev-parse", "HEAD")).toBe(behind);
    await expect(readFile(probe, "utf8")).resolves.toContain("Probe");
    const entries = await readLog(fixture.shimLog);
    expect(entries.some((entry) => entry.cmd === "gh"), "the CI gate never ran").toBe(false);
    expect(entries.some((entry) => entry.cmd === "pnpm"), "nothing after the gates ran").toBe(false);
  });

  it("deploys a tree holding exactly production's ignored operational layout", async () => {
    const { fixture, tip, git } = await makeGitFixture();
    await denyByDefault(fixture.tree, git);
    // makeFixture already holds grammar-named release directories and the
    // .next symlink; add the rest of what production's tree holds.
    const serving = path.basename(fixture.prevDir);
    await writeFile(path.join(fixture.tree, `${serving}.tsconfig.json`), "{}\n");
    await mkdir(path.join(fixture.tree, ".next-release-notes"));
    await writeFile(path.join(fixture.tree, ".next-release-notes", "note.txt"), "note\n");
    await mkdir(path.join(fixture.tree, "node_modules", "x"), { recursive: true });
    await writeFile(path.join(fixture.tree, "node_modules", "x", "y"), "y");
    await writeFile(path.join(fixture.tree, "next-env.d.ts"), "regenerated\n");
    // The premise: every allowlist shape is really present in the listing.
    const listed = git("ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory")
      .split("\n");
    expect(listed.sort()).toEqual(
      [
        ".next",
        ".next-release-20260801T000000Z-def5678/",
        ".next-release-20260906T000000Z-abc1234/",
        ".next-release-20260907T000000Z-def5678/",
        ".next-release-20260908T000000Z-abc1234.tsconfig.json",
        ".next-release-20260908T000000Z-abc1234/",
        ".next-release-notes/",
        "next-env.d.ts",
        "node_modules/",
      ].sort(),
    );
    const result = await runDeploy(fixture, HERMETIC_GIT_ENV, realGit);

    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    expect(git("rev-parse", "HEAD")).toBe(tip);
  });

  it("deploys a tree carrying its own .claude/ session machinery, and refuses that same tree from a script whose allowlist never learned it", async () => {
    // Why this case exists separately: otherwise the positive direction is
    // pinned only by OPERATIONAL_IGNORED in the shared fixture. Deleting
    // ".claude/" from that one line leaves every other case in this file green,
    // because each behavioural assertion reads its expectation back out of it
    // -- and it is also the only OPERATIONAL_IGNORED entry with no real
    // directory behind it. Nothing here reads either constant: the tree is
    // planted for real, the listing is real git's, and the refusal comes from
    // the script itself with .claude/ taken out of its allowlist. So the case
    // dies whichever half is mutated, and it is the only one that does.
    const { fixture, behind, tip, git } = await makeGitFixture();
    await denyByDefault(fixture.tree, git);
    // The shape to guard: the autoloaded working rules and the priority
    // board, nested, so git yields the directory entry and not its contents.
    await mkdir(path.join(fixture.tree, ".claude", "rules"), { recursive: true });
    await writeFile(path.join(fixture.tree, ".claude", "rules", "overflow-session.md"), "rules\n");
    await mkdir(path.join(fixture.tree, ".claude", "pm"));
    await writeFile(path.join(fixture.tree, ".claude", "pm", "board.md"), "board\n");
    // The premise: git status cannot see any of it, and the listing the gate
    // reads yields the whole directory in the shape its allowlist names.
    expect(git("status", "--porcelain=v1", "-uall")).toBe("");
    expect(
      git("ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory"),
    ).toContain(".claude/");

    // The script with .claude/ not admitted. The alternative is located
    // inside the allowlist assignment and nowhere else, and stripped
    // wherever in the alternation it sits: an allowlist gets reordered and
    // rewrapped constantly, and a mutation coupled to that shape dies on a
    // script that is still correct. The optional leading bar is what makes the
    // strip independent of position -- without it, an alternative last in the
    // group carries no trailing bar to match and the mutant comes out equal to
    // the source. Beside the tree, never inside it, so this run cannot list
    // itself.
    const source = await readFile(script, "utf8");
    const assignment = source.match(/^operational_ignored_re=.*$/m);
    expect(assignment, "the allowlist assignment").toBeDefined();
    // The real-module precondition, asserted before the mutant is built: if
    // the committed script stops admitting .claude/, this is where the case
    // says so. Left to the assertions below it would die on the mutant coming
    // out identical to the source -- true, but about the mutation rather than
    // about the defect the deployment would hit.
    expect(assignment![0], "the committed script's allowlist admits .claude/").toContain("\\.claude/");
    const mutant = source.replace(/^operational_ignored_re=.*$/m, (line) => line.replace(/\|?\\\.claude\//, ""));
    expect(mutant, "the mutant drops .claude/ from the allowlist").not.toBe(source);
    expect(mutant.match(/^operational_ignored_re=.*$/m)![0]).not.toContain("\\.claude/");
    const mutantScript = path.join(fixture.dir, "allowlist-without-claude.sh");
    await writeFile(mutantScript, mutant);
    expect(path.relative(fixture.tree, mutantScript).startsWith(".."), "outside the tree").toBe(true);

    const refused = await runDeploy(fixture, HERMETIC_GIT_ENV, { ...realGit, scriptPath: mutantScript });

    expect(refused.status, refused.stderr).toBe(1);
    // .claude/ is the only thing in this tree outside the mutant's allowlist.
    expect(listedOffenders(refused.stderr)).toEqual([".claude/"]);
    expect(refused.stderr).toContain(`The tree in ${fixture.tree} holds the ignored untracked files above`);
    expect(refused.stderr).toContain("outside the operational allowlist");
    expect(git("rev-parse", "HEAD"), "the refusal left HEAD where it was").toBe(behind);
    const afterRefusal = await readLog(fixture.shimLog);
    expect(afterRefusal.some((entry) => entry.cmd === "gh"), "the CI gate never ran").toBe(false);
    expect(afterRefusal.some((entry) => entry.cmd === "pnpm"), "nothing after the gates ran").toBe(false);
    await expect(readFile(path.join(fixture.tree, ".claude", "rules", "overflow-session.md"), "utf8")).resolves.toBe("rules\n");

    // The same tree, the script as committed: the deploy an operator makes.
    // It follows the refusal because that refusal leaves the tree and HEAD
    // exactly as they were, .claude/ included.
    const result = await runDeploy(fixture, HERMETIC_GIT_ENV, realGit);

    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    expect(git("rev-parse", "HEAD")).toBe(tip);
    // The refusal really did not clear it: the deploy succeeded with the
    // rules still on disk.
    await expect(readFile(path.join(fixture.tree, ".claude", "rules", "overflow-session.md"), "utf8")).resolves.toBe("rules\n");
  });

  it("refuses a near-miss of an allowlisted name, so the allowlist is anchored at the tree root", async () => {
    for (const nearMiss of [".next-release-bogus", path.join("src", "node_modules")]) {
      const { fixture, behind, git } = await makeGitFixture();
      await denyByDefault(fixture.tree, git);
      await mkdir(path.join(fixture.tree, nearMiss), { recursive: true });
      await writeFile(path.join(fixture.tree, nearMiss, "f"), "f\n");
      const result = await runDeploy(fixture, HERMETIC_GIT_ENV, realGit);

      expect(result.status, `${nearMiss}: ${result.stderr}`).toBe(1);
      expect(listedOffenders(result.stderr), nearMiss).toEqual([`${nearMiss}/`]);
      expect(git("rev-parse", "HEAD"), nearMiss).toBe(behind);
      expect((await readLog(fixture.shimLog)).some((entry) => entry.cmd === "gh"), nearMiss).toBe(false);
      await rm(fixture.dir, { recursive: true, force: true });
    }
  });

  it("deploys past an ignored empty directory, since nothing in it can be compiled", async () => {
    const { fixture, tip, git } = await makeGitFixture();
    await denyByDefault(fixture.tree, git);
    const empty = path.join(fixture.tree, "src", "app", "empty");
    await mkdir(empty);
    // The premise: git does report it to a listing that keeps empty directories.
    expect(git("ls-files", "--others", "--ignored", "--exclude-standard", "--directory")).toContain("src/app/empty/");
    const result = await runDeploy(fixture, HERMETIC_GIT_ENV, realGit);

    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    expect(git("rev-parse", "HEAD")).toBe(tip);
  });
});

describe("deploy/README.md section 10 pins the committed script as the procedure", () => {
  it("names scripts/deploy-revision.sh as the procedure to run", async () => {
    expect(await section10()).toContain("bash scripts/deploy-revision.sh");
  });

  it("names the sign-in smoke beside readiness in section 7 and section 10's verification", async () => {
    const markdown = await readFile(readme, "utf8");
    const section7 = markdown.split("## 7. Verify")[1]!.split("## 8. ")[0]!;
    for (const section of [section7, await section10()]) {
      expect(section).toContain("http://127.0.0.1:3000/api/auth/providers");
      expect(section).toContain("sign-in smoke");
    }
  });

  it("keeps the standing block's fence and --expect-current lines in the manual fallback", async () => {
    const section = await section10();
    const blocks = [...section.matchAll(/```bash\n([\s\S]*?)\n```/g)].map((match) => match[1]);
    const standing = blocks.find((block) => block.includes("git fetch origin main"));
    expect(standing, "the manual standing block").toBeDefined();
    expect(standing, "the fd 9 fence line").toContain("exec 9>/run/overflow-deploy.lock");
    expect(standing).toContain('pnpm release:switch /srv/overflow "$release" --expect-current "$expected_serving"');
    expect(standing).toContain('git merge --ff-only "$full_sha"');
    expect(standing).toContain(`printf '%s\\n' "$full_sha" > "$release/REVISION"`);
  });

  it("keeps the retention listing's -regextype posix-extended line", async () => {
    const section = await section10();
    const blocks = [...section.matchAll(/```bash\n([\s\S]*?)\n```/g)].map((match) => match[1]);
    const listing = blocks.find((block) => block.includes("-printf '%f\\n'"));
    expect(listing, "the retention listing block").toBeDefined();
    expect(listing).toContain("-regextype posix-extended");
  });
});
