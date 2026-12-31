/** The landing page's address for a visitor who has to sign in before the page at `path`. */
export function signInFor(path: string, query: Record<string, string | string[] | undefined> = {}): string {
  const search = new URLSearchParams(Object.entries(query).flatMap(([name, value]) => [value ?? []].flat().map((entry) => [name, entry])));
  return `/?next=${encodeURIComponent(search.size === 0 ? path : `${path}?${search}`)}`;
}

/** A page of this site to go on to after the sign-in, or null. The URL parser decides as a browser does: `//host` and `/\host` leave the site. */
export function readSignInDestination(next: unknown): string | null {
  const site = "http://site.invalid";
  if (typeof next !== "string" || !next.startsWith("/") || !URL.canParse(next, site)) return null;
  const { origin, pathname, search, hash } = new URL(next, site);
  return origin === site ? `${pathname}${search}${hash}` : null;
}
