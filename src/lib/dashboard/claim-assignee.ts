import { AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN } from "@/lib/github/types";

/** The marker stored for several assignees is no login. */
export function withReadableAssignee<Row extends { assigneeGitHubLogin?: string | null }>(row: Row) {
  const assignmentAmbiguous = row.assigneeGitHubLogin === AMBIGUOUS_CLAIM_ASSIGNEE_LOGIN;
  return { ...row, ...(assignmentAmbiguous && { assigneeGitHubLogin: null }), assignmentAmbiguous };
}
