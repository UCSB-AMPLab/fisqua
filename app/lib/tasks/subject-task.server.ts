/**
 * Task envelope — reading the tasks on subjects and people
 *
 * This module deals with the reads the cataloguing screens need from
 * tasks, now that a volume's or an entry's assignment and review live
 * on its task:
 *
 *   - `openTaskFor` is the open task of a kind on one subject (a kind
 *     with one open task per subject has at most one), or NULL.
 *   - `openTasksFor` is the same for many subjects at once, by subject
 *     id, read in chunks so no query binds too many values.
 *   - `currentTasksFor` is, for many subjects, the task that stands for
 *     each one's work: the open one, else the latest done one, so a
 *     screen still shows who did an approved volume. `currentTasksQuery`
 *     is one such read, unsent, for a caller's batch, and `keepCurrent`
 *     reduces its rows the same way. The latest done task is the one
 *     closed last, and of two closed at the same time the one with the
 *     greater id (`isLaterDone`; `laterDoneSql` states the same rule in
 *     SQL, for readers that decide it in a query).
 *   - `withdrawnTaskFor` is the first withdrawn task on one subject, for
 *     an old address that no open or done task answers.
 *   - `tasksOf` lists the tasks in the tenant that a person does or
 *     reviews, narrowed by kind, state and project.
 *   - `subjectIdsOf` is the same as a subquery of subject ids, and
 *     `personTasksBySubject` keys a person's tasks of a kind by
 *     subject (open first, else latest done), for the dashboards.
 *   - `reviewableBy` lists the tasks in review that the actor may
 *     review (`mayReview`): those naming them as reviewer and those
 *     with no named reviewer, which a Reviewer or steward may claim, and
 *     a Lead in the projects they lead, in volumes held by a project
 *     they belong to (all of them for a workspace admin); and, in any
 *     project, the work of a kind that lets them review it whoever is
 *     named (`mayReviewKind`), and the unnamed work on descriptions,
 *     people and places that they could approve (`mayApplyHeld`).
 *   - `lastSendBackNote` (and `sendBackNotes`, for many tasks) is the note of the task's latest send-back,
 *     which the screens show the doer in place of a stored review
 *     comment.
 *
 * Every read is scoped to the tenant.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, asc, desc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { taskEvents, tasks, type TaskRow } from "../../db/schema";
import type { Tenant } from "../../context";
import { memberForTaskSql } from "./subject-holders.server";
import type { ReviewScope, SubjectRef, TaskActor } from "./contract";
import { mayApplyHeld, mayReview } from "./policy";
import { kindAvailable, kindOf, TASK_KINDS } from "./registry.server";
import { heldScopes } from "./reviewers.server";
import { OPEN_TASK_STATES, PAGE_CHECK_KIND, type TaskModule, type TaskState } from "./types";

/** At most this many ids are bound in one read. */
const READ_CHUNK = 90;
/** The areas whose tasks are done on the records' own pages, not in a project. */
const RECORD_MODULES = new Set<TaskModule>(["records", "authorities"]);

export async function openTaskFor(db: DrizzleD1Database<any>, tenantId: string, kind: string, subject: SubjectRef): Promise<TaskRow | null> {
  return (
    (await db
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.tenantId, tenantId),
          eq(tasks.kind, kind),
          eq(tasks.subjectType, subject.type),
          eq(tasks.subjectId, subject.id),
          inArray(tasks.state, [...OPEN_TASK_STATES]),
        ),
      )
      .get()) ?? null
  );
}

export async function openTasksFor(
  db: DrizzleD1Database<any>,
  tenantId: string,
  kind: string,
  subjectType: string,
  subjectIds: readonly string[],
): Promise<Map<string, TaskRow>> {
  const out = new Map<string, TaskRow>();
  const ids = [...new Set(subjectIds)];
  for (let i = 0; i < ids.length; i += READ_CHUNK) {
    const rows = await db
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.tenantId, tenantId),
          eq(tasks.kind, kind),
          eq(tasks.subjectType, subjectType),
          inArray(tasks.subjectId, ids.slice(i, i + READ_CHUNK)),
          inArray(tasks.state, [...OPEN_TASK_STATES]),
        ),
      )
      .all();
    for (const r of rows) out.set(r.subjectId, r);
  }
  return out;
}

