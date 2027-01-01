import { ClosedPrDisputeComparisonView } from "@/components/closed-pr-dispute-comparison";
import { ClosedPrDisputeDecisionControl } from "@/components/closed-pr-dispute-decision";
import { formatInstant } from "@/lib/format-instant";
import type { ClosedPrDisputeRequest } from "@/lib/moderation/closed-pr-dispute-service";

export function ClosedPrDisputeList({ requests, moderation = false }: {
  requests: readonly ClosedPrDisputeRequest[];
  moderation?: boolean;
}) {
  if (requests.length === 0) return <p className="mono-meta">No closed PR disputes are recorded.</p>;
  return (
    <ol className="override-history" aria-label={moderation ? "Closed PR dispute queue and history" : "Your closed PR disputes"}>
      {requests.map((request) => (
        <li key={request.id}>
          <p className="override-state">{request.state === "OPEN" ? "Open — still with a moderator" : request.decision === "GRANTED" ? "Granted" : "Denied"}</p>
          <p>
            Closed PR: <a href={request.pullRequestUrl}>{request.repositoryName} #{request.pullRequestNumber}</a> · issue:{" "}
            <a href={request.issueUrl}>#{request.issueNumber}</a>
          </p>
          {moderation ? <p>Contributor: {request.contributorLogin}</p> : null}
          <p>Filed {formatInstant(request.createdAt)}: “{request.requestReason}”</p>
          {moderation && request.comparison ? <ClosedPrDisputeComparisonView comparison={request.comparison} landingAccount={request.landedCommitAuthorLogin} /> : (
            <p>
              Landed evidence:{" "}
              {request.landedPullRequestUrl === null ? request.landedCommitUrl ?? "not recorded"
                : <a href={request.landedPullRequestUrl}>#{request.landedPullRequestNumber}</a>}
            </p>
          )}
          {request.decidedReason === null ? null : (
            <p className="mono-meta">
              Decided {request.decidedAt === null ? "at an unknown time" : formatInstant(request.decidedAt)}: “{request.decidedReason}”
              {request.decidedBySoleModerator ? " — decided by the sole moderator" : ""}
            </p>
          )}
          {request.moderatorFigure === null ? null : <p>Figure: {request.moderatorFigure} · Awarded credits: {request.awardedPoints}</p>}
          {moderation && request.state === "OPEN" ? <ClosedPrDisputeDecisionControl requestId={request.id} /> : null}
        </li>
      ))}
    </ol>
  );
}
