import type { JSONValue, ParameterOrFragment } from "postgres";
import type { IssueState, PullRequestState, SqlClient, TransactionClient } from "@/lib/db/types";
import { recordNewPolicyViolations } from "@/lib/fold/policy-violation-record";
import type { ReconciliationCostCharge } from "@/lib/fold/reconciliation-fairness";
import { closeKeptIssuesGoneUpstream, keepClosedSettlements } from "@/lib/fold/closed-settlements";
import { acknowledgeDirtySubjects, DEFAULT_RECONCILIATION_FACT_BYTE_LIMIT, synchronizeReconciliationEvidence } from "@/lib/fold/evidence-facts";
import { derivedRowsBelowFoldRevision } from "@/lib/fold/fold-revision";
import type { ReconciliationSynchronization } from "@/lib/fold/reconciliation-evidence";
import { reResolveIdentityClaims } from "@/lib/fold/identity-claims";
import { nullableTimestampToIso, timestampToIso, toSafeInteger, recordChange, requiredId, type SettlementRow } from "@/lib/fold/postgres-row-mapping";
import type { RepositoryCoordinator } from "@/lib/fold/repository-coordination";
import { scrubSuppressedForgeData } from "@/lib/fold/data-subject-suppression";
import type { FoldResult } from "@/lib/fold/repository-fold";
import type { ReconciliationDeltas, ReconciliationHeldBy } from "@/lib/fold/reconcile";
import { combineDeltas, materializeSettlements, loadGrantedSettlementOverrides, loadExistingSettlements, materializeSelfWorkCalibrations, loadExistingSelfWorkCalibrations, materializeUnwritableClosures } from "@/lib/fold/derived-row-materialization";

type RepositoryFoldRevisionCountsRow = {
  repository_id: string;
  owner_name: string;
  rows_at_revision: number;
  rows_below_revision: number;
  rederivation_requested_at: Date | null;
};

type RepositoryRederivationRequestRow = {
  repository_id: string;
  owner_name: string;
  rederivation_requested_at: Date | null;
};

type IssueRow = {
  id: string;
  github_issue_id: number | string;
  opening_label: string;
  opening_comparison_points: number;
  opening_reserve_points: number;
  owner_github_login: string | null;
  opening_source_event_id: string | null;
  opening_source_actor_login: string | null;
  opening_source_at: string | Date | null;
  settled_label: string | null;
  settled_points: number | null;
  settled_label_event_id: string | null;
  settled_label_actor_login: string | null;
  settled_label_applied_at: string | Date | null;
  settled_rationale_comment_id: string | null;
  settled_rationale_actor_login: string | null;
  settled_rationale_commented_at: string | Date | null;
};

type PullRequestRow = {
  id: string;
  github_pull_request_id: number | string;
  merge_commit_oid?: string | null;
  merged_at?: string | Date | null;
};

/**
 * How many of one repository's derived rows carry the fold revision asked about,
 * and how many were written by an older revision of the fold.
 *
 * Rows stamped above the revision asked about are in neither count: they were
 * written by logic newer than the caller's, so calling them stale would be
 * wrong and calling them current would hide the rollback that produced them.
 */
export type RepositoryFoldRevisionCounts = {
  repositoryId: string;
  ownerName: string;
  rowsAtRevision: number;
  rowsBelowRevision: number;
  rederivationRequestedAt: Date | null;
};

/**
 * A repository together with the re-derivation request outstanding against it,
 * where a null timestamp means none is.
 */
export type RepositoryRederivationRequest = {
  repositoryId: string;
  ownerName: string;
  rederivationRequestedAt: Date | null;
};

export class PostgresFoldMaterializationStore {
  private readonly sql: SqlClient;
  private readonly coordinator: RepositoryCoordinator;
  private readonly options: { reconciliationFactByteLimit?: number };

  public constructor(sql: SqlClient, coordinator: RepositoryCoordinator, options: { reconciliationFactByteLimit?: number }) {
    this.sql = sql;
    this.coordinator = coordinator;
    this.options = options;
  }

  public async hasDerivedRowsBelowFoldRevision(repositoryId: string, revision: number): Promise<boolean> {
    const [row] = await this.sql<{ stale: boolean }[]>`
      select ${derivedRowsBelowFoldRevision(this.sql, repositoryId, revision)} as stale
    `;
    return row.stale;
  }

