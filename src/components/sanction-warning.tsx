import Link from "next/link";

export function SanctionWarning({ state }: { state: string | null | undefined }) {
  if (state !== "BANNED" && state !== "RECALIBRATING") return null;
  return (
    <p className="feedback warning">
      Your account is {state === "BANNED" ? "banned" : "recalibrating"}: work that merges while this sanction is in force
      earns no credits. <Link href="/contests">Contest the sanction</Link>
    </p>
  );
}
