/** @vitest-environment jsdom */

import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));

import { TeamContent } from "@/app/team/page";
import { AccountControlsPanel } from "@/components/account-controls-panel";
import { ApiTokenPanel } from "@/components/api-token-panel";
import { ClosedPrDisputeRequestForm } from "@/components/closed-pr-dispute-request";
import { ClosedPrDisputeDecisionControl } from "@/components/closed-pr-dispute-decision";
import { DecisionNotice } from "@/components/decision-notice";
import { BanReversalControl, ModerationControls, RecalibrationPlanControl } from "@/components/moderation-controls";
import { SanctionContestDecisionControl } from "@/components/sanction-contest-decision";
import { SanctionContestRequestForm } from "@/components/sanction-contest-request";
import { SettlementOverrideDecision } from "@/components/settlement-override-decision";
import { SettlementOverrideRequestForm } from "@/components/settlement-override-request";
import { CreateTeamForm, InviteMemberForm } from "@/components/team-forms";
import { UnregisterRepositoryControl } from "@/components/unregister-repository-control";

/** A browser takes the focus from a control that becomes disabled; jsdom leaves it there. */
let blurDisabled: MutationObserver;

beforeEach(() => {
  blurDisabled = new MutationObserver((records) => {
    for (const { target } of records) {
      if (target === document.activeElement && (target as HTMLButtonElement).disabled) (target as HTMLElement).blur();
    }
  });
  blurDisabled.observe(document.body, { attributes: true, attributeFilter: ["disabled"], subtree: true });
  vi.stubGlobal("fetch", async () => {
    // The browser shows the pending form before the answer arrives.
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    return Response.json({ error: { code: "INVALID_INPUT", message: "Refused." } }, { status: 400 });
  });
});
afterEach(() => { blurDisabled.disconnect(); vi.unstubAllGlobals(); });
afterAll(() => { vi.resetModules(); });

const sanction = { id: "s1", newState: "BANNED" as const, reason: "Pattern.", occurredAt: "2026-09-01T09:00:00.000Z" };

// A keyboard or screen-reader user reads the refusal and tries again from where they pressed.
it.each<[string, ReactElement, Record<string, string>, string[]]>([
  ["unregistering", <UnregisterRepositoryControl key="u" ownerName="co-op/harbour" />, {}, ["Unregister co-op/harbour", "Unregister it"]],
  ["settlement report", <SettlementOverrideRequestForm key="r" target={{ kind: "settlement", settlementId: "s" }} />,
    { "Why is this settlement wrong?": "Label" }, ["Report this settlement as incorrect"]],
  ["closed PR dispute", <ClosedPrDisputeRequestForm key="d" />,
    { "Closed pull request URL": "https://github.com/a/b/pull/1", "Why should this closed PR be credited?": "Landed" }, ["Request the dispute"]],
  ["sanction contest", <SanctionContestRequestForm key="c" sanctions={[sanction]} />,
    { "Why should this sanction be contested?": "Wrong" }, ["Request the contest"]],
  ["team creation", <CreateTeamForm key="t" />, { "Team name": "Quay" }, ["Create the team"]],
  ["team invitation", <InviteMemberForm key="m" invitations={[]} />, { "GitHub username": "nobody" }, ["Invite"]],
  ["API token", <ApiTokenPanel key="a" summary={null} />, {}, ["Generate token"]],
  ["account deletion", <AccountControlsPanel key="x" reauthenticateAction={async () => undefined} />,
    { "Type your GitHub login to confirm": "wrong" }, ["Delete account"]],
])("keeps the keyboard focus in the form when the %s is refused", async (_name, form, fields, buttons) => {
  render(form);
  for (const [label, value] of Object.entries(fields)) fireEvent.change(screen.getByLabelText(label), { target: { value } });
  for (const name of buttons) {
    const button = screen.getByRole("button", { name });
    act(() => { button.focus(); });
    fireEvent.click(button);
  }

  expect(await screen.findByText("Refused.")).toBeVisible();

  await vi.waitFor(() => expect(document.body).not.toHaveFocus(), { timeout: 300 });
});

/** Presses `button` once the reason is written, and answers with a success. */
async function decide(reason: string, button: string) {
  vi.stubGlobal("fetch", async () => Response.json({}));
  fireEvent.change(screen.getByLabelText(reason), { target: { value: "The record settles it." } });
  const control = screen.getByRole("button", { name: button });
  act(() => { control.focus(); });
  fireEvent.click(control);
  return screen.findByRole("status");
}

// The refresh after a decision removes the row the control stood in.
it.each<[string, ReactElement, string, string, RegExp]>([
  ["correction", <SettlementOverrideDecision key="o" requestId="r" issueNumber={7} />, "Reason for the decision", "Decline correction", /Issue #7 keeps/],
  ["contest", <SanctionContestDecisionControl key="c" requestId="r" accountLogin="mira" sanctionState="BANNED" />,
    "Reason for the contest decision", "Deny the contest", /Contest for mira was denied/],
  ["dispute", <ClosedPrDisputeDecisionControl key="d" requestId="r" />, "Reason for the dispute decision", "Deny the dispute", /Dispute denied/],
  ["audit", <ModerationControls key="a" auditId="a" targetLogin="mira" />, "Reason for audit decision", "Dismiss audit", /Audit for mira was dismissed/],
  ["reversal", <BanReversalControl key="b" targetAccountId="t" targetLogin="mira" />, "Reversal reason for mira", "Reverse ban", /mira was reactivated/],
  ["plan", <RecalibrationPlanControl key="p" targetAccountId="t" targetLogin="mira" />, "Recalibration plan for mira", "Reactivate account", /mira was reactivated/],
])("keeps the confirmation of a %s decision, with the focus, after its row is gone", async (_name, control, reason, button, confirmation) => {
  const { rerender } = render(<DecisionNotice><ol><li>{control}</li></ol></DecisionNotice>);
  await decide(reason, button);
  // The pending line of some controls is a status too.
  await vi.waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(confirmation), 30_000);
  rerender(<DecisionNotice><p>None are open.</p></DecisionNotice>);

  expect(screen.getByRole("status")).toHaveTextContent(confirmation);
  expect(screen.getByRole("status")).toHaveFocus();
});

it("keeps the confirmation of a created team, with the focus, on the team's page", async () => {
  const page = { memberName: "Ada", isModerator: false, viewerId: "u1", invitations: [] };
  const { rerender } = render(<TeamContent {...page} team={null} />);
  await decide("Team name", "Create the team");
  rerender(<TeamContent {...page} team={{ id: "t1", name: "Quay", leadId: "u1", createdAt: "2026-09-01T09:00:00.000Z", balance: 0, members: [], invitations: [], distributions: [] }} />);

  expect(screen.queryByLabelText("Team name")).toBeNull();
  expect(screen.getByRole("status")).toHaveTextContent("The team is created.");
  expect(screen.getByRole("status")).toHaveFocus();
});
