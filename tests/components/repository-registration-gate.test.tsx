/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectNoConsoleOutput, spyOnConsoleOutput } from "../support/console-guard";
import NewRepositoryPage from "@/app/repositories/new/page";

const mocks = vi.hoisted(() => ({
  getTokenSummary: vi.fn(),
  listRegisteredCatalogs: vi.fn(),
  requireMemberPageSession: vi.fn(),
  signInForRepositoryRegistration: vi.fn(),
  confirmSignInForApiToken: vi.fn(),
  redirect: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("next/navigation", () => ({ redirect: mocks.redirect, useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock("@/lib/tokens/postgres-store", () => ({
  PostgresApiTokenStore: class { getTokenSummary = mocks.getTokenSummary; },
}));
vi.mock("@/lib/dashboard/registered-repositories", () => ({ listRegisteredCatalogs: mocks.listRegisteredCatalogs }));
vi.mock("@/lib/dashboard/session", () => ({
  requireMemberPageSession: mocks.requireMemberPageSession,
  isModeratorSession: () => false,
}));
vi.mock("@/lib/auth/sign-in-actions", () => ({
  signInForRepositoryRegistration: mocks.signInForRepositoryRegistration,
  confirmSignInForApiToken: mocks.confirmSignInForApiToken,
}));

function memberSession(canAdministerWebhooks: boolean) {
  return { user: { id: "member-id", name: "Ada", role: "MEMBER", canAdministerWebhooks } };
}

/** The linked GitLab identity the identities route answers with; never a token. */
const gitlabIdentity = {
  id: "gl-1",
  provider: "gitlab",
  instanceUrl: "https://gitlab.example",
  forgeLogin: "gl-user",
  verifiedAt: "2026-09-01T00:00:00.000Z",
};

const catalog = (repositoryUrl: string, instanceUrl: string | null) => ({
  repositoryUrl, instanceUrl, openingName: "Band", actualName: "Result",
  openingLabels: [{ label: "small", comparisonPoints: 3, reservePoints: 3 }],
  actualLabels: Array.from({ length: 10 }, (_, index) => ({ label: `done ${index + 1}`, points: index + 1 })),
});

const registrationForm = () => screen.getByRole("form", { name: "Register one repository" });
const authorizeButton = () => screen.queryByRole("button", { name: "Authorize webhook administration on GitHub" });
const scopeNotice = () => screen.queryByRole("region", { name: "Webhook administration required" });

beforeEach(() => {
  vi.stubEnv("GITHUB_REGISTRATION_APP_ID", "");
  vi.stubEnv("GITHUB_REGISTRATION_APP_PRIVATE_KEY_PATH", "");
  vi.stubEnv("OVERFLOW_GITHUB_REGISTRATION_APP_SLUG", "");
  spyOnConsoleOutput();
  mocks.getTokenSummary.mockReset().mockResolvedValue(null);
  mocks.listRegisteredCatalogs.mockReset().mockResolvedValue([]);
  mocks.signInForRepositoryRegistration.mockReset();
  mocks.confirmSignInForApiToken.mockReset();
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input) => {
    if (String(input).includes("/api/forge-identities")) {
      return Response.json({ identities: [gitlabIdentity] });
    }
    return Response.json({ labels: [] });
  }));
});

afterEach(() => {
  try {
    expectNoConsoleOutput();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

// A contributor who signed in with no scope reaches this page
// without GitHub webhook administration. Registering a GitHub repository
// needs it, so choosing GitHub shows why and sends them through GitHub
// authorization again for the wider grant. Registering a GitLab project
// does not — its hook is created with the linked identity's PAT — so the
// Forge choice and the GitLab path stay reachable regardless.
describe("repository registration page scope gate", () => {
  it.each(["overflow-registration", "", "../invalid"])("guides a scope-less sponsor with App slug %s without reading a key", async (slug) => {
    vi.stubEnv("GITHUB_REGISTRATION_APP_ID", "1");
    vi.stubEnv("GITHUB_REGISTRATION_APP_PRIVATE_KEY_PATH", "/missing-registration-key.pem");
    vi.stubEnv("OVERFLOW_GITHUB_REGISTRATION_APP_SLUG", slug);
    mocks.requireMemberPageSession.mockResolvedValue(memberSession(false));
    render(await NewRepositoryPage());
    const notice = scopeNotice()!;
    expect(notice.querySelectorAll("p")).toHaveLength(2);
    expect(notice.querySelectorAll("p")[1]!.textContent).toBe("Or register through this instance's registration App, " +
      'which needs no admin:repo_hook permission: install it on the repository, choose "Install our GitHub App" as the registration method above, and register.');
    const link = within(notice).queryByRole("link", { name: "install it" });
    if (slug === "overflow-registration") expect(link).toHaveAttribute("href", "https://github.com/apps/overflow-registration/installations/new");
    else expect(link).toBeNull();
    expect(within(registrationForm()).getByRole("combobox", { name: "GitHub registration method" })).toHaveValue("oauth_hook");
  });

  it("rechecks configuration at each page render and leaves the catalog form unchanged", async () => {
    mocks.listRegisteredCatalogs.mockResolvedValue([catalog("co-op/harbour", null)]);
    mocks.requireMemberPageSession.mockResolvedValue(memberSession(false));
    const first = render(await NewRepositoryPage());
    expect(screen.queryByRole("combobox", { name: "GitHub registration method" })).not.toBeInTheDocument();
    expect(scopeNotice()!.querySelectorAll("p")).toHaveLength(1);
    first.unmount();
    vi.stubEnv("GITHUB_REGISTRATION_APP_ID", "1");
    vi.stubEnv("GITHUB_REGISTRATION_APP_PRIVATE_KEY_PATH", "/missing.pem");
    render(await NewRepositoryPage());
    expect(within(registrationForm()).getByRole("combobox", { name: "GitHub registration method" })).toBeInTheDocument();
    expect(within(screen.getByRole("form", { name: "Change a repository's difficulty catalog" }))
      .queryByRole("combobox", { name: "GitHub registration method" })).not.toBeInTheDocument();
  });

  it("uses the public-identity sign-in for App registration and restores the OAuth gate when selected", async () => {
    vi.stubEnv("GITHUB_REGISTRATION_APP_ID", "1");
    vi.stubEnv("GITHUB_REGISTRATION_APP_PRIVATE_KEY_PATH", "/missing.pem");
    mocks.requireMemberPageSession.mockResolvedValue(memberSession(false));
    render(await NewRepositoryPage());

    const choice = within(registrationForm()).getByRole("combobox", { name: "GitHub registration method" });
    fireEvent.change(choice, { target: { value: "app" } });

    expect(within(registrationForm()).getByRole("textbox", { name: "GitHub repository" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Register repository" })).toBeEnabled();
    expect(scopeNotice()).toBeNull();
    expect(authorizeButton()).toBeNull();
    const signIn = screen.getByRole("button", { name: "Sign in with GitHub for App registration" });
    expect(signIn.closest("form")).not.toBe(registrationForm());
    fireEvent.click(signIn);
    await waitFor(() => expect(mocks.confirmSignInForApiToken).toHaveBeenCalledTimes(1));
    expect(mocks.signInForRepositoryRegistration).not.toHaveBeenCalled();

    fireEvent.change(choice, { target: { value: "oauth_hook" } });
    expect(scopeNotice()).not.toBeNull();
    expect(authorizeButton()).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Sign in with GitHub for App registration" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Register repository" })).not.toBeInTheDocument();
  });

  it("keeps the Forge choice for a hookless session and gates only the GitHub path", async () => {
    mocks.requireMemberPageSession.mockResolvedValue(memberSession(false));

    render(await NewRepositoryPage());

    const forge = screen.getByRole("combobox", { name: "GitHub or GitLab" });
    expect(forge).toHaveValue("github");
    expect(registrationForm()).toContainElement(forge);
    // The GitHub path is gated: no repository field, no submit, the
    // explanation and the widening action instead.
    expect(within(registrationForm()).queryByRole("textbox", { name: "GitHub repository" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Register repository" })).not.toBeInTheDocument();
    const notice = scopeNotice();
    expect(notice).not.toBeNull();
    expect(notice).toHaveTextContent(/admin:repo_hook/);
    const authorize = authorizeButton();
    expect(authorize).not.toBeNull();
    const remedyForm = authorize!.closest("form");
    expect(remedyForm).not.toBeNull();
    // Its own form: the widening action never rides the registration submit.
    expect(remedyForm).not.toBe(registrationForm());
    fireEvent.click(authorize!);

    await waitFor(() => expect(mocks.signInForRepositoryRegistration).toHaveBeenCalledTimes(1));
  });

  it("lets a hookless session choose GitLab and reach the GitLab registration fields and submit", async () => {
    mocks.requireMemberPageSession.mockResolvedValue(memberSession(false));

    render(await NewRepositoryPage());
    fireEvent.change(screen.getByRole("combobox", { name: "GitHub or GitLab" }), { target: { value: "gitlab" } });

    expect(screen.getByRole("combobox", { name: "Instance" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Project" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Register repository" })).toBeEnabled();
    expect(scopeNotice()).toBeNull();
    expect(authorizeButton()).toBeNull();
    await waitFor(() => expect(screen.getByRole("option", { name: /gitlab\.example/ })).toBeInTheDocument());
  });

  it("re-gates the GitHub path when a hookless session switches back from GitLab", async () => {
    mocks.requireMemberPageSession.mockResolvedValue(memberSession(false));

    render(await NewRepositoryPage());
    const forge = screen.getByRole("combobox", { name: "GitHub or GitLab" });
    fireEvent.change(forge, { target: { value: "gitlab" } });
    fireEvent.change(forge, { target: { value: "github" } });

    expect(scopeNotice()).not.toBeNull();
    expect(authorizeButton()).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Register repository" })).not.toBeInTheDocument();
    await waitFor(() => expect(fetch).toHaveBeenCalled());
  });

  it("keeps the catalog-change form and the token panel available to a hookless session", async () => {
    mocks.requireMemberPageSession.mockResolvedValue(memberSession(false));
    mocks.listRegisteredCatalogs.mockResolvedValue([catalog("co-op/harbour", null), catalog("group/project", "https://gitlab.example")]);

    const { rerender } = render(await NewRepositoryPage({ searchParams: Promise.resolve({ catalog: "co-op/harbour" }) }));

    const form = screen.getByRole("form", { name: "Change a repository's difficulty catalog" });
    expect(form).toHaveAttribute("id", "catalog-change");
    const repository = within(form).getByLabelText("GitHub repository");
    expect(repository).toHaveValue("co-op/harbour");
    expect(within(repository).queryByRole("option", { name: "group/project" })).toBeNull();
    await waitFor(() => expect(within(form).getByLabelText("Opening label 1")).toBeEnabled());

    mocks.listRegisteredCatalogs.mockResolvedValue([]);
    rerender(await NewRepositoryPage());
    expect(screen.queryByRole("form", { name: "Change a repository's difficulty catalog" })).toBeNull();
    expect(screen.getByRole("region", { name: "Overflow API token" })).toBeInTheDocument();
  });

  it("renders the GitHub registration fields and no widening sign-in for a session that can administer webhooks", async () => {
    mocks.requireMemberPageSession.mockResolvedValue(memberSession(true));

    render(await NewRepositoryPage());

    expect(within(registrationForm()).getByRole("textbox", { name: "GitHub repository" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Register repository" })).toBeEnabled();
    expect(scopeNotice()).toBeNull();
    expect(authorizeButton()).toBeNull();
  });
});
