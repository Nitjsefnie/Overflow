/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  signOutAction: vi.fn(),
  redirect: vi.fn((target: string) => {
    throw new Error(`the recovery route must not redirect, but it redirected to ${target}`);
  }),
  getSql: vi.fn(() => {
    throw new Error("the recovery route must not reach the database");
  }),
  getCurrentUserRole: vi.fn(() => {
    throw new Error("the recovery route must not look a role up");
  }),
}));

vi.mock("@/lib/auth/sign-out-action", () => ({ signOutAction: mocks.signOutAction }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/lib/db/client", () => ({ getSql: mocks.getSql }));
vi.mock("@/lib/moderation/current-role", () => ({ getCurrentUserRole: mocks.getCurrentUserRole }));

import SessionPage, { SessionRecovery } from "@/app/session/page";

// Rebind the session page and shell to this file's action mocks.
vi.hoisted(() => { vi.resetModules(); });
afterAll(() => { vi.resetModules(); });

describe("session recovery route", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  // /session is public and cannot know the reader is signed in, so both copies are conditional. It is
  // where both exits land: a redirect or a ledger read added to the route would strand either one.
  it.each([
    ["unavailable", /ledger could not be reached/i, /if you were signed in, that sign-in is still valid/i],
    ["stale", /clear this sign-in and start again/i, /if you were signed in.*sign in again/i],
    ["banana", /clear this sign-in and start again/i, /if you were signed in/i],
    [undefined, /clear this sign-in and start again/i, /if you were signed in/i],
  ])("renders the copy for reason %s without redirecting or touching the ledger", async (reason, heading, copy) => {
    render(await SessionPage({ searchParams: Promise.resolve(reason === undefined ? {} : { reason }) }));

    expect(screen.getByRole("heading", { level: 1 }).textContent).toMatch(heading);
    expect(screen.getByText(copy)).toBeVisible();
    const retry = screen.queryByRole("link", { name: "Try the ledger again" });
    if (reason === "unavailable") expect(retry).toHaveAttribute("href", "/dashboard");
    else expect(retry).not.toBeInTheDocument();
    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(mocks.getSql).not.toHaveBeenCalled();
    expect(mocks.getCurrentUserRole).not.toHaveBeenCalled();
  });

  it.each(["unavailable", "stale"] as const)("submits sign-out through a server action for reason %s", async (reason) => {
    render(<SessionRecovery reason={reason} />);

    const signOutButton = screen.getByRole("button", { name: "Sign out" });
    expect(signOutButton.closest("form")).not.toBeNull();
    fireEvent.click(signOutButton);

    await waitFor(() => expect(mocks.signOutAction).toHaveBeenCalledTimes(1));
  });

  it("narrows a repeated reason search param instead of handing the array to the view", async () => {
    const page = (await SessionPage({
      searchParams: Promise.resolve({ reason: ["stale", "unavailable"] }),
    })) as ReactElement<{ children: ReactElement<{ reason: unknown }> }>;

    // The rendered branch alone cannot see this: an array is not "unavailable" either, so a page that
    // forwards the array still renders the fallback. Read the prop the view was handed — on the child,
    // not on the shell, which is handed children and nothing else and would read undefined either way.
    expect(page.props.children.props.reason).toBeUndefined();
    render(page);

    expect(screen.getByRole("heading", { level: 1 }).textContent).toMatch(/clear this sign-in and start again/i);
    expect(screen.queryByRole("link", { name: "Try the ledger again" })).not.toBeInTheDocument();
  });
});
