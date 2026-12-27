/*
 * NO_EVIDENCE_FOUND: a text match found no workflow reacting to issue comments
 * and referencing assignment or a released claim action SHA, not proof that no
 * claim path exists. Released SHAs are resolved per registration from v* tags.
 * EVIDENCE_FOUND means only that a workflow has both signals, not that it assigns
 * the commenter. It deliberately causes no warning: a wrong EVIDENCE_FOUND
 * leaves the sponsor where they were before this check, while a wrong
 * NO_EVIDENCE_FOUND warns about a fix they may already have.
 *
 * REST deletion exclusion applies per command segment, after joining shell
 * continuations. Segment splitting on &&, ||, ;, | and & is approximate,
 * including within quotes. A separator inside a quoted endpoint expression
 * splits a real assignment and yields NO_EVIDENCE_FOUND: the warning direction,
 * rather than a silent pass. Closing this limit would require splitting only
 * on separators outside quotes and expansions — quote-aware parsing, which
 * this module deliberately does not do.
 *
 * Interpreting shell, conditional job gating and GitHub Actions expressions is
 * out of scope; the result names make that omission explicit. Known textual
 * limits yielding EVIDENCE_FOUND include read-only GETs, commented-out commands,
 * jobs gated on ${{ false }}, POSTs assigning a fixed login, quoted
 * assignees&disabled or assignees;disabled suffixes, and "assignees"/disabled
 * path concatenation. None guarantees runtime assignment of the commenter.
 */
import { parseDocument } from "yaml";

export type ClaimPathEvidence = { path: string; content: string };
export type ClaimPathAssessment = "EVIDENCE_FOUND" | "NO_EVIDENCE_FOUND";
export type ClaimPathVerdict = ClaimPathAssessment | "NOT_CHECKED";

// PATCHing an issue with an assignees body is deliberately not evidence: matching
// a bare issue URL and a nearby field would admit too many false positives.
// Shell expansions after assignees deliberately yield NO_EVIDENCE_FOUND, even when empty.
const assigneesCollection = /(?<![\w.~%+:=$-])issues\/[^/\r\n]+\/assignees(?=$|[\s"'`;&|)<>?#\\])/;
const additiveCall = /\baddAssigneesToAssignable\b|\bissues\s*\.\s*addAssignees\b/;
// Only lowercase `-o` takes the `X` as its argument; `-OX DELETE` still deletes.
// `o` is left out of the first run so `-ooo…` cannot backtrack quadratically.
const curlOutputNamedX = /(?<![\w-])-[A-Za-np-z]*o[A-Za-z]*X\s*["']?[Dd][Ee][Ll][Ee][Tt][Ee]\b/g;
const deletion = /(?<![\w-])(?:-[A-Za-z]*X\s*|--method(?:\s+|=)|--request(?:\s+|=))["']?DELETE\b|\bremoveAssignees(?:FromAssignable)?\b|\bmethod\s*:\s*["']?DELETE\b/i;
const deletesAssignees = (segment: string) => deletion.test(segment.replace(curlOutputNamedX, " "));
// Only the exact shared action name and a SHA in the registration's release
// set qualify. Tag and branch refs never enter that set.
const claimActionPrefix = "Nitjsefnie-Actions/claim@";

export function assessClaimPath(
  workflows: readonly ClaimPathEvidence[],
  releasedClaimShas: ReadonlySet<string>,
): ClaimPathAssessment {
  for (const { content } of workflows) {
    let document: unknown;
    try {
      // Maps preserve the boolean key produced by bare `on` in YAML 1.1.
      // parse() forwards every doc warning to process.emitWarning, and those
      // messages embed decoded contributor bytes. parseDocument captures them
      // in doc.warnings; they are deliberately not emitted and not logged —
      // nothing in them is actionable to the server operator, so nothing needs
      // encoding. A file with parse errors skips to the next workflow; that
      // error message embeds raw decoded bytes too and is likewise never logged.
      // mapAsMap is a toJS-time option on yaml 2.9.1's types (parse() forwards
      // it there); apply it to toJS alone.
      const doc = parseDocument(content);
      if (doc.errors.length > 0) {
        continue;
      }
      document = doc.toJS({ mapAsMap: true });
    } catch {
      continue;
    }

    if (!(document instanceof Map)) {
      continue;
    }

    const trigger: unknown = document.get("on") ?? document.get(true);
    const reactsToComments = trigger === "issue_comment"
      || (Array.isArray(trigger) && trigger.includes("issue_comment"))
      || (trigger instanceof Map && trigger.has("issue_comment"));

    const jobs: unknown = document.get("jobs");
    const usesReleasedClaimAction = jobs instanceof Map && [...jobs.values()].some((job: unknown) => {
      const steps: unknown = job instanceof Map ? job.get("steps") : undefined;
      return Array.isArray(steps) && steps.some((step: unknown) => {
        const uses: unknown = step instanceof Map ? step.get("uses") : undefined;
        return typeof uses === "string" && uses.startsWith(claimActionPrefix)
          && releasedClaimShas.has(uses.slice(claimActionPrefix.length));
      });
    });

    // Join shell continuations before splitting commands for the REST deletion scan.
    // Deletion tokens exclude even comments or repository names within a segment;
    // additive calls stay independent.
    const referencesAssignment = additiveCall.test(content) || content.replace(/\\\r?\n/g, "").split(/\r?\n/).some(
      (line) => line.split(/&&|\|\||[;|&]/).some((segment) => assigneesCollection.test(segment) && !deletesAssignees(segment)),
    );
    if (reactsToComments && (usesReleasedClaimAction || referencesAssignment)) {
      return "EVIDENCE_FOUND";
    }
  }

  return "NO_EVIDENCE_FOUND";
}
