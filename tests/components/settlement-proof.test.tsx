/** @vitest-environment jsdom */

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterAll, describe, expect, it, vi } from "vitest";
import SettlementProofPage from "@/app/settlements/[id]/page";
import { UNLABELLED_POINTS } from "@/lib/overrides/unlabelled-points";

// Rebind cached consumers to this file's mocks when workers are shared.
vi.hoisted(() => { vi.resetModules(); });
afterAll(() => { vi.resetModules(); });

const { sql, redirect, refresh } = vi.hoisted(() => ({ sql: vi.fn(), redirect: vi.fn(), refresh: vi.fn() }));

vi.mock("next/navigation", () => ({ redirect, useRouter: () => ({ refresh }) }));

vi.mock("@/lib/db/client", () => ({ getSql: () => sql }));
vi.mock("@/lib/dashboard/session", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/dashboard/session")>(),
  requireMemberPageSession: async () => ({
    user: { id: "member-1", role: "MEMBER", name: "Member" },
  }),
}));

const settlementRow = {
  id: "settlement-1",
  status: "SETTLED",
  repository_name: "co-op/harbour",
  opening_name: "Offer band",
  actual_name: "Delivered band",
  issue_number: 17,
  issue_title: "Repair the tide gate",
  issue_url: "https://github.com/co-op/harbour/issues/17",
  opening_label: "shoal",
  settled_label: "landed/4",
  settled_label_event_id: "label-event-1",
  settled_label_actor_login: "sponsor",
  settled_label_applied_at: "2026-09-05T10:00:00.000Z",
  settled_rationale_comment_id: "rationale-1",
  settled_rationale_actor_login: "sponsor",
  settled_rationale_commented_at: "2026-09-05T10:00:00.000Z",
  pull_request_number: 18,
  pull_request_title: "Repair the gate",
  pull_request_url: "https://github.com/co-op/harbour/pull/18",
  merge_commit_oid: "0123456789abcdef0123456789abcdef01234567",
  merged_at: "2026-09-05T11:00:00.000Z",
  proof_sha256: "a".repeat(64),
  opening_comparison_points: 7,
  settled_points: 4,
  review_rounds: 1,
  credits: 3,
  balance_effect: 3,
  settled_at: "2026-09-05T11:00:00.000Z",
};

function respondWith(corrections: unknown[] | Error) {
  sql.mockImplementation(async (strings: TemplateStringsArray) => {
    const text = strings.join("?");
    if (text.includes("from settlement_override_requests")) {
      if (corrections instanceof Error) {
        throw corrections;
      }
      return corrections;
    }
    if (text.includes("from settlements")) {
      return [settlementRow];
    }
    throw new Error(`Unexpected query: ${text}`);
  });
}

const settlementParams = { params: Promise.resolve({ id: "settlement-1" }) };