/**
 * The task that stands for each subject's work, by subject id: its open
 * task, else its latest done one. Screens that show who did or is doing
 * a subject's work read this; a withdrawn task stands for nothing.
 */
export async function currentTasksFor(
  db: DrizzleD1Database<any>,
  tenantId: string,
  kind: string,
  subjectType: string,
  subjectIds: readonly string[],
): Promise<Map<string, TaskRow>> {
  const out = new Map<string, TaskRow>();
  const ids = [...new Set(subjectIds)];
  for (let i = 0; i < ids.length; i += READ_CHUNK) {
    keepCurrent(out, await currentTasksQuery(db, tenantId, kind, subjectType, ids.slice(i, i + READ_CHUNK)).all());
  }
  return out;
}

/** The first withdrawn task on a subject by date, so that one made from an older question comes before any filed later. */
export async function withdrawnTaskFor(db: DrizzleD1Database<any>, tenantId: string, kind: string, subjectType: string, subjectId: string): Promise<TaskRow | undefined> {
  return db
    .select()
    .from(tasks)
    .where(and(eq(tasks.tenantId, tenantId), eq(tasks.kind, kind), eq(tasks.subjectType, subjectType), eq(tasks.subjectId, subjectId), eq(tasks.state, "withdrawn")))
    .orderBy(asc(tasks.createdAt), asc(tasks.id))
    .get();
}

/**
 * One read of the open and done tasks of at most `READ_CHUNK` subjects,
 * unsent, so a caller can put it in a batch; `keepCurrent` reduces its
 * rows to the task that stands for each subject.
 */
export function currentTasksQuery(
  db: DrizzleD1Database<any>,
  tenantId: string,
  kind: string,
  subjectType: string,
  subjectIds: readonly string[],
) {
  if (subjectIds.length > READ_CHUNK) throw new Error(`currentTasksQuery reads at most ${READ_CHUNK} subjects`);
  return db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.tenantId, tenantId),
        eq(tasks.kind, kind),
        eq(tasks.subjectType, subjectType),
        inArray(tasks.subjectId, [...subjectIds]),
        inArray(tasks.state, [...OPEN_TASK_STATES, "done"]),
      ),
    );
}

/** Whether done task `a` is later than done task `b`: closed later, or closed at the same time with the greater id. */
export function isLaterDone(a: Pick<TaskRow, "closedAt" | "id">, b: Pick<TaskRow, "closedAt" | "id">): boolean {
  const ac = a.closedAt ?? 0;
  const bc = b.closedAt ?? 0;
  return ac > bc || (ac === bc && a.id > b.id);
}

/** `isLaterDone` in SQL: whether the task aliased `a` is later than the task aliased `b`. */
export function laterDoneSql(a: string, b: string): SQL {
  return sql.raw(`(COALESCE(${a}.closed_at, 0) > COALESCE(${b}.closed_at, 0) OR (COALESCE(${a}.closed_at, 0) = COALESCE(${b}.closed_at, 0) AND ${a}.id > ${b}.id))`);
}

/** Adds `rows` to `out`, keeping for each subject its open task, else its latest done one (`isLaterDone`). */
export function keepCurrent(out: Map<string, TaskRow>, rows: readonly TaskRow[]): Map<string, TaskRow> {
  const open = new Set<string>(OPEN_TASK_STATES);
  for (const r of rows) {
    const held = out.get(r.subjectId);
    if (!held) out.set(r.subjectId, r);
    else if (open.has(held.state)) continue;
    else if (open.has(r.state) || isLaterDone(r, held)) out.set(r.subjectId, r);
  }
  return out;
}

export async function tasksOf(
  db: DrizzleD1Database<any>,
  tenantId: string,
  filter: { assigneeId?: string; reviewerId?: string; kind?: string; states?: readonly TaskState[]; projectId?: string },
): Promise<TaskRow[]> {
  const where: SQL[] = [eq(tasks.tenantId, tenantId)];
  if (filter.assigneeId !== undefined && filter.reviewerId !== undefined) {
    where.push(or(eq(tasks.assigneeId, filter.assigneeId), eq(tasks.reviewerId, filter.reviewerId))!);
  } else if (filter.assigneeId !== undefined) {
    where.push(eq(tasks.assigneeId, filter.assigneeId));
  } else if (filter.reviewerId !== undefined) {
    where.push(eq(tasks.reviewerId, filter.reviewerId));
  }
  if (filter.kind !== undefined) where.push(eq(tasks.kind, filter.kind));
  if (filter.states !== undefined) where.push(inArray(tasks.state, [...filter.states]));
  if (filter.projectId !== undefined) where.push(eq(tasks.projectId, filter.projectId));
  return db.select().from(tasks).where(and(...where)).all();
}

