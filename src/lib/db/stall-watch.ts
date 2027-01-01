import type { SqlClient } from "@/lib/db/types";

export const STALL_CHECK_INTERVAL_MS = 5_000;

export type ReplaceableClient = {
  sql: SqlClient;
  /** Rejects what the pool waits for; callers holding `sql` go on with a new pool. */
  replace: () => void;
  end: () => Promise<void>;
};

export function replaceableClient(open: () => SqlClient, onUse: () => void): ReplaceableClient {
  let current = open();
  const sql = new Proxy((() => undefined) as unknown as SqlClient, {
    apply(_target, _receiver, args) {
      onUse();
      return Reflect.apply(current as unknown as (...args: unknown[]) => unknown, undefined, args);
    },
    get(_target, key) {
      onUse();
      return Reflect.get(current, key) as unknown;
    },
  });
  return {
    sql,
    replace() {
      const stalled = current;
      current = open();
      void stalled.end({ timeout: 0 });
    },
    end: () => current.end(),
  };
}

export type StallWatch = { onUse: () => void; end: () => Promise<void> };

/** A query may rightly run for minutes, so only silence on a connection of its own gives the pools up. */
export function watchForStall(input: {
  openProbe: () => SqlClient;
  answerWithinSeconds: () => number;
  onStall: () => void;
}): StallWatch {
  let probe: SqlClient | undefined;
  let timer: NodeJS.Timeout | undefined;
  let checking = false;
  let usedSinceCheck = false;
  let stalled = false;
  let ended = false;

  function schedule(): void {
    if (ended || checking || timer !== undefined) return;
    timer = setTimeout(() => void check(), STALL_CHECK_INTERVAL_MS);
    timer.unref();
  }

  async function check(): Promise<void> {
    timer = undefined;
    usedSinceCheck = false;
    checking = true;
    probe ??= input.openProbe();
    const answered = await answersWithin(probe, input.answerWithinSeconds());
    checking = false;
    if (ended) return;
    if (!answered) {
      if (!stalled) console.error("The database accepts connections but does not answer; waiting queries were given up.");
      void probe.end({ timeout: 0 });
      probe = undefined;
      input.onStall();
    } else if (stalled) {
      console.info("The database answers again.");
    }
    stalled = !answered;
    if (stalled || usedSinceCheck) schedule();
  }

  return {
    onUse() {
      usedSinceCheck = true;
      schedule();
    },
    async end() {
      ended = true;
      clearTimeout(timer);
      await probe?.end({ timeout: 0 });
    },
  };
}

async function answersWithin(probe: SqlClient, seconds: number): Promise<boolean> {
  const answered = answers(probe);
  // One timer alone would expire on a blocked event loop although the answer has arrived.
  for (let waited = 0; waited < seconds; waited += 1) {
    let step: NodeJS.Timeout | undefined;
    const silent = new Promise<false>((resolve) => { step = setTimeout(() => resolve(false), 1_000); });
    if (await Promise.race([answered, silent])) return true;
    clearTimeout(step);
  }
  return false;
}

/** A refusal is an answer too. */
async function answers(probe: SqlClient): Promise<true> {
  for (;;) {
    try {
      await probe`select 1`;
      return true;
    } catch (error) {
      if ((error as { code?: unknown }).code !== "CONNECT_TIMEOUT") return true;
    }
  }
}
