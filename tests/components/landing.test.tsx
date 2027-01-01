/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { useTrustedOrigin } from "../support/trusted-origin";

const signIn = vi.hoisted(() => vi.fn());
const recordRegistrationAttempt = vi.hoisted(() => vi.fn().mockName("recordRegistrationAttempt"));

vi.mock("@/auth", () => ({ signIn, auth: async () => null }));
// The registration counter's real write would reach a database. The reset
// drops a real copy an earlier file in this worker cached, so the double binds.
vi.hoisted(() => { vi.resetModules(); });
vi.mock("@/lib/stats/registration-attempts", () => ({ recordRegistrationAttempt }));
afterAll(() => { vi.doUnmock("@/lib/stats/registration-attempts"); vi.resetModules(); });

// The forms submit through the real server actions, which open with the origin
// guard, so the request headers must name the trusted origin (useTrustedOrigin
// sets the app URL).
vi.mock("next/headers", async () => (await import("../support/trusted-origin")).trustedRequestHeaders());

useTrustedOrigin();

import HomePage, { LandingPage, metadata } from "@/app/page";
import { WorkMailPanel } from "@/components/work-mail-panel";
import { GITHUB_REPOSITORY_REGISTRATION_SCOPE } from "@/lib/auth/github-oauth-scopes";
import { registrationAppInstall } from "@/lib/github/registration-app-display";
import { OVERFLOW_OPENING_CATALOG } from "@/lib/opening-catalog-examples";

