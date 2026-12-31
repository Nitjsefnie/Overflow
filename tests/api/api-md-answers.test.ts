import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createSanctionContestPostHandler } from "@/app/api/contests/route";
import { createModerationAdjustmentPostHandler } from "@/app/api/moderation/recalibration/adjustment/route";
import { createSettlementOverridePostHandler } from "@/app/api/overrides/route";
import { AccountModerationService } from "@/lib/moderation/service";

/** API.md's answers against the ones the routes give: a client branches on the code and shows the message. */
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const doc = readFileSync(join(repoRoot, "API.md"), "utf8");
const id = "00000000-0000-4000-8000-000000000001";

function section(heading: string): string {
  const start = doc.indexOf(`\n## ${heading}\n`);
  expect(start).toBeGreaterThan(-1);
  const end = doc.indexOf("\n## ", start + 1);
  return doc.slice(start, end === -1 ? undefined : end);
}

/** The code column of the table row whose text names `cause`. */
function documentedCode(text: string, cause: RegExp): string | undefined {
  const row = text.split("\n").find((line) => line.startsWith("|") && cause.test(line));
  return row === undefined ? undefined : /\| `([A-Z_]+)` \|/.exec(row)?.[1];
}

function dependencies<Service>(role: "MEMBER" | "MODERATOR", service: Service) {
  return {
    getSession: vi.fn().mockResolvedValue(null),
    findAccountByTokenHash: vi.fn().mockResolvedValue({ id, tokenId: id }),
    getCurrentRole: vi.fn().mockResolvedValue(role),
    createService: async () => service,
  };
}

async function answeredCode(handler: (request: Request) => Promise<Response>, body: unknown): Promise<string | undefined> {
  const response = await handler(new Request("https://overflow.example/api", {
    method: "POST", body: JSON.stringify(body),
    headers: { authorization: `Bearer ovf_${"a".repeat(43)}`, "content-type": "application/json" },
  }));
  return ((await response.json()) as { error?: { code: string } }).error?.code;
}

describe("API.md answers", () => {
  it("carries every fixed message the documented routes answer with", () => {
    const apiRoot = join(repoRoot, "src", "app", "api");
    const text = doc.replace(/\s+/g, " ");
    const missing = readdirSync(apiRoot, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith("route.ts") && !/webhook|nextauth/.test(file))
      .flatMap((file) => [...readFileSync(join(apiRoot, file), "utf8")
        .matchAll(/errorResponse\(\s*(\d{3}),\s*"([A-Z_]+)",\s*"((?:[^"\\]|\\.)*)"/g)]
        .map(([, status, code, message]) => ({ file, status, code, message: message!.replace(/\\"/g, '"') })))
      // A message with a value filled in is documented by its template.
      .filter(({ message }) => !text.includes(message) && !message.includes("(HTTP "))
      .map(({ file, status, code, message }) => `${file} ${status} ${code} ${message}`);

    expect(missing).toEqual([]);
  });

  it.each([
    ["Settlement and calibration overrides", createSettlementOverridePostHandler, "settlementId"],
    ["Sanction contests", createSanctionContestPostHandler, "sanctionEventId"],
  ] as const)("names the code a blank reason is answered with under %s", async (heading, createHandler, subject) => {
    const answered = await answeredCode(createHandler(dependencies("MEMBER", {}) as never), { [subject]: id, reason: " " });

    expect(documentedCode(section(heading), /blank reason/)).toBe(answered);
  });

  it("says of a credit adjustment's reason what the service accepts", async () => {
    const row = section("Moderation").split("\n").find((line) => line.startsWith("| `POST /api/moderation/recalibration/adjustment`"));
    const service = new AccountModerationService({} as never, {} as never);
    const answered = await answeredCode(createModerationAdjustmentPostHandler(dependencies("MODERATOR", service) as never), { targetAccountId: id, reason: "" });

    expect(/"reason": <[^>]*may be blank/.test(row!)).toBe(answered !== "INVALID_INPUT");
  });
});
