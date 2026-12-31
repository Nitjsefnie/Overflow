export function listingRule(openingLabels: readonly string[]): string {
  return `an issue is listed once you, its sponsor, apply one of the opening labels (${openingLabels.join(", ")}) to it, `
    + "no later than 15 minutes after its first assignment";
}

export const OPENING_LABEL_RULE =
  "An opening label counts only when the sponsor puts it on the issue, no later than 15 minutes after the issue's first assignment.";
