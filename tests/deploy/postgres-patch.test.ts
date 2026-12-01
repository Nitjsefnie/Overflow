import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";

/**
 * The test suite runs against whatever sits in `node_modules/postgres`, and
 * nothing else in CI checks that it is the build the repository pins. Two
 * failures have been observed, in both directions:
 *
 * - a tree whose install drifted (or was never re-installed after the patch
 *   moved) runs the whole suite against a build that does not match
 *   the lockfile-declared postgres patch and passes, and
 * - a tree resolving to an UNPATCHED postgres fails exactly one db suite
 *   with a 120-second timeout that reads like a regression in the branch under
 *   work.
 *
 * The two hand-checks people reach for are both wrong: `postgres`' exports map
 * has no `./package.json` entry, so `require.resolve` throws identically
 * whether or not the patch is applied; and a `_patch_hash=` suffix proves *a*
 * patch, not *this* one — the store keeps one directory per patch revision.
 *
 * Four checks distinguish install drift from a db-suite timeout:
 *
 * 1. the committed pair — sha256 of the patch file equals the content hash
 *    pnpm pins under `patchedDependencies`, in either lockfile form (catches
 *    one half edited without the other);
 * 2. the resolved build — `node_modules/postgres` resolves to the store
 *    directory whose name carries `_patch_hash=<that hash>` (catches an
 *    unpatched or wrong-build resolution);
 * 3. the installed surface — every hunk of the patch's post-image is present,
 *   verbatim, in the installed file it names (catches a drifted
 *   `node_modules` even when the directory name looks right);
 * 4. the CJS entry — `node -e "require('postgres')"` must exit nonzero with
 *    output naming the guard. The exports map routes every CommonJS load
 *    through `cjs/src/index.js`, which the patch makes throw, so a require
 *    that succeeds is the unpatched stock client loading silently — the
 *    end-to-end shape checks 1-3 exist to prevent.
 *
 * The patch now also names `cjs/src/index.js` — the guard hunk — so check 3
 * verifies the installed `cjs/src/index.js` carries it too. The file set of
 * check 3 is derived from the patch itself, so it reads only files the patch
 * names; the `cf/` copy — the `workerd` export condition, unreachable in
 * Node — stays unpatched and unread.
 *
 * The reverse is deliberate too: drift in the between-hunks regions of those
 * files — text the patch never touches, such as `terminate()`'s stock copy of
 * the settled line — is unpinned, because the guard pins patch fidelity of the
 * hunks' post-image surface, not whole-file fidelity.
 */

const LOCKFILE_PATH = "pnpm-lock.yaml";
const WORKSPACE_PATH = "pnpm-workspace.yaml";
const INSTALLED_ROOT = "node_modules/postgres";
const patchEntry = patchedDependenciesEntry(readFileSync(resolve(LOCKFILE_PATH), "utf8"), readFileSync(resolve(WORKSPACE_PATH), "utf8"));

interface PatchHunk {
  /** 1-based ordinal within the hunk's file. */
  index: number;
  /** The `@@ -a,b +c,d @@` line, quoted verbatim in failure messages. */
  header: string;
  /** Line the hunk's post-image starts on in the patched file, 1-based. */
  newStart: number;
  /** The hunk's post-image: context and added lines, in order, prefixes stripped. */
  postImage: string[];
  /** The lines the hunk adds, for naming the change in a failure message. */
  added: string[];
}

interface PatchFile {
  /** Path relative to the package root, as the diff header's b/ side names it. */
  path: string;
  hunks: PatchHunk[];
}

/**
 * Parse a unified diff into per-file hunk post-images. Hunk bodies are
 * consumed by the line counts their own header declares, so trailing text
 * after the last hunk (and a patch that is not a diff at all) cannot be
 * misread as hunk content.
 */
