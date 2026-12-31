import { globSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it, vi } from "vitest";

vi.mock("@/auth", () => ({ auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }));

// The tab, the history list and Next's route announcer all read the title.
it("gives every page a title of its own", async () => {
  const pages = globSync("src/app/**/page.tsx");
  const titles = await Promise.all(pages.map(async (page) => {
    const { metadata } = await import(resolve(page)) as { metadata?: { title?: unknown } };
    return [page, metadata?.title] as const;
  }));

  expect(titles).not.toEqual([]);
  expect(titles.filter(([, title]) => typeof title !== "string")).toEqual([]);
  expect(new Set(titles.map(([, title]) => title)).size).toBe(titles.length);
}, 60_000);
