import { z } from "zod";
import type { TransactionClient } from "@/lib/db/types";

const recordId = z.string().uuid();

export const citedRecordSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("pull_request"), id: recordId }).strict(),
  z.object({ kind: z.literal("settlement"), id: recordId }).strict(),
  z.object({ kind: z.literal("issue_comment"), id: recordId, commentId: z.string().regex(/^[1-9]\d{0,18}$/) }).strict(),
  z.object({ kind: z.literal("ledger_entry"), id: recordId }).strict(),
]);

export type CitedRecord = z.infer<typeof citedRecordSchema>;

// ledger_entries is a view without an id: an entry is named by the row its legs are booked from.
const SOURCE_TABLES: Record<CitedRecord["kind"], readonly string[]> = {
  pull_request: ["pull_requests"],
  settlement: ["settlements"],
  issue_comment: ["issues"],
  ledger_entry: ["settlements", "moderation_credit_adjustments", "dispute_credit_adjustments", "team_distributions"],
};

/** The first cited record no row of its kind's tables carries, or undefined when every one resolves. */
export async function findMissingCitedRecord(
  sql: TransactionClient,
  records: readonly CitedRecord[],
): Promise<CitedRecord | undefined> {
  const found = new Set<string>();
  for (const [kind, tables] of Object.entries(SOURCE_TABLES)) {
    const ids = records.filter((record) => record.kind === kind).map((record) => record.id);
    for (const table of ids.length === 0 ? [] : tables) {
      const rows = await sql<{ id: string }[]>`select id from ${sql(table)} where id = any(${ids}::uuid[])`;
      for (const row of rows) found.add(`${kind}:${row.id}`);
    }
  }
  return records.find((record) => !found.has(`${record.kind}:${record.id.toLowerCase()}`));
}
