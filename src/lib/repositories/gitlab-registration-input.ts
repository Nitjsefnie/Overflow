import { normalizeInstanceUrl } from "@/lib/forge/identities";
import { gitLabAddressRefusal, gitLabProjectPath } from "@/lib/repositories/form-reference";
import { RepositoryRegistrationError, type RepositoryRegistrationInput } from "@/lib/repositories/register";

export function parseGitLabRegistrationInput(
  input: Pick<RepositoryRegistrationInput, "instanceUrl" | "project">,
  action: "registration" | "catalog change" | "unregistration" = "registration",
): { instanceUrl: string; project: string } {
  if (input.instanceUrl === undefined || input.project === undefined || input.instanceUrl === "" || input.project === "") {
    throw new RepositoryRegistrationError(
      "INVALID_INPUT",
      `A GitLab ${action} requires the instance URL and the project id or path.`,
    );
  }

  // The same normalization the link flow stores under: one input cannot be
  // valid here and invalid there (or vice versa).
  let instanceUrl: string;
  try {
    instanceUrl = normalizeInstanceUrl(input.instanceUrl);
  } catch (error) {
    throw new RepositoryRegistrationError(
      "INVALID_INPUT",
      error instanceof Error ? error.message : "The instance URL is malformed.",
    );
  }
  const project = gitLabProjectPath(input.project, instanceUrl);
  if (project === null) {
    throw new RepositoryRegistrationError("INVALID_INPUT", gitLabAddressRefusal(instanceUrl));
  }
  if (/^\d+$/.test(project)) {
    const numericProject = Number(project);
    if (!Number.isSafeInteger(numericProject) || numericProject <= 0) {
      throw new RepositoryRegistrationError(
        "INVALID_INPUT",
        "The GitLab project id must be a positive integer.",
      );
    }
  } else if (!project.includes("/")) {
    throw new RepositoryRegistrationError(
      "INVALID_INPUT",
      "Submit the GitLab project as a positive numeric id or a path with namespace.",
    );
  }
  return { instanceUrl, project };
}
