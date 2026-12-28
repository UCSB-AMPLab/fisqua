/**
 * Cataloguing queries — the query task's page, read and acted on
 *
 * This module deals with the loader and the action behind a reading or
 * name-form query's page (`/tareas/:taskId`), kept here so the route
 * module imports no server module outside its loader and action.
 *
 * `loadQueryTask` reads the task in the request's workspace (404 for a
 * task of another kind, another workspace, or none) and gives the page:
 *
 *   - the task's state, kind, project and people (filer, doer, reviewer);
 *   - its payload: each target with its field's label key and its
 *     value as it stands now beside the value the filer read, the
 *     evidence (HTR lines and crops, each crop with the code of the
 *     record whose images it is cut from when that is not the query's
 *     own) and the filer's reading and recommendation;
 *   - the proposed or approved ruling, when there is one;
 *   - the notes the moves carried (submitted, sent back, approved,
 *     approved with changes, released), oldest first: they carry the
 *     exchange, since a query has no comment thread;
 *   - what the person may do: take it, rule on it (the doer), review
 *     it, or release it; whether their own ruling would be applied
 *     without review (`decideReview`), so the page confirms first; and
 *     how many other open tasks share its group key;
 *   - whether the federation's stewards review it, one shared record
 *     among its targets being enough, and, for whoever may change it,
 *     who reviews it (`reviewerChange`).
 *
 * A volunteer confined to their tasks (`isConfinedVolunteer`) reads only
 * a query given to them (held or in review), as every other record they
 * reach: anything else answers 404. Anyone else with a standing in the
 * workspace may read the page; only the envelope's rules say who may
 * act.
 *
 * Once a name-form ruling is approved, the page also shows how it is
 * applied to the records (`applyState`): the last run of the ruling,
 * whichever task of its group it was started from, to whoever may open
 * that run; and, to an administrator of the query's area while no run is
 * unfinished, whether a record can still be changed, and with `?apply=1`
 * the preview, or, with the places of a later page of it in `at` and the
 * preview's `cover`, the rows there. `queryTaskAction`'s `apply` starts the run from what the
 * preview gave and opens the page again
 * (`./apply.server.ts`). Whether the ruling has been applied and not
 * reverted (`applied`) is given to everyone who reads the page: the text
 * before the change is then the one the query was filed with.
 *
 * `queryTaskAction` runs one move through the envelope, by `intent`:
 * `take`, `submit` (the ruling, as JSON, and an optional note),
 * `approve`, `edit` (an edited ruling and a required note), `send_back`
 * and `release` (a required note), and `group_rule` and
 * `group_approve`, the group moves; a group approval sends the write id
 * of every task in review the page showed (`writeIds`), and any of them
 * changed since refuses it. The people a task's history names are read
 * in chunks of at most 90 (`actorNames`). Each re-checks the volunteer's hold
 * on the task first, and passes the write id the page read, so a task
 * someone else moved meanwhile is refused (`changed`). It answers
 * `{ ok: true }` or `{ ok: false, reason }` with a status that fits.
 *
 * @version v0.12.0
 */

import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import { ACCESS_REFUSAL_STATUS } from "../access-refusal";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { redirect, type RouterContextProvider } from "react-router";
import { tenantContext, userContext, type Tenant, type User } from "../../context";
import { descriptions, projects, stewardshipRuns, taskEvents, tasks, users, type TaskRow } from "../../db/schema";
import { requireWorkSystem, withFederationCapabilities } from "../tenant";
import { loadTaskActor } from "../tasks/actor.server";
import {
  approveGroup,
  approveTask,
  GROUP_MAX,
  assignTask,
  readTask,
  releaseTask,
  sendBackTask,
  submitGroupRuling,
  submitTask,
  type EnvelopeContext,
} from "../tasks/envelope.server";
import { reviewerChange } from "../tasks/reviewer-change.server";
import { decideReview, mayAssign, mayClaimUnnamed, mayTake } from "../tasks/policy";
import { kindOf, TASK_KINDS } from "../tasks/registry.server";
import { OPEN_TASK_STATES } from "../tasks/types";
import { isQueryTaskKind, queryFacts, readQueryPayload, splitQueryKind } from "../tasks/kinds/query.server";
import { isConfinedVolunteer } from "../volunteer.server";
import { isDateQuery, type QueryPayload } from "../decisions/queries/schemas";
import { fieldLabelKey, readTargets } from "./targets.server";
import { anythingToChange, isNameTooLong, mayApplyRuling, previewRowsAt, previewRuling, readRulingCover, startRulingRun, type PreviewRow, type RulingPreview } from "./apply.server";
import { failRulingRun, mayOpenRun, rulingRunActive } from "../import/ruling-runs.server";
import { getStagingStore } from "../import/staging.server";

