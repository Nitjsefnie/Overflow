/** @vitest-environment jsdom */

import { randomBytes } from "node:crypto";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectNoConsoleOutput, spyOnConsoleOutput } from "../support/console-guard";
import { WorkMailPanel } from "@/components/work-mail-panel";
import { buildConfirmationMessage } from "@/lib/accounts/work-mail-transport";
import { formatInstant } from "@/lib/format-instant";

// Rebind cached consumers to this file's mocks when workers are shared.
vi.hoisted(() => { vi.resetModules(); });
afterAll(() => { vi.resetModules(); });

type Subscription = { address: string; confirmed: boolean; ended?: boolean } | null;

const fetchMock = vi.fn();
/** The URL hash at the moment each request was made, in request order. */
let hashAtRequest: string[];

// Distinct years the panel has no other reason to print: the route sends these, the panel must show none (it shows state only).
const STORED_TIMES = {
  confirmedAt: "2031-04-07T08:09:10.000Z",
  lastNotifiedAt: "2032-05-08T09:10:11.000Z",
  confirmExpiresAt: "2033-06-09T10:11:12.000Z",
};

function state(enabled: boolean, subscription: Subscription) {
  return Response.json({ enabled, subscription: subscription === null ? null : {
    ...subscription,
    confirmedAt: subscription.confirmed ? STORED_TIMES.confirmedAt : null,
    lastNotifiedAt: subscription.confirmed ? STORED_TIMES.lastNotifiedAt : null,
    confirmExpiresAt: subscription.confirmed || subscription.ended ? null : STORED_TIMES.confirmExpiresAt,
  } });
}

function requests(): [string, string][] {
  return fetchMock.mock.calls.map(([url, init]) => [String(url), (init as RequestInit | undefined)?.method ?? "GET"]);
}

function panel(): HTMLElement {
  return screen.getByRole("region", { name: "Work mail" });
}

async function stateNode(): Promise<HTMLElement> {
  return within(panel()).findByTestId("work-mail-state");
}

/** Waits for the given state: the node can already show the previous one while a reload is in flight. */
async function expectState(expected: string): Promise<void> {
  await waitFor(() => expect(within(panel()).getByTestId("work-mail-state")).toHaveAttribute("data-work-mail-state", expected));
}

beforeEach(() => {
  spyOnConsoleOutput();
  hashAtRequest = [];
  window.history.replaceState(null, "", "/dashboard");
  fetchMock.mockReset().mockImplementation(() => Promise.resolve(state(true, null)));
  vi.stubGlobal("fetch", (...args: Parameters<typeof fetch>) => {
    hashAtRequest.push(window.location.hash);
    return fetchMock(...args);
  });
});

