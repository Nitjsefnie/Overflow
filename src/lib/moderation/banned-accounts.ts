import type { DashboardSql } from "@/lib/dashboard/queries";
import { defaultSnapshotScope, readNumber, readText, resolveSql } from "@/lib/dashboard/queries";
import { sanctionSources, type SanctionSources } from "@/lib/moderation/standing-sanctions";

/**
 * One account whose enforcement state is BANNED — the moderation page's
 * reversal section renders one row per entry, with a reversal control where the
 * ban is the account's own. The shape mirrors the dashboard's
 * recalibrating-account projection: the confirmed-pattern count is context for
 * the moderator, never reset by a reversal.
 */
export type BannedAccountProjection = {
  id: string;
  githubLogin: string;
  confirmedPatternCount: number;
} & SanctionSources;

type BannedAccountRow = {
  id: string;
  github_login: string;
  confirmed_miscalibration_count: number | string;
};

/**
 * The banned-account projection beside the dashboard's
 * `listRecalibratingAccounts`: same ordering, same validated row shape, one
 * enforcement state different. It lives outside the dashboard module because
 * it serves the moderation page's reversal controls, not a dashboard surface.
 */
export async function listBannedAccounts(
  dependencies: { sql?: DashboardSql } = {},
): Promise<BannedAccountProjection[]> {
  return defaultSnapshotScope(resolveSql(dependencies))(async (sql) => {
    const rows = await sql<BannedAccountRow[]>`
      select id, github_login, confirmed_miscalibration_count
      from users
      where enforcement_state = 'BANNED'
      order by github_login, id
    `;
    return Promise.all(rows.map(async (row) => ({
      id: readText(row.id, "Banned account identifier"),
      githubLogin: readText(row.github_login, "Banned account login"),
      confirmedPatternCount: readNumber(row.confirmed_miscalibration_count, "Confirmed pattern count"),
      ...await sanctionSources(sql, row.id, "BANNED"),
    })));
  });
}
