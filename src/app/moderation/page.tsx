import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { ClosedPrDisputeList } from "@/components/closed-pr-dispute-list";
import { DecisionNotice } from "@/components/decision-notice";
import type { ClosedPrDisputeRequest } from "@/lib/moderation/closed-pr-dispute-service";
import type { GitHubGraphqlBudgetAssessment } from "@/lib/github/rate-limit-budget";
import { formatInstant } from "@/lib/format-instant";
import { accountName } from "@/lib/dashboard/labels";
import { plural } from "@/lib/plural";
import type { BannedAccountProjection } from "@/lib/moderation/banned-accounts";
import type { OpenContestRequestProjection } from "@/lib/moderation/sanction-contest-service";
import type { CreditIssuedProjection, PickupProjection } from "@/lib/dashboard/ledger-panels";
import type {
  EnforcementHistoryProjection,
  ModerationRepositoryProjection,
  RecalibratingAccountProjection,
  UnwritableClosureQueues,
} from "@/lib/dashboard/queries";
import type { AuditCandidateProjection } from "@/lib/dashboard/audit-candidates";
import type { OpenAuditProjection } from "@/lib/dashboard/settlement-calibration";
import {
  isModeratorSession,
  requireMemberPageSession,
  type MemberPageSession,
} from "@/lib/dashboard/session";
import type { OpenSettlementOverrideRequest } from "@/lib/overrides/service";

export const metadata: Metadata = { title: "Moderation" };

