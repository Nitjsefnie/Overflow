import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The route-coverage guard for API.md: every route.ts handler under src/app/api
 * appears there as a path string or sits in the allowlist below naming where it
 * is documented instead, and every documented method is one its route exports.
 */

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const apiRoot = join(repoRoot, "src", "app", "api");
const apiDocPath = join(repoRoot, "API.md");

/**
 * OAuth flow machinery and webhook delivery receivers intentionally outside
 * the member-callable API reference. Keys are the route paths exactly as
 * derived from the file tree; comments name their operator documentation.
 */
const ALLOWED_UNDOCUMENTED: Record<string, string> = {
  // Forge delivery receivers are operator material, documented in OPERATING.md ("GitHub OAuth and webhooks").
  "/api/github/webhooks": "OPERATING.md",
  "/api/github/app-webhook": "OPERATING.md",
  "/api/gitlab/webhooks": "OPERATING.md",
  // Auth.js OAuth flow machinery is described in OPERATING.md ("GitHub OAuth and webhooks", the OAuth callback setup).
  "/api/auth/[...nextauth]": "OPERATING.md",
};

/** Every `route.ts` under src/app/api, as full paths. */
function listRouteFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      return listRouteFiles(full);
    }
    return entry.name === "route.ts" ? [full] : [];
  });
}

/** The Next.js App Router route path a route.ts file serves, e.g. `/api/moderation/[id]`. */
function routePathFor(file: string): string {
  const segments = relative(apiRoot, file).split(sep);
  return `/api/${segments.slice(0, -1).join("/")}`;
}

/** API.md spells the App Router's `[id]` directory as `<id>`. */
function docPathFor(routePath: string): string {
  return routePath.replace(/\[([^\]]+)\]/g, "<$1>");
}

/**
 * Whether `docPath` occurs in `doc` as a complete path: an occurrence whose
 * next character is `/` is a prefix of a longer documented path and does not
 * stand in for the route itself.
 */
function appearsAsPathIn(doc: string, docPath: string): boolean {
  let at = doc.indexOf(docPath);
  while (at !== -1) {
    if (doc[at + docPath.length] !== "/") {
      return true;
    }
    at = doc.indexOf(docPath, at + 1);
  }
  return false;
}

describe("API.md route coverage", () => {
  const doc = readFileSync(apiDocPath, "utf8");

  it("documents every API route path that is not explicitly allowlisted", () => {
    const missing = listRouteFiles(apiRoot)
      .map(routePathFor)
      .filter((routePath) => !(routePath in ALLOWED_UNDOCUMENTED))
      .filter((routePath) => !appearsAsPathIn(doc, docPathFor(routePath)))
      .sort();

    expect(missing).toEqual([]);
  });

  it("names only methods the documented route exports", () => {
    const sources = new Map(listRouteFiles(apiRoot).map((file) => [docPathFor(routePathFor(file)), readFileSync(file, "utf8")]));
    const calls = [...doc.matchAll(/\b(GET|POST|PATCH|PUT|DELETE) (\/api\/[\w/<>-]+)/g)].filter(([, , path]) => !path!.startsWith("/api/auth/"));
    expect(calls).not.toEqual([]);
    expect(calls.filter(([, method, path]) => !new RegExp(`export (?:const|async function) ${method}\\b`).test(sources.get(path!) ?? ""))
      .map(([call]) => call)).toEqual([]);
  });

  it("allowlists only route paths that still exist on disk", () => {
    const routePaths = listRouteFiles(apiRoot).map(routePathFor);
    const stale = Object.keys(ALLOWED_UNDOCUMENTED).filter(
      (allowed) => !routePaths.includes(allowed),
    );

    expect(stale).toEqual([]);
  });
});
