import { expect, it, vi } from "vitest";
import { reconcileRepository } from "@/lib/fold/reconcile";
import { RECONCILIATION_EVIDENCE_FORMAT } from "@/lib/fold/reconciliation-evidence";
import { checkSweepRequestBudget } from "@/lib/fold/sweep-request-budget";
import { reconciliationDependencies, verifiedRepository } from "../support/reconciliation-fixtures";
import { memoryPass } from "./reconciliation-walk-fixture";

for (const reason of [undefined, "SWEEP", "REDERIVATION", "WEBHOOK", "REGISTRATION", "OVERRIDE"] as const) {
  for (const diffOnly of [false, true]) for (const sweepDefined of [false, true]) for (const safeCache of [false, true]) {
    it(`selects the resumable walk for ${reason}, diffOnly=${diffOnly}, sweep=${sweepDefined}, cache=${safeCache}`, async () => {
      const walk = vi.fn(async () => ({ status: "completed" as const, issues: [], pullRequests: [], missingDisputePrIds: new Set<number>() }));
      const deps = reconciliationDependencies({ github: { walkReconciliation: walk, listIssues: vi.fn(async () => []) } });
      const at = new Date("2030-01-01T00:00:00Z");
      deps.now = () => at;
      deps.store.getSponsorBacklog = async () => diffOnly ? Number.MAX_SAFE_INTEGER : 0;
      deps.store.getReconciliationEvidence = async () => safeCache ? {
        version: 1, formatVersion: RECONCILIATION_EVIDENCE_FORMAT, omittedOversizedFacts: 0,
        checkpoint: at, lastFullPassAt: at, lastOpenListingAt: null, issues: [], pullRequests: [],
      } : null;
      const openPass = vi.fn(async (input: Parameters<NonNullable<typeof deps.sweep>["openPass"]>[0]) => ({ ...memoryPass(), ...input }));
      const spend = vi.fn(async () => null);
      deps.github.getRepositoryById = async () => { await checkSweepRequestBudget(); return verifiedRepository(); };
      if (sweepDefined) deps.sweep = { spend, discardPass: async () => {}, openPass };
      const result = await reconcileRepository(deps, "repository", { reason, rederive: true });
      const budgetBound = reason === "SWEEP" || (reason === "REDERIVATION" && diffOnly);
      const imports = reason === "REGISTRATION" && !safeCache;
      const permitsFull = reason === undefined || budgetBound || imports;
      const needsWalk = sweepDefined && (budgetBound || imports);
      if (!permitsFull && !safeCache) {
        expect(result).toMatchObject({ skipped: true, sweepPending: true });
        expect(deps.github.listIssues).not.toHaveBeenCalled();
        expect(walk).not.toHaveBeenCalled();
      } else {
        expect(result.skipped).toBe(false);
        expect(walk).toHaveBeenCalledTimes(needsWalk ? 1 : 0);
        expect(deps.github.listIssues).toHaveBeenCalledTimes(needsWalk ? 0 : 1);
      }
      expect(openPass).toHaveBeenCalledTimes(needsWalk ? 1 : 0);
      // A registration's import runs outside the sweep budget.
      expect(spend).toHaveBeenCalledTimes(sweepDefined && budgetBound ? 1 : 0);
    });
  }
}
