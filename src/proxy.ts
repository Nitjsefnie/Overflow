import { NextRequest, NextResponse } from "next/server";

// Script CSP: give every document a per-request nonce so Next's
// bootstrap scripts stay allowlisted without unsafe-inline. Next merges
// headers() and proxy response headers by overwriting same-named keys, so
// exactly ONE Content-Security-Policy header reaches the wire — this one. It
// therefore also carries the frame pair's CSP leg (frame-ancestors 'none'),
// single-sourced here; next.config keeps only the X-Frame-Options
// fallback. No default-src (which would silently constrain styles, images and
// connects this app has not audited), no unsafe-inline and no unsafe-eval (the
// nonce plus strict-dynamic replaces them); only the development server, whose
// React rebuilds server stacks with eval, gets unsafe-eval. Next parses the nonce out of the
// request's Content-Security-Policy header and applies it to its own scripts
// automatically, so the request and the response carry the same value.

export function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const developmentEval = process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : "";
  const contentSecurityPolicyHeaderValue = `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${developmentEval}; frame-ancestors 'none'`;

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", contentSecurityPolicyHeaderValue);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", contentSecurityPolicyHeaderValue);

  return response;
}

// Docs' production matcher, minus the docs' api exclusion: this app's API
// routes are matched too. Static assets, the favicon and prefetches are
// skipped — a prefetched RSC payload must not receive a different nonce than
// its document, or hydration breaks. Prefetch exclusion lives in `missing`,
// never in the source pattern. (The docs' dev-only purpose: prefetch condition
// is carried unconditionally: a header-keyed skip is harmless in production
// and a static literal is what the pinned test compiles.)
export const config = {
  matcher: [
    {
      source: "/((?!_next/static|_next/image|favicon.ico).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
