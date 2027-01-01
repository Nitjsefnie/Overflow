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
    explanation: "Found and scored zero: the merge was recorded, but the settled label or its rationale comment was missing or landed outside the evidence window, so no credits moved.",
  };
}
