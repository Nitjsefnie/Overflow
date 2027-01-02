import type { Metadata } from "next";
import { readEnv } from "@/lib/env";
import Link from "next/link";
import { AppShell } from "@/components/app-shell";
import { BalanceCard } from "@/components/balance-card";
import { SanctionWarning } from "@/components/sanction-warning";
import { findLiveModeratorStanding, isLastLiveModeratorStanding } from "@/lib/accounts/deletion";
import { enforcementStateLabel, waitingLabel } from "@/lib/dashboard/labels";
import type { HaltedClaimProjection } from "@/lib/dashboard/member-issues";
import type { PageNotices } from "@/lib/dashboard/page-notices";
import type { DashboardProjection } from "@/lib/dashboard/queries";
import { isModeratorSession, requireMemberPageSession } from "@/lib/dashboard/session";
import { getSql } from "@/lib/db/client";
import { formatInstant } from "@/lib/format-instant";
import { formatSigned } from "@/lib/format-signed";
import { plural } from "@/lib/plural";
import { NO_PRICE_RULE, OPENING_LABEL_RULE } from "@/lib/domain/listing-rule";
import { AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN } from "@/lib/github/types";
import { normalizeModeratorGitHubUserIds } from "@/lib/moderation/roles";
import { RegisteredRepositories } from "@/components/registered-repositories";
import { ForgeIdentitiesPanel } from "@/components/forge-identities-panel";
import { AccountControlsPanel } from "@/components/account-controls-panel";
import { WorkMailPanel } from "@/components/work-mail-panel";
import { readContributorMailConfig } from "@/lib/accounts/work-mail-config";
import { PostgresWorkMailStore } from "@/lib/accounts/work-mail-store";
import { confirmSignInForAccountDeletion } from "@/lib/auth/account-deletion-sign-in-action";
import { READ_FAILURE } from "@/lib/read-failure";
import { PostgresApiTokenStore } from "@/lib/tokens/postgres-store";

export const metadata: Metadata = { title: "Dashboard" };

const HALTS: Record<HaltedClaimProjection["halt"], string> = {
  UNREGISTERED: "the repository is unregistered",
  SWITCHED_OFF: "the repository is switched off",
  UNREACHABLE: "Overflow cannot reach the repository, because it was deleted, renamed or made private",
};

type DashboardContentProps = {
  memberName: string;
  isModerator: boolean;
  dashboard: DashboardProjection;
  /**
   * Whether the signed-in account is the instance's last live moderator. The
   * page computes it through the deletion path's own read; the account
   * controls panel turns it into the pre-confirm deletion warning. Nothing
   * about the dashboard's behaviour depends on it.
   */
  isLastLiveModerator?: boolean;
  /**
   * Whether `MODERATOR_GITHUB_USER_IDS` names any GitHub user id. Passed
   * through to the account controls panel so the warning can name an absent
   * recovery path plainly.
   */
  moderatorFloorConfigured?: boolean;
  workMailPanel?: boolean;
  apiToken?: { expiresAt: Date; expired: boolean } | null;
  notices?: Partial<PageNotices>;
};

