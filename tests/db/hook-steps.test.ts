import { afterEach, expect, it, vi } from "vitest";
import { runHookSteps } from "../support/hook-steps";

afterEach(() => vi.useRealTimers());

it("names the running step and each finished step's time when the hook runs out of time", async () => {
  vi.useFakeTimers();
  const outcome = runHookSteps(async (step) => {
    const ms = await step("start postgres container", () => new Promise<number>((resolve) => setTimeout(() => resolve(3_000), 3_000)));
    await step("create schema", () => new Promise((resolve) => setTimeout(resolve, ms)));
    await step("apply migrations", () => new Promise(() => {}));
  }, 10_000).catch((error: Error) => error.message);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await Promise.race([outcome, "pending"])).toBe('beforeAll timed out after 10000 ms in step "apply migrations" (running 4.0 s); finished: "start postgres container" 3.0 s, "create schema" 3.0 s');
});

it("settles with the body's own outcome when it finishes in time and leaves no timer pending", async () => {
  vi.useFakeTimers();
  await expect(runHookSteps(async (step) => step("only", async () => undefined), 10_000)).resolves.toBeUndefined();
  await expect(runHookSteps(async () => { throw new Error("container refused"); }, 10_000)).rejects.toThrow("container refused");
  expect(vi.getTimerCount()).toBe(0);
});
