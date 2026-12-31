import type { SqlClient } from "@/lib/db/types";
import { toSafeInteger } from "@/lib/fold/postgres-row-mapping";
import { PostgresRepositoryStore } from "@/lib/repositories/postgres-store";

export type OperatorUnregisterStore = Pick<PostgresRepositoryStore, "saveAbandonedWebhookCleanup" | "unregisterRepository">;

export type OperatorUnregisterRepository = {
  ownerName: string;
  provider: "github" | "gitlab";
  instanceUrl: string | null;
  queuesWebhookCleanup: boolean;
};

export type OperatorUnregisterOutcome =
  | { kind: "UNKNOWN_ACCOUNT"; githubUserId: number }
  | { kind: "PLANNED"; githubUserId: number; accountId: string; repositories: OperatorUnregisterRepository[] }
  | {
      kind: "UNREGISTERED" | "UNREGISTER_INCOMPLETE";
      githubUserId: number;
      accountId: string;
      repositories: (OperatorUnregisterRepository & { outcome: Awaited<ReturnType<OperatorUnregisterStore["unregisterRepository"]>>["kind"] })[];
    };

type LiveRegistrationRow = {
  owner_name: string; provider: "github" | "gitlab"; instance_url: string | null;
  github_repository_id: string | number; github_webhook_id: string | number | null; registration_method: "oauth_hook" | "app";
};

/**
 * Unregisters every registration the account still sponsors (moderation-deactivated included) through the dashboard's store write,
 * with no forge call and no ledger write. A hooked non-App registration's webhook is queued in abandoned_webhook_cleanups BEFORE its
 * write, so a failed write leaves a record the drain only clears while the row holds the hook. Each row commits alone: rerun after a failure.
 */
export async function operatorUnregister(
  sql: SqlClient,
  githubUserId: number,
  options: { confirm: boolean },
  store: OperatorUnregisterStore = new PostgresRepositoryStore(sql),
): Promise<OperatorUnregisterOutcome> {
  const [account] = await sql<{ id: string }[]>`select id from users where github_user_id = ${githubUserId}`;
  if (account === undefined) {
    return { kind: "UNKNOWN_ACCOUNT", githubUserId };
  }
  const rows = await sql<LiveRegistrationRow[]>`
    select owner_name, provider, instance_url, coalesce(forge_project_id, github_repository_id) as github_repository_id,
      github_webhook_id, registration_method
    from registered_repositories
    where sponsor_id = ${account.id} and unregistered_at is null
    order by owner_name
  `;
  const repositories = rows.map((row) => ({
    ownerName: row.owner_name, provider: row.provider, instanceUrl: row.instance_url,
    queuesWebhookCleanup: row.github_webhook_id !== null && row.registration_method !== "app",
  }));
  if (!options.confirm) {
    return { kind: "PLANNED", githubUserId, accountId: account.id, repositories };
  }

  const results = [];
  for (const [index, row] of rows.entries()) {
    if (repositories[index]!.queuesWebhookCleanup) {
      await store.saveAbandonedWebhookCleanup({
        githubRepositoryId: toSafeInteger(row.github_repository_id), ownerName: row.owner_name,
        webhookId: toSafeInteger(row.github_webhook_id!), createdAt: new Date().toISOString(),
        provider: row.provider, instanceUrl: row.instance_url,
      });
    }
    const outcome = await store.unregisterRepository({ ownerName: row.owner_name, sponsorId: account.id, provider: row.provider, instanceUrl: row.instance_url });
    results.push({ ...repositories[index]!, outcome: outcome.kind });
  }
  const complete = results.every(({ outcome }) => outcome === "UNREGISTERED" || outcome === "ALREADY_UNREGISTERED");
  return { kind: complete ? "UNREGISTERED" : "UNREGISTER_INCOMPLETE", githubUserId, accountId: account.id, repositories: results };
}