  /**
   * Every active repository's derived-row stamp counts, in one pass over the
   * three derived tables rather than one read per issue: a moderator asking
   * "what is still the output of older logic?" must not cost a query per row.
   *
   * Reported for every active repository, including one holding no derived rows
   * at all, so the answer is the registered catalog rather than only the
   * repositories that happen to have been folded.
   */
  public async listRepositoryFoldRevisionCounts(revision: number): Promise<RepositoryFoldRevisionCounts[]> {
    const rows = await this.sql<RepositoryFoldRevisionCountsRow[]>`
      select
        repositories.id as repository_id,
        repositories.owner_name,
        coalesce(derived.rows_at_revision, 0)::int as rows_at_revision,
        coalesce(derived.rows_below_revision, 0)::int as rows_below_revision,
        jobs.rederivation_requested_at
      from registered_repositories as repositories
      left join (
        select
          issues.repository_id,
          count(*) filter (where derived_rows.fold_revision = ${revision}) as rows_at_revision,
          count(*) filter (where derived_rows.fold_revision < ${revision}) as rows_below_revision
        from (
          select issue_id, fold_revision from settlements
          union all
          select issue_id, fold_revision from self_work_calibrations
          union all
          select issue_id, fold_revision from unwritable_closures
        ) as derived_rows
        join issues on issues.id = derived_rows.issue_id
        group by issues.repository_id
      ) as derived on derived.repository_id = repositories.id
      -- A repository owns at most one queue row, so this join cannot fan the counts out.
      left join repository_reconciliation_jobs as jobs on jobs.repository_id = repositories.id
      where repositories.active = true
      order by repositories.owner_name, repositories.id
    `;
    return rows.map((row) => ({
      repositoryId: row.repository_id,
      ownerName: row.owner_name,
      rowsAtRevision: row.rows_at_revision,
      rowsBelowRevision: row.rows_below_revision,
      rederivationRequestedAt: row.rederivation_requested_at,
    }));
  }

  /**
   * The outstanding re-derivation request for one active repository, or null
   * when this deployment serves no such repository. Answering null is what lets
   * a caller refuse an unknown target before writing a queue row for it.
   */
  public async findRepositoryRederivationRequest(
    repositoryId: string,
  ): Promise<RepositoryRederivationRequest | null> {
    const [row] = await this.sql<RepositoryRederivationRequestRow[]>`
      select
        repositories.id as repository_id,
        repositories.owner_name,
        jobs.rederivation_requested_at
      from registered_repositories as repositories
      left join repository_reconciliation_jobs as jobs on jobs.repository_id = repositories.id
      where repositories.id = ${repositoryId} and repositories.active = true
    `;
    if (row === undefined) {
      return null;
    }
    return {
      repositoryId: row.repository_id,
      ownerName: row.owner_name,
      rederivationRequestedAt: row.rederivation_requested_at,
    };
  }

  public async beginRun(repositoryId: string, options?: { rederivation: boolean }): Promise<string> {
    const [row] = await this.sql<{ id: string }[]>`
      insert into reconciliation_runs (repository_id, status, rederivation)
      values (${repositoryId}, ${"PENDING"}, ${options?.rederivation ?? false})
      returning id
    `;
    if (row === undefined) {
      throw new Error("Reconciliation run insert returned no row.");
    }
    return row.id;
  }

  public async failRun(runId: string, errorMessage: string, cost?: Omit<ReconciliationCostCharge, "completedAt"> | null): Promise<void> {
    void errorMessage;
    const observation = cost && (cost.observedResponses > 0 || cost.unmeasuredResponses > 0) ? cost : null;
    await this.sql`
      update reconciliation_runs
      set status = ${"FAILED"}, completed_at = now(), error_message = ${"Reconciliation failed."},
        graphql_cost = ${observation?.observedCost ?? null}, graphql_cost_sponsor_id = ${observation?.sponsorId ?? null},
        graphql_observed_responses = ${observation?.observedResponses ?? null},
        graphql_unmeasured_responses = ${observation?.unmeasuredResponses ?? null}
      where id = ${runId} and status = 'PENDING'
    `;
  }

  public async holdRun(runId: string, message: string, heldBy: ReconciliationHeldBy, cost?: Omit<ReconciliationCostCharge, "completedAt"> | null): Promise<void> {
    const observation = cost && (cost.observedResponses > 0 || cost.unmeasuredResponses > 0) ? cost : null;
    await this.sql`
      update reconciliation_runs
      set status = ${"HELD"}, completed_at = now(), error_message = ${message}, held_by = ${heldBy},
        graphql_cost = ${observation?.observedCost ?? null}, graphql_cost_sponsor_id = ${observation?.sponsorId ?? null},
        graphql_observed_responses = ${observation?.observedResponses ?? null},
        graphql_unmeasured_responses = ${observation?.unmeasuredResponses ?? null}
      where id = ${runId} and status = 'PENDING'
    `;
  }

  public async completeRun(runId: string): Promise<void> {
    await this.sql`
      update reconciliation_runs
      set status = ${"COMPLETED"}, completed_at = now(), error_message = null
      where id = ${runId} and status = 'PENDING'
    `;
  }

