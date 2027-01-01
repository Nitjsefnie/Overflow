import type { Metadata } from "next";
import { readEnv } from "@/lib/env";
import Link from "next/link";
import { AppShell } from "@/components/app-shell";
import { BalanceCard } from "@/components/balance-card";
import { findLiveModeratorStanding, isLastLiveModeratorStanding } from "@/lib/accounts/deletion";
import { enforcementStateLabel, visibilityLabel, WAITING_FOR_SIGN_IN } from "@/lib/dashboard/labels";
import type { DashboardProjection } from "@/lib/dashboard/queries";
import type { RegisteredRepositoryProjection } from "@/lib/dashboard/registered-repositories";
import { isModeratorSession, requireMemberPageSession } from "@/lib/dashboard/session";
import { getSql } from "@/lib/db/client";
import { formatInstant } from "@/lib/format-instant";
import { formatSigned } from "@/lib/format-signed";
import { plural } from "@/lib/plural";
import { listingRule, OPENING_LABEL_RULE } from "@/lib/domain/listing-rule";
import { AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN } from "@/lib/github/types";
import { normalizeModeratorGitHubUserIds } from "@/lib/moderation/roles";
import { UnregisterRepositoryControl } from "@/components/unregister-repository-control";
import { ForgeIdentitiesPanel } from "@/components/forge-identities-panel";
import { AccountControlsPanel } from "@/components/account-controls-panel";
import { WorkMailPanel } from "@/components/work-mail-panel";
import { readContributorMailConfig } from "@/lib/accounts/work-mail-config";
import { PostgresWorkMailStore } from "@/lib/accounts/work-mail-store";
import { confirmSignInForAccountDeletion } from "@/lib/auth/account-deletion-sign-in-action";
import { READ_FAILURE } from "@/lib/read-failure";

export const metadata: Metadata = { title: "Ledger" };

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
};

