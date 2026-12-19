import { beforeAll } from "vitest";

// vitest.config.ts's hookTimeout: test code cannot read vitest's resolved value.
const HOOK_TIMEOUT_MS = 120_000;

export type HookStep = <T>(name: string, run: () => Promise<T>) => Promise<T>;

// Fires a second before vitest's hook timeout, so this named error is the one reported.
export function beforeAllSteps(body: (step: HookStep) => Promise<unknown>, deadlineMs = HOOK_TIMEOUT_MS): void {
  beforeAll(() => runHookSteps(body, deadlineMs), deadlineMs + 1_000);
}

export async function runHookSteps(body: (step: HookStep) => Promise<unknown>, deadlineMs: number): Promise<void> {
  const finished: string[] = [];
  let running = () => "between steps";
  const seconds = (start: number) => `${((Date.now() - start) / 1000).toFixed(1)} s`;
  const step: HookStep = async (name, run) => {
    const start = Date.now();
    running = () => `in step "${name}" (running ${seconds(start)})`;
    const value = await run();
    finished.push(`"${name}" ${seconds(start)}`);
    running = () => "between steps";
    return value;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([body(step), new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`beforeAll timed out after ${deadlineMs} ms ${running()}; finished: ${finished.join(", ") || "none"}`)), deadlineMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}
