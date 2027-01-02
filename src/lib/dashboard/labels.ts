import { formatInstant } from "@/lib/format-instant";
import type { AuditCandidateProjection } from "@/lib/dashboard/audit-candidates";
import type { NeverClaimed } from "@/lib/dashboard/never-claimed";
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

/** Waiting work whose credits never move, because nobody can sign in for it. */
const NEVER_CLAIMED: Record<NeverClaimed, { label: string; explanation: string }> = {
  BOT: {
    label: "Done by a bot",
    explanation: "A bot did this work. Nobody can sign in to Overflow as a bot, so no credits move.",
  },
  REMOVED: {
    label: "Contributor's data removed",
    explanation: "The contributor's data was removed from Overflow. Nobody can sign in for this work, so no credits move.",
  },
};

export function waitingLabel(reason: NeverClaimed | null): string {
  return reason === null ? WAITING_FOR_SIGN_IN : NEVER_CLAIMED[reason].label;
}

export function settlementStatusLabel({ status, settledAt, neverClaimed }: {
  status: SettlementStatus; settledAt: string; neverClaimed: NeverClaimed | null;
}): string {
  switch (status) {
    case "SETTLED":
      return "Settled";
    case "UNCLAIMED":
      return waitingLabel(neverClaimed);
    case "DONATED":
      return "Donated";
    case "UNSETTLED":
      return unsettledStatus(settledAt).label;
  }
}

/** What the credits figure of a settlement counts. */
export function creditsTerm({ status, neverClaimed }: { status: SettlementStatus; neverClaimed: NeverClaimed | null }): string {
  if (status === "UNCLAIMED") {
    return neverClaimed === null ? "Credits waiting for the contributor to sign in" : "Credits that do not move";
  }
  return status === "DONATED" ? "Credits donated" : "Credits moved";
}

export function waitingExplanation({ credits, neverClaimed }: { credits: number; neverClaimed: NeverClaimed | null }): string {
  if (neverClaimed !== null) return NEVER_CLAIMED[neverClaimed].explanation;
  return credits === 0
    ? "Priced at 0 credits, so nothing leaves your balance when the contributor signs in."
    : `Priced at ${credits} ${plural(credits, "credit")}. ${credits === 1 ? "It leaves" : "They leave"} your balance when the contributor signs in to Overflow with, or links, the account that did the work.`;
}

/** Whose balance a team member's work went to; null where no team stands behind it. */
export function teamExplanation({ status, credits, teamName }: { status: SettlementStatus; credits: number; teamName: string | null }): string | null {
  if (teamName === null) return null;
  return status === "SETTLED" && credits > 0
    ? `${credits} ${plural(credits, "credit")} went to the balance of the team ${teamName}, not to a member's own.`
    : `Work of the team ${teamName}.`;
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

/** An account's login; two accounts that share one are told apart by their GitHub id. */
export function describeLogin(account: AuditCandidateProjection, accounts: readonly AuditCandidateProjection[]): string {
  const sharedLogin = accounts.some((other) => other.id !== account.id && other.githubLogin === account.githubLogin);
  return sharedLogin ? `${account.githubLogin} (GitHub id ${account.githubUserId})` : account.githubLogin;
}

/** `accounts` holds every live account, or null where they could not be read. */
export function accountName(id: string, accounts: readonly AuditCandidateProjection[] | null): string {
  if (accounts === null) return "an account whose name could not be loaded";
  const account = accounts.find((candidate) => candidate.id === id);
  return account === undefined ? "a deleted account" : describeLogin(account, accounts);
}
