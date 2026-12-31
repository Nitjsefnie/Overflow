import { afterAll, beforeAll, expect, it, vi } from "vitest";

// Dynamic route imports retain this file's mocks until the graph is cleared.
afterAll(() => { vi.resetModules(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const account = { id: "00000000-0000-4000-8000-000000000001", role: "MEMBER" };
vi.mock("@/lib/db/client", () => ({ getSql: () => vi.fn() }));
vi.mock("@/lib/fold/postgres-store", () => ({ claimGitHubIdentity: vi.fn() }));
vi.mock("@/lib/auth/account-store", () => ({
  findGitHubAccount: async () => account, findStoredGitHubToken: async () => null,
  sponsorsActiveRegisteredRepository: async () => false, upsertGitHubAccount: async () => account,
  refreshSessionToken: vi.fn(), shouldKeepStoredGitHubToken: () => false,
}));
vi.mock("@/lib/auth/session-guard", () => ({
  readSessionGuardState: async () => ({ state: "LIVE", sessionEpoch: 0 }), revokeAccountSessions: vi.fn(),
  isEpochRejected: () => false, isSessionExpired: () => false,
}));

let route: typeof import("@/app/api/auth/[...nextauth]/route");

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", "local-sign-in-test-secret-not-for-production");
  vi.stubEnv("AUTH_GITHUB_ID", "client-id");
  vi.stubEnv("AUTH_GITHUB_SECRET", "client-secret");
  vi.stubEnv("OVERFLOW_TOKEN_ENCRYPTION_KEY", Buffer.alloc(32, 7).toString("base64url"));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => String(input instanceof Request ? input.url : input).includes("access_token")
    ? Response.json({ access_token: "token", token_type: "bearer", scope: "" })
    : Response.json({ id: 7, login: "visitor" }));
  vi.resetModules();
  route = await import("@/app/api/auth/[...nextauth]/route");
});

/** Next.js rewrites a loopback address in a request's URL to `localhost`; the session cookie stays with the address the browser opened. */
it.each(["http://localhost:3000", "http://127.0.0.1:3000"])("returns a sign-in started at %s to that address", async (origin) => {
  vi.stubEnv("OVERFLOW_APP_URL", origin);
  const { NextRequest } = await import("next/server");
  const jar = new Map<string, string>();
  const send = async (path: string, form?: Record<string, string>) => {
    const headers = { cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "), host: new URL(origin).host };
    const response = await (form ? route.POST : route.GET)(new NextRequest(`${origin}/api/auth/${path}`, form
      ? { method: "POST", headers: { ...headers, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() }
      : { headers }));
    for (const cookie of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!;
      jar.set(name!, value!);
    }
    return response;
  };
  const { csrfToken } = await (await send("csrf")).json() as { csrfToken: string };
  await send("signin/github", { csrfToken, callbackUrl: `${origin}/dashboard` });

  const finished = await send("callback/github?code=granted");

  expect([...jar.keys()].some((name) => name.includes("session-token"))).toBe(true);
  expect(finished.headers.get("location")).toBe(`${origin}/dashboard`);
});
