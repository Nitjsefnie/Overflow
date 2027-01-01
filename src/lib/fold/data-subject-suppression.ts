import { DELETED_ACCOUNT_LOGIN } from "@/lib/accounts/deletion";
import { normalizeInstanceUrl } from "@/lib/forge/identities";
import type { TransactionClient } from "@/lib/db/types";
import type { FoldResult } from "@/lib/fold/repository-fold";
import { AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN, type GitHubIssue, type GitHubIssueComment, type GitHubIssueHistoryEvent, type GitHubPullRequest } from "@/lib/github/types";
import type { ReconciliationSynchronization } from "@/lib/fold/reconciliation-evidence";

/**
 * The tombstone login a data-subject removal writes wherever a store held the
 * person's forge login. Nonblank, so every free-form login column and every
 * fold resolution that requires a nonblank login keeps reading it; distinct
 * from the account-deletion tombstone, because the person it names never held
 * an account row at all.
 */
export const DATA_SUBJECT_TOMBSTONE_LOGIN = "(data subject removal)";

/**
 * One suppressed person: the numeric forge id the removal was keyed by, and
 * the login copies that name them.
 *
 * The id is authoritative and the logins are display copies of rows the id
 * already names — except for the issue-owner login, which is the one column
 * that names a person with no numeric id anywhere beside it. A removal
 * resolves the login set from id-keyed rows before matching, and the fold's
 * import scrub matches the same way: by id where the schema carries one, and
 * by resolved login for owner and actor login copies.
 */
export type SuppressedForgePerson = {
  forgeId: number;
  logins: ReadonlySet<string>;
};

export function isReservedLogin(login: string): boolean {
  return login === DATA_SUBJECT_TOMBSTONE_LOGIN || login === DELETED_ACCOUNT_LOGIN || login === AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN;
}

function namesPerson(login: string | null | undefined, person: SuppressedForgePerson): boolean {
  return login !== null && login !== undefined && person.logins.has(login);
}

/** Numeric authority wins; aliases are a fallback only when the id is absent. */
export function identityNamesPerson(login: string | null | undefined, id: number | null | undefined, person: SuppressedForgePerson): boolean {
  return id == null ? namesPerson(login, person) : id === person.forgeId;
}

/** Access-copy matching for cache and journal JSON, using the same numeric authority. */
export function recordNamesPerson(value: unknown, person: SuppressedForgePerson): boolean {
  const pairs = [
    ["authorLogin", "authorGitHubUserId"], ["authorGitHubLogin", "authorGitHubUserId"],
    ["actorLogin", "actorGitHubUserId"], ["claimAssigneeGitHubLogin", "claimAssigneeGitHubUserId"],
    ["creditorGitHubLogin", "creditorGitHubUserId"],
  ] as const;
  const pairedKeys = new Set<string>(pairs.flatMap(([login, id]) => [login, id]));
  const tokens = [...person.logins, String(person.forgeId)].map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`(?<![A-Za-z0-9_-])(?:${tokens.join("|")})(?![A-Za-z0-9_-])`);
  const visit = (node: unknown): boolean => {
    if (typeof node === "string") return pattern.test(node);
    if (Array.isArray(node)) return node.some(visit);
    if (node === null || typeof node !== "object") return false;
    const row = node as Record<string, unknown>;
    for (const [loginKey, idKey] of pairs) {
      if (!(loginKey in row) && !(idKey in row)) continue;
      const id = row[idKey] == null ? null : Number(row[idKey]);
      const login = typeof row[loginKey] === "string" ? row[loginKey] : null;
      if (identityNamesPerson(login, id, person)) return true;
    }
    return Object.entries(row).some(([key, child]) => !pairedKeys.has(key) && visit(child));
  };
  return visit(value);
}

/**
 * Scrubs one { login, githubUserId } pair wherever the fold's data carries it.
 * The login becomes the tombstone and the numeric id drops. Idempotent — an
 * already-tombstoned pair no longer matches, so a later pass over scrubbed
 * data is a no-op.
 */
function scrubIdentityPair(
  identity: { login: string | null; githubUserId: number | null },
  person: SuppressedForgePerson,
  writeBack: (scrubbed: { login: string; githubUserId: null }) => void,
): boolean {
  const matched = identityNamesPerson(identity.login, identity.githubUserId, person);
  if (matched) writeBack({ login: DATA_SUBJECT_TOMBSTONE_LOGIN, githubUserId: null });
  return matched;
}

/**
 * The identity-bearing surface of an issue payload: every shape the fold
 * snapshot and the evidence cache carry satisfies it — a fresh GitHubIssue,
 * and a narrowed cached issue whose body is gone.
 */
