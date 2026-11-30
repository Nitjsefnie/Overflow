import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { parse } from "yaml";

const root = fileURLToPath(new URL("../..", import.meta.url));

/** Why each `pnpm.auditConfig.ignoreGhsas` id is accepted: the recorded disposition advisory-tracking.yml's listing stops naming it for. */
const REASONS: Record<string, string> = {};

it("records exactly one non-blank reason per accepted advisory id", async () => {
  const ids = (parse(await readFile(resolve(root, "pnpm-workspace.yaml"), "utf8")) as { auditConfig: { ignoreGhsas: string[] } }).auditConfig.ignoreGhsas;
  expect([[...ids].sort(), Object.values(REASONS).filter((reason) => reason.trim() === "")]).toStrictEqual([Object.keys(REASONS).sort(), []]);
});

it("pins allowBuilds false for every ignored install script", async () => {
  const workspace = await readFile(resolve(root, "pnpm-workspace.yaml"), "utf8");
  for (const name of ["cpu-features", "protobufjs", "ssh2"]) {
    expect(workspace, name).toMatch(new RegExp(`^  ${name}: false$`, "m"));
  }
});
