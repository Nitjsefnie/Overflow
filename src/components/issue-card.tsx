import { UNTRUSTED_INPUT_SECTION, type EligibleIssueProjection } from "@/lib/dashboard/eligible-issues";
import { formatInstant } from "@/lib/format-instant";
import { formatSigned } from "@/lib/format-signed";
import { AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN } from "@/lib/github/types";
import { plural } from "@/lib/plural";

type IssueCardProps = {
  issue: EligibleIssueProjection;
};

export function IssueCard({ issue }: IssueCardProps) {
  return (
    <article className="issue-card shadow-offset" aria-labelledby={`issue-${issue.id}`}>
      <div className="issue-card-main">
        <div className="issue-card-heading">
          <p className="mono-meta">
            {issue.repositoryName} · #{issue.issueNumber}
          </p>
          <h2 id={`issue-${issue.id}`}>
            <a href={issue.url}>{issue.title}</a>
          </h2>
        </div>
        {issue.asksOutsideRepository ? (
          <p className="issue-card-outside-repository">
            Marked as asking for actions outside its repository: decline it, or work it in a sandbox.
          </p>
        ) : null}
        <div className="issue-card-done-when">
          {issue.doneWhen === null ? (
            <p>The sponsor has not said what finishes this issue. Ask on the issue if its text leaves it open.</p>
          ) : (
            <>
              <p>What finishes this issue, in the sponsor&apos;s words. <LinkedNotice notice={issue.doneWhen.notice} /></p>
              <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{issue.doneWhen.text}</pre>
            </>
          )}
        </div>
        {issue.sponsorLogin !== undefined ? <p>Sponsor: {issue.sponsorLogin}</p> : null}
        {issue.claimState !== undefined ? <p>Claim: {claimPhrase(issue.claimState, issue.assigneeGitHubLogin)}</p> : null}
        {issue.availableHeadroom !== undefined ? <p>Sponsor&apos;s balance after open claims: {formatSigned(issue.availableHeadroom)}</p> : null}
        <p className="mono-meta">Opened {formatInstant(issue.createdAt)}</p>
        <a className="text-link" href={issue.url}>Open the issue on {forgeName(issue.url)}</a>
      </div>
      <dl className="issue-facts">
        <div>
          <dt>Opening label</dt>
          <dd>{issue.openingLabel}</dd>
        </div>
        <div>
          <dt>Offered at</dt>
          <dd>{issue.comparisonPoints} {plural(issue.comparisonPoints, "point")}</dd>
        </div>
        {issue.reservePoints === issue.comparisonPoints ? null : (
          <div>
            <dt>Held from the sponsor while claimed</dt>
            <dd>{issue.reservePoints} {plural(issue.reservePoints, "point")}</dd>
          </div>
        )}
      </dl>
    </article>
  );
}

function LinkedNotice({ notice }: { notice: string }) {
  const [before, after] = notice.split(UNTRUSTED_INPUT_SECTION.name);
  if (after === undefined) return notice;
  return <>{before}<a href={UNTRUSTED_INPUT_SECTION.url}>{UNTRUSTED_INPUT_SECTION.name}</a>{after}</>;
}

/** GitHub has one host; every other registered forge is a GitLab instance. */
function forgeName(url: string): string {
  return new URL(url).hostname === "github.com" ? "GitHub" : "GitLab";
}

/**
 * The claim line's plain reading. The reserved ambiguous-claim login is a
 * machine value, so the reader gets the situation it stands for, never the
 * sentinel itself.
 */
function claimPhrase(
  claimState: EligibleIssueProjection["claimState"],
  assigneeGitHubLogin: EligibleIssueProjection["assigneeGitHubLogin"],
): string {
  if (claimState !== "CLAIMED") {
    return "unclaimed";
  }
  return assigneeGitHubLogin === AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN
    ? "assignment ambiguous"
    : `assigned to ${assigneeGitHubLogin ?? "unknown"}`;
}