afterEach(() => {
  try {
    expectNoConsoleOutput();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

describe("work mail panel", () => {
  it.each([
    ["none", null, null],
    ["pending", { address: "pending-shape@mail.example.org", confirmed: false }, "pending-shape@mail.example.org"],
    ["confirmed", { address: "confirmed-shape@mail.example.org", confirmed: true }, "confirmed-shape@mail.example.org"],
  ] as const)("shows the %s state and the stored address", async (expected, subscription, address) => {
    fetchMock.mockImplementation(() => Promise.resolve(state(true, subscription)));
    render(<WorkMailPanel />);

    const node = await stateNode();
    expect(node).toHaveAttribute("data-work-mail-state", expected);
    if (address === null) {
      expect(within(panel()).queryByTestId("work-mail-address")).not.toBeInTheDocument();
      expect(within(panel()).queryByRole("button", { name: "Remove address" })).not.toBeInTheDocument();
    } else {
      expect(within(panel()).getByTestId("work-mail-address").textContent).toBe(address);
      expect(within(panel()).getByRole("button", { name: "Remove address" })).toBeEnabled();
    }
    const hint = within(panel()).queryByTestId("work-mail-pending-hint");
    if (expected === "pending") expect(hint).toBeVisible();
    else expect(hint).not.toBeInTheDocument();
    for (const iso of Object.values(STORED_TIMES)) {
      for (const rendering of [iso, formatInstant(iso), iso.slice(0, 4)]) {
        expect(panel().textContent).not.toContain(rendering);
      }
    }
    expect(fetchMock.mock.calls).toEqual([["/api/account/work-mail", { credentials: "same-origin" }]]);
  });

  it("labels its address field and offers the request form only while the feature is enabled", async () => {
    render(<WorkMailPanel />);
    await stateNode();
    const field = within(panel()).getByLabelText("Email address");
    expect(field).toHaveAttribute("type", "email");
    expect(field).toBeRequired();
    expect(panel()).toHaveAttribute("aria-labelledby", "work-mail-heading");
  });

  it("keeps the remove control but no request form once the feature is switched off", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(state(false, { address: "kept@mail.example.org", confirmed: true })));
    render(<WorkMailPanel />);

    expect(await stateNode()).toHaveAttribute("data-work-mail-state", "confirmed");
    expect(within(panel()).queryByLabelText("Email address")).not.toBeInTheDocument();
    expect(within(panel()).getByRole("button", { name: "Remove address" })).toBeEnabled();
  });

  it("posts the typed address, announces the request and reloads the state", async () => {
    fetchMock
      .mockImplementationOnce(() => Promise.resolve(state(true, null)))
      .mockImplementationOnce(() => Promise.resolve(Response.json({ requested: true }, { status: 202 })))
      .mockImplementationOnce(() =>
        Promise.resolve(state(true, { address: "typed@mail.example.org", confirmed: false })));
    render(<WorkMailPanel />);
    await stateNode();

    fireEvent.change(within(panel()).getByLabelText("Email address"), { target: { value: "typed@mail.example.org" } });
    await act(async () => {
      fireEvent.click(within(panel()).getByRole("button", { name: "Send confirmation link" }));
    });

    expect(await within(panel()).findByRole("status")).toBeVisible();
    expect(within(panel()).queryByRole("alert")).not.toBeInTheDocument();
    await expectState("pending");
    expect(fetchMock.mock.calls[1]).toEqual(["/api/account/work-mail", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ address: "typed@mail.example.org" }),
    }]);
    await waitFor(() => expect(requests()).toEqual([
      ["/api/account/work-mail", "GET"],
      ["/api/account/work-mail", "POST"],
      ["/api/account/work-mail", "GET"],
    ]));
  });

  it("says that the mail could not be sent once the server has ended its link", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let ended = false;
      fetchMock.mockImplementation((_url: string, init?: RequestInit) => Promise.resolve(init?.method === "POST"
        ? Response.json({ requested: true }, { status: 202 }) : state(true, { address: "typed@mail.example.org", confirmed: false, ended })));
      render(<WorkMailPanel />);
      await stateNode();
      fireEvent.change(within(panel()).getByLabelText("Email address"), { target: { value: "typed@mail.example.org" } });
      fireEvent.click(within(panel()).getByRole("button", { name: "Send confirmation link" }));
      await expectState("pending");
      expect(within(panel()).getByRole("status")).toBeVisible();

      ended = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(within(panel()).getByRole("alert")).toHaveTextContent("The confirmation mail could not be sent");
      expect(within(panel()).queryByRole("status")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the route's refusal in an alert and reloads nothing", async () => {
    const message = `route-message-${randomBytes(4).toString("hex")}`;
    fetchMock
      .mockImplementationOnce(() => Promise.resolve(state(true, null)))
      .mockImplementationOnce(() => Promise.resolve(Response.json(
        { error: { code: "RATE_LIMITED", message } }, { status: 429, headers: { "retry-after": "60" } })));
    render(<WorkMailPanel />);
    await stateNode();

    fireEvent.change(within(panel()).getByLabelText("Email address"), { target: { value: "typed@mail.example.org" } });
    await act(async () => {
      fireEvent.click(within(panel()).getByRole("button", { name: "Send confirmation link" }));
    });

    expect((await within(panel()).findByRole("alert")).textContent).toBe(message);
    expect(within(panel()).queryByRole("status")).not.toBeInTheDocument();
    expect(requests()).toEqual([["/api/account/work-mail", "GET"], ["/api/account/work-mail", "POST"]]);
  });

  it.each([
    ["deletes the address and shows the none state", () => Response.json({ deleted: true }), "none", "status", "Address removed. No more work mail is sent."],
    ["keeps the address when the delete is refused", () => Response.json({ error: { message: "x" } }, { status: 502 }), "confirmed", "alert", "x"],
  ])("%s", async (_case, answer, expected, role, text) => {
    fetchMock
      .mockImplementationOnce(() => Promise.resolve(state(true, { address: "stored@mail.example.org", confirmed: true })))
      .mockImplementationOnce(() => Promise.resolve(answer()));
    render(<WorkMailPanel />);
    await stateNode();

    fireEvent.click(within(panel()).getByRole("button", { name: "Remove address" }));

    expect(await within(panel()).findByRole(role)).toHaveTextContent(text);
    await expectState(expected);
    expect(fetchMock.mock.calls[1]).toEqual(["/api/account/work-mail", { method: "DELETE", credentials: "same-origin" }]);
  });

  describe.each([
    ["a proxy's page", async () => new Response("<html><body><h1>504 Gateway Time-out</h1></body></html>", { status: 504 })],
    ["no answer", async () => { throw new TypeError("offline"); }],
  ])("after %s", (_label, answer) => {
    it.each([
      ["confirmation", null, "the address was confirmed. Reload this page and check the address's status"],
      ["request", "Send confirmation link", "the address was saved. Reload this page and check the stored address"],
      ["removal", "Remove address", "the address was removed. Reload this page and check the stored address"],
    ])("names the outcome of a %s unknown", async (_label, button, unknown) => {
      if (button === null) window.history.replaceState(null, "", `/dashboard#work-mail-confirm=${randomBytes(32).toString("base64url")}`);
      fetchMock.mockImplementation((_url: string, init?: RequestInit) => Promise.resolve(init?.method === undefined
        ? state(true, { address: "kept@mail.example.org", confirmed: false })
        : answer()));
      render(<WorkMailPanel />);
      await stateNode();

      if (button !== null) {
        fireEvent.change(within(panel()).getByLabelText("Email address"), { target: { value: "typed@mail.example.org" } });
        fireEvent.click(within(panel()).getByRole("button", { name: button }));
      }

      expect((await within(panel()).findByRole("alert")).textContent).toBe(`Overflow did not say whether ${unknown} before trying again.`);
      expect(await stateNode()).toHaveAttribute("data-work-mail-state", "pending");
    });
  });

  it("alerts when the state cannot be loaded", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(Response.json({}, { status: 502 })));
    render(<WorkMailPanel />);

    expect(await within(panel()).findByRole("alert")).toBeVisible();
    expect(within(panel()).queryByTestId("work-mail-state")).not.toBeInTheDocument();
  });

  it("confirms the token the mailed link carries, clearing it from the URL before it is posted", async () => {
    const token = randomBytes(32).toString("base64url");
    const mailed = buildConfirmationMessage({
      from: "work@mail.example.org", to: "reader@mail.example.org", origin: "https://overflow.example.org", token,
    }).content.split("\r\n").find((line) => line.startsWith("https://overflow.example.org/"))!;
    const link = new URL(mailed);
    window.history.replaceState(null, "", `${link.pathname}${link.search}${link.hash}`);
    expect(window.location.pathname).toBe("/dashboard");
    let confirmedOnServer = false;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return Promise.resolve(state(true, { address: "reader@mail.example.org", confirmed: confirmedOnServer }));
      confirmedOnServer = true;
      return Promise.resolve(Response.json({ confirmed: true }));
    });

    render(<WorkMailPanel />);

    expect(await within(panel()).findByRole("status")).toBeVisible();
    const confirm = fetchMock.mock.calls.findIndex(([url]) => url === "/api/account/work-mail/confirm");
    expect(fetchMock.mock.calls[confirm]).toEqual(["/api/account/work-mail/confirm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ token }),
    }]);
    expect(hashAtRequest[confirm]).toBe("");
    expect([window.location.pathname, window.location.search, window.location.hash]).toEqual(["/dashboard", "", ""]);
    // The state is read again after the confirmation lands, so it shows confirmed.
    await waitFor(() => expect(requests().filter(([url]) => url === "/api/account/work-mail")).toHaveLength(2));
    await expectState("confirmed");
  });

  it("alerts on a refused confirmation and still clears the token", async () => {
    window.history.replaceState(null, "", `/dashboard#work-mail-confirm=${randomBytes(32).toString("base64url")}`);
    fetchMock.mockImplementation((url: string, init?: RequestInit) => Promise.resolve(init?.method === "POST"
      ? Response.json({ error: { code: "INVALID_CONFIRMATION", message: "x" } }, { status: 400 })
      : state(true, { address: "reader@mail.example.org", confirmed: false })));

    render(<WorkMailPanel />);

    expect(await within(panel()).findByRole("alert")).toBeVisible();
    expect(window.location.hash).toBe("");
    expect(requests()).toContainEqual(["/api/account/work-mail/confirm", "POST"]);
  });

  it("does not call the link of an address that is already confirmed invalid", async () => {
    window.history.replaceState(null, "", `/dashboard#work-mail-confirm=${randomBytes(32).toString("base64url")}`);
    // The first click used the token up; the reader opens the mail's only link again.
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => Promise.resolve(init?.method === "POST"
      ? Response.json({ error: { code: "INVALID_CONFIRMATION", message: "The confirmation link is invalid or has expired." } }, { status: 400 })
      : state(true, { address: "reader@mail.example.org", confirmed: true })));
    render(<WorkMailPanel />);
    await expectState("confirmed");
    await waitFor(() => expect(requests().filter(([, method]) => method === "GET")).toHaveLength(2));
    await act(async () => {});
    expect(within(panel()).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("posts no confirmation without the confirm hash", async () => {
    window.history.replaceState(null, "", "/dashboard#unrelated=1");
    render(<WorkMailPanel />);
    await stateNode();

    expect(requests()).toEqual([["/api/account/work-mail", "GET"]]);
    expect(window.location.hash).toBe("#unrelated=1");
  });
});
