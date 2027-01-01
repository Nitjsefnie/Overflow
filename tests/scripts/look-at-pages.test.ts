import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { StartedTestContainer } from "testcontainers";
import { pictureName, readArguments, seedSampleRows } from "../../scripts/look-at-pages";
import { runMigrations } from "../../scripts/migrate";
import { closeSql, getSql } from "@/lib/db/client";
import { startPostgresContainer } from "../support/postgres-container";

describe("the look command's arguments", () => {
  it("reads the member, the width, the directory and the pages", () => {
    expect(readArguments(["--as", "sponsor", "--width", "390", "--out", "shots", "/dashboard", "/issues?q=a"]))
      .toEqual({ as: "sponsor", width: 390, out: "shots", help: false, pages: ["/dashboard", "/issues?q=a"] });
    expect(readArguments(["/"])).toMatchObject({ as: undefined, width: 1100 });
  });

  it.each([
    [["--as", "nobody", "/"], /--as takes one of member/],
    [["--width", "wide", "/"], /--width takes a number/],
    [["dashboard"], /starts with "\/"/],
    [[], /at least one page/],
    [["--base-url", "http://127.0.0.1", "/"], /Unknown option/],
  ])("refuses %j", (args, message) => {
    expect(() => readArguments(args)).toThrow(message);
  });

  it.each([
    [undefined, "/", "signed-out-1100"],
    ["sponsor", "/issues?repository=owner%2Frepo", "sponsor-issues-repository-owner-2Frepo-1100"],
  ] as const)("names the picture of %s at %s", (as, page, name) => {
    expect(pictureName(as, page, 1100)).toBe(name);
  });
});

describe("the look command's sample rows", () => {
  let container: StartedTestContainer | undefined;
  let databaseUrl: string;
  const originalDatabaseUrl = process.env.OVERFLOW_DATABASE_URL;

  beforeAll(async () => {
    ({ container, databaseUrl } = await startPostgresContainer({ database: "look_at_pages", user: "look_at_pages" }));
    process.env.OVERFLOW_DATABASE_URL = databaseUrl;
    await runMigrations();
  });

  afterAll(async () => {
    await closeSql();
    await container?.stop();
    if (originalDatabaseUrl === undefined) delete process.env.OVERFLOW_DATABASE_URL;
    else process.env.OVERFLOW_DATABASE_URL = originalDatabaseUrl;
  });

  it("gives every member the state its name says and the contributor the adjusted credit", async () => {
    const sql = getSql();
    const members = await seedSampleRows(sql, databaseUrl);
    const states = new Map((await sql<{ id: string; role: string; state: string }[]>`
      select id, role, enforcement_state as state from users
    `).map(({ id, role, state }) => [id, `${role} ${state}`]));
    expect(Object.fromEntries(Object.entries(members).map(([name, id]) => [name, states.get(id)]))).toEqual({
      member: "MEMBER ACTIVE", moderator: "MODERATOR ACTIVE", sponsor: "MEMBER WARNED",
      contributor: "MEMBER ACTIVE", warned: "MEMBER WARNED", banned: "MEMBER BANNED",
    });
    const [balance] = await sql<{ balance: number }[]>`select balance from balances where account_id = ${members.contributor}`;
    expect(Number(balance.balance)).toBe(9);
  });
});