describe("landing page", () => {
  afterEach(() => {
    signIn.mockReset();
    recordRegistrationAttempt.mockClear();
    vi.unstubAllEnvs();
  });

  // A signed-out reader of the confirmation mail is redirected here with the fragment, and GitHub returns them to a bare /dashboard.
  it("carries a work-mail confirmation link through the sign-in it needs", async () => {
    const requests: [string, unknown][] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      requests.push([url, init?.body === undefined ? null : JSON.parse(String(init.body))]);
      return Response.json({ enabled: true, subscription: { address: "reader@mail.example.org", confirmed: false } });
    });
    try {
      window.history.replaceState(null, "", "/#work-mail-confirm=mailed-token");
      render(await HomePage());
      expect(screen.getByRole("status")).toHaveTextContent("Sign in to confirm your address.");
      fireEvent.click(screen.getByRole("button", { name: "Sign in with GitHub to contribute" }));
      await waitFor(() => expect(signIn).toHaveBeenCalled());
      cleanup();
      window.history.replaceState(null, "", "/dashboard");
      render(<WorkMailPanel />);
      await screen.findByTestId("work-mail-state");
      expect(requests).toContainEqual(["/api/account/work-mail/confirm", { token: "mailed-token" }]);
      cleanup();
      render(await HomePage());
      expect(screen.queryByText("to confirm your address.")).not.toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
      window.history.replaceState(null, "", "/");
    }
  });

  it.each([registrationAppInstall("overflow-registration"), null])("explains configured registration on the landing page with install %o", (install) => {
    const { container } = render(<LandingPage registrationAppConfigured registrationAppInstall={install} />);
    const hero = container.querySelector("section.landing-hero")!;
    const registration = screen.getByRole("button", { name: "Sign in to register a repository" });
    const section = registration.closest("section")!;
    expect(hero.nextElementSibling).toBe(section);
    const heading = within(section).getByRole("heading", { level: 2 });
    expect(heading).toBeVisible();
    expect(heading.id).not.toBe("");
    expect(section).toHaveAccessibleName(heading.textContent!);
    expect(section).toHaveAttribute("aria-labelledby", heading.id);
    expect(hero.querySelectorAll(".landing-action-note")).toHaveLength(1);
    const notes = section.querySelectorAll(".landing-action-note");
    expect(notes).toHaveLength(2);
    expect(Array.from(notes[0]!.querySelectorAll("code"), (element) => element.textContent)).toEqual([GITHUB_REPOSITORY_REGISTRATION_SCOPE]);
    const link = notes[1]!.querySelector("a");
    if (install === null) expect(link).toBeNull();
    else expect(link).toHaveAttribute("href", install.url);
    expect(notes[0]!.compareDocumentPosition(registration) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(registration.compareDocumentPosition(notes[1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([false, true])("names the webhook scope when the registration App is configured: %s", (configured) => {
    const { container } = render(<LandingPage registrationAppConfigured={configured} />);
    const hero = container.querySelector("section.landing-hero")!;
    const registration = screen.getByRole("button", { name: "Sign in to register a repository" });
    const section = registration.closest("section")!;
    expect(hero.nextElementSibling).toBe(section);
    const note = section.querySelector(".landing-action-note")!;
    expect(Array.from(note.querySelectorAll("code"), (element) => element.textContent)).toEqual([GITHUB_REPOSITORY_REGISTRATION_SCOPE]);
  });

  it.each([registrationAppInstall("overflow-registration"), null])("lists exactly the App's repository permissions with install %o", (install) => {
    const { container } = render(<LandingPage registrationAppConfigured registrationAppInstall={install} />);
    const hero = container.querySelector("section.landing-hero")!;
    const registration = screen.getByRole("button", { name: "Sign in to register a repository" });
    const section = registration.closest("section")!;
    expect(hero.nextElementSibling).toBe(section);
    const note = section.querySelectorAll(".landing-action-note")[1]!;
    expect(Array.from(note.querySelectorAll("code"), (element) => element.textContent)).toEqual(["metadata: read", "issues: read", "pull_requests: read"]);
  });

  it.each(["metadata: read", "issues: read", "pull_requests: read"])("does not show %s without the registration App", (permission) => {
    const { container } = render(<LandingPage />);
    expect(container).not.toHaveTextContent(permission);
  });

  it("reads the App display environment during each HomePage render", async () => {
    vi.stubEnv("GITHUB_REGISTRATION_APP_ID", "");
    vi.stubEnv("GITHUB_REGISTRATION_APP_PRIVATE_KEY_PATH", "");
    vi.stubEnv("OVERFLOW_GITHUB_REGISTRATION_APP_SLUG", "overflow-registration");
    const first = render(await HomePage());
    expect(screen.queryByText(/Or register without webhook administration/)).not.toBeInTheDocument();
    first.unmount();
    vi.stubEnv("GITHUB_REGISTRATION_APP_ID", "1");
    vi.stubEnv("GITHUB_REGISTRATION_APP_PRIVATE_KEY_PATH", "/missing.pem");
    render(await HomePage());
    expect(screen.getByRole("link", { name: "install this instance's registration App" }))
      .toHaveAttribute("href", "https://github.com/apps/overflow-registration/installations/new");
  });

  // A contributor grants nothing beyond public identity, so the first action
  // requests the explicit empty scope and lands on the member destination; the
  // per-call scope overrides the provider default.
  it("submits contributor GitHub sign-in through a server action with no scope", async () => {
    render(<LandingPage />);

    expect(screen.getByRole("heading", { level: 1 })).toBeVisible();
    const signInButton = screen.getByRole("button", { name: "Sign in with GitHub to contribute" });
    expect(signInButton.closest("form")).not.toBeNull();
    expect(screen.queryByRole("link", { name: "Sign in with GitHub to contribute" })).not.toBeInTheDocument();
    fireEvent.click(signInButton);

    await waitFor(() => expect(signIn).toHaveBeenCalledExactlyOnceWith("github", { redirectTo: "/dashboard" }, { scope: "" }));
    expect(recordRegistrationAttempt).not.toHaveBeenCalled();
  });

  // The maintainer action asks for webhook administration and returns to the
  // registration page, so the sponsor lands where the wider grant is used.
  it("submits repository-registration sign-in with webhook administration and returns to registration", async () => {
    render(<LandingPage />);

    const registerButton = screen.getByRole("button", { name: "Sign in to register a repository" });
    expect(registerButton.closest("form")).not.toBeNull();
    fireEvent.click(registerButton);

    await waitFor(() => expect(recordRegistrationAttempt).toHaveBeenCalledExactlyOnceWith("REGISTRATION_START"));
    await waitFor(() => expect(signIn).toHaveBeenCalledExactlyOnceWith("github", { redirectTo: "/repositories/new" }, { scope: "admin:repo_hook" }));
  });

  it("offers the contributor sign-in before the repository-registration sign-in, in separate forms", () => {
    render(<LandingPage />);

    const contributor = screen.getByRole("button", { name: "Sign in with GitHub to contribute" });
    const registration = screen.getByRole("button", { name: "Sign in to register a repository" });
    expect(contributor.closest("form")).not.toBe(registration.closest("form"));
    expect(contributor.compareDocumentPosition(registration) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The fold contract measures the first .action-button in the hero: the
    // contributor action keeps that slot and the registration action sits
    // below it as the quieter control.
    expect(document.querySelector(".landing-hero .action-button")).toBe(contributor);
    expect(registration).toHaveClass("quiet-button");
  });

  it.each([false, true])("keeps one primary hero control ahead of every secondary control (App configured: %s)", (configured) => {
    const { container } = render(<LandingPage registrationAppConfigured={configured}
      registrationAppInstall={configured ? registrationAppInstall("overflow-registration") : null} />);
    const main = screen.getByRole("main");
    const hero = container.querySelector<HTMLElement>("section.landing-hero")!;
    const primary = within(hero).getAllByRole("button").find((button) => button.classList.contains("action-button"));
    expect(primary).toBeDefined();

    const controls = [...within(main).getAllByRole("button"), ...within(main).getAllByRole("link")];
    expect(controls.filter((control) => hero.contains(control))).toEqual([primary]);
    const secondary = controls.filter((control) => control !== primary);
    expect(secondary.length).toBeGreaterThan(0);
    for (const control of secondary) {
      expect(hero).not.toContainElement(control);
      expect(control).not.toHaveClass("action-button");
      expect(primary!.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it("does not render a noninteractive landing mark", () => {
    const { container } = render(<LandingPage />);

    expect(container.querySelector(".landing-mark")).toBeNull();
  });

  // A new user can read the terms and rules before any account exists.
  it("links /terms and /rules beside the /account-data link, after the sign-in forms", () => {
    render(<LandingPage />);

    const terms = screen.getByRole("link", { name: "Terms" });
    const rules = screen.getByRole("link", { name: "Rules" });
    expect(terms).toHaveAttribute("href", "/terms");
    expect(rules).toHaveAttribute("href", "/rules");

    const accountData = screen.getByRole("link", { name: "What Overflow stores about your account" });
    const contributor = screen.getByRole("button", { name: "Sign in with GitHub to contribute" });
    const registration = screen.getByRole("button", { name: "Sign in to register a repository" });
    const nav = accountData.closest("nav");
    expect(nav).not.toBeNull();
    expect(nav).toHaveAccessibleName();
    expect(screen.getByRole("main").lastElementChild).toBe(nav);
    for (const link of [terms, rules]) {
      expect(link.closest("nav")).toBe(nav);
      expect(link).toHaveClass("text-link");
      expect(contributor.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(registration.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(accountData.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it("does not present churn as a member metric", () => {
    render(<LandingPage />);

    expect(screen.queryByText(/churn/i)).not.toBeInTheDocument();
  });

  it("speaks of no price or payment in any landing-page configuration or its title", () => {
    const texts = [{}, { registrationAppConfigured: true, registrationAppInstall: registrationAppInstall("overflow-registration") }].map((props) => {
      const view = render(<LandingPage {...props} />);
      // The absence check below means nothing over an empty render.
      expect(within(view.container).getByRole("heading", { level: 1 })).toBeVisible();
      const examples = view.container.querySelector('section[aria-labelledby="landing-examples-title"]');
      expect(examples?.querySelectorAll("article")).toHaveLength(OVERFLOW_OPENING_CATALOG.length);
      const text = view.container.textContent;
      view.unmount();
      return text;
    });
    expect(metadata.title).toMatch(/\S/);

    expect([...texts, metadata.title].join(" ")).not.toMatch(/pric|pa(?:y|id)/i);
  });

  // A sentinel the page cannot hold by accident stands in for the shared limit,
  // so a typed-in copy of today's value fails.
  it("shows the shared starting limit between the lede and the sign-in action", async () => {
    const sentinelLimit = 37;
    vi.resetModules();
    vi.doMock("@/lib/domain/credit-limit", () => ({ STARTING_CREDIT_LIMIT: sentinelLimit }));
    try {
      const { LandingPage: SentinelLandingPage } = await import("@/app/page");
      const { container } = render(<SentinelLandingPage />);
      const hero = container.querySelector(".landing-hero")!;
      const trade = hero.querySelector(".landing-trade");
      expect(trade).not.toBeNull();
      expect(trade).toHaveTextContent(String(sentinelLimit));
      expect(hero.querySelector(".landing-lede")!.compareDocumentPosition(trade!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(trade!.compareDocumentPosition(hero.querySelector("form button")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    } finally {
      vi.doUnmock("@/lib/domain/credit-limit");
      vi.resetModules();
    }
  });

  it("renders one worked example with the label and points for every catalog entry", () => {
    const { container } = render(<LandingPage />);
    const section = container.querySelector('section[aria-labelledby="landing-examples-title"]');
    expect(section).not.toBeNull();
    expect(OVERFLOW_OPENING_CATALOG.length).toBeGreaterThan(0);
    expect(within(section as HTMLElement).getAllByRole("article")).toHaveLength(OVERFLOW_OPENING_CATALOG.length);
    for (const entry of OVERFLOW_OPENING_CATALOG) {
      const heading = within(section as HTMLElement).getByRole("heading", { level: 3, name: entry.label });
      const card = heading.closest("article")!;
      expect(within(card).getByText(String(entry.reservePoints), { exact: true })).toBeVisible();
    }
  });
});

// Issue 39: the sign-in button, the only control on the signed-out landing page,
// sat below the fold. The hero h1 held its clamp ceiling at every desktop width
// and wrapped to four lines, so the button's bottom edge landed at 897px; the
// site header and the line under the lede later held it at 690px under a 6rem
// ceiling. Measured in headless Chromium, the shipped 4rem ceiling brings the
// minimum clearing viewport height to 590px, constant from 1245px wide up
// (635px from 1024 to 1240, where the site header wraps to two rows). A
// 1366x768 laptop panel gives Chrome roughly 625px of viewport once its chrome
// and a taskbar are subtracted, so the button clears 1366x625 by 35px.
//
// The headline wraps to three lines at every width measured, 320 to 1920; the
// 404 and error-fallback headlines share its selector. At 520px wide and below
// the line under the lede sets at 14px, tight to the form: the button ends at
// 572px at 390x600 (621px before), 28px above that fold.
//
// WHAT THIS GUARD IS. A proxy. jsdom does no layout, so nothing here can measure
// where the button lands - the browser measurement above is the evidence, and
// these are bounds on the terms it rests on. Every one is an upper bound on
// something that pushes the button down, or a lower bound on a measure that
// narrowing would wrap into more lines: raising one is a deliberate act, not a
// number to copy across from a diff. jsdom resolves the cascade and clamp(), and
// withLandingPageAt hands it the stylesheet with every viewport length already
// in px, so the bounds are read at 1440px, where all three clamps sit at their
// ceilings, and 390px, where the padding and lede clamps sit at their floors.
//
// WHAT IT IS NOT, in full. It is not a fold check, and cannot become one here -
// Overflow issue 111 tracks the real fix, which is a browser in CI.
//   - It cannot see line counts, so a copy change moves the fold silently.
//   - It cannot see the type faces: the h1's wrap depends on the metrics behind
//     var(--display), and pinning a font stack would be an equality, not a bound.
//   - It covers the elements in main that stack above the button (the site
//     header above main is the geometry check's) and the properties below.
//   - A border shorthand carrying var(), the house idiom for every border in
//     globals.css, is invisible under jsdom 30: it reads style `none` and
//     width 0px like no border, as does a width-only edit on top of it, so it
//     can add any width per edge without failing a bound. jsdom 31 substitutes
//     var() and the effective bounds see it. On a budgeted edge both catch a
//     border without var(): `border-top: 3rem solid #8a8479` and the
//     currentColor spelling resolve to solid and 48px. A width without a style
//     occupies no browser space (border-top-width: 3rem alone on the hero
//     leaves the clearing height at 590px), but the button's var() border is
//     styled (border-bottom-width: 1rem takes it from 49px to 63px tall).
//   - font-weight is bounded on the page, hero and points line: 900 on any of
//     them wraps the 390px points line to four lines (572 to 593px); on another
//     element it measured no move at 1440x600 or 390x600. word-spacing
//     is bounded wherever 0.3em-3em measured a move; the form's is not, as the
//     button resets it. white-space and text-wrap have values that could matter and
//     an ordering this guard cannot establish by measurement. display and
//     font-family would each have to be pinned as an equality, which is the
//     thing this table exists not to be.
//   - Dimensions remain unbounded outside their listed element/property pairs:
//     height and min-height on page, hero and form, and height on button;
//     border-left and border-right on page, hero, form and button; width on
//     page, hero, form and button, and max-width on page, form and button.
//     min-width, max-height, margin-left/right and padding-left/right are not
//     bounded anywhere, nor is box-sizing outside the button. Logical sizing
//     and spacing aliases are only covered where jsdom resolves them into a
//     listed physical property. Positioning (position, inset/top/right/bottom/
//     left, transform, translate), grid/flex sizing and placement, gap,
//     align-content/items/self, justify-content/items/self, overflow,
//     writing-mode and generated content are also unbounded. These can change
//     placement or wrapping without violating the table; re-measure in a
//     browser when changing them.
//   - It cannot evaluate a condition at the width under test (jsdom 30 applies
//     only media-type queries, 31 evaluates @media at 1024x768, container
//     queries never match, @supports ignores width); those are pinned as
//     declarations instead.
//     A @layer block is exempt, because an unlayered declaration always beats
//     a layered one and nothing here is layered - which stops holding the day
//     anything is.
//   - It cannot see an at-rule jsdom's parser drops entirely, and does not try.
//   - It reads both page stylesheets, and refuses an @import rather than pretend to
//     follow it.
type SubtreeElement = "page" | "hero" | "eyebrow" | "h1" | "lede" | "trade" | "form" | "button";

// element, property, direction, and the bound at 1440px and at 390px, from the
// browser measurement above, except the h1 and lede max-width: jsdom's 0.5em
// reading of their ch measures, faithful only to a ch declaration: a non-ch
// max-width in their stylesheet rules is refused, max-inline-size and inline
// styles are not (the geometry check measures those at its viewports). Infinity is `none` or `auto`.
type BudgetRow = [SubtreeElement, string, "atMost" | "atLeast", number, number];

const FOLD_BUDGET: BudgetRow[] = [
  // The page's own box, and the type it hands down: the button takes its font
  // from here through `button, input, textarea { font: inherit }`. Its
  // padding-bottom and border-bottom sit below the whole stack, so they are
  // absent here rather than pinned at a value nothing can violate.
  ["page", "margin-top", "atMost", 0, 0],
  ["page", "padding-top", "atMost", 40, 32],
  ["page", "border-top", "atMost", 0, 0],
  ["page", "font-size", "atMost", 16, 16],
  ["page", "line-height", "atMost", 24, 24],
  ["page", "word-spacing", "atMost", 0, 0],
  ["page", "font-weight", "atMost", 400, 400],
  // The hero, whose max-width is the headline's wrap measure above ~102px of type.
  ["hero", "margin-top", "atMost", 0, 0],
  ["hero", "padding-top", "atMost", 0, 0],
  ["hero", "border-top", "atMost", 0, 0],
  ["hero", "line-height", "atMost", 24, 24],
  ["hero", "word-spacing", "atMost", 0, 0],
  ["hero", "font-weight", "atMost", 400, 400],
  ["hero", "max-width", "atLeast", 928, 928],
  // The eyebrow: one line of type, the box around it, and the space between it
  // and the headline.
  ["eyebrow", "margin-top", "atMost", 0, 0], ["eyebrow", "margin-bottom", "atMost", 11.2, 11.2],
  ["eyebrow", "padding-top", "atMost", 0, 0], ["eyebrow", "padding-bottom", "atMost", 0, 0],
  ["eyebrow", "border-top", "atMost", 0, 0], ["eyebrow", "border-bottom", "atMost", 0, 0], ["eyebrow", "border-left", "atMost", 0, 0], ["eyebrow", "border-right", "atMost", 0, 0],
  ["eyebrow", "height", "atMost", 17.28, 17.28], ["eyebrow", "min-height", "atMost", 17.28, 17.28],
  ["eyebrow", "font-size", "atMost", 11.52, 11.52], ["eyebrow", "line-height", "atMost", 17.28, 17.28],
  ["eyebrow", "letter-spacing", "atMost", 0.2304, 0.2304],
  ["eyebrow", "word-spacing", "atMost", 0, 0],
  ["eyebrow", "text-transform", "atMost", 2, 2],
  ["eyebrow", "width", "atLeast", Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
  ["eyebrow", "max-width", "atLeast", Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
  // The headline: the measured line box and the terms bounded for wrapping.
  ["h1", "margin-top", "atMost", 0, 0], ["h1", "margin-bottom", "atMost", 16, 16],
  ["h1", "padding-top", "atMost", 0, 0], ["h1", "padding-bottom", "atMost", 0, 0],
  ["h1", "border-top", "atMost", 0, 0], ["h1", "border-bottom", "atMost", 0, 0], ["h1", "border-left", "atMost", 0, 0], ["h1", "border-right", "atMost", 0, 0],
  ["h1", "height", "atMost", 201.6, 147.42], ["h1", "min-height", "atMost", 201.6, 147.42],
  ["h1", "font-size", "atMost", 64, 46.8], ["h1", "line-height", "atMost", 67.2, 49.14],
  ["h1", "letter-spacing", "atMost", -2.88, -2.106],
  ["h1", "word-spacing", "atMost", 0, 0],
  ["h1", "text-transform", "atMost", 0, 0],
  ["h1", "width", "atLeast", Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
  ["h1", "max-width", "atLeast", 416, 304.2],
  // The lede: one line at 1440, two at 390.
  ["lede", "margin-top", "atMost", 0, 0], ["lede", "margin-bottom", "atMost", 28.8, 28.8],
  ["lede", "padding-top", "atMost", 0, 0], ["lede", "padding-bottom", "atMost", 0, 0],
  ["lede", "border-top", "atMost", 0, 0], ["lede", "border-bottom", "atMost", 0, 0], ["lede", "border-left", "atMost", 0, 0], ["lede", "border-right", "atMost", 0, 0],
  ["lede", "height", "atMost", 42, 60], ["lede", "min-height", "atMost", 42, 60],
  ["lede", "font-size", "atMost", 28, 20], ["lede", "line-height", "atMost", 42, 30],
  ["lede", "letter-spacing", "atMost", 0, 0],
  ["lede", "word-spacing", "atMost", 0, 0],
  ["lede", "text-transform", "atMost", 0, 0],
  ["lede", "width", "atLeast", Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
  ["lede", "max-width", "atLeast", 728, 520],
  // The points line under the lede: two lines at 1440. jsdom cannot apply the
  // narrow-screen rule pinned below, so the 390 column is the line as measured
  // without it (four lines of 16px type); with it the browser reads 14px, 0, 63px.
  ["trade", "margin-top", "atMost", 0, 0], ["trade", "margin-bottom", "atMost", 16, 16],
  ["trade", "padding-top", "atMost", 0, 0], ["trade", "padding-bottom", "atMost", 0, 0],
  ["trade", "border-top", "atMost", 0, 0], ["trade", "border-bottom", "atMost", 0, 0], ["trade", "border-left", "atMost", 0, 0], ["trade", "border-right", "atMost", 0, 0],
  ["trade", "height", "atMost", 48, 96], ["trade", "min-height", "atMost", 48, 96],
  ["trade", "font-size", "atMost", 16, 16], ["trade", "line-height", "atMost", 24, 24],
  ["trade", "letter-spacing", "atMost", 0, 0],
  ["trade", "word-spacing", "atMost", 0, 0],
  ["trade", "font-weight", "atMost", 400, 400],
  ["trade", "text-transform", "atMost", 0, 0],
  ["trade", "width", "atLeast", Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
  ["trade", "max-width", "atLeast", Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
  // The form wrapping the button contributes nothing of its own today. Its
  // padding-bottom and border-bottom are below the button, so they are absent.
  ["form", "margin-top", "atMost", 0, 0],
  ["form", "padding-top", "atMost", 0, 0],
  ["form", "border-top", "atMost", 0, 0],
  ["form", "font-size", "atMost", 16, 16],
  ["form", "line-height", "atMost", 24, 24],
  // The button's own box: 49px tall under a 24px margin, its top and bottom
  // borders the 2px solid Chrome measured at both widths.
  ["button", "margin-top", "atMost", 24, 24],
  ["button", "padding-top", "atMost", 10.4, 10.4],
  ["button", "padding-bottom", "atMost", 10.4, 10.4],
  ["button", "border-top", "atMost", 2, 2],
  ["button", "border-bottom", "atMost", 2, 2],
  ["button", "min-height", "atMost", 44.8, 44.8],
  ["button", "box-sizing", "atMost", 0, 0],
  ["button", "font-size", "atMost", 16, 16],
  ["button", "line-height", "atMost", 24, 24],
  ["button", "word-spacing", "atMost", 0, 0],
];

// jsdom cannot evaluate a condition at the width under test, so a conditional
// declaration is pinned as text rather than resolved. These narrow the page's
// gutter and shrink the line under the lede; measured, they move the button up
// (621.00 to 572.00 at 390x600), never down.
const NARROW = "(max-width: 520px), (max-device-width: 600px) and (min-width: 900px)";
const CONDITIONAL_OVERRIDES = [
  `page | ${NARROW} | .app-shell, .landing-page | width: min(100% - 1.2rem, 1180px)`,
  `trade | ${NARROW} | .landing-trade | margin-bottom: 0px`,
  `trade | ${NARROW} | .landing-trade | font-size: 0.875rem`,
];

// Two terms are keywords rather than lengths, so they are compared as a rank:
// a higher rank sets the text wider or the box taller, and an unlisted value is
// refused rather than guessed at.
const KEYWORD_RANKS: Record<string, Record<string, number>> = {
  "text-transform": { none: 0, lowercase: 0, capitalize: 1, uppercase: 2, "full-width": 3, "full-size-kana": 3 },
  "box-sizing": { "border-box": 0, "content-box": 1 },
};

// The synthetic terms above, and the border styles that occupy no space.
const EFFECTIVE_BORDERS: Record<string, string> = { "border-top": "border-top", "border-bottom": "border-bottom", "border-left": "border-left", "border-right": "border-right" };
const NO_BORDER = new Set(["none", "hidden", ""]);
const CH_MEASURED = new Set<SubtreeElement>(["h1", "lede"]);

const BASE_WIDTH = 1440;
const NARROW_WIDTH = 390;
// Both columns were measured at x600; the guard resolves vh at the 625px target.
const MEASURED_HEIGHT = 600;
const VIEWPORT_HEIGHT = 625;
const ROOT_FONT_SIZE = 16;

type ParsedRule = { selectorText: string; condition: string | null; style: CSSStyleDeclaration; cssText: string };

function landingSubtree(): Array<[SubtreeElement, Element]> {
  const button = screen.getByRole("button", { name: "Sign in with GitHub to contribute" });
  const form = button.closest("form");
  if (!form) throw new Error("the sign-in button is no longer inside a form");
  return [
    ["page", document.querySelector("main.landing-page")!],
    ["hero", document.querySelector(".landing-hero")!],
    ["eyebrow", document.querySelector(".landing-hero .eyebrow")!],
    ["h1", screen.getByRole("heading", { level: 1 })],
    ["lede", document.querySelector(".landing-lede")!],
    ["trade", document.querySelector(".landing-trade")!],
    ["form", form],
    ["button", button],
  ];
}

// jsdom 31 resolves viewport lengths at a fixed 1024x768 whatever innerWidth
// says, so the physical ones become px at the width under test and the rest
// (vi/vb, container units falling back to the viewport) are refused.
const VIEWPORT_LENGTH = /(?<![\w.-])(-?(?:\d+\.?\d*|\.\d+))[sld]?(vw|vh|vmin|vmax)(?![\w-])/gi;
const UNRESOLVED_LENGTH = /[\d.]+(?:[sld]?(?:vw|vh|vi|vb|vmin|vmax)|cq(?:w|h|i|b|min|max))(?![\w-])/i;

function atViewport(css: string, width: number): string {
  const sides: Record<string, number> = { vw: width, vh: VIEWPORT_HEIGHT, vmin: Math.min(width, VIEWPORT_HEIGHT), vmax: Math.max(width, VIEWPORT_HEIGHT) };
  const resolved = css.replace(/ \* var\(--(vw|vh), 1\1\)/g, "$1").replace(VIEWPORT_LENGTH, (_, value: string, unit: string) => `${(Number(value) * sides[unit.toLowerCase()]) / 100}px`);
  const left = UNRESOLVED_LENGTH.exec(resolved);
  if (left) throw new Error(`the fold budget cannot resolve "${left[0]}" at ${width}px wide; measure the fold in a browser and teach this guard the unit`);
  return resolved;
}

// A fresh mount and stylesheet per width: each width's sheet carries its own
// rewritten viewport lengths.
function withLandingPageAt<T>(width: number, read: (sheet: CSSStyleSheet) => T): T {
  const style = document.createElement("style");
  style.textContent = atViewport(readFileSync("src/app/globals.css", "utf8") + "\n" + readFileSync("src/app/landing.css", "utf8"), width);
  document.head.append(style);
  try {
    render(<LandingPage />);
    return read(style.sheet!);
  } finally {
    cleanup();
    style.remove();
  }
}

function toPixels(value: string, fontSize: number, property: string, direction: "atMost" | "atLeast", term: string): number {
  const trimmed = value.trim();
  const ranks = KEYWORD_RANKS[property];
  if (ranks) {
    const rank = ranks[trimmed];
    if (rank === undefined) {
      throw new Error(`${term} resolves to "${value}", a value this guard has no ordering for; measure the fold in ` +
        "a browser and give it a rank");
    }
    return rank;
  }
  // An unconstrained term is on the safe side of either bound: it imposes no
  // height of its own, and it wraps the text into no extra line. Reading it as
  // whichever end of the range the bound allows keeps a deleted measure or
  // minimum from failing, since removing one can only raise the button. It says
  // nothing about deleting a term that resolves to something else: dropping the
  // headline's negative tracking widens the text, and the bound catches it.
  if (trimmed === "none" || trimmed === "auto") {
    return direction === "atMost" ? 0 : Number.POSITIVE_INFINITY;
  }
  // `normal` is zero spacing and a numeric weight is itself; any other keyword is refused below.
  if (trimmed === "normal" && property.endsWith("-spacing")) return 0;
  if (property === "font-weight" && /^\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  const number = Number.parseFloat(trimmed);
  if (!Number.isNaN(number)) {
    if (trimmed.endsWith("px")) return number;
    if (trimmed.endsWith("rem")) return number * ROOT_FONT_SIZE;
    if (/^-?[\d.]+$/.test(trimmed)) return number * fontSize; // a unitless line-height
  }
  throw new Error(`${term} resolves to "${value}", which this guard cannot compare; measure the fold in a browser ` +
    "and pin the term in px");
}

function conditionOf(rule: CSSRule): string {
  const media = (rule as CSSMediaRule).media?.mediaText;
  return media || (rule as CSSConditionRule).conditionText || rule.cssText.split("{")[0].trim();
}

// Every style rule in the sheet, with the condition it sits under. A @layer
// block is walked as if unconditional: in a browser an unlayered declaration
// beats a layered one, so a layered rule cannot override anything this
// stylesheet declares.
function styleRules(sheet: CSSStyleSheet): { rules: ParsedRule[]; imports: string[] } {
  const rules: ParsedRule[] = [];
  const imports: string[] = [];
  const walk = (list: CSSRuleList, condition: string | null) => {
    for (const rule of Array.from(list)) {
      const styleRule = rule as CSSStyleRule;
      if (typeof styleRule.selectorText === "string") {
        rules.push({
          selectorText: styleRule.selectorText.replace(/\s+/g, " "),
          condition,
          style: styleRule.style,
          cssText: styleRule.cssText,
        });
        continue;
      }
      if (rule.constructor.name === "CSSImportRule") {
        imports.push(rule.cssText);
        continue;
      }
      const grouping = rule as CSSGroupingRule;
      if (grouping.cssRules) {
        walk(grouping.cssRules, rule.constructor.name === "CSSLayerBlockRule" ? condition : conditionOf(rule));
      }
    }
  };
  walk(sheet.cssRules, null);
  return { rules, imports };
}

function appliesTo(element: Element, rule: ParsedRule): boolean {
  try {
    return element.matches(rule.selectorText);
  } catch {
    // Refuse to classify rather than assume it does not apply.
    throw new Error(`the fold budget cannot evaluate the selector "${rule.selectorText}"; measure the fold in a ` +
      "browser and teach this guard the new shape");
  }
}

describe("landing hero fold budget", () => {
  it.each([BASE_WIDTH, NARROW_WIDTH])(
    "keeps the stack above the sign-in button within the budget measured at %ipx wide",
    (width) => {
      // Read inside the mount: a CSSStyleDeclaration is live, and re-resolves to
      // the defaults once the stylesheet and the element are gone.
      const resolved = withLandingPageAt(width, (sheet) => {
        const values = new Map<SubtreeElement, Record<string, string>>();
        const { rules } = styleRules(sheet);
        for (const [label, element] of landingSubtree()) {
          for (const rule of CH_MEASURED.has(label) ? rules : []) {
            const measure = rule.style.getPropertyValue("max-width");
            if (measure && !/^(none|[\d.]+ch)$/.test(measure) && appliesTo(element, rule))
              throw new Error(`${label} max-width is "${measure}" in ${rule.selectorText}, not a ch measure; measure the fold in a browser and re-derive its bound`);
          }
          const computed = getComputedStyle(element);
          const read: Record<string, string> = { "font-size": computed.fontSize };
          for (const [owner, property] of FOLD_BUDGET) {
            if (owner !== label) continue;
            // A border only occupies space if it has a style; both jsdom
            // versions read an unstyled edge as 0px and a styled one with no
            // declared width as 3px.
            const edge = EFFECTIVE_BORDERS[property];
            read[property] = edge
              ? NO_BORDER.has(computed.getPropertyValue(`${edge}-style`))
                ? "0px"
                : computed.getPropertyValue(`${edge}-width`)
              : computed.getPropertyValue(property);
          }
          values.set(label, read);
        }
        return values;
      });

      for (const [label, property, direction, atBase, atNarrow] of FOLD_BUDGET) {
        const computed = resolved.get(label)!;
        const raw = computed[property];
        const bound = width === BASE_WIDTH ? atBase : atNarrow;
        const term = `${label} ${property} at ${width}px wide (resolved from "${raw}")`;
        // Rounded, because a unitless line-height times a font size lands a
        // thousandth of a pixel above its own bound in binary floating point.
        const pixels =
          Math.round(toPixels(raw, Number.parseFloat(computed["font-size"]), property, direction, term) * 1000) / 1000;
        const hint = `${term}: raising this lowers the sign-in button, so measure the fold in a browser at ${width}x${MEASURED_HEIGHT} before changing the bound`;
        // Soft, so one run names every term that moved rather than only the first.
        if (direction === "atMost") expect.soft(pixels, hint).toBeLessThanOrEqual(bound);
        else expect.soft(pixels, hint).toBeGreaterThanOrEqual(bound);
      }
    },
  );

  it("declares no fold-budget term behind a condition jsdom cannot evaluate", () => {
    const budgeted = new Set(FOLD_BUDGET.map(([, property]) => property));
    const found = withLandingPageAt(BASE_WIDTH, (sheet) => {
      const subtree = landingSubtree();
      return styleRules(sheet)
        .rules.filter((rule) => rule.condition !== null)
        .flatMap((rule) =>
          Array.from(rule.style)
            .filter((property) => budgeted.has(property))
            .flatMap((property) =>
              subtree
                .filter(([, element]) => appliesTo(element, rule))
                .map(
                  ([label]) =>
                    `${label} | ${rule.condition} | ${rule.selectorText} | ${property}: ${rule.style.getPropertyValue(property)}`,
                ),
            ),
        );
    });

    expect(
      found,
      "a conditional declaration reaching the hero: jsdom cannot evaluate it at the width under test, so " +
        "measure the fold in a browser at the widths this applies to and pin it in CONDITIONAL_OVERRIDES",
    ).toEqual(CONDITIONAL_OVERRIDES);
  });

  it("refuses a rule jsdom's CSS parser did not fully understand", () => {
    const unparsed = withLandingPageAt(BASE_WIDTH, (sheet) =>
      styleRules(sheet)
        .rules.filter((rule) => {
          // Everything jsdom kept for this rule, against everything it turned
          // into declarations. A construct it does not implement - CSS nesting
          // in any spelling, a nested at-rule - survives in one and not the
          // other. Comparing the two asks jsdom what it understood instead of
          // scanning the source for punctuation.
          const block = rule.cssText.slice(rule.cssText.indexOf("{") + 1, rule.cssText.lastIndexOf("}"));
          return block.trim() !== rule.style.cssText.trim();
        })
        .map((rule) => `${rule.selectorText} { ${rule.cssText.replace(/\s+/g, " ").slice(0, 120)} }`),
    );

    expect(
      unparsed,
      "jsdom kept part of this rule as text instead of declarations, so the bounds above cannot see " +
        "inside it; measure the fold in a browser and express the rule in CSS this toolchain parses",
    ).toEqual([]);
  });

  it("reads the whole stylesheet", () => {
    const imports = withLandingPageAt(BASE_WIDTH, (sheet) => styleRules(sheet).imports);

    expect(
      imports,
      "this guard reads globals.css and landing.css directly, and jsdom never fetches an @import while " +
        "the bundler inlines it; measure the fold in a browser, then either inline the rules or " +
        "teach this guard to follow the import",
    ).toEqual([]);
  });
});
