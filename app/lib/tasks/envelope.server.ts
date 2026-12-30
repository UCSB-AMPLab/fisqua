/**
 * Task envelope — filing and moving tasks
 *
 * This module deals with every write to a task: filing it, assigning or
 * taking it, releasing it to the backlog, withdrawing it, and (further
 * down) starting, submitting, approving and sending it back, and naming
 * its reviewer. The cataloguing routes call it to move volumes and
 * entries through their segmentation and description tasks.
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
 * Before those four come the access guards (`composeHeld`,
 * `../privilege-guards.server.ts`): the person acting still holds what
 * the move was allowed on (their standing, their admin access, the
 * project they lead, a steward's or a grant's place), and the person the
 * move gives the task to, or names as its reviewer, can still have it.
 * Access taken away since it was read refuses the whole move, as
 * `access_changed` for the first and `person_access_changed` for the
 * second. A program's filing has no person acting, so only its reviewer
 * is asked about.
 *
 * A task is written by `write_id` and not by `updated_at` because two
 * writes in the same millisecond would carry the same `updated_at`. A
 * hook statement that fails makes D1 roll the whole batch back, so the
 * task never moves without its subject. The envelope never writes a
 * subject's state itself; the hooks do, through the module's existing
 * transitions.
 *
 * Filing inserts the task, its covered records (`task_records`, written
 * once, from the contract's `records`, in one statement whatever their
 * number) and its `filed` event. The insert
 * is an `INSERT … SELECT … WHERE <condition>`; for a kind with one open
 * task per subject the condition is `NOT EXISTS (an open task of this
 * kind on this subject)`, and a
 * guard that the row exists stops the batch otherwise
 * (`subject_has_task`).
 *
 * A kind may say who can open its work (`mayDo`): filing with an
 * assignee, assigning, taking and taking over refuse anyone else
 * (`not_allowed`). Naming a reviewer refuses whoever could not approve
 * the work (`ableToReview`), for want of a standing or of that access.
 * It is asked again at submission: a named reviewer who no longer could
 * is cleared, with a `reviewer_set` event naming no one, and the work
 * waits for whoever may review unnamed work.
 *
 * Work only the stewards review ignores the reviewer stored on it:
 * giving it to someone, even to that person, clears the name, with the
 * same event (`reviewerOnGiving`), and so does ruling it in a group.
 *
 * A person with no standing (`TaskActor.noStanding`) makes no move of
 * their own: they cannot start, submit, approve or send back.
 *
 * A volunteer whose workspace has the volunteers switch off can neither
 * start, submit nor release their task, nor review one they are named
 * on; whoever may assign the work can still release, reassign or
 * withdraw it, whatever their own standing, and take a task in progress
 * from its doer for themself or another person (`takeOverTask`).
 *
 * Filing with an assignee is for whoever may assign the work, and for a
 * person who may take work filing a task given to themself (`fileTask`),
 * as they could take it from the backlog.
 *
 * Only someone who may assign the work names or changes its reviewer:
 * a person who takes a task from the backlog, or files one under a
 * kind's own `mayFile`, cannot pass a reviewer. The one exception is a
 * claim: whoever may review unnamed work in review (a Reviewer, a
 * steward, or a Lead of the task's project, `mayClaimUnnamed`, or whoever
 * the kind lets review it, `mayReviewKind`) may name themself.
 *
 * `fileTasks` files one task on each of many subjects (at most
 * `FILE_TASKS_MAX`) with the same checks, in a few reads and one batch:
 * each task, its records and events are written only while its subject
 * has no open task and is startable, so a subject that has one is
 * skipped without refusing the rest.
 *
 * A task whose subject cannot be read (merged away, deleted) is
 * withdrawn like any other: the kind's `onWithdraw` gets the bare subject.
 *
 * Filing, assigning, releasing, withdrawing, starting and naming a
 * reviewer take `also`: statements of the caller's own (an activity
 * row, a subject's first transition) that join the move's batch, so
 * they land with the task's move or not at all.
 *
 * A kind may require a note on a release (`releaseNote: "required"`),
 * whoever releases; and may check a result against the task's own facts
 * (`checkResult`), which submitting and approving with changes run
 * after the result's schema. A kind's subject is read with the task on
 * every move, and with the payload being filed at filing, for a kind
 * whose facts are not in its subject alone.
 *
 * Two moves span a group of tasks of one kind (`submitGroupRuling`,
 * `approveGroup`, for a kind that says which tasks are in a group):
 * each composes, for every task it moves, the same guarded write, events
 * and hooks the single move would, all in one batch, so the group moves
 * whole or not at all.
 *
 * A hook's refusal (`TaskHookRefusal`), thrown while it composes or
 * returned by the diagnosis it registered for a failed batch, is the
 * move's refusal, with its `detail`; nothing is written and the task stays
 * where it was. A kind's `mayApply` keeps review for a doer it would not
 * apply the result for, and refuses approval to such an approver.
 *
 * Every hook gets `journal = { taskId, userId: the doer, reviewedBy,
 * now }` and the note the move carries. `reviewedBy` is the approver in `approveTask`, and NULL when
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
 * The envelope calls `enqueueTaskNotifications`
 * (`../notifications.server.ts`) after these moves, once their batch
 * has committed and only then: filing with an assignee and assigning
 * (`task_assigned`), submitting work that waits for review and naming a
 * reviewer on a task in review (`task_in_review`), approving, with or
 * without changes (`task_approved`), and sending back
 * (`task_sent_back`). The person who made the move is the actor, and
 * the fan-out never writes them a row for their own move, so nobody
 * hears of a take. An approval and a send-back pass the ruling they
 * committed (its event, note and result), so what is told of it is that
 * ruling whatever lands after. Each call passes the audience the move's batch wrote
 * (the assignee or reviewer it set, the stewards' pool, or the
 * project's leads), so a move that lands between a commit and its
 * notification does not change who hears of the first. Nobody is told of a release, a withdrawal, a start,
 * work applied without review, or a reviewer named before submission.
 * The fan-out never throws, so a move never fails because its
 * notification could not be written.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { and, eq, getTableColumns, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { Tenant } from "../../context";
import { projects, taskEvents, taskRecords, tasks, type TaskRow } from "../../db/schema";
import { composeBatchGuard, isBatchGuardError } from "../batch-guard.server";
import { SUBJECT_UNCHANGED } from "./subject-guard.server";
import { ACCESS_CHANGED, PERSON_ACCESS_CHANGED, type AccessRefusal } from "../access-refusal";
import { accessRefusal, composeAccessHeld, heldByActor } from "../privilege-guards.server";
import { hasCapability, type FederationCapabilities } from "../tenant";
import { TaskHookRefusal, type HookContext, type HookRefusalReason, type SubjectFacts, type SubjectRef, type TaskActor, type TaskKindContract, type TaskPerson } from "./contract";
import { ableToReview, refusesOnlyVolunteers } from "./reviewers.server";
import { decideReview, mayAssign, mayClaimUnnamed, mayFile, mayGiveTo, mayReview, mayTake, mayTakeNow, volunteerSwitchedOff } from "./policy";
import { kindAvailable, kindOf, TASK_KINDS, type KindRegistry } from "./registry.server";
import { enqueueTaskNotifications, type TaskAudience, type TaskRuling } from "../notifications.server";
import type { TaskNotificationKind } from "../../db/schema";
import { OPEN_TASK_STATES, type TaskEvent, type TaskReviewerPool, type TaskReviewOutcome, type TaskState } from "./types";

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
  | "steward_required"
  | "subject_state"
  | AccessRefusal
  | HookRefusalReason;

/** A refusal; `detail` carries what a hook's refusal names (an evidence error's code, a collision's message). */
export type TaskOutcome<T = object> = ({ ok: true } & T) | { ok: false; reason: TaskRefusal; detail?: string };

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
const SUBJECT_NOT_STARTABLE = "subject_not_startable";


