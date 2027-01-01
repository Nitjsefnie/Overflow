/** @vitest-environment jsdom */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn(), useRouter: () => ({ refresh }) }));
vi.mock("@/lib/auth/sign-out-action", () => ({ signOutAction: vi.fn() }));

import { TeamContent } from "@/app/team/page";
import type { TeamInvitation, TeamView } from "@/lib/teams/store";

const leadId = "00000000-0000-4000-8000-000000000001";
const memberId = "00000000-0000-4000-8000-000000000002";
const teamId = "00000000-0000-4000-8000-000000000003";
const invitedId = "00000000-0000-4000-8000-000000000004";

const invitation: TeamInvitation = { teamId, teamName: "Quay", leadLogin: "lead", invitedAt: "2026-10-04T10:00:00.000Z" };

const team: TeamView = {
  id: teamId, name: "Quay", leadId, createdAt: "2026-10-01T10:00:00.000Z", balance: 7,
  members: [
    { userId: leadId, githubLogin: "lead", joinedAt: "2026-10-01T10:00:00.000Z" },
    { userId: memberId, githubLogin: "mira", joinedAt: "2026-10-02T10:00:00.000Z" },
  ],
  invitations: [{ userId: invitedId, githubLogin: "niko", invitedAt: "2026-10-04T10:00:00.000Z" }],
  distributions: [{ id: teamId, teamId, memberId, memberLogin: "mira", points: 3, createdAt: "2026-10-03T10:00:00.000Z" }],
};

afterEach(() => { refresh.mockClear(); vi.unstubAllGlobals(); });

function renderPage(viewerId: string, view: TeamView | null | undefined, invitations: TeamInvitation[] = []) {
  return render(<TeamContent memberName="Ada" isModerator={false} viewerId={viewerId} team={view} invitations={invitations} />);
}