  public async materialize(input: {
    repositoryId: string;
    runId: string;
    fold: FoldResult;
    synchronization?: ReconciliationSynchronization;
    cost?: ReconciliationCostCharge;
  }): Promise<ReconciliationDeltas> {
    const cost = input.cost;
    if (cost !== undefined && (
      !Number.isSafeInteger(cost.observedResponses) || cost.observedResponses < 0
      || !Number.isSafeInteger(cost.unmeasuredResponses) || cost.unmeasuredResponses < 0
      || !(cost.completedAt instanceof Date) || !Number.isFinite(cost.completedAt.getTime())
      || (cost.observedCost === null ? cost.observedResponses !== 0
        : !Number.isSafeInteger(cost.observedCost) || cost.observedCost < 0 || cost.observedResponses === 0)
    )) {
      throw new Error("Invalid reconciliation cost observation.");
    }
    return this.coordinator.withRepositoryPublication(input.repositoryId, async (transaction) => {
      // `active` is read after withRepositoryPublication locked the registration row, so an unregistration
      // either committed before it or scrubs after this transaction; a pass that read earlier must not
      // write the done-when statement back.
      const [run] = await transaction<{ status: string; graphql_cost_sponsor_id: string | null; active: boolean | null }[]>`
        select status, graphql_cost_sponsor_id,
          (select active from registered_repositories where id = ${input.repositoryId}) as active
        from reconciliation_runs
        where id = ${input.runId} and repository_id = ${input.repositoryId} for update
      `;
      // Reject terminal or charged runs before any derived write.
      if (run?.status !== "PENDING" || (cost !== undefined && run.graphql_cost_sponsor_id !== null)) {
        throw new Error(cost === undefined ? "Reconciliation publication requires a pending run."
          : "Reconciliation cost publication requires a pending run.");
      }
      // Data-subject suppressions check the import write itself:
      // inside the publication transaction, before any derived row or evidence
      // fact is written, so a pass that commits after a removal can never
      // re-write a suppressed person's identifiers.
      const scrubbed = await scrubSuppressedForgeData(transaction, input.repositoryId, input);
      if (scrubbed.synchronization !== undefined) {
        await synchronizeReconciliationEvidence(transaction, input.repositoryId, scrubbed.synchronization,
          this.options.reconciliationFactByteLimit ?? DEFAULT_RECONCILIATION_FACT_BYTE_LIMIT);
      }
      // A stale snapshot must not replay a pre-claim state over rows an
      // identity claim has since written, so resolve the fold's unclaimed forge
      // ids, through this repository's own forge, inside this publication
      // transaction before any materialization applies fold state.
      const resolved = await reResolveIdentityClaims(transaction, input.repositoryId, scrubbed.fold);
      // One snapshot of the granted corrections for the whole run: settlements
      // and calibrations are two ways of recording the same issue's outcome, so
      // reading the table twice could price one against a grant the other never
      // saw. Reading it before `upsertIssues` cannot miss one: migration 009
      // gives `settlement_override_requests.issue_id` a foreign key to
      // `issues.id`, so a request exists only for an issue already in the
      // table, and an issue this run is about to insert can carry no grant.
      const [existingSettlements, existingSelfWorkCalibrations, grantedOverrides] = await Promise.all([
        loadExistingSettlements(transaction, input.repositoryId),
        loadExistingSelfWorkCalibrations(transaction, input.repositoryId),
        loadGrantedSettlementOverrides(transaction, input.repositoryId, resolved),
      ]);
      const { fold, kept } = keepClosedSettlements(resolved, existingSettlements, grantedOverrides, Date.now());
      const publication = { ...scrubbed, fold };
      // A dispute filing locks its closed pull request, then needs the issue and the landing: wait for it before locking either.
      const storedPullRequests = await loadPullRequestsLockingClosed(transaction, input.repositoryId);
      const issueIds = await upsertIssues(transaction, input.repositoryId, publication.fold, run.active === true);
      const pullRequestIds = await upsertPullRequests(transaction, input.repositoryId, publication.fold, issueIds);
      for (const row of kept) {
        issueIds.set(toSafeInteger(row.github_issue_id), row.issue_id);
        pullRequestIds.set(toSafeInteger(row.github_pull_request_id), row.pull_request_id);
      }
      await replacePullRequestIssueLinks(transaction, input.repositoryId, publication.fold, issueIds, pullRequestIds);
      const settlementDeltas = await materializeSettlements(
        transaction,
        publication,
        issueIds,
        pullRequestIds,
        existingSettlements,
        grantedOverrides,
      );
      const selfWorkDeltas = await materializeSelfWorkCalibrations(
        transaction,
        publication,
        issueIds,
        pullRequestIds,
        existingSelfWorkCalibrations,
        grantedOverrides,
      );
      const unwritableClosureDeltas = await materializeUnwritableClosures(transaction, publication, issueIds, pullRequestIds);
      await materializeReviewRounds(transaction, publication.fold, pullRequestIds);
      const removalDeltas = await deleteAbsentMaterialization(
        transaction,
        input.repositoryId,
        publication.fold,
        issueIds,
        pullRequestIds,
        storedPullRequests,
        input.runId,
        kept,
        publication.synchronization,
      );
      await closeKeptIssuesGoneUpstream(transaction, kept, publication.fold, publication.synchronization?.keptIssueGitHubIds);
      await recordNewPolicyViolations(transaction, input.repositoryId, input.runId, publication.fold.policyViolations);
      await transaction`
        update registered_repositories as repository
        set first_listed_issue_id = coalesce(repository.first_listed_issue_id,
              (select min(github_issue_id) from issues where repository_id = repository.id)),
            second_issue_listed = repository.second_issue_listed or exists (
              select 1 from issues where repository_id = repository.id
                and github_issue_id <> coalesce(repository.first_listed_issue_id,
                  (select min(github_issue_id) from issues where repository_id = repository.id))
            ),
            contributor_review_received = repository.contributor_review_received or exists (
              select 1 from pull_requests join review_rounds on review_rounds.pull_request_id = pull_requests.id
              where pull_requests.repository_id = repository.id and pull_requests.author_id is not null
                and pull_requests.author_id <> repository.sponsor_id
            )
            ${input.synchronization === undefined ? transaction`` : transaction`, reconciliation_not_before = null`}
        where repository.id = ${input.repositoryId}
      `;
      if (cost !== undefined) {
        await transaction`
          insert into repository_reconciliation_usage
            (sponsor_id, repository_id, debt, measured_at, rate_per_second)
          values (${cost.sponsorId}, ${input.repositoryId}, ${cost.observedCost ?? 0}, ${cost.completedAt}, 0)
          on conflict (sponsor_id, repository_id) do update set
            debt = greatest(0, repository_reconciliation_usage.debt
              - repository_reconciliation_usage.rate_per_second
              * greatest(0, extract(epoch from (excluded.measured_at - repository_reconciliation_usage.measured_at))))
              + excluded.debt,
            measured_at = greatest(repository_reconciliation_usage.measured_at, excluded.measured_at)
        `;
        const completed = await transaction`
          update reconciliation_runs
          set status = ${"COMPLETED"}, completed_at = now(), error_message = null,
            graphql_cost = ${cost.observedCost}, graphql_cost_sponsor_id = ${cost.sponsorId},
            graphql_observed_responses = ${cost.observedResponses}, graphql_unmeasured_responses = ${cost.unmeasuredResponses}
          where id = ${input.runId} and repository_id = ${input.repositoryId}
            and status = 'PENDING' and graphql_cost_sponsor_id is null
          returning id
        `;
        if (completed.length !== 1) throw new Error("Reconciliation cost publication requires a pending run.");
      } else {
        const completed = await transaction`
          update reconciliation_runs
          set status = ${"COMPLETED"}, completed_at = now(), error_message = null
          where id = ${input.runId} and repository_id = ${input.repositoryId} and status = 'PENDING'
          returning id
        `;
        if (completed.length !== 1) throw new Error("Reconciliation publication requires a pending run.");
      }
      await acknowledgeDirtySubjects(transaction, input.repositoryId, publication.synchronization?.dirtySubjects ?? []);
      return combineDeltas(settlementDeltas, selfWorkDeltas, unwritableClosureDeltas, removalDeltas);
    });
  }
}

