import { fileURLToPath } from "node:url";
import { GenericContainer } from "testcontainers";
import { afterEach, expect, it, vi } from "vitest";
import { setup } from "../support/global-setup";
import { startPostgresContainer } from "../support/postgres-container";

const LOG_LINE = "the stalled container's own log line";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

async function sharedStartFailure(): Promise<string> {
  const provide = vi.fn();
  const specifications = [{ moduleId: fileURLToPath(import.meta.url) }];
  await setup({ provide, vitest: { getRelevantTestSpecifications: async () => specifications } });
  expect(provide).toHaveBeenCalledExactlyOnceWith("sharedPostgres", { error: expect.any(String) });
  return provide.mock.calls[0]![1].error;
}

const privateStartFailure = () => startPostgresContainer({
  database: "stalled_start",
  user: "stalled_start",
  initScripts: [{ name: "own_container.sql", content: "select 1;" }],
}).then(() => "the stalled container started", String);

it.each([
  ["shared", sharedStartFailure],
  ["private", privateStartFailure],
])("reports the pending check and the container's log when the %s server stalls", async (_path, startFailure) => {
  const start = GenericContainer.prototype.start;
  // Once: the library's own reaper starts through the same method.
  vi.spyOn(GenericContainer.prototype, "start").mockImplementationOnce(function (this: GenericContainer) {
    return start.call(this.withEntrypoint(["sh", "-c", `echo "${LOG_LINE}"; exec sleep infinity`]).withStartupTimeout(2000));
  });

  const failure = await startFailure();

  expect(failure).toMatch(/Log message "\/database system is ready .*\/" not received after 2000ms/);
  expect(failure).toMatch(new RegExp(`^\\+\\d+ms ${LOG_LINE}$`, "m"));
});

it.each([
  "Error starting userland proxy: listen tcp4 127.0.0.1:1: bind: address already in use",
  "failed to bind host port 127.0.0.1:46363/tcp: address already in use",
])("starts again on another port after Docker's %j", async (collision) => {
  const start = vi.spyOn(GenericContainer.prototype, "start")
    .mockRejectedValue(new Error("the second start's own failure"))
    .mockRejectedValueOnce(new Error(`(HTTP code 500) server error - driver failed programming external connectivity on endpoint postgres: ${collision}`));

  expect(await privateStartFailure()).toContain("the second start's own failure");
  expect(start).toHaveBeenCalledTimes(2);
});

it("pulls again after the registry refused, and gives up after the third refusal", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  const failureAfter = async (milliseconds: number) => {
    const failure = sharedStartFailure();
    await vi.advanceTimersByTimeAsync(milliseconds);
    return failure;
  };
  const refusal = 'server error - failed to resolve reference "docker.io/library/postgres": failed to authorize: connection reset by peer';
  const start = vi.spyOn(GenericContainer.prototype, "start").mockRejectedValue(new Error("the next start's own failure"))
    .mockRejectedValueOnce(new Error(refusal));
  expect(await failureAfter(2_000)).toContain("the next start's own failure");
  expect(start).toHaveBeenCalledTimes(2);

  start.mockRejectedValue(new Error(refusal));
  expect(await failureAfter(10_000)).toContain("connection reset by peer");
  expect(start).toHaveBeenCalledTimes(5);
});
