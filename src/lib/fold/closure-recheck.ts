import type { GitHubSubject } from "@/lib/github/types";

export const CLOSURE_RECHECK_LIMIT = 50;

// The ids after the cursor first, then from the lowest: N candidates are all read within ceil(N / limit) re-checks.
export function closureRecheck(candidates: readonly GitHubSubject[], cursor: number | null): { subjects: GitHubSubject[]; cursor: number | null } {
  const sorted = [...candidates].sort((left, right) => left.id - right.id);
  const after = sorted.findIndex(({ id }) => cursor === null || id > cursor);
  const subjects = (after < 0 ? sorted : [...sorted.slice(after), ...sorted.slice(0, after)]).slice(0, CLOSURE_RECHECK_LIMIT);
  return { subjects, cursor: subjects.at(-1)?.id ?? cursor };
}
