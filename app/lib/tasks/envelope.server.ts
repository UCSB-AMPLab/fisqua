/**
 * Task envelope — filing and moving tasks
 *
 * This module deals with every write to a task: filing it, assigning or
 * taking it, releasing it to the backlog, withdrawing it, and (further
 * down) starting, submitting, approving and sending it back, and naming
 * its reviewer. No route calls it yet.
 *
 * Each function reads what it needs first (the task, the kind's
 * contract from the registry, the subject through `readSubject`), checks
 * the rules of `./policy.ts`, and returns a refusal (`TaskRefusal`)
 * without writing anything when one fails. When they hold, it sends one
 * `db.batch([...])`:
 *
 *   1. the guarded write of the task: an `UPDATE tasks` conditioned on
 *      the `write_id` the caller read and on the states the move starts
 *      from, which sets a fresh `write_id` and `updated_at`;
 *   2. a batch guard (`../batch-guard.server.ts`) that stops the batch
 *      unless the fresh `write_id` is in place, so when the update
 *      matched no row (another request moved the task first) D1 keeps
 *      nothing of the batch and the caller gets `changed`;
 *   3. the event rows of `task_events`;
 *   4. the statements the kind's hooks compose: the subject's own
 *      transition and its journal rows.
 *
 * A task is written by `write_id` and not by `updated_at` because two
 * writes in the same millisecond would carry the same `updated_at`. A
 * hook statement that fails makes D1 roll the whole batch back, so the
 * task never moves without its subject. The envelope never writes a
 * subject's state itself; the hooks do, through the module's existing
 * transitions.
 *
 * Filing inserts the task, its covered records (`task_records`, written
 * once, from the contract's `records`) and its `filed` event. The insert
 * is an `INSERT … SELECT … WHERE <condition>`; for a kind with one open
 * task per subject the condition is `NOT EXISTS (an open task of this
 * kind on this subject)`, and a
 * guard that the row exists stops the batch otherwise
 * (`subject_has_task`).
 *
 * A volunteer whose workspace has the volunteers switch off can neither
 * start, submit nor release their task, nor review one they are named
 * on; whoever may assign the work can still release, reassign or
 * withdraw it, whatever their own standing.
 *
 * Only someone who may assign the work names or changes its reviewer:
 * a person who takes a task from the backlog, or files one under a
 * kind's own `mayFile`, cannot pass a reviewer.
 *
 * Every hook gets `journal = { taskId, userId: the doer, reviewedBy,
 * now }`. `reviewedBy` is the approver in `approveTask`, and NULL when
 * review was waived and `onApply` runs at submission, and in `onSubmit`
 * and `onSendBack`, where no approval has happened.
 *
 * Review on a shared record or another workspace's material goes to
 * the pool of federation stewards, and the task is marked
 * `steward_required`. A pool and a named reviewer cannot stand together
 * (migration 0140), so a submission that goes to the pool clears a
 * named reviewer, and a steward who claims or approves it becomes the
 * named reviewer and clears the pool. `steward_required` stays: while it
 * is set only a steward approves or sends back, nobody names a reviewer
 * but a steward naming themself, and clearing the reviewer returns the
 * task to the pool.
 *
 * @version v0.10.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { and, eq, getTableColumns, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { Tenant } from "../../context";
import { projects, taskEvents, taskRecords, tasks, type TaskRow } from "../../db/schema";
import { composeBatchGuard, isBatchGuardError } from "../batch-guard.server";
import { hasCapability, type FederationCapabilities } from "../tenant";
import type { HookContext, SubjectFacts, SubjectRef, TaskActor, TaskKindContract, TaskPerson } from "./contract";
import { decideReview, mayAssign, mayFile, mayGiveTo, mayReview, mayTake, volunteerSwitchedOff } from "./policy";
import { kindAvailable, kindOf, TASK_KINDS, type KindRegistry } from "./registry.server";
import { OPEN_TASK_STATES, type TaskEvent, type TaskReviewOutcome, type TaskState } from "./types";

export type TaskRefusal =
  | "capability_off"
  | "unknown_kind"
  | "kind_unavailable"
  | "project_not_found"
  | "subject_not_found"
  | "subject_type"
  | "subject_has_task"
  | "not_allowed"
  | "not_for_volunteers"
  | "volunteers_off"
  | "self_review"
  | "changed"
  | "note_required"
  | "invalid_result"
  | "not_done"
  | "steward_required";

export type TaskOutcome<T = object> = ({ ok: true } & T) | { ok: false; reason: TaskRefusal };

export type TaskOrigin =
  | { kind: "person" }
  | { kind: "program"; label: string }
  | { kind: "member_proposal"; ref: string }
  | { kind: "thread"; ref: string };

export interface EnvelopeContext {
  db: DrizzleD1Database<any>;
  tenant: Tenant & FederationCapabilities;
  /** null only for a program filing. */
  actor: TaskActor | null;
  now: number;
  kinds?: KindRegistry;
}

