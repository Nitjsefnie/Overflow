import { resolveSql, type DashboardQueryDependencies } from "@/lib/dashboard/queries";

/** Whether the account has registered any repository, or the one named. */
export async function sponsorsRepository(
  accountId: string,
  ownerName: string | null = null,
  dependencies: Pick<DashboardQueryDependencies, "sql"> = {},
): Promise<boolean> {
  const [row] = await resolveSql(dependencies)<{ sponsors: boolean }[]>`
    select exists (select from registered_repositories where sponsor_id = ${accountId}
      and (${ownerName}::text is null or lower(owner_name) = lower(${ownerName}::text))) as sponsors`;
  return row?.sponsors === true;
}