type IssueIdentityPayload = Pick<
  GitHubIssue,
  "authorLogin" | "authorGitHubUserId" | "claimAssigneeGitHubLogin" | "claimAssigneeGitHubUserId"
> & {
  history: GitHubIssueHistoryEvent[];
  comments: GitHubIssueComment[];
  closingPullRequests: Array<Pick<GitHubPullRequest, "authorLogin" | "authorGitHubUserId">>;
};

/**
 * Scrubs every identity field of one issue payload — the shape both the fold
 * snapshot and the evidence cache carry, so the removal's in-place rewrite of
 * stored facts and the import scrub of fresh reads share this one definition.
 * Content fields (titles, labels, history text, the raw diff) are kept: the
 * cache's free text belongs to the repository's record, and the diff is
 * settlement-proof material. Returns whether it changed anything.
 */
export function scrubIssueIdentity(payload: IssueIdentityPayload, person: SuppressedForgePerson): boolean {
  let changed = scrubIdentityPair(
    { login: payload.authorLogin, githubUserId: payload.authorGitHubUserId },
    person,
    (scrubbed) => {
      payload.authorLogin = scrubbed.login;
      payload.authorGitHubUserId = scrubbed.githubUserId;
    },
  );
  changed = scrubIdentityPair(
    { login: payload.claimAssigneeGitHubLogin, githubUserId: payload.claimAssigneeGitHubUserId },
    person,
    (scrubbed) => {
      payload.claimAssigneeGitHubLogin = scrubbed.login;
      payload.claimAssigneeGitHubUserId = scrubbed.githubUserId;
    },
  ) || changed;
  for (const event of payload.history) {
    changed = scrubIdentityPair(
      { login: event.actorLogin, githubUserId: event.actorGitHubUserId },
      person,
      (scrubbed) => {
        event.actorLogin = scrubbed.login;
        event.actorGitHubUserId = scrubbed.githubUserId;
      },
    ) || changed;
    if ((event.kind === "ASSIGNED" || event.kind === "UNASSIGNED") && namesPerson(event.assigneeLogin, person)) {
      event.assigneeLogin = DATA_SUBJECT_TOMBSTONE_LOGIN;
      changed = true;
    }
  }
  for (const comment of payload.comments) {
    changed = scrubIdentityPair(
      { login: comment.authorLogin, githubUserId: comment.authorGitHubUserId },
      person,
      (scrubbed) => {
        comment.authorLogin = scrubbed.login;
        comment.authorGitHubUserId = scrubbed.githubUserId;
      },
    ) || changed;
  }
  for (const pullRequest of payload.closingPullRequests) {
    changed = scrubPullRequestIdentity(pullRequest, person) || changed;
  }
  return changed;
}

/**
 * Scrubs one pull request's author identity — the nested closing-pull-request
 * payloads inside an issue fact, and the fold's own pull-request rows.
 */
export function scrubPullRequestIdentity(
  payload: Pick<GitHubPullRequest, "authorLogin" | "authorGitHubUserId">,
  person: SuppressedForgePerson,
): boolean {
  return scrubIdentityPair(
    { login: payload.authorLogin, githubUserId: payload.authorGitHubUserId },
    person,
    (scrubbed) => {
      payload.authorLogin = scrubbed.login;
      payload.authorGitHubUserId = scrubbed.githubUserId;
    },
  );
}

/**
 * Scrubs the fold's own output rows for one suppressed person. The attribution
 * keys the ledger needs stay: a pull request's `authorId` and a settlement's
 * `creditorId` name the account row the work is attributed by, and the
 * member-deletion policy keeps those untouched. The display identity copies —
 * the forge login strings and the numeric forge ids beside them — are what a
 * suppression replaces, wherever they name the person.
 */