const TASK_CHANGED = "task_changed";
const SUBJECT_HAS_TASK = "subject_has_task";

const refuse = (reason: TaskRefusal): { ok: false; reason: TaskRefusal } => ({ ok: false, reason });
const hasNote = (note: string | undefined | null): note is string => typeof note === "string" && note.trim().length > 0;

/** The task, in the tenant; NULL when there is none. */
export async function readTask(db: DrizzleD1Database<any>, tenantId: string, taskId: string): Promise<TaskRow | null> {
  return (await db.select().from(tasks).where(and(eq(tasks.id, taskId), eq(tasks.tenantId, tenantId))).get()) ?? null;
}

interface EventSpec {
  event: TaskEvent;
  from: TaskState | null;
  to: TaskState;
  named?: string | null;
  note?: string | null;
  result?: string | null;
}

function composeEvent(c: EnvelopeContext, taskId: string, e: EventSpec, actorLabel: string | null = null): BatchItem<"sqlite"> {
  return c.db.insert(taskEvents).values({
    id: crypto.randomUUID(),
    taskId,
    event: e.event,
    actorUserId: c.actor ? c.actor.userId : null,
    actorLabel: c.actor ? null : actorLabel,
    namedUserId: e.named ?? null,
    fromState: e.from,
    toState: e.to,
    note: e.note ?? null,
    result: e.result ?? null,
    createdAt: c.now,
  });
}

/** Sends the batch; a guard's refusal comes back as its reason, any other failure is thrown. */
async function send(c: EnvelopeContext, statements: BatchItem<"sqlite">[]): Promise<TaskRefusal | null> {
  try {
    await c.db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
    return null;
  } catch (e) {
    if (isBatchGuardError(e, TASK_CHANGED)) return "changed";
    if (isBatchGuardError(e, SUBJECT_HAS_TASK)) return "subject_has_task";
    throw e;
  }
}

/**
 * `SELECT <value of each tasks column>`, in the table's column order,
 * which is the order Drizzle's `insert().select()` names them. Throws
 * if a column has no value, so a column added to `tasks` cannot be
 * filled silently by position.
 */
function selectList(values: Record<keyof TaskRow, SQL>): SQL {
  const keys = Object.keys(getTableColumns(tasks)) as (keyof TaskRow)[];
  return sql.join(
    keys.map((key) => {
      if (!values[key]) throw new Error(`No value for tasks.${key}`);
      return values[key];
    }),
    sql`, `,
  );
}

// ---------------------------------------------------------------------------
// Filing
// ---------------------------------------------------------------------------

