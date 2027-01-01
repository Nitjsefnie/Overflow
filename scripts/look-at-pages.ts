#!/usr/bin/env node
// Starts the application on a scratch database with sample rows, opens pages as one of the sample
// members, and saves a picture and the text of each. CONTRIBUTING.md names the command.
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { Sql } from "postgres";
import { closeSql, getSql } from "../src/lib/db/client.ts";
import { PostgresModerationStore } from "../src/lib/moderation/postgres-store.ts";
import { validDifficultyScheme } from "../tests/support/difficulty-scheme.ts";
import { materializeRepositoryFixture } from "../tests/support/materialized-repository.ts";
import { runMigrations } from "./migrate.ts";
// @ts-expect-error -- untyped .mjs script module
import { OwnedProcesses } from "./owned-processes.mjs";
// @ts-expect-error -- untyped .mjs script module
import { seedBoardFixtureCard, seedFixtureUsers } from "./page-geometry-fixtures.mjs";

const MEMBERS = ["member", "moderator", "sponsor", "contributor", "warned", "banned"] as const;
type Member = (typeof MEMBERS)[number];

/** The open mail confirmation's token: a fixed one, so that its link can be written in the usage text. */
const MAIL_TOKEN = "A".repeat(43);

const USAGE = `usage: pnpm look [--as MEMBER] [--width PIXELS] [--out DIRECTORY] PATH...

Starts a scratch PostgreSQL (Docker), fills it with sample rows, starts next dev
against it, opens each PATH in headless Chrome, and saves DIRECTORY/NAME.png and
NAME.txt. Then it stops everything it started.

  --as MEMBER      ${MEMBERS.join(", ")};
                   signed out when left out
  --width PIXELS   the window's width (default 1100; a phone is 390)
  --out DIRECTORY  default page-pictures

The contributor's mail confirmation is open at
"/dashboard#work-mail-confirm=${MAIL_TOKEN}".
LAYOUT_CHECK_CHROME names the browser when it is not on PATH.`;

export function readArguments(args: string[]) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      as: { type: "string" }, width: { type: "string", default: "1100" },
      out: { type: "string", default: "page-pictures" }, help: { type: "boolean", default: false },
    },
  });
  const as = MEMBERS.find((name) => name === values.as);
  if (values.as !== undefined && as === undefined) throw new Error(`--as takes one of ${MEMBERS.join(", ")}, got "${values.as}"`);
  if (!/^[1-9]\d{1,3}$/.test(values.width)) throw new Error(`--width takes a number of pixels from 10 to 9999, got "${values.width}"`);
  const wrong = positionals.find((path) => !path.startsWith("/"));
  if (wrong !== undefined) throw new Error(`a page is a path that starts with "/", got "${wrong}"`);
  if (!values.help && positionals.length === 0) throw new Error("name at least one page");
  return { as, width: Number(values.width), out: values.out, help: values.help, pages: positionals };
}

/** "sponsor-dashboard-390" for the sponsor's /dashboard at 390 pixels. */
export function pictureName(as: Member | undefined, page: string, width: number): string {
  return [as ?? "signed-out", ...page.split(/[^\w.]+/).filter(Boolean), width].join("-").slice(0, 200);
}

/** The DevTools events this script listens to, each with only the fields it reads. */
interface BrowserEvent {
  sessionId?: string;
  method: string;
  params: {
    name?: string; loaderId?: string; type?: string; response?: { status: number };
    exceptionDetails?: { text: string; exception?: { description?: string } };
    entry?: { level: string; text: string; url?: string };
    args?: { value?: unknown; description?: string }[];
  };
}

