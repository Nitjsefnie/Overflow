import type { DashboardProjection } from "@/lib/dashboard/queries";
import { plural } from "@/lib/plural";
import { formatSigned, formatUnsigned } from "@/lib/format-signed";

type BalanceCardProps = {
  dashboard: Pick<
    DashboardProjection,
    "creditLimit" | "waitingCredits" | "settledBalance" | "earnedTotal" | "givenTotal" | "reservedPoints" | "availableHeadroom"
  >;
  /** Only a member with a repository spends credits, so only they read the limit and the reservations. */
  sponsoring: boolean;
};

export function BalanceCard({ dashboard, sponsoring }: BalanceCardProps) {
  const waiting = dashboard.waitingCredits;
  const balanceClass = dashboard.settledBalance < 0 ? "balance-debit" : "balance-credit";

  return (
    <section className="ledger-card shadow-offset" aria-labelledby="ledger-position-heading">
      <h2 id="ledger-position-heading">Balance</h2>
      <p className={`balance-number ${balanceClass}`}>{formatSigned(dashboard.settledBalance)}</p>
      <p className="balance-caption">settled credits{sponsoring ? ` · limit ${formatSigned(-dashboard.creditLimit)}` : null}</p>
      <dl className="ledger-totals">
        <div>
          <dt>Earned</dt>
          <dd>{formatNumber(dashboard.earnedTotal)}</dd>
        </div>
        <div>
          <dt>Given</dt>
          <dd>{formatNumber(dashboard.givenTotal)}</dd>
        </div>
        {sponsoring ? (
          <>
            <div>
              <dt>Reserved</dt>
              <dd>{formatNumber(dashboard.reservedPoints)}</dd>
            </div>
            <div>
              <dt>Available headroom</dt>
              <dd>{formatUnsigned(dashboard.availableHeadroom)}</dd>
            </div>
          </>
        ) : null}
      </dl>
      {sponsoring ? (
        <p>Reserved credits are held for your open issues that outside contributors work on. Headroom is your balance minus them.</p>
      ) : null}
      {waiting.settlements === 0 ? null : (
        <p>
          <strong>Waiting for contributors to sign in</strong>: {formatNumber(waiting.credits)} {plural(waiting.credits, "credit")} in{" "}
          {waiting.settlements} {plural(waiting.settlements, "settlement")}. They leave your balance as each contributor signs in.
        </p>
      )}
    </section>
  );
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(value);
}