export async function fileTask(
  c: EnvelopeContext,
  input: {
    kind: string;
    projectId: string;
    subject: SubjectRef;
    origin: TaskOrigin;
    originUserId?: string | null;
    assignTo?: TaskPerson;
    reviewerId?: string;
    id?: string;
  },
): Promise<TaskOutcome<{ taskId: string }>> {
  if (!hasCapability(c.tenant, "work_system")) return refuse("capability_off");
  const contract = kindOf(input.kind, c.kinds ?? TASK_KINDS);
  if (!contract) return refuse("unknown_kind");
  if (!kindAvailable(c.tenant, contract)) return refuse("kind_unavailable");
  const project = await c.db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, input.projectId), eq(projects.tenantId, c.tenant.id), isNull(projects.archivedAt)))
    .get();
  if (!project) return refuse("project_not_found");
  if (!contract.subjectTypes.includes(input.subject.type)) return refuse("subject_type");
  const facts = await contract.readSubject(c.db, c.tenant, input.subject);
  if (!facts) return refuse("subject_not_found");
  if (!mayFile(c.actor, contract, facts, { projectId: input.projectId })) return refuse("not_allowed");

  const originUserId = input.origin.kind === "program" ? (input.originUserId ?? c.actor?.userId ?? null) : (c.actor?.userId ?? input.originUserId ?? null);
  if (input.origin.kind !== "program" && originUserId === null) return refuse("not_allowed");
  const originLabel = input.origin.kind === "program" ? input.origin.label : null;
  const originRef = input.origin.kind === "member_proposal" || input.origin.kind === "thread" ? input.origin.ref : null;

  let assignedBy: string | null = null;
  if (input.assignTo) {
    assignedBy = c.actor?.userId ?? originUserId;
    if (c.actor && !mayAssign(c.actor, { projectId: input.projectId, module: contract.module })) return refuse("not_allowed");
    if (assignedBy === null) return refuse("not_allowed");
    if (!mayGiveTo(c.tenant, contract, input.assignTo)) return refuse("not_for_volunteers");
  }
  const reviewerId = input.reviewerId ?? null;
  // Only someone who may assign the work names its reviewer.
  if (reviewerId !== null && c.actor && !mayAssign(c.actor, { projectId: input.projectId, module: contract.module })) return refuse("not_allowed");
  if (reviewerId !== null && input.assignTo && reviewerId === input.assignTo.userId) return refuse("self_review");

  const id = input.id ?? crypto.randomUUID();
  const state: TaskState = input.assignTo ? "assigned" : "backlog";
  const values: Record<keyof TaskRow, SQL> = {
    id: sql`${id}`,
    tenantId: sql`${c.tenant.id}`,
    projectId: sql`${input.projectId}`,
    kind: sql`${contract.kind}`,
    subjectType: sql`${input.subject.type}`,
    subjectId: sql`${input.subject.id}`,
    volumeDescriptionId: sql`${facts.volumeDescriptionId}`,
    originKind: sql`${input.origin.kind}`,
    originUserId: sql`${originUserId}`,
    originLabel: sql`${originLabel}`,
    originRef: sql`${originRef}`,
    assigneeId: sql`${input.assignTo?.userId ?? null}`,
    assignedBy: sql`${assignedBy}`,
    assignedAt: sql`${input.assignTo ? c.now : null}`,
    reviewerId: sql`${reviewerId}`,
    reviewerPool: sql`NULL`,
    reviewRequired: sql`NULL`,
    reviewOutcome: sql`NULL`,
    stewardRequired: sql`0`,
    state: sql`${state}`,
    result: sql`NULL`,
    writeId: sql`${crypto.randomUUID()}`,
    createdAt: sql`${c.now}`,
    updatedAt: sql`${c.now}`,
    closedAt: sql`NULL`,
  };
  const openStates = sql.join(OPEN_TASK_STATES.map((s) => sql`${s}`), sql`, `);
  const condition: SQL = contract.oneOpenPerSubject
    ? sql`NOT EXISTS (SELECT 1 FROM tasks WHERE tenant_id = ${c.tenant.id} AND kind = ${contract.kind} AND subject_type = ${input.subject.type} AND subject_id = ${input.subject.id} AND state IN (${openStates}))`
    : sql`1`;
  const insert = c.db.insert(tasks).select(sql`SELECT ${selectList(values)} WHERE ${condition}`);

  const statements: BatchItem<"sqlite">[] = [
    insert,
    composeBatchGuard(c.db, sql`EXISTS (SELECT 1 FROM tasks WHERE id = ${id})`, SUBJECT_HAS_TASK),
    ...facts.records.map((r) => c.db.insert(taskRecords).values({ taskId: id, recordType: r.type, recordId: r.id, access: r.access })),
    composeEvent(c, id, { event: "filed", from: null, to: "backlog" }, originLabel),
  ];
  if (input.assignTo) {
    statements.push(composeEvent(c, id, { event: "assigned", from: "backlog", to: "assigned", named: input.assignTo.userId }, originLabel));
  }
  if (reviewerId !== null) statements.push(composeEvent(c, id, { event: "reviewer_set", from: state, to: state, named: reviewerId }, originLabel));
  const refused = await send(c, statements);
  return refused ? refuse(refused) : { ok: true, taskId: id };
}

