import { EVIDENCE_ORDERING_GRACE_MS } from "@/lib/fold/repository-fold";
import { formatInstant } from "@/lib/format-instant";

/** The end of the sponsor's window after the merge, or null once it has passed: only then is a missing figure final. */
export function settleableUntil(mergedAt: string | null | undefined): string | null {
  const closesAt = Date.parse(mergedAt ?? "") + EVIDENCE_ORDERING_GRACE_MS;
  return Date.now() <= closesAt ? formatInstant(new Date(closesAt)) : null;
}

/** What an UNSETTLED row means at this moment. */
export function unsettledStatus(mergedAt: string): { label: string; explanation: string } {
  const until = settleableUntil(mergedAt);
  return until !== null ? {
    label: "Awaiting settlement",
    explanation: `The merge was recorded. The sponsor can settle the work until ${until}; without the settled label and its rationale comment by then it scores zero.`,
  } : {
    label: "Found · scored zero",
    explanation: "The sponsor did not set the points within fifteen minutes of the merge, so no credits moved. If the work was accepted, ask for a correction at the foot of the proof page; a moderator decides.",
  };
}
