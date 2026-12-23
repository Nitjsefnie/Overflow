import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, expect, it } from "vitest";
import { parse } from "yaml";
import { runBoundedScript } from "../support/bounded-script";
import { createOwnedTempDirectoryRegistry } from "../support/owned-temp-directory";

type Steps = { steps: Array<{ name?: string; run?: string }> };
const tempDirectories = createOwnedTempDirectoryRegistry(join(tmpdir(), "zizmor-retry-"));
afterAll(() => tempDirectories.dispose());
const STUBS = {
  zizmor: 'echo "$*" >> calls\ncode=$(sed -n "$(wc -l < calls)p" outcomes)\nexit "${code:-125}"',
  sleep: 'echo "$*" >> sleeps',
};

/** Runs the job's real zizmor step as the runner does, its nth zizmor call exiting with the nth outcome. */
function runStep(file: string, outcomes: readonly number[]) {
  const workflow = parse(readFileSync(resolve(".github/workflows", file), "utf8")) as { jobs: Record<string, Steps> };
  const step = workflow.jobs.actionlint!.steps.find(({ name }) => name === "zizmor")!;
  const home = tempDirectories.create(), bin = join(home, "bin");
  mkdirSync(bin);
  for (const [name, body] of Object.entries({ calls: "", sleeps: "", outcomes: `${outcomes.join("\n")}\n`, "step.sh": step.run! })) writeFileSync(join(home, name), body);
  for (const [name, body] of Object.entries(STUBS)) writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  const { status } = runBoundedScript(["bash", "-e", join(home, "step.sh")], home, { ...process.env, PATH: `${bin}:${process.env.PATH}` }, 60_000);
  const lines = (name: string) => readFileSync(join(home, name), "utf8").split("\n").length - 1;
  return { attempts: lines("calls"), pauses: lines("sleeps"), status };
}

// zizmor exits 1 on an audit error and 11-14 on findings: only the error is worth another run.
it.each([
  [[0], 1, 0], [[1, 0], 2, 0], [[1, 1, 1], 3, 1], [[14], 1, 14], [[1, 14], 2, 14], [[3], 1, 3],
])("zizmor exits %j: %i attempts, the step exits %i, in both actionlint jobs", (outcomes, attempts, status) => {
  for (const file of ["actionlint.yml", "pr-gates.yml"]) {
    expect(runStep(file, outcomes), file).toEqual({ attempts, pauses: attempts - 1, status });
  }
});
