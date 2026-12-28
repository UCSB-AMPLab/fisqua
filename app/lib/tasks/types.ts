/**
 * Task envelope — constants and types
 *
 * This module deals with the fixed vocabulary of the task envelope: the
 * states every task moves through, whatever its kind; who or what can
 * file a task; the outcomes of a review; the records a task covers and
 * the access it gives on each; the events the task log records; the
 * modules a kind of task belongs to; and the three standings a person
 * can hold (re-exported from `validation/enums.ts`). It imports nothing
 * from the server, so screens can read it.
 *
 * The state set is the same for every kind. A kind never adds a state,
 * and a task never holds its subject's own state: a volume keeps its
 * segmentation state, an entry its description state, in their own
 * tables.
 *
 *   - `OPEN_TASK_STATES` is every state but `done` and `withdrawn`; a
 *     closed task cannot change (migration 0140's trigger).
 *   - `HELD_TASK_STATES` are the states in which the doer is working on
 *     the task, and so has its records to work on.
 *
 * `SEGMENTATION_KIND` and `DESCRIPTION_KIND` name the cataloguing
 * module's two kinds, and `CAPTURE_QC_KIND` and `PAGE_CHECK_KIND` the capture module's, so
 * modules that read their tasks need not import the contracts.
 *
 * Task ids are UUIDs in the same space as `pending_decisions.id`: each
 * row of that table became a task with the row's id (migration 0171), so
 * the `changelog.decision_id` rows written for it name the task, and an
 * old address of a decision leads to it.
 *
 * `TaskJournal` is what a journal row a task causes carries: the task,
 * the doer as `user_id`, and the approver as `reviewed_by`, NULL when
 * review was waived. It is declared here so the journal composers can
 * use it without importing the kind contract.
 *
 * @version v0.12.0
 */

export const TASK_STATES = ["backlog", "assigned", "in_progress", "in_review", "sent_back", "done", "withdrawn"] as const;
export type TaskState = (typeof TASK_STATES)[number];

export const OPEN_TASK_STATES = ["backlog", "assigned", "in_progress", "in_review", "sent_back"] as const satisfies readonly TaskState[];
export const HELD_TASK_STATES = ["assigned", "in_progress", "sent_back"] as const satisfies readonly TaskState[];

/** Who or what filed a task. A send-back is not an origin: it returns the same task. */
export const TASK_ORIGIN_KINDS = ["person", "program", "member_proposal", "thread"] as const;
export type TaskOriginKind = (typeof TASK_ORIGIN_KINDS)[number];

export const TASK_REVIEW_OUTCOMES = ["approved", "edited", "sent_back"] as const;
export type TaskReviewOutcome = (typeof TASK_REVIEW_OUTCOMES)[number];

/** "A steward of the federation" reviews. */
export const TASK_REVIEWER_POOLS = ["federation_stewards"] as const;
export type TaskReviewerPool = (typeof TASK_REVIEWER_POOLS)[number];

export const TASK_RECORD_ACCESS = ["work", "read"] as const;
export type TaskRecordAccess = (typeof TASK_RECORD_ACCESS)[number];

export const TASK_EVENTS = [
  "filed",
  "assigned",
  "released",
  "started",
  "submitted",
  "approved",
  "edited",
  "sent_back",
  "withdrawn",
  "reviewer_set",
] as const;
export type TaskEvent = (typeof TASK_EVENTS)[number];

/** The cataloguing module's kinds, by name (their contracts are in `./kinds/`). */
export const SEGMENTATION_KIND = "cataloguing.segmentation";
export const DESCRIPTION_KIND = "cataloguing.description";
/** Creating descriptions from a volume's approved entries ("Description creation" in the interface). */
export const PROMOTION_KIND = "cataloguing.promotion";

/** Capture QC of one delivery of a volume (`./kinds/capture-qc.server.ts`). */
export const CAPTURE_QC_KIND = "capture.qc";
/** The page check of a processed volume (`./kinds/page-check.server.ts`). */
export const PAGE_CHECK_KIND = "capture.page-check";

/** A kind's name is `<module>.<name>`; the module is its prefix. */
export const TASK_MODULES = ["cataloguing", "records", "authorities", "capture"] as const;
export type TaskModule = (typeof TASK_MODULES)[number];

// A person's standing lives with the other shared enums; re-exported
// here, where the task kinds read it.
export { STANDINGS, type Standing } from "../validation/enums";

/** userId: the doer. reviewedBy: the approver, or null when review was waived. */
export interface TaskJournal {
  taskId: string;
  userId: string;
  reviewedBy: string | null;
  now: number;
}

// @version v0.12.0
