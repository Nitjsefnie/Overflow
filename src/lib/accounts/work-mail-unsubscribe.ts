import { createHmac, timingSafeEqual } from "node:crypto";
import { addressDigestInput } from "@/lib/accounts/work-mail-config";
import { readEnv } from "@/lib/env";
import { derivePurposeKey, tokenKeySetFrom } from "@/lib/security/token-cipher";

const UNSUBSCRIBE_KEY_LABEL = "overflow:work-mail-unsubscribe";
const SUBSCRIPTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SIGNATURE = /^[A-Za-z0-9_-]{43}$/;

function signature(key: string, subscriptionId: string, address: string): Buffer {
  const mac = createHmac("sha256", derivePurposeKey(key, UNSUBSCRIBE_KEY_LABEL))
    .update(`unsubscribe:${subscriptionId}:${addressDigestInput(address)}`, "utf8");
  return Buffer.from(mac.digest("base64url"), "ascii");
}

/** The one-click opt-out token: `<subscription id>.<signature>` under the current key, signed for one address. */
export function mintUnsubscribeToken(
  subscriptionId: string, address: string, currentKey: string | undefined = readEnv("TOKEN_ENCRYPTION_KEY"),
): string {
  const keys = tokenKeySetFrom(currentKey, undefined);
  return `${subscriptionId}.${signature(keys.current, subscriptionId, address).toString("ascii")}`;
}

/** Unverified. */
export function unsubscribeTokenSubject(token: string): string | null {
  const parts = token.split(".");
  return parts.length === 2 && SUBSCRIPTION_ID.test(parts[0]!) && SIGNATURE.test(parts[1]!) ? parts[0]! : null;
}

/** The previous key still verifies. */
export function verifyUnsubscribeToken(
  token: string,
  address: string,
  currentKey: string | undefined = readEnv("TOKEN_ENCRYPTION_KEY"),
  previousKey: string | undefined = readEnv("TOKEN_ENCRYPTION_KEY_PREVIOUS"),
): boolean {
  const keys = tokenKeySetFrom(currentKey, previousKey);
  const subscriptionId = unsubscribeTokenSubject(token);
  if (subscriptionId === null) return false;
  const presented = Buffer.from(token.slice(subscriptionId.length + 1), "ascii");
  // Shape-checked, then compared encoded: no lenient decode or low-byte alias passes.
  return [keys.current, ...(keys.previous === undefined ? [] : [keys.previous])].some((key) => {
    const expected = signature(key, subscriptionId, address);
    return presented.length === expected.length && timingSafeEqual(presented, expected);
  });
}