// ---------------------------------------------------------------------------
// Moves of an existing task
// ---------------------------------------------------------------------------

interface Loaded {
  task: TaskRow;
  contract: TaskKindContract<any>;
  actor: TaskActor;
}

/** Reads the task and its kind for a move by a person; refuses a task that is not where the caller read it. */
async function load(c: EnvelopeContext, taskId: string, expectedWriteId: string, from: readonly TaskState[]): Promise<Loaded | TaskRefusal> {
  if (!hasCapability(c.tenant, "work_system")) return "capability_off";
  if (c.actor === null) return "not_allowed";
  const task = await readTask(c.db, c.tenant.id, taskId);
  if (!task) return "not_allowed";
  if (task.writeId !== expectedWriteId || !from.includes(task.state)) return "changed";
  const contract = kindOf(task.kind, c.kinds ?? TASK_KINDS);
  if (!contract) return "unknown_kind";
  // A kind whose module is switched off cannot be worked on, filed or not.
  if (!kindAvailable(c.tenant, contract)) return "kind_unavailable";
  return { task, contract, actor: c.actor };
}

async function facts(c: EnvelopeContext, l: Loaded): Promise<SubjectFacts | null> {
  return l.contract.readSubject(c.db, c.tenant, { type: l.task.subjectType, id: l.task.subjectId });
}

/** The guarded update and its guard: the first two statements of every move. */
function composeMove(
  c: EnvelopeContext,
  task: TaskRow,
  from: readonly TaskState[],
  set: Partial<typeof tasks.$inferInsert>,
): BatchItem<"sqlite">[] {
  const fresh = crypto.randomUUID();
  return [
    c.db
      .update(tasks)
      .set({ ...set, writeId: fresh, updatedAt: c.now })
      .where(and(eq(tasks.id, task.id), eq(tasks.tenantId, task.tenantId), eq(tasks.writeId, task.writeId), inArray(tasks.state, [...from]))),
    composeBatchGuard(c.db, sql`EXISTS (SELECT 1 FROM tasks WHERE id = ${task.id} AND write_id = ${fresh})`, TASK_CHANGED),
  ];
}

function hookContext<R>(l: Loaded, f: SubjectFacts, result: R | null, reviewedBy: string | null, now: number): HookContext<R> {
  return { task: l.task, facts: f, result, actor: l.actor, journal: { taskId: l.task.id, userId: l.task.assigneeId ?? l.actor.userId, reviewedBy, now }, now };
}

const isAssigner = (l: Loaded) => mayAssign(l.actor, { projectId: l.task.projectId, module: l.contract.module });