const ISSUE_ASSIGNED_COLUMNS = [
  "issue_number", "title", "url", "state", "forge_created_at", "github_updated_at", "asks_outside_repository", "done_when",
  "opening_label", "opening_comparison_points", "opening_reserve_points", "owner_github_login",
  "opening_source_event_id", "opening_source_actor_login", "opening_source_at",
  "settled_label", "settled_points", "settled_label_event_id", "settled_label_actor_login",
  "settled_label_applied_at", "settled_rationale_comment_id", "settled_rationale_actor_login",
  "settled_rationale_commented_at", "claim_assignee_github_login", "claim_assignee_github_user_id",
] as const;

const PULL_REQUEST_ASSIGNED_COLUMNS = [
  "issue_id", "pull_request_number", "url", "title", "author_id", "author_github_login", "author_github_user_id",
  "state", "merged_at", "merge_commit_oid", "final_commit_at", "proof_sha256",
] as const;

/** One statement holds at most this many rows, so no repository's size reaches jsonb's ceiling. */
const ROWS_PER_STATEMENT = 5_000;

async function inBatches<Row, Result>(rows: readonly Row[], run: (batch: Row[]) => Promise<readonly Result[]>): Promise<Result[]> {
  const results: Result[] = [];
  for (let at = 0; at < rows.length; at += ROWS_PER_STATEMENT) results.push(...await run(rows.slice(at, at + ROWS_PER_STATEMENT)));
  return results;
}

/** A plain identifier list: postgres.js expands `sql(names)` by the SQL keyword preceding it. */
function identifierList(sql: TransactionClient, names: readonly string[]) {
  return sql`${sql([...names])}`;
}

