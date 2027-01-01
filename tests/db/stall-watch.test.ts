import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { replaceableClient, watchForStall } from "@/lib/db/stall-watch";
import type { SqlClient } from "@/lib/db/types";

const connectTimeout = Object.assign(new Error("connect"), { code: "CONNECT_TIMEOUT" });
const refused = Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
const silence = () => new Promise<never>(() => {});

/** A client whose queries settle as `answer` says, with the ends it received. */
function fakeClient(answer: () => Promise<unknown>) {
  const end = vi.fn(async () => {});
  return { end, sql: Object.assign(vi.fn(answer), { end }) as unknown as SqlClient };
}

describe("the watch for a database that stops answering", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function watch(answer: () => Promise<unknown>) {
    const probe = fakeClient(answer);
    const openProbe = vi.fn(() => probe.sql);
    const onStall = vi.fn();
    return { probe, openProbe, onStall, ...watchForStall({ openProbe, answerWithinSeconds: () => 10, onStall }) };
  }

  it.each([
    ["answers", async () => []],
    ["refuses", async () => { throw refused; }],
  ])("keeps the pools while the server %s, however long they have waited", async (_case, answer) => {
    const { onUse, onStall, probe } = watch(answer);
    for (let minute = 0; minute < 3; minute += 1) {
      onUse();
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(probe.sql).toHaveBeenCalledTimes(3);
    expect(onStall).not.toHaveBeenCalled();
  });

  it.each([
    ["an open connection stays silent", silence],
    ["every new connection times out", () => new Promise<never>((_resolve, reject) => { setTimeout(() => reject(connectTimeout), 5_000); })],
  ])("gives the pools up within 15 s when %s", async (_case, answer) => {
    const { onUse, onStall, probe } = watch(answer);
    onUse();
    await vi.advanceTimersByTimeAsync(14_900);
    expect(onStall).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(onStall).toHaveBeenCalledTimes(1);
    expect(probe.end).toHaveBeenCalledWith({ timeout: 0 });
  });

  it("reports one outage once and its end, without further use", async () => {
    let up = false;
    const { onUse, onStall, openProbe } = watch(() => (up ? Promise.resolve([]) : silence()));
    onUse();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(onStall).toHaveBeenCalledTimes(2);
    expect(openProbe).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenCalledTimes(1);
    up = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onStall).toHaveBeenCalledTimes(2);
    expect(console.info).toHaveBeenCalledExactlyOnceWith("The database answers again.");
  });

  it("asks nothing when unused, and nothing after its end", async () => {
    const { onUse, openProbe, end } = watch(async () => []);
    await vi.advanceTimersByTimeAsync(60_000);
    onUse();
    await end();
    onUse();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(openProbe).not.toHaveBeenCalled();
  });
});

describe("a replaceable client", () => {
  it("moves a reference taken earlier to the new pool and ends the old one at once", async () => {
    const [first, second] = [fakeClient(async () => ["first"]), fakeClient(async () => ["second"])];
    const open = vi.fn(() => first.sql).mockReturnValueOnce(first.sql).mockReturnValueOnce(second.sql);
    const onUse = vi.fn();
    const client = replaceableClient(open, onUse);
    const held = client.sql;
    expect(await held`select 1`).toEqual(["first"]);
    client.replace();
    expect(await held`select 1`).toEqual(["second"]);
    expect(first.end).toHaveBeenCalledExactlyOnceWith({ timeout: 0 });
    expect(onUse).toHaveBeenCalledTimes(2);
    await client.end();
    expect(second.end).toHaveBeenCalledExactlyOnceWith();
  });
});
