import { spawnSync } from "node:child_process";
import { copyFile, lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { createOwnedTempDirectoryRegistry } from "../support/owned-temp-directory";

const tempDirectories = createOwnedTempDirectoryRegistry([path.join(os.tmpdir(), "overflow-verify-deps-")]);
const project = fileURLToPath(new URL("../..", import.meta.url));
afterEach(() => tempDirectories.disposeAsync());

it.each([
  ["node_modules is behind package.json and pnpm-lock.yaml", ["package.json", "pnpm-lock.yaml"]],
  ["pnpm-lock.yaml is behind package.json", ["package.json"]],
])("a package script refuses to run, installing nothing, when %s", async (_label, arriving) => {
  const tree = await tempDirectories.createAsync();
  const settings = parse(await readFile(path.join(project, "pnpm-workspace.yaml"), "utf8"));
  delete settings.patchedDependencies; // its patch needs a postgres dependency this tree lacks
  // An allowlist: CI's frozen pre-run install, the host's pnpm settings and its store stay out of the child.
  const env: Record<string, string | undefined> = { PATH: process.env.PATH, HOME: process.env.HOME, XDG_CONFIG_HOME: tree, pnpm_config_userconfig: path.join(tree, "npmrc"), pnpm_config_store_dir: path.join(tree, "store") };
  for (const [name, value] of Object.entries(process.env)) if (name.startsWith("COREPACK_")) env[name] = value; // its pnpm and the cache holding it
  const pnpm = (cwd: string, ...args: string[]) => spawnSync("pnpm", args, { cwd: path.join(tree, cwd), env: env as NodeJS.ProcessEnv, encoding: "utf8" });
  const write = async (file: string, content: string) => { await mkdir(path.dirname(path.join(tree, file)), { recursive: true }); await writeFile(path.join(tree, file), content); };
  for (const name of ["gdep", "gdep2"]) await write(`${name}/package.json`, JSON.stringify({ name, version: "1.0.0" }));
  for (const [name, dependencies] of [["earlier", ["gdep"]], ["later", ["gdep", "gdep2"]]] as const) {
    const pinned = Object.fromEntries(dependencies.map((dependency) => [dependency, `file:../${dependency}`]));
    await write(`${name}/package.json`, JSON.stringify({ name: "scratch", version: "1.0.0", private: true, scripts: { hello: "echo SCRIPT RAN" }, dependencies: pinned }));
    await write(`${name}/pnpm-workspace.yaml`, stringify(settings));
  }
  for (const [cwd, ...args] of [["earlier", "install"], ["later", "install", "--lockfile-only"]]) {
    const installed = pnpm(cwd, ...args);
    expect(installed.status, `${installed.stdout}${installed.stderr}`).toBe(0);
  }
  for (const file of arriving) await copyFile(path.join(tree, "later", file), path.join(tree, "earlier", file));
  const modules = path.join(tree, "earlier/node_modules");
  const read = async (entry: string) => [entry, (await lstat(path.join(modules, entry))).isFile() ? await readFile(path.join(modules, entry), "latin1") : null];
  const state = async () => ({
    modules: await Promise.all((await readdir(modules, { recursive: true })).sort().map(read)),
    lockfile: await readFile(path.join(tree, "earlier/pnpm-lock.yaml"), "latin1"), // one character per byte
  });
  const before = await state();

  const run = pnpm("earlier", "run", "hello");
  const output = `${run.stdout}${run.stderr}`;
  expect({ ...(await state()), failed: run.status !== 0, refused: output.includes("ERR_PNPM_VERIFY_DEPS_BEFORE_RUN"), ran: run.stdout.split("\n").includes("SCRIPT RAN") }, output)
    .toEqual({ ...before, failed: true, refused: true, ran: false });
});