export function DashboardContent({
  memberName,
  isModerator,
  dashboard,
  isLastLiveModerator = false,
  moderatorFloorConfigured = false,
  workMailPanel = false,
  apiToken = null,
  notices: { awaitingPoints = [], haltedClaims = [], haltedOpenClaims = {}, scoredZero = false } = {},
}: DashboardContentProps) {
  const sponsoring = dashboard.registeredRepositories.some((repository) => repository.active);
  const atLimit = sponsoring && dashboard.settledBalance <= -dashboard.creditLimit;
  const limit = formatSigned(-dashboard.creditLimit);
  return (
    <AppShell memberName={memberName} isModerator={isModerator}>
      <section className="page-heading" aria-labelledby="dashboard-title">
        <p className="eyebrow">Dashboard</p>
        <h1 id="dashboard-title">Your credits.</h1>
        <p>You earn them with work on other members&apos; issues and spend them on your own.</p>
      </section>
      <SanctionWarning state={dashboard.enforcementState} />
      {awaitingPoints.map((merged) => (
        <p key={merged.settlementId} className={`feedback ${merged.sponsor ? "warning" : "pending"}`}>
          <a href={merged.issueUrl}>{merged.repositoryName} #{merged.issueNumber}</a> was merged.{" "}
          {merged.sponsor
            ? `Put a result label on it and then write a comment by ${merged.until}, or the contributor gets nothing.`
            : `The sponsor has until ${merged.until} to set the points.`}
        </p>
      ))}
      {atLimit ? (
        <p className="feedback warning">
          Your balance of {formatSigned(dashboard.settledBalance)} has reached your limit of {limit}. Only one of your
          open, unclaimed issues stays on the board; the others return when your balance is above {limit}. Issues that
          are already claimed still settle. Work on other members&apos; issues raises your balance.{" "}
          <Link href="/issues">Find an issue</Link>
        </p>
      ) : null}
      <div className="dashboard-grid">
        <BalanceCard dashboard={dashboard} sponsoring={dashboard.registeredRepositories.length > 0} />
        <aside className="surface ledger-note" aria-labelledby="next-move-heading">
          <p className="eyebrow">Next move</p>
          {sponsoring && !atLimit ? (
            <>
              <h2 id="next-move-heading">Offer an issue.</h2>
              <p>Put one of your opening labels on an issue, and it appears on the board of the other members.</p>
              <Link className="text-link" href="/repositories/new">Register another repository</Link>
            </>
          ) : (
            <>
              <h2 id="next-move-heading">Take an issue.</h2>
              <p>Pick an issue on the board, claim it where it is filed, and earn credits when your pull request merges.</p>
              <p>
                <Link className="text-link" href="/issues">Find an issue</Link>
                {" · "}
                <Link className="text-link" href="/rules">Read the rules</Link>
                {" · "}
                <Link className="text-link" href="/repositories/new">Register a repository</Link>
              </p>
            </>
          )}
        </aside>
      </div>
      <section className="recent-settlements surface shadow-offset" aria-labelledby="recent-settlements-heading">
        <h2 id="recent-settlements-heading">Recent settlement proofs</h2>
        {dashboard.recentSettlements.length === 0 ? (
          <p className="empty-copy">
            {awaitingPoints.length > 0 ? "The first settlement appears here when its points are set."
              : scoredZero ? <>Merged work has scored zero so far, because no points for it counted in time. <Link href="/settlements">See the history</Link> to ask for a correction.</>
              : "No settlement yet. One appears here when your pull request closes another member's issue, or theirs closes yours."}
          </p>
        ) : (
          <>
            <p className="settlement-history-cue">
              The five newest proofs are below. Everything else — including work that merged and scored zero — is
              on the history page.
            </p>
            <ol className="recent-settlement-list">
              {dashboard.recentSettlements.map((settlement) => (
                <li key={settlement.id}>
                  <article className="recent-settlement">
                    <p className="mono-meta">{settlement.repositoryName}</p>
                    <p className="recent-settlement-links">
                      <a href={settlement.issueUrl}>Issue #{settlement.issueNumber}: {settlement.issueTitle}</a>
                      <a href={settlement.pullRequestUrl}>
                        Pull request #{settlement.pullRequestNumber}: {settlement.pullRequestTitle}
                      </a>
                    </p>
                    <p className="mono-meta">
                      {settlement.status === "UNCLAIMED"
                        ? `${waitingLabel(settlement.neverClaimed)} · ${settlement.credits} ${plural(settlement.credits, "credit")} · review deduction ${settlement.reviewRounds}`
                        : `${settlement.status === "DONATED" ? "Donated · " : ""}${settlement.credits} ${plural(settlement.credits, "credit")} · review deduction ${settlement.reviewRounds}`}
                    </p>
                    <Link className="text-link" href={`/settlements/${settlement.id}`}>
                      View proof for issue #{settlement.issueNumber}
                    </Link>
                  </article>
                </li>
              ))}
            </ol>
          </>
        )}
        <Link className="text-link" href="/settlements">
          See the full settlement history
        </Link>
      </section>
      {dashboard.balanceAdjustments.length === 0 ? null : (
        <section className="surface" aria-labelledby="balance-adjustments-heading">
          <h2 id="balance-adjustments-heading">Balance adjustments</h2>
          <p>A moderator&apos;s decision changed your balance outside a settlement.</p>
          <ol className="facts-list">
            {dashboard.balanceAdjustments.map((adjustment) => (
              <li key={`${adjustment.kind}-${adjustment.id}`}>
                <dl className="issue-facts">
                  <div>
                    <dt>Recorded</dt>
                    <dd>{formatInstant(adjustment.createdAt)}</dd>
                  </div>
                  <div>
                    <dt>Credits</dt>
                    <dd>{formatSigned(adjustment.points)}</dd>
                  </div>
                  <div>
                    <dt>Decision</dt>
                    <dd>
                      {adjustment.pullRequest === null ? "Credit adjustment after an audit of ratings" : (
                        <>
                          Granted dispute of{" "}
                          <a href={adjustment.pullRequest.url}>
                            {adjustment.pullRequest.repositoryName} pull request #{adjustment.pullRequest.number}
                          </a>
                        </>
                      )}
                    </dd>
                  </div>
                  {adjustment.reason === null ? null : (
                    <div>
                      <dt>Reason</dt>
                      <dd>{adjustment.reason}</dd>
                    </div>
                  )}
                </dl>
              </li>
            ))}
          </ol>
        </section>
      )}
      <section className="surface" aria-labelledby="claimed-issues-heading">
        <h2 id="claimed-issues-heading">Issues you claimed</h2>
        {dashboard.claimedIssues.length + dashboard.unpricedClaims.length + haltedClaims.length === 0 ? <p>No open issue of another member is assigned to you.</p> : (
          <ul className="facts-list">
            {dashboard.claimedIssues.filter(({ id }) => !haltedClaims.some((halted) => halted.id === id)).map((claim) => (
              <li key={claim.id}>
                <dl className="issue-facts">
                  <div>
                    <dt>Issue</dt>
                    <dd>
                      <a href={claim.url}>{claim.repositoryName} #{claim.issueNumber}: {claim.title}</a>
                    </dd>
                  </div>
                  <div>
                    <dt>Catalog</dt>
                    <dd>{catalogPhrase(claim)}</dd>
                  </div>
                  {claim.alreadySettled ? (
                    <div>
                      <dt>Credits</dt>
                      <dd>None: the issue is already settled, so further work on it earns no credits.</dd>
                    </div>
                  ) : null}
                </dl>
              </li>
            ))}
            {[
              ...dashboard.unpricedClaims.map((claim) => ({ ...claim, credits: "None: the issue has no opening label that counts, so work on it earns no credits." })),
              ...haltedClaims.map((claim) => ({ ...claim, credits: `None while ${HALTS[claim.halt]}. Ask the sponsor before you go on.` })),
            ].map((claim) => (
              <li key={claim.url}>
                <dl className="issue-facts">
                  <div>
                    <dt>Issue</dt>
                    <dd>
                      <a href={claim.url}>{claim.repositoryName} #{claim.issueNumber}: {claim.title}</a>
                    </dd>
                  </div>
                  <div>
                    <dt>Credits</dt>
                    <dd>{claim.credits}</dd>
                  </div>
                </dl>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="surface" aria-labelledby="open-claims-heading">
        <h2 id="open-claims-heading">Claims on your issues</h2>
        {dashboard.openClaims.length === 0 ? <p>Nobody holds a claim on your issues.</p> : (
          <ul className="facts-list">
            {dashboard.openClaims.map((claim) => (
              <li key={claim.id}>
                <dl className="issue-facts">
                  <div>
                    <dt>Issue</dt>
                    <dd>
                      <a href={claim.url}>{claim.repositoryName} #{claim.issueNumber}: {claim.title}</a>
                    </dd>
                  </div>
                  <div>
                    <dt>Assignee</dt>
                    <dd>{claimAssigneePhrase(claim.assigneeGitHubLogin)}</dd>
                  </div>
                  <div>
                    <dt>Catalog</dt>
                    <dd>{catalogPhrase(claim)}</dd>
                  </div>
                  <div>
                    <dt>Reserve</dt>
                    <dd>{claim.reservePoints}</dd>
                  </div>
                  {haltedOpenClaims[claim.id] === undefined ? null : (
                    <div>
                      <dt>Credits</dt>
                      <dd>None while {HALTS[haltedOpenClaims[claim.id]!]}.</dd>
                    </div>
                  )}
                </dl>
              </li>
            ))}
          </ul>
        )}
      </section>
      {dashboard.refusedOpeningLabels.length === 0 ? null : (
        <section className="surface" aria-labelledby="refused-opening-labels-heading">
          <h2 id="refused-opening-labels-heading">Opening labels that do not count</h2>
          <p>
            These open issues stay off the board. {OPENING_LABEL_RULE} Until then you can remove a refused label and
            put it on again.
          </p>
          <ul className="facts-list">
            {dashboard.refusedOpeningLabels.map((refused) => (
              <li key={`${refused.repositoryName}-${refused.forgeIssueId}`}>
                <dl className="issue-facts">
                  <div>
                    <dt>Issue</dt>
                    <dd>
                      {refused.issueUrl === null ? refused.repositoryName : (
                        <a href={refused.issueUrl}>{refused.repositoryName} #{refused.issueNumber}: {refused.issueTitle}</a>
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>Reason</dt>
                    <dd>{refused.reason}</dd>
                  </div>
                </dl>
              </li>
            ))}
          </ul>
        </section>
      )}
      {dashboard.unpricedIssues.total === 0 ? null : (
        <section className="surface" aria-labelledby="unpriced-issues-heading">
          <h2 id="unpriced-issues-heading">Issues without a price</h2>
          <p>
            {dashboard.unpricedIssues.total} of your open {plural(dashboard.unpricedIssues.total, "issue")}{" "}
            {dashboard.unpricedIssues.total === 1 ? "has" : "have"} no opening label. {NO_PRICE_RULE} {OPENING_LABEL_RULE}
            {dashboard.unpricedIssues.total > dashboard.unpricedIssues.newest.length ? ` The ${dashboard.unpricedIssues.newest.length} newest:` : null}
          </p>
          <ul className="facts-list">
            {dashboard.unpricedIssues.newest.map((issue) => (
              <li key={issue.url}>
                <dl className="issue-facts">
                  <div>
                    <dt>Issue</dt>
                    <dd>
                      <a href={issue.url}>{issue.repositoryName} #{issue.issueNumber}: {issue.title}</a>
                    </dd>
                  </div>
                  {issue.assigneeGitHubLogin === null ? null : (
                    <div>
                      <dt>Assignee</dt>
                      <dd>{claimAssigneePhrase(issue.assigneeGitHubLogin)}</dd>
                    </div>
                  )}
                </dl>
              </li>
            ))}
          </ul>
        </section>
      )}
      <RegisteredRepositories repositories={dashboard.registeredRepositories} />
      {apiToken === null ? null : (
        <p className="surface">
          <strong>API token</strong>: {apiToken.expired ? "expired" : "expires"} {formatInstant(apiToken.expiresAt)}.{" "}
          <Link href="/repositories/new#api-token-heading">Generate a new one</Link>
        </p>
      )}
      <ForgeIdentitiesPanel />
      {workMailPanel ? <WorkMailPanel /> : null}
      <AccountControlsPanel
        reauthenticateAction={confirmSignInForAccountDeletion}
        isLastLiveModerator={isLastLiveModerator}
        moderatorFloorConfigured={moderatorFloorConfigured}
      />
      {dashboard.openAudit ? (
        <section className="surface" aria-labelledby="account-audit-heading">
          <h2 id="account-audit-heading">Account audit</h2>
          <p>{formatInstant(dashboard.openAudit.openedAt)} · an audit is open on this account</p>
        </section>
      ) : null}
      <section className="surface" aria-labelledby="enforcement-notices-heading">
        <h2 id="enforcement-notices-heading">Enforcement notices</h2>
        {dashboard.enforcementNotices.length === 0 ? <p>No enforcement notices are recorded.</p> : (
          <ol className="facts-list">
            {dashboard.enforcementNotices.map((notice) => (
              <li key={notice.id}>
                <dl className="issue-facts">
                  <div>
                    <dt>Recorded</dt>
                    <dd>{formatInstant(notice.createdAt)}</dd>
                  </div>
                  <div>
                    <dt>Transition</dt>
                    <dd>
                      {enforcementStateLabel(notice.priorState)} → {enforcementStateLabel(notice.newState)}
                    </dd>
                  </div>
                  <div>
                    <dt>Reason</dt>
                    <dd>{notice.reason}</dd>
                  </div>
                </dl>
              </li>
            ))}
          </ol>
        )}
      </section>
    </AppShell>
  );
}

/** The opening label under its catalog's name, which a label may already carry. */
function catalogPhrase({ openingName, openingLabel }: { openingName: string; openingLabel: string }): string {
  return openingLabel.startsWith(`${openingName}: `) ? openingLabel : `${openingName}: ${openingLabel}`;
}

/**
 * The open-claims assignee cell's plain reading of who holds a claim. The reserved
 * ambiguous-claim login is a machine value, so the sponsor reads the situation
 * it stands for — never the sentinel itself. The same phrase is rendered on the
 * issue card's claim line, and the two must stay legible together.
 */
function claimAssigneePhrase(login: string): string {
  return login === AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN ? "assignment ambiguous" : login;
}

export default async function DashboardPage() {
  const session = await requireMemberPageSession();
  try {
    const { getDashboard } = await import("@/lib/dashboard/queries");
    const { readPageNotices } = await import("@/lib/dashboard/page-notices");
    const dashboard = await getDashboard(session.user.id);
    // The pre-confirm warning's two booleans, read through the deletion path's
    // own helper so the page and the deletion can never disagree about what a
    // live moderator is. A failure here degrades exactly like a failed ledger
    // read: to the error state below.
    const sql = getSql();
    const notices = await readPageNotices(session.user.id);
    const standing = await findLiveModeratorStanding(sql, session.user.id);
    const moderatorFloorConfigured =
      normalizeModeratorGitHubUserIds(readEnv("MODERATOR_GITHUB_USER_IDS")).size > 0;
    const workMailPanel = readContributorMailConfig().enabled
      || (await new PostgresWorkMailStore(sql).getSubscription(session.user.id)) !== null;
    const apiToken = await new PostgresApiTokenStore(sql).getTokenSummary(session.user.id);
    return (
      <DashboardContent
        memberName={session.user.name}
        isModerator={isModeratorSession(session)}
        dashboard={dashboard}
        isLastLiveModerator={isLastLiveModeratorStanding(standing)}
        moderatorFloorConfigured={moderatorFloorConfigured}
        workMailPanel={workMailPanel}
        apiToken={apiToken}
        notices={notices}
      />
    );
  } catch {
    return (
      <AppShell memberName={session.user.name} isModerator={isModeratorSession(session)}>
        <section className="empty-state" aria-labelledby="dashboard-error-title">
          <h1 id="dashboard-error-title">Your dashboard could not be loaded.</h1>
          <p>{READ_FAILURE}</p>
          <Link className="text-link" href="/dashboard">
            Try again
          </Link>
        </section>
      </AppShell>
    );
  }
}
