import type { ReconciliationSweepSummary } from "@/lib/fold/sweep";

export const SWEEP_SUMMARY_INTERVAL_MS = 60 * 60_000;

export class SweepSummaryLogger {
  #now: () => number;
  #lastEmitAt = -Infinity;
  #idleSweeps = 0;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  record(summary: ReconciliationSweepSummary): void {
    const now = this.#now();
    // `gone` stays above zero while nothing happens.
    const idle = summary.attempted === 0 && !summary.measured && !summary.measureFailed;
    if (idle && now - this.#lastEmitAt < SWEEP_SUMMARY_INTERVAL_MS) {
      this.#idleSweeps += 1;
      return;
    }
    // The console would break the object over lines.
    console.info("Reconciliation sweep", JSON.stringify({ ...summary, idleSweeps: this.#idleSweeps }));
    this.#idleSweeps = 0;
    this.#lastEmitAt = now;
  }
}
