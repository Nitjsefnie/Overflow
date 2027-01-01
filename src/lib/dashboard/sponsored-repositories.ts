import { resolveSql, type DashboardQueryDependencies } from "@/lib/dashboard/queries";

export async function sponsorsRepository(
  accountId: string,
  dependencies: Pick<DashboardQueryDependencies, "sql"> = {},
): Promise<boolean> {
  const [row] = await resolveSql(dependencies)<{ sponsors: boolean }[]>`
    select exists (select from registered_repositories where sponsor_id = ${accountId}) as sponsors`;
  return row?.sponsors === true;
}