describe("settlement proof page", () => {
  it("distinguishes declined, empty, and unreadable correction history while keeping the proof and recourse", async () => {
    respondWith([{
      id: "request-1",
      issue_id: "issue-1",
      requester_id: "member-1",
      reason: "The settled label was recorded late.",
      state: "DECLINED",
      settled_points: null,
      decided_by_id: "moderator-1",
      decision_reason: "The recorded evidence stands.",
      created_at: "2026-09-05T12:00:00.000Z",
      decided_at: "2026-09-05T13:00:00.000Z",
    }]);
    render(await SettlementProofPage(settlementParams));
    expect(screen.getByText("Declined")).toBeVisible();
    expect(screen.getByRole("article", { name: "co-op/harbour settlement" })).toBeVisible();

    cleanup();
    respondWith([]);
    render(await SettlementProofPage(settlementParams));
    const emptyRecourse = screen.getByRole("region", { name: "Is this settlement wrong?" }).textContent;
    const emptyHistoryProof = screen.getByRole("article", { name: "co-op/harbour settlement" }).outerHTML;
    expect(screen.getByText("No correction has been requested for this settlement.")).toBeVisible();
    expect(screen.getByRole("article", { name: "co-op/harbour settlement" })).toBeVisible();

    cleanup();
    respondWith(new Error("Correction history unavailable"));
    render(await SettlementProofPage(settlementParams));

    const failedRecourse = screen.getByRole("region", { name: "Is this settlement wrong?" });
    expect.soft(failedRecourse.textContent).not.toBe(emptyRecourse);
    expect.soft(within(failedRecourse).queryByText(/correction history.*settlement.*could not be loaded/i)).toBeVisible();
    expect.soft(within(failedRecourse).queryByText(/No correction has been requested/)).toBeNull();
    const proof = screen.getByRole("article", { name: "co-op/harbour settlement" });
    expect(proof).toBeVisible();
    expect(proof.outerHTML).toBe(emptyHistoryProof);
    expect(within(proof).getByText("Delivered band").nextElementSibling).toHaveTextContent("landed/4 · 4");
    expect(screen.getByRole("button", { name: "Report this settlement as incorrect" })).toBeVisible();
  });

  it.each([
    ["while the sponsor can still settle the work", 15, "Awaiting settlement", /until 2026-09-05 11:15 UTC/],
    ["once the window has closed", 16, "Found · scored zero", /scored zero: the merge was recorded/],
  ])("names an unsettled merge's state %s", async (_name, minutes, label, explanation) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(settlementRow.merged_at) + minutes * 60_000 });
    try {
      sql.mockImplementation(async (strings: TemplateStringsArray) => strings.join("?").includes("from settlement_override_requests")
        ? [] : [{ ...settlementRow, status: "UNSETTLED", settled_label: null, settled_points: null, credits: 0, balance_effect: 0 }]);
      render(await SettlementProofPage(settlementParams));
    } finally { vi.useRealTimers(); }

    const proof = within(screen.getByRole("article", { name: "co-op/harbour settlement" }));
    expect(proof.getByText("Delivered band").nextElementSibling?.textContent).toBe(label);
    expect(proof.getByText(explanation)).toBeVisible();
  });

  it("tells a team's lead whose balance holds the credits, and offers no correction", async () => {
    sql.mockImplementation(async (strings: TemplateStringsArray) => {
      if (strings.join("?").includes("from settlement_override_requests")) throw new Error("a lead has no correction history");
      return [{ ...settlementRow, balance_effect: 0, team_name: "Harbour crew", viewer_can_request_correction: false }];
    });
    render(await SettlementProofPage(settlementParams));

    expect(screen.getByText(/^3 credits went to the balance of the team Harbour crew/)).toBeVisible();
    expect(screen.queryByRole("region", { name: "Is this settlement wrong?" })).toBeNull();
  });

  it.each([["dependabot", /^A bot did this work/], ["(data subject removal)", /^The contributor's data was removed/]])(
    "says that the credits for the work of %s never move", async (login, explanation) => {
      sql.mockImplementation(async (strings: TemplateStringsArray) => strings.join("?").includes("from settlement_override_requests")
        ? [] : [{ ...settlementRow, status: "UNCLAIMED", balance_effect: 0, creditor_github_login: login, creditor_github_user_id: null }]);
      render(await SettlementProofPage(settlementParams));

      expect(screen.getByText(explanation)).toBeVisible();
      expect(screen.getByText("Credits that do not move").nextElementSibling).toHaveTextContent("3");
      expect(screen.queryByText(/signs in/)).toBeNull();
    });

  // A granted correction prices the work and leaves the issue's label null.
  it("reads a settled figure that no GitHub label backs as unlabelled, not as awaiting settlement", async () => {
    sql.mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join("?").includes("from settlement_override_requests") ? [] : [{
        ...settlementRow, settled_label: null, settled_label_event_id: null, settled_label_actor_login: null,
        settled_label_applied_at: null, settled_rationale_comment_id: null, settled_rationale_actor_login: null,
        settled_rationale_commented_at: null,
      }]);
    render(await SettlementProofPage(settlementParams));

    const proof = screen.getByRole("article", { name: "co-op/harbour settlement" });
    expect(within(proof).getByText("Delivered band").nextElementSibling).toHaveTextContent(`${UNLABELLED_POINTS} · 4`);
    expect(within(proof).queryByText("unsettled")).toBeNull();
  });

  it("offers ledger recovery without reading corrections when the settlement proof query fails", async () => {
    sql.mockClear();
    sql.mockImplementation(async (strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("from settlements")) {
        throw new Error("Settlement proof query unavailable");
      }
      if (text.includes("from settlement_override_requests")) {
        return [];
      }
      throw new Error(`Unexpected query: ${text}`);
    });

    render(await SettlementProofPage(settlementParams));

    const recovery = screen.getByRole("region", { name: /settlement proof.*could not be loaded/i });
    expect(recovery).toBeVisible();
    expect(within(recovery).getByRole("link")).toHaveAttribute("href", "/dashboard");
    const queries = sql.mock.calls.map(([strings]) => (strings as TemplateStringsArray).join("?"));
    expect(queries).toEqual([expect.stringContaining("from settlements")]);
    expect(queries.some((query) => query.includes("from settlement_override_requests"))).toBe(false);
  });

  it("names an unclaimed proof's credits pending and keeps a settled proof's credits moved", async () => {
    sql.mockImplementation(async (strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("from settlement_override_requests")) {
        return [];
      }
      if (text.includes("from settlements")) {
        return [{ ...settlementRow, status: "UNCLAIMED" }];
      }
      throw new Error(`Unexpected query: ${text}`);
    });
    render(await SettlementProofPage(settlementParams));

    const unclaimed = screen.getByRole("article", { name: "co-op/harbour settlement" });
    expect(within(unclaimed).queryByText("Credits moved")).toBeNull();
    expect(within(unclaimed).getByText("Credits waiting for the contributor to sign in")).toBeVisible();
    // The figure itself is unchanged; only what the ledger calls it is.
    expect(within(unclaimed).getByText("Credits waiting for the contributor to sign in").nextElementSibling).toHaveTextContent("3");

    cleanup();
    sql.mockImplementation(async (strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("from settlement_override_requests")) {
        return [];
      }
      if (text.includes("from settlements")) {
        return [settlementRow];
      }
      throw new Error(`Unexpected query: ${text}`);
    });
    render(await SettlementProofPage(settlementParams));

    const settled = screen.getByRole("article", { name: "co-op/harbour settlement" });
    expect(within(settled).getByText("Credits moved")).toBeVisible();
    expect(within(settled).queryByText("Credits waiting for the contributor to sign in")).toBeNull();
  });

  it("names a donated proof's credits donated, with the figure unchanged", async () => {
    sql.mockImplementation(async (strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("from settlement_override_requests")) {
        return [];
      }
      if (text.includes("from settlements")) {
        return [{ ...settlementRow, status: "DONATED", balance_effect: 0 }];
      }
      throw new Error(`Unexpected query: ${text}`);
    });
    render(await SettlementProofPage(settlementParams));

    const donated = screen.getByRole("article", { name: "co-op/harbour settlement" });
    expect(within(donated).queryByText("Credits moved")).toBeNull();
    expect(within(donated).getByText("Credits donated").nextElementSibling).toHaveTextContent("3");
  });

  it("rounds the signed balance effect to the digits a reader uses", async () => {
    sql.mockImplementation(async (strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("from settlement_override_requests")) {
        return [];
      }
      if (text.includes("from settlements")) {
        return [{ ...settlementRow, balance_effect: -4 / 7 }];
      }
      throw new Error(`Unexpected query: ${text}`);
    });
    render(await SettlementProofPage(settlementParams));

    const effect = screen.getByText("Your signed balance effect").nextElementSibling;
    expect(effect).toHaveTextContent(/^−0\.57$/);
    expect(effect).not.toHaveTextContent("−0.5714285714285714");
  });

  it("says that a granted dispute took the credits back", async () => {
    sql.mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join("?").includes("from settlement_override_requests") ? [] : [{ ...settlementRow, dispute_granted: true }]);
    render(await SettlementProofPage(settlementParams));

    expect(screen.getByText("Your signed balance effect").nextElementSibling).toHaveTextContent(/^0 · reversed/);
  });

  it("keeps the shared formatter's en-US grouping for a large negative balance effect", async () => {
    sql.mockImplementation(async (strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("from settlement_override_requests")) {
        return [];
      }
      if (text.includes("from settlements")) {
        return [{ ...settlementRow, balance_effect: -1234.5 }];
      }
      throw new Error(`Unexpected query: ${text}`);
    });
    render(await SettlementProofPage(settlementParams));

    const effect = screen.getByText("Your signed balance effect").nextElementSibling;
    expect(effect).toHaveTextContent(/^−1,234\.5$/);
    expect(effect).not.toHaveTextContent("−1234.5");
  });

  it("drops a data-carried catalog name from both proof cells' values", async () => {
    sql.mockImplementation(async (strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("from settlement_override_requests")) {
        return [];
      }
      if (text.includes("from settlements")) {
        return [{
          ...settlementRow,
          opening_name: "perceived difficulty",
          actual_name: "difficulty experienced",
          opening_label: "perceived difficulty: 3",
          settled_label: "difficulty experienced: 4",
        }];
      }
      throw new Error(`Unexpected query: ${text}`);
    });
    render(await SettlementProofPage(settlementParams));

    const opening = screen.getByText("perceived difficulty").nextElementSibling;
    expect(opening).toHaveTextContent(/^3 · 7$/);
    expect(opening).not.toHaveTextContent("perceived difficulty");

    const settled = screen.getByText("difficulty experienced").nextElementSibling;
    expect(settled).toHaveTextContent(/^4 · 4$/);
    expect(settled).not.toHaveTextContent("difficulty experienced");
  });

  it("leaves a label whole when only the fallback term would name its prefix", async () => {
    sql.mockImplementation(async (strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("from settlement_override_requests")) {
        return [];
      }
      if (text.includes("from settlements")) {
        return [{
          ...settlementRow,
          opening_name: undefined,
          actual_name: undefined,
          opening_label: "Opening comparison: 3",
          settled_label: "Settled points: 4",
          opening_comparison_points: 3,
          settled_points: 4,
        }];
      }
      throw new Error(`Unexpected query: ${text}`);
    });
    render(await SettlementProofPage(settlementParams));

    const opening = screen.getByText("Opening comparison").nextElementSibling;
    expect(opening).toHaveTextContent(/^Opening comparison: 3 · 3$/);

    const settled = screen.getByText("Settled points").nextElementSibling;
    expect(settled).toHaveTextContent(/^Settled points: 4 · 4$/);
  });
});