type Ctx = Readonly<RouterContextProvider> & { cloudflare: { env: Env } };

const NOTE_EVENTS = ["submitted", "sent_back", "approved", "edited", "released"] as const;

/** Whether the person opens a query's page: a volunteer who is only that, while they hold it; anyone else, always. */
export const mayOpenQueryTask = (userId: string, confined: boolean, task: TaskRow) =>
  !confined || (task.assigneeId === userId && ["assigned", "in_progress", "sent_back", "in_review"].includes(task.state));

/** The task, the person and their actor, after the access checks of the module header. */
async function requireQueryTask(context: Ctx, taskId: string) {
  const user = context.get(userContext);
  const tenant = await withFederationCapabilities(drizzle(context.cloudflare.env.DB), context.get(tenantContext));
  requireWorkSystem(tenant);
  const db = drizzle(context.cloudflare.env.DB);
  const task = await readTask(db, tenant.id, taskId);
  if (!task || !isQueryTaskKind(task.kind)) throw new Response("Not Found", { status: 404 });
  const contract = kindOf(task.kind);
  if (!contract) throw new Response("Not Found", { status: 404 });
  if (!mayOpenQueryTask(user.id, await isConfinedVolunteer(db, context), task)) throw new Response("Not Found", { status: 404 });
  const actor = await loadTaskActor(db, tenant, user);
  return { db, user, tenant, task, contract, actor };
}

/** At most this many people are read in one statement. */
const NAME_CHUNK = 90;

/** The names (else emails) of the people a task's history names, read in chunks of at most `NAME_CHUNK`. */
export async function actorNames(db: DrizzleD1Database<any>, ids: (string | null)[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  const out = new Map<string, string>();
  for (let i = 0; i < wanted.length; i += NAME_CHUNK) {
    for (const u of await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, wanted.slice(i, i + NAME_CHUNK))).all()) {
      out.set(u.id, u.name?.trim() || u.email);
    }
  }
  return out;
}

/**
 * The group approval's tokens: each task in review, at its write id. The
 * task the page shows is given at the write id its shown ruling was read
 * at, whatever a later read found, and only when it was in review then;
 * a send-back and a new ruling since then refuse the approval.
 */
export function groupTokens(
  shown: Pick<TaskRow, "id" | "state" | "writeId">,
  rows: ReadonlyArray<Pick<TaskRow, "id" | "state" | "writeId">>,
): { id: string; writeId: string }[] {
  const out = rows.filter((r) => r.id !== shown.id && r.state === "in_review").map((r) => ({ id: r.id, writeId: r.writeId }));
  return shown.state === "in_review" ? [{ id: shown.id, writeId: shown.writeId }, ...out] : out;
}

/**
 * The open tasks of the kind that share the task's group key: how many,
 * how many wait in review, and the approval's tokens (`groupTokens`).
 */
async function groupCount(
  db: DrizzleD1Database<any>,
  task: TaskRow,
  groupKey: string | undefined,
): Promise<{ open: number; inReview: number; inReviewTasks: { id: string; writeId: string }[] }> {
  if (!groupKey) return { open: 0, inReview: 0, inReviewTasks: [] };
  const contract = kindOf(task.kind)!;
  const open = sql.join(OPEN_TASK_STATES.map((st) => sql`${st}`), sql`, `);
  const rows = await db
    .select({ id: tasks.id, state: tasks.state, writeId: tasks.writeId })
    .from(tasks)
    .where(sql`tasks.tenant_id = ${task.tenantId} AND tasks.kind = ${task.kind} AND tasks.state IN (${open}) AND ${contract.groupWhere!(task.tenantId, groupKey)}`)
    .limit(GROUP_MAX + 1)
    .all();
  const inReviewTasks = groupTokens(task, rows);
  return { open: rows.length, inReview: inReviewTasks.length, inReviewTasks };
}

const HELD = ["assigned", "in_progress", "sent_back"];

export interface ApplyState {
  /** The last run that applied the ruling. */
  run: { id: string; status: string; changed: number; left: number; stepsCompleted: number; totalSteps: number; reverted: boolean } | null;
  /** Whether a run of the ruling, or the revert of one, is unfinished. */
  active: boolean;
  /** Whether the person may apply the ruling now and it would change a record. */
  offered: boolean;
  /** Whether the person may apply the ruling and there is nothing left to change. */
  nothingLeft: boolean;
  /** Whether the person could apply the ruling, but for a name longer than the run accepts. */
  nameTooLong: boolean;
  preview: RulingPreview | null;
  /** The rows of a later page of the preview, when they are what was asked for; null when the preview no longer stands. */
  rows?: PreviewRow[] | null;
}

