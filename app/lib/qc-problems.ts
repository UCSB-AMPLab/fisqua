/**
 * QC Problems — One Vocabulary for Capture QC and Page Flags
 *
 * This module deals with the problems a person can report about an
 * image, in capture QC and in the splitting screen's page flags. Both
 * surfaces show the same card (`QcProblemCard`) with the same problems,
 * in two groups and in this order:
 *
 *   - image quality: the codes of a capture QC rejection that the
 *     exchange contract names (blur, glare, shadow, focus, exposure,
 *     dirt, framing, obstruction), unchanged;
 *   - sequence or content: damaged, repeated, out of order, missing,
 *     blank, the page flags' codes;
 *   - and other, once, which needs a note wherever it is chosen
 *     (`noteRequired`).
 *
 * `captureOutcomeOf` says what each problem becomes in capture QC, so
 * that the scanner receives only what it understands: an image-quality
 * problem or other is a rejection for retake with that reason; repeated
 * is an exclusion; damaged, out of order and blank are approvals with
 * the problem recorded; missing is a missing-page decision on a
 * two-image opening, or a request for openings never captured (contract
 * §10.4). `problemLabelKey` names each problem's label in the capture
 * namespace (`capture:<key>`). A page flag records any problem
 * (`qc_flags.problem`) and keeps `problem_type` to the six codes it
 * holds, writing `other` for the rest (`flagProblemTypeOf`); such a flag
 * needs a note (`flagNoteRequired`).
 *
 * `decisionClass` sorts a capture QC decision into approved, rejected
 * (a missing page among them), excluded or undecided, the one
 * classification every count, filter and badge of decisions reads.
 *
 * Pure: no server imports, so both the viewer and the command line may
 * read it.
 *
 * @version v0.12.0
 */

import { CAPTURE_QC_REASONS, QC_PROBLEMS, QC_PROBLEM_TYPES, type QcProblem } from "./validation/enums";

export { QC_PROBLEMS, type QcProblem };

/** The image-quality problems: the contract's rejection reasons without `other`. */
export const IMAGE_PROBLEMS = CAPTURE_QC_REASONS.filter((r) => r !== "other") as Exclude<(typeof CAPTURE_QC_REASONS)[number], "other">[];

/** The sequence-or-content problems. */
export const SEQUENCE_PROBLEMS = ["damaged", "repeated", "out_of_order", "missing", "blank"] as const;

export type QcProblemGroup = "image" | "sequence";

/** The six codes `qc_flags.problem_type` can hold; a flag's `problem` holds any code. */
export const FLAG_PROBLEM_TYPES: readonly QcProblem[] = QC_PROBLEM_TYPES;

/** The `problem_type` a page flag stores for its problem: the code itself when it is one of the six, otherwise `other`. */
export function flagProblemTypeOf(problem: QcProblem): (typeof QC_PROBLEM_TYPES)[number] {
  return (QC_PROBLEM_TYPES as readonly string[]).includes(problem) ? (problem as (typeof QC_PROBLEM_TYPES)[number]) : "other";
}

/**
 * Whether a page flag's note is required: for other, as everywhere, and
 * for a problem stored as `other` in `problem_type`, whose CHECK needs a
 * description.
 */
export function flagNoteRequired(problem: QcProblem | null): boolean {
  return problem !== null && flagProblemTypeOf(problem) === "other";
}

export function isQcProblem(value: unknown): value is QcProblem {
  return typeof value === "string" && (QC_PROBLEMS as readonly string[]).includes(value);
}

export function groupOf(problem: QcProblem): QcProblemGroup | null {
  if ((IMAGE_PROBLEMS as readonly string[]).includes(problem)) return "image";
  if ((SEQUENCE_PROBLEMS as readonly string[]).includes(problem)) return "sequence";
  return null;
}

/** A note is required for `other`, and optional for every other problem. */
export function noteRequired(problem: QcProblem | null): boolean {
  return problem === "other";
}

/** What a problem becomes in capture QC (module header). */
export type CaptureOutcome =
  | { kind: "reject"; reason: (typeof CAPTURE_QC_REASONS)[number] }
  | { kind: "exclude" }
  | { kind: "approve" }
  | { kind: "missing" };

export function captureOutcomeOf(problem: QcProblem): CaptureOutcome {
  if (problem === "other" || groupOf(problem) === "image") {
    return { kind: "reject", reason: problem as (typeof CAPTURE_QC_REASONS)[number] };
  }
  if (problem === "repeated") return { kind: "exclude" };
  if (problem === "missing") return { kind: "missing" };
  return { kind: "approve" };
}

const LABEL_KEYS: Record<QcProblem, string> = {
  blur: "blur",
  glare: "glare",
  shadow: "shadow",
  focus: "focus",
  exposure: "exposure",
  dirt: "dirt",
  framing: "framing",
  obstruction: "obstruction",
  damaged: "damaged",
  repeated: "repeated",
  out_of_order: "outOfOrder",
  missing: "missing",
  blank: "blank",
  other: "other",
};

/** The problem's label key in the capture namespace. */
export function problemLabelKey(problem: QcProblem): string {
  return LABEL_KEYS[problem];
}

/** The four classes a capture QC decision counts in. */
export type DecisionClass = "approved" | "rejected" | "excluded" | "undecided";

/**
 * The class of a capture QC decision: a missing page asks the scanner
 * for a retake, so it counts, filters and shows as a rejection wherever
 * decisions are counted (the viewer, the review's summary, Retakes, the
 * set's `rejected_count`); no decision is undecided.
 */
export function decisionClass(decision: string | null | undefined): DecisionClass {
  if (decision === "approved") return "approved";
  if (decision === "rejected" || decision === "missing_page") return "rejected";
  if (decision === "excluded") return "excluded";
  return "undecided";
}

// @version v0.12.0