export default async function ModerationPage() {
  const session = await requireMemberPageSession("/moderation");
  if (!isModeratorSession(session)) {
    redirect("/dashboard");
  }

  const { ModerationControls, RecalibrationPlanControl, RecalibrationCreditAdjustmentControl, BanReversalControl } =
    await import("@/components/moderation-controls");
  const { SanctionContestDecisionControl } = await import("@/components/sanction-contest-decision");
  const { OpenAuditForm } = await import("@/components/open-audit-form");
  const { ModeratorRoster } = await import("@/components/moderator-roster");
  const { GitHubBudgetPanel } = await import("@/components/github-budget-panel");
  const { SettlementOverrideQueue } = await import("@/components/settlement-override-queue");
  const { UnwritableClosureQueue } = await import("@/components/unwritable-closure-queue");
  const { UnwritableClosureHistory } = await import("@/components/unwritable-closure-history");

  let audits: OpenAuditProjection[] | null;
  let auditCandidates: AuditCandidateProjection[] | null;
  let auditRepositories: ModerationRepositoryProjection[] | null;
  let history: EnforcementHistoryProjection[] | null = null;
  let recalibratingAccounts: RecalibratingAccountProjection[] | null = null;
  let bannedAccounts: BannedAccountProjection[] | null = null;
  let openContests: OpenContestRequestProjection[] | null = null;
  let disputes: ClosedPrDisputeRequest[] | null = null;
  try {
    const { ClosedPrDisputeService } = await import("@/lib/moderation/closed-pr-dispute-service");
    const { PostgresClosedPrDisputeStore } = await import("@/lib/moderation/closed-pr-dispute-store");
    disputes = await new ClosedPrDisputeService(new PostgresClosedPrDisputeStore()).listDisputes();
  } catch {
    // The dispute queue names its own failed read.
  }
  let moderators: { accountId: string; githubLogin: string; isConfigured: boolean }[] | null = null;
  let githubBudget: { owner: string; assessment: GitHubGraphqlBudgetAssessment }[] | null;
  try {
    const { assessGraphqlBudget, gitHubGraphqlBudget, readGraphqlBudgetReserve } = await import("@/lib/github/rate-limit-budget");
    const store = gitHubGraphqlBudget();
    const reserve = readGraphqlBudgetReserve(process.env);
    const now = new Date();
    githubBudget = store.owners().map((owner) => ({
      owner, assessment: assessGraphqlBudget(store.read(owner, { reserve, now }), { reserve, now }),
    }));
  } catch {
    githubBudget = null;
  }
  const settlementCorrections = await listSettlementCorrections(session.user);
  const unwritableClosures = await loadUnwritableClosures(session.user.id);
  let creditIssued: CreditIssuedProjection[] | null;
  try {
    const { listCreditIssued } = await import("@/lib/dashboard/ledger-panels");
    creditIssued = await listCreditIssued();
  } catch {
    creditIssued = null;
  }
  let pickup: PickupProjection | null;
  try {
    const { listPickup } = await import("@/lib/dashboard/ledger-panels");
    pickup = await listPickup();
  } catch {
    pickup = null;
  }
  try {
    const { listEnforcementHistory, listRecalibratingAccounts } = await import("@/lib/dashboard/queries");
    const { listOpenAudits } = await import("@/lib/dashboard/settlement-calibration");
    const { listBannedAccounts } = await import("@/lib/moderation/banned-accounts");
    const { PostgresModerationStore } = await import("@/lib/moderation/postgres-store");
    const { PostgresSanctionContestStore } = await import("@/lib/moderation/sanction-contest-store");
    [audits, history, recalibratingAccounts, bannedAccounts, openContests, moderators] = await Promise.all([
      listOpenAudits(),
      listEnforcementHistory(),
      listRecalibratingAccounts(),
      listBannedAccounts(),
      new PostgresSanctionContestStore().listOpenContestRequests(),
      new PostgresModerationStore().listModerators(),
    ]);
  } catch {
    audits = null;
  }
  try {
    const { listAuditCandidates } = await import("@/lib/dashboard/audit-candidates");
    auditCandidates = await listAuditCandidates();
  } catch {
    auditCandidates = null;
  }
  try {
    const { listModerationRepositories } = await import("@/lib/dashboard/queries");
    auditRepositories = await listModerationRepositories();
  } catch {
    auditRepositories = null;
  }

  return (
    <AppShell memberName={session.user.name} isModerator>
      <section className="page-heading" aria-labelledby="moderation-title">
        <p className="eyebrow">Moderator controls</p>
        <h1 id="moderation-title">Audit before changing a member’s state.</h1>
        <p>Open audits compare paired samples. The sequence is audit, warn, recalibrate, then ban when patterns persist.</p>
      </section>
      <section className="surface" aria-labelledby="open-audit-heading">
        <p className="eyebrow">Start the ladder</p>
        <h2 id="open-audit-heading">Open a calibration audit</h2>
        <p>
          An audit compares an account’s self-work sample against the settlements outsiders granted it over the
          same window. Opening one is the first rung, and it is refused unless both samples clear the pair floor.
        </p>
        {auditCandidates === null ? (
          <p>The audit targets could not be loaded.</p>
        ) : auditRepositories === null ? (
          <p>The audit repositories could not be loaded.</p>
        ) : (
          <OpenAuditForm candidates={auditCandidates} repositories={auditRepositories} />
        )}
      </section>
      <DecisionNotice>
        {audits === null ? (
          <section className="empty-state" aria-labelledby="audit-error-heading">
            <h2 id="audit-error-heading">The audit queue could not be loaded.</h2>
            <p>Check the ledger connection, then return to moderation.</p>
          </section>
        ) : audits.length === 0 ? (
          <section className="empty-state" aria-labelledby="no-audits-heading">
            <h2 id="no-audits-heading">No account audits are open.</h2>
            <p>Review calibration comparisons before opening a new audit.</p>
          </section>
        ) : (
          <section className="audit-queue surface shadow-offset" aria-labelledby="open-audits-heading">
            <h2 id="open-audits-heading">Open audits</h2>
            <ol>
              {audits.map((audit) => (
                <li key={audit.id}>
                  <p>
                    <strong>{audit.targetLogin}</strong> · reported by {audit.reporterLogin} · {Array.isArray(audit.citedRecords)
                      ? `${audit.citedRecords.length} cited ${plural(audit.citedRecords.length, "record")}`
                      : `${audit.settledSampleSize} settled ${plural(audit.settledSampleSize ?? 0, "pair")}`}
                    {audit.repositoryName === null ? " · all repositories" : ` · ${audit.repositoryName}`}
                  </p>
                  {Array.isArray(audit.citedRecords) ? null : (
                    <p>Window: {audit.sampleStartedAt ?? "unknown"} to {audit.sampleEndedAt ?? "unknown"}</p>
                  )}
                  <details>
                    <summary>{Array.isArray(audit.citedRecords) ? "Cited evidence" : "Reproducible cohort evidence and statistics"}</summary>
                    <pre>{JSON.stringify(Array.isArray(audit.citedRecords)
                      ? audit.citedRecords
                      : { definition: audit.cohortDefinition, statistics: audit.cohortStatistics }, null, 2)}</pre>
                  </details>
                  <ModerationControls auditId={audit.id} targetLogin={audit.targetLogin} />
                </li>
              ))}
            </ol>
          </section>
        )}
      </DecisionNotice>
      <section className="surface override-card" aria-labelledby="settlement-corrections-heading">
        <p className="eyebrow">Reported settlements</p>
        <h2 id="settlement-corrections-heading">Settlement corrections</h2>
        <p>
          A settlement is derived from GitHub history, so reconciliation cannot repair one whose evidence never
          existed. Granting a correction records the figure to apply instead: where credits move, they are
          recomputed from that figure and the review rounds the fold counted, and where the sponsor closed their
          own issue it becomes the calibration figure their comparison is drawn from. Either way the correction
          is reapplied on every later reconciliation.
        </p>
        <DecisionNotice>
          {settlementCorrections === null ? (
            <p>The settlement correction queue could not be loaded.</p>
          ) : (
            <SettlementOverrideQueue requests={settlementCorrections} />
          )}
        </DecisionNotice>
      </section>
      <section className="surface override-card" aria-labelledby="unwritable-closures-heading">
        <p className="eyebrow">Closures that settled nothing</p>
        <h2 id="unwritable-closures-heading">Rejected settlement evidence</h2>
        <p>
          A closed issue with a merged pull request settles nothing when its label or rationale missed the
          evidence window. The reason is recorded here so a moderator can review it, and the account named on
          each entry can request a correction: a party from the settlement page, a sponsor who closed their own
          issue from the calibration page.
          If you cannot request a correction, contact the party or sponsor named on the entry.
        </p>
        {unwritableClosures === null ? (
          <p role="alert">The closure queue could not be loaded.</p>
        ) : (
          <UnwritableClosureQueue closures={unwritableClosures.queue} />
        )}
      </section>
      <section className="surface" aria-labelledby="recalibrating-heading">
        <h2 id="recalibrating-heading">Recalibration plans and reactivation</h2>
        <DecisionNotice>
          {recalibratingAccounts === null ? (
            <p>The recalibrating accounts could not be loaded.</p>
          ) : recalibratingAccounts.length === 0 ? (
            <p>No accounts are recalibrating.</p>
          ) : (
            <ol>
              {recalibratingAccounts.map((account) => (
                <li key={account.id}>
                  <p><strong>{account.githubLogin}</strong> · {account.confirmedPatternCount} confirmed patterns</p>
                  {account.ownSanction
                    ? <RecalibrationPlanControl targetAccountId={account.id} targetLogin={account.githubLogin} />
                    : <OwnerSanctionNotice sanction="recalibration" ownerLogins={account.ownerLogins} />}
                  <RecalibrationCreditAdjustmentControl targetAccountId={account.id} targetLogin={account.githubLogin} candidates={auditCandidates} />
                </li>
              ))}
            </ol>
          )}
        </DecisionNotice>
      </section>
      <section className="surface" aria-labelledby="banned-heading">
        <h2 id="banned-heading">Banned accounts</h2>
        <DecisionNotice>
          {bannedAccounts === null ? (
            <p>The banned accounts could not be loaded.</p>
          ) : bannedAccounts.length === 0 ? (
            <p>No accounts are banned.</p>
          ) : (
            <ol>
              {bannedAccounts.map((account) => (
                <li key={account.id}>
                  <p><strong>{account.githubLogin}</strong> · {account.confirmedPatternCount} confirmed patterns</p>
                  {account.ownSanction
                    ? <BanReversalControl targetAccountId={account.id} targetLogin={account.githubLogin} />
                    : <OwnerSanctionNotice sanction="ban" ownerLogins={account.ownerLogins} />}
                </li>
              ))}
            </ol>
          )}
        </DecisionNotice>
      </section>
      <section className="surface" aria-labelledby="sanction-contests-heading">
        <p className="eyebrow">Sanction disputes</p>
        <h2 id="sanction-contests-heading">Sanction contest requests</h2>
        <p>
          A sanctioned account can ask for its sanction to be contested. The deciding moderator is not the one
          who imposed the sanction, or who is under it, where any other moderator exists; with exactly one live moderator, that
          moderator decides and the record says so. A granted contest lifts the sanction it contested.
        </p>
        <DecisionNotice>
          {openContests === null ? (
            <p>The sanction contest queue could not be loaded.</p>
          ) : openContests.length === 0 ? (
            <p>No sanction contest requests are open.</p>
          ) : (
            <ol>
              {openContests.map((contest) => (
                <li key={contest.requestId}>
                  <p>
                    <strong>{contest.accountLogin}</strong> · {contest.sanctionState} · filed {formatInstant(contest.filedAt)}
                  </p>
                  <p>“{contest.requestReason}”</p>
                  <SanctionContestDecisionControl
                    requestId={contest.requestId}
                    accountLogin={contest.accountLogin}
                    sanctionState={contest.sanctionState}
                  />
                </li>
              ))}
            </ol>
          )}
        </DecisionNotice>
      </section>
      <section className="surface" aria-labelledby="closed-pr-disputes-heading">
        <p className="eyebrow">Closed PR disputes</p>
        <h2 id="closed-pr-disputes-heading">Closed PR dispute requests</h2>
        <p>Open requests appear oldest first, followed by decided history. A sponsor, contributor or landing author cannot decide while another moderator exists. A grant requires stored review evidence; its figure is reduced by review rounds, floored at zero.</p>
        <DecisionNotice>
          {disputes === null ? <p role="alert">The closed PR dispute queue could not be loaded.</p> : <ClosedPrDisputeList requests={disputes} moderation />}
        </DecisionNotice>
      </section>
      <section className="surface moderation-card" aria-labelledby="moderators-heading">
        <p className="eyebrow">Who can moderate</p>
        <h2 id="moderators-heading">Moderators</h2>
        <p>
          Moderator status is granted here and recorded with who changed it. An account named in the deployment
          configuration is promoted again at its next sign-in, so removing it from that list is part of revoking
          it for good.
        </p>
        {moderators === null ? (
          <p>The moderators could not be loaded.</p>
        ) : (
          <ModeratorRoster moderators={moderators} candidates={auditCandidates} currentAccountId={session.user.id} />
        )}
      </section>
      <section className="surface" aria-labelledby="unwritable-closure-history-heading">
        <h2 id="unwritable-closure-history-heading">Rejected evidence correction history</h2>
        {unwritableClosures === null ? (
          <p role="alert">The closure correction history could not be loaded.</p>
        ) : (
          <UnwritableClosureHistory closures={unwritableClosures.history} />
        )}
      </section>
      <section className="surface" aria-labelledby="enforcement-history-heading">
        <h2 id="enforcement-history-heading">Enforcement history</h2>
        {history === null ? (
          <p>The enforcement history could not be loaded.</p>
        ) : history.length === 0 ? (
          <p>No enforcement events are recorded.</p>
        ) : (
          <ol>
            {history.map((event) => (
              <li key={event.id}>
                {formatInstant(event.createdAt)} · {event.targetLogin}: {event.priorState} → {event.newState} · {event.reason}
                {event.recalibrationPlan === null ? null : <pre>{JSON.stringify(event.recalibrationPlan, null, 2)}</pre>}
              </li>
            ))}
          </ol>
        )}
      </section>
      <section className="surface" aria-labelledby="credit-issued-heading">
        <p className="eyebrow">Ledger activity</p>
        <h2 id="credit-issued-heading">Credit issued</h2>
        <p>
          Positive creditor legs from settlements and moderation adjustments, grouped per UTC hour.
          Settlement credit lands in the hour its pull request merged, even when it is claimed later: on GitHub when the
          contributor signs in with the account that earned it, on GitLab when they link the identity that earned it. A
          granted override re-prices a settlement in that same hour, so any past bucket can still change.
        </p>
        {creditIssued === null ? (
          <p role="alert">The credit issued could not be loaded.</p>
        ) : creditIssued.length === 0 ? (
          <p>No credit issued is recorded.</p>
        ) : (
          <ol>
            {creditIssued.map((bucket) => (
              <li key={bucket.bucketStartedAt}>
                <time dateTime={bucket.bucketStartedAt}>{formatInstant(bucket.bucketStartedAt)}</time>
                {" · "}<strong>{bucket.issuedTotal}</strong> {plural(bucket.issuedTotal, "credit")}
              </li>
            ))}
          </ol>
        )}
      </section>
      <section className="surface" aria-labelledby="pickup-heading">
        <p className="eyebrow">Open issue stock</p>
        <h2 id="pickup-heading">Pickup</h2>
        <p>
          Posted prices of open issues assigned to outside contributors compared with those awaiting an assignee.
          Issues assigned to their own sponsor are excluded.
        </p>
        {pickup === null ? (
          <p role="alert">Pickup could not be loaded.</p>
        ) : pickup.outsideAssignedIssueCount === 0 && pickup.unassignedIssueCount === 0 ? (
          <p>No open issues are outside-assigned or unassigned.</p>
        ) : (
          <dl className="proof-grid">
            <div>
              <dt>Outside-assigned posted price</dt>
              <dd><strong>{pickup.outsideAssignedPostedPrice}</strong></dd>
            </div>
            <div>
              <dt>Unassigned posted price</dt>
              <dd><strong>{pickup.unassignedPostedPrice}</strong></dd>
            </div>
          </dl>
        )}
      </section>
      <section className="surface" aria-labelledby="github-budget-heading">
        <h2 id="github-budget-heading">GitHub GraphQL budget</h2>
        {githubBudget === null ? (
          <p>The GitHub GraphQL budget could not be loaded.</p>
        ) : githubBudget.length === 0 ? (
          <p data-testid="github-budget-empty" data-budget-state="UNKNOWN">No account budgets have been observed yet.</p>
        ) : githubBudget.map(({ owner, assessment }) => (
          <GitHubBudgetPanel key={owner} owner={owner}
            label={accountName(owner, auditCandidates)}
            assessment={assessment} />
        ))}
      </section>
    </AppShell>
  );
}