/** Fills an empty, migrated database and returns the account id of each sample member. */
export async function seedSampleRows(sql: Sql, databaseUrl: string): Promise<Record<Member, string>> {
  const { memberUserId: member, moderatorUserId: moderator } = await seedFixtureUsers({ databaseUrl });
  await seedBoardFixtureCard({ databaseUrl });
  const { repositoryId } = await materializeRepositoryFixture(sql);
  const [settlement] = await sql<{ id: string; creditor_id: string; debtor_id: string }[]>`
    select s.id, s.creditor_id, s.debtor_id from settlements s join issues i on i.id = s.issue_id where i.repository_id = ${repositoryId}
  `;
  const { creditor_id: contributor, debtor_id: sponsor } = settlement;
  const [warned, banned] = (await sql<{ id: string }[]>`
    insert into users (github_user_id, github_login) values (501, 'warned'), (502, 'banned') returning id
  `).map(({ id }) => id);

  const store = new PostgresModerationStore(sql);
  const confirmAudit = async (targetAccountId: string): Promise<string> => {
    const opened = await store.openCitedAccountAudit({
      actorId: moderator, targetAccountId, credential: null, reason: "Audit on the cited record.",
      citedRecords: [{ kind: "settlement", id: settlement.id }],
    });
    if (opened.kind !== "ok") throw new Error(`the sample audit was refused: ${JSON.stringify(opened)}`);
    const closed = await store.substantiateAccountAudit({ actorId: moderator, auditId: opened.value.id, reason: "Pattern confirmed.", credential: null });
    if (closed.kind !== "ok") throw new Error(`the sample audit could not be closed: ${JSON.stringify(closed)}`);
    return opened.value.id;
  };
  await confirmAudit(warned);
  for (let strike = 0; strike < 3; strike += 1) await confirmAudit(banned);

  // A credit adjustment: the settlement's sponsor pays its contributor 3 more.
  const auditId = await confirmAudit(sponsor);
  await sql`
    with adjustment as (
      insert into moderation_credit_adjustments (moderation_event_id, calibration_audit_id, target_account_id, gap_per_pair, pair_count, total_amount, reason)
      select id, ${auditId}, ${sponsor}, 3, 1, 3, 'Prices were set too low across these settlements.'
      from moderation_events where target_user_id = ${sponsor} order by created_at desc limit 1
      returning id
    )
    insert into moderation_credit_adjustment_lines (adjustment_id, settlement_id, creditor_id, amount)
    select id, ${settlement.id}, ${contributor}, 3 from adjustment
  `;
  await sql`
    insert into registered_repositories (github_repository_id, provider, instance_url, owner_name, sponsor_id, visibility, github_webhook_id, difficulty_scheme)
    values (777, 'gitlab', 'https://gitlab.com', 'group/project', ${sponsor}, 'PUBLIC', 778, ${sql.json(validDifficultyScheme())})
  `;
  await sql`
    insert into contributor_work_mail_subscriptions (user_id, address, confirm_token_hash, confirm_expires_at)
    values (${contributor}, 'reader@example.test', ${createHash("sha256").update(MAIL_TOKEN).digest()}, now() + interval '24 hours')
  `;
  return { member, moderator, sponsor, contributor, warned, banned };
}

/** Placeholders for every setting the server needs; they win over the checkout's .env. */
function serverEnvironment(databaseUrl: string, baseUrl: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    OVERFLOW_DATABASE_URL: databaseUrl, OVERFLOW_APP_URL: baseUrl,
    AUTH_SECRET: "look-at-pages", AUTH_GITHUB_ID: "local", AUTH_GITHUB_SECRET: "local", AUTH_TRUST_HOST: "true",
    OVERFLOW_TOKEN_ENCRYPTION_KEY: "A".repeat(43), OVERFLOW_DISABLE_RECONCILIATION_SWEEP: "1",
    OVERFLOW_GITHUB_WEBHOOK_URL: "https://overflow.invalid/api/github/webhooks",
    OVERFLOW_GITLAB_WEBHOOK_URL: "https://overflow.invalid/api/gitlab/webhooks",
    OVERFLOW_CONTRIBUTOR_MAIL_SMTP_URL: "smtps://user:pass@mail.example.test:465",
    OVERFLOW_CONTRIBUTOR_MAIL_FROM: "mail@example.test", OVERFLOW_CONTRIBUTOR_MAIL_DAILY_LIMIT: "10",
    NEXT_TELEMETRY_DISABLED: "1",
  };
}

async function startServer(owner: OwnedProcesses, port: number, env: NodeJS.ProcessEnv): Promise<void> {
  const child = owner.spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "-H", "127.0.0.1", "-p", String(port)], {
    cwd: resolve(import.meta.dirname, ".."), env, stdio: ["ignore", "pipe", "pipe"],
  });
  let text = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; });
  for (const deadline = Date.now() + 120_000; ; await delay(250)) {
    if (text.includes("Ready in")) return;
    if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline) throw new Error(`next dev did not start:\n${text}`);
  }
}