/** The runs that apply the task's ruling, whichever task of its group they were started from. */
const runsOfRuling = (tenantId: string, taskId: string) =>
  and(
    eq(stewardshipRuns.tenantId, tenantId),
    eq(stewardshipRuns.kind, "bulk"),
    sql`(${stewardshipRuns.taskId} = ${taskId} OR ${stewardshipRuns.taskId} IN (
      SELECT q.task_id FROM query_tasks q WHERE q.ruled_with = (SELECT own.ruled_with FROM query_tasks own WHERE own.task_id = ${taskId})))`,
  );

/** Whether a run of the task's ruling changed a record and has not been reverted; read for everyone, whether or not they may open the run. */
async function rulingApplied(db: DrizzleD1Database<any>, tenantId: string, task: TaskRow): Promise<boolean> {
  if (task.state !== "done") return false;
  const run = await db
    .select({ id: stewardshipRuns.id })
    .from(stewardshipRuns)
    .where(
      and(
        runsOfRuling(tenantId, task.id),
        sql`json_extract(${stewardshipRuns.recordCounts}, '$.changed') > 0`,
        sql`NOT EXISTS (SELECT 1 FROM stewardship_runs r WHERE r.id = "stewardship_runs"."reverted_by_run_id" AND r.status = 'complete')`,
      ),
    )
    .limit(1)
    .get();
  return !!run;
}

/** How an approved name form is applied to the records (module header); null for any other task, and for whoever may not see its runs. */
async function applyState(db: DrizzleD1Database<any>, user: User, tenant: Tenant, task: TaskRow, asked: URLSearchParams): Promise<ApplyState | null> {
  const preview = asked.get("apply") === "1";
  if (task.state !== "done" || !mayOpenRun(user, tenant, task.kind)) return null;
  const cover = await readRulingCover(db, tenant.id, task.id);
  if (!cover) return null;
  const run = await db
    .select({
      id: stewardshipRuns.id,
      status: stewardshipRuns.status,
      counts: stewardshipRuns.recordCounts,
      stepsCompleted: stewardshipRuns.stepsCompleted,
      totalSteps: stewardshipRuns.totalSteps,
      reverted: sql<number>`EXISTS (SELECT 1 FROM stewardship_runs r WHERE r.id = "stewardship_runs"."reverted_by_run_id" AND r.status = 'complete')`,
    })
    .from(stewardshipRuns)
    .where(runsOfRuling(tenant.id, task.id))
    .orderBy(desc(stewardshipRuns.createdAt), desc(stewardshipRuns.id))
    .limit(1)
    .get();
  const counts = JSON.parse(run?.counts ?? "{}") as { changed?: number; left?: number };
  const active = await rulingRunActive(db, task.id);
  const may = !active && mayApplyRuling(user, tenant, task.kind);
  const nameTooLong = may && isNameTooLong(cover);
  const asks = may && !nameTooLong;
  const at = asked.get("at");
  if (preview && at !== null) {
    const rows = asks ? await previewRowsAt(db, tenant, user, cover, asked.get("cover") ?? "", at.split(",").map(Number)) : null;
    return { run: null, active, offered: false, nothingLeft: false, nameTooLong, preview: null, rows };
  }
  const shown = asks && preview ? await previewRuling(db, tenant, user, cover) : null;
  const offered = shown ? shown.change.total > 0 : asks && (await anythingToChange(db, tenant, user, cover));
  return {
    run: run
      ? { id: run.id, status: run.status, changed: Number(counts.changed ?? 0), left: Number(counts.left ?? 0), stepsCompleted: run.stepsCompleted, totalSteps: run.totalSteps, reverted: Number(run.reverted) === 1 }
      : null,
    active,
    offered,
    nothingLeft: asks && !offered,
    nameTooLong,
    preview: shown,
  };
}

