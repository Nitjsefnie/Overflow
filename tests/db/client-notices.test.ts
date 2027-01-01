import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const databaseUrl = "postgres://overflow:overflow@127.0.0.1:1/overflow";
const client = Object.assign(vi.fn(async () => []), { end: vi.fn(async () => {}) });
const factory = vi.fn<(url: string, options: Record<string, unknown>) => typeof client>(() => client);

describe("shared database client", () => {
  let clientModule: typeof import("../../src/lib/db/client");

  beforeEach(async () => {
    vi.stubEnv("OVERFLOW_DATABASE_URL", databaseUrl);
    factory.mockClear();
    vi.resetModules();
    vi.doMock("postgres", () => ({ default: factory }));
    clientModule = await import("../../src/lib/db/client");
  });

  afterEach(async () => {
    try {
      await clientModule.closeSql();
    } finally {
      vi.useRealTimers();
      vi.doUnmock("postgres");
      vi.resetModules();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });

  it("routes notices from both shared pools as readable one-line stderr messages", () => {
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    clientModule.getSql();
    clientModule.getCoordinationSql();

    const onnoticeHandlers = factory.mock.calls.map(([, options]) =>
      (options as { onnotice?: (notice: unknown) => void }).onnotice,
    );

    expect(onnoticeHandlers).toHaveLength(2);
    expect(onnoticeHandlers.every((handler) => typeof handler === "function")).toBe(true);
    const notice = { severity_local: "NOTICE", severity: "NOTICE", code: "42P07", message: "relation already exists,\nskipping" };
    for (const onnotice of onnoticeHandlers) onnotice?.(notice);

    expect(stderrWrite.mock.calls).toEqual([
      ["NOTICE: relation already exists, skipping\n"],
      ["NOTICE: relation already exists, skipping\n"],
    ]);
    expect(consoleLog).not.toHaveBeenCalled();
  });

  it("probes the server its pools were opened on, whatever the environment names by then", async () => {
    vi.useFakeTimers();
    await clientModule.getSql()`select 1`;
    vi.stubEnv("OVERFLOW_DATABASE_URL", "postgres://overflow:overflow@127.0.0.1:1/opened_later");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(factory.mock.calls.map(([url, { max }]) => [url, max])).toEqual([[databaseUrl, 10], [databaseUrl, 1]]);
  });
});
