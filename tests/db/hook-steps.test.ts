import { afterEach, expect, it, vi } from "vitest";
import { runHookSteps } from "../support/hook-steps";

afterEach(() => vi.useRealTimers());

it("names the running step and each finished step's time when the hook runs out of time", async () => {
  vi.useFakeTimers();
  const outcome = runHookSteps(async (step) => {
    await step("start postgres container", () => new Promise((resolve) => setTimeout(resolve, 3_000)));
    await step("apply migrations", () => new Promise(() => {}));
  }, 10_000).catch((error: Error) => error.message);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await Promise.race([outcome, "pending"])).toBe('beforeAll timed out after 10000 ms in step "apply migrations" (running 7.0 s); finished: "start postgres container" 3.0 s');
});

it("resolves a body that finishes in time and leaves no timer pending", async () => {
  vi.useFakeTimers();
  await expect(runHookSteps(async (step) => step("only", async () => undefined), 10_000)).resolves.toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});
