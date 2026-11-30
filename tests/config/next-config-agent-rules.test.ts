import { describe, expect, it } from "vitest";
import config from "../../next.config";

describe("Next.js agent behaviour", () => {
  it("generates no agent rule files and makes no registry upgrade check", () => {
    expect([config.agentRules, config.experimental?.agentUpgrade]).toEqual([false, false]);
  });
});
