/**
 * Task envelope — assigning a subject's work from the cataloguing screens
 *
 * This module deals with what the assignment pickers do now that a
 * volume's segmentation and an entry's description are tasks. A lead
 * (or a workspace admin, or the cataloguing area's admin) picks a
 * person for a subject, and:
 *
 *   - with no open task on the subject, the task is filed and given to
 *     the person in one batch (`fileTask` with an assignee, origin
 *     `person`); nothing files a task without someone to do it;
 *   - with an open task, it is given to the person (`assignTask`);
 *     picking the person who already holds it changes nothing;
 *   - clearing the pick releases an assigned or started task to the
 *     project's backlog (`releaseTask`).
 *
 * The reviewer picker names or clears the open task's reviewer
 * (`setReviewer`); a subject with no task yet has no reviewer to name
 * (`no_task`).
 *
 * The person given the work, and the reviewer named, must belong to a
 * project that holds the subject's volume (`not_member` otherwise), since its screens admit members only, and
 * still does as the work is given (`person_access_changed` otherwise), and
 * needs a standing in the workspace (`no_standing` otherwise), which decides whether a volunteer may be
 * given the kind. Every change writes the activity row the screens
 * already show (`assignment_changed` for a volume,
 * `description_assignment_changed` for an entry), in the move's batch.
 * The envelope's rules decide who may assign (`mayAssign`); its
 * refusals come back unchanged. `activityRow` composes that row for
 * other callers that file or give work (a project's backlog).
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { entries } from "../../db/schema";
import { composeMembersHeld, isMemberForVolume } from "./subject-holders.server";
import { and, eq } from "drizzle-orm";
import { loadEffectiveStandings } from "../standings";
import { composeActivity } from "../workflow.server";
import type { TaskActor } from "./contract";
import { assignTask, fileTask, releaseTask, setReviewer, type EnvelopeContext, type TaskRefusal } from "./envelope.server";
import { DESCRIPTION_KIND } from "./kinds/description.server";
import { SEGMENTATION_KIND } from "./kinds/segmentation.server";
import { openTaskFor } from "./subject-task.server";

export type AssignRefusal = TaskRefusal | "no_standing" | "no_task" | "not_member";
export type AssignOutcome = { ok: true } | { ok: false; reason: AssignRefusal };

type Kind = typeof SEGMENTATION_KIND | typeof DESCRIPTION_KIND;

interface Target {
  kind: Kind;
  projectId: string;
  /** A volume for segmentation, an entry for description. */
  subjectId: string;
}

const subjectOf = (t: Target) => ({ type: t.kind === SEGMENTATION_KIND ? "volume" : "entry", id: t.subjectId });

/**
 * The activity row of an assignment change, in the shape the screens
 * read, as a one-statement list: a query builder is thenable, so an
 * async function must not return one bare or awaiting it would run it.
 */
export async function activityRow(
  db: DrizzleD1Database<any>,
  c: EnvelopeContext & { actor: TaskActor },
  t: Target,
  detail: Record<string, unknown>,
) {
  if (t.kind === SEGMENTATION_KIND) {
    return [composeActivity(db, {
      tenantId: c.tenant.id,
      userId: c.actor.userId,
      event: "assignment_changed",
      projectId: t.projectId,
      volumeId: t.subjectId,
      detail,
      now: c.now,
    })];
  }
  const entry = await db.select({ volumeId: entries.volumeId }).from(entries).where(eq(entries.id, t.subjectId)).get();
  return [composeActivity(db, {
    tenantId: c.tenant.id,
    userId: c.actor.userId,
    event: "description_assignment_changed",
    projectId: t.projectId,
    volumeId: entry?.volumeId ?? null,
    detail: { entryId: t.subjectId, ...detail },
    now: c.now,
  })];
}

