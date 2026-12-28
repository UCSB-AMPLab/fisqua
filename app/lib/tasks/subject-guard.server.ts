/**
 * Task envelope — the guard after a subject's move
 *
 * This module deals with the one statement a kind's hook puts right
 * after it updates its subject: `composeSubjectMoved` stops the batch
 * when that update changed no row (`changes()` is zero), so the task
 * never moves while its subject stays where it was. The envelope reads
 * the stop as the refusal `subject_state` (`SUBJECT_UNCHANGED` is the
 * guard's code). `openTasksOnVolumeSql` asks, as SQL a batch guard can
 * repeat at write time, whether a volume or one of its entries has an
 * open task. Both live apart from the envelope so the kinds and the
 * workflow helpers, which the registry loads, need not import it.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { sql, type SQL } from "drizzle-orm";
import { composeBatchGuard } from "../batch-guard.server";
import { DESCRIPTION_KIND, OPEN_TASK_STATES, PROMOTION_KIND, SEGMENTATION_KIND } from "./types";

export const SUBJECT_UNCHANGED = "subject_unchanged";
export const TASK_NOT_HELD = "task_not_held";

/**
 * The guard a save puts first in its batch when the person's access to
 * the subject comes from a task: the batch stops (`TASK_NOT_HELD`)
 * unless, when it runs, the task is still theirs in a state that lets
 * them change it — held by them as its doer (`edit`), or in review and
 * theirs to review (`review`) — and has not moved at all since the
 * check (its `write_id` is the one read). A release, a reassignment, a
 * submission, or any move that came back to an editable state between
 * the access check and the save makes the save write nothing.
 */
export function composeTaskHeld(
  db: DrizzleD1Database<any>,
  task: { id: string; writeId: string },
  userId: string,
  level: "edit" | "review",
): BatchItem<"sqlite"> {
  const holds =
    level === "edit"
      ? sql`assignee_id = ${userId} AND state IN ('assigned', 'in_progress', 'sent_back')`
      : sql`state = 'in_review' AND assignee_id <> ${userId} AND (reviewer_id = ${userId} OR reviewer_id IS NULL)`;
  return composeBatchGuard(db, sql`EXISTS (SELECT 1 FROM tasks WHERE id = ${task.id} AND write_id = ${task.writeId} AND ${holds})`, TASK_NOT_HELD);
}

export function composeSubjectMoved(db: DrizzleD1Database<any>): BatchItem<"sqlite"> {
  return composeBatchGuard(db, sql`changes() > 0`, SUBJECT_UNCHANGED);
}

/**
 * Whether the volume, or any of its entries, has an open task: a
 * segmentation or description creation task on the volume, or a
 * description task on an entry.
 * As SQL, so a batch guard can ask it again at write time.
 */
export function openTasksOnVolumeSql(tenantId: string, volumeId: string): SQL {
  const open = sql.join(OPEN_TASK_STATES.map((st) => sql`${st}`), sql`, `);
  return sql`EXISTS (SELECT 1 FROM tasks t WHERE t.tenant_id = ${tenantId} AND t.state IN (${open}) AND (
    (t.kind = ${SEGMENTATION_KIND} AND t.subject_type = 'volume' AND t.subject_id = ${volumeId})
    OR (t.kind = ${DESCRIPTION_KIND} AND t.subject_type = 'entry' AND t.subject_id IN (SELECT e.id FROM entries e WHERE e.tenant_id = ${tenantId} AND e.volume_id = ${volumeId}))
    OR (t.kind = ${PROMOTION_KIND} AND t.subject_type = 'volume' AND t.subject_id = ${volumeId})))`;
}

// @version v0.12.0
