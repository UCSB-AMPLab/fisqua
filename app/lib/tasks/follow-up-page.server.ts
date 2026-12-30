/**
 * Task pages — the follow-up of a comment thread
 *
 * This module deals with the page of a follow-up task (`/tareas/:taskId`,
 * dispatched by `./authority-task-page.server.ts`), and with filing one
 * from the Comments page of a record.
 *
 * `loadFollowUpTask` gives the task, its record, the thread it was made
 * from, what was done once it is submitted, the notes the moves carried,
 * and what the person may do. The page opens for whoever opens the
 * record's own page, and is a 404 for anyone else, the task's doer or
 * reviewer included, since it shows the thread.
 *
 * `followUpTaskAction` runs one move through the envelope by `intent`:
 * `take`, `submit` (`text`, what was done), `approve`, `send_back`,
 * `release` and `withdraw`, the last three with a note. A refusal
 * answers `{ ok: false, reason }`.
 *
 * `turnIntoTask` files the task from an open thread, in the workspace's
 * standing project. The instruction, when there is one, is a reply in the
 * thread, written in the filing's batch, so neither is kept without the
 * other. It answers whether the task was filed.
 *
 * @version v0.12.0
 */
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import { ACCESS_REFUSAL_STATUS } from "../access-refusal";
import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import type { RouterContextProvider } from "react-router";
import { tenantContext, userContext } from "../../context";
import { projects, taskEvents } from "../../db/schema";
import { ensureProgramUser } from "../program-user.server";
import { ensureStandingProject } from "../projects.server";
import { actorNames } from "../queries/page.server";
import { RECORD_PATHS, type HistoryRecordType } from "../record-history";
import { areaOf, composeReply, listThreads, readRecord, threadAccess, type ThreadAccess } from "../record-threads.server";
import { loadEffectiveStandings } from "../standings";
import { hasCapability, requireWorkSystem, withFederationCapabilities } from "../tenant";
import { canAdministerArea, canWorkInArea } from "../user-access.server";
import { loadTaskActor } from "./actor.server";
import { canReviewTask } from "./authority-task-page.server";
import { approveTask, assignTask, fileTask, readTask, releaseTask, sendBackTask, submitTask, withdrawTask, type EnvelopeContext, type TaskOutcome } from "./envelope.server";
import { authoritiesFollowUpKind, isFollowUpKind, recordsFollowUpKind, type FollowUpResult } from "./kinds/follow-up.server";
import { decideReview, mayAssign, mayTake } from "./policy";
import { reviewerChange } from "./reviewer-change.server";
import { HELD_TASK_STATES, OPEN_TASK_STATES, type TaskState } from "./types";

type Ctx = Readonly<RouterContextProvider> & { cloudflare: { env: Env } };

const STATUS: Record<string, number> = { ...ACCESS_REFUSAL_STATUS, changed: 409, not_allowed: 403, steward_required: 403, subject_not_found: 404 };
const among = (states: readonly TaskState[], state: TaskState) => states.includes(state);

/** The task, its record and the person, for whoever opens the record; 404 for anyone else. */
async function requireFollowUp(context: Ctx, taskId: string) {
  const user = context.get(userContext);
  const db = drizzle(context.cloudflare.env.DB);
  const tenant = await withFederationCapabilities(db, context.get(tenantContext));
  requireWorkSystem(tenant);
  const task = await readTask(db, tenant.id, taskId);
  const type = task?.subjectType as HistoryRecordType;
  const opens = task && isFollowUpKind(task.kind) && canWorkInArea(user, areaOf(type)) && (areaOf(type) === "records" || hasCapability(tenant, "authorities"));
  const record = opens ? await readRecord(db, tenant, type, task.subjectId) : undefined;
  if (!task || !record) throw new Response("Not Found", { status: 404 });
  return { db, user, tenant, task, type, record, actor: await loadTaskActor(db, tenant, user) };
}

