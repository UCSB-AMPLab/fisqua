/**
 * Capture — What Meets a Retake Request
 *
 * This module deals with the kind of a retake request, which follows the
 * problem its page flag names: a missing page is met by inserting one, a
 * repeated or blank page or one out of order by nothing a scanner can
 * do, and every other problem by a new image in the page's place. The
 * Retakes screen, the actions behind it and the command line all ask it.
 *
 * @version v0.12.0
 */
import type { QcProblem } from "../qc-problems";
import type { RETAKE_REQUEST_KINDS } from "../validation/enums";

/** Problems no new image can fix. */
const NOT_RETAKABLE: readonly QcProblem[] = ["repeated", "out_of_order", "blank"];

/** What meets a problem; null when a retake cannot. */
export function retakeKindOf(problem: QcProblem): (typeof RETAKE_REQUEST_KINDS)[number] | null {
  if (NOT_RETAKABLE.includes(problem)) return null;
  return problem === "missing" ? "insert" : "replace";
}

// @version v0.12.0
