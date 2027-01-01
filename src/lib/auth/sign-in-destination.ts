export function signInFor(path: string, query: Record<string, string | string[] | undefined> = {}): string {
  const search = new URLSearchParams(Object.entries(query).flatMap(([name, value]) => [value ?? []].flat().map((entry) => [name, entry])));
  return `/?next=${encodeURIComponent(search.size === 0 ? path : `${path}?${search}`)}`;
}

/** The URL parser reads as a browser does: `//host` and `/\host` leave the site, also as the path it returns. */
export function readSignInDestination(next: unknown): string | null {
  const site = "http://site.invalid";
  if (typeof next !== "string" || !next.startsWith("/") || !URL.canParse(next, site)) return null;
  const { origin, pathname, search, hash } = new URL(next, site);
  return origin === site && !pathname.startsWith("//") ? `${pathname}${search}${hash}` : null;
}
