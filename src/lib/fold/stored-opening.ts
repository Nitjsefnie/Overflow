import type { FoldIssue } from "@/lib/fold/repository-fold";

/** The immutable part of an opening that an earlier fold materialized. */
export type StoredOpening = Pick<FoldIssue, "openingSourceEventId" | "openingComparisonPoints" | "openingReservePoints">;

export function matchesStoredOpening(opening: StoredOpening, stored: StoredOpening): boolean {
  return opening.openingSourceEventId === stored.openingSourceEventId
    && opening.openingComparisonPoints === stored.openingComparisonPoints
    && opening.openingReservePoints === stored.openingReservePoints;
}