async function main(): Promise<void> {
  const { as, width, out, help, pages } = readArguments(process.argv.slice(2));
  if (help) return console.log(USAGE);
  // Both modules act when they are loaded, the first on our own arguments, so they wait for the checks above.
  // @ts-expect-error -- untyped .mjs script module
  const browser = await import("./check-page-geometry.mjs");
  const { pickPrivateHostPort, startPrivatePostgres } = await import("../tests/support/postgres-container.ts");
  const chrome: string = browser.discoverChrome();

  const owner = new OwnedProcesses();
  let container: Awaited<ReturnType<typeof startPrivatePostgres>>["container"] | undefined;
  try {
    const workDir: string = owner.createWorkDir();
    console.log("starting PostgreSQL and next dev");
    const started = await startPrivatePostgres({ database: "overflow", user: "overflow", password: "overflow" });
    container = started.container;
    process.env.OVERFLOW_DATABASE_URL = started.databaseUrl;
    await runMigrations();
    const members = await seedSampleRows(getSql(), started.databaseUrl);

    const port = await pickPrivateHostPort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const env = serverEnvironment(started.databaseUrl, baseUrl);
    await startServer(owner, port, env);

    const { browserUrl } = await browser.launchChromeWithRetry({
      command: chrome,
      spawnChild: (command: string, args: string[], options: object) => owner.spawn(command, args, { ...options, env: { ...process.env, TMPDIR: workDir } }),
      stopChild: owner.stop.bind(owner),
      args: ["--headless=new", "--remote-debugging-port=0", "--no-sandbox", "--disable-gpu", "--hide-scrollbars", "--no-first-run",
        "--no-default-browser-check", `--user-data-dir=${join(workDir, "profile")}`, "about:blank"],
    });
    const client = new browser.DevTools(await browser.openSocket(browserUrl));
    await mkdir(out, { recursive: true });

    for (const page of pages) {
      // next dev builds a page on its first request, which can outlast the time a browser command is given.
      await fetch(`${baseUrl}${page}`, { redirect: "manual" }).then((response) => response.body?.cancel());

      const { targetId } = await client.send("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true });
      const idle = new Set<string>();
      const complaints: string[] = [];
      let status = 0;
      client.on(({ sessionId: from, method, params }: BrowserEvent) => {
        if (from !== sessionId) return;
        const { loaderId, response, exceptionDetails, entry, args } = params;
        if (method === "Page.lifecycleEvent" && params.name === "networkIdle" && loaderId) idle.add(loaderId);
        if (method === "Network.responseReceived" && params.type === "Document" && response) status = response.status;
        if (method === "Runtime.exceptionThrown" && exceptionDetails) complaints.push(exceptionDetails.exception?.description ?? exceptionDetails.text);
        if (method === "Log.entryAdded" && entry?.level === "error") complaints.push(`${entry.text} ${entry.url ?? ""}`);
        if (method === "Runtime.consoleAPICalled" && params.type === "error") complaints.push((args ?? []).map((arg) => arg.value ?? arg.description).join(" "));
      });
      for (const domain of ["Page", "Network", "Runtime", "Log"]) await client.send(`${domain}.enable`, {}, sessionId);
      await client.send("Page.setLifecycleEventsEnabled", { enabled: true }, sessionId);
      await client.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
      if (as !== undefined) {
        const role = as === "moderator" ? "MODERATOR" : "MEMBER";
        await browser.setSessionCookie(client, sessionId, browser.mintSessionCookieValue({ secret: env.AUTH_SECRET, userId: members[as], role }), baseUrl);
      }

      const { loaderId } = await client.send("Page.navigate", { url: `${baseUrl}${page}` }, sessionId);
      for (const deadline = Date.now() + 120_000; !idle.has(loaderId); await delay(100)) {
        if (Date.now() > deadline) throw new Error(`${page} was still loading after two minutes`);
      }
      // The development badge lies over the page.
      await browser.evaluate(client, sessionId, "document.querySelector('nextjs-portal')?.remove()");
      await browser.settleLayout(client, sessionId);

      const { cssContentSize } = await client.send("Page.getLayoutMetrics", {}, sessionId);
      const clip = { x: 0, y: 0, width: cssContentSize.width, height: cssContentSize.height, scale: 1 };
      const { data } = await client.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip }, sessionId);
      const file = join(out, pictureName(as, page, width));
      await writeFile(`${file}.png`, Buffer.from(data, "base64"));
      await writeFile(`${file}.txt`, `${await browser.evaluate(client, sessionId, "document.body.innerText")}\n`);

      const landed = (await browser.evaluate(client, sessionId, "location.href")).slice(baseUrl.length);
      const aside = cssContentSize.width > width ? `, ${cssContentSize.width - width} px wider than the window` : "";
      console.log(`${page}: HTTP ${status}${landed === page ? "" : `, landed on ${landed}`}${aside}, saved ${file}.png`);
      // React's development build says this on every page under the policy the site serves.
      const own = complaints.filter((complaint) => !complaint.startsWith("eval() is not supported in this environment"));
      for (const complaint of own) console.log(`  browser console: ${complaint}`);
    }
  } finally {
    await owner.cleanup();
    await closeSql();
    await container?.stop();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then(() => process.exit(0), (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
