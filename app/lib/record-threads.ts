/**
 * Record Threads — what a comment thread on a record carries
 *
 * This module deals with the shape of a thread as the Comments page of a
 * description, a repository, an entity or a place shows it. The reads
 * and writes live in `./record-threads.server.ts`; the shape lives here,
 * apart from them, so the page can import it without reaching a server
 * module.
 *
 * A thread is a first comment and its replies, oldest first, and has the
 * first comment's id. It is open until someone resolves it. `workspace`
 * is the name of the workspace it was started in, given only to a reader
 * from another one: a federation's steward.
 *
 * `OpenThreadRow` is one row of the list of open threads (`/comentarios`),
 * with the words the thread opens with.
 *
 * @version v0.12.0
 */
import type { ThreadComment } from "../components/admin/decision-comment";
import type { HistoryRecordType } from "./record-history";
import type { TaskState } from "./tasks/types";

/** The most characters of a comment. */
export const COMMENT_MAX = 2000;

export interface RecordThread {
  id: string;
  workspace: string | null;
  /** Who resolved it and when (Unix ms); null while it is open. */
  resolved: { by: string | null; at: number } | null;
  /** When its last comment was written (Unix ms). */
  lastAt: number;
  /** The reader may delete anyone's comment in it: an admin of the area, in the thread's workspace. */
  moderated: boolean;
  /** The last task made from the thread, or null. Its `href` is null when the task is of another workspace. */
  task: { open: boolean; state: TaskState; href: string | null } | null;
  comments: ThreadComment[];
}

/** Whether the reader is offered to turn the thread into a task: an admin of the area, for an open thread of theirs with no open task. */
export const mayTurnIntoTask = (thread: Pick<RecordThread, "moderated" | "resolved" | "task">): boolean => thread.moderated && thread.resolved === null && !thread.task?.open;

/** Why an act on the Comments page was not done. */
export type ThreadRefusal = "length" | "gone" | "forbidden" | "in_task" | "not_made" | "access_changed";

export interface OpenThreadRow {
  id: string;
  type: HistoryRecordType;
  name: string;
  code: string | null;
  href: string;
  opening: string;
  author: string | null;
  workspace: string | null;
  replies: number;
  lastAt: number;
}

// @version v0.12.0
