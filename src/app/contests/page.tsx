import type { Metadata } from "next";
import Link from "next/link";
import { AppShell } from "@/components/app-shell";
import { SanctionContestRequestForm } from "@/components/sanction-contest-request";
import { SANCTION_CONTESTABLE_CASE, SANCTION_CONTEST_RULES } from "@/lib/disputes";
import { isModeratorSession, requireMemberPageSession } from "@/lib/dashboard/session";
import { getSql } from "@/lib/db/client";
import { formatInstant } from "@/lib/format-instant";
import { PostgresSanctionContestStore } from "@/lib/moderation/sanction-contest-store";
import type {
  FileableSanction,
  SanctionContestRequest,
} from "@/lib/moderation/sanction-contest-service";
import { standingSanctions } from "@/lib/moderation/standing-sanctions";

export const metadata: Metadata = { title: "Contest a sanction" };

type SanctionContestsContentProps = {
  memberName: string;
  isModerator: boolean;
  sanctions: readonly FileableSanction[] | null;
  /** Whether a warning stands: a sanction in force, but none that a contest can target. */
  warned?: boolean;
  requests: readonly SanctionContestRequest[] | null;
};

/**
 * The sanctioned person's filing route: the rules the account files under, the
 * filing form over its live sanctions, and its own request history with
 * outcomes. Session-gated to the signed-in account — the store reads only the
 * account the session names, so the page cannot show another account's
 * contests.
 */
export function SanctionContestsContent({
  memberName,
  isModerator,
  sanctions,
  warned = false,
  requests,
}: SanctionContestsContentProps) {
  // The one-open rule is per sanction, so the withholding is per sanction too:
  // a live sanction whose request is still open is taken out of the form's
  // choices, and an uncontested sanction stays failable beside it.
  const contestedSanctionIds = new Set(
    (requests ?? [])
      .filter((request) => request.state === "OPEN")
      .map((request) => request.sanctionEventId),
  );
  const availableSanctions = (sanctions ?? []).filter((sanction) => !contestedSanctionIds.has(sanction.id));

  return (
    <AppShell memberName={memberName} isModerator={isModerator}>
      <section className="page-heading" aria-labelledby="sanction-contests-title">
        <p className="eyebrow">Recourse</p>
        <h1 id="sanction-contests-title">Contest a sanction.</h1>
        <p><Link href="/disputes">Closed PR disputes</Link> are available when your closed change lands elsewhere.</p>
        <p>
          You can contest <span data-sanction-contest>{SANCTION_CONTESTABLE_CASE}</span> you are living under when
          you believe it is wrong: the sanctioned account asks, a moderator decides, and the answer is recorded
          as moderation history.
        </p>
      </section>

      <section className="surface rules-card" aria-labelledby="sanction-contest-rules-heading">
        <h2 id="sanction-contest-rules-heading">The sanction contest rules</h2>
        <ul className="rules-list" aria-label="The sanction contest rules">
          {SANCTION_CONTEST_RULES.map((rule) => (
            <li key={rule}>{rule}</li>
          ))}
        </ul>
      </section>

      <section className="surface" aria-labelledby="sanction-contest-form-heading">
        <h2 id="sanction-contest-form-heading">Request a contest</h2>
        {sanctions === null ? (
          // A failed read is not a clean bill of health: claiming "no live
          // sanction" on the recourse page for sanctioned accounts would read
          // as a substantive denial, so the failed state names the load
          // instead, exactly as the history section below does.
          <p className="mono-meta">Your live sanctions could not be loaded.</p>
        ) : sanctions.length === 0 && warned ? (
          <p className="mono-meta">
            A warning is in force on this account. It stands and cannot be contested: a contest targets a
            recalibration or a ban.
          </p>
        ) : sanctions.length === 0 ? (
          <p className="mono-meta">
            There is no live sanction on this account — nothing to contest. A contest targets the sanction
            you are under now, not one a reversal already lifted.
          </p>
        ) : (
          <SanctionContestRequestForm sanctions={availableSanctions} />
        )}
      </section>

      <section className="surface" aria-labelledby="sanction-contest-history-heading">
        <h2 id="sanction-contest-history-heading">Your contest requests</h2>
        {requests === null ? (
          <p className="mono-meta">Your contest history could not be loaded.</p>
        ) : requests.length === 0 ? (
          <p className="mono-meta">You have not requested a contest.</p>
        ) : (
          <ol className="override-history" aria-label="Your contest requests">
            {requests.map((request) => (
              <li key={request.id}>
                <p className="override-state">{request.state === "OPEN" ? "Open — still with a moderator" : `Decided — ${request.decision}`}</p>
                <p>Filed {formatInstant(request.createdAt)}: “{request.requestReason}”</p>
                {request.decidedReason === null ? null : (
                  <p className="mono-meta">
                    Decided {request.decidedAt != null ? formatInstant(request.decidedAt) : "at an unknown time"}: “{request.decidedReason}”
                    {request.decidedBySoleModerator ? " — by the only live moderator" : ""}
                  </p>
                )}
              </li>
            ))}
          </ol>
        )}
      </section>
    </AppShell>
  );
}

export default async function SanctionContestsPage() {
  const session = await requireMemberPageSession("/contests");
  const store = new PostgresSanctionContestStore();
  // Each read tracks its own failure: a failed read leaves its value null and
  // the page answers for it honestly — a failed sanctions read must never
  // wear the "no live sanction" verdict, which is a substantive claim on this
  // page, and a failed history read must never wear silence either.
  let sanctions: FileableSanction[] | null = null;
  let warned = false;
  let requests: SanctionContestRequest[] | null = null;
  try {
    warned = (await standingSanctions(getSql(), session.user.id)).some(({ state }) => state === "WARNED");
    sanctions = await store.listFileableSanctions(session.user.id);
  } catch {
    // sanctions stays null; the form region names the failed load.
  }
  try {
    requests = await store.listRequestsForAccount(session.user.id);
  } catch {
    // requests stays null; the history section names the failed load.
  }
  return (
    <SanctionContestsContent
      memberName={session.user.name}
      isModerator={isModeratorSession(session)}
      sanctions={sanctions}
      warned={warned}
      requests={requests}
    />
  );
}