const refuse = (reason: TaskRefusal, detail?: string): { ok: false; reason: TaskRefusal; detail?: string } =>
  detail === undefined ? { ok: false, reason } : { ok: false, reason, detail };

/** A hook's refusal as the move's outcome. */
const refuseHook = (r: TaskHookRefusal) => refuse(r.reason, r.detail);

/** What to ask when a batch fails, registered by the hooks that composed it (`HookContext.whenRefused`). */
type Diagnoses = Array<(err: unknown) => Promise<TaskHookRefusal | null>>;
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

/**
 * Sends the batch; a guard's refusal comes back as its reason, and a
 * failure a hook's diagnosis recognises as the hook's refusal. Any
 * other failure is thrown.
 */
async function send(c: EnvelopeContext, statements: BatchItem<"sqlite">[], diagnoses: Diagnoses = []): Promise<TaskRefusal | TaskHookRefusal | null> {
  try {
    await c.db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
    return null;
  } catch (e) {
    const access = accessRefusal(e);
    if (access) return access;
    if (isBatchGuardError(e, TASK_CHANGED)) return "changed";
    if (isBatchGuardError(e, SUBJECT_HAS_TASK)) return "subject_has_task";
    if (isBatchGuardError(e, SUBJECT_UNCHANGED) || isBatchGuardError(e, SUBJECT_NOT_STARTABLE)) return "subject_state";
    for (const diagnose of diagnoses) {
      const found = await diagnose(e);
      if (found) return found;
    }
    throw e;
  }
}

/**
 * The access guards of a move on tasks of `projectIds`: the person
 * acting, and whoever the move gives the work to (`to`) or names as
 * reviewer (module header).
 */
function composeHeld(c: EnvelopeContext, contract: TaskKindContract<any>, projectIds: readonly string[], named: { to?: TaskPerson; reviewerId?: string | null } = {}): BatchItem<"sqlite">[] {
  const { actor } = c;
  const out: BatchItem<"sqlite">[] = [];
  const volunteersOn = hasCapability(c.tenant, "volunteers");
  if (actor) out.push(composeAccessHeld(c.db, c.tenant, heldByActor(actor, projectIds, volunteersOn)));
  const { to, reviewerId } = named;
  const codeOf = (userId: string) => (userId === actor?.userId ? ACCESS_CHANGED : PERSON_ACCESS_CHANGED);
  if (actor && to) {
    const self = to.userId === actor.userId;
    // The actor's own standing is in the guard above, and they may have none.
    const standing = self ? undefined : to.standing;
    out.push(composeAccessHeld(c.db, c.tenant, { userId: to.userId, asRequester: self, standing, worksIn: contract.worksIn, volunteersOn: standing === "volunteer" }, codeOf(to.userId)));
  }
  if (reviewerId) {
    const volunteers = contract.closedToVolunteers ? "refused" : refusesOnlyVolunteers(contract.kind) ? "with_other_access" : "allowed";
    out.push(composeAccessHeld(c.db, c.tenant, { userId: reviewerId, asRequester: reviewerId === actor?.userId, reviews: { volunteers }, worksIn: contract.worksIn }, codeOf(reviewerId)));
  }
  return out;
}

/** A refusal `send` returned, as the move's outcome. */
const refused_ = (r: TaskRefusal | TaskHookRefusal) => (r instanceof TaskHookRefusal ? refuseHook(r) : refuse(r));

/** Runs a hook; a `TaskHookRefusal` it throws comes back as the refusal. */
async function runHook(run: () => Promise<BatchItem<"sqlite">[]>): Promise<BatchItem<"sqlite">[] | TaskHookRefusal> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof TaskHookRefusal) return e;
    throw e;
  }
}

/** Tells the people a committed move named (`to`, as its batch wrote it); never throws. */
async function notify(c: EnvelopeContext, kind: TaskNotificationKind, taskId: string, to: TaskAudience | null, ruling?: TaskRuling): Promise<void> {
  if (to === null) return;
  await enqueueTaskNotifications(c.db, { kind, taskId, actorUserId: c.actor?.userId ?? null, to, now: c.now, ruling });
}

/** The doer a move kept: the assignee it read and guarded by `write_id`. */
const doer = (task: TaskRow): TaskAudience | null => (task.assigneeId ? { userId: task.assigneeId } : null);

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
    /** Statements the caller's write adds to the filing's batch, such as its activity row. */
    also?: BatchItem<"sqlite">[];
    /** What a kind whose facts are not in the subject alone reads them from (`SubjectContext`). */
    payload?: unknown;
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
  const facts = await contract.readSubject(c.db, c.tenant, input.subject, input.payload === undefined ? undefined : { payload: input.payload });
  if (!facts) return refuse("subject_not_found");
  const startable = contract.startableSql?.(c.tenant.id, input.subject, { ...(input.payload === undefined ? {} : { payload: input.payload }), projectId: input.projectId }) ?? null;
  if (startable) {
    const now = await c.db.select({ ok: sql<number>`CASE WHEN ${startable} THEN 1 ELSE 0 END` }).from(sql`(SELECT 1)`).get();
    if (Number(now?.ok ?? 0) !== 1) return refuse("subject_state");
  }
  if (!(await mayFile(c.actor, contract, facts, { projectId: input.projectId }, { db: c.db, tenant: c.tenant }))) return refuse("not_allowed");

  const originUserId = input.origin.kind === "program" ? (input.originUserId ?? c.actor?.userId ?? null) : (c.actor?.userId ?? input.originUserId ?? null);
  if (input.origin.kind !== "program" && originUserId === null) return refuse("not_allowed");
  const originLabel = input.origin.kind === "program" ? input.origin.label : null;
  const originRef = input.origin.kind === "member_proposal" || input.origin.kind === "thread" ? input.origin.ref : null;

  let assignedBy: string | null = null;
  if (input.assignTo) {
    assignedBy = c.actor?.userId ?? originUserId;
    // A person who may take work may file a task given to themself, as a take from the backlog.
    const take = !!c.actor && input.assignTo.userId === c.actor.userId && mayTake(c.actor) && !c.actor.noStanding;
    if (c.actor && !take && !mayAssign(c.actor, { projectId: input.projectId, module: contract.module })) return refuse("not_allowed");
    if (assignedBy === null) return refuse("not_allowed");
    if (!mayGiveTo(c.tenant, contract, input.assignTo)) return refuse("not_for_volunteers");
  }
  const reviewerId = input.reviewerId ?? null;
  // Only someone who may assign the work names its reviewer.
  if (reviewerId !== null && c.actor && !mayAssign(c.actor, { projectId: input.projectId, module: contract.module })) return refuse("not_allowed");
  if (reviewerId !== null && input.assignTo && reviewerId === input.assignTo.userId) return refuse("self_review");
  if (!(await allMayDo(c, contract, [input.assignTo?.userId])) || !(await mayBeNamed(c, contract, reviewerId))) return refuse("not_allowed");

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
    ...composeHeld(c, contract, [input.projectId], { to: input.assignTo, reviewerId }),
    // The subject is asked again here, so one deleted or moved since it
    // was read refuses the filing.
    ...(startable ? [composeBatchGuard(c.db, startable, SUBJECT_NOT_STARTABLE)] : []),
    insert,
    composeBatchGuard(c.db, sql`EXISTS (SELECT 1 FROM tasks WHERE id = ${id})`, SUBJECT_HAS_TASK),
    ...composeTaskRecords(c, id, facts.records),
    composeEvent(c, id, { event: "filed", from: null, to: "backlog" }, originLabel),
  ];
  if (input.assignTo) {
    statements.push(composeEvent(c, id, { event: "assigned", from: "backlog", to: "assigned", named: input.assignTo.userId }, originLabel));
  }
  if (reviewerId !== null) statements.push(composeEvent(c, id, { event: "reviewer_set", from: state, to: state, named: reviewerId }, originLabel));
  statements.push(...(input.also ?? []));
  const refused = await send(c, statements);
  if (refused) return refused_(refused);
  if (input.assignTo) await notify(c, "task_assigned", id, { userId: input.assignTo.userId });
  return { ok: true, taskId: id };
}