export async function assignTask(
  c: EnvelopeContext,
  input: { taskId: string; to: TaskPerson; reviewerId?: string | null; expectedWriteId: string },
): Promise<TaskOutcome> {
  const from = ["backlog", "assigned", "sent_back"] as const;
  const l = await load(c, input.taskId, input.expectedWriteId, from);
  if (typeof l === "string") return refuse(l);
  const take = input.to.userId === l.actor.userId;
  const assigner = isAssigner(l);
  const allowed = assigner || (take && mayTake(l.actor) && l.task.state === "backlog");
  if (!allowed) return refuse("not_allowed");
  // A take never changes the reviewer: only someone who may assign the work names or clears one.
  if (!assigner && input.reviewerId !== undefined) return refuse("not_allowed");
  if (!mayGiveTo(c.tenant, l.contract, input.to)) return refuse("not_for_volunteers");
  const reviewerId = input.reviewerId === undefined ? l.task.reviewerId : input.reviewerId;
  if (reviewerId !== null && reviewerId === input.to.userId) return refuse("self_review");
  // Whether the person named is a steward is not known here; a task that needs one gets its reviewer from the stewards.
  if (l.task.stewardRequired && input.reviewerId) return refuse("steward_required");
  const to: TaskState = l.task.state === "sent_back" ? "sent_back" : "assigned";
  const statements = [
    ...composeMove(c, l.task, from, { assigneeId: input.to.userId, assignedBy: l.actor.userId, assignedAt: c.now, reviewerId, state: to }),
    composeEvent(c, l.task.id, { event: "assigned", from: l.task.state, to, named: input.to.userId }),
  ];
  if (input.reviewerId !== undefined && input.reviewerId !== l.task.reviewerId) {
    statements.push(composeEvent(c, l.task.id, { event: "reviewer_set", from: to, to, named: input.reviewerId }));
  }
  const refused = await send(c, statements);
  return refused ? refuse(refused) : { ok: true };
}

export async function releaseTask(c: EnvelopeContext, input: { taskId: string; note?: string; expectedWriteId: string }): Promise<TaskOutcome> {
  const from = ["assigned", "in_progress"] as const;
  const l = await load(c, input.taskId, input.expectedWriteId, from);
  if (typeof l === "string") return refuse(l);
  // An assigner releases whatever their own standing; the doer alone
  // does not, as a volunteer with the volunteers switch off.
  const assigner = isAssigner(l);
  if (l.task.assigneeId !== l.actor.userId && !assigner) return refuse("not_allowed");
  if (!assigner && volunteerSwitchedOff(c.tenant, l.actor)) return refuse("volunteers_off");
  const refused = await send(c, [
    ...composeMove(c, l.task, from, { assigneeId: null, assignedBy: null, assignedAt: null, state: "backlog" }),
    composeEvent(c, l.task.id, { event: "released", from: l.task.state, to: "backlog", named: l.task.assigneeId, note: hasNote(input.note) ? input.note : null }),
  ]);
  return refused ? refuse(refused) : { ok: true };
}

export async function withdrawTask(c: EnvelopeContext, input: { taskId: string; note: string; expectedWriteId: string }): Promise<TaskOutcome> {
  const l = await load(c, input.taskId, input.expectedWriteId, OPEN_TASK_STATES);
  if (typeof l === "string") return refuse(l);
  if (!isAssigner(l)) return refuse("not_allowed");
  if (!hasNote(input.note)) return refuse("note_required");
  const hooks: BatchItem<"sqlite">[] = [];
  if (l.contract.onWithdraw) {
    const f = await facts(c, l);
    if (!f) return refuse("subject_not_found");
    hooks.push(...(await l.contract.onWithdraw(c.db, hookContext(l, f, null, null, c.now))));
  }
  const refused = await send(c, [
    ...composeMove(c, l.task, OPEN_TASK_STATES, { state: "withdrawn", closedAt: c.now }),
    composeEvent(c, l.task.id, { event: "withdrawn", from: l.task.state, to: "withdrawn", note: input.note }),
    ...hooks,
  ]);
  return refused ? refuse(refused) : { ok: true };
}

// ---------------------------------------------------------------------------
// Doing and reviewing
// ---------------------------------------------------------------------------

/** The result a review-first task holds, parsed with its kind's schema; null for a review-after kind. */
function heldResult(l: Loaded): unknown {
  if (!l.contract.result || l.task.result === null) return null;
  return l.contract.result.parse(JSON.parse(l.task.result));
}