export function DashboardContent({
  memberName,
  isModerator,
  dashboard,
  isLastLiveModerator = false,
  moderatorFloorConfigured = false,
  workMailPanel = false,
}: DashboardContentProps) {
  return (
    <AppShell memberName={memberName} isModerator={isModerator}>
      <section className="page-heading" aria-labelledby="dashboard-title">
        <p className="eyebrow">Member dashboard</p>
        <h1 id="dashboard-title">Keep the ledger in view.</h1>
        <p>Headroom is settled balance minus reservations on open work assigned to outside contributors.</p>
      </section>
      <div className="dashboard-grid">
        <BalanceCard dashboard={dashboard} />
        <aside className="surface ledger-note" aria-labelledby="next-move-heading">
          <p className="eyebrow">Next move</p>
          {dashboard.registeredRepositories.some((repository) => repository.active) ? (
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
        <p className="eyebrow">Closing-link evidence</p>
        <h2 id="recent-settlements-heading">Recent settlement proofs</h2>
        {dashboard.recentSettlements.length === 0 ? (
          <p className="empty-copy">
            No settlement yet. One appears here when your pull request closes another member&apos;s issue, or theirs
            closes yours.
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
                    <p className="mono-meta">{settlement.repositoryName} · closing-link proof</p>
                    <p className="recent-settlement-links">
                      <a href={settlement.issueUrl}>Issue #{settlement.issueNumber}: {settlement.issueTitle}</a>
                      <a href={settlement.pullRequestUrl}>
                        Pull request #{settlement.pullRequestNumber}: {settlement.pullRequestTitle}
                      </a>
                    </p>
                    <p className="mono-meta">
                      {settlement.status === "UNCLAIMED"
                        ? `${WAITING_FOR_SIGN_IN} · ${settlement.credits} ${plural(settlement.credits, "credit")} · review deduction ${settlement.reviewRounds}`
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
        {dashboard.claimedIssues.length === 0 ? <p>No open issue of another member is assigned to you.</p> : (
          <ul className="facts-list">
            {dashboard.claimedIssues.map((claim) => (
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
      <section className="surface" aria-labelledby="registered-repositories-heading">
        <h2 id="registered-repositories-heading">Registered repositories</h2>
        {dashboard.registeredRepositories.length === 0 ? <p>No repositories are registered to this account.</p> : (
          <ul className="facts-list">
            {dashboard.registeredRepositories.map((repository) => {
              // Held in a name so the two clauses stay independent: a repository can be both
              // unavailable and behind on reconciliation, and the sponsor is owed both readings.
              const reconciliation = reconciliationPhrase(repository);
              return (
                <li key={repository.id}>
                  <dl className="issue-facts">
                    <div>
                      <dt>Repository</dt>
                      <dd>{repository.ownerName}</dd>
                    </div>
                    <div>
                      <dt>Visibility</dt>
                      <dd>{visibilityLabel(repository.visibility)}</dd>
                    </div>
                    <div>
                      <dt>Activity</dt>
                      <dd>{repository.active ? "Active" : "Inactive"}</dd>
                    </div>
                    <div>
                      <dt>Catalog</dt>
                      <dd>
                        {repository.openingName} / {repository.actualName}; {listingRule(repository.openingLabels)}
                      </dd>
                    </div>
                    {repository.unavailableReason === null ? null : (
                      <div>
                        <dt>Status</dt>
                        <dd>{unavailabilityPhrase(repository.unavailableReason)}</dd>
                      </div>
                    )}
                    {reconciliation === null ? null : (
                      <div>
                        <dt>Reconciliation</dt>
                        <dd>{reconciliation}</dd>
                      </div>
                    )}
                    <div>
                      <dt>Unregister</dt>
                      <dd>
                        <UnregisterRepositoryControl ownerName={repository.ownerName} instanceUrl={repository.instanceUrl} />
                      </dd>
                    </div>
                  </dl>
                </li>
              );
            })}
          </ul>
        )}
      </section>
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

/** The reason is a stored enum; the sponsor is owed the plain reading of it, whatever the schema later admits. */
function unavailabilityPhrase(reason: string): string {
  // The cases are the registered_repositories_unavailable_reason_check constraint;
  // a reason added there needs one here or it degrades to the bare default.
  switch (reason) {
    case "NOT_FOUND":
      return "unavailable: not found on GitHub or no longer public";
    case "NOT_PUBLIC":
      return "unavailable: no longer public";
    case "IDENTITY_MISMATCH":
      return "unavailable: identity mismatch";
    default:
      return "unavailable";
  }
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

/**
 * What the reconciliation queue currently owes this repository, or nothing when it owes it nothing.
 *
 * A failed job is not abandoned work waiting on the sponsor, but only while the repository is
 * active: every enqueue path is gated on `active`, and the sweep is the only one that revisits a
 * repository unprompted, so nothing revives a deactivated repository's FAILED row. Nothing deletes
 * that row either — the sole delete is the worker's own success path — so a deactivated repository
 * keeps it, and promising a retry there would be an untruth on a line that already reads "inactive".
 * A PENDING or RUNNING job still drains either way, because claiming one does not consult `active`.
 *
 * The queue holds no error message on purpose — an upstream GitHub failure can carry the sponsor's
 * token — so the date is all the detail there is, and it is the latest failure rather than the
 * first: every retry and every fail rewrites `last_failure_at` to the moment it happened.
 */
function reconciliationPhrase(repository: RegisteredRepositoryProjection): string | null {
  const failedAt = repository.reconciliationLastFailureAt;
  switch (repository.reconciliationState) {
    case "FAILED": {
      // The schema admits a failed job with no recorded time; "last failed null" is worse than silence.
      const when = failedAt === null ? "" : ` (last failed ${formatInstant(failedAt)})`;
      return repository.active
        ? `reconciliation is failing${when}; Overflow keeps retrying`
        : `reconciliation is failing${when}; it will not be retried while the repository is inactive`;
    }
    case "PENDING":
    case "RUNNING":
      return failedAt === null ? "reconciliation queued" : "retrying reconciliation after a failure";
    case "IDLE":
      // No default: a state added to ReconciliationJobState should fail this build, not go unsaid.
      return null;
  }
}

export default async function DashboardPage() {
  const session = await requireMemberPageSession();
  try {
    const { getDashboard } = await import("@/lib/dashboard/queries");
    const dashboard = await getDashboard(session.user.id);
    // The pre-confirm warning's two booleans, read through the deletion path's
    // own helper so the page and the deletion can never disagree about what a
    // live moderator is. A failure here degrades exactly like a failed ledger
    // read: to the error state below.
    const sql = getSql();
    const standing = await findLiveModeratorStanding(sql, session.user.id);
    const moderatorFloorConfigured =
      normalizeModeratorGitHubUserIds(readEnv("MODERATOR_GITHUB_USER_IDS")).size > 0;
    const workMailPanel = readContributorMailConfig().enabled
      || (await new PostgresWorkMailStore(sql).getSubscription(session.user.id)) !== null;
    return (
      <DashboardContent
        memberName={session.user.name}
        isModerator={isModeratorSession(session)}
        dashboard={dashboard}
        isLastLiveModerator={isLastLiveModeratorStanding(standing)}
        moderatorFloorConfigured={moderatorFloorConfigured}
        workMailPanel={workMailPanel}
      />
    );
  } catch {
    return (
      <AppShell memberName={session.user.name} isModerator={isModeratorSession(session)}>
        <section className="empty-state" aria-labelledby="dashboard-error-title">
          <p className="eyebrow">Ledger unavailable</p>
          <h1 id="dashboard-error-title">The ledger could not be loaded.</h1>
          <p>{READ_FAILURE}</p>
          <Link className="text-link" href="/dashboard">
            Try the ledger again
          </Link>
        </section>
      </AppShell>
    );
  }
}
