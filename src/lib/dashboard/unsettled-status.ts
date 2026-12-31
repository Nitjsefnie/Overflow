import { EVIDENCE_ORDERING_GRACE_MS } from "@/lib/fold/repository-fold";
import { formatInstant } from "@/lib/format-instant";

/** What an UNSETTLED row means at this moment: a zero is final only once the sponsor's window after the merge has closed. */
export function unsettledStatus(mergedAt: string): { label: string; explanation: string } {
  const closesAt = Date.parse(mergedAt) + EVIDENCE_ORDERING_GRACE_MS;
  return Date.now() <= closesAt ? {
    label: "Awaiting settlement",
    explanation: `The merge was recorded. The sponsor can settle the work until ${formatInstant(new Date(closesAt))}; without the settled label and its rationale comment by then it scores zero.`,
  } : {
    label: "Found · scored zero",
    explanation: "Found and scored zero: the merge was recorded, but the settled label or its rationale comment was missing or landed outside the evidence window, so no credits moved.",
  };
}
