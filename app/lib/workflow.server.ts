/**
 * Workflow Server — Volume status transitions + activity log
 *
 * This module deals with the server-side workflow helpers for
 * cataloguing. Two responsibilities:
 *
 *   - `transitionVolumeStatus` validates a status change against the
 *     role-aware state machine in `./workflow`, then writes the new
 *     status on the volumes row AND a matching `status_changed` row
 *     in `activity_log`. Both writes must land together — see the
 *     atomicity contract below.
 *   - `logActivity` is the general-purpose append-an-activity-row
 *     helper used by many callers throughout the app for events
 *     that do NOT need to land in lockstep with another write
 *     (login, volume_opened, comment_added, etc.).
 *
 * ## Atomicity contract
 *
 * `transitionVolumeStatus` composes the volumes UPDATE and the
 * activity_log INSERT into a single `db.batch([...])`. D1 batches are
 * SQL transactions — either every statement commits or none of them
 * do (the entire sequence rolls back on any statement's failure).
 * This closes the Apr 24 forensic case in which volume
 * `5636e0b6-1e46-4aa4-975b-7c2f62dd7b3c` ended up with
 * `status=in_progress` AND an `activity_log` row saying it had
 * transitioned `in_progress -> unstarted`: one statement landed and
 * the other did not, leaving silent drift behind.
 *
 * The canonical atomicity precedent lives in
 * `app/lib/audit.server.ts` (the `withAuditLog` wrapper) — see that
 * file's narrative header for the full discussion of D1 batch
 * semantics, FK ordering, and why audit rows go last in operator
 * actions. For volume-status transitions the FK ordering is trivial
 * (the volumes row already exists; the activity_log row's
 * `volume_id` FK resolves immediately), so either statement order
 * works.
 *
 * Drizzle accepts un-awaited query builders inside `db.batch([...])`.
 * The activity-log INSERT is inlined here rather than going through
 * `logActivity` because `logActivity` `await`s its insert, which is
 * incompatible with batch composition. Other callers of `logActivity`
 * (login, volume_opened, comment_*, qc_flag_*, etc.) keep using the
 * un-batched helper — those events do not need to be atomic with any
 * other write.
 *
 * ## Reconciliation
 *
 * Pre-existing drift from before this fix is NOT auto-repaired by
 * this code path. The forensic detector lives in
 * `scripts/reconcile-volume-status.ts` (read-only); the report of the
 * one known case from Apr 24 is held by the maintainer. Repair of
 * that case is a separate operator-gated step outside this code
 * path.
 *
 * @version v0.12.0
 */

import { eq, sql } from "drizzle-orm";
import { composeBatchGuard, isBatchGuardError } from "./batch-guard.server";
import { openTasksOnVolumeSql } from "./tasks/subject-guard.server";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { volumes, activityLog, projects } from "../db/schema";
import {
  canTransition,
  type VolumeStatus,
  type WorkflowRole,
} from "./workflow";

export type ActivityEvent =
  | "login"
  | "volume_opened"
  | "status_changed"
  | "review_submitted"
  | "assignment_changed"
  | "description_status_changed"
  | "description_assignment_changed"
  | "resegmentation_flagged"
  | "comment_added"
  | "comment_edited"
  | "comment_deleted"
  | "comment_resolved"
  | "comment_unresolved"
  | "comment_region_moved"
  | "qc_flag_raised"
  | "qc_flag_resolved";

/**
 * Transition a volume's status after validating the transition is allowed.
 * Logs the status change as an activity event in the same atomic batch
 * as the status UPDATE (see file narrative header).
 *
 * Accepts one role or the caller's full set of held roles. The
 * TRANSITIONS table is role-partitioned (reviewer's map contains none
 * of the cataloguer moves), so a member holding several roles is
 * allowed a move if ANY held role permits it — collapsing to a single
 * "highest" role would strip cataloguer-stage transitions from a
 * reviewer+cataloguer member.
 *
 * @throws Response(400) if the transition is not valid for any given role
 * @throws Response(404) if the volume does not exist
 * @throws Response(409) `volume_has_open_tasks` while the volume or one
 *   of its entries has an open task (checked in the batch)
 * @throws on D1 batch failure (caller emits 5xx); either both writes
 *   committed or neither did
 */
