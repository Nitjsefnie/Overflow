import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_MISSED_DELIVERIES, MISSED_DELIVERY_QUEUE_DELAY_MS, MissedDeliveries, type MissedDelivery } from "@/lib/webhooks/missed-deliveries";

const a = { hook: "a" };
const b = { githubAppRepositoryId: 2 };

describe("repositories whose deliveries failed", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const pass = () => vi.advanceTimersByTimeAsync(MISSED_DELIVERY_QUEUE_DELAY_MS);

  it("are queued once each, again after every failed attempt, and then no more", async () => {
    const queue = vi.fn(async (_missed: MissedDelivery[]) => {}).mockRejectedValueOnce(new Error("down")).mockRejectedValueOnce(new Error("down"));
    const missed = new MissedDeliveries(queue);
    missed.record(a);
    missed.record({ ...a });
    await pass();
    missed.record(b);
    await pass();
    await pass();
    await pass();
    expect(queue.mock.calls).toEqual([[[a]], [[a, b]], [[a, b]]]);
  });

  it("are queued again when a delivery fails while they are being queued", async () => {
    let finish = () => {};
    const queue = vi.fn(async (_missed: MissedDelivery[]) => {}).mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
    const missed = new MissedDeliveries(queue);
    missed.record(a);
    await pass();
    missed.record(a);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    await pass();
    expect(queue.mock.calls).toEqual([[[a]], [[a]]]);
  });

  it("are kept up to a bound", async () => {
    const queue = vi.fn(async (_missed: MissedDelivery[]) => {});
    const missed = new MissedDeliveries(queue);
    for (let id = 0; id <= MAX_MISSED_DELIVERIES; id += 1) missed.record({ githubAppRepositoryId: id });
    await pass();
    expect(queue.mock.calls[0]![0]).toHaveLength(MAX_MISSED_DELIVERIES);
  });
});
