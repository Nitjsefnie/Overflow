export function isGitLabProjectShape(project: string): boolean {
  const submitted = project.trim();
  return /^\d+$/.test(submitted) || submitted.includes("/");
}

export function parseSingleRepository(value: string): { owner: string; name: string } | null {
  const submitted = value.trim();
  const shorthand = submitted.match(/^([^/\s]+)\/([^/\s]+)$/);
  if (shorthand !== null) {
    return toRepositoryReference(shorthand[1]!, shorthand[2]!);
  }
  try {
    const url = new URL(submitted);
    const path = url.pathname.split("/").filter(Boolean);
    return (
      url.protocol === "https:" &&
      url.hostname.toLowerCase() === "github.com" &&
      url.username.length === 0 &&
      url.password.length === 0 &&
      url.port.length === 0 &&
      url.search.length === 0 &&
      url.hash.length === 0 &&
      path.length === 2
    ) ? toRepositoryReference(path[0]!, path[1]!) : null;
  } catch {
    return null;
  }
}

function toRepositoryReference(owner: string, repositoryName: string): { owner: string; name: string } | null {
  const name = repositoryName.replace(/\.git$/i, "");
  if (!isGitHubRepositorySegment(owner) || !isGitHubRepositorySegment(name)) {
    return null;
  }
  return { owner, name };
}

function isGitHubRepositorySegment(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value);
}