export async function loadFollowUpTask(context: Ctx, taskId: string) {
  const { db, user, tenant, task, type, record, actor } = await requireFollowUp(context, taskId);
  const threads = await listThreads(db, await threadAccess(db, user, tenant, { type, id: record.id }));
  const project = await db.select({ name: projects.name }).from(projects).where(eq(projects.id, task.projectId)).get();
  const events = await db
    .select({ event: taskEvents.event, note: taskEvents.note, by: taskEvents.actorUserId, at: taskEvents.createdAt })
    .from(taskEvents)
    .where(and(eq(taskEvents.taskId, task.id), isNotNull(taskEvents.note)))
    .orderBy(asc(taskEvents.createdAt))
    .all();
  const people = await actorNames(db, [task.originUserId, task.assigneeId, task.reviewerId, ...events.map((e) => e.by)]);
  const nameOf = (id: string | null) => (id === null ? null : (people.get(id) ?? null));
  const doer = task.assigneeId === actor.userId;
  const assigner = mayAssign(actor, { projectId: task.projectId, module: areaOf(type) });
  const path = `/admin/${RECORD_PATHS[type]}/${record.id}`;
  // The person's own work is applied when they submit it, so no one is said to review it.
  const reviewWaived = !decideReview(actor, record.tenantId === null ? "federation" : "workspace").required;
  const applied = reviewWaived && doer && among(HELD_TASK_STATES, task.state);
  const toStewards = !applied && (task.reviewerPool !== null || (record.tenantId === null && (task.state === "backlog" || among(HELD_TASK_STATES, task.state))));
  return {
    page: "follow-up" as const,
    task: { id: task.id, kind: task.kind, state: task.state, writeId: task.writeId },
    record: { name: record.name, code: record.code, href: path },
    threadHref: `${path}/comments#${task.originRef}`,
    thread: threads.find((th) => th.id === task.originRef) ?? null,
    project: project?.name ?? null,
    filer: nameOf(task.originUserId),
    assignee: nameOf(task.assigneeId),
    reviewer: toStewards || applied ? null : nameOf(task.reviewerId),
    /** The federation's stewards review the work: it waits for them, or will once it is submitted. */
    reviewedByStewards: toStewards,
    reviewerChange: await reviewerChange(db, tenant, actor, task),
    result: task.result === null ? null : (JSON.parse(task.result) as FollowUpResult).text,
    notes: events.map((e) => ({ event: e.event, note: e.note!, by: nameOf(e.by) ?? "", at: e.at })),
    may: {
      take: task.state === "backlog" && !actor.noStanding && mayTake(actor),
      answer: doer && !actor.noStanding && among(HELD_TASK_STATES, task.state),
      review: canReviewTask(actor, task),
      release: among(["assigned", "in_progress"], task.state) && (doer || assigner),
      withdraw: assigner && among(OPEN_TASK_STATES, task.state),
    },
    /** The person's own work is applied when they submit it. */
    reviewWaived,
  };
}

export type FollowUpTaskPage = Awaited<ReturnType<typeof loadFollowUpTask>>;

export async function followUpTaskAction(request: Request, context: Ctx, taskId: string): Promise<Response> {
  const { db, tenant, task, actor } = await requireFollowUp(context, taskId);
  const form = await request.formData();
  const field = (name: string) => String(form.get(name) ?? "");
  const c: EnvelopeContext = { db, tenant, actor, now: Date.now() };
  const move = { taskId: task.id, note: field("note"), expectedWriteId: field("writeId") };
  const run = (): Promise<TaskOutcome> | null => {
    switch (field("intent")) {
      case "take":
        return assignTask(c, { ...move, to: { userId: actor.userId, standing: actor.standing } });
      case "submit":
        return submitTask(c, { ...move, result: { text: field("text").replace(/\r\n?/g, "\n") } });
      case "approve":
        return approveTask(c, move);
      case "send_back":
        return sendBackTask(c, move);
      case "release":
        return releaseTask(c, move);
      case "withdraw":
        return withdrawTask(c, move);
      default:
        return null;
    }
  };
  const out = (await run()) ?? { ok: false as const, reason: "unknown_intent" };
  return out.ok ? Response.json({ ok: true }) : Response.json({ ok: false, reason: out.reason }, { status: STATUS[out.reason] ?? 400 });
}

/** Files a follow-up from an open thread of the reader's workspace (module header). */
export async function turnIntoTask(db: DrizzleD1Database<any>, access: ThreadAccess, input: { threadId: string; assigneeId: string; instruction: string }, now: number): Promise<boolean> {
  const { user, record } = access;
  const tenant = await withFederationCapabilities(db, access.tenant);
  const instruction = input.instruction.trim() === "" ? [] : composeReply(db, access, { id: input.threadId, tenantId: tenant.id }, input.instruction, now);
  const actor = await loadTaskActor(db, tenant, user);
  const contract = areaOf(record.type) === "records" ? recordsFollowUpKind : authoritiesFollowUpKind;
  const payload = { threadId: input.threadId };
  // What the filing would refuse is refused here first, so that a refusal makes no project.
  if (!canAdministerArea(user, areaOf(record.type))) return false;
  const startable = await db.get<{ ok: number }>(sql`SELECT ${contract.startableSql!(tenant.id, record, { payload })} AS ok`);
  if (Number(startable?.ok ?? 0) !== 1) return false;
  const standing = input.assigneeId === "" ? null : (await loadEffectiveStandings(db, tenant, [input.assigneeId])).get(input.assigneeId);
  // Nobody is given work without a standing in the workspace, or work they cannot open.
  if (input.assigneeId !== "" && (!standing || standing === "volunteer" || !(await contract.mayDo!(db, tenant, [input.assigneeId])).has(input.assigneeId))) return false;
  // The standing project is of authority work, which its creator leads: someone who does not administer that leaves it without a Lead.
  const project = await ensureStandingProject(db, tenant, canAdministerArea(user, "authorities") ? user.id : await ensureProgramUser(db));
  const out = await fileTask({ db, tenant, actor, now }, {
    kind: contract.kind,
    projectId: project.id,
    subject: record,
    origin: { kind: "thread", ref: input.threadId },
    assignTo: standing ? { userId: input.assigneeId, standing } : undefined,
    payload,
    also: instruction,
  });
  return out.ok;
}

// @version v0.12.0