async function upsertIssues(
  sql: TransactionClient,
  repositoryId: string,
  fold: FoldResult,
  registered: boolean,
): Promise<Map<number, string>> {
  const returned = sql`
    id, github_issue_id, opening_label, opening_comparison_points, opening_reserve_points,
    owner_github_login, opening_source_event_id, opening_source_actor_login, opening_source_at,
    settled_label, settled_points, settled_label_event_id, settled_label_actor_login,
    settled_label_applied_at, settled_rationale_comment_id, settled_rationale_actor_login,
    settled_rationale_commented_at
  `;
  // Absent means this pass held the issue from cache, with no comment bodies to read the statement from.
  const readAnew = fold.issues.filter((issue) => issue.doneWhen !== undefined).map((issue) => issue.githubIssueId);
  // Each column as `incoming` would set it over the stored row `issues`, for the update (`excluded`) and for
  // the guard keeping an unchanged issue from ON CONFLICT, which locks the row even when nothing changes.
  const assigned = (incoming: ParameterOrFragment<never>) => {
    // Raw fields share GitHub's clock with webhooks. A cached or in-flight fold
    // may be older; its derived evidence must still be materialized below.
    const acceptsRawView = sql`issues.github_updated_at is null or ${incoming}.github_updated_at >= issues.github_updated_at`;
    const doneWhen = !registered ? sql`null` : sql`case when (${acceptsRawView}) and ${incoming}.github_issue_id = any(${readAnew}::bigint[])
      then ${incoming}.done_when else issues.done_when end`;
    return sql`
      ${incoming}.issue_number as issue_number, ${incoming}.forge_created_at as forge_created_at,
      case when ${acceptsRawView} then ${incoming}.title else issues.title end as title,
      case when ${acceptsRawView} then ${incoming}.url else issues.url end as url,
      case when ${acceptsRawView} then ${incoming}.state else issues.state end as state,
      case when ${acceptsRawView} then ${incoming}.github_updated_at else issues.github_updated_at end as github_updated_at,
      case when ${acceptsRawView} then ${incoming}.asks_outside_repository else issues.asks_outside_repository end
        as asks_outside_repository,
      ${doneWhen} as done_when,
      case when issues.opening_source_event_id is null then ${incoming}.opening_label else issues.opening_label end as opening_label,
      case when issues.opening_source_event_id is null then ${incoming}.opening_comparison_points
        else issues.opening_comparison_points end as opening_comparison_points,
      case when issues.opening_source_event_id is null then ${incoming}.opening_reserve_points
        else issues.opening_reserve_points end as opening_reserve_points,
      ${incoming}.owner_github_login as owner_github_login,
      coalesce(issues.opening_source_event_id, ${incoming}.opening_source_event_id) as opening_source_event_id,
      ${incoming}.opening_source_actor_login as opening_source_actor_login,
      coalesce(issues.opening_source_at, ${incoming}.opening_source_at) as opening_source_at,
      ${incoming}.settled_label as settled_label,
      ${incoming}.settled_points as settled_points,
      ${incoming}.settled_label_event_id as settled_label_event_id,
      ${incoming}.settled_label_actor_login as settled_label_actor_login,
      ${incoming}.settled_label_applied_at as settled_label_applied_at,
      ${incoming}.settled_rationale_comment_id as settled_rationale_comment_id,
      ${incoming}.settled_rationale_actor_login as settled_rationale_actor_login,
      ${incoming}.settled_rationale_commented_at as settled_rationale_commented_at,
      ${incoming}.claim_assignee_github_login as claim_assignee_github_login,
      ${incoming}.claim_assignee_github_user_id as claim_assignee_github_user_id
    `;
  };
  const rows = fold.issues.map((issue) => ({
    github_issue_id: issue.githubIssueId, repository_id: repositoryId, issue_number: issue.number, title: issue.title,
    url: issue.url, state: issue.state, forge_created_at: issue.createdAt, github_updated_at: issue.updatedAt, owner_github_login: issue.ownerGitHubLogin,
    opening_label: issue.openingLabel, opening_comparison_points: issue.openingComparisonPoints,
    opening_reserve_points: issue.openingReservePoints, opening_source_event_id: issue.openingSourceEventId,
    opening_source_actor_login: issue.openingSourceActorLogin, opening_source_at: issue.openingSourceAt,
    settled_label: issue.settledLabel, settled_points: issue.settledPoints, settled_label_event_id: issue.settledLabelEventId,
    settled_label_actor_login: issue.settledLabelActorLogin, settled_label_applied_at: issue.settledLabelAppliedAt,
    settled_rationale_comment_id: issue.settledRationaleCommentId, settled_rationale_actor_login: issue.settledRationaleActorLogin,
    settled_rationale_commented_at: issue.settledRationaleCommentedAt, claim_assignee_github_login: issue.claimAssigneeGitHubLogin,
    claim_assignee_github_user_id: issue.claimAssigneeGitHubUserId,
    asks_outside_repository: issue.asksOutsideRepository, done_when: registered ? issue.doneWhen?.text ?? null : null,
  }));
  const columns = ["github_issue_id", "repository_id", ...ISSUE_ASSIGNED_COLUMNS];
  // An unwritten issue returns its stored row, so the opening check below covers every issue.
  const stored = new Map((await inBatches(rows, (batch) => sql<IssueRow[]>`
    with incoming as materialized (select * from jsonb_populate_recordset(null::issues, ${sql.json(batch)})),
    written as (
      insert into issues (${identifierList(sql, columns)})
      select ${identifierList(sql, columns)} from incoming
      where not exists (
        select from issues, lateral (select ${assigned(sql`incoming`)}) as next
        where issues.repository_id = incoming.repository_id and issues.github_issue_id = incoming.github_issue_id and to_jsonb(next) <@ to_jsonb(issues)
      )
      on conflict (repository_id, github_issue_id) do update
      set (${identifierList(sql, ISSUE_ASSIGNED_COLUMNS)}, updated_at) = (
        select ${identifierList(sql, ISSUE_ASSIGNED_COLUMNS.map((column) => `next.${column}`))}, now()
        from (select ${assigned(sql`excluded`)}) as next
      )
      returning ${returned}
    )
    select ${returned} from written
    union all
    select ${returned} from issues
    where repository_id = ${repositoryId} and github_issue_id in (select github_issue_id from incoming)
      and id not in (select id from written)
  `)).map((row) => [toSafeInteger(row.github_issue_id), row]));
  return new Map(fold.issues.map((issue) => {
    const row = stored.get(issue.githubIssueId);
    if (row === undefined) {
      throw new Error("Issue materialization returned no row.");
    }
    if (
      row.opening_label !== issue.openingLabel ||
      row.opening_comparison_points !== issue.openingComparisonPoints ||
      row.opening_reserve_points !== issue.openingReservePoints ||
      row.opening_source_event_id !== issue.openingSourceEventId ||
      timestampToIso(row.opening_source_at) !== issue.openingSourceAt
    ) {
      throw new Error("Issue opening evidence did not match immutable GitHub history.");
    }
    return [issue.githubIssueId, row.id];
  }));
}

