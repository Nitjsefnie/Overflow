import { readTrustedOrigin } from "@/lib/security/request-origin";

const generate = () => `under "Overflow API token" at ${readTrustedOrigin() ?? ""}/repositories/new.`;

/** One text for every refused token, so it tells nothing about the one sent. */
export function tokenNotAccepted(): string {
  return `The supplied API token was not accepted. Tokens expire 90 days after their first use and stop working when a new one is generated. Generate a token ${generate()}`;
}

export function credentialRequired(): string {
  return `Sign in, or send an API token as "Authorization: Bearer <token>". Generate one ${generate()}`;
}
