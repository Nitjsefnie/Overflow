import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { type ActionsContext, renderExpressions } from "./github-expression";
import { git, scratchGitEnv } from "./scratch-git";

type CompositeAction = {
  inputs?: Record<string, { default?: string }>;
  runs: { using: string; steps: { name?: string; uses?: string; shell?: string; run?: string; env?: Record<string, string> }[] };
};

/** Checks out the commit an `owner/repo@<commit>` step pins into `into`, as the runner downloads it. */
export function checkoutPinnedAction(uses: string, into: string): string {
  const pin = /^([\w.-]+\/[\w.-]+)@([0-9a-f]{40})$/.exec(uses);
  if (!pin) throw new Error(`${uses} does not pin an owner/repo action to a full commit id`);
  git(into, "init", "--quiet");
  git(into, "fetch", "--quiet", "--depth", "1", `https://github.com/${pin[1]}`, pin[2]!);
  git(into, "checkout", "--quiet", "--detach", "FETCH_HEAD");
  return into;
}

/**
 * Runs a composite action's steps the way the runner does: each input from `inputs` or its default, every `${{ }}`
 * in a step's env rendered against `context` plus `github.action_path` and `inputs`. Only `shell: bash` run steps are
 * supported; anything else throws rather than being skipped.
 */
export async function runCompositeAction(
  actionPath: string,
  inputs: Record<string, string>,
  options: { context: ActionsContext; cwd: string; env: Record<string, string>; scratch: string },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const action = parse(await readFile(join(actionPath, "action.yml"), "utf8")) as CompositeAction;
  if (action.runs.using !== "composite") throw new Error(`${actionPath} is a ${action.runs.using} action, not composite`);
  const declared = action.inputs ?? {};
  for (const name of Object.keys(inputs)) {
    if (!(name in declared)) throw new Error(`${actionPath} declares no input ${name}`);
  }
  const resolved = Object.fromEntries(Object.entries(declared).map(([name, input]) => [name, inputs[name] ?? input.default ?? ""]));
  const github = { ...(options.context.github as Record<string, unknown> | undefined), action_path: actionPath };
  const context = { ...options.context, github, inputs: resolved };
  await mkdir(options.scratch, { recursive: true });
  let stdout = "";
  let stderr = "";
  for (const [index, step] of action.runs.steps.entries()) {
    if (step.uses !== undefined || step.shell !== "bash" || step.run === undefined) {
      throw new Error(`${actionPath}: step ${step.name ?? index} is not a bash run step`);
    }
    const script = join(options.scratch, `action-step-${index}.sh`);
    await writeFile(script, step.run);
    const env = Object.fromEntries(Object.entries(step.env ?? {}).map(([key, value]) => [key, renderExpressions(value, context)]));
    const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", script], {
      cwd: options.cwd, encoding: "utf8", env: { ...scratchGitEnv, ...options.env, ...env },
    });
    stdout += result.stdout;
    stderr += result.stderr;
    if (result.status !== 0) return { status: result.status, stdout, stderr };
  }
  return { status: 0, stdout, stderr };
}
