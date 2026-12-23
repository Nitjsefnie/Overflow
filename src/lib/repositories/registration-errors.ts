export class RepositoryRegistrationError extends Error {
  public readonly code: "CONFLICT" | "FORBIDDEN" | "GITHUB_ACCESS" | "GITHUB_CREDENTIALS" | "GITHUB_RATE_LIMITED" | "INVALID_INPUT" | "NOT_FOUND" | "ROLLBACK_INCOMPLETE" | "UPSTREAM_FAILURE";
  public readonly refusal?: import("@/lib/stats/registration-attempts").RegistrationRefusalKind | null;

  public constructor(
    code: "CONFLICT" | "FORBIDDEN" | "GITHUB_ACCESS" | "GITHUB_CREDENTIALS" | "GITHUB_RATE_LIMITED" | "INVALID_INPUT" | "NOT_FOUND" | "ROLLBACK_INCOMPLETE" | "UPSTREAM_FAILURE",
    message: string, cause?: unknown, refusal?: import("@/lib/stats/registration-attempts").RegistrationRefusalKind | null,
  ) {
    // The message is the submitter's; the cause is what the wrap was handed. Omitted installs none.
    super(message, cause === undefined ? undefined : { cause });
    this.code = code;
    this.refusal = refusal;
    this.name = "RepositoryRegistrationError";
  }
}

export class RepositoryOwnerNameConflictError extends Error {
  public readonly ownerName: string;

  public constructor(ownerName: string) {
    super(`The GitHub path ${ownerName} is already claimed by a registration.`);
    this.ownerName = ownerName;
    this.name = "RepositoryOwnerNameConflictError";
  }
}

export class RepositoryWebhookIdConflictError extends Error {
  public readonly githubWebhookId: number;

  public constructor(githubWebhookId: number) {
    super(`The GitHub webhook id ${githubWebhookId} is already claimed by a registration.`);
    this.githubWebhookId = githubWebhookId;
    this.name = "RepositoryWebhookIdConflictError";
  }
}

export class RepositoryRegistrationEnforcementError extends Error {
  public constructor() {
    super("The account is not eligible to register repositories.");
    this.name = "RepositoryRegistrationEnforcementError";
  }
}

export class RepositorySchemeChangeForbiddenError extends Error {
  public readonly githubRepositoryId: number;

  public constructor(githubRepositoryId: number) {
    super("Only the repository's sponsor can change its difficulty catalog.");
    this.githubRepositoryId = githubRepositoryId;
    this.name = "RepositorySchemeChangeForbiddenError";
  }
}

export class RepositorySchemeChangeOrderError extends Error {
  public readonly githubRepositoryId: number;

  public constructor(githubRepositoryId: number) {
    super("A difficulty catalog version cannot begin governing before the version before it.");
    this.githubRepositoryId = githubRepositoryId;
    this.name = "RepositorySchemeChangeOrderError";
  }
}

/**
 * The store's write-time cross-forge refusal: the row holding the
 * forge id is registered under another provider than the one the caller
 * resolved it as. Raised inside the store transaction, so it cannot be
 * invalidated by a registration committing between the caller's provider
 * read and the write.
 */
export class RepositoryProviderConflictError extends Error {
  public readonly githubRepositoryId: number;
  public readonly expectedProvider: "github" | "gitlab";
  public readonly storedProvider: string;

  public constructor(
    githubRepositoryId: number,
    expectedProvider: "github" | "gitlab",
    storedProvider: string,
  ) {
    super(`Forge id ${githubRepositoryId} is registered as provider '${storedProvider}', not '${expectedProvider}'.`);
    this.githubRepositoryId = githubRepositoryId;
    this.expectedProvider = expectedProvider;
    this.storedProvider = storedProvider;
    this.name = "RepositoryProviderConflictError";
  }
}
