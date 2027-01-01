import type { Metadata } from "next";
import Link from "next/link";
import { AppShell, PublicAppShell } from "@/components/app-shell";
import { DISPUTE_CONTESTABLE_CASE, DISPUTE_RULES, SANCTION_CONTEST_RULES } from "@/lib/disputes";
import { STARTING_CREDIT_LIMIT } from "@/lib/domain/credit-limit";
import { DONE_WHEN_RULE, NO_PRICE_RULE, OPENING_LABEL_RULE } from "@/lib/domain/listing-rule";
import { RULES_REVISION } from "@/lib/legal-revisions";
import { SANCTION_EFFECT_RULES } from "@/lib/sanctions";

export const metadata: Metadata = { title: "Rules" };

type RulesContentProps = {
  memberName: string;
  isModerator: boolean;
};

export function RulesContent({ memberName, isModerator }: RulesContentProps) {
  return (
    <AppShell memberName={memberName} isModerator={isModerator}>
      <RulesSections />
    </AppShell>
  );
}

/**
 * The rules for a visitor with no session. PublicAppShell supplies no main of
 * its own, so this renders the main.page-content the skip link targets, the
 * way the account-data notice does.
 */
export function PublicRulesContent() {
  return (
    <PublicAppShell>
      <main className="page-content" id="main-content">
        <RulesSections />
      </main>
    </PublicAppShell>
  );
}