export async function transitionVolumeStatus(
  db: DrizzleD1Database<any>,
  volumeId: string,
  targetStatus: VolumeStatus,
  userId: string,
  role: WorkflowRole | readonly WorkflowRole[],
  projectId: string,
  comment?: string
): Promise<void> {
  const roles = Array.isArray(role) ? role : [role];

  // Fetch current volume status. tenantId is read here too so the
  // activity_log row inherits the volume's tenant explicitly (the schema
  // has no default).
  const [volume] = await db
    .select({
      status: volumes.status,
      tenantId: volumes.tenantId,
    })
    .from(volumes)
    .where(eq(volumes.id, volumeId))
    .limit(1)
    .all();

  if (!volume) {
    throw new Response("Volume not found", { status: 404 });
  }

  const currentStatus = volume.status as VolumeStatus;

  if (!roles.some((r) => canTransition(currentStatus, targetStatus, r))) {
    throw new Response(
      `Invalid transition from ${currentStatus} to ${targetStatus} for role ${roles.join(", ")}`,
      { status: 400 }
    );
  }

  const now = Date.now();

  const updateData = { status: targetStatus, updatedAt: now };
  const OPEN_TASKS = "volume_has_open_tasks";

  // Atomic with activity_log insert; see audit.server.ts for
  // the full atomicity contract. Drizzle accepts un-awaited query
  // builders as batch items; D1 serialises the two statements into
  // one all-or-nothing transaction.
  // A direct move is an override for a volume no task is moving: it is
  // refused, in its own batch, while the volume or one of its entries
  // has an open task.
  try {
    await db.batch([
      composeBatchGuard(db, sql`NOT ${openTasksOnVolumeSql(volume.tenantId, volumeId)}`, OPEN_TASKS),
      db.update(volumes).set(updateData).where(eq(volumes.id, volumeId)),
      db.insert(activityLog).values({
        id: crypto.randomUUID(),
        tenantId: volume.tenantId,
        userId,
        event: "status_changed",
        // The project the transition was made through; a volume can be
        // held by several.
        projectId,
        volumeId,
        detail: JSON.stringify({
          from: currentStatus,
          to: targetStatus,
          comment: comment ?? null,
        }),
        createdAt: now,
      }),
    ]);
  } catch (err) {
    if (isBatchGuardError(err, OPEN_TASKS)) throw new Response(OPEN_TASKS, { status: 409 });
    throw err;
  }
}

/**
 * The `activity_log` insert for one event, as a statement for a caller's
 * batch, so the row lands with the write it records. The caller supplies
 * the tenant (the row has no default).
 */
export function composeActivity(
  db: DrizzleD1Database<any>,
  row: {
    tenantId: string;
    userId: string;
    event: ActivityEvent;
    projectId?: string | null;
    volumeId?: string | null;
    detail?: Record<string, unknown> | null;
    now: number;
  },
) {
  return db.insert(activityLog).values({
    id: crypto.randomUUID(),
    tenantId: row.tenantId,
    userId: row.userId,
    event: row.event,
    projectId: row.projectId ?? null,
    volumeId: row.volumeId ?? null,
    detail: row.detail ? JSON.stringify(row.detail) : null,
    createdAt: row.now,
  });
}

/** The same row, written only when the statement just before it in the batch changed a row. */
export function composeActivityIfMoved(db: DrizzleD1Database<any>, row: Parameters<typeof composeActivity>[1]) {
  return db.insert(activityLog).select(
    sql`SELECT ${crypto.randomUUID()}, ${row.tenantId}, ${row.userId}, ${row.projectId ?? null}, ${row.volumeId ?? null}, ${row.event}, ${row.detail ? JSON.stringify(row.detail) : null}, ${row.now} WHERE changes() > 0`,
  );
}

/**
 * Insert an activity log entry.
 *
 * Used for events that do NOT need to be atomic with another write
 * (login, volume_opened, comment_*, qc_flag_*, assignment_changed,
 * etc.). For status_changed events that must land in lockstep with
 * a volumes UPDATE, see `transitionVolumeStatus` above which composes
 * its own batch directly rather than going through this helper.
 */
export async function logActivity(
  db: DrizzleD1Database<any>,
  userId: string,
  event: ActivityEvent,
  options: {
    projectId?: string;
    volumeId?: string;
    detail?: string;
  } = {}
): Promise<void> {
  // An activity row inherits its tenant from the volume or project the
  // event concerns (its natural parent). Resolve it so tenant_id is set
  // explicitly -- the schema has no default. Prefer the volume (the more
  // specific parent); fall back to the project. One of the two must be a
  // real row, otherwise the tenant is unknowable and the write is a bug.
  let tenantId: string | undefined;
  if (options.volumeId) {
    const v = await db
      .select({ tenantId: volumes.tenantId })
      .from(volumes)
      .where(eq(volumes.id, options.volumeId))
      .get();
    tenantId = v?.tenantId;
  } else if (options.projectId) {
    const p = await db
      .select({ tenantId: projects.tenantId })
      .from(projects)
      .where(eq(projects.id, options.projectId))
      .get();
    tenantId = p?.tenantId;
  }
  if (!tenantId) {
    throw new Error(
      "logActivity: cannot resolve tenant — supply a known volumeId or projectId",
    );
  }

  await db.insert(activityLog).values({
    id: crypto.randomUUID(),
    tenantId,
    userId,
    event,
    projectId: options.projectId ?? null,
    volumeId: options.volumeId ?? null,
    detail: options.detail ?? null,
    createdAt: Date.now(),
  });
}

// @version v0.12.0
