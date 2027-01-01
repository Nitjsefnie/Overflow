import { z } from "zod";
import { handleTeamWrite, productionTeamDependencies, type TeamRouteDependencies } from "@/lib/teams/route";

const acceptSchema = z.object({ teamId: z.string().uuid() }).strict();
const removeSchema = z.union([acceptSchema, z.object({ memberId: z.string().uuid() }).strict()]);

export function createTeamInvitationPostHandler(dependencies: TeamRouteDependencies) {
  return (request: Request): Promise<Response> =>
    handleTeamWrite(request, dependencies, acceptSchema,
      (store, userId, input) => store.acceptInvitation(userId, input.teamId),
      (member) => Response.json({ member }, { status: 201 }));
}

/** `teamId` declines the caller's own invitation; `memberId` withdraws one the caller sent as a lead. */
export function createTeamInvitationDeleteHandler(dependencies: TeamRouteDependencies) {
  return (request: Request): Promise<Response> =>
    handleTeamWrite(request, dependencies, removeSchema,
      (store, userId, input) => "teamId" in input
        ? store.declineInvitation(userId, input.teamId)
        : store.withdrawInvitation(userId, input.memberId),
      () => Response.json({ removed: true }));
}

export const POST = createTeamInvitationPostHandler(productionTeamDependencies);
export const DELETE = createTeamInvitationDeleteHandler(productionTeamDependencies);