async function upsertPullRequests(
  sql: TransactionClient,
  repositoryId: string,
  fold: FoldResult,
  issueIds: Map<number, string>,
): Promise<Map<number, string>> {
  const assigned = (incoming: string) => identifierList(sql, PULL_REQUEST_ASSIGNED_COLUMNS.map((column) => `${incoming}.${column}`));
  const rows = fold.pullRequests.map((pullRequest) => ({
    github_pull_request_id: pullRequest.githubPullRequestId, repository_id: repositoryId,
    issue_id: requiredId(issueIds, pullRequest.githubIssueIds[0] ?? -1, "Issue"),
    pull_request_number: pullRequest.number, url: pullRequest.url, title: pullRequest.title,
    author_id: pullRequest.authorId, author_github_login: pullRequest.authorGitHubLogin,
    author_github_user_id: pullRequest.authorGitHubUserId, state: pullRequest.state, merged_at: pullRequest.mergedAt,
    merge_commit_oid: pullRequest.mergeCommitOid, final_commit_at: pullRequest.finalCommitAt,
    proof_sha256: pullRequest.proofSha256,
  }));
  const columns = ["github_pull_request_id", "repository_id", ...PULL_REQUEST_ASSIGNED_COLUMNS];
  // As for issues: an unchanged pull request skips ON CONFLICT and returns its stored id.
  return new Map((await inBatches(rows, (batch) => sql<PullRequestRow[]>`
    with incoming as materialized (select * from jsonb_populate_recordset(null::pull_requests, ${sql.json(batch)})),
    written as (
      insert into pull_requests (${identifierList(sql, columns)})
      select ${identifierList(sql, columns)} from incoming
      where not exists (
        select from pull_requests, lateral (select ${assigned("incoming")}) as next
        where pull_requests.repository_id = incoming.repository_id
          and pull_requests.github_pull_request_id = incoming.github_pull_request_id
          and to_jsonb(next) <@ to_jsonb(pull_requests)
      )
      on conflict (repository_id, github_pull_request_id) do update
      set (${identifierList(sql, PULL_REQUEST_ASSIGNED_COLUMNS)}, updated_at) = (${assigned("excluded")}, now())
      returning id, github_pull_request_id
    )
    select id, github_pull_request_id from written
    union all
    select id, github_pull_request_id from pull_requests
    where repository_id = ${repositoryId} and github_pull_request_id in (select github_pull_request_id from incoming)
      and id not in (select id from written)
  `)).map((row) => [toSafeInteger(row.github_pull_request_id), row.id]));
}

async function materializeReviewRounds(
  sql: TransactionClient,
  fold: FoldResult,
  pullRequestIds: Map<number, string>,
): Promise<void> {
  const rows = fold.pullRequests.map((pullRequest) => ({
    pull_request_id: requiredId(pullRequestIds, pullRequest.githubPullRequestId, "Pull request"),
    rounds: pullRequest.reviewRounds.map((review) => ({ github_review_id: review.githubReviewId, submitted_at: review.submittedAt })),
  }));
  await inBatches(rows, async (batch) => {
    // Only differing rounds move, so an unchanged one keeps its id and created_at; deleting first frees the
    // review id of a round whose submitted_at changed.
    const rounds = sql`
      listed as materialized (select * from jsonb_to_recordset(${sql.json(batch)}) as listed(pull_request_id uuid, rounds jsonb)),
      folded as materialized (select listed.pull_request_id, round.github_review_id, round.submitted_at
        from listed, jsonb_populate_recordset(null::review_rounds, listed.rounds) as round)
    `;
    await sql`
      with ${rounds}
      delete from review_rounds as stored
      where stored.pull_request_id in (select pull_request_id from listed) and not exists (select from folded
        where folded.pull_request_id = stored.pull_request_id and folded.github_review_id = stored.github_review_id
          and folded.submitted_at = stored.submitted_at)
    `;
    return sql`
      with ${rounds}
      insert into review_rounds (pull_request_id, github_review_id, submitted_at)
      select * from folded except select pull_request_id, github_review_id, submitted_at from review_rounds
      where pull_request_id in (select pull_request_id from listed)
    `;
  });
}

