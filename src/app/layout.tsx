import type { Metadata } from "next";
import "./globals.css";
import "./desktop-site.css";

// The proxy's nonce-based script CSP (src/proxy.ts) reaches Next's
// bootstrap scripts only on dynamically rendered documents: prerendered HTML
// is produced at build time with no request nonce, so 'strict-dynamic' blocks
// every script a static page serves (measured live: without this flag /terms,
// /account-data and every 404 serve blocked scripts with hydration dead).
// Next's CSP guide requires it: "When you use nonces in your CSP, all pages
// must be dynamically rendered." The root layout is the one segment whose
// config covers every route, the not-found route included, so the declaration
// lives here.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: { default: "Overflow — cooperative credit", template: "%s — Overflow" },
  description: "A cooperative ledger for open-source work.",
  icons: "/mark.svg",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
