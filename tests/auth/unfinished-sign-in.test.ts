import { afterAll, beforeAll, expect, it, vi } from "vitest";

// Dynamic route imports retain this file's mocks until the graph is cleared.
afterAll(() => { vi.resetModules(); vi.unstubAllEnvs(); });

vi.mock("next/headers", () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined, set: () => undefined }) }));

const origin = "https://overflow.test";
let route: typeof import("@/app/api/auth/[...nextauth]/route");

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", "unfinished-sign-in-test-secret-not-for-production");
  vi.stubEnv("AUTH_GITHUB_ID", "client-id");
  vi.stubEnv("AUTH_GITHUB_SECRET", "client-secret");
  vi.stubEnv("AUTH_URL", origin);
  vi.stubEnv("OVERFLOW_APP_URL", origin);
  vi.resetModules();
  route = await import("@/app/api/auth/[...nextauth]/route");
});

/** The first callback clears the PKCE cookie, so a browser's repeat of it arrives without one. */
it.each([
  ["callback/github?code=already-used", "a repeated or expired callback"],
  ["callback/github?error=access_denied", "a permission declined at GitHub"],
  ["error?error=Configuration", "Auth.js's own error page"],
  ["signin", "Auth.js's own sign-in page"],
])("sends %s to the app's sign-in page: %s", async (path) => {
  const { NextRequest } = await import("next/server");
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const response = await route.GET(new NextRequest(`${origin}/api/auth/${path}`));
  logged.mockRestore();
  expect(response.status).toBe(302);
  expect(new URL(response.headers.get("location")!, origin).pathname).toBe("/sign-in");
});
