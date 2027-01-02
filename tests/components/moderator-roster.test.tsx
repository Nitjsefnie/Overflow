/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { ModeratorRoster } from "@/components/moderator-roster";

// Rebind cached consumers to this file's mocks when workers are shared.
vi.hoisted(() => { vi.resetModules(); });
afterAll(() => { vi.resetModules(); });

const { redirect, refresh } = vi.hoisted(() => ({ redirect: vi.fn(), refresh: vi.fn() }));

vi.mock("next/navigation", () => ({ redirect, useRouter: () => ({ refresh }) }));

const moderators = [
  { accountId: "self-id", githubLogin: "ada", isConfigured: true },
  { accountId: "other-id", githubLogin: "grace", isConfigured: false },
];
const candidates = [["self-id", "ada", 1], ["other-id", "grace", 2], ["new-id", "hopper", 3], ["old-id", "hopper", 4]].map(([id, githubLogin, githubUserId]) => ({
  id: String(id), githubLogin: String(githubLogin), githubUserId: Number(githubUserId), enforcementState: "ACTIVE", selfWorkPairCount: 0, outsiderPairCount: 0, openAuditId: null,
}));

afterEach(() => {
  refresh.mockClear();
  vi.unstubAllGlobals();
});

describe("moderator roster", () => {
  it("lists every moderator and marks the ones the deployment configures", () => {
    render(<ModeratorRoster moderators={moderators} candidates={candidates} currentAccountId="self-id" />);

    expect(screen.getByText("ada")).toBeVisible();
    expect(screen.getByText("grace")).toBeVisible();
    expect(screen.getByText("named in the deployment configuration")).toBeVisible();
  });

  it("offers no revoke control for your own account", () => {
    render(<ModeratorRoster moderators={moderators} candidates={candidates} currentAccountId="self-id" />);

    expect(screen.queryByRole("button", { name: "Revoke ada" })).toBeNull();
    expect(screen.getByRole("button", { name: "Revoke grace" })).toBeVisible();
  });

  it("revokes another moderator and reports it", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ change: { targetGitHubLogin: "grace", role: "MEMBER" } }));
    vi.stubGlobal("fetch", fetchMock);
    render(<ModeratorRoster moderators={moderators} candidates={candidates} currentAccountId="self-id" />);

    fireEvent.click(screen.getByRole("button", { name: "Revoke grace" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      targetAccountId: "other-id",
      moderator: false,
    });
    expect(await screen.findByRole("status")).toHaveTextContent("grace is no longer a moderator.");
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("grants moderator status to an account chosen by its login from those who are not moderators", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ change: { targetGitHubLogin: "hopper", role: "MODERATOR" } }));
    vi.stubGlobal("fetch", fetchMock);
    render(<ModeratorRoster moderators={moderators} candidates={candidates} currentAccountId="self-id" />);

    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["Choose an account", "hopper (GitHub id 3)", "hopper (GitHub id 4)"]);
    expect(screen.getByRole("button", { name: "Grant moderator" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Account to promote"), { target: { value: "new-id" } });
    fireEvent.click(screen.getByRole("button", { name: "Grant moderator" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      targetAccountId: "new-id",
      moderator: true,
    });
    expect(await screen.findByRole("status")).toHaveTextContent("hopper is now a moderator.");
    expect(screen.getByLabelText("Account to promote")).toHaveValue("");
  });

  it.each([
    ["the reason a change was refused", async () => Response.json({ error: { message: "The requested moderation transition is not available." } }, { status: 409 }),
      "The requested moderation transition is not available."],
    ["an unknown outcome for a proxy's page", async () => new Response("<html><body><h1>504 Gateway Time-out</h1></body></html>", { status: 504 }),
      "Overflow did not say whether the moderator change was made. Reload this page and check the moderator list before trying again."],
    ["an unknown outcome for no answer", async () => { throw new Error("offline"); },
      "Overflow did not say whether the moderator change was made. Reload this page and check the moderator list before trying again."],
  ])("surfaces %s and does not refresh the roster", async (_label, answer, message) => {
    vi.stubGlobal("fetch", vi.fn(answer));
    render(<ModeratorRoster moderators={moderators} candidates={candidates} currentAccountId="self-id" />);

    fireEvent.click(screen.getByRole("button", { name: "Revoke grace" }));

    expect((await screen.findByRole("alert")).textContent).toBe(message);
    expect(refresh).not.toHaveBeenCalled();
  });
});
