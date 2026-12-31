import { redirect } from "next/navigation";
import { SESSION_RECOVERY_REASONS } from "@/lib/auth/session-recovery-reasons";
import { signInFor } from "@/lib/auth/sign-in-destination";
import type { UserRole } from "@/lib/db/types";
import { getCurrentUserRole } from "@/lib/moderation/current-role";

export type MemberPageSession = {
  user: {
    id: string;
    role: UserRole;
    name: string;
    /**
     * Whether the granted GitHub scopes let this token administer repository
     * webhooks — the JWT's hint from the initial sign-in, so a contributor grant or a
     * JWT older than the hint reads false. Decides which surface the registration
     * page shows; never whether a registration proceeds, which the route re-reads
     * from GitHub.
     */
    canAdministerWebhooks: boolean;
  };
};

/** The public entry routes send a visitor whose session names a member on. */
export async function redirectSignedInMember(destination = "/dashboard"): Promise<void> {
  const { auth } = await import("@/auth");
  const user = (await auth())?.user as { id?: unknown; role?: unknown } | undefined;
  if (typeof user?.id === "string" && (user.role === "MEMBER" || user.role === "MODERATOR")) {
    redirect(destination);
  }
}

/** `path` and `query` name the page a signed-out visitor goes on to after the sign-in; the dashboard, where it leads anyway, names none. */
export async function requireMemberPageSession(path?: string, query?: Parameters<typeof signInFor>[1]): Promise<MemberPageSession> {
  const { auth } = await import("@/auth");
  const session = await auth();
  const user = session?.user as
    | { id?: unknown; name?: unknown; canAdministerWebhooks?: unknown }
    | undefined;
  if (typeof user?.id !== "string") {
    redirect(path === undefined ? "/" : signInFor(path, query));
  }

  // Not the landing page: it sends any session carrying an id and a member role
  // straight back to /dashboard, so bouncing there on a JWT the ledger cannot
  // vouch for produces an endless /dashboard -> / -> /dashboard loop. /session
  // is terminal and carries the sign-out that clears the JWT. A lookup failure
  // is logged before that redirect, as one fixed line naming this gate and
  // phase with the error as the second argument; the try wraps only the lookup,
  // so a redirect thrown elsewhere is never logged.
  let currentRole: UserRole | null;
  try {
    currentRole = await getCurrentUserRole(user.id);
  } catch (error) {
    console.error("Member page gate: role lookup failed.", error);
    redirect(`/session?reason=${SESSION_RECOVERY_REASONS.unavailable}`);
  }
  if (currentRole === null) {
    redirect(`/session?reason=${SESSION_RECOVERY_REASONS.stale}`);
  }

  return {
    user: {
      id: user.id,
      role: currentRole,
      name: displayName(user.name),
      canAdministerWebhooks: user.canAdministerWebhooks === true,
    },
  };
}

export function isModeratorSession(session: MemberPageSession): boolean {
  return session.user.role === "MODERATOR";
}

function displayName(name: unknown): string {
  if (typeof name === "string" && name.trim().length > 0) {
    return name;
  }
  return "Member";
}
