import { DATA_SUBJECT_TOMBSTONE_LOGIN } from "@/lib/fold/data-subject-suppression";

export type NeverClaimed = "BOT" | "REMOVED";

// Every person has a forge user id.
export function neverClaimed(row: {
  status: string;
  creditor_github_login?: string | null;
  creditor_github_user_id?: number | string | null;
}): NeverClaimed | null {
  if (row.status !== "UNCLAIMED" || row.creditor_github_user_id !== null) return null;
  return row.creditor_github_login === DATA_SUBJECT_TOMBSTONE_LOGIN ? "REMOVED" : "BOT";
}
