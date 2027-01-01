import { formatInstant } from "@/lib/format-instant";

const MINUTE_MS = 60_000;

/** Rounds the minute up. */
export function retryMessage(reason: string, retryAfterSeconds: number, nowMs: number = Date.now()): string {
  const at = new Date(Math.ceil((nowMs + retryAfterSeconds * 1000) / MINUTE_MS) * MINUTE_MS);
  return `${reason} Try again after ${formatInstant(at)}.`;
}
