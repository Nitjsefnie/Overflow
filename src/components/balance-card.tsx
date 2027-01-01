import type { DashboardProjection } from "@/lib/dashboard/queries";
import { plural } from "@/lib/plural";
import { formatSigned, formatUnsigned } from "@/lib/format-signed";

type BalanceCardProps = {
  dashboard: Pick<
    DashboardProjection,
    "creditLimit" | "waitingCredits" | "settledBalance" | "earnedTotal" | "givenTotal" | "reservedPoints" | "availableHeadroom"
  >;
};

export function BalanceCard({ dashboard }: BalanceCardProps) {
  const waiting = dashboard.waitingCredits;
  const balanceClass = dashboard.settledBalance < 0 ? "balance-debit" : "balance-credit";

  return (
    <section className="ledger-card shadow-offset" aria-labelledby="ledger-position-heading">
      <p className="eyebrow">Materialized ledger</p>
      <h2 id="ledger-position-heading">Ledger position</h2>
      <p className={`balance-number ${balanceClass}`}>{formatSigned(dashboard.settledBalance)}</p>
      <p className="balance-caption">settled credits</p>
      <dl className="ledger-totals">
        <div>
          <dt>Earned</dt>
          <dd>{formatNumber(dashboard.earnedTotal)}</dd>
        </div>
        <div>
          <dt>Given</dt>
          <dd>{formatNumber(dashboard.givenTotal)}</dd>
        </div>
        <div>
          <dt>Reserved</dt>
          <dd>{formatNumber(dashboard.reservedPoints)}</dd>
        </div>
        <div>
          <dt>Available headroom</dt>
          <dd>{formatUnsigned(dashboard.availableHeadroom)}</dd>
        </div>
        <div>
          <dt>Limit</dt>
          <dd>{formatSigned(-dashboard.creditLimit)}</dd>
        </div>
      </dl>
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
