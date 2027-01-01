import type { Metadata } from "next";
import { AppShell } from "@/components/app-shell";
import { ClosedPrDisputeRequestForm } from "@/components/closed-pr-dispute-request";
import { ClosedPrDisputeList } from "@/components/closed-pr-dispute-list";
import { isModeratorSession, requireMemberPageSession } from "@/lib/dashboard/session";
import { ClosedPrDisputeService, type ClosedPrDisputeRequest } from "@/lib/moderation/closed-pr-dispute-service";
import { PostgresClosedPrDisputeStore } from "@/lib/moderation/closed-pr-dispute-store";

export const metadata: Metadata = { title: "Closed PR disputes" };

export function ClosedPrDisputesContent({ memberName, isModerator, requests }: {
  memberName: string; isModerator: boolean; requests: readonly ClosedPrDisputeRequest[] | null;
}) {
  return (
    <AppShell memberName={memberName} isModerator={isModerator}>
      <section className="page-heading" aria-labelledby="closed-pr-disputes-title">
        <p className="eyebrow">Recourse</p>
        <h1 id="closed-pr-disputes-title">Dispute a closed PR whose change landed elsewhere.</h1>
        <p>If your pull request was closed and its change was merged another way, you can ask for the credits. One open dispute per pull request is allowed.</p>
        <p>A moderator decides. One who is the sponsor, the contributor or the author of the merged change cannot decide while there is another moderator; a decision by the only moderator says so.</p>
        <p>To grant it, the moderator sets the points, from 1 to 10. Each round of requested changes takes one point off, with a minimum of 0.</p>
      </section>
      <section className="surface" aria-labelledby="closed-pr-dispute-form-heading">
        <h2 id="closed-pr-dispute-form-heading">Request a closed PR dispute</h2>
        <ClosedPrDisputeRequestForm />
      </section>
      <section className="surface" aria-labelledby="closed-pr-dispute-history-heading">
        <h2 id="closed-pr-dispute-history-heading">Your closed PR disputes</h2>
        {requests === null ? <p role="alert">Your closed PR dispute history could not be loaded.</p> : <ClosedPrDisputeList requests={requests} />}
      </section>
    </AppShell>
  );
}

export default async function ClosedPrDisputesPage() {
  const session = await requireMemberPageSession("/disputes");
  let requests: ClosedPrDisputeRequest[] | null = null;
  try {
    const service = new ClosedPrDisputeService(new PostgresClosedPrDisputeStore());
    requests = await service.listDisputes({ id: session.user.id });
  } catch {
    // A failed history read leaves filing available.
  }
  return <ClosedPrDisputesContent memberName={session.user.name} isModerator={isModeratorSession(session)} requests={requests} />;
}