export function scrubFoldResultForPerson(
  fold: FoldResult,
  person: SuppressedForgePerson,
  evidence: ReconciliationSynchronization["issues"] = [],
): void {
  const evidenceById = new Map(evidence.map((row) => [row.id, row]));
  for (const issue of fold.issues) {
    const source = evidenceById.get(issue.githubIssueId);
    if (identityNamesPerson(issue.ownerGitHubLogin, source?.authorGitHubUserId, person)) {
      issue.ownerGitHubLogin = DATA_SUBJECT_TOMBSTONE_LOGIN;
    }
    if (identityNamesPerson(issue.claimAssigneeGitHubLogin, issue.claimAssigneeGitHubUserId, person)) {
      issue.claimAssigneeGitHubLogin = DATA_SUBJECT_TOMBSTONE_LOGIN;
      issue.claimAssigneeGitHubUserId = null;
    }
    if (identityNamesPerson(issue.openingSourceActorLogin, source?.history.find((event) => event.id === issue.openingSourceEventId)?.actorGitHubUserId, person)) {
      issue.openingSourceActorLogin = DATA_SUBJECT_TOMBSTONE_LOGIN;
    }
    if (identityNamesPerson(issue.settledLabelActorLogin, source?.history.find((event) => event.id === issue.settledLabelEventId)?.actorGitHubUserId, person)) {
      issue.settledLabelActorLogin = DATA_SUBJECT_TOMBSTONE_LOGIN;
    }
    if (identityNamesPerson(issue.settledRationaleActorLogin, source?.comments.find((comment) => comment.id === issue.settledRationaleCommentId)?.authorGitHubUserId, person)) {
      issue.settledRationaleActorLogin = DATA_SUBJECT_TOMBSTONE_LOGIN;
    }
    const statement = source?.comments.find((comment) => comment.id === issue.doneWhen?.commentId);
    if (issue.doneWhen && identityNamesPerson(statement?.authorLogin, statement?.authorGitHubUserId, person)) {
      issue.doneWhen = null;
    }
  }
  for (const pullRequest of fold.pullRequests) {
    if (identityNamesPerson(pullRequest.authorGitHubLogin, pullRequest.authorGitHubUserId, person)) {
      pullRequest.authorGitHubLogin = DATA_SUBJECT_TOMBSTONE_LOGIN;
      pullRequest.authorGitHubUserId = null;
    }
  }
  for (const settlement of fold.settlements) {
    const source = evidenceById.get(settlement.githubIssueId);
    if (identityNamesPerson(settlement.settledLabelActorLogin, source?.history.find((event) => event.id === settlement.settledLabelEventId)?.actorGitHubUserId, person)) {
      settlement.settledLabelActorLogin = DATA_SUBJECT_TOMBSTONE_LOGIN;
    }
    if (identityNamesPerson(settlement.settledRationaleActorLogin, source?.comments.find((comment) => comment.id === settlement.settledRationaleCommentId)?.authorGitHubUserId, person)) {
      settlement.settledRationaleActorLogin = DATA_SUBJECT_TOMBSTONE_LOGIN;
    }
    scrubIdentityPair(
      { login: settlement.creditorGitHubLogin, githubUserId: settlement.creditorGitHubUserId },
      person,
      (scrubbed) => {
        settlement.creditorGitHubLogin = scrubbed.login;
        settlement.creditorGitHubUserId = scrubbed.githubUserId;
      },
    );
  }
  for (const calibration of fold.selfWorkCalibrations) {
    const source = evidenceById.get(calibration.githubIssueId);
    if (identityNamesPerson(calibration.actualLabelActorLogin, source?.history.find((event) => event.id === calibration.actualLabelEventId)?.actorGitHubUserId, person)) {
      calibration.actualLabelActorLogin = DATA_SUBJECT_TOMBSTONE_LOGIN;
    }
    if (identityNamesPerson(calibration.rationaleActorLogin, source?.comments.find((comment) => comment.id === calibration.rationaleCommentId)?.authorGitHubUserId, person)) {
      calibration.rationaleActorLogin = DATA_SUBJECT_TOMBSTONE_LOGIN;
    }
  }
  for (const violation of fold.policyViolations) {
    if (!("openingSourceActorLogin" in violation)) continue;
    const actorLogin = violation.openingSourceActorLogin;
    const source = evidenceById.get(violation.githubIssueId);
    const actorIds = new Set(source?.history.filter((event) => event.kind === "LABELED"
      && event.label === violation.openingLabel && (event.actorLogin?.trim() || "unknown") === actorLogin)
      .map((event) => event.actorGitHubUserId));
    // The diagnostic has no event id. Refuse conflicting numeric evidence
    // rather than substituting an alias for another person's known identity.
    if (actorIds.size > 1 && (namesPerson(actorLogin, person) || actorIds.has(person.forgeId))) {
      throw new Error("Ambiguous policy actor identity.");
    }
    if (identityNamesPerson(actorLogin, actorIds.values().next().value, person)) {
      violation.openingSourceActorLogin = DATA_SUBJECT_TOMBSTONE_LOGIN;
      // The generated prose distinguishes the actor from the sponsor, even
      // when another account has taken the actor's historical login.
      violation.reason = violation.reason.replace(`by \`${actorLogin}\``, `by \`${DATA_SUBJECT_TOMBSTONE_LOGIN}\``);
    }
  }
}

