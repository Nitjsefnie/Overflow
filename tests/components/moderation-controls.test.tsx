/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { ClosedPrDisputeDecisionControl } from "@/components/closed-pr-dispute-decision";
import {
  BanReversalControl,
  ModerationControls,
  RecalibrationCreditAdjustmentControl,
  RecalibrationPlanControl,
} from "@/components/moderation-controls";
import { SanctionContestDecisionControl } from "@/components/sanction-contest-decision";
import { SanctionContestRequestForm } from "@/components/sanction-contest-request";
import { SettlementOverrideDecision } from "@/components/settlement-override-decision";
import { SettlementOverrideRequestForm } from "@/components/settlement-override-request";
import { MAX_REASON_LENGTH } from "@/lib/validation/reason";

// Rebind cached consumers to this file's mocks when workers are shared.
vi.hoisted(() => { vi.resetModules(); });
afterAll(() => { vi.resetModules(); });

const { redirect, refresh } = vi.hoisted(() => ({ redirect: vi.fn(), refresh: vi.fn() }));

vi.mock("next/navigation", () => ({ redirect, useRouter: () => ({ refresh }) }));

const auditId = "00000000-0000-4000-8000-000000000004";
const accountId = "00000000-0000-4000-8000-000000000007";
const reversalTargetId = "00000000-0000-4000-8000-000000000008";
const plan = "Review ten completed contributions before new sponsorship.";
const reversalReason = "The flagged pattern was re-reviewed and does not hold.";

afterEach(() => {
  refresh.mockClear();
  vi.unstubAllGlobals();
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const refusal = (message: string) => json({ error: { code: "CONFLICT", message } }, 409);

function stubFetch(answer: (url: string) => Response | Promise<Response>) {
  const fetchMock = vi.fn<typeof fetch>(async (input) => answer(String(input)));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** Stubs a request that stays in flight until `answer` is called. */
function holdFetch() {
  let answer: (response: Response) => void = () => undefined;
  const response = new Promise<Response>((resolve) => { answer = resolve; });
  return { fetchMock: stubFetch(() => response), answer };
}

function submit(label: string, text: string, button: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: button }));
}

function decideAudit(button: string, reason: string) {
  render(<ModerationControls auditId={auditId} targetLogin="mira" />);
  submit("Reason for audit decision", reason, button);
}

function closeRecalibration() {
  render(<RecalibrationPlanControl targetAccountId="account-7" targetLogin="mira" />);
  submit("Recalibration plan for mira", plan, "Reactivate account");
}

function reverseBan() {
  render(<BanReversalControl targetAccountId={reversalTargetId} targetLogin="mira" />);
  submit("Reversal reason for mira", reversalReason, "Reverse ban");
}

