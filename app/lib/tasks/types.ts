/**
 * Task envelope — constants and types
 *
 * This module deals with the fixed vocabulary of the task envelope: the
 * states every task moves through, whatever its kind; who or what can
 * file a task; the outcomes of a review; the records a task covers and
 * the access it gives on each; the events the task log records; the
 * modules a kind of task belongs to; and the three standings a person
 * can hold. It imports nothing from the server, so screens can read it.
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
 * Task ids are UUIDs in the same space as `pending_decisions.id`. When
 * the decisions queue moves to tasks, each task takes the id of the
 * decision it replaces, so the `changelog.decision_id` rows already
 * written resolve to the task without any change to `changelog`, which
 * cannot be updated.
 *
 * `TaskJournal` is what a journal row a task causes carries: the task,
 * the doer as `user_id`, and the approver as `reviewed_by`, NULL when
 * review was waived. It is declared here so the journal composers can
 * use it without importing the kind contract.
 *
 * @version v0.10.0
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

/** A kind's name is `<module>.<name>`; the module is its prefix. */
export const TASK_MODULES = ["cataloguing", "records", "authorities", "capture"] as const;
export type TaskModule = (typeof TASK_MODULES)[number];

export const STANDINGS = ["volunteer", "cataloguer", "reviewer"] as const;
export type Standing = (typeof STANDINGS)[number];

/** userId: the doer. reviewedBy: the approver, or null when review was waived. */
export interface TaskJournal {
  taskId: string;
  userId: string;
  reviewedBy: string | null;
  now: number;
}

// @version v0.10.0