/** Learn new aliases only from numeric evidence, before any identity is scrubbed. */
function publicationAliases(publication: { fold: FoldResult; synchronization?: ReconciliationSynchronization }, person: SuppressedForgePerson): SuppressedForgePerson {
  const logins = new Set([...person.logins].filter((login) => !isReservedLogin(login)));
  const learn = (login: string | null, id: number | null) => {
    if (id === person.forgeId && login?.trim() && !isReservedLogin(login)) logins.add(login);
  };
  for (const issue of publication.synchronization?.issues ?? []) {
    learn(issue.authorLogin, issue.authorGitHubUserId);
    learn(issue.claimAssigneeGitHubLogin, issue.claimAssigneeGitHubUserId);
    for (const event of issue.history) learn(event.actorLogin, event.actorGitHubUserId);
    for (const comment of issue.comments) learn(comment.authorLogin, comment.authorGitHubUserId);
    for (const pr of issue.closingPullRequests) learn(pr.authorLogin, pr.authorGitHubUserId);
  }
  for (const pr of publication.fold.pullRequests) learn(pr.authorGitHubLogin, pr.authorGitHubUserId);
  for (const settlement of publication.fold.settlements) learn(settlement.creditorGitHubLogin, settlement.creditorGitHubUserId);
  return { ...person, logins };
}

/**
 * Scrubs one fold publication — the fold's output rows and the synchronization
 * payloads the evidence cache is written from — in place, for every suppressed
 * person. Returns the same publication.
 */
export function scrubPublicationForSuppressions(publication: {
  fold: FoldResult;
  synchronization?: ReconciliationSynchronization;
}, persons: readonly SuppressedForgePerson[]): { fold: FoldResult; synchronization?: ReconciliationSynchronization } {
  for (const storedPerson of persons) {
    const person = publicationAliases(publication, storedPerson);
    scrubFoldResultForPerson(publication.fold, person, publication.synchronization?.issues);
    if (publication.synchronization !== undefined) {
      for (const issue of publication.synchronization.issues) {
        // A changed cached issue is sent again.
        if (scrubIssueIdentity(issue, person)) publication.synchronization.unchanged?.issues.delete(issue.id);
      }
    }
  }
  return publication;
}

/**
 * The import-path check: inside the publication transaction,
 * before any derived row or evidence fact is written, every suppressed
 * person's identity is scrubbed from what this pass is about to write.
 *
 * Sitting here — not at the read side — is what makes the removal hold: the
 * fold still reads the forge exactly as before (forward-only semantics
 * unchanged), but a pass that commits after a removal can never re-write the
 * person's identifiers, because the write path replaces them first.
 *
 * Suppressions apply only within the repository's provider and normalized origin.
 */
export async function scrubSuppressedForgeData<Publication extends {
  fold: FoldResult;
  synchronization?: ReconciliationSynchronization;
}>(
  sql: TransactionClient,
  repositoryId: string,
  publication: Publication,
): Promise<Publication> {
  const [repository] = await sql<{ provider: string; instance_url: string | null }[]>`
    select provider, instance_url from registered_repositories where id = ${repositoryId}
  `;
  if (repository === undefined) {
    return publication;
  }
  const scope = suppressionScope(repository.provider, repository.instance_url);
  const rows = await listSuppressions(sql, scope);
  if (rows.length === 0) {
    return publication;
  }
  const persons: SuppressedForgePerson[] = rows.map((row) => ({
    forgeId: Number(row.forge_id),
    logins: new Set(row.logins),
  })).map((person) => publicationAliases(publication, person));
  for (const person of persons) {
    await sql`
      update data_subject_suppressions set
        logins = array(select distinct unnest(logins || ${sql.array([...person.logins])}::text[]))
      where provider = ${scope.provider}
        and instance_url = ${scope.instanceUrl}
        and forge_id = ${person.forgeId}
        and not logins @> ${sql.array([...person.logins])}::text[]
    `;
  }
  scrubPublicationForSuppressions(publication, persons);
  return publication;
}

/** The scope a suppression applies in: provider and normalized origin. */
export function suppressionScope(provider: string, instanceUrl: string | null): { provider: string; instanceUrl: string } {
  return { provider, instanceUrl: normalizeInstanceUrl(instanceUrl ?? "https://github.com") };
}

async function listSuppressions(
  sql: TransactionClient,
  scope: { provider: string; instanceUrl: string },
): Promise<{ forge_id: number | string; logins: string[] }[]> {
  return sql<{ forge_id: number | string; logins: string[] }[]>`
    select forge_id, logins from data_subject_suppressions where provider = ${scope.provider} and instance_url = ${scope.instanceUrl}
  `;
}
