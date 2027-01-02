import { getSql } from "@/lib/db/client";
import type { SqlClient } from "@/lib/db/types";
import { enqueueReconciliationJob } from "@/lib/fold/reconciliation-job-store";

export type MissedDelivery = { hook: string } | { githubAppRepositoryId: number } | { everyRepository: true };

export const MISSED_DELIVERY_QUEUE_DELAY_MS = 30_000;

// shortcut: past this many an outage leaves the rest to the sweep; store them if that happens.
export const MAX_MISSED_DELIVERIES = 10_000;

/**
 * GitHub sends no failed delivery again by itself:
 * https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries
 */
export class MissedDeliveries {
  readonly #queue: (missed: MissedDelivery[]) => Promise<void>;
  #missed = new Map<string, MissedDelivery>();
  #timer: NodeJS.Timeout | undefined;

  public constructor(queue: (missed: MissedDelivery[]) => Promise<void>) {
    this.#queue = queue;
  }

  public record(missed: MissedDelivery): void {
    if (this.#missed.size < MAX_MISSED_DELIVERIES) this.#missed.set(JSON.stringify(missed), missed);
    this.#schedule();
  }

  #schedule(): void {
    this.#timer ??= setTimeout(() => void this.#flush(), MISSED_DELIVERY_QUEUE_DELAY_MS).unref();
  }

  async #flush(): Promise<void> {
    const batch = this.#missed;
    this.#missed = new Map();
    try {
      await this.#queue([...batch.values()]);
      this.#timer = undefined;
      if (this.#missed.size > 0) this.#schedule();
    } catch {
      this.#missed = new Map([...batch, ...this.#missed]);
      this.#timer = undefined;
      this.#schedule();
    }
  }
}

export async function queueMissedRepositories(missed: MissedDelivery[], sql: SqlClient = getSql()): Promise<void> {
  const hooks = missed.flatMap((entry) => "hook" in entry ? [entry.hook] : []);
  const appRepositoryIds = missed.flatMap((entry) => "githubAppRepositoryId" in entry ? [entry.githubAppRepositoryId] : []);
  const everyRepository = missed.some((entry) => "everyRepository" in entry);
  const repositories = await sql<{ id: string }[]>`
    select id from registered_repositories
    where active and unregistered_at is null and unavailable_reason is null
      and (${everyRepository} or webhook_credential_id = any(${hooks}::uuid[])
        or (registration_method = 'app' and provider = 'github' and github_repository_id = any(${appRepositoryIds}::bigint[])))
  `;
  for (const { id } of repositories) await enqueueReconciliationJob(sql, id, "WEBHOOK");
}

export const missedDeliveries = new MissedDeliveries(queueMissedRepositories);
