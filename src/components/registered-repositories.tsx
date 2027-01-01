import Link from "next/link";
import { UnregisterRepositoryControl } from "@/components/unregister-repository-control";
import { repositoryPlace, visibilityLabel } from "@/lib/dashboard/labels";
import type { RegisteredRepositoryProjection } from "@/lib/dashboard/registered-repositories";
import { listingRule } from "@/lib/domain/listing-rule";
import { formatInstant } from "@/lib/format-instant";
import { plural } from "@/lib/plural";

export function RegisteredRepositories({ repositories }: { repositories: RegisteredRepositoryProjection[] }) {
  return (
    <section className="surface" aria-labelledby="registered-repositories-heading">
      <h2 id="registered-repositories-heading">Registered repositories</h2>
      {repositories.length === 0 ? <p>No repositories are registered to this account.</p> : (
        <ul className="facts-list">
          {repositories.map((repository) => {
            const reconciliation = reconciliationPhrase(repository);
            const offered = repository.active && repository.unavailableReason === null;
            return (
              <li key={repository.id}>
                <dl className="issue-facts">
                  <div>
                    <dt>Repository</dt>
                    <dd>{repositoryPlace(repository.ownerName, repository.instanceUrl)}</dd>
                  </div>
                  <div>
                    <dt>Visibility</dt>
                    <dd>{visibilityLabel(repository.visibility)}</dd>
                  </div>
                  <div>
                    <dt>Status</dt>
                    <dd>
                      <RepositoryStatus repository={repository} />{" "}
                      <UnregisterRepositoryControl
                        ownerName={repository.ownerName}
                        instanceUrl={repository.instanceUrl}
                        unregistered={repository.unregisteredAt !== null}
                      />
                    </dd>
                  </div>
                  {repository.unregisteredAt !== null ? null : (
                    <div>
                      <dt>On the board</dt>
                      <dd>
                        {repository.issuesOnBoard} of {repository.openUnclaimedIssues} open, unclaimed{" "}
                        {plural(repository.openUnclaimedIssues, "issue")}
                      </dd>
                    </div>
                  )}
                  <div>
                    <dt>Catalog</dt>
                    <dd>
                      {repository.openingName} / {repository.actualName}
                      {offered ? `; ${listingRule(repository.openingLabels)}` : null}
                      {offered && repository.instanceUrl === null ? (
                        <>
                          .{" "}
                          <Link href={`/repositories/new?catalog=${encodeURIComponent(repository.ownerName)}#catalog-change`}>
                            Change the catalog
                          </Link>
                        </>
                      ) : null}
                    </dd>
                  </div>
                  {reconciliation === null ? null : (
                    <div>
                      <dt>Reconciliation</dt>
                      <dd>{reconciliation}</dd>
                    </div>
                  )}
                </dl>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function RepositoryStatus({ repository }: { repository: RegisteredRepositoryProjection }) {
  if (repository.unregisteredAt !== null) {
    return (
      <>
        Unregistered on {formatInstant(repository.unregisteredAt)}. <Link href="/repositories/new">Register it again</Link>
      </>
    );
  }
  if (!repository.active) {
    return <>Switched off by the sanction on your account. <Link href="/contests">Contest the sanction</Link></>;
  }
  return <>{repository.unavailableReason === null ? "Active" : outOfReachPhrase(repository)}</>;
}

// The constraint registered_repositories_unavailable_reason_check lists the reasons.
function outOfReachPhrase({ unavailableReason, instanceUrl }: RegisteredRepositoryProjection): string {
  if (unavailableReason === "IDENTITY_MISMATCH") {
    return "Another repository now has this name. The issues of the one you registered are off the board. They return by themselves once it has its name back; otherwise unregister it.";
  }
  const cause = instanceUrl === null || unavailableReason !== "NOT_PUBLIC"
    ? "Overflow cannot find this repository: it was deleted, renamed or made private."
    : "This project is not public, or only its members may see its issues or its merge requests.";
  return `${cause} Its issues are off the board. They return by themselves once it is public again; otherwise unregister it.`;
}

/**
 * Every enqueue is gated on `active` and only a success deletes a job, so an inactive repository keeps
 * its FAILED row and is never retried. The queue stores no error message, because one can carry a token.
 */
function reconciliationPhrase(repository: RegisteredRepositoryProjection): string | null {
  const failedAt = repository.reconciliationLastFailureAt;
  switch (repository.reconciliationState) {
    case "FAILED": {
      // The schema admits a failed job with no recorded time.
      const when = failedAt === null ? "" : ` (last failed ${formatInstant(failedAt)})`;
      return repository.active
        ? `reconciliation is failing${when}; Overflow keeps retrying`
        : `reconciliation is failing${when}; it will not be retried while the repository is inactive`;
    }
    case "PENDING":
    case "RUNNING":
      return failedAt === null ? "reconciliation queued" : "retrying reconciliation after a failure";
    case "IDLE":
      // No default: a new job state should fail this build.
      return null;
  }
}
