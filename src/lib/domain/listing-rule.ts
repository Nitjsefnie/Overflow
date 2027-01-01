export function listingRule(openingLabels: readonly string[]): string {
  return `an issue is listed once you, its sponsor, apply one of the opening labels (${openingLabels.join(", ")}) to it, `
    + "no later than 15 minutes after its first assignment";
}

export const DONE_WHEN_RULE =
  "Say what finishes the issue: before anybody is assigned, write a comment on it that begins with \"Done when\", for example "
  + "\"Done when `pnpm test` passes and the page shows the new column.\" Do not edit it afterwards. The board shows it to contributors.";

export const NO_PRICE_RULE =
  "Only an issue with an opening label that counts has a price. Work on any other issue earns no credits.";

export const OPENING_LABEL_RULE =
  "An opening label counts only when the sponsor puts it on the issue, no later than 15 minutes after the issue's first assignment.";