/**
 * The task's covered records in one statement, whatever their number:
 * the list goes as one JSON parameter.
 */
function composeTaskRecords(c: EnvelopeContext, taskId: string, records: SubjectFacts["records"]): BatchItem<"sqlite">[] {
  if (records.length === 0) return [];
  const list = JSON.stringify(records.map((r) => ({ t: r.type, i: r.id, a: r.access, d: r.descriptionId ?? null })));
  return [
    c.db
      .insert(taskRecords)
      .select(sql`SELECT ${taskId}, json_extract(j.value, '$.t'), json_extract(j.value, '$.i'), json_extract(j.value, '$.a'), json_extract(j.value, '$.d') FROM json_each(${list}) j`),
  ];
}

/**
 * `INSERT INTO <table> SELECT <values> WHERE <condition>`: one row,
 * written only when the condition holds as the batch runs. Every column
 * of the table takes the value given, or NULL.
 */
export function composeInsertWhere(db: DrizzleD1Database<any>, table: any, values: Record<string, unknown>, condition: SQL): BatchItem<"sqlite"> {
  const keys = Object.keys(getTableColumns(table));
  const list = sql.join(keys.map((k) => (values[k] === undefined || values[k] === null ? sql`NULL` : sql`${values[k]}`)), sql`, `);
  return db.insert(table).select(sql`SELECT ${list} WHERE ${condition}`);
}

/** At most this many subjects are filed in one `fileTasks` call. */
export const FILE_TASKS_MAX = 50;

/**
 * Files one task of a kind on each subject given, in reads that do not
 * grow with the number of subjects and one batch: the checks `fileTask`
 * makes once for all (capability, kind, project, who may file, assign
 * and review), the subjects' facts in one read (`readSubjects`, else one
 * `readSubject` each), whether each is startable in one read, then one
 * batch in which each task is written only if its subject has no open
 * task of the kind and is still startable, and its records, events and
 * the caller's rows (`alsoFor`, given the SQL that is true once the
 * task is written) only if the task was. A subject whose task was not
 * written is skipped, without stopping the rest; the filed and skipped
 * subjects come back. Assigned filings notify their assignee each.
 */
