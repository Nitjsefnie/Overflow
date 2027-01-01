/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { UnregisterRepositoryControl } from "@/components/unregister-repository-control";

// Rebind cached consumers to this file's mocks when workers are shared.
vi.hoisted(() => { vi.resetModules(); });
afterAll(() => { vi.resetModules(); });

const { redirect, refresh } = vi.hoisted(() => ({ redirect: vi.fn(), refresh: vi.fn() }));

vi.mock("next/navigation", () => ({ redirect, useRouter: () => ({ refresh }) }));

afterEach(() => {
  refresh.mockClear();
  vi.unstubAllGlobals();
});

describe("unregister repository control", () => {
  it("renders the returned App access guidance and installation settings link after unregistration", async () => {
    const message = `Remaining installation access (${crypto.randomUUID()})`;
    const url = "https://github.com/settings/installations";
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      repository: { ownerName: "co-op/harbour" },
      webhookDeleted: false,
      alreadyUnregistered: false,
      appAccessRemains: { message, url },
    })));
    render(<UnregisterRepositoryControl ownerName="co-op/harbour" />);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Unregister co-op/harbour" }));
    fireEvent.click(screen.getByRole("button", { name: "Unregister it" }));

    const feedback = await screen.findByRole("status");
    expect(feedback).toHaveTextContent(message);
    const link = screen.getByRole("link");
    expect(link).toBeVisible();
    expect(link).toHaveAttribute("href", url);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it.each(["github", "gitlab"])("keeps %s hook unregistration feedback free of App guidance", async (provider) => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      repository: { ownerName: "co-op/harbour", provider },
      webhookDeleted: true,
      alreadyUnregistered: false,
    })));
    render(<UnregisterRepositoryControl ownerName="co-op/harbour" />);

    fireEvent.click(screen.getByRole("button", { name: "Unregister co-op/harbour" }));
    fireEvent.click(screen.getByRole("button", { name: "Unregister it" }));

    const feedback = await screen.findByRole("status");
    expect(feedback).toHaveClass("feedback", "success");
    expect(feedback.querySelector("a")).toBeNull();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("renders an Unregister button naming the repository it would remove", () => {
    render(<UnregisterRepositoryControl ownerName="co-op/harbour" />);

    // The visible label is the plain Unregister; the accessible name carries
    // the repository, so a page of these buttons stays distinguishable.
    const button = screen.getByRole("button", { name: "Unregister co-op/harbour" });
    expect(button).toBeVisible();
    expect(button.textContent).toBe("Unregister");
  });

  it("does not steal focus when it renders", () => {
    render(<UnregisterRepositoryControl ownerName="co-op/harbour" />);

    // The focus effect is guarded against the initial mount, so a page that
    // merely renders the control leaves the reader's focus where it was.
    expect(document.activeElement).toBe(document.body);
  });

  it("shows a confirm step before anything is sent", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(<UnregisterRepositoryControl ownerName="co-op/harbour" />);

    fireEvent.click(screen.getByRole("button", { name: "Unregister co-op/harbour" }));

    expect(screen.getByRole("button", { name: "Unregister it" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Keep it" })).toBeVisible();
    expect(screen.getByRole("group")).toHaveAccessibleName(/^Unregister co-op\/harbour\? Its open issues leave the board, and no work is settled/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns to the plain Unregister button when the confirm step is declined", () => {
    render(<UnregisterRepositoryControl ownerName="co-op/harbour" />);

    fireEvent.click(screen.getByRole("button", { name: "Unregister co-op/harbour" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep it" }));

    expect(screen.getByRole("button", { name: "Unregister co-op/harbour" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Unregister it" })).toBeNull();
  });

  it("moves focus onto Keep it when the confirm step opens", () => {
    render(<UnregisterRepositoryControl ownerName="co-op/harbour" />);

    fireEvent.click(screen.getByRole("button", { name: "Unregister co-op/harbour" }));

    // The swap happens under the focused control, so the focus position is
    // the announcement: it must land on the non-destructive choice (WAI-ARIA
    // practice) rather than fall back to <body> in front of a destructive
    // confirmation.
    expect(screen.getByRole("button", { name: "Keep it" })).toHaveFocus();
    expect(document.activeElement).not.toBe(document.body);
  });

  it("returns focus to the Unregister trigger when the confirm step is declined", () => {
    render(<UnregisterRepositoryControl ownerName="co-op/harbour" />);

    fireEvent.click(screen.getByRole("button", { name: "Unregister co-op/harbour" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep it" }));

    expect(screen.getByRole("button", { name: "Unregister co-op/harbour" })).toHaveFocus();
  });

  it("moves the focus to the answer after a success, which outlives the button", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(Response.json(
      { repository: { ownerName: "co-op/harbour" }, webhookDeleted: true, alreadyUnregistered: false },
      { status: 200 },
    )));
    const { rerender } = render(<UnregisterRepositoryControl ownerName="co-op/harbour" />);

    fireEvent.click(screen.getByRole("button", { name: "Unregister co-op/harbour" }));
    fireEvent.click(screen.getByRole("button", { name: "Unregister it" }));

    const answer = await screen.findByRole("status");
    await waitFor(() => expect(answer).toHaveFocus());
    rerender(<UnregisterRepositoryControl ownerName="co-op/harbour" unregistered />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(answer).toHaveFocus();
  });

  it("returns focus to the trigger once a confirmed deletion fails", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(Response.json(
      { error: { code: "NOT_FOUND", message: "No registration holds the GitHub path co-op/harbour, so there is nothing to unregister." } },
      { status: 403 },
    )));
    render(<UnregisterRepositoryControl ownerName="co-op/harbour" />);

    fireEvent.click(screen.getByRole("button", { name: "Unregister co-op/harbour" }));
    fireEvent.click(screen.getByRole("button", { name: "Unregister it" }));

    await screen.findByRole("alert");
    // The focus write is a passive effect after the commit that renders the
    // alert, so poll for it rather than assert synchronously.
    await waitFor(() => expect(screen.getByRole("button", { name: "Unregister co-op/harbour" })).toHaveFocus());
  });

  it("fires DELETE /api/repositories with the repository reference on confirm", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json(
      { repository: { ownerName: "co-op/harbour" }, webhookDeleted: true, alreadyUnregistered: false },
      { status: 200 },
    ));
    vi.stubGlobal("fetch", fetchMock);
    render(<UnregisterRepositoryControl ownerName="co-op/harbour" />);

    fireEvent.click(screen.getByRole("button", { name: "Unregister co-op/harbour" }));
    fireEvent.click(screen.getByRole("button", { name: "Unregister it" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("/api/repositories");
    expect(init?.method).toBe("DELETE");
    expect(init?.credentials).toBe("same-origin");
    expect(init?.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(String(init?.body))).toEqual({ repositoryUrl: "co-op/harbour" });
  });

  it("announces the departure and refreshes the ledger after a success", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(Response.json(
      { repository: { ownerName: "co-op/harbour" }, webhookDeleted: true, alreadyUnregistered: false },
      { status: 200 },
    )));
    render(<UnregisterRepositoryControl ownerName="co-op/harbour" />);

    fireEvent.click(screen.getByRole("button", { name: "Unregister co-op/harbour" }));
    fireEvent.click(screen.getByRole("button", { name: "Unregister it" }));

    expect((await screen.findByRole("status")).textContent).toBe(
      "co-op/harbour is no longer registered.",
    );
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  const message = "No registration holds the GitHub path co-op/harbour, so there is nothing to unregister.";
  const refusal = (status: number) => async () => Response.json({ error: { code: "NOT_FOUND", message } }, { status });
  const unknown = "Overflow did not say whether the repository was unregistered. Reload this page and check whether the repository is still active before trying again.";
  it.each([
    ["an HTTP 403 refusal", refusal(403), message],
    ["an HTTP 404 refusal", refusal(404), message],
    ["an HTTP 502 refusal", refusal(502), message],
    ["an unexpected shape", async () => Response.json({ unexpected: "shape" }, { status: 500 }), unknown],
    ["a proxy's page", async () => new Response("<html><body><h1>504 Gateway Time-out</h1></body></html>", { status: 504 }), unknown],
    ["no answer", async () => { throw new Error("offline"); }, unknown],
  ])("says what is known, and does not refresh, after %s", async (_label, answer, feedback) => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(answer));
    render(<UnregisterRepositoryControl ownerName="co-op/harbour" />);

    fireEvent.click(screen.getByRole("button", { name: "Unregister co-op/harbour" }));
    fireEvent.click(screen.getByRole("button", { name: "Unregister it" }));

    expect((await screen.findByRole("alert")).textContent).toBe(feedback);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("guards against a double submit while the deletion is in flight", async () => {
    let release: (response: Response) => void = () => {};
    const fetchMock = vi.fn<typeof fetch>().mockReturnValue(new Promise<Response>((resolve) => {
      release = resolve;
    }));
    vi.stubGlobal("fetch", fetchMock);
    render(<UnregisterRepositoryControl ownerName="co-op/harbour" />);

    fireEvent.click(screen.getByRole("button", { name: "Unregister co-op/harbour" }));
    fireEvent.click(screen.getByRole("button", { name: "Unregister it" }));

    // The confirm pair steps down while the request is in flight and the only
    // control left is disabled, so a second press can neither double-fire the
    // DELETE nor re-enter the confirm step.
    const button = screen.getByRole("button", { name: "Unregister co-op/harbour" });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    release(Response.json(
      { repository: { ownerName: "co-op/harbour" }, webhookDeleted: true, alreadyUnregistered: false },
      { status: 200 },
    ));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "Unregister co-op/harbour" })).toBeEnabled();
  });
});