/**
 * The subjects of a kind whose task a person does or reviews (`who`),
 * as a subquery of subject ids for a screen's `inArray`, so a list of
 * any length binds no ids; by default open and done tasks, never
 * withdrawn ones.
 */
export function subjectIdsOf(
  db: DrizzleD1Database<any>,
  tenantId: string,
  kind: string,
  who: { assigneeId: string } | { reviewerId: string },
  states: readonly TaskState[] = [...OPEN_TASK_STATES, "done"],
) {
  return db
    .select({ id: tasks.subjectId })
    .from(tasks)
    .where(
      and(
        eq(tasks.tenantId, tenantId),
        eq(tasks.kind, kind),
        "assigneeId" in who ? eq(tasks.assigneeId, who.assigneeId) : eq(tasks.reviewerId, who.reviewerId),
        inArray(tasks.state, [...states]),
      ),
    );
}

/**
 * The tasks of a kind a person does or reviews (`who`), by subject id:
 * for each subject its open task, else its latest done one.
 */
export async function personTasksBySubject(
  db: DrizzleD1Database<any>,
  tenantId: string,
  kind: string,
  who: { assigneeId: string } | { reviewerId: string },
): Promise<Map<string, TaskRow>> {
  const rows = await tasksOf(db, tenantId, { ...who, kind, states: [...OPEN_TASK_STATES, "done"] });
  const open = new Set<string>(OPEN_TASK_STATES);
  const out = new Map<string, TaskRow>();
  for (const r of rows) {
    const held = out.get(r.subjectId);
    if (!held || (!open.has(held.state) && (open.has(r.state) || (r.closedAt ?? 0) > (held.closedAt ?? 0)))) out.set(r.subjectId, r);
  }
  return out;
}

/** The note of each task's latest send-back, for the tasks given. */
export async function sendBackNotes(db: DrizzleD1Database<any>, taskIds: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const ids = [...new Set(taskIds)];
  for (let i = 0; i < ids.length; i += READ_CHUNK) {
    const rows = await db
      .select({ taskId: taskEvents.taskId, note: taskEvents.note, at: taskEvents.createdAt })
      .from(taskEvents)
      .where(and(inArray(taskEvents.taskId, ids.slice(i, i + READ_CHUNK)), eq(taskEvents.event, "sent_back")))
      .orderBy(desc(taskEvents.createdAt))
      .all();
    for (const r of rows) if (r.note && !out.has(r.taskId)) out.set(r.taskId, r.note);
  }
  return out;
}

/**
 * A person's review queue of a kind, by subject: the tasks in review
 * they may review (`reviewableBy`: named to them, or with no reviewer
 * named when they may claim it) and the done tasks they approved. With
 * `reviewSubjectIdsOf`, the same subjects as a subquery of ids.
 */
export async function reviewQueueBySubject(db: DrizzleD1Database<any>, tenant: Tenant, actor: TaskActor, kind: string): Promise<Map<string, TaskRow>> {
  const out = await personTasksBySubject(db, actor.tenantId, kind, { reviewerId: actor.userId });
  for (const [id, t] of out) if (t.state !== "done" && (t.state !== "in_review" || actor.reviewsNothing)) out.delete(id);
  for (const t of await reviewableBy(db, tenant, actor, { kind })) out.set(t.subjectId, t);
  return out;
}