export async function startTask(c: EnvelopeContext, input: { taskId: string; expectedWriteId: string }): Promise<TaskOutcome> {
  const from = ["assigned", "sent_back"] as const;
  const l = await load(c, input.taskId, input.expectedWriteId, from);
  if (typeof l === "string") return refuse(l);
  if (l.task.assigneeId !== l.actor.userId) return refuse("not_allowed");
  if (volunteerSwitchedOff(c.tenant, l.actor)) return refuse("volunteers_off");
  const refused = await send(c, [
    ...composeMove(c, l.task, from, { state: "in_progress" }),
    composeEvent(c, l.task.id, { event: "started", from: l.task.state, to: "in_progress" }),
  ]);
  return refused ? refuse(refused) : { ok: true };
}

export async function submitTask(
  c: EnvelopeContext,
  input: { taskId: string; result?: unknown; note?: string; expectedWriteId: string },
): Promise<TaskOutcome> {
  const from = ["assigned", "in_progress", "sent_back"] as const;
  const l = await load(c, input.taskId, input.expectedWriteId, from);
  if (typeof l === "string") return refuse(l);
  if (l.task.assigneeId !== l.actor.userId) return refuse("not_allowed");
  if (volunteerSwitchedOff(c.tenant, l.actor)) return refuse("volunteers_off");
  const f = await facts(c, l);
  if (!f) return refuse("subject_not_found");

  let result: unknown = null;
  if (l.contract.review === "first") {
    const parsed = l.contract.result!.safeParse(input.result);
    if (!parsed.success) return refuse("invalid_result");
    result = parsed.data;
  } else if (!(await l.contract.isDone!(c.db, c.tenant, f.ref))) {
    return refuse("not_done");
  }
  const stored = result === null ? null : JSON.stringify(result);
  const review = decideReview(l.actor, f.scope);
  const note = hasNote(input.note) ? input.note : null;
  const ctx = hookContext(l, f, result, null, c.now);
  const hooks: BatchItem<"sqlite">[] = l.contract.onSubmit ? await l.contract.onSubmit(c.db, ctx) : [];

  let statements: BatchItem<"sqlite">[];
  if (review.required) {
    statements = [
      ...composeMove(c, l.task, from, {
        state: "in_review",
        reviewRequired: true,
        reviewOutcome: null,
        // The pool and a named reviewer cannot stand together; work for the pool goes to any steward.
        reviewerPool: review.pool,
        reviewerId: review.pool ? null : l.task.reviewerId,
        stewardRequired: review.pool !== null,
        result: stored,
      }),
      composeEvent(c, l.task.id, { event: "submitted", from: l.task.state, to: "in_review", note, result: stored }),
      ...hooks,
    ];
  } else {
    hooks.push(...(await l.contract.onApply(c.db, ctx)));
    statements = [
      ...composeMove(c, l.task, from, { state: "done", reviewRequired: false, reviewOutcome: null, reviewerPool: null, stewardRequired: false, result: stored, closedAt: c.now }),
      composeEvent(c, l.task.id, { event: "submitted", from: l.task.state, to: "done", note, result: stored }),
      ...hooks,
    ];
  }
  const refused = await send(c, statements);
  return refused ? refuse(refused) : { ok: true };
}

/** Why `actor` may not review: the doer never may; a task that needs a steward needs one, whoever is named. */
function reviewRefusal(c: EnvelopeContext, l: Loaded): TaskRefusal | null {
  if (l.task.assigneeId === l.actor.userId) return "not_allowed";
  // A volunteer reviews nothing with the volunteers switch off, even when named.
  if (volunteerSwitchedOff(c.tenant, l.actor)) return "volunteers_off";
  if (l.task.stewardRequired && !l.actor.isSteward) return "steward_required";
  if (mayReview(l.actor, l.task)) return null;
  return l.task.reviewerPool === "federation_stewards" ? "steward_required" : "not_allowed";
}

