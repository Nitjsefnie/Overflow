// Preload for performance children: verifies which database a migration child is about to change.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// NODE_OPTIONS reaches pnpm too. Guard only the actual migration entry point,
// and inspect the singleton client that migrate.ts subsequently uses.
const migrationPath = fileURLToPath(new URL("./migrate.ts", import.meta.url));
const { readEnv } = await import("../src/lib/env.ts");
const expected = readEnv("PERF_EXPECTED_DATABASE");
if (expected !== undefined && resolve(process.argv[1] ?? "") === migrationPath) {
  const { getSql, closeSql } = await import("../src/lib/db/client.ts");
  try {
    const [row] = await getSql()`select current_database() as database`;
    if (row?.database !== expected) {
      throw new Error(`database target mismatch: expected ${expected}, got ${row?.database ?? "absent"}`);
    }
    process.stderr.write(`performance migration verified database: ${expected}\n`);
  } catch (error) {
    await closeSql();
    throw error;
  }
}