function parsePatch(patch: string): PatchFile[] {
  const lines = patch.split("\n");
  const files: PatchFile[] = [];
  let current: PatchFile | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    const fileHeader = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (fileHeader) {
      current = { path: fileHeader[2]!, hunks: [] };
      files.push(current);
      continue;
    }

    const hunkHeader = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunkHeader || !current) continue;

    const [, oldCountRaw, newStartRaw, newCountRaw] = hunkHeader;
    const oldCount = oldCountRaw === undefined ? 1 : Number(oldCountRaw);
    const newStart = Number(newStartRaw);
    const newCount = newCountRaw === undefined ? 1 : Number(newCountRaw);
    const postImage: string[] = [];
    const added: string[] = [];
    let oldLeft = oldCount;
    let newLeft = newCount;

    while (oldLeft > 0 || newLeft > 0) {
      const body = lines[++i];
      if (body === undefined) {
        throw new Error(
          `${patchEntry.path} ends inside the hunk headed "${line}" — not a whole unified diff`,
        );
      }

      if (body.startsWith("\\")) {
        continue; // "\ No newline at end of file": consumes nothing
      }

      if (body === "" || body.startsWith(" ")) {
        postImage.push(body === "" ? "" : body.slice(1));
        oldLeft--;
        newLeft--;
        continue;
      }

      if (body.startsWith("+")) {
        postImage.push(body.slice(1));
        added.push(body.slice(1));
        newLeft--;
        continue;
      }

      if (body.startsWith("-")) {
        oldLeft--;
        continue;
      }

      throw new Error(
        `${patchEntry.path}: unparseable line inside the hunk headed "${line}": ${JSON.stringify(body)}`,
      );
    }

    current.hunks.push({
      index: current.hunks.length + 1,
      header: line,
      newStart,
      postImage,
      added,
    });
  }

  return files;
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The content hash pnpm-lock.yaml pins for the postgres patch, and the patch file pnpm-workspace.yaml has pnpm
 * apply (the lockfile's own `path:` is not read). pnpm 12.23.0 output carries the lockfile entry in either of two
 * forms, and both install: the bare hash (`postgres@3.4.9: <hash>`) or a `hash:`/`path:` mapping. Admitted: valid
 * YAML whose first document with a `patchedDependencies` key holds a map there, its first `postgres` or
 * `postgres@<version>` key, a nonblank string value or a mapping whose `hash` is one, and a nonblank string under
 * that key in the workspace's `patchedDependencies`. Anything else throws at collection time.
 */
function patchedDependenciesEntry(lock: string, workspace: string): { hash: string; path: string } {
  const documents = parseAllDocuments(lock);
  const error = documents.flatMap((document) => document.errors)[0];
  if (error) throw new Error(`${LOCKFILE_PATH} is not valid YAML: ${error.message}`);
  const section = documents.map((document) => document.toJS()).find((content) => isMapping(content) && "patchedDependencies" in content)?.patchedDependencies;
  if (!isMapping(section)) throw new Error(`${LOCKFILE_PATH} declares no patchedDependencies map`);
  const key = Object.keys(section).find((name) => /^postgres(?:@\S+)?$/.test(name));
  if (key === undefined) throw new Error(`${LOCKFILE_PATH}'s patchedDependencies map names no postgres entry`);
  const entry = section[key];
  const hash = isMapping(entry) ? entry.hash : entry;
  if (typeof hash !== "string" || hash.trim() === "") {
    throw new Error(`${LOCKFILE_PATH}'s patchedDependencies entry ${key} is neither a nonblank hash nor a mapping with a nonblank hash:`);
  }
  const path: unknown = parse(workspace)?.patchedDependencies?.[key];
  if (typeof path !== "string" || path.trim() === "") throw new Error(`${WORKSPACE_PATH} names no patch file under patchedDependencies ${key}`);
  return { hash, path };
}

/** Read the patch with context for collection-time failures. */
function readPatch(): Buffer {
  try {
    return readFileSync(resolve(patchEntry.path));
  } catch (error) {
    throw new Error(
      `${WORKSPACE_PATH} declares the postgres patch at ${patchEntry.path}, but it is unreadable ` +
        `(${(error as Error).message}) — restore the patch or repoint patchedDependencies and regenerate ${LOCKFILE_PATH}`,
    );
  }
}

/** First index at which `needle` appears in `haystack` as a contiguous block, or -1. */
function findBlock(haystack: readonly string[], needle: readonly string[]): number {
  const last = haystack.length - needle.length;

  for (let start = 0; start <= last; start++) {
    let matched = true;

    for (let offset = 0; offset < needle.length; offset++) {
      if (haystack[start + offset] !== needle[offset]) {
        matched = false;
        break;
      }
    }

    if (matched) return start;
  }

  return -1;
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function readInstalledLines(relativePath: string): string[] {
  let lines: string[] | undefined;
  const absolute = resolve(INSTALLED_ROOT, relativePath);

  try {
    lines = readFileSync(absolute, "utf8").split("\n");
  } catch (error) {
    throw new Error(
      `installed ${INSTALLED_ROOT}/${relativePath} is unreadable (${(error as Error).message}) — ` +
        "run pnpm install --frozen-lockfile to restore the patched build",
    );
  }

  return lines;
}

describe("postgres patch guard", () => {
  describe("patchedDependencies reader", () => {
    const hash = "ab".repeat(32); // hash-shaped, built at runtime
    const lock = (entry: string) => `---\nlockfileVersion: '9.0'\n---\nlockfileVersion: '9.0'\npatchedDependencies:\n${entry}\n`;
    const workspace = (entry = "postgres@3.4.9: patches/postgres@3.4.9.patch") => `patchedDependencies:\n  ${entry}\n`;

    it.each([
      ["the hash:/path: mapping, taking the path from the workspace", `  postgres@3.4.9:\n    hash: ${hash}\n    path: patches/stale.patch`, workspace()],
      ["the one-line bare hash", `  postgres@3.4.9: ${hash}`, workspace()],
      ["an unversioned key", `  postgres: ${hash}`, workspace("postgres: patches/postgres@3.4.9.patch")],
    ])("reads %s", (_label, entry, settings) => {
      expect(patchedDependenciesEntry(lock(entry), settings)).toEqual({ hash, path: "patches/postgres@3.4.9.patch" });
    });

    it.each([
      ["invalid YAML", lock("  postgres@3.4.9: [unclosed"), workspace(), /pnpm-lock\.yaml is not valid YAML/],
      ["no patchedDependencies key", "---\nlockfileVersion: '9.0'\n", workspace(), /pnpm-lock\.yaml declares no patchedDependencies map/],
      ["a scalar patchedDependencies", "patchedDependencies: none\n", workspace(), /pnpm-lock\.yaml declares no patchedDependencies map/],
      ["a map naming no postgres entry", lock(`  postgresql@1.0.0: ${hash}`), workspace(), /pnpm-lock\.yaml's patchedDependencies map names no postgres entry/],
      ["a blank hash", lock("  postgres@3.4.9: ''"), workspace(), /entry postgres@3\.4\.9 is neither a nonblank hash/],
      ["an empty entry", lock("  postgres@3.4.9:"), workspace(), /entry postgres@3\.4\.9 is neither a nonblank hash/],
      ["a mapping without hash:", lock("  postgres@3.4.9:\n    path: patches/postgres@3.4.9.patch"), workspace(), /is neither a nonblank hash/],
      ["a blank hash: field", lock("  postgres@3.4.9:\n    hash: ' '"), workspace(), /is neither a nonblank hash/],
      ["a workspace naming another version", lock(`  postgres@3.4.9: ${hash}`), workspace("postgres@3.4.8: patches/postgres@3.4.8.patch"), /pnpm-workspace\.yaml names no patch file under patchedDependencies postgres@3\.4\.9/],
      ["a blank workspace path", lock(`  postgres@3.4.9: ${hash}`), workspace("postgres@3.4.9: ''"), /pnpm-workspace\.yaml names no patch file/],
    ])("refuses %s", (_label, lockfile, settings, message) => {
      expect(() => patchedDependenciesEntry(lockfile, settings)).toThrow(message);
    });
  });

  describe("committed pair", () => {
    it("patch file is byte-identical to the hash pnpm-lock.yaml pins", () => {
      const digest = sha256Hex(readPatch());
      expect(
        digest,
        `sha256(${patchEntry.path}) is ${digest}, but ${LOCKFILE_PATH} pins ${patchEntry.hash} under ` +
          "patchedDependencies — the patch was edited without regenerating pnpm-lock.yaml " +
          "(or the lockfile was regenerated without the patch); redo whichever half moved",
      ).toBe(patchEntry.hash);
    });
  });

  describe("resolved build", () => {
    it("node_modules/postgres resolves to the patched build pnpm-lock.yaml names", () => {
      const { hash } = patchEntry;

      let resolved: string;
      try {
        resolved = realpathSync(resolve(INSTALLED_ROOT));
      } catch (error) {
        throw new Error(
          `node_modules/postgres is not installed (${(error as Error).message}) — ` +
            "run pnpm install --frozen-lockfile",
        );
      }

      expect(
        resolved,
        `node_modules/postgres resolves to ${resolved}, which carries no _patch_hash=${hash} — ` +
          "unpatched or wrong-build postgres resolved (a _patch_hash suffix alone proves a patch, " +
          "not this one); run pnpm install --frozen-lockfile",
      ).toContain(`_patch_hash=${hash}`);
    });
  });

  describe("installed surface", () => {
    const files = parsePatch(readPatch().toString("utf8"));

    it("patch names at least one file to check", () => {
      expect(files.length, `${patchEntry.path} parsed to no file headers`).toBeGreaterThan(0);
    });

    it("patches the ESM host parser that the IPv6 behavior tests exercise", () => {
      const index = files.find((file) => file.path === "src/index.js");
      expect(index?.hunks.some((hunk) => hunk.added.includes("function parseHost(x) {"))).toBe(true);
    });

    for (const file of files) {
      describe(file.path, () => {
        file.hunks.forEach((hunk) => {
          it(`hunk ${hunk.index} (${hunk.header}) is present in the installed file`, () => {
            const installed = readInstalledLines(file.path);
            const found = findBlock(installed, hunk.postImage);
            const change = hunk.added.length > 0 ? hunk.added[0]! : hunk.postImage[0]!;

            expect(
              found,
              `${file.path} hunk ${hunk.index} (${hunk.header}) post-image is absent from ` +
                `installed ${INSTALLED_ROOT}/${file.path} — expected around installed line ` +
                `${hunk.newStart}; the patch's change starts "${change.trim()}". The installed ` +
                `postgres does not match ${patchEntry.path} (drifted or stale ` +
                "node_modules — the db suites still pass against it); run pnpm install --frozen-lockfile",
            ).toBeGreaterThanOrEqual(0);
          });
        });
      });
    }
  });

  describe("cjs load guard", () => {
    it("require('postgres') fails loudly instead of silently loading the unpatched CJS build", () => {
      const probe = spawnSync(process.execPath, ["-e", "require('postgres')"], {
        cwd: process.cwd(), // the tree root, so the probe resolves this tree's node_modules
        encoding: "utf8",
        timeout: 15000,
      });

      const output = (probe.stdout ?? "") + (probe.stderr ?? "");

      expect(
        probe.status,
        `node -e "require('postgres')" exited ${probe.status} with output ` +
          `${JSON.stringify(output.trim())} — the stock CJS build loaded silently, so any ` +
          `CommonJS consumer would run the unpatched client; ${patchEntry.path} ` +
          "must make cjs/src/index.js throw at load (pnpm patch postgres, then " +
          "pnpm patch-commit)",
      ).not.toBe(0);

      expect(
        output,
        `the CJS load failed as required (exit ${probe.status}) but its output does not name ` +
          "the guard — a consumer would see an error it cannot act on; the throw in " +
          "cjs/src/index.js must state the constraint and the fix",
      ).toContain("prebuilt CJS build is removed");
    });
  });
});