function mockResponse(body: unknown, status = 200) {
  const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function expectSent(fetchMock: ReturnType<typeof mockResponse>, url: string, method: string, body: unknown) {
  expect(fetchMock).toHaveBeenCalledWith(url, expect.objectContaining({ method, body: JSON.stringify(body) }));
}

describe("team page", () => {
  it("offers a create form to an account in no team", async () => {
    const fetchMock = mockResponse({ team: {} }, 201);
    renderPage(leadId, null);

    expect(screen.queryByRole("region", { name: "Members" })).toBeNull();
    expect(screen.getByText(/Credit for work merged before a member joined stays on that member’s own balance\./)).toBeVisible();
    const create = screen.getByRole("button", { name: "Create the team" });
    expect(create).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Team name"), { target: { value: " Quay " } });
    fireEvent.click(create);

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expectSent(fetchMock, "/api/teams", "POST", { name: "Quay" });
  });

  it("names a failed read instead of offering to create a team", () => {
    renderPage(leadId, undefined);

    expect(screen.getByRole("alert")).toHaveTextContent("Your team could not be loaded.");
    expect(screen.queryByLabelText("Team name")).toBeNull();
  });

  it("shows the lead the team, its forms and a remove button for each non-lead member", () => {
    renderPage(leadId, team);

    expect(screen.getByRole("heading", { level: 1, name: "Quay" })).toBeVisible();
    expect(document.querySelector("[data-team-balance]")).toHaveTextContent("7");
    const members = within(screen.getByRole("list", { name: "Team members" })).getAllByRole("listitem");
    expect(members).toHaveLength(2);
    expect(members[0]).toHaveTextContent("lead (lead)");
    expect(within(members[0]!).queryByRole("button")).toBeNull();
    expect(within(members[1]!).getByRole("button", { name: "Remove mira" })).toBeVisible();
    expect(screen.getByLabelText("GitHub username")).toBeVisible();
    expect(screen.getByText("Only somebody who has signed in to Overflow can be invited.")).toBeVisible();
    expect(screen.getByLabelText("Member")).toBeVisible();
    expect(screen.getByLabelText("Credits (whole)")).toBeVisible();
    expect(within(screen.getByRole("list", { name: "Team distributions" })).getByRole("listitem")).toHaveTextContent("3 credits to mira");
  });

  it("shows a member the team without any lead control", () => {
    renderPage(memberId, team);

    expect(screen.getByRole("heading", { level: 1, name: "Quay" })).toBeVisible();
    expect(within(screen.getByRole("main")).getAllByRole("button").map((button) => button.textContent)).toEqual(["Leave the team"]);
    expect(screen.queryByLabelText("GitHub username")).toBeNull();
    expect(screen.queryByLabelText("Credits (whole)")).toBeNull();
  });

  it("says so when no credits were distributed", () => {
    renderPage(memberId, { ...team, distributions: [] });

    expect(screen.queryByRole("list", { name: "Team distributions" })).toBeNull();
    expect(screen.getByText("The lead has not distributed any credits.")).toBeVisible();
  });

  it("invites an account by login and clears the field", async () => {
    const fetchMock = mockResponse({ member: { userId: memberId }, invited: true }, 201);
    renderPage(leadId, team);

    fireEvent.change(screen.getByLabelText("GitHub username"), { target: { value: " Niko " } });
    fireEvent.click(screen.getByRole("button", { name: "Invite" }));

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Niko is invited"));
    expectSent(fetchMock, "/api/teams/members", "POST", { githubLogin: "Niko" });
    expect(screen.getByLabelText("GitHub username")).toHaveValue("");
    expect(refresh).toHaveBeenCalled();
  });

  it.each([
    [404, "NOT_FOUND", "No active account matches.", ` Check the username, or ask Niko to sign in at ${window.location.origin} and then invite them again.`],
    [409, "CONFLICT", "An account belongs to at most one team.", ""],
  ])("adds how to go on to a refused invitation only when no account matches: %i", async (status, code, message, advice) => {
    mockResponse({ error: { code, message } }, status);
    renderPage(leadId, team);

    fireEvent.change(screen.getByLabelText("GitHub username"), { target: { value: " Niko " } });
    fireEvent.click(screen.getByRole("button", { name: "Invite" }));

    expect((await screen.findByRole("alert")).textContent).toBe(`${message}${advice}`);
  });

  it.each([
    ["Join Quay", null, leadId, "POST", "/api/teams/invitations", { teamId }],
    ["Decline Quay", null, leadId, "DELETE", "/api/teams/invitations", { teamId }],
    ["Decline Quay", team, memberId, "DELETE", "/api/teams/invitations", { teamId }],
    ["Withdraw the invitation to niko", team, leadId, "DELETE", "/api/teams/invitations", { memberId: invitedId }],
    ["Leave the team", team, memberId, "DELETE", "/api/teams/members", { memberId }],
  ])("sends %j and announces it in a line that outlives its section", async (button, view, viewerId, method, url, body) => {
    const fetchMock = mockResponse({ removed: true });
    const { rerender } = renderPage(viewerId, view, [invitation]);

    fireEvent.click(screen.getByRole("button", { name: button }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expectSent(fetchMock, url, method, body);
    rerender(<TeamContent memberName="Ada" isModerator={false} viewerId={viewerId} invitations={[]}
      team={viewerId === leadId && view !== null ? { ...view, invitations: [] } : view === null ? team : null} />);

    expect(screen.queryByRole("button", { name: button })).toBeNull();
    expect(screen.getByRole("status")).toHaveFocus();
  });

  it("offers an account already in a team no way to join another", () => {
    renderPage(memberId, team, [invitation]);

    expect(screen.queryByRole("button", { name: "Join Quay" })).toBeNull();
    expect(screen.getByRole("button", { name: "Decline Quay" })).toBeVisible();
  });

  it("removes a member by id", async () => {
    const fetchMock = mockResponse({ removed: true });
    renderPage(leadId, team);

    fireEvent.click(screen.getByRole("button", { name: "Remove mira" }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expectSent(fetchMock, "/api/teams/members", "DELETE", { memberId });
    await waitFor(() => expect(screen.getByRole("status")).toHaveFocus());
  });

  it("distributes whole credits to the chosen member and refuses a fraction or zero before sending", async () => {
    const fetchMock = mockResponse({ distribution: {} }, 201);
    renderPage(leadId, team);

    const distribute = screen.getByRole("button", { name: "Distribute the credits" });
    for (const refused of ["1.5", "0"]) {
      fireEvent.change(screen.getByLabelText("Credits (whole)"), { target: { value: refused } });
      expect(distribute).toBeDisabled();
      fireEvent.click(distribute);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Member"), { target: { value: memberId } });
    fireEvent.change(screen.getByLabelText("Credits (whole)"), { target: { value: "4" } });
    fireEvent.click(distribute);

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expectSent(fetchMock, "/api/teams/distributions", "POST", { memberId, points: 4 });
  });

  it("distributes to the first remaining member once the selected member leaves the list", async () => {
    const fetchMock = mockResponse({ distribution: {} }, 201);
    const { rerender } = renderPage(leadId, team);
    fireEvent.change(screen.getByLabelText("Member"), { target: { value: memberId } });

    rerender(<TeamContent memberName="Ada" isModerator={false} viewerId={leadId} team={{ ...team, members: [team.members[0]!] }} invitations={[]} />);
    fireEvent.change(screen.getByLabelText("Credits (whole)"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Distribute the credits" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expectSent(fetchMock, "/api/teams/distributions", "POST", { memberId: leadId, points: 2 });
  });

  it("announces a removal in a status line that outlives the removed member's row", async () => {
    mockResponse({ removed: true });
    const { rerender } = renderPage(leadId, team);

    fireEvent.click(screen.getByRole("button", { name: "Remove mira" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("mira is removed."));

    rerender(<TeamContent memberName="Ada" isModerator={false} viewerId={leadId} team={{ ...team, members: [team.members[0]!] }} invitations={[]} />);

    expect(screen.queryByRole("button", { name: "Remove mira" })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("mira is removed.");
  });

  it("shows the route's refusal message and does not refresh", async () => {
    mockResponse({ error: { code: "CONFLICT", message: "The team's balance cannot cover that distribution." } }, 409);
    renderPage(leadId, team);

    fireEvent.change(screen.getByLabelText("Credits (whole)"), { target: { value: "99" } });
    fireEvent.click(screen.getByRole("button", { name: "Distribute the credits" }));

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("cannot cover that distribution"));
    expect(refresh).not.toHaveBeenCalled();
  });

  describe.each([
    ["a proxy's page", async () => new Response("<html><body><h1>504 Gateway Time-out</h1></body></html>", { status: 504 })],
    ["no answer", async () => { throw new TypeError("offline"); }],
  ])("after %s", (_label, answer) => {
    it.each([
      ["Create the team", null, "Team name", "Quay", "the team was created. Reload this page and check whether you have a team"],
      ["Invite", team, "GitHub username", "Niko", "the invitation was sent. Reload this page and check the open invitations"],
      ["Remove mira", team, null, "", "the member was removed. Reload this page and check the member list"],
      ["Distribute the credits", team, "Credits (whole)", "4", "the credits were distributed. Reload this page and check the distributions"],
    ])("names the outcome of %j unknown", async (button, view, field, value, unknown) => {
      vi.stubGlobal("fetch", vi.fn(answer));
      renderPage(leadId, view);

      if (field !== null) fireEvent.change(screen.getByLabelText(field), { target: { value } });
      fireEvent.click(screen.getByRole("button", { name: button }));

      expect((await screen.findByRole("alert")).textContent).toBe(`Overflow did not say whether ${unknown} before trying again.`);
      expect(refresh).not.toHaveBeenCalled();
    });
  });
});