function RulesSections() {
  return (
    <>
      <section className="page-heading" aria-labelledby="rules-title">
        <h1 id="rules-title">Rules</h1>
        <p
          className="mono-meta"
          data-legal-revision={RULES_REVISION.document}
          data-version={RULES_REVISION.version}
          data-effective-date={RULES_REVISION.effectiveDate}
        >
          These rules are version {RULES_REVISION.version}, in effect from{" "}
          {RULES_REVISION.effectiveDate}. A correction to{" "}
          <span data-dispute-case>{DISPUTE_CONTESTABLE_CASE}</span> is decided under the Disputes
          section of this page, and cites that date — it is what fixes the text you are held to.
        </p>
        <p>
          How work earns credits and how accounts are reviewed. A repository&apos;s sponsor is the member who registered
          it.
        </p>
        <p>
          The <Link href="/terms">terms page</Link> is the short version, with the hosted
          instance&apos;s terms.
        </p>
      </section>

      <section className="surface rules-card" aria-labelledby="rules-maintainers-heading">
        <h2 id="rules-maintainers-heading">Maintainers</h2>
        <ul className="rules-list">
          <li>
            Have a claim system in place: a contributor claims an issue by being assigned to it. On GitHub, build your
            own, or use{" "}
            <a href="https://github.com/Nitjsefnie-Actions/claim" rel="noreferrer">
              Nitjsefnie-Actions/claim
            </a>
            , a GitHub Action that provides /claim, /unclaim and /release. On GitLab, Overflow does not check for
            comment-based claiming: a project member who can assign issues assigns the contributor.
          </li>
          <li>To offer an issue, put an opening-catalog label on it. {OPENING_LABEL_RULE}</li>
          <li>{DONE_WHEN_RULE}</li>
          <li>
            Between the closing pull request&apos;s final commit and fifteen minutes after its merge, put an
            actual-catalog label on the issue, then a comment, to settle the work. The comment must be nonblank, but its
            wording is not checked; the label and the comment must both be the sponsor&apos;s, and the comment must not
            be edited after the window closes.
          </li>
        </ul>
      </section>

      <section className="surface rules-card" aria-labelledby="rules-contributors-heading">
        <h2 id="rules-contributors-heading">Contributors</h2>
        <ul className="rules-list">
          <li>
            Claim your issue: comment /claim on it. Where the repository does not offer that command, ask in a comment
            to be assigned. The claim holds once the issue is assigned to you.
          </li>
          <li>Follow the repository&apos;s own rules — read its README, CONTRIBUTING and issue templates.</li>
          <li>Send a pull request with &quot;Fixes #N&quot;.</li>
        </ul>
      </section>

      <section className="surface rules-card" aria-labelledby="rules-credits-heading">
        <h2 id="rules-credits-heading">Credits</h2>
        <p className="rules-formula">Credits = final difficulty points − distinct review rounds, with a minimum of 0.</p>
        <ul className="rules-list">
          <li>{NO_PRICE_RULE}</li>
          <li>Review rounds are changes-requested reviews, counted as they stood at merge.</li>
          <li>Work in a repository you sponsor does not change balances.</li>
          <li>Open issues assigned to outside contributors hold credits from your balance.</li>
          <li>Available headroom is your settled balance minus those reservations; it can be negative.</li>
          <li>
            Your limit starts at {STARTING_CREDIT_LIMIT} credits below zero and grows by 1 for every 10 credits of debt
            you work off. At the limit only one of your open, unclaimed issues stays on the board: the one with the
            lowest reserve, then the oldest. Issues already claimed still settle. The others return as soon as your
            balance is above the limit.
          </li>
          <li>A balance funds a posted price; it does not guarantee that anyone will pick the work up.</li>
          <li>
            On GitHub, credits earned before you sign in wait until you sign in with the GitHub account that earned
            them; on GitLab, credits earned before you link the GitLab identity that earned them wait until you link it
            from your dashboard.
          </li>
          <li>
            The credits for a team member&apos;s work go to the balance of the team the member was in at the merge, not
            to the member&apos;s own.
          </li>
          <li>Nobody can sign in as a bot, so a bot&apos;s work moves no credits.</li>
        </ul>
        <h3>Donating work</h3>
        <ul className="rules-list">
          <li>
            To give a claim&apos;s work away, comment exactly /donate on the issue from the account that authored the
            pull request, before it merges. The settlement is recorded as donated, with its points and credits shown,
            and no credits move.
          </li>
          <li>An edited /donate comment does not count.</li>
          <li>
            Deleting the /donate comment, by anyone with write access to the repository, takes the donation back only
            until fifteen minutes after the merge. After that the donation stands, and a deletion that
            Overflow first sees later does not count.
          </li>
          <li>
            A donated settlement that is removed and restored, or drops to unsettled and settles again, while its
            issue is not reread in full counts as paid until Overflow next rereads that issue in full.
          </li>
        </ul>
      </section>

      <section className="surface rules-card" aria-labelledby="rules-disputes-heading">
        <h2 id="rules-disputes-heading">Disputes</h2>
        <ul className="rules-list">
          {DISPUTE_RULES.map((rule) => (
            <li key={rule}>{rule}</li>
          ))}
        </ul>
        <p>
          Ask at the foot of the settlement&apos;s proof page, which you open from{" "}
          <Link href="/settlements">Settlements</Link>. If your pull request was closed and its change landed through
          another one, ask on the <Link href="/disputes">closed PR disputes page</Link>.
        </p>
        <h3>Contesting a sanction</h3>
        <ul className="rules-list">
          {SANCTION_CONTEST_RULES.map((rule) => (
            <li key={rule}>{rule}</li>
          ))}
        </ul>
        <p>
          The sanctioned account asks on the <Link href="/contests">contest page</Link>.
        </p>
      </section>

      <section className="surface rules-card" aria-labelledby="rules-moderation-heading">
        <h2 id="rules-moderation-heading">Moderation</h2>
        <p className="rules-formula">Audit → warn → recalibrate → ban</p>
        <ul className="rules-list">
          <li>Moderation applies to accounts, and every step requires supporting evidence.</li>
          {SANCTION_EFFECT_RULES.map((rule) => (
            <li key={rule}>{rule}</li>
          ))}
        </ul>
      </section>
    </>
  );
}

export default async function RulesPage() {
  const { auth } = await import("@/auth");
  // Resolve the ledger lookup at call time, like @/auth above: the suite runs
  // with `isolate: false`, and a static import here freezes to the real module
  // when another test file (legal-revisions-marker) renders this page first in
  // the shared worker — the member-view flake of issues 953 and 964.
  const { getCurrentUserRole } = await import("@/lib/moderation/current-role");
  const session = await auth();
  const user = session?.user as { id?: unknown; name?: unknown } | undefined;
  // The rendered chrome follows the ledger's current role, not the JWT's role
  // claim: the claim freezes whatever the session carried at sign-in, so a
  // demoted moderator's live session would keep showing the Moderation link.
  // A null role (account gone or pseudonymised) or a failed lookup falls back
  // to the public view rather than crashing the page.
  if (typeof user?.id === "string") {
    const currentRole = await getCurrentUserRole(user.id).catch(() => null);
    if (currentRole !== null) {
      return (
        <RulesContent
          memberName={displayName(user.name)}
          isModerator={currentRole === "MODERATOR"}
        />
      );
    }
  }
  return <PublicRulesContent />;
}

function displayName(name: unknown): string {
  if (typeof name === "string" && name.trim().length > 0) {
    return name;
  }
  return "Member";
}
