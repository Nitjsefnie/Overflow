import { errorResponse } from "@/lib/http/error-response";
import { z } from "zod";
import {
  getProductionSession,
  moderationErrorResponse,
  type ModerationRouteDependencies,
} from "@/app/api/moderation/route";
import { requiredModeratorSession } from "@/lib/moderation/route-auth";
import { getCurrentUserRole } from "@/lib/moderation/current-role";
import { PostgresModerationStore } from "@/lib/moderation/postgres-store";
import { AccountModerationService, type OwnerSanctionInput } from "@/lib/moderation/service";
import { logPrivilegedAction, readClientAddress } from "@/lib/security/privileged-action-log";
import { guardByCredential } from "@/lib/security/route-credential";
import { PostgresApiTokenStore } from "@/lib/tokens/postgres-store";
import { readBodyWithinLimit } from "@/lib/http/request-body";
import { reasonText } from "@/lib/validation/reason";

/** Two ids and one capped reason: the reversal route's 8 KiB body class. */
const MODERATION_OWNER_SANCTION_BODY_LIMIT_BYTES = 8 * 1024; // 8 KiB

const ownerSanctionSchema = z
  .object({
    memberAccountId: z.string().uuid(),
    ownerSanctionEventId: z.string().uuid(),
    reason: reasonText(),
  })
  .strict();

/**
 * Sets a member of a team the owner leads to the owner's current sanction,
 * named by the owner's substantiated sanction event, as one moderation event
 * that leaves the member's confirmed-pattern count untouched.
 */
export function createModerationOwnerSanctionPatchHandler(dependencies: ModerationRouteDependencies) {
  return async function patchModerationOwnerSanction(request: Request): Promise<Response> {
    const refusal = guardByCredential(request);
    if (refusal !== null) {
      return refusal;
    }

    const session = await requiredModeratorSession(request, dependencies);
    if (session instanceof Response) {
      return session;
    }

    const input = await parseOwnerSanctionInput(request);
    if (input === "tooLarge") {
      return errorResponse(413, "PAYLOAD_TOO_LARGE", "The request body is too large.");
    }
    if (input === null) {
      return errorResponse(422, "INVALID_REQUEST", "Invalid moderation request.");
    }

    try {
      const sanction = await (await dependencies.createService()).applyOwnerSanction(
        session.user,
        input,
        session.credential,
      );
      logPrivilegedAction({
        action: "owner-sanction.apply",
        actorId: session.user.id,
        credential: session.credential,
        ...readClientAddress(request),
        subject: { memberAccountId: input.memberAccountId, ownerSanctionEventId: input.ownerSanctionEventId },
      });
      return Response.json({ sanction });
    } catch (error) {
      return moderationErrorResponse(error);
    }
  };
}

export const PATCH = createModerationOwnerSanctionPatchHandler({
  getSession: getProductionSession,
  findAccountByTokenHash: (hash) => new PostgresApiTokenStore().findAccountByTokenHash(hash),
  getCurrentRole: getCurrentUserRole,
  async createService() {
    return new AccountModerationService(new PostgresModerationStore());
  },
});

/** "tooLarge" past the limit (413), null for an unreadable or schema-invalid body (422). */
async function parseOwnerSanctionInput(request: Request): Promise<OwnerSanctionInput | "tooLarge" | null> {
  try {
    const body = await readBodyWithinLimit(request, MODERATION_OWNER_SANCTION_BODY_LIMIT_BYTES);
    if (body === null) {
      return "tooLarge";
    }
    const result = ownerSanctionSchema.safeParse(JSON.parse(body.toString("utf8")));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