/** The volume a target's subject is on: the volume itself, or the entry's volume. */
async function volumeOf(c: EnvelopeContext, t: Target): Promise<string | null> {
  if (t.kind === SEGMENTATION_KIND) return t.subjectId;
  const e = await c.db.select({ volumeId: entries.volumeId }).from(entries).where(and(eq(entries.id, t.subjectId), eq(entries.tenantId, c.tenant.id))).get();
  return e?.volumeId ?? null;
}

/**
 * The guards that the people named still belong to a project that holds
 * the target's volume (`isMemberForVolume`), or null when one does not.
 */
async function membersOf(c: EnvelopeContext, t: Target, people: readonly (string | null | undefined)[]) {
  const volumeId = await volumeOf(c, t);
  if (volumeId === null) return null;
  for (const id of people) if (id && !(await isMemberForVolume(c.db, c.tenant.id, volumeId, id))) return null;
  return composeMembersHeld(c.db, c.tenant.id, { volumeId }, people);
}

/** Gives the subject's work to `assigneeId`, or releases it when null (module header). */
export async function assignSubject(
  c: EnvelopeContext & { actor: TaskActor },
  t: Target & { assigneeId: string | null; reviewerId?: string | null },
): Promise<AssignOutcome> {
  const subject = subjectOf(t);
  const open = await openTaskFor(c.db, c.tenant.id, t.kind, subject);
  const roleKey = t.kind === SEGMENTATION_KIND ? "cataloguerId" : "describerId";

  if (t.assigneeId === null) {
    if (!open || open.assigneeId === null) return { ok: true };
    const out = await releaseTask(c, {
      taskId: open.id,
      expectedWriteId: open.writeId,
      also: await activityRow(c.db, c, t, { [roleKey]: null }),
    });
    return out.ok ? out : { ok: false, reason: out.reason };
  }

  // The subject's screens admit the members of its project, so only a
  // member may be given its work or name as its reviewer.
  const members = await membersOf(c, t, [t.assigneeId, t.reviewerId]);
  if (!members) return { ok: false, reason: "not_member" };
  const standing = (await loadEffectiveStandings(c.db, c.tenant, [t.assigneeId])).get(t.assigneeId) ?? null;
  if (standing === null) return { ok: false, reason: "no_standing" };
  const to = { userId: t.assigneeId, standing };
  const also = [...members, ...(await activityRow(c.db, c, t, { [roleKey]: t.assigneeId, reviewerId: t.reviewerId ?? null }))];

  if (!open) {
    const out = await fileTask(c, {
      kind: t.kind,
      projectId: t.projectId,
      subject,
      origin: { kind: "person" },
      assignTo: to,
      reviewerId: t.reviewerId ?? undefined,
      also,
    });
    return out.ok ? { ok: true } : { ok: false, reason: out.reason };
  }
  if (open.assigneeId === t.assigneeId && (t.reviewerId === undefined || t.reviewerId === open.reviewerId)) return { ok: true };
  const out = await assignTask(c, { taskId: open.id, to, reviewerId: t.reviewerId, expectedWriteId: open.writeId, also });
  return out.ok ? out : { ok: false, reason: out.reason };
}

/** Names or clears the reviewer of the subject's open task (module header). */
export async function setSubjectReviewer(
  c: EnvelopeContext & { actor: TaskActor },
  t: Target & { reviewerId: string | null },
): Promise<AssignOutcome> {
  const open = await openTaskFor(c.db, c.tenant.id, t.kind, subjectOf(t));
  if (!open) return { ok: false, reason: "no_task" };
  if (open.reviewerId === t.reviewerId) return { ok: true };
  const members = t.reviewerId === null ? [] : await membersOf(c, t, [t.reviewerId]);
  if (!members) return { ok: false, reason: "not_member" };
  const out = await setReviewer(c, {
    taskId: open.id,
    reviewerId: t.reviewerId,
    expectedWriteId: open.writeId,
    also: [...members, ...(await activityRow(c.db, c, t, { reviewerId: t.reviewerId }))],
  });
  return out.ok ? out : { ok: false, reason: out.reason };
}

// @version v0.12.0
