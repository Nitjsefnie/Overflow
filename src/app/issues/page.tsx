import type { Metadata } from "next";
import Link from "next/link";
import { AppShell } from "@/components/app-shell";
import { IssueCard } from "@/components/issue-card";
import { Pager } from "@/components/pager";
import { isModeratorSession, requireMemberPageSession } from "@/lib/dashboard/session";
import type { EligibleIssueFilters, EligibleIssueProjection } from "@/lib/dashboard/eligible-issues";
import { isParticipationEligible, type EnforcementState } from "@/lib/db/types";
import { numericParam, type PageQuery } from "@/lib/page-query";
import { READ_FAILURE } from "@/lib/read-failure";

export const metadata: Metadata = { title: "Eligible issues" };

type IssuesPageProps = {
  searchParams?: Promise<PageQuery>;
};

type IssuesBoardContentProps = {
  memberName: string;
  isModerator: boolean;
  issues: EligibleIssueProjection[];
  /** The resolved page the reader is on, 1-based. */
  page: number;
  /** The resolved rows-per-page the page was served at. */
  pageSize: number;
  /** The raw query state the reader arrived with, carried into the pager links. */
  queryState: PageQuery;
  /** The reader's own enforcement state. */
  enforcementState?: EnforcementState | null;
  /** Whether the repository filter names a repository the reader sponsors. */
  ownRepository?: boolean;
};

export function IssuesBoardContent({
  memberName,
  isModerator,
  issues,
  page,
  pageSize,
  queryState,
  enforcementState = null,
  ownRepository = false,
}: IssuesBoardContentProps) {
  const filtered = repositoryValue(queryState).trim() !== "" || openingLabelValue(queryState).trim() !== ""
    || claimStateValue(queryState) !== "OPEN";
  return (
    <AppShell memberName={memberName} isModerator={isModerator}>
      <section className="page-heading" aria-labelledby="eligible-issues-title">
        <p className="eyebrow">External cooperative work</p>
        <h1 id="eligible-issues-title">Eligible issues</h1>
        <p>
          Each issue has a sponsor, the member who registered the repository. Issues of the sponsor with the highest
          settled balance appear first, then higher configured reserves, then the oldest issue.
        </p>
      </section>
      {enforcementState === null || isParticipationEligible(enforcementState) ? null : (
        <p className="feedback warning">
          Your account is {enforcementState === "BANNED" ? "banned" : "recalibrating"}: work that merges while this
          sanction is in force earns no credits. <Link href="/contests">Contest the sanction</Link>
        </p>
      )}
      <form className="surface" method="get" action="/issues" aria-label="Filter eligible issues">
        <label className="field">
          <span>Repository</span>
          <input name="repository" defaultValue={repositoryValue(queryState)} placeholder="owner/name" />
        </label>
        <label className="field">
          <span>Opening label</span>
          <input name="openingLabel" defaultValue={openingLabelValue(queryState)} />
        </label>
        <label className="field">
          <span>Claim state</span>
          <select name="claimState" defaultValue={claimStateValue(queryState)}>
            <option value="OPEN">Unclaimed</option>
            <option value="CLAIMED">Claimed</option>
            <option value="ALL">All</option>
          </select>
        </label>
        <button className="action-button" type="submit">Apply filters</button>
      </form>
      <p>
        To take an issue, open it and comment /claim. If nothing assigns you, ask there to be assigned. It is yours once
        you are assigned. Then send a pull request that says &quot;Fixes #N&quot;.
      </p>
      <p className="field-help">
        The offered points are an estimate. The sponsor sets the final points when your pull request merges, and each
        round of requested changes takes one off.
      </p>
      <p className="field-help">
        Your own issues are not listed here; the other members see them. Of a sponsor whose credits are used up, only
        one unclaimed issue is listed.
      </p>
      {issues.length > 0 ? (
        <div className="issue-list">
          {issues.map((issue) => (
            <IssueCard key={issue.id} issue={issue} />
          ))}
        </div>
      ) : ownRepository ? (
        <section className="empty-state" aria-labelledby="own-repository-heading">
          <h2 id="own-repository-heading">This repository is yours.</h2>
          <p>
            Its issues are not listed here; the other members see them. Your <Link href="/dashboard">dashboard</Link>{" "}
            says how many are on offer.
          </p>
          <Link className="text-link" href="/issues">
            Clear the filters
          </Link>
        </section>
      ) : filtered ? (
        <section className="empty-state" aria-labelledby="no-matching-issues-heading">
          <h2 id="no-matching-issues-heading">No issue matches these filters.</h2>
          <p>Check the repository and the label against an issue card, or read the board without filters.</p>
          <Link className="text-link" href="/issues">
            Clear the filters
          </Link>
        </section>
      ) : (
        <section className="empty-state" aria-labelledby="no-issues-heading">
          <h2 id="no-issues-heading">No eligible issues are open.</h2>
          <p>Check back after another repository publishes an unassigned issue, or register your own repository.</p>
          <Link className="text-link" href="/repositories/new">
            Register one repository
          </Link>
        </section>
      )}
      <Pager
        label="Eligible issue pages"
        path="/issues"
        page={page}
        pageSize={pageSize}
        rowCount={issues.length}
        queryState={queryState}
      />
    </AppShell>
  );
}

