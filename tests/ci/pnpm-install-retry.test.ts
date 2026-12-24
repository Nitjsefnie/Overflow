import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, expect, it } from "vitest";
import { parse } from "yaml";
import { runBoundedScript } from "../support/bounded-script";
import { createOwnedTempDirectoryRegistry } from "../support/owned-temp-directory";
type Step = { name?: string; run?: string };
const tempDirectories = createOwnedTempDirectoryRegistry(join(tmpdir(), "pnpm-install-retry-")); afterAll(() => tempDirectories.dispose());
const installs = readdirSync(resolve(".github/workflows")).sort().flatMap((file) => Object.entries((parse(readFileSync(resolve(".github/workflows", file), "utf8")) as { jobs: Record<string, { steps?: Step[] }> }).jobs)
  .flatMap(([job, { steps = [] }]) => steps.filter((step) => step.run?.includes("corepack install")).map((step) => ({ where: `${file} ${job}`, step }))));
const SETUP = ["npm ci --prefix ci/corepack", 'ln -sf "$PWD/ci/corepack/node_modules/corepack/dist/corepack.js" "$(dirname "$(command -v node)")/corepack"', "corepack enable"];
// #1937: compare whole lines, so any corepack line outside the allowed set fails.
const ECHOES = ['echo "::error::Installing pnpm (corepack install of the pinned package manager) failed on all ${attempts} attempts, so the job stopped before any step that uses pnpm."', 'echo "corepack install attempt ${attempt} of ${attempts} failed; retrying."'];
function allowed(pin: string): Set<string> { return new Set([...SETUP, `if corepack install --global ${pin}; then`, ...ECHOES]); }
function offLines(run: string, ok: Set<string>): string[] { return installing(run).filter((line) => !ok.has(line)); }
function installing(run: string): string[] { return run.split(/\r?\n/).map((line) => line.trim()).filter((line) => /corepack|install|\b(npm|npx|yarn|pnpm (add|i|dlx))\b/.test(line)); }
it("writes only the allowed corepack lines in each setup step", () => {
  expect(installs.map(({ where, step }) => `${where}: ${step.name}`)).toEqual(["advisory-tracking.yml advisory-audit", "ci.yml test", "ci.yml verify", "dependency-audit.yml dependency-audit",
    "pr-gates.yml dependency-audit", "pr-suite.yml test", "pr-suite.yml suite"].map((where) => `${where}: Enable the pinned package manager`));
  const { packageManager, engines } = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { packageManager: string; engines: { pnpm: string } };
  const pin = packageManager.replace(/\+sha512\.[0-9a-fA-F]+$/, "");
  expect(pin).toBe(`pnpm@${engines.pnpm}`);
  for (const { where, step } of installs) expect(installing(step.run!), where).toEqual([...SETUP, `if corepack install --global ${pin}; then`, ...ECHOES]);
  const dockerfile = readFileSync(resolve("Dockerfile"), "utf8"), dir = /^COPY ci\/corepack (\/(?!app\b)\S+?)\/?$/m.exec(dockerfile)?.[1];
  expect(dockerfile).toContain(`\nRUN npm ci --prefix ${dir} && ln -sf ${dir}/node_modules/corepack/dist/corepack.js "$(dirname "$(command -v node)")/corepack" && corepack enable\n`);
  const { packages } = JSON.parse(readFileSync(resolve("ci/corepack/package-lock.json"), "utf8")) as { packages: Record<string, { integrity?: string }> };
  expect(packages["node_modules/corepack"]?.integrity, "the hash npm ci checks").toMatch(/^sha512-/);
  const bumped = pin.replace(/(\d+)$/, (patch) => `${Number(patch) + 1}`);
  for (const bad of [`command corepack install --global ${pin}`, `timeout 600 corepack install --global ${pin}`, `env X=1 corepack install --global ${pin}`,
    `COREPACK_ENABLE_NETWORK=1 corepack install --global ${pin}`, `if command corepack install --global ${pin}; then`, `if corepack install --global ${pin} ${bumped}; then`,
    `corepack install --global ${bumped} ${pin}`, `if true; then corepack install --global ${pin} ${bumped} || true; fi`, `corepack install --global '${bumped}'`,
    `corepack install --global $extra`, `corepack install --global ${pin} \\\n    ${bumped}`, "npm i -g corepack", "pnpm add -g x", `corepack install -g ${bumped} || true`])
    expect(offLines(`corepack enable\n${bad}`, allowed(pin)), bad).toHaveLength(1);
  expect(offLines(`corepack enable\nif corepack install --global ${bumped}; then`, allowed(bumped))).toEqual([]);
});
// The corepack beside `node` refuses until the step links the one `npm ci` unpacks over it; npm's prefix is elsewhere.
const STUBS = {
  corepack: "exit 125", node: "exit 125",
  npm: 'if [ "$*" = "ci --prefix ci/corepack" ]; then mkdir -p ci/corepack/node_modules/corepack/dist && cp "$STUB_DIR/pinned" ci/corepack/node_modules/corepack/dist/corepack.js; exit; fi\nif [ "$*" = "prefix --global" ]; then mkdir -p "$STUB_DIR/npm-prefix/bin"; echo "$STUB_DIR/npm-prefix"; exit 0; fi\nexit 125',
  pinned: 'if [ "$*" = enable ]; then exit 0; fi\nif [ "$#" -eq 3 ] && [ "$1 $2" = "install --global" ]; then\n  n=$(( $(cat "$STUB_DIR/attempts") + 1 )); echo "$n" > "$STUB_DIR/attempts"\n  code=$(sed -n "${n}p" "$STUB_DIR/outcomes"); exit "${code:-125}"\nfi\nexit 125',
  pnpm: 'if [ "$*" = --version ]; then touch "$STUB_DIR/pnpm-ran"; exit 0; fi\nexit 125', sleep: 'if [ "$#" -eq 1 ]; then echo "$1" >> "$STUB_DIR/sleeps"; exit 0; fi\nexit 125',
};
function runInstall(run: string, outcomes: number[]) {
  const home = tempDirectories.create(), bin = join(home, "bin"), at = (name: string) => join(home, name); mkdirSync(bin);
  for (const [name, body] of [["attempts", "0"], ["outcomes", `${outcomes.join("\n")}\n`], ["sleeps", ""], ["step.sh", run]]) writeFileSync(at(name!), body!);
  for (const [name, body] of Object.entries(STUBS)) writeFileSync(name === "pinned" ? at(name) : join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  const result = runBoundedScript(["bash", "--noprofile", "--norc", "-eo", "pipefail", at("step.sh")], home, { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_DIR: home }, 60_000);
  return { ok: result.status === 0, attempts: Number(readFileSync(at("attempts"), "utf8")), sleeps: readFileSync(at("sleeps"), "utf8").split("\n").filter((line) => line !== ""), pnpmRan: existsSync(at("pnpm-ran")), annotated: /^::error::\S/m.test(result.stdout) };
}
const delays = new Set<string>(); it.each([[[0], 1, true], [[1, 0], 2, true], [[1, 1, 0], 3, true], [[1, 1, 1], 3, false]] as const)("install exits %j: %i attempts, pnpm ready %s, in every install step", (outcomes, attempts, installed) => {
  for (const { where, step } of installs) {
    const { sleeps, ...observed } = runInstall(step.run!, [...outcomes]); sleeps.forEach((delay) => delays.add(delay));
    expect({ ...observed, sleeps: sleeps.length }, where).toEqual({ ok: installed, attempts, sleeps: attempts - 1, pnpmRan: installed, annotated: !installed });
    expect([...delays], `${where}: every pause is one positive whole-second delay`).toEqual([...delays].filter((delay) => /^[1-9]\d*$/.test(delay)).slice(0, 1));
  }
});
