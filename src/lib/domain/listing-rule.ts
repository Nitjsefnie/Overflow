export function listingRule(openingLabels: readonly string[]): string {
  return `an issue is listed once you, its sponsor, apply one of the opening labels (${openingLabels.join(", ")}) to it, `
    + "no later than 15 minutes after its first assignment";
}
