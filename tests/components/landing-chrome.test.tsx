/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// Rebind cached consumers to this file's mocks when workers are shared.
vi.hoisted(() => { vi.resetModules(); });
afterAll(() => { vi.resetModules(); });

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  signIn: vi.fn(),
  signInAsContributor: vi.fn(),
  signInForRepositoryRegistration: vi.fn(),
  cookies: new Map<string, { value: string }>(),
  signOutAction: vi.fn(),
  redirect: vi.fn((target: string) => {
    throw new Error(`the landing route must not redirect, but it redirected to ${target}`);
  }),
}));

vi.mock("@/auth", () => ({ auth: mocks.auth, signIn: mocks.signIn }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/lib/auth/sign-in-actions", () => ({ signInAsContributor: mocks.signInAsContributor, signInForRepositoryRegistration: mocks.signInForRepositoryRegistration }));
vi.mock("next/headers", () => ({ cookies: async () => mocks.cookies }));
vi.mock("@/lib/auth/sign-out-action", () => ({ signOutAction: mocks.signOutAction }));

import { readFileSync } from "node:fs";
import { AppShell, PublicAppShell } from "@/components/app-shell";
import HomePage from "@/app/page";
import SignInPage from "@/app/sign-in/page";

/**
 * Signed-out renders: "/" here, "/account-data" in account-data-page.test.tsx,
 * "/rules" in rules.test.tsx, "/terms" in terms-page.test.tsx, and "/stats"
 * in stats-page.test.tsx. The notices route serves a build-generated file without a session.
 */
const PROVEN_PUBLIC_ROUTES = new Set([
  "/",
  "/account-data",
  "/rules",
  "/stats",
  "/terms",
  "/third-party-notices.txt",
]);

// The signed-out entry route carries the site chrome (header, navigation and
// footer through AppShell) like every signed-in page does. These cases walk the
// route itself (with the session mocked away) because the behavior a reader
// depends on lives in the composition: the chrome around the landing content,
// not the content components alone.
describe("signed-out landing chrome", () => {
  beforeEach(() => {
    // Signed out by default; the member-redirect case overrides this once.
    mocks.auth.mockResolvedValue(undefined);
  });

  it("renders the site chrome around the landing content", async () => {
    render(await HomePage());

    const header = screen.getByRole("banner");
    const wordmark = within(header).getByRole("link", { name: "Overflow home" });
    expect(wordmark).toHaveAttribute("href", "/");
    expect(wordmark.querySelector(".mark")).not.toBeNull();
    // The visible text is the product's name — what the issue asks a
    // first-time visitor to see in the chrome. The aria-label above only
    // governs the accessible name, so pin the rendered span itself.
    expect(within(wordmark).getByText("Overflow")).toBeVisible();

    within(header).getByRole("navigation", { name: "Site navigation" });

    expect(screen.getByRole("contentinfo")).toBeVisible();

    // The landing view keeps its own main (the fold-budget guard and the session
    // recovery view both address main.landing-page), so the shell must not add a
    // second one: the landing main is the skip link's target and sits inside the
    // shell, with the hero content inside the main.
    const main = document.querySelector("main.landing-page");
    expect(main).not.toBeNull();
    expect(main).toHaveAttribute("id", "main-content");
    expect(main?.closest(".app-shell")).not.toBeNull();
    expect(document.querySelector("a.skip-link")?.getAttribute("href")).toBe("#main-content");
    // ... and the shell adds no main of its own: a second main would nest one
    // inside another, duplicate the skip link's target id, and silently
    // retarget the skip link at the shell's wrapper instead of the content.
    expect(document.querySelectorAll("main")).toHaveLength(1);
    expect(document.querySelectorAll("#main-content")).toHaveLength(1);

    expect(screen.getByRole("heading", { level: 1 })).toBeVisible();
    const signInButton = screen.getByRole("button", { name: "Sign in with GitHub to contribute" });
    expect(signInButton.closest("form")).not.toBeNull();
    expect(signInButton.closest("main")).toBe(main);
  });

  it("carries only proven-public routes in the site navigation", async () => {
    render(await HomePage());

    const nav = screen.getByRole("navigation", { name: "Site navigation" });
    const hrefs = Array.from(nav.querySelectorAll("a")).map((anchor) => anchor.getAttribute("href"));

    expect(
      hrefs.filter((href) => !PROVEN_PUBLIC_ROUTES.has(href!)),
      "a navigation link appeared without a proof that its route renders for a signed-out visitor",
    ).toEqual([]);
    // The nav is the chrome's list of proven-public routes; today that is
    // exactly the account-data notice.
    expect(hrefs).toContain("/account-data");
  });

  it("keeps every chrome link on a route a signed-out visitor can reach", async () => {
    // This very render is the proof for "/": the route resolved with no session
    // and produced the landing content. A second public route needs the same
    // kind of proof here before the chrome may link it.
    render(await HomePage());
    expect(screen.getByRole("heading", { level: 1 })).toBeVisible();

    // Same-document fragments (the skip link) point back at this page, so only
    // route links need a public render.
    const linked = Array.from(
      new Set(
        Array.from(document.querySelectorAll("a[href]"))
          .map((anchor) => anchor.getAttribute("href"))
          .filter((href): href is string => href !== null && !href.startsWith("#")),
      ),
    );
    expect(linked.length).toBeGreaterThan(0);

    expect(
      linked.filter((href) => !PROVEN_PUBLIC_ROUTES.has(href)),
      "the chrome links a route this suite has no signed-out render for; prove it renders signed-out and add it to the proven set",
    ).toEqual([]);
  });

  it("offers a signed-out visitor nothing that implies a session", async () => {
    render(await HomePage());

    const header = screen.getByRole("banner");
    expect(header.querySelector("form")).toBeNull();
    expect(within(header).queryByRole("button")).not.toBeInTheDocument();
    expect(header.querySelector(".member-stamp")).toBeNull();
    expect(header.querySelector(".session-controls")).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign out" })).not.toBeInTheDocument();
    expect(document.querySelector('a[href="/dashboard"]')).toBeNull();
  });

  it.each([
    ["MEMBER", "landing", HomePage], ["MODERATOR", "landing", HomePage], ["MEMBER", "sign-in", SignInPage],
  ] as const)("sends a signed-in %s from the %s route to the dashboard", async (role, _route, Page) => {
    mocks.auth.mockResolvedValueOnce({ user: { id: "acc-1", role } });
    await expect(Page()).rejects.toThrow("/dashboard");
    expect(mocks.redirect).toHaveBeenCalledWith("/dashboard");
  });

  it.each([["http://localhost:3000/issues?page=2", "/issues?page=2"], [undefined, null]])(
    "starts a sign-in that did not finish again, to %s", async (kept, next) => {
    mocks.cookies.clear();
    if (kept !== undefined) mocks.cookies.set("authjs.callback-url", { value: kept });
    mocks.signInAsContributor.mockClear();
    mocks.signInForRepositoryRegistration.mockClear();
    render(await SignInPage());
    const main = screen.getByRole("main");
    expect(within(main).getByRole("heading", { level: 1 })).toHaveTextContent("The sign-in did not finish.");
    fireEvent.click(within(main).getByRole("button", { name: "Sign in with GitHub" }));
    await waitFor(() => expect(mocks.signInAsContributor).toHaveBeenCalledOnce());
    expect(mocks.signInAsContributor.mock.calls[0]![0].get("next")).toBe(next);
    fireEvent.click(within(main).getByRole("button", { name: "Sign in to register a repository" }));
    await waitFor(() => expect(mocks.signInForRepositoryRegistration).toHaveBeenCalledOnce());
  });

  it("ends the member shell's footer with its own links", () => {
    const member = render(
      <AppShell memberName="Lin" isModerator={false}>
        <p>content</p>
      </AppShell>,
    );
    const footerLinks = () => within(screen.getByRole("contentinfo")).getAllByRole("link").map((link) => link.textContent);
    const memberLinks = footerLinks();
    member.unmount();

    render(
      <PublicAppShell>
        <p>content</p>
      </PublicAppShell>,
    );
    // Compared between the rendered shells, never as a literal sentence, so
    // either side can reword as long as both move together.
    expect(memberLinks.slice(-footerLinks().length)).toEqual(footerLinks());
  });

  it("leaves the skip link out of a printed page", () => {
    expect(readFileSync("src/app/globals.css", "utf8")).toMatch(/@media print \{\s*\.skip-link \{ display: none; \}/);
  });

  it("keeps the composed shell mains from re-insetting inside the shell", () => {
    const stylesheet = readFileSync("src/app/globals.css", "utf8");
    const block = stylesheet.match(/\.app-shell \.landing-page\s*\{[^}]*\}/);
    expect(
      block,
      "the nested shell-main override is gone: a composed main (landing, session recovery) would apply the shared width rule a second time inside .app-shell and no longer align with the header and footer edges",
    ).not.toBeNull();
    const declarations = block![0].replace(/\s+/g, " ");
    expect(declarations).toContain("width: 100%");
    expect(declarations).toContain("margin: 0");
  });
});