describe("moderation audit controls", () => {
  it("caps the audit decision reason and the recalibration plan at the length the API accepts", () => {
    render(<ModerationControls auditId={auditId} targetLogin="mira" />);
    render(<RecalibrationPlanControl targetAccountId="account-7" targetLogin="nils" />);

    expect(screen.getByLabelText("Reason for audit decision")).toHaveProperty("maxLength", MAX_REASON_LENGTH);
    expect(screen.getByLabelText("Recalibration plan for nils")).toHaveProperty("maxLength", MAX_REASON_LENGTH);
  });

  it("requires a nonblank reason before a moderator decision is sent", () => {
    const fetchMock = stubFetch(() => json({}));
    decideAudit("Dismiss audit", "   ");

    expect(screen.getByRole("alert")).toHaveTextContent("Enter a nonblank reason before recording an audit decision.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["dismiss", "Dismiss audit", "dismissal", "dismissed"],
    ["substantiate", "Substantiate audit", "substantiation", "substantiated"],
  ])("shows a %s decision pending, then keeps its success feedback and refreshes the queue once", async (action, button, pending, done) => {
    const { fetchMock, answer } = holdFetch();
    decideAudit(button, "The paired evidence settles this audit.");

    expect(screen.getByRole("status")).toHaveTextContent(`Recording ${pending} for mira…`);
    expect(screen.getByRole("button", { name: button })).toBeDisabled();
    expect(fetchMock).toHaveBeenCalledWith(`/api/moderation/${auditId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ action, reason: "The paired evidence settles this audit." }),
    });

    answer(json({ audit: { state: done.toUpperCase() } }));

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(`Audit for mira was ${done}.`));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("requires and submits a moderator recalibration plan before reactivation", async () => {
    const fetchMock = stubFetch(() => json({ recalibration: { targetState: "ACTIVE" } }));
    render(<RecalibrationPlanControl targetAccountId="account-7" targetLogin="mira" />);

    fireEvent.click(screen.getByRole("button", { name: "Reactivate account" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Enter a nonblank recalibration plan");
    expect(fetchMock).not.toHaveBeenCalled();

    submit("Recalibration plan for mira", plan, "Reactivate account");

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("mira was reactivated"));
    expect(fetchMock).toHaveBeenCalledWith("/api/moderation", expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify({ targetAccountId: "account-7", plan }),
    }));
  });

  it.each([
    ["an active account", { recalibration: { targetState: "ACTIVE" } }, "mira was reactivated with the recorded plan."],
    ["no account state", {}, "mira was reactivated with the recorded plan."],
    ["an account its team owner's sanction keeps down", { recalibration: { targetState: "RECALIBRATING" } },
      "mira's own recalibration ended with the recorded plan, but a sanction through the team owner keeps the account recalibrating."],
  ])("refreshes the recalibration list once after a closure answering %s, and says what it left", async (_label, body, feedback) => {
    stubFetch(() => json(body));
    closeRecalibration();

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(feedback));
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe("refused moderation requests", () => {
  it.each([
    ["audit decision control", () => decideAudit("Substantiate audit", "The evidence is sufficient."), "This audit was already resolved."],
    ["recalibration closure control", closeRecalibration, "This account is not recalibrating."],
    ["ban reversal control", reverseBan, "This account is not banned."],
  ])("shows the structured API error and does not refresh when the %s is refused", async (_label, send, message) => {
    stubFetch(() => refusal(message));
    send();

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(message));
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe("ban reversal control", () => {
  const reversed = "mira was reactivated with the recorded reversal reason.";
  const stillDown = "mira's own ban ended with the recorded reversal reason, but a sanction through the team owner keeps the account";

  it("caps the reversal reason at the length the API accepts", () => {
    render(<BanReversalControl targetAccountId={reversalTargetId} targetLogin="mira" />);

    expect(screen.getByLabelText("Reversal reason for mira")).toHaveProperty("maxLength", MAX_REASON_LENGTH);
  });

  it("requires a nonblank reason before a reversal is sent", () => {
    const fetchMock = stubFetch(() => json({}));
    render(<BanReversalControl targetAccountId={reversalTargetId} targetLogin="mira" />);

    fireEvent.click(screen.getByRole("button", { name: "Reverse ban" }));

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the reversal with the entered reason and refreshes once on success", async () => {
    const fetchMock = stubFetch(() => json({ reversal: { targetState: "ACTIVE" } }));
    reverseBan();

    await waitFor(() => {
      expect(refresh).toHaveBeenCalledTimes(1);
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/moderation/reversal", expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify({ targetAccountId: reversalTargetId, reason: reversalReason }),
    }));
    expect(screen.getByRole("status")).toBeInTheDocument();
  });

  it("keeps the reversal button disabled while the request is in flight", async () => {
    const { answer } = holdFetch();
    reverseBan();

    expect(screen.getByRole("button", { name: "Reverse ban" })).toBeDisabled();
    expect(screen.getByRole("status")).toBeInTheDocument();

    answer(json({ reversal: { targetState: "ACTIVE" } }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Reverse ban" })).toBeEnabled();
    });
  });

  it.each([
    ["two repositories reactivated for the account", "ACTIVE", ["r-1", "r-2"], `${reversed} 2 repositories reactivated.`],
    ["one repository reactivated for the account", "WARNED", ["r-1"], `${reversed} 1 repository reactivated.`],
    ["no repository came back for the account", "ACTIVE", [], `${reversed} 0 repositories reactivated.`],
    ["the team owner's ban keeps the account down", "BANNED", [], `${stillDown} banned. 0 repositories reactivated.`],
    ["the team owner's recalibration keeps the account down", "RECALIBRATING", [], `${stillDown} recalibrating. 0 repositories reactivated.`],
  ] as const)("states the account's state and the reactivated repository count in the success feedback when %s", async (
    _label,
    targetState,
    reactivated,
    expectedFeedback,
  ) => {
    stubFetch(() => json({ reversal: { targetState, reactivatedRepositories: reactivated } }));
    reverseBan();

    await waitFor(() => {
      expect(refresh).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole("status")).toHaveTextContent(expectedFeedback);
  });
});

const previewUrl = `/api/moderation/recalibration?targetAccountId=${accountId}`;

const actionablePreview = {
  audit: { id: "00000000-0000-4000-8000-00000000000a", decidedAt: "2026-09-01T10:00:00.000Z" },
  actionability: { actionable: true, reason: "SELF_WORK_UNDERCREDITED_OUTSIDERS" },
  totals: { selfSum: 61, selfCount: 7, outSum: -9, outCount: 12 },
  figure: { gapPerPair: 8.678571428571429, pairCount: 12, totalAmount: 104 },
  lines: [
    { settlementId: "00000000-0000-4000-8000-0000000000b1", creditorId: "creditor-a", amount: 70 },
    { settlementId: "00000000-0000-4000-8000-0000000000b2", creditorId: "creditor-a", amount: 34 },
  ],
  adjustments: [],
};

const gaplessPreview = {
  audit: { id: "00000000-0000-4000-8000-00000000000a", decidedAt: null },
  actionability: { actionable: false, reason: "NO_POSITIVE_CALIBRATION_GAP" },
  totals: { selfSum: 5, selfCount: 7, outSum: 3, outCount: 12 },
  figure: null,
  lines: [],
  adjustments: [],
};

function adjustmentRecord(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "00000000-0000-4000-8000-0000000000c9",
    moderationEventId: "00000000-0000-4000-8000-0000000000ca",
    calibrationAuditId: "00000000-0000-4000-8000-00000000000a",
    targetAccountId: accountId,
    gapPerPair: 8.678571428571429,
    pairCount: 12,
    totalAmount: 104,
    reversalOf: null,
    reason: "The paired evidence shows outsiders were under-credited.",
    createdAt: "2026-09-05T09:30:00.000Z",
    lines: [],
    ...overrides,
  };
}

/** Renders the credit control over `preview`; `writes` answers the POST each of its keys names. */
function renderFigure(preview: unknown, writes: Record<string, () => Response> = {}) {
  const fetchMock = stubFetch((url) => writes[url]?.() ?? json({ preview }));
  render(<RecalibrationCreditAdjustmentControl targetAccountId={accountId} targetLogin="mira" />);
  return fetchMock;
}

describe("recalibration credit adjustment controls", () => {
  it("caps the apply and reversal reasons at the length the API accepts", async () => {
    const applied = { ...actionablePreview, adjustments: [adjustmentRecord()] };
    renderFigure(applied);

    const reversalLabel = "Reason for reversing adjustment 00000000-0000-4000-8000-0000000000c9";
    await waitFor(() => {
      expect(screen.getByLabelText(reversalLabel)).toBeInTheDocument();
    });
    expect(screen.getByLabelText("Reason for crediting mira")).toHaveProperty("maxLength", MAX_REASON_LENGTH);
    expect(screen.getByLabelText(reversalLabel)).toHaveProperty("maxLength", MAX_REASON_LENGTH);
  });

  it("renders the stored figure: both cohort counts, the gap, the proposed total and the per-creditor preview", async () => {
    renderFigure(actionablePreview);

    await waitFor(() => {
      expect(screen.getByText("Self-work pairs sampled: 7")).toBeInTheDocument();
    });
    expect(screen.getByText("Outsider pairs sampled: 12")).toBeInTheDocument();
    expect(screen.getByText(/Gap per pair:/)).toHaveTextContent("+8.68");
    expect(screen.getByText(/Proposed adjustment total:/)).toHaveTextContent("104 points");
    expect(screen.getByText("creditor-a")).toBeInTheDocument();
    expect(screen.getByText("+104")).toBeInTheDocument();
    expect(screen.queryByText(/Not actionable/)).toBeNull();
    expect(screen.getByText("No credit adjustments have been applied to mira.")).toBeInTheDocument();
  });

  it("renders the refusal reason in place of the figure when the stored comparison is not actionable", async () => {
    renderFigure(gaplessPreview);

    await waitFor(() => {
      expect(screen.getByText(/Not actionable/)).toBeInTheDocument();
    });
    expect(screen.getByText(/Not actionable/)).toHaveTextContent("there is no positive calibration gap to compensate");
    expect(screen.queryByText(/Proposed adjustment total:/)).toBeNull();
    expect(screen.queryByText(/Gap per pair:/)).toBeNull();
    expect(screen.queryByText("+0")).toBeNull();
    expect(screen.queryByText("0 points")).toBeNull();
    expect(screen.getByRole("button", { name: "Apply credit adjustment" })).toBeDisabled();
  });

  it("sends no apply request while the verdict is not actionable, whatever the reason says", async () => {
    const fetchMock = renderFigure(gaplessPreview);

    await waitFor(() => {
      expect(screen.getByText(/Not actionable/)).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText("Reason for crediting mira"), {
      target: { value: "The paired evidence shows outsiders were under-credited." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply credit adjustment" }));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.every(([url]) => String(url) === previewUrl)).toBe(true);
  });

  it("disables the apply button over a zero-point proposed adjustment, with the reason on its title", async () => {
    const zeroFigurePreview = {
      ...actionablePreview,
      figure: { gapPerPair: 0.04, pairCount: 12, totalAmount: 0 },
    };
    const fetchMock = renderFigure(zeroFigurePreview);

    await waitFor(() => {
      expect(screen.getByText(/Proposed adjustment total:/)).toBeInTheDocument();
    });
    expect(screen.getByText(/Proposed adjustment total:/)).toHaveTextContent("0 points");
    const applyButton = screen.getByRole("button", { name: "Apply credit adjustment" });
    expect(applyButton).toBeDisabled();
    expect(applyButton).toHaveAttribute("title", "The proposed adjustment total is 0 points — nothing to apply");

    fireEvent.click(applyButton);
    expect(fetchMock.mock.calls.every(([url]) => String(url) === previewUrl)).toBe(true);
  });

  it("requires a nonblank reason before a credit adjustment is applied", async () => {
    const fetchMock = renderFigure(actionablePreview);

    await waitFor(() => {
      expect(screen.getByText(/Proposed adjustment total:/)).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply credit adjustment" }));

    expect(screen.getByRole("alert")).toHaveTextContent("Enter a nonblank reason before applying a credit adjustment.");
    expect(fetchMock.mock.calls.every(([url]) => String(url) === previewUrl)).toBe(true);
  });

  it("applies the adjustment with the entered reason and reloads the figure afterwards", async () => {
    const fetchMock = renderFigure(actionablePreview, {
      "/api/moderation/recalibration/adjustment": () => json({ adjustment: { id: "adj-1", totalAmount: 104 } }, 201),
    });

    await waitFor(() => {
      expect(screen.getByText(/Proposed adjustment total:/)).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText("Reason for crediting mira"), {
      target: { value: "The paired evidence shows outsiders were under-credited." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply credit adjustment" }));

    await waitFor(() => {
      expect(screen.getByText("Applied a 104-point credit adjustment to mira.")).toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/moderation/recalibration/adjustment", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ targetAccountId: accountId, reason: "The paired evidence shows outsiders were under-credited." }),
    }));
    expect(refresh).toHaveBeenCalled();
    const previewCalls = fetchMock.mock.calls.filter(([url]) => String(url) === previewUrl);
    expect(previewCalls).toHaveLength(2);
  });

  it("shows the structured API error and does not refresh when the apply POST is refused", async () => {
    renderFigure(actionablePreview, {
      "/api/moderation/recalibration/adjustment": () => refusal("The proposed figure is stale; reload the comparison."),
    });

    await waitFor(() => {
      expect(screen.getByText(/Proposed adjustment total:/)).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText("Reason for crediting mira"), {
      target: { value: "The paired evidence shows outsiders were under-credited." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply credit adjustment" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("The proposed figure is stale; reload the comparison.");
    });
    expect(screen.queryByRole("status")).toBeNull();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("renders an applied adjustment as reversed when its mirrored reversal exists", async () => {
    const reversed = {
      ...actionablePreview,
      adjustments: [
        adjustmentRecord(),
        adjustmentRecord({ id: "00000000-0000-4000-8000-0000000000d2", reversalOf: "00000000-0000-4000-8000-0000000000c9", createdAt: "2026-09-06T09:30:00.000Z" }),
      ],
    };
    renderFigure(reversed);

    await waitFor(() => {
      expect(screen.getByText("Reversed")).toBeInTheDocument();
    });
    expect(screen.queryByLabelText("Reason for reversing adjustment 00000000-0000-4000-8000-0000000000c9")).toBeNull();
    expect(screen.queryByRole("button", { name: "Reverse adjustment" })).toBeNull();
  });

  it("reverses an applied adjustment with the entered reason and reloads the figure afterwards", async () => {
    const applied = { ...actionablePreview, adjustments: [adjustmentRecord()] };
    const fetchMock = renderFigure(applied, {
      "/api/moderation/adjustments/reversal": () => json({ reversal: { id: "rev-1" } }, 201),
    });

    await waitFor(() => {
      expect(screen.getByLabelText("Reason for reversing adjustment 00000000-0000-4000-8000-0000000000c9")).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText("Reason for reversing adjustment 00000000-0000-4000-8000-0000000000c9"), {
      target: { value: "The stored evidence no longer matches the live settlements." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Reverse adjustment" }));

    await waitFor(() => {
      expect(screen.getByText("The credit adjustment was reversed and its mirrored lines were withdrawn from mira.")).toBeInTheDocument();
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/moderation/adjustments/reversal", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ adjustmentId: "00000000-0000-4000-8000-0000000000c9", reason: "The stored evidence no longer matches the live settlements." }),
    }));
    const previewCalls = fetchMock.mock.calls.filter(([url]) => String(url) === previewUrl);
    expect(previewCalls).toHaveLength(2);
  });

  it("shows the structured API error and does not refresh when the reversal POST is refused", async () => {
    const applied = { ...actionablePreview, adjustments: [adjustmentRecord()] };
    renderFigure(applied, {
      "/api/moderation/adjustments/reversal": () => refusal("This adjustment was already reversed."),
    });

    await waitFor(() => {
      expect(screen.getByLabelText("Reason for reversing adjustment 00000000-0000-4000-8000-0000000000c9")).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText("Reason for reversing adjustment 00000000-0000-4000-8000-0000000000c9"), {
      target: { value: "The stored evidence no longer matches the live settlements." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Reverse adjustment" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("This adjustment was already reversed.");
    });
    expect(screen.queryByRole("status")).toBeNull();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("shows the structured API error when the figure cannot be read", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: "Unable to process moderation request." } }), {
          status: 404,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    render(<RecalibrationCreditAdjustmentControl targetAccountId={accountId} targetLogin="mira" />);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("Unable to process moderation request.");
    });
    expect(screen.queryByRole("button", { name: "Apply credit adjustment" })).toBeNull();
  });

  it("shows the connection fallback when the figure request cannot reach Overflow", async () => {
    const fetchMock = vi.fn(() => Promise.reject(new TypeError("Failed to fetch")));
    vi.stubGlobal("fetch", fetchMock);
    render(<RecalibrationCreditAdjustmentControl targetAccountId={accountId} targetLogin="mira" />);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("The recalibration figure could not reach Overflow. Check your connection and try again.");
    });
  });
});

describe("answers that carry no message", () => {
  const sanction = { id: auditId, newState: "BANNED", reason: "A confirmed pattern.", occurredAt: "2026-09-01T09:00:00.000Z" } as const;
  it.each([
    ["Dismiss audit", "Reason for audit decision", <ModerationControls auditId={auditId} targetLogin="mira" />,
      "Overflow did not say whether the audit decision was recorded. Reload this page and check whether the audit is still open before trying again."],
    ["Reactivate account", "Recalibration plan for mira", <RecalibrationPlanControl targetAccountId={accountId} targetLogin="mira" />,
      "Overflow did not say whether the recalibration was closed. Reload this page and check the enforcement history before trying again."],
    ["Reverse ban", "Reversal reason for mira", <BanReversalControl targetAccountId={accountId} targetLogin="mira" />,
      "Overflow did not say whether the ban was reversed. Reload this page and check the enforcement history before trying again."],
    ["Apply credit adjustment", "Reason for crediting mira", <RecalibrationCreditAdjustmentControl targetAccountId={accountId} targetLogin="mira" />,
      "Overflow did not say whether the credit adjustment was applied. Reload this page and check the applied credit adjustments before trying again."],
    ["Reverse adjustment", "Reason for reversing adjustment 00000000-0000-4000-8000-0000000000c9", <RecalibrationCreditAdjustmentControl targetAccountId={accountId} targetLogin="mira" />,
      "Overflow did not say whether the credit adjustment was reversed. Reload this page and check the applied credit adjustments before trying again."],
    ["Deny the dispute", "Reason for the dispute decision", <ClosedPrDisputeDecisionControl requestId={auditId} />,
      "Overflow did not say whether the dispute decision was recorded. Reload this page and check the closed PR dispute requests before trying again."],
    ["Deny the contest", "Reason for the contest decision", <SanctionContestDecisionControl requestId={auditId} accountLogin="mira" sanctionState="BANNED" />,
      "Overflow did not say whether the contest decision was recorded. Reload this page and check whether the contest is still open before trying again."],
    ["Request the contest", "Why should this sanction be contested?", <SanctionContestRequestForm sanctions={[sanction]} />,
      "Overflow did not say whether the contest was recorded. Reload this page and check your contest requests before trying again."],
    ["Report this settlement as incorrect", "Why is this settlement wrong?", <SettlementOverrideRequestForm target={{ kind: "settlement", settlementId: auditId }} />,
      "Overflow did not say whether the report was recorded. Reload this page and check the correction history before trying again."],
    ["Decline correction", "Reason for the decision", <SettlementOverrideDecision requestId={auditId} issueNumber={44} />,
      "Overflow did not say whether the correction decision was recorded. Reload this page and check whether the correction is still waiting before trying again."],
  ])("names the outcome unknown and does not refresh when a proxy's page answers %j", async (button, field, control, message) => {
    stubFetch((url) => url === previewUrl ? json({ preview: { ...actionablePreview, adjustments: [adjustmentRecord()] } })
      : new Response("<html><body><h1>504 Gateway Time-out</h1></body></html>", { status: 504, headers: { "content-type": "text/html" } }));
    render(control);
    await screen.findByLabelText(field);
    submit(field, "The evidence was reviewed.", button);

    expect((await screen.findByRole("alert")).textContent).toBe(message);
    expect(refresh).not.toHaveBeenCalled();
  });
});
