import { describe, expect, it } from "vitest";
import { enforcementStateLabel, signInExplanation, visibilityLabel, waitingExplanation } from "@/lib/dashboard/labels";

it.each([
  [0, "Priced at 0 credits, so nothing leaves your balance when the contributor signs in."],
  [1, "Priced at 1 credit. It leaves your balance when the contributor signs in to Overflow with, or links, the account that did the work."],
  [3, "Priced at 3 credits. They leave your balance when the contributor signs in to Overflow with, or links, the account that did the work."],
])("says what waiting work of %i credits will cost", (credits, text) => {
  expect(waitingExplanation({ credits, neverClaimed: null })).toBe(text);
});

it.each([
  [-3, "The contributor signed in on 2026-12-30 09:12 UTC. 3 credits left your balance then."],
  [1, "You signed in on 2026-12-30 09:12 UTC. 1 credit entered your balance then."],
  [0, null],
])("says when a sign-in moved a balance by %i", (balanceEffect, text) => {
  expect(signInExplanation({ claimedAt: "2026-12-30T09:12:00.000Z", balanceEffect })).toBe(text);
  expect(signInExplanation({ claimedAt: null, balanceEffect })).toBeNull();
});

describe("visibilityLabel", () => {
  it("reads PUBLIC as Public", () => {
    expect(visibilityLabel("PUBLIC")).toBe("Public");
  });

  it("reads PRIVATE as Private", () => {
    expect(visibilityLabel("PRIVATE")).toBe("Private");
  });

  it("reads a value the schema does not admit as Unknown", () => {
    expect(visibilityLabel("INTERNAL")).toBe("Unknown");
  });
});

describe("enforcementStateLabel", () => {
  it("reads ACTIVE as Active", () => {
    expect(enforcementStateLabel("ACTIVE")).toBe("Active");
  });

  it("reads UNDER_AUDIT as Under audit", () => {
    expect(enforcementStateLabel("UNDER_AUDIT")).toBe("Under audit");
  });

  it("reads WARNED as Warned", () => {
    expect(enforcementStateLabel("WARNED")).toBe("Warned");
  });

  it("reads RECALIBRATING as Recalibrating", () => {
    expect(enforcementStateLabel("RECALIBRATING")).toBe("Recalibrating");
  });

  it("reads BANNED as Banned", () => {
    expect(enforcementStateLabel("BANNED")).toBe("Banned");
  });

  it("reads a state the schema does not admit as Unknown", () => {
    expect(enforcementStateLabel("SUSPENDED")).toBe("Unknown");
  });
});
