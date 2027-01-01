import { formatInstant } from "@/lib/format-instant";
import type { SettlementStatus } from "@/lib/dashboard/queries";
import { unsettledStatus } from "@/lib/dashboard/unsettled-status";
import { plural } from "@/lib/plural";

/**
 * Display labels for stored enum text the dashboard holds. The sponsor reads
 * sentence-case display text, never the stored form: a value the schema does
 * not admit degrades to "Unknown" rather than leaking stored text.
 */

/** GitHub stays unnamed; the same path there is another repository. */
export function repositoryPlace(ownerName: string, instanceUrl: string | null | undefined): string {
  return instanceUrl ? `${ownerName} on ${new URL(instanceUrl).host}` : ownerName;
}

/** The state of priced work whose contributor has no account, or has not linked the one that did it. */
export const WAITING_FOR_SIGN_IN = "Waiting for the contributor to sign in";

export function settlementStatusLabel({ status, settledAt }: { status: SettlementStatus; settledAt: string }): string {
  switch (status) {
    case "SETTLED":
      return "Settled";
    case "UNCLAIMED":
      return WAITING_FOR_SIGN_IN;
    case "DONATED":
      return "Donated";
    case "UNSETTLED":
      return unsettledStatus(settledAt).label;
  }
}

export function waitingExplanation(credits: number): string {
  return credits === 0
    ? "Priced at 0 credits, so nothing leaves your balance when the contributor signs in."
    : `Priced at ${credits} ${plural(credits, "credit")}. ${credits === 1 ? "It leaves" : "They leave"} your balance when the contributor signs in to Overflow with, or links, the account that did the work.`;
}

/** When waiting credits moved, in the reader's own terms; null where nothing waited or the reader's balance did not move. */
export function signInExplanation({ claimedAt, balanceEffect = 0 }: { claimedAt: string | null; balanceEffect?: number }): string | null {
  if (claimedAt === null || balanceEffect === 0) return null;
  const credits = `${Math.abs(balanceEffect)} ${plural(Math.abs(balanceEffect), "credit")}`;
  return balanceEffect < 0
    ? `The contributor signed in on ${formatInstant(claimedAt)}. ${credits} left your balance then.`
    : `You signed in on ${formatInstant(claimedAt)}. ${credits} entered your balance then.`;
}

/**
 * The stored repository visibility as display text. The cases mirror the
 * visibility GitHub reports for a registered repository; a value added there
 * needs one here or it degrades to the bare default.
 */
export function visibilityLabel(visibility: string): string {
  switch (visibility) {
    case "PUBLIC":
      return "Public";
    case "PRIVATE":
      return "Private";
    default:
      return "Unknown";
  }
}

/**
 * A stored enforcement state as display text. The cases mirror the
 * enforcement_state enum — 001 plus the UNDER_AUDIT and WARNED additions in
 * 006; a value added there needs one here or it degrades to the bare default.
 */
export function enforcementStateLabel(state: string): string {
  switch (state) {
    case "ACTIVE":
      return "Active";
    case "UNDER_AUDIT":
      return "Under audit";
    case "WARNED":
      return "Warned";
    case "RECALIBRATING":
      return "Recalibrating";
    case "BANNED":
      return "Banned";
    default:
      return "Unknown";
  }
}