async function replacePullRequestIssueLinks(
  sql: TransactionClient,
  repositoryId: string,
  fold: FoldResult,
  issueIds: Map<number, string>,
  pullRequestIds: Map<number, string>,
): Promise<void> {
  const rows = fold.pullRequests.flatMap((pullRequest) => pullRequest.githubIssueIds.map((githubIssueId) => ({
    pull_request_id: requiredId(pullRequestIds, pullRequest.githubPullRequestId, "Pull request"),
    issue_id: requiredId(issueIds, githubIssueId, "Issue"), repository_id: repositoryId,
  })));
  await inBatches(rows, (batch) => sql`
    insert into pull_request_issues (pull_request_id, issue_id, repository_id)
    select pull_request_id, issue_id, repository_id from jsonb_populate_recordset(null::pull_request_issues, ${sql.json(batch)})
    on conflict do nothing
  `);
}

/**
 * The columns each removal snapshot records, named per query rather than
 * borrowed from the shared `IssueRow` and `PullRequestRow`. Those two describe
 * what the upserts return, which neither contains nor is contained by what
 * these selects fetch: `IssueRow` declares no number, state, title or url, and
 * `PullRequestRow` declares only its two ids and the merge pair, so reusing
 * either here would not compile at all.
 *
 * The other direction is the one worth guarding once it does compile.
 * `IssueRow` carries the opening-source and settlement columns that neither
 * removal select fetches, and a column declared on the row type but absent
 * from the query arrives `undefined`: `JSON.stringify` drops the key on its
 * way into `before_state`, so the snapshot quietly loses a field and nothing
 * fails. Naming the fetched columns here makes reading anything else a
 * compile error.
 *
 * `id` is the one column both selects fetch that no snapshot records — it
 * addresses the delete that follows, not the item that left — so the call
 * sites intersect it in rather than putting it on these types.
 */
type RemovedIssueRow = {
  github_issue_id: number | string;
  issue_number: number;
  title: string;
  url: string;
  state: IssueState;
  opening_label: string;
  opening_comparison_points: number;
  opening_reserve_points: number;
  owner_github_login: string | null;
};

type RemovedPullRequestRow = {
  github_pull_request_id: number | string;
  pull_request_number: number;
  title: string;
  url: string;
  state: PullRequestState;
  author_github_login: string | null;
  merge_commit_oid: string | null;
  merged_at: string | Date | null;
};

/** The repository's pull requests. The count makes every plan run the lock to its end: a CTE nothing reads never runs. */
async function loadPullRequestsLockingClosed(sql: TransactionClient, repositoryId: string) {
  return sql<({ id: string } & RemovedPullRequestRow)[]>`
    with closed as materialized (
      select id from pull_requests where repository_id = ${repositoryId} and state = 'CLOSED' order by id for update
    )
    select
      id, github_pull_request_id, pull_request_number, title, url, state,
      author_github_login, merge_commit_oid, merged_at
    from pull_requests where repository_id = ${repositoryId} and (select count(*) from closed) >= 0
  `;
}

/**
 * Deletes unreferenced issues and pull requests the fold no longer contains.
 * Dispute history retains its rows; observed nonterminal PRs refresh live state.
 *
 * Each removal is reported before deletion, so its snapshot describes the
 * materialized work that actually left. The record is written before
 * the delete, so the state it carries is read from the row that existed, and it
 * carries no `pull_request_id`: migration 004 gives that column
 * `on delete set null`, so a reference to the row being deleted is nulled by the
 * delete that follows in the same transaction. `before_state` is therefore where
 * a removal is legible, so each snapshot names the row it deleted — its number,
 * url, state and the login it carried — and not only what the fold priced.
 */
