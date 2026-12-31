import { afterAll, expect, it, vi } from "vitest";

const { redirect } = vi.hoisted(() => ({
  redirect: vi.fn((target: string) => { throw new Error(`redirected to ${target}`); }),
}));

vi.mock("@/auth", () => ({ auth: async () => null, signIn: vi.fn(), signOut: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect, useRouter: () => ({ refresh: vi.fn() }) }));

// Rebind cached consumers to this file's mocks when workers are shared.
vi.hoisted(() => { vi.resetModules(); });
afterAll(() => { vi.resetModules(); });

// The public rules and terms pages link /contests; the others are opened from bookmarks and shared links.
it.each([
  ["/contests", () => import("@/app/contests/page")],
  ["/team", () => import("@/app/team/page")],
  ["/issues", () => import("@/app/issues/page")],
  ["/settlements", () => import("@/app/settlements/page")],
] as const)("keeps %s as the destination of a visitor who has to sign in first", async (path, load) => {
  const { default: Page } = await load() as { default: () => Promise<unknown> };
  redirect.mockClear();

  await expect(Page()).rejects.toThrow("redirected to");

  expect(decodeURIComponent(redirect.mock.calls[0]![0])).toContain(path);
});
