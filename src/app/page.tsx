import type { Metadata } from "next";
import Link from "next/link";
import { PublicAppShell } from "@/components/app-shell";
import { GITHUB_REPOSITORY_REGISTRATION_SCOPE } from "@/lib/auth/github-oauth-scopes";
import { readSignInDestination } from "@/lib/auth/sign-in-destination";
import { signInAsContributor, signInForRepositoryRegistration } from "@/lib/auth/sign-in-actions";
import { redirectSignedInMember } from "@/lib/dashboard/session";
import { registrationAppConfigured, registrationAppInstall } from "@/lib/github/registration-app-display";
import type { RegistrationAppDisplayProps } from "@/components/registration-app-guidance";
import { readEnv } from "@/lib/env";
import { STARTING_CREDIT_LIMIT } from "@/lib/domain/credit-limit";
import { OVERFLOW_OPENING_CATALOG } from "@/lib/opening-catalog-examples";
import { plural } from "@/lib/plural";
import "./landing.css";

export const metadata: Metadata = {
  title: "Overflow — cooperative credits",
};

type LandingPageProps = RegistrationAppDisplayProps & { /** The page a signed-out visitor asked for. */ destination?: string | null };

export function LandingPage({ registrationAppConfigured = false, registrationAppInstall = null, destination = null }: LandingPageProps) {
  return (
    <main className="landing-page" id="main-content">
      <section className="landing-hero" aria-labelledby="landing-title">
        <p className="eyebrow">A cooperative ledger for open-source work</p>
        <h1 id="landing-title">Cooperative credits for open-source work.</h1>
        <p className="landing-lede">
          Overflow records completed work, its proof, and credits.
        </p>
        <p className="landing-trade">
          You start at 0 credits. Take an issue and earn credits when your pull request merges. Spend credits on issues you post, which stay on offer until you are {STARTING_CREDIT_LIMIT} credits below zero.
        </p>
        {destination === null ? null : <p role="status">The page you opened needs a sign-in. Sign in with GitHub to go on to it.</p>}
        <form action={signInAsContributor}>
          {destination === null ? null : <input type="hidden" name="next" value={destination} />}
          <button className="action-button" type="submit">
            Sign in with GitHub to contribute
          </button>
        </form>
        <p className="landing-action-note">
          Contributing asks GitHub for nothing beyond your public profile.
        </p>
      </section>
      <section className="landing-registration" aria-labelledby="landing-registration-title">
        <h2 id="landing-registration-title">Register a repository</h2>
        <p className="landing-action-note">
          {registrationAppConfigured
            ? "Registering a repository through Overflow's webhook"
            : "Registering a repository you administer"}{" "}
          needs webhook administration on it, granted through a separate sign-in requesting the{" "}
          <code>{GITHUB_REPOSITORY_REGISTRATION_SCOPE}</code> scope:
        </p>
        <form action={signInForRepositoryRegistration}>
          <button className="quiet-button" type="submit">
            Sign in to register a repository
          </button>
        </form>
        {registrationAppConfigured ? <p className="landing-action-note">
          Or register without webhook administration: use the contributor sign-in above,{" "}
          {registrationAppInstall === null ? "install this instance's registration App"
            : <a href={registrationAppInstall.url}>install this instance&apos;s registration App</a>}{" "}
          on the repository, and choose &quot;GitHub App&quot; on the registration form. The App&apos;s repository
          permissions are <code>metadata: read</code>, <code>issues: read</code>, and <code>pull_requests: read</code>.
        </p> : null}
      </section>
      <section aria-labelledby="landing-examples-title">
        <h2 id="landing-examples-title">Examples of issue sizes</h2>
        <p>These examples use Overflow&apos;s own opening catalog; each repository chooses its own.</p>
        <p>While an issue is assigned to an outside contributor, as many credits as its listed points are held from the balance of the sponsor, the member who registered the repository. On merge, the contributor earns one credit per settled point, minus one per distinct changes-requested review round, with a minimum of zero.</p>
        <div className="landing-principles landing-examples">
          {OVERFLOW_OPENING_CATALOG.map((entry) => (
            <article key={entry.label}>
              <h3>{entry.label}</h3>
              <p><strong>{entry.reservePoints}</strong> {plural(entry.reservePoints, "point")}</p>
              <p>{entry.example}</p>
            </article>
          ))}
        </div>
      </section>
      <section className="landing-principles" aria-label="How Overflow works">
        <article>
          <h2>Each repository rates its own issues</h2>
          <p>It chooses its labels and says how many points, from 1 to 10, each stands for.</p>
        </article>
        <article>
          <h2>Every credit can be traced</h2>
          <p>Each settlement links the issue, the pull request and the merge that it came from.</p>
        </article>
        <article>
          <h2>Ratings are compared</h2>
          <p>Overflow compares how sponsors rate outside work with how they rate their own, so that low ratings of outside work are noticed.</p>
        </article>
      </section>
      <nav className="landing-links" aria-label="More information">
        <Link className="text-link" href="/account-data">
          What Overflow stores about your account
        </Link>
        <Link className="text-link" href="/terms">
          Terms
        </Link>
        <Link className="text-link" href="/rules">
          Rules
        </Link>
        <Link className="text-link" href="/stats">
          Statistics
        </Link>
      </nav>
    </main>
  );
}

export default async function HomePage({ searchParams }: { searchParams?: Promise<{ next?: string | string[] }> } = {}) {
  const appConfigured = registrationAppConfigured(process.env);
  const destination = readSignInDestination((await searchParams)?.next);
  await redirectSignedInMember(destination ?? undefined);
  return (
    <PublicAppShell>
      <LandingPage registrationAppConfigured={appConfigured} destination={destination}
        registrationAppInstall={appConfigured ? registrationAppInstall(readEnv("GITHUB_REGISTRATION_APP_SLUG")) : null} />
    </PublicAppShell>
  );
}