export async function loadQueryTask(request: Request, context: Ctx, taskId: string) {
  const { db, user, tenant, task, actor } = await requireQueryTask(context, taskId);
  const { area, queryKind } = splitQueryKind(task.kind as Parameters<typeof splitQueryKind>[0]);
  const payload = await readQueryPayload(db, tenant.id, task.id);
  if (!payload) throw new Response("Not Found", { status: 404 });
  const reads = await readTargets(db, tenant, payload.targets);
  const facts = await queryFacts(db, tenant as Tenant, area, queryKind, { type: task.subjectType, id: task.subjectId }, payload);
  const project = await db.select({ id: projects.id, name: projects.name }).from(projects).where(eq(projects.id, task.projectId)).get();
  const events = await db
    .select({ event: taskEvents.event, note: taskEvents.note, actorUserId: taskEvents.actorUserId, actorLabel: taskEvents.actorLabel, createdAt: taskEvents.createdAt, result: taskEvents.result })
    .from(taskEvents)
    .where(and(eq(taskEvents.taskId, task.id), inArray(taskEvents.event, [...NOTE_EVENTS])))
    .orderBy(asc(taskEvents.createdAt))
    .all();
  const people = await actorNames(db, [task.originUserId, task.assigneeId, task.reviewerId, ...events.map((e) => e.actorUserId)]);
  const group = await groupCount(db, task, payload.groupKey);
  // The record each crop's manifest belongs to, when it is not the query's own.
  const manifests = [...new Set((payload.evidence.crops ?? []).map((c) => c.manifestUrl))].slice(0, 50);
  const codeOf = new Map<string, string>();
  if (manifests.length > 0) {
    for (const d of await db
      .select({ url: descriptions.iiifManifestUrl, code: descriptions.referenceCode })
      .from(descriptions)
      .where(and(eq(descriptions.tenantId, tenant.id), inArray(descriptions.iiifManifestUrl, manifests)))
      .all()) {
      if (d.url) codeOf.set(d.url, d.code);
    }
  }
  const ownCode = payload.targets[0].referenceCode;

  const doer = task.assigneeId === actor.userId;
  const held = doer && HELD.includes(task.state);
  const assigner = mayAssign(actor, { projectId: task.projectId, module: area });
  const canReview =
    task.state === "in_review" &&
    !doer &&
    !actor.noStanding &&
    (task.stewardRequired ? actor.isSteward : task.reviewerId ? task.reviewerId === actor.userId : task.reviewerPool ? actor.isSteward : mayClaimUnnamed(actor, task.projectId));
  // One shared record is enough, though another of the query's records is gone.
  const scope = facts?.scope ?? (reads.some((r) => r.ok && r.shared) ? "federation" : "workspace");
  const reviewWaived = !decideReview(actor, scope).required;
  const apply = queryKind === "name-form" ? await applyState(db, user, tenant as Tenant, task, new URL(request.url).searchParams) : null;

  return {
    task: {
      id: task.id,
      kind: task.kind,
      state: task.state,
      writeId: task.writeId,
      createdAt: task.createdAt,
      reviewOutcome: task.reviewOutcome,
      reviewerPool: task.reviewerPool,
    },
    area,
    queryKind,
    isDate: isDateQuery(payload),
    project: project ?? null,
    filer: task.originLabel ?? (task.originUserId ? (people.get(task.originUserId) ?? null) : null),
    assignee: task.assigneeId ? { id: task.assigneeId, name: people.get(task.assigneeId) ?? "" } : null,
    reviewer: task.reviewerId ? (people.get(task.reviewerId) ?? null) : null,
    targets: payload.targets.map((t, i) => {
      const r = reads[i];
      return {
        ...t,
        labelKey: fieldLabelKey(t),
        recordId: r.ok ? r.record.id : null,
        now: r.ok ? r.value : null,
      };
    }),
    evidence: {
      htr: payload.evidence.htr ?? [],
      crops: (payload.evidence.crops ?? []).map((c) => {
        const code = codeOf.get(c.manifestUrl);
        return { ...c, otherCode: code && code !== ownCode ? code : null };
      }),
    },
    filerReading: payload.filerReading ?? null,
    recommendation: payload.recommendation ?? null,
    groupKey: payload.groupKey ?? null,
    result: task.result ? (JSON.parse(task.result) as unknown) : null,
    notes: events
      .filter((e) => e.note)
      .map((e) => ({ event: e.event, note: e.note!, by: e.actorUserId ? (people.get(e.actorUserId) ?? "") : (e.actorLabel ?? ""), at: e.createdAt })),
    may: {
      take: task.state === "backlog" && !actor.noStanding && (mayTake(actor) || assigner),
      rule: held && !actor.noStanding,
      review: canReview,
      release: ["assigned", "in_progress"].includes(task.state) && (doer || assigner),
    },
    reviewWaived,
    /** The federation's stewards review the ruling: it waits for them, or will once it is submitted; not the person's own that is applied at once. */
    reviewedByStewards: task.reviewerPool !== null || (scope === "federation" && (task.state === "backlog" || HELD.includes(task.state)) && !(doer && reviewWaived)),
    reviewerChange: await reviewerChange(db, tenant, actor, task),
    group,
    apply,
    applied: queryKind === "name-form" && (await rulingApplied(db, tenant.id, task)),
    me: user.id,
  };
}