/** The subjects of `reviewQueueBySubject`, as a subquery of ids; the SQL repeats `mayReview`. */
export function reviewSubjectIdsOf(db: DrizzleD1Database<any>, actor: TaskActor, kind: string, opts: { inReviewOnly?: boolean } = {}) {
  const anyProject = actor.standing === "reviewer" || actor.isSteward;
  const led = [...actor.leadOf];
  const unnamed = and(
    eq(tasks.state, "in_review"),
    isNull(tasks.reviewerId),
    sql`${tasks.assigneeId} <> ${actor.userId}`,
    actor.isSteward ? sql`1 = 1` : sql`${tasks.reviewerPool} IS NULL`,
    // A Lead without the Reviewer standing claims in the projects they lead.
    anyProject ? sql`1 = 1` : inArray(tasks.projectId, led),
    // Unnamed work shows only on volumes a project the person belongs to
    // holds, whose subjects they can open; a workspace admin sees all.
    actor.isWorkspaceAdmin ? sql`1 = 1` : memberForTaskSql(actor.userId),
  )!;
  const states = [...(actor.reviewsNothing ? [] : (["in_review"] as const)), ...(opts.inReviewOnly ? [] : (["done"] as const))];
  const named = and(eq(tasks.reviewerId, actor.userId), inArray(tasks.state, states))!;
  return db
    .select({ id: tasks.subjectId })
    .from(tasks)
    .where(and(eq(tasks.tenantId, actor.tenantId), eq(tasks.kind, kind), !actor.reviewsNothing && (anyProject || led.length > 0) ? or(named, unnamed)! : named));
}

export async function reviewableBy(
  db: DrizzleD1Database<any>,
  tenant: Tenant,
  actor: TaskActor,
  filter: { kind?: string; projectId?: string } = {},
): Promise<TaskRow[]> {
  // The kinds whose work the person reviews whoever is named (`mayReviewKind`), in any project.
  const kindsReviewed = [...TASK_KINDS.values()].filter((k) => k.mayReviewKind?.(actor)).map((k) => k.kind);
  const ofKindsReviewed = kindsReviewed.length > 0 ? and(inArray(tasks.kind, kindsReviewed), isNull(tasks.reviewerPool)) : undefined;
  const where: SQL[] = [
    eq(tasks.tenantId, actor.tenantId),
    eq(tasks.state, "in_review"),
    or(eq(tasks.reviewerId, actor.userId), isNull(tasks.reviewerId), ofKindsReviewed)!,
  ];
  if (filter.kind !== undefined) where.push(eq(tasks.kind, filter.kind));
  if (filter.projectId !== undefined) where.push(eq(tasks.projectId, filter.projectId));
  // Unnamed work counts on volumes a project the person belongs to
  // holds (all of them for a workspace admin), whose subjects are theirs
  // to open; and, in any project, work on the records themselves, whose
  // pages ask for no membership, when they could approve it, and page
  // checks, which whoever may review them approves.
  const member = actor.isWorkspaceAdmin ? sql`1` : memberForTaskSql(actor.userId);
  const rows = await db.select({ task: tasks, member: sql<number>`${member}` }).from(tasks).where(and(...where)).all();
  // Whose matter each result is now, for a kind whose answers differ in it.
  const scopes = new Map<string, ReviewScope>();
  for (const kind of new Set(rows.map((r) => r.task.kind))) {
    const contract = kindOf(kind);
    if (!contract?.resultScopes || !kindAvailable(tenant, contract)) continue;
    for (const [id, scope] of await heldScopes(db, tenant, contract, rows.filter((r) => r.task.kind === kind).map((r) => r.task))) scopes.set(id, scope);
  }
  return rows
    .filter(({ task: t, member }) => {
      const contract = kindOf(t.kind);
      // Work of a kind the workspace does not have is approved by nobody.
      if (contract && !kindAvailable(tenant, contract)) return false;
      if (!mayReview(actor, t, contract ?? undefined)) return false;
      if (t.reviewerId === actor.userId || Number(member) === 1 || contract?.mayReviewKind?.(actor)) return true;
      if (t.kind === PAGE_CHECK_KIND) return true;
      return contract !== null && RECORD_MODULES.has(contract.module) && mayApplyHeld(actor, t, contract, scopes.get(t.id));
    })
    .map((r) => r.task);
}

export async function lastSendBackNote(db: DrizzleD1Database<any>, taskId: string): Promise<string | null> {
  const row = await db
    .select({ note: taskEvents.note })
    .from(taskEvents)
    .where(and(eq(taskEvents.taskId, taskId), eq(taskEvents.event, "sent_back")))
    .orderBy(desc(taskEvents.createdAt))
    .limit(1)
    .get();
  return row?.note ?? null;
}

// @version v0.12.0