export async function fileTasks(
  c: EnvelopeContext,
  input: {
    kind: string;
    projectId: string;
    subjects: readonly SubjectRef[];
    origin: TaskOrigin;
    originUserId?: string | null;
    assignTo?: TaskPerson;
    reviewerId?: string;
    alsoFor?: (subject: SubjectRef, filed: SQL) => BatchItem<"sqlite">[];
  },
): Promise<TaskOutcome<{ filed: string[]; skipped: string[] }>> {
  if (input.subjects.length > FILE_TASKS_MAX) throw new Error(`fileTasks takes at most ${FILE_TASKS_MAX} subjects`);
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
  if (input.subjects.some((r) => !contract.subjectTypes.includes(r.type))) return refuse("subject_type");
  if (input.subjects.length === 0) return { ok: true, filed: [], skipped: [] };

  const originUserId = input.origin.kind === "program" ? (input.originUserId ?? c.actor?.userId ?? null) : (c.actor?.userId ?? input.originUserId ?? null);
  if (input.origin.kind !== "program" && originUserId === null) return refuse("not_allowed");
  const originLabel = input.origin.kind === "program" ? input.origin.label : null;
  const originRef = input.origin.kind === "member_proposal" || input.origin.kind === "thread" ? input.origin.ref : null;
  const assigner = c.actor ? mayAssign(c.actor, { projectId: input.projectId, module: contract.module }) : true;
  // Who may file, when the kind does not say: whoever may assign.
  if (!contract.mayFile && !assigner) return refuse("not_allowed");
  let assignedBy: string | null = null;
  if (input.assignTo) {
    assignedBy = c.actor?.userId ?? originUserId;
    if (!assigner || assignedBy === null) return refuse("not_allowed");
    if (!mayGiveTo(c.tenant, contract, input.assignTo)) return refuse("not_for_volunteers");
  }
  const reviewerId = input.reviewerId ?? null;
  if (reviewerId !== null && !assigner) return refuse("not_allowed");
  if (reviewerId !== null && input.assignTo && reviewerId === input.assignTo.userId) return refuse("self_review");
  if (!(await allMayDo(c, contract, [input.assignTo?.userId])) || !(await mayBeNamed(c, contract, reviewerId))) return refuse("not_allowed");

  // The subjects' facts, in one read where the kind offers it.
  const facts = new Map<string, SubjectFacts>();
  if (contract.readSubjects) {
    for (const [id, f] of await contract.readSubjects(c.db, c.tenant, input.subjects)) facts.set(id, f);
  } else {
    for (const r of input.subjects) {
      const f = await contract.readSubject(c.db, c.tenant, r);
      if (f) facts.set(r.id, f);
    }
  }
  const candidates: SubjectRef[] = [];
  for (const r of input.subjects) {
    if (facts.has(r.id) && (await mayFile(c.actor, contract, facts.get(r.id)!, { projectId: input.projectId }, { db: c.db, tenant: c.tenant }))) candidates.push(r);
  }
  if (candidates.length === 0) return { ok: true, filed: [], skipped: input.subjects.map((r) => r.id) };

  // Whether each is startable, in one read.
  let startable = candidates;
  if (contract.startableSql) {
    const fields = Object.fromEntries(candidates.map((r, i) => [`s${i}`, sql<number>`CASE WHEN ${contract.startableSql!(c.tenant.id, r)} THEN 1 ELSE 0 END`]));
    const row = (await c.db.select(fields).from(sql`(SELECT 1)`).get()) as Record<string, unknown> | undefined;
    startable = candidates.filter((_, i) => Number(row?.[`s${i}`] ?? 0) === 1);
  }

  const openStates = sql.join(OPEN_TASK_STATES.map((st) => sql`${st}`), sql`, `);
  const state: TaskState = input.assignTo ? "assigned" : "backlog";
  const statements: BatchItem<"sqlite">[] = composeHeld(c, contract, [input.projectId], { to: input.assignTo, reviewerId });
  const ids = new Map<string, string>();
  for (const ref of startable) {
    const f = facts.get(ref.id)!;
    const id = crypto.randomUUID();
    ids.set(ref.id, id);
    const values: Record<keyof TaskRow, SQL> = {
      id: sql`${id}`,
      tenantId: sql`${c.tenant.id}`,
      projectId: sql`${input.projectId}`,
      kind: sql`${contract.kind}`,
      subjectType: sql`${ref.type}`,
      subjectId: sql`${ref.id}`,
      volumeDescriptionId: sql`${f.volumeDescriptionId}`,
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
    const free: SQL = contract.oneOpenPerSubject
      ? sql`NOT EXISTS (SELECT 1 FROM tasks WHERE tenant_id = ${c.tenant.id} AND kind = ${contract.kind} AND subject_type = ${ref.type} AND subject_id = ${ref.id} AND state IN (${openStates}))`
      : sql`1`;
    const still = contract.startableSql ? contract.startableSql(c.tenant.id, ref) : sql`1`;
    statements.push(c.db.insert(tasks).select(sql`SELECT ${selectList(values)} WHERE ${free} AND ${still}`));
    const filed = sql`EXISTS (SELECT 1 FROM tasks WHERE id = ${id})`;
    for (const r of f.records) statements.push(composeInsertWhere(c.db, taskRecords, { taskId: id, recordType: r.type, recordId: r.id, access: r.access, descriptionId: r.descriptionId }, filed));
    const event = (e: EventSpec) =>
      composeInsertWhere(
        c.db,
        taskEvents,
        {
          id: crypto.randomUUID(),
          taskId: id,
          event: e.event,
          actorUserId: c.actor ? c.actor.userId : null,
          actorLabel: c.actor ? null : originLabel,
          namedUserId: e.named ?? null,
          fromState: e.from,
          toState: e.to,
          note: null,
          result: null,
          createdAt: c.now,
        },
        filed,
      );
    statements.push(event({ event: "filed", from: null, to: "backlog" }));
    if (input.assignTo) statements.push(event({ event: "assigned", from: "backlog", to: "assigned", named: input.assignTo.userId }));
    if (reviewerId !== null) statements.push(event({ event: "reviewer_set", from: state, to: state, named: reviewerId }));
    statements.push(...(input.alsoFor?.(ref, filed) ?? []));
  }
  if (startable.length > 0) {
    const refused = await send(c, statements);
    if (refused) return refused_(refused);
  }

  const written = new Set<string>();
  const taskIds = [...ids.values()];
  if (taskIds.length > 0) {
    for (const r of await c.db.select({ id: tasks.id }).from(tasks).where(inArray(tasks.id, taskIds)).all()) written.add(r.id);
  }
  const filed = input.subjects.filter((r) => written.has(ids.get(r.id) ?? "")).map((r) => r.id);
  const filedSet = new Set(filed);
  if (input.assignTo) {
    for (const subjectId of filed) await notify(c, "task_assigned", ids.get(subjectId)!, { userId: input.assignTo.userId });
  }
  return { ok: true, filed, skipped: input.subjects.filter((r) => !filedSet.has(r.id)).map((r) => r.id) };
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
  return l.contract.readSubject(c.db, c.tenant, { type: l.task.subjectType, id: l.task.subjectId }, { task: l.task });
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

function hookContext<R>(
  c: EnvelopeContext,
  l: Loaded,
  f: SubjectFacts,
  result: R | null,
  reviewedBy: string | null,
  diagnoses: Diagnoses,
  note: string | null = null,
  amendments: Array<Record<string, unknown>> | null = null,
): HookContext<R> {
  return {
    task: l.task,
    tenant: c.tenant,
    facts: f,
    result,
    actor: l.actor,
    journal: { taskId: l.task.id, userId: l.task.assigneeId ?? l.actor.userId, reviewedBy, now: c.now },
    note,
    now: c.now,
    whenRefused: (d) => {
      diagnoses.push(d);
    },
    amendResult: (fields) => {
      amendments?.push(fields);
    },
  };
}

/** The result with the fields the hooks added (`HookContext.amendResult`), as the move stores it. */
function amendedResult(result: unknown, amendments: ReadonlyArray<Record<string, unknown>>): string | null {
  if (result === null) return null;
  if (amendments.length === 0 || typeof result !== "object" || Array.isArray(result)) return JSON.stringify(result);
  const out: Record<string, unknown> = { ...(result as Record<string, unknown>) };
  for (const a of amendments) {
    for (const [k, v] of Object.entries(a)) {
      if (v === undefined) delete out[k];
      else out[k] = v;
    }
  }
  return JSON.stringify(out);
}

/** Whether everyone named, of those given, can open the kind's work (`mayDo`). */
async function allMayDo(c: EnvelopeContext, contract: TaskKindContract<any>, named: ReadonlyArray<string | null | undefined>): Promise<boolean> {
  const ids = named.filter((id): id is string => !!id);
  if (!contract.mayDo || ids.length === 0) return true;
  const able = await contract.mayDo(c.db, c.tenant, ids);
  return ids.every((id) => able.has(id));
}

/** Whether the person given, if any, can review the kind's work now. */
const mayBeNamed = async (c: EnvelopeContext, contract: TaskKindContract<any>, userId: string | null | undefined): Promise<boolean> =>
  !userId || (await ableToReview(c.db, c.tenant, contract, [userId])).has(userId);

/** Who reviews work just submitted: its named reviewer while they can, else no one by name; never one beside the stewards' pool. */
const reviewerAtSubmission = (task: TaskRow, pool: TaskReviewerPool | null, able: ReadonlySet<string>): string | null =>
  pool === null && task.reviewerId !== null && able.has(task.reviewerId) ? task.reviewerId : null;

/** The event of a reviewer cleared at submission because they can no longer review; none when the pool took their place, or no one was named. */
const composeCleared = (c: EnvelopeContext, task: TaskRow, pool: TaskReviewerPool | null, reviewerId: string | null): BatchItem<"sqlite">[] =>
  pool === null && task.reviewerId !== null && reviewerId === null ? [composeEvent(c, task.id, { event: "reviewer_set", from: "in_review", to: "in_review", named: null })] : [];

/** Who hears that submitted work waits for review. */
const reviewAudience = (c: EnvelopeContext, contract: TaskKindContract<any>, pool: TaskReviewerPool | null, reviewerId: string | null): TaskAudience =>
  reviewerId !== null && pool === null
    ? { userId: reviewerId }
    : { ...(pool ? { reviewerPool: pool } : { projectLeads: true as const }), able: (ids) => ableToReview(c.db, c.tenant, contract, ids) };

/** The stored reviewer a task keeps when it is given to someone, or ruled by them: none where only the federation's stewards review it. */
const reviewerOnGiving = async (c: EnvelopeContext, l: Loaded): Promise<string | null> =>
  l.task.reviewerId === null || l.task.stewardRequired || (await facts(c, l))?.scope === "federation" ? null : l.task.reviewerId;

const isAssigner = (l: Loaded) => mayAssign(l.actor, { projectId: l.task.projectId, module: l.contract.module });

export async function assignTask(
  c: EnvelopeContext,
  input: { taskId: string; to: TaskPerson; reviewerId?: string | null; expectedWriteId: string; also?: BatchItem<"sqlite">[] },
): Promise<TaskOutcome> {
  const from = ["backlog", "assigned", "sent_back"] as const;
  const l = await load(c, input.taskId, input.expectedWriteId, from);
  if (typeof l === "string") return refuse(l);
  const take = input.to.userId === l.actor.userId;
  const assigner = isAssigner(l);
  const allowed = assigner || (take && mayTakeNow(c.tenant, l.contract, l.actor, l.task));
  if (!allowed) return refuse("not_allowed");
  // A take never changes the reviewer: only someone who may assign the work names or clears one.
  if (!assigner && input.reviewerId !== undefined) return refuse("not_allowed");
  if (!mayGiveTo(c.tenant, l.contract, input.to)) return refuse("not_for_volunteers");
  if (!(await allMayDo(c, l.contract, [input.to.userId])) || !(await mayBeNamed(c, l.contract, input.reviewerId))) return refuse("not_allowed");
  const reviewerId = input.reviewerId === undefined ? await reviewerOnGiving(c, l) : input.reviewerId;
  if (reviewerId !== null && reviewerId === input.to.userId) return refuse("self_review");
  // Whether the person named is a steward is not known here; a task that needs one gets its reviewer from the stewards.
  if (l.task.stewardRequired && input.reviewerId) return refuse("steward_required");
  const to: TaskState = l.task.state === "sent_back" ? "sent_back" : "assigned";
  const statements = [
    ...composeHeld(c, l.contract, [l.task.projectId], { to: input.to, reviewerId: input.reviewerId }),
    ...composeMove(c, l.task, from, { assigneeId: input.to.userId, assignedBy: l.actor.userId, assignedAt: c.now, reviewerId, state: to }),
    composeEvent(c, l.task.id, { event: "assigned", from: l.task.state, to, named: input.to.userId }),
  ];
  if (reviewerId !== l.task.reviewerId) {
    statements.push(composeEvent(c, l.task.id, { event: "reviewer_set", from: to, to, named: reviewerId }));
  }
  statements.push(...(input.also ?? []));
  const refused = await send(c, statements);
  if (refused) return refused_(refused);
  await notify(c, "task_assigned", l.task.id, { userId: input.to.userId });
  return { ok: true };
}

/**
 * Takes a task in progress from its doer and gives it to another person,
 * or to the assigner themself (`takeOverTask`): only someone who may
 * assign the work, in one batch guarded by the write id read. The task
 * goes back to `assigned` under the new doer, with the events of a
 * release (carrying `note`) and an assignment; nothing the kind keeps
 * for the task (a capture review's drafts) is touched, so the new doer
 * carries on from it.
 */
export async function takeOverTask(
  c: EnvelopeContext,
  input: { taskId: string; to: TaskPerson; note: string; expectedWriteId: string },
): Promise<TaskOutcome> {
  const from = ["in_progress"] as const;
  const l = await load(c, input.taskId, input.expectedWriteId, from);
  if (typeof l === "string") return refuse(l);
  if (!isAssigner(l)) return refuse("not_allowed");
  if (!hasNote(input.note)) return refuse("note_required");
  if (!mayGiveTo(c.tenant, l.contract, input.to)) return refuse("not_for_volunteers");
  if (!(await allMayDo(c, l.contract, [input.to.userId]))) return refuse("not_allowed");
  const reviewerId = await reviewerOnGiving(c, l);
  if (reviewerId === input.to.userId) return refuse("self_review");
  const refused = await send(c, [
    ...composeHeld(c, l.contract, [l.task.projectId], { to: input.to }),
    ...composeMove(c, l.task, from, { assigneeId: input.to.userId, assignedBy: l.actor.userId, assignedAt: c.now, reviewerId, state: "assigned" }),
    composeEvent(c, l.task.id, { event: "released", from: "in_progress", to: "backlog", named: l.task.assigneeId, note: input.note }),
    composeEvent(c, l.task.id, { event: "assigned", from: "backlog", to: "assigned", named: input.to.userId }),
    ...(reviewerId !== l.task.reviewerId ? [composeEvent(c, l.task.id, { event: "reviewer_set", from: "assigned", to: "assigned", named: null })] : []),
  ]);
  if (refused) return refused_(refused);
  await notify(c, "task_assigned", l.task.id, { userId: input.to.userId });
  return { ok: true };
}

export async function releaseTask(
  c: EnvelopeContext,
  input: { taskId: string; note?: string; expectedWriteId: string; also?: BatchItem<"sqlite">[] },
): Promise<TaskOutcome> {
  const from = ["assigned", "in_progress"] as const;
  const l = await load(c, input.taskId, input.expectedWriteId, from);
  if (typeof l === "string") return refuse(l);
  // An assigner releases whatever their own standing; the doer alone
  // does not, as a volunteer with the volunteers switch off.
  const assigner = isAssigner(l);
  if (l.task.assigneeId !== l.actor.userId && !assigner) return refuse("not_allowed");
  if (!assigner && volunteerSwitchedOff(c.tenant, l.actor)) return refuse("volunteers_off");
  if (l.contract.releaseNote === "required" && !hasNote(input.note)) return refuse("note_required");
  const refused = await send(c, [
    ...composeHeld(c, l.contract, [l.task.projectId]),
    ...composeMove(c, l.task, from, { assigneeId: null, assignedBy: null, assignedAt: null, state: "backlog" }),
    composeEvent(c, l.task.id, { event: "released", from: l.task.state, to: "backlog", named: l.task.assigneeId, note: hasNote(input.note) ? input.note : null }),
    ...(input.also ?? []),
  ]);
  return refused ? refused_(refused) : { ok: true };
}

export async function withdrawTask(
  c: EnvelopeContext,
  input: { taskId: string; note: string; expectedWriteId: string; also?: BatchItem<"sqlite">[] },
): Promise<TaskOutcome> {
  const l = await load(c, input.taskId, input.expectedWriteId, OPEN_TASK_STATES);
  if (typeof l === "string") return refuse(l);
  if (!isAssigner(l)) return refuse("not_allowed");
  if (!hasNote(input.note)) return refuse("note_required");
  const hooks: BatchItem<"sqlite">[] = [];
  if (l.contract.onWithdraw) {
    // A subject that cannot be read (merged away, deleted) does not keep its task open.
    const f = (await facts(c, l)) ?? { ref: { type: l.task.subjectType, id: l.task.subjectId }, scope: "workspace" as const, volumeDescriptionId: null, records: [], label: "" };
    const run = await runHook(() => l.contract.onWithdraw!(c.db, hookContext(c, l, f, null, null, [], input.note)));
    if (run instanceof TaskHookRefusal) return refuseHook(run);
    hooks.push(...run);
  }
  const refused = await send(c, [
    ...composeHeld(c, l.contract, [l.task.projectId]),
    ...composeMove(c, l.task, OPEN_TASK_STATES, { state: "withdrawn", closedAt: c.now }),
    composeEvent(c, l.task.id, { event: "withdrawn", from: l.task.state, to: "withdrawn", note: input.note }),
    ...hooks,
    ...(input.also ?? []),
  ]);
  return refused ? refused_(refused) : { ok: true };
}

/** Withdrawn on behalf of a program, in the caller's batch (`./program-withdraw.ts`). */
export { composeProgramWithdrawWhere } from "./program-withdraw";

/**
 * Which description tasks belong to a volume whose entries are gone:
 * the task covers the volume (its `read` record) and its entry no
 * longer exists. For a batch that deletes entries, after the deletes.
 */
export function orphanDescriptionTasksSql(tenantId: string, volumeId: string, descriptionKind: string): SQL {
  return sql`tasks.tenant_id = ${tenantId} AND tasks.kind = ${descriptionKind} AND tasks.subject_type = 'entry'
    AND EXISTS (SELECT 1 FROM task_records r WHERE r.task_id = tasks.id AND r.record_type = 'volume' AND r.record_id = ${volumeId})
    AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.id = tasks.subject_id)`;
}

// ---------------------------------------------------------------------------
// Doing and reviewing
// ---------------------------------------------------------------------------

/** The result a review-first task holds, parsed with its kind's schema; null for a review-after kind. */
function heldResult(l: Loaded): unknown {
  if (!l.contract.result || l.task.result === null) return null;
  return l.contract.result.parse(JSON.parse(l.task.result));
}

/** The facts with the scope of the result, for a kind whose answers differ in it (`resultScopes`). */
const scopedTo = async (c: EnvelopeContext, l: Loaded, f: SubjectFacts, result: unknown): Promise<SubjectFacts> =>
  l.contract.resultScopes && result !== null ? { ...f, scope: (await l.contract.resultScopes(c.db, c.tenant, [result]))[0] } : f;

export async function startTask(
  c: EnvelopeContext,
  input: { taskId: string; expectedWriteId: string; also?: BatchItem<"sqlite">[] },
): Promise<TaskOutcome> {
  const from = ["assigned", "sent_back"] as const;
  const l = await load(c, input.taskId, input.expectedWriteId, from);
  if (typeof l === "string") return refuse(l);
  if (l.task.assigneeId !== l.actor.userId || l.actor.noStanding) return refuse("not_allowed");
  if (volunteerSwitchedOff(c.tenant, l.actor)) return refuse("volunteers_off");
  const refused = await send(c, [
    ...composeHeld(c, l.contract, [l.task.projectId]),
    ...composeMove(c, l.task, from, { state: "in_progress" }),
    composeEvent(c, l.task.id, { event: "started", from: l.task.state, to: "in_progress" }),
    ...(input.also ?? []),
  ]);
  return refused ? refused_(refused) : { ok: true };
}

export async function submitTask(
  c: EnvelopeContext,
  input: { taskId: string; result?: unknown; note?: string; expectedWriteId: string },
): Promise<TaskOutcome> {
  const from = ["assigned", "in_progress", "sent_back"] as const;
  const l = await load(c, input.taskId, input.expectedWriteId, from);
  if (typeof l === "string") return refuse(l);
  if (l.task.assigneeId !== l.actor.userId || l.actor.noStanding) return refuse("not_allowed");
  if (volunteerSwitchedOff(c.tenant, l.actor)) return refuse("volunteers_off");
  // Someone given the work before they became a volunteer does not finish a kind closed to volunteers.
  if (l.contract.closedToVolunteers && l.actor.standing === "volunteer") return refuse("not_for_volunteers");
  const read = await facts(c, l);
  if (!read) return refuse("subject_not_found");

  let result: unknown = null;
  if (l.contract.review === "first") {
    const parsed = l.contract.result!.safeParse(input.result);
    if (!parsed.success) return refuse("invalid_result");
    if (l.contract.checkResult && (await l.contract.checkResult(c.db, l.task, parsed.data)).length > 0) return refuse("invalid_result");
    result = parsed.data;
  } else if (!(await l.contract.isDone!(c.db, c.tenant, read.ref))) {
    return refuse("not_done");
  }
  const f = await scopedTo(c, l, read, result);
  const stored = result === null ? null : JSON.stringify(result);
  // A doer whose answer the kind would not have applied on their own say goes to review whatever their standing.
  const review = decideReview(l.actor, f.scope, l.contract.mayApply ? l.contract.mayApply(l.actor, f, result) : true);
  const note = hasNote(input.note) ? input.note : null;
  const diagnoses: Diagnoses = [];
  const amendments: Array<Record<string, unknown>> = [];
  const ctx = hookContext(c, l, f, result, null, diagnoses, note, amendments);
  const submitted = l.contract.onSubmit ? await runHook(() => l.contract.onSubmit!(c.db, ctx)) : [];
  if (submitted instanceof TaskHookRefusal) return refuseHook(submitted);
  const hooks: BatchItem<"sqlite">[] = submitted;

  let statements: BatchItem<"sqlite">[];
  const able = review.required && l.task.reviewerId !== null ? await ableToReview(c.db, c.tenant, l.contract, [l.task.reviewerId]) : new Set<string>();
  const reviewerId = reviewerAtSubmission(l.task, review.pool, able);
  if (review.required) {
    statements = [
      ...composeMove(c, l.task, from, {
        state: "in_review",
        reviewRequired: true,
        reviewOutcome: null,
        // The pool and a named reviewer cannot stand together; work for the pool goes to any steward.
        reviewerPool: review.pool,
        reviewerId,
        stewardRequired: review.pool !== null,
        result: stored,
      }),
      composeEvent(c, l.task.id, { event: "submitted", from: l.task.state, to: "in_review", note, result: stored }),
      ...composeCleared(c, l.task, review.pool, reviewerId),
      ...hooks,
    ];
  } else {
    const applied = await runHook(() => l.contract.onApply(c.db, ctx));
    if (applied instanceof TaskHookRefusal) return refuseHook(applied);
    hooks.push(...applied);
    const final = amendedResult(result, amendments);
    statements = [
      ...composeMove(c, l.task, from, { state: "done", reviewRequired: false, reviewOutcome: null, reviewerPool: null, stewardRequired: false, result: final, closedAt: c.now }),
      composeEvent(c, l.task.id, { event: "submitted", from: l.task.state, to: "done", note, result: final }),
      ...hooks,
    ];
  }
  const refused = await send(c, [...composeHeld(c, l.contract, [l.task.projectId]), ...statements], diagnoses);
  if (refused) return refused_(refused);
  if (review.required) await notify(c, "task_in_review", l.task.id, reviewAudience(c, l.contract, review.pool, reviewerId));
  return { ok: true };
}

/** Why `actor` may not review: the doer never may; a task that needs a steward needs one, whoever is named. */
function reviewRefusal(c: EnvelopeContext, l: Loaded): TaskRefusal | null {
  if (l.task.assigneeId === l.actor.userId || l.actor.noStanding) return "not_allowed";
  // A volunteer reviews nothing with the volunteers switch off, even when named.
  if (volunteerSwitchedOff(c.tenant, l.actor)) return "volunteers_off";
  if (l.task.stewardRequired && !l.actor.isSteward) return "steward_required";
  if (mayReview(l.actor, l.task, l.contract)) return null;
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
  const read = await facts(c, l);
  if (!read) return refuse("subject_not_found");

  const edited = input.editedResult !== undefined;
  let result: unknown;
  if (edited) {
    if (!l.contract.result) return refuse("invalid_result");
    const parsed = l.contract.result.safeParse(input.editedResult);
    if (!parsed.success) return refuse("invalid_result");
    if (l.contract.checkResult && (await l.contract.checkResult(c.db, l.task, parsed.data)).length > 0) return refuse("invalid_result");
    if (!hasNote(input.note)) return refuse("note_required");
    result = parsed.data;
  } else {
    result = heldResult(l);
  }
  const f = await scopedTo(c, l, read, result);
  // A result the kind keeps for some approvers (a merge, a split) is refused to the rest.
  if (l.contract.mayApply && !l.contract.mayApply(l.actor, f, result)) return refuse("not_allowed");
  const outcome: TaskReviewOutcome = edited ? "edited" : "approved";
  const diagnoses: Diagnoses = [];
  const amendments: Array<Record<string, unknown>> = [];
  const hooks = await runHook(() => l.contract.onApply(c.db, hookContext(c, l, f, result, l.actor.userId, diagnoses, hasNote(input.note) ? input.note : null, amendments)));
  if (hooks instanceof TaskHookRefusal) return refuseHook(hooks);
  const stored = amendedResult(result, amendments);
  const refused = await send(c, [
    ...composeHeld(c, l.contract, [l.task.projectId]),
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
  ], diagnoses);
  if (refused) return refused_(refused);
  await notify(c, "task_approved", l.task.id, doer(l.task), { event: outcome, note: hasNote(input.note) ? input.note : null, result: stored, label: f.label });
  return { ok: true };
}

export async function sendBackTask(c: EnvelopeContext, input: { taskId: string; note: string; expectedWriteId: string }): Promise<TaskOutcome> {
  const from = ["in_review"] as const;
  const l = await load(c, input.taskId, input.expectedWriteId, from);
  if (typeof l === "string") return refuse(l);
  const refusal = reviewRefusal(c, l);
  if (refusal) return refuse(refusal);
  if (!hasNote(input.note)) return refuse("note_required");
  const hooks: BatchItem<"sqlite">[] = [];
  // The subject as it reads at the ruling, which the notification names.
  const ruled = await facts(c, l);
  if (l.contract.onSendBack) {
    const f = ruled;
    if (!f) return refuse("subject_not_found");
    const run = await runHook(() => l.contract.onSendBack!(c.db, hookContext(c, l, f, heldResult(l), null, [], input.note)));
    if (run instanceof TaskHookRefusal) return refuseHook(run);
    hooks.push(...run);
  }
  const refused = await send(c, [
    ...composeHeld(c, l.contract, [l.task.projectId]),
    ...composeMove(c, l.task, from, { state: "sent_back", reviewOutcome: "sent_back" }),
    composeEvent(c, l.task.id, { event: "sent_back", from: "in_review", to: "sent_back", note: input.note }),
    ...hooks,
  ]);
  if (refused) return refused_(refused);
  await notify(c, "task_sent_back", l.task.id, doer(l.task), { event: "sent_back", note: input.note, result: l.task.result, label: ruled?.label ?? null });
  return { ok: true };
}

export async function setReviewer(
  c: EnvelopeContext,
  input: { taskId: string; reviewerId: string | null; expectedWriteId: string; also?: BatchItem<"sqlite">[] },
): Promise<TaskOutcome> {
  const l = await load(c, input.taskId, input.expectedWriteId, OPEN_TASK_STATES);
  if (typeof l === "string") return refuse(l);
  if (input.reviewerId !== null && input.reviewerId === l.task.assigneeId) return refuse("self_review");
  const claim =
    input.reviewerId === l.actor.userId &&
    l.task.state === "in_review" &&
    l.task.reviewerId === null &&
    (mayClaimUnnamed(l.actor, l.task.projectId) || (l.task.reviewerPool === null && !!l.contract.mayReviewKind?.(l.actor)));
  if (l.task.stewardRequired && input.reviewerId !== null) {
    // Work that needs a steward is reviewed by one: only a steward can name themself, from the pool.
    if (!(claim && l.actor.isSteward)) return refuse("steward_required");
  } else if (!claim && !isAssigner(l)) {
    return refuse("not_allowed");
  }
  if (!(await mayBeNamed(c, l.contract, input.reviewerId))) return refuse("not_allowed");
  // Clearing the reviewer of a task that needs a steward returns it to the pool.
  const pool = input.reviewerId !== null ? null : l.task.stewardRequired ? "federation_stewards" : l.task.reviewerPool;
  const refused = await send(c, [
    ...composeHeld(c, l.contract, [l.task.projectId], { reviewerId: input.reviewerId }),
    ...composeMove(c, l.task, OPEN_TASK_STATES, { reviewerId: input.reviewerId, reviewerPool: pool }),
    composeEvent(c, l.task.id, { event: "reviewer_set", from: l.task.state, to: l.task.state, named: input.reviewerId }),
    ...(input.also ?? []),
  ]);
  if (refused) return refused_(refused);
  // A reviewer named on work already waiting hears of it; one named earlier hears at submission.
  if (input.reviewerId !== null && l.task.state === "in_review") await notify(c, "task_in_review", l.task.id, { userId: input.reviewerId });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Group rulings
// ---------------------------------------------------------------------------

/** At most this many tasks are ruled, or approved, in one group move. */
export const GROUP_MAX = 50;

export type GroupLeftOut = { taskId: string; reason: "held" | "in_review" | "not_reviewer" | "steward_required" | "your_review" };

export type GroupOutcome =
  | { ok: true; applied: string[]; inReview: string[]; leftOut: GroupLeftOut[] }
  | { ok: false; reason: TaskRefusal | "too_many" | "no_group"; taskIds?: string[] };

/** The open tasks of a kind in a group of the tenant, oldest first. */
async function groupTasks(c: EnvelopeContext, contract: TaskKindContract<any>, groupKey: string): Promise<TaskRow[]> {
  const open = sql.join(OPEN_TASK_STATES.map((st) => sql`${st}`), sql`, `);
  return c.db
    .select()
    .from(tasks)
    .where(sql`tasks.tenant_id = ${c.tenant.id} AND tasks.kind = ${contract.kind} AND tasks.state IN (${open}) AND ${contract.groupWhere!(c.tenant.id, groupKey)}`)
    .orderBy(tasks.createdAt, tasks.id)
    .all();
}

/** Checks a group move's kind and actor; the contract, or the refusal. */
function groupContract(c: EnvelopeContext, kind: string): TaskKindContract<any> | TaskRefusal | "no_group" {
  if (!hasCapability(c.tenant, "work_system")) return "capability_off";
  if (c.actor === null || c.actor.noStanding) return "not_allowed";
  const contract = kindOf(kind, c.kinds ?? TASK_KINDS);
  if (!contract) return "unknown_kind";
  if (!kindAvailable(c.tenant, contract)) return "kind_unavailable";
  if (!contract.groupWhere || contract.review !== "first" || !contract.result) return "no_group";
  if (volunteerSwitchedOff(c.tenant, c.actor)) return "volunteers_off";
  return contract;
}

/**
 * Submits one ruling for every open task of `kind` in the group
 * `groupKey` that the actor may rule, in one batch: a task in the
 * backlog is given to the actor first (who must be able to take it or
 * assign it), and one already the actor's (assigned, in progress or
 * sent back) is submitted as it stands. Each task's copy of the ruling
 * is checked against its own facts (`checkResult` with `group: true`);
 * one that does not fit refuses the whole move, naming the tasks. Each
 * goes to review or is applied without it as `decideReview` says for
 * its own scope, with its own events and hooks, exactly as
 * `submitTask` would write them. A task held by someone else, or
 * already in review, is left out and named, never overwritten; so is a
 * task whose named reviewer is the person ruling (`your_review`), who
 * may not do the work they would review, except where the federation's
 * stewards review it: the reviewer stored there is ignored, and cleared
 * (`reviewerOnGiving`). The kind records, in the same
 * batch, which tasks the ruling covered (`recordGroupRuling`). The
 * batch carries every task's guarded write, so a task moved by another
 * request since it was read refuses the whole move (`changed`): every
 * task of the group is ruled, or none.
 *
 * A volunteer rules a group only when every task of it is already
 * theirs. A group of more than `GROUP_MAX` open tasks is refused.
 */
export async function submitGroupRuling(
  c: EnvelopeContext,
  input: { kind: string; groupKey: string; ruling: unknown; note?: string },
): Promise<GroupOutcome> {
  const contract = groupContract(c, input.kind);
  if (typeof contract === "string") return { ok: false, reason: contract };
  const actor = c.actor!;
  const parsed = contract.result!.safeParse(input.ruling);
  if (!parsed.success) return { ok: false, reason: "invalid_result" };
  const result = parsed.data;

  const all = await groupTasks(c, contract, input.groupKey);
  if (all.length === 0) return { ok: false, reason: "no_group" };
  if (all.length > GROUP_MAX) return { ok: false, reason: "too_many" };

  const leftOut: GroupLeftOut[] = [];
  const mine: TaskRow[] = [];
  for (const t of all) {
    if (t.state === "in_review") leftOut.push({ taskId: t.id, reason: "in_review" });
    // The person named to review a task never does it: it is left out, and says why.
    else if (t.reviewerId === actor.userId && (await reviewerOnGiving(c, { task: t, contract, actor })) !== null) leftOut.push({ taskId: t.id, reason: "your_review" });
    else if (t.state === "backlog" || t.assigneeId === actor.userId) mine.push(t);
    else leftOut.push({ taskId: t.id, reason: "held" });
  }
  const fromBacklog = mine.filter((t) => t.state === "backlog");
  if (fromBacklog.length > 0) {
    if (!mayGiveTo(c.tenant, contract, actor)) return { ok: false, reason: "not_for_volunteers" };
    const refused = fromBacklog.filter((t) => !(mayTake(actor) || mayAssign(actor, { projectId: t.projectId, module: contract.module })));
    if (refused.length > 0) return { ok: false, reason: "not_allowed", taskIds: refused.map((t) => t.id) };
  }
  if (mine.length === 0) return { ok: true, applied: [], inReview: [], leftOut };

  const stored = JSON.stringify(result);
  const note = hasNote(input.note) ? input.note : null;
  const misfits: string[] = [];
  const statements: BatchItem<"sqlite">[] = [];
  const toReview: { taskId: string; to: TaskAudience }[] = [];
  const able = await ableToReview(c.db, c.tenant, contract, [...new Set(mine.flatMap((t) => (t.reviewerId ? [t.reviewerId] : [])))]);
  const applied: string[] = [];
  for (const t of mine) {
    if (contract.checkResult && (await contract.checkResult(c.db, t, result, { group: true })).length > 0) {
      misfits.push(t.id);
      continue;
    }
    const f = await contract.readSubject(c.db, c.tenant, { type: t.subjectType, id: t.subjectId }, { task: t });
    if (!f) return { ok: false, reason: "subject_not_found", taskIds: [t.id] };
    const held: TaskRow = t.state === "backlog" ? { ...t, assigneeId: actor.userId } : t;
    const l: Loaded = { task: held, contract, actor };
    const review = decideReview(actor, f.scope, contract.mayApply ? contract.mayApply(actor, f, result) : true);
    const ctx = hookContext(c, l, f, result, null, [], note);
    const hooks: BatchItem<"sqlite">[] = contract.onSubmit ? await contract.onSubmit(c.db, ctx) : [];
    const from = [t.state] as const;
    const assigned = t.state === "backlog" ? { assigneeId: actor.userId, assignedBy: actor.userId, assignedAt: c.now } : {};
    if (t.state === "backlog") statements.push(composeEvent(c, t.id, { event: "assigned", from: "backlog", to: "assigned", named: actor.userId }));
    const submittedFrom: TaskState = t.state === "backlog" ? "assigned" : t.state;
    if (review.required) {
      const reviewerId = reviewerAtSubmission(t, review.pool, able);
      statements.push(
        ...composeMove(c, t, from, {
          ...assigned,
          state: "in_review",
          reviewRequired: true,
          reviewOutcome: null,
          reviewerPool: review.pool,
          reviewerId,
          stewardRequired: review.pool !== null,
          result: stored,
        }),
        composeEvent(c, t.id, { event: "submitted", from: submittedFrom, to: "in_review", note, result: stored }),
        ...composeCleared(c, t, review.pool, reviewerId),
        ...hooks,
      );
      toReview.push({ taskId: t.id, to: reviewAudience(c, contract, review.pool, reviewerId) });
    } else {
      hooks.push(...(await contract.onApply(c.db, ctx)));
      // Nobody reviews shared work a steward rules, so the reviewer named before the ruling is cleared.
      const cleared = f.scope === "federation" && t.reviewerId !== null;
      statements.push(
        ...composeMove(c, t, from, {
          ...assigned,
          state: "done",
          reviewRequired: false,
          reviewOutcome: null,
          reviewerPool: null,
          stewardRequired: false,
          ...(cleared ? { reviewerId: null } : {}),
          result: stored,
          closedAt: c.now,
        }),
        ...(cleared ? [composeEvent(c, t.id, { event: "reviewer_set", from: submittedFrom, to: submittedFrom, named: null })] : []),
        composeEvent(c, t.id, { event: "submitted", from: submittedFrom, to: "done", note, result: stored }),
        ...hooks,
      );
      applied.push(t.id);
    }
  }
  if (misfits.length > 0) return { ok: false, reason: "invalid_result", taskIds: misfits };
  // The tasks the ruling covered, recorded after each task's own hooks.
  if (contract.recordGroupRuling) statements.push(...contract.recordGroupRuling(c.db, mine.map((t) => t.id)));
  const refused = await send(c, [...composeHeld(c, contract, mine.map((t) => t.projectId)), ...statements]);
  if (refused) return { ok: false, reason: refused instanceof TaskHookRefusal ? refused.reason : refused };
  for (const { taskId, to } of toReview) await notify(c, "task_in_review", taskId, to);
  return { ok: true, applied, inReview: toReview.map((r) => r.taskId), leftOut };
}

/**
 * Approves, in one batch, every task of `kind` in the group `groupKey`
 * that waits in review and that the actor may review, each with the
 * result it holds and its own event and hooks, as `approveTask` would.
 * A task not in review is skipped; one the actor may not review (their
 * own, another reviewer's, a steward's) is left out and named. With
 * `expected`, the write id of every task in review the reviewer was
 * shown, a task changed since, or one in review they were not shown,
 * refuses the whole approval (`changed`). As with
 * the ruling, a task moved since it was read refuses the whole move.
 */
export async function approveGroup(
  c: EnvelopeContext,
  input: { kind: string; groupKey: string; note?: string; expected?: Readonly<Record<string, string>> },
): Promise<GroupOutcome> {
  const contract = groupContract(c, input.kind);
  if (typeof contract === "string") return { ok: false, reason: contract };
  const actor = c.actor!;
  const all = await groupTasks(c, contract, input.groupKey);
  if (all.length === 0) return { ok: false, reason: "no_group" };
  if (all.length > GROUP_MAX) return { ok: false, reason: "too_many" };
  // What the reviewer was shown: every task in review, at the write id they saw it at.
  if (input.expected) {
    const inReview = all.filter((t) => t.state === "in_review");
    const stale = inReview.filter((t) => input.expected![t.id] !== t.writeId);
    if (stale.length > 0 || Object.keys(input.expected).length !== inReview.length) {
      return { ok: false, reason: "changed", taskIds: stale.map((t) => t.id) };
    }
  }
  const note = hasNote(input.note) ? input.note : null;
  const leftOut: GroupLeftOut[] = [];
  const statements: BatchItem<"sqlite">[] = [];
  const approved: TaskRow[] = [];
  const labels = new Map<string, string>();
  for (const t of all) {
    if (t.state !== "in_review") continue;
    const l: Loaded = { task: t, contract, actor };
    const refusal = reviewRefusal(c, l);
    if (refusal) {
      leftOut.push({ taskId: t.id, reason: refusal === "steward_required" ? "steward_required" : "not_reviewer" });
      continue;
    }
    const f = await contract.readSubject(c.db, c.tenant, { type: t.subjectType, id: t.subjectId }, { task: t });
    if (!f) return { ok: false, reason: "subject_not_found", taskIds: [t.id] };
    const result = heldResult(l);
    if (contract.mayApply && !contract.mayApply(actor, f, result)) {
      leftOut.push({ taskId: t.id, reason: "not_reviewer" });
      continue;
    }
    const hooks = await contract.onApply(c.db, hookContext(c, l, f, result, actor.userId, [], note));
    statements.push(
      ...composeMove(c, t, ["in_review"], { state: "done", reviewOutcome: "approved", reviewerId: actor.userId, reviewerPool: null, closedAt: c.now }),
      composeEvent(c, t.id, { event: "approved", from: "in_review", to: "done", note }),
      ...hooks,
    );
    approved.push(t);
    labels.set(t.id, f.label);
  }
  if (statements.length > 0) {
    const refused = await send(c, [...composeHeld(c, contract, approved.map((t) => t.projectId)), ...statements]);
    if (refused) return { ok: false, reason: refused instanceof TaskHookRefusal ? refused.reason : refused };
  }
  for (const t of approved) await notify(c, "task_approved", t.id, doer(t), { event: "approved", note: note ?? null, result: t.result, label: labels.get(t.id) ?? null });
  return { ok: true, applied: approved.map((t) => t.id), inReview: [], leftOut };
}

// @version v0.12.0
