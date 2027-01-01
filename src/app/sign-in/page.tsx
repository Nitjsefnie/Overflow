import type { Metadata } from "next";
import { cookies } from "next/headers";
import Link from "next/link";
import { PublicAppShell } from "@/components/app-shell";
import { signInAsContributor, signInForRepositoryRegistration } from "@/lib/auth/sign-in-actions";
import { readAbandonedDestination } from "@/lib/auth/sign-in-destination";
import { redirectSignedInMember } from "@/lib/dashboard/session";

export const metadata: Metadata = { title: "Sign-in did not finish" };

/** Where Auth.js sends every sign-in that ended without a session (`pages` in src/auth.ts). */
export default async function SignInPage() {
  await redirectSignedInMember();
  const destination = readAbandonedDestination(await cookies());
  return (
    <PublicAppShell>
      <main className="landing-page" id="main-content">
        <section className="empty-state" aria-labelledby="sign-in-title">
          <p className="eyebrow">Sign in</p>
          <h1 id="sign-in-title">The sign-in did not finish.</h1>
          <p>
            It was declined at GitHub, took longer than 15 minutes, or could not be completed. You are not signed in;
            start again to try once more.
          </p>
          <form action={signInAsContributor}>
            {destination === null ? null : <input type="hidden" name="next" value={destination} />}
            <button className="action-button" type="submit">
              Sign in with GitHub
            </button>
          </form>
          <form action={signInForRepositoryRegistration}>
            <button className="quiet-button" type="submit">
              Sign in to register a repository
            </button>
          </form>
          <Link className="text-link" href="/">
            Return to the home page
          </Link>
        </section>
      </main>
    </PublicAppShell>
  );
}
