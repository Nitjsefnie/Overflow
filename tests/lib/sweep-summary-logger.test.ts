import { afterEach, expect, it, vi } from "vitest";
import { SweepSummaryLogger } from "@/lib/logging/sweep-summary-logger";

afterEach(() => { vi.restoreAllMocks(); });

it("writes one line for a sweep that did something and counts idle sweeps into the next line, one an hour at least", () => {
  const lines: unknown[] = [];
  vi.spyOn(console, "info").mockImplementation((_, line) => { lines.push(line); });
  let now = 0;
  const logger = new SweepSummaryLogger(() => now);
  const idle = { attempted: 0, enqueued: 0, failed: 0, measured: 0, measureFailed: 0, gone: 1 };
  const line = (change: object, idleSweeps: number) => JSON.stringify({ ...idle, ...change, idleSweeps });

  for (let sweep = 0; sweep < 3; sweep += 1) logger.record(idle);
  expect(lines.splice(0)).toEqual([line({}, 0)]); // the startup sweep shows that the sweep runs

  for (const work of [{ attempted: 1, enqueued: 1 }, { attempted: 1, failed: 1 }, { measured: 1 }, { measureFailed: 1 }]) {
    logger.record({ ...idle, ...work });
    logger.record(idle);
  }
  expect(lines.splice(0)).toEqual([line({ attempted: 1, enqueued: 1 }, 2), line({ attempted: 1, failed: 1 }, 1), line({ measured: 1 }, 1), line({ measureFailed: 1 }, 1)]);

  now = 3_599_999;
  logger.record(idle);
  expect(lines).toEqual([]);
  now += 1;
  logger.record(idle);
  expect(lines).toEqual([line({}, 2)]);
});