/** Stands in for the lift, which is refused for a sanction that is not the account's own. */
function OwnerSanctionNotice({ sanction, ownerLogins }: { sanction: "ban" | "recalibration"; ownerLogins: readonly string[] }) {
  return (
    <p>
      This account holds its {sanction} only through its team owner <strong>{ownerLogins.join(", ")}</strong>, and
      lifting the owner’s own sanction ends it.
    </p>
  );
}

/**
 * The open correction queue, or null when it could not be read.
 *
 * The actor carries the role `requireMemberPageSession` re-read from the
 * database, so the queue is authorized by the same check the decision route
 * makes rather than by having reached this page.
 */
async function listSettlementCorrections(
  moderator: MemberPageSession["user"],
): Promise<OpenSettlementOverrideRequest[] | null> {
  try {
    const { PostgresSettlementOverrideStore } = await import("@/lib/overrides/postgres-store");
    const { SettlementOverrideService } = await import("@/lib/overrides/service");
    const service = new SettlementOverrideService(new PostgresSettlementOverrideStore());
    return await service.listOpenRequests({ id: moderator.id, role: moderator.role });
  } catch {
    return null;
  }
}

async function loadUnwritableClosures(viewerId: string): Promise<UnwritableClosureQueues | null> {
  try {
    const { listUnwritableClosures } = await import("@/lib/dashboard/queries");
    return await listUnwritableClosures(viewerId);
  } catch {
    return null;
  }
}