export type QueryTaskPage = Awaited<ReturnType<typeof loadQueryTask>>;

const STATUS: Record<string, number> = { ...ACCESS_REFUSAL_STATUS, changed: 409, not_allowed: 403, steward_required: 403, volunteers_off: 403, not_for_volunteers: 403, note_required: 400, invalid_result: 400, running: 409, preview_stale: 409, no_ruling: 409 };

/** The write ids a group approval was shown, by task id; empty when the form sends none. */
function writeIdsOf(raw: FormDataEntryValue | null): Record<string, string> {
  const parsed = parseJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string>;
}

function parseJson(raw: FormDataEntryValue | null): unknown {
  if (typeof raw !== "string") return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** Start the run that applies the task's ruling, and its Workflow; a run whose Workflow cannot be started is marked failed. */
async function applyRuling(db: DrizzleD1Database<any>, context: Ctx, user: User, tenant: Tenant, task: TaskRow, form: FormData): Promise<Response> {
  const env = context.cloudflare.env;
  const started = await startRulingRun(db, getStagingStore(env), { tenant, user, taskId: task.id, taskKind: task.kind, cover: String(form.get("cover") ?? ""), seen: parseJson(form.get("seen")) });
  if (!started.ok) return Response.json({ ok: false, reason: started.reason }, { status: STATUS[started.reason] ?? 400 });
  try {
    await env.BULK_APPLY.create({ id: `bulk-${started.runId}`, params: { runId: started.runId } });
  } catch (err) {
    await failRulingRun(db, started.runId, `workflow create failed: ${err instanceof Error ? err.message : "unknown error"}`);
    return Response.json({ ok: false, reason: "not_started" }, { status: 500 });
  }
  return redirect(`/tareas/${task.id}`);
}

export async function queryTaskAction(request: Request, context: Ctx, taskId: string): Promise<Response> {
  const { db, user, tenant, task, actor } = await requireQueryTask(context, taskId);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  if (intent === "apply") return applyRuling(db, context, user, tenant as Tenant, task, form);
  const writeId = String(form.get("writeId") ?? "");
  const note = typeof form.get("note") === "string" ? String(form.get("note")) : undefined;
  const c: EnvelopeContext = { db, tenant, actor, now: Date.now(), kinds: TASK_KINDS };

  let out: { ok: boolean; reason?: string; leftOut?: unknown[] };
  switch (intent) {
    case "take":
      out = await assignTask(c, { taskId: task.id, to: { userId: actor.userId, standing: actor.standing }, expectedWriteId: writeId });
      break;
    case "submit":
      out = await submitTask(c, { taskId: task.id, result: parseJson(form.get("result")), note, expectedWriteId: writeId });
      break;
    case "approve":
      out = await approveTask(c, { taskId: task.id, note, expectedWriteId: writeId });
      break;
    case "edit":
      out = await approveTask(c, { taskId: task.id, editedResult: parseJson(form.get("result")), note, expectedWriteId: writeId });
      break;
    case "send_back":
      out = await sendBackTask(c, { taskId: task.id, note: note ?? "", expectedWriteId: writeId });
      break;
    case "release":
      out = await releaseTask(c, { taskId: task.id, note, expectedWriteId: writeId });
      break;
    case "group_rule":
    case "group_approve": {
      const payload: QueryPayload | null = await readQueryPayload(db, tenant.id, task.id);
      if (!payload?.groupKey) return Response.json({ ok: false, reason: "no_group" }, { status: 400 });
      out =
        intent === "group_rule"
          ? await submitGroupRuling(c, { kind: task.kind, groupKey: payload.groupKey, ruling: parseJson(form.get("result")), note })
          : await approveGroup(c, { kind: task.kind, groupKey: payload.groupKey, note, expected: writeIdsOf(form.get("writeIds")) });
      break;
    }
    default:
      return Response.json({ ok: false, reason: "unknown_intent" }, { status: 400 });
  }
  if (!out.ok) return Response.json({ ok: false, reason: out.reason }, { status: STATUS[out.reason ?? ""] ?? 400 });
  const left = (out.leftOut ?? []) as { reason: string }[];
  return Response.json({ ok: true, leftOut: left.filter((l) => l.reason !== "your_review").length, yourReview: left.filter((l) => l.reason === "your_review").length });
}

// @version v0.12.0