async function deleteAbsentMaterialization(
  sql: TransactionClient,
  repositoryId: string,
  fold: FoldResult,
  issueIds: Map<number, string>,
  pullRequestIds: Map<number, string>,
  storedPullRequests: readonly ({ id: string } & RemovedPullRequestRow)[],
  runId: string,
  keptSettlements: readonly SettlementRow[],
  synchronization?: ReconciliationSynchronization,
): Promise<ReconciliationDeltas> {
  const observedStates = new Map((synchronization?.issues ?? [])
    .flatMap((issue) => issue.closingPullRequests).map((pr) => [pr.id, pr.state]));
  const desiredIssueIds = new Set(issueIds.values());
  const desiredPullRequestIds = new Set(pullRequestIds.values());
  let removals = 0;
  const currentIssues = await sql<({ id: string } & RemovedIssueRow)[]>`
    select
      id, github_issue_id, issue_number, title, url, state,
      opening_label, opening_comparison_points, opening_reserve_points, owner_github_login
    from issues where repository_id = ${repositoryId}
  `;

  await deleteAbsentPullRequestIssueLinks(sql, repositoryId, fold, keptSettlements);
  for (const pullRequest of storedPullRequests) {
    if (!desiredPullRequestIds.has(pullRequest.id)) {
      const [dispute] = await sql`
        select id from closed_pr_dispute_requests
        where pull_request_id = ${pullRequest.id} or landed_pull_request_id = ${pullRequest.id} limit 1
      `;
      if (dispute !== undefined) {
        const state = observedStates.get(toSafeInteger(pullRequest.github_pull_request_id));
        if (state !== undefined) await sql`
          update pull_requests set state = ${state}, updated_at = now()
          where id = ${pullRequest.id} and state is distinct from ${state}
        `;
        continue;
      }
      await recordChange(sql, runId, null, "PULL_REQUEST", "REMOVE", removedPullRequestState(pullRequest), null);
      await sql`delete from review_rounds where pull_request_id = ${pullRequest.id}`;
      await sql`delete from pull_request_issues where pull_request_id = ${pullRequest.id}`;
      await sql`delete from pull_requests where id = ${pullRequest.id}`;
      removals += 1;
    }
  }
  for (const issue of currentIssues) {
    if (!desiredIssueIds.has(issue.id)) {
      const [dispute] = await sql`
        select requests.id from closed_pr_dispute_requests requests
        join pull_requests closed on closed.id = requests.pull_request_id
        left join pull_requests landing on landing.id = requests.landed_pull_request_id
        where requests.issue_id = ${issue.id} or closed.issue_id = ${issue.id} or landing.issue_id = ${issue.id}
        limit 1
      `;
      if (dispute !== undefined) continue;
      // An observed issue the fold excluded (opening evidence unreadable)
      // keeps its stored row: the fold priced nothing, so there is no FoldIssue
      // to hold it, and the unreadable read is not an upstream deletion.
      if (synchronization?.keptIssueGitHubIds?.includes(toSafeInteger(issue.github_issue_id))) continue;
      await recordChange(sql, runId, null, "ISSUE", "REMOVE", removedIssueState(issue), null);
      await sql`delete from issues where id = ${issue.id}`;
      removals += 1;
    }
  }

  return { adds: 0, changes: 0, removals };
}

function removedIssueState(row: RemovedIssueRow): JSONValue {
  return {
    githubIssueId: toSafeInteger(row.github_issue_id),
    issueNumber: row.issue_number,
    title: row.title,
    url: row.url,
    state: row.state,
    ownerGitHubLogin: row.owner_github_login,
    openingLabel: row.opening_label,
    openingComparisonPoints: row.opening_comparison_points,
    openingReservePoints: row.opening_reserve_points,
  };
}

function removedPullRequestState(row: RemovedPullRequestRow): JSONValue {
  return {
    githubPullRequestId: toSafeInteger(row.github_pull_request_id),
    pullRequestNumber: row.pull_request_number,
    title: row.title,
    url: row.url,
    state: row.state,
    authorGitHubLogin: row.author_github_login,
    mergeCommitOid: row.merge_commit_oid,
    mergedAt: nullableTimestampToIso(row.merged_at),
  };
}

async function deleteAbsentPullRequestIssueLinks(
  sql: TransactionClient,
  repositoryId: string,
  fold: FoldResult,
  keptSettlements: readonly SettlementRow[],
): Promise<void> {
  const desired = new Set(
    fold.pullRequests.flatMap((pullRequest) =>
      pullRequest.githubIssueIds.map((githubIssueId) => `${pullRequest.githubPullRequestId}:${githubIssueId}`),
    ).concat(keptSettlements.map((row) => `${toSafeInteger(row.github_pull_request_id)}:${toSafeInteger(row.github_issue_id)}`)),
  );
  const existing = await sql<{
    pull_request_id: string;
    issue_id: string;
    github_pull_request_id: number | string;
    github_issue_id: number | string;
  }[]>`
    select links.pull_request_id, links.issue_id, pull_requests.github_pull_request_id, issues.github_issue_id
    from pull_request_issues as links
    join pull_requests on pull_requests.id = links.pull_request_id
    join issues on issues.id = links.issue_id
    where pull_requests.repository_id = ${repositoryId}
  `;
  for (const row of existing) {
    const key = `${toSafeInteger(row.github_pull_request_id)}:${toSafeInteger(row.github_issue_id)}`;
    if (!desired.has(key)) {
      await sql`
        delete from pull_request_issues
        where pull_request_id = ${row.pull_request_id} and issue_id = ${row.issue_id}
      `;
    }
  }
}