function repositoryValue(queryState: PageQuery): string {
  const value = queryState.repository;
  return typeof value === "string" ? value : "";
}

function openingLabelValue(queryState: PageQuery): string {
  const value = queryState.openingLabel;
  return typeof value === "string" ? value : "";
}

function claimStateValue(queryState: PageQuery): string {
  const value = queryState.claimState;
  return value === "CLAIMED" || value === "ALL" ? value : "OPEN";
}

/**
 * The issues page's own reading: a filter reaches the query only when the
 * search params name it exactly once, and any claim state the select cannot
 * produce falls back to the unclaimed board — the same reading the API route
 * applies to its query string.
 */
function readFilters(query: PageQuery): EligibleIssueFilters {
  const repository = singleValue(query.repository);
  const openingLabel = singleValue(query.openingLabel);
  const requestedClaimState = singleValue(query.claimState);
  const claimState =
    requestedClaimState === "CLAIMED" || requestedClaimState === "ALL" ? requestedClaimState : "OPEN";
  return { repository, openingLabel, claimState };
}

function singleValue(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export default async function IssuesPage({ searchParams }: IssuesPageProps = {}) {
  const session = await requireMemberPageSession("/issues", await searchParams);
  try {
    const {
      listEligibleIssues,
      resolveIssuesBoardPage,
    } = await import("@/lib/dashboard/eligible-issues");
    const query = searchParams === undefined ? {} : await searchParams;
    const filters = readFilters(query);
    const resolved = resolveIssuesBoardPage(numericParam(query.page), numericParam(query.pageSize));
    const issues = await listEligibleIssues(session.user.id, {
      ...filters,
      page: resolved.page,
      pageSize: resolved.pageSize,
    });
    const { PostgresRepositoryStore } = await import("@/lib/repositories/postgres-store");
    const enforcementState = await new PostgresRepositoryStore().getEnforcementState(session.user.id);
    const { sponsorsRepository } = await import("@/lib/dashboard/sponsored-repositories");
    const named = filters.repository?.trim() ?? "";
    const ownRepository = issues.length === 0 && named !== "" && await sponsorsRepository(session.user.id, named);
    return (
      <IssuesBoardContent
        memberName={session.user.name}
        isModerator={isModeratorSession(session)}
        issues={issues}
        page={resolved.page}
        pageSize={resolved.pageSize}
        queryState={query}
        enforcementState={enforcementState}
        ownRepository={ownRepository}
      />
    );
  } catch {
    return (
      <AppShell memberName={session.user.name} isModerator={isModeratorSession(session)}>
        <section className="empty-state" aria-labelledby="issues-error-heading">
          <h1 id="issues-error-heading">Eligible issues could not be loaded.</h1>
          <p>{READ_FAILURE}</p>
          <Link className="text-link" href="/issues">
            Retry eligible issues
          </Link>
        </section>
      </AppShell>
    );
  }
}
