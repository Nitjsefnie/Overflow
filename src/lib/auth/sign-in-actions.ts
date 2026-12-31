"use server";

import {
  GITHUB_CONTRIBUTOR_SCOPE,
  GITHUB_REPOSITORY_REGISTRATION_SCOPE,
} from "@/lib/auth/github-oauth-scopes";
import { readSignInDestination } from "@/lib/auth/sign-in-destination";
import { assertTrustedServerActionOrigin } from "@/lib/security/server-action-origin";
import { recordRegistrationAttempt } from "@/lib/stats/registration-attempts";

/**
 * The GitHub sign-ins. Each names its scope per call, which overrides the
 * provider default; the provider default is itself the contributor's empty
 * scope, so an unlabelled `signIn("github")` anywhere else stays
 * least-privilege.
 */

/** Public identity only; lands on the page the form names in `next`, or on the dashboard. */
export async function signInAsContributor(form?: FormData): Promise<void> {
  await assertTrustedServerActionOrigin();
  const { signIn } = await import("@/auth");
  await signIn("github", { redirectTo: readSignInDestination(form?.get("next")) ?? "/dashboard" }, { scope: GITHUB_CONTRIBUTOR_SCOPE });
}

/**
 * Webhook administration for repository registration; lands on the
 * registration page. Also the widening step a signed-in contributor takes
 * from that page: GitHub sends an already-authorized account straight back
 * without a consent screen, carrying only the scopes this sign-in requested.
 * A narrower stored token survives that replacement through the storage
 * path's continuity ruling (src/auth.ts), not through any scope union.
 */
export async function signInForRepositoryRegistration(): Promise<void> {
  await assertTrustedServerActionOrigin();
  await recordRegistrationAttempt("REGISTRATION_START");
  const { signIn } = await import("@/auth");
  await signIn("github", { redirectTo: "/repositories/new" }, { scope: GITHUB_REPOSITORY_REGISTRATION_SCOPE });
}

/**
 * Public-identity sign-in for GitHub App repository registration, also used
 * to re-confirm a member before minting an API token (src/app/api/tokens/route.ts).
 * Both request no scope and return to the registration page with the token panel.
 * GitHub issues the
 * new authorization with only the scopes this sign-in requested — none — so
 * webhook administration a member granted earlier survives only through the
 * storage path's continuity ruling (src/auth.ts).
 */
export async function confirmSignInForApiToken(): Promise<void> {
  await assertTrustedServerActionOrigin();
  const { signIn } = await import("@/auth");
  await signIn("github", { redirectTo: "/repositories/new" }, { scope: GITHUB_CONTRIBUTOR_SCOPE });
}