export async function approveTask(
  c: EnvelopeContext,
  input: { taskId: string; editedResult?: unknown; note?: string; expectedWriteId: string },
): Promise<TaskOutcome> {
  const from = ["in_review"] as const;
  const l = await load(c, input.taskId, input.expectedWriteId, from);
  if (typeof l === "string") return refuse(l);
  const refusal = reviewRefusal(c, l);
  if (refusal) return refuse(refusal);
  const f = await facts(c, l);
  if (!f) return refuse("subject_not_found");

  const edited = input.editedResult !== undefined;
  let result: unknown;
  if (edited) {
    if (!l.contract.result) return refuse("invalid_result");
    const parsed = l.contract.result.safeParse(input.editedResult);
    if (!parsed.success) return refuse("invalid_result");
    if (!hasNote(input.note)) return refuse("note_required");
    result = parsed.data;
  } else {
    result = heldResult(l);
  }
  const outcome: TaskReviewOutcome = edited ? "edited" : "approved";
  const stored = result === null ? null : JSON.stringify(result);
  const hooks = await l.contract.onApply(c.db, hookContext(l, f, result, l.actor.userId, c.now));
  const refused = await send(c, [
    ...composeMove(c, l.task, from, {
      state: "done",
      reviewOutcome: outcome,
      reviewerId: l.actor.userId,
      reviewerPool: null,
      result: stored,
      closedAt: c.now,
    }),
    composeEvent(c, l.task.id, {
      event: outcome,
      from: "in_review",
      to: "done",
      note: hasNote(input.note) ? input.note : null,
      result: edited ? stored : null,
    }),
    ...hooks,
  ]);
  return refused ? refuse(refused) : { ok: true };
}

export async function sendBackTask(c: EnvelopeContext, input: { taskId: string; note: string; expectedWriteId: string }): Promise<TaskOutcome> {
  const from = ["in_review"] as const;
  const l = await load(c, input.taskId, input.expectedWriteId, from);
  if (typeof l === "string") return refuse(l);
  const refusal = reviewRefusal(c, l);
  if (refusal) return refuse(refusal);
  if (!hasNote(input.note)) return refuse("note_required");
  const hooks: BatchItem<"sqlite">[] = [];
  if (l.contract.onSendBack) {
    const f = await facts(c, l);
    if (!f) return refuse("subject_not_found");
    hooks.push(...(await l.contract.onSendBack(c.db, hookContext(l, f, heldResult(l), null, c.now))));
  }
  const refused = await send(c, [
    ...composeMove(c, l.task, from, { state: "sent_back", reviewOutcome: "sent_back" }),
    composeEvent(c, l.task.id, { event: "sent_back", from: "in_review", to: "sent_back", note: input.note }),
    ...hooks,
  ]);
  return refused ? refuse(refused) : { ok: true };
}

export async function setReviewer(c: EnvelopeContext, input: { taskId: string; reviewerId: string | null; expectedWriteId: string }): Promise<TaskOutcome> {
  const l = await load(c, input.taskId, input.expectedWriteId, OPEN_TASK_STATES);
  if (typeof l === "string") return refuse(l);
  if (input.reviewerId !== null && input.reviewerId === l.task.assigneeId) return refuse("self_review");
  const claim =
    input.reviewerId === l.actor.userId && l.task.state === "in_review" && l.task.reviewerId === null && (l.actor.standing === "reviewer" || l.actor.isSteward);
  if (l.task.stewardRequired && input.reviewerId !== null) {
    // Work that needs a steward is reviewed by one: only a steward can name themself, from the pool.
    if (!(claim && l.actor.isSteward)) return refuse("steward_required");
  } else if (!claim && !isAssigner(l)) {
    return refuse("not_allowed");
  }
  // Clearing the reviewer of a task that needs a steward returns it to the pool.
  const pool = input.reviewerId !== null ? null : l.task.stewardRequired ? "federation_stewards" : l.task.reviewerPool;
  const refused = await send(c, [
    ...composeMove(c, l.task, OPEN_TASK_STATES, { reviewerId: input.reviewerId, reviewerPool: pool }),
    composeEvent(c, l.task.id, { event: "reviewer_set", from: l.task.state, to: l.task.state, named: input.reviewerId }),
  ]);
  return refused ? refuse(refused) : { ok: true };
}

// @version v0.10.0
