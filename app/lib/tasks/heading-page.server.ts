/**
 * Task pages — a heading from a subject index
 *
 * This module deals with the loader and action of a heading's page
 * (`/tareas/:taskId`, dispatched by `./authority-task-page.server.ts`),
 * for whoever opens an authority task (`requireAuthorityTask`).
 *
 * `loadHeadingTask` gives the heading as the index has it, with what the
 * load proposes; the manuscript the index cites, among the workspace's
 * own, looked up by its code again while the heading has none, and then
 * only suggested (`citedFixed`); the records whose name, or sort form,
 * holds the heading's; the workspace's descriptions whose text mentions
 * it, by the search the catalogue uses (`selectHeadingMentions`); what the index says of it,
 * which are the comments by a load, apart from what people have written;
 * the answer held, with the record it made or linked; the notes of the
 * moves; what the person may do; and whether the pages of descriptions
 * and of authority records open for them (`opens`).
 *
 * An answer is read field by field (`readAnswer`), so a closed task's
 * that holds less than an answer given here is still shown. Its citation
 * is one, whichever answer holds it: a new record's is in the record.
 *
 * `headingTaskAction` takes the three forms of the comments
 * (`actOnTaskComments`) and, by `intent`, one move: `take`, `submit` and
 * `edit` (an answer in the page's fields; an edited one is approved with
 * a required note), `approve`, `send_back`, `release` and `withdraw`. An
 * answer with fields missing gives `errors`, keyed as the new-record
 * forms read them. Any refusal is `{ ok: false, reason, detail? }`.
 *
 * `answersHeadingTask` says whether the person of a request may answer a
 * heading now, or change its answer and approve it, which lets them
 * search the records to link.
 *
 * @version v0.12.0
 */
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { drizzle } from "drizzle-orm/d1";
import { and, asc, eq, isNotNull, type SQL } from "drizzle-orm";
import type { RouterContextProvider } from "react-router";
import { tenantContext, userContext, type Tenant, type User } from "../../context";
import { descriptions, entities, places, projects, taskEvents, type HeadingTaskRow, type TaskRow } from "../../db/schema";
import { citedFromForm } from "../authority-create-form.server";
import { minimumErrors, recordMinimum } from "../authority-minimum";
import { resolveMintOwner } from "../authority-ownership.server";
import { countHeadingMentions, selectHeadingMentions } from "../global-search.server";
import { proposalFromForm } from "../proposal-form.server";
import { actorNames } from "../queries/page.server";
import { canWorkInArea } from "../user-access.server";
import { readRolePickers } from "../vocabulary.server";
import { canReviewTask, REFUSAL_STATUS, requireAuthorityTask } from "./authority-task-page.server";
import { loadTaskActor } from "./actor.server";
import { ofTenant, ofWorkspaceOrShared } from "./by-id";
import type { TaskActor } from "./contract";
import { approveTask, assignTask, readTask, releaseTask, sendBackTask, submitTask, withdrawTask, type EnvelopeContext, type TaskOutcome } from "./envelope.server";
import { candidatesOf, HEADING_KIND, headingKind, readHeadingRow } from "./kinds/heading.server";
import { mayApplyProposal } from "./kinds/proposal.server";
import { decideReview, mayApplyHeld, mayAssign, mayTakeNow } from "./policy";
import { similarRecords } from "./proposal-page.server";
import { reviewerChange } from "./reviewer-change.server";
import { heldScopes } from "./reviewers.server";
import { actOnTaskComments, loadTaskComments } from "./task-comments.server";
import { HELD_TASK_STATES, OPEN_TASK_STATES } from "./types";

type Ctx = Readonly<RouterContextProvider> & { cloudflare: { env: Env } };

const MENTION_ROWS = 10;
const among = (states: readonly string[], state: string) => states.includes(state);

/** The page of an outside record, by its scheme. */
const EXTERNAL_URLS: Record<string, (id: string) => string> = {
  lcnaf: (id) => `https://id.loc.gov/authorities/names/${encodeURIComponent(id)}`,
  lcsh: (id) => `https://id.loc.gov/authorities/subjects/${encodeURIComponent(id)}`,
  geonames: (id) => `https://www.geonames.org/${encodeURIComponent(id)}`,
};

const ANSWERS = ["create", "link", "topic", "not_needed"] as const;
export type HeadingAnswer = (typeof ANSWERS)[number];

/** The answer a task holds, field by field; null when it holds none that can be read. */
function readAnswer(stored: string | null) {
  if (stored === null) return null;
  let raw: any;
  try {
    raw = JSON.parse(stored);
  } catch {
    return null;
  }
  if (!ANSWERS.includes(raw?.answer)) return null;
  const text = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v : null);
  const record = recordMinimum.safeParse(raw.record);
  const cited = raw.answer === "create" ? raw.record?.cited : raw.cited;
  return {
    answer: raw.answer as HeadingAnswer,
    /** The new record, as submitted. */
    record: record.success ? (record.data as Record<string, unknown> & { type: string; name: string }) : null,
    external: Array.isArray(raw.external) ? raw.external.flatMap((e: any) => (text(e?.scheme) && text(e?.id) ? [`${e.scheme}:${e.id}`] : [])) as string[] : [],
    confirmNew: raw.confirmNew === true,
    recordType: raw.recordType === "entity" || raw.recordType === "place" ? (raw.recordType as "entity" | "place") : null,
    recordId: text(raw.recordId),
    cited: { descriptionId: text(cited?.descriptionId), role: text(cited?.role), nameAsWritten: text(cited?.nameAsWritten) },
    link: raw.link === "made" || raw.link === "present" || raw.link === "none" ? (raw.link as "made" | "present" | "none") : null,
    name: text(raw.name),
    reason: text(raw.reason),
  };
}

/** The workspace's records that may be the heading's own, by its name, the form proposed and the filing name. */
async function similarTo(db: DrizzleD1Database<any>, tenant: Tenant, row: HeadingTaskRow) {
  const types = row.proposedType === "place" ? (["place"] as const) : row.proposedType === "topic" ? (["entity", "place"] as const) : (["entity"] as const);
  const found = new Map<string, { type: "entity" | "place"; id: string; code: string | null; name: string }>();
  for (const name of new Set([row.proposedName, row.heading, row.sortName ?? row.heading])) {
    for (const type of types) {
      for (const r of await similarRecords(db, tenant, type, name, null, { sortNames: true })) found.set(r.id, { type, id: r.id, code: r.code, name: r.name });
    }
  }
  return [...found.values()];
}

/** A record of the workspace or its federation, by id, as the page names it. */
async function namedRecord(db: DrizzleD1Database<any>, tenant: Tenant, type: "entity" | "place", id: string) {
  const row =
    type === "entity"
      ? await db.select({ name: entities.displayName, code: entities.entityCode }).from(entities).where(and(eq(entities.id, id), ofWorkspaceOrShared(entities, tenant))).get()
      : await db.select({ name: places.label, code: places.placeCode }).from(places).where(and(eq(places.id, id), ofWorkspaceOrShared(places, tenant))).get();
  return row ? { type, id, name: row.name, code: row.code } : null;
}

/** Whether the person may give an answer of their own: no volunteer, and nobody without a standing. */
const mayAnswer = (actor: TaskActor) => !actor.noStanding && actor.standing !== "volunteer";

/** Whether the person may approve the answer under review, as it is or changed. */
async function mayEdit(db: DrizzleD1Database<any>, tenant: Tenant, actor: TaskActor, task: TaskRow): Promise<boolean> {
  return canReviewTask(actor, task) && mayApplyHeld(actor, task, headingKind, (await heldScopes(db, tenant, headingKind, [task])).get(task.id));
}

export async function loadHeadingTask(context: Ctx, taskId: string) {
  const { db, user, tenant, task, actor } = await requireAuthorityTask(context, taskId, HEADING_KIND);
  const row = await readHeadingRow(db, tenant.id, task.id);
  if (!row) throw new Response("Not Found", { status: 404 });
  const description = async (which: SQL) =>
    (await db
      .select({ id: descriptions.id, referenceCode: descriptions.referenceCode, title: descriptions.title, dateExpression: descriptions.dateExpression, scopeContent: descriptions.scopeContent })
      .from(descriptions)
      .where(and(which, ofTenant(descriptions.tenantId, tenant.id)))
      .get()) ?? null;
  const cited = row.citedDescriptionId
    ? await description(eq(descriptions.id, row.citedDescriptionId))
    : row.citedRef
      ? await description(eq(descriptions.referenceCode, row.citedRef))
      : null;

  const scope = { tenantId: tenant.id, federationId: tenant.federationId, includeAuthorities: true };
  const [mentions, mentionCount, similar] = await Promise.all([selectHeadingMentions(db, scope, row.heading, MENTION_ROWS), countHeadingMentions(db, scope, row.heading), similarTo(db, tenant, row)]);

  const comments = (await loadTaskComments(db, user, task))!;
  const quotations = comments.list.filter((c) => c.isSystem);

  const held = readAnswer(task.result);
  const manuscript = held?.cited.descriptionId ? await description(eq(descriptions.id, held.cited.descriptionId)) : null;
  const answer = held && { ...held, cited: { ...held.cited, referenceCode: manuscript?.referenceCode ?? null, title: manuscript?.title ?? null, missing: held.cited.descriptionId !== null && manuscript === null } };
  const recordType = row.recordType ?? answer?.recordType ?? null;
  const recordId = row.recordId ?? answer?.recordId ?? null;
  const record = recordType && recordId ? await namedRecord(db, tenant, recordType, recordId) : null;

  const project = await db.select({ name: projects.name }).from(projects).where(eq(projects.id, task.projectId)).get();
  const events = await db
    .select({ event: taskEvents.event, note: taskEvents.note, by: taskEvents.actorUserId, label: taskEvents.actorLabel, at: taskEvents.createdAt })
    .from(taskEvents)
    .where(and(eq(taskEvents.taskId, task.id), isNotNull(taskEvents.note)))
    .orderBy(asc(taskEvents.createdAt))
    .all();
  const people = await actorNames(db, [task.assigneeId, task.reviewerId, ...events.map((e) => e.by)]);
  const nameOf = (id: string | null) => (id === null ? null : (people.get(id) ?? null));
  const doer = task.assigneeId === actor.userId;
  const assigner = mayAssign(actor, { projectId: task.projectId, module: "authorities" });
  const review = canReviewTask(actor, task);
  const shares = (await resolveMintOwner(db, tenant)) === null;
  /** Whether the person's own answer is applied when they submit it. */
  const waived = (scope: "workspace" | "federation") => !decideReview(actor, scope, mayApplyProposal(actor, { scope })).required;

  return {
    page: "heading" as const,
    task: { id: task.id, kind: task.kind, state: task.state, writeId: task.writeId },
    heading: {
      heading: row.heading,
      proposedType: row.proposedType,
      proposedName: row.proposedName,
      sortName: row.sortName,
      proposedRole: row.proposedRole,
      citedRef: row.citedRef,
      uncertain: row.uncertain,
      candidates: candidatesOf(row).map((c) => ({ ...c, href: EXTERNAL_URLS[c.scheme]?.(c.id) ?? null })),
    },
    cited,
    /** Whether the manuscript is the one the heading was filed with, which an answer cites. */
    citedFixed: row.citedDescriptionId !== null,
    opens: { records: canWorkInArea(user, "records"), authorities: canWorkInArea(user, "authorities") },
    similar,
    mentions: { ...mentions, count: mentionCount },
    quotations,
    comments: { ...comments, list: comments.list.filter((c) => !c.isSystem) },
    answer,
    record,
    project: project?.name ?? null,
    filer: task.originLabel,
    assignee: nameOf(task.assigneeId),
    reviewer: nameOf(task.reviewerId),
    /** For whoever may change who reviews it. */
    reviewerChange: await reviewerChange(db, tenant, actor, task),
    reviewedByStewards: task.reviewerPool !== null,
    roles: await readRolePickers(db, tenant.federationId, context),
    maptilerKey: context.cloudflare.env.MAPTILER_KEY ?? null,
    notes: events.map((e) => ({ event: e.event, note: e.note!, by: nameOf(e.by) ?? e.label ?? "", at: e.at })),
    /** Whether a new record is shared by the federation, whose stewards then review it. */
    shares,
    waived: { create: waived(shares ? "federation" : "workspace"), other: waived("workspace") },
    may: {
      take: mayTakeNow(tenant, headingKind, actor, task),
      answer: doer && mayAnswer(actor) && among(HELD_TASK_STATES, task.state),
      review,
      approve: await mayEdit(db, tenant, actor, task),
      release: among(["assigned", "in_progress"], task.state) && (doer || assigner),
      withdraw: assigner && among(OPEN_TASK_STATES, task.state),
    },
  };
}

export type HeadingTaskPage = Awaited<ReturnType<typeof loadHeadingTask>>;

/** The page's fields as an answer, or what is missing from them. */
async function answerFromForm(db: DrizzleD1Database<any>, tenantId: string, form: FormData): Promise<{ result: unknown } | { errors: Record<string, string[]> }> {
  const field = (name: string) => String(form.get(name) ?? "").trim();
  switch (field("answer")) {
    case "create": {
      const { record } = (await proposalFromForm(db, tenantId, form)) as { record: unknown };
      const parsed = recordMinimum.safeParse(record);
      if (!parsed.success) return { errors: minimumErrors(parsed.error) };
      const external = form.getAll("external").map((v) => String(v)).map((v) => ({ scheme: v.slice(0, v.indexOf(":")), id: v.slice(v.indexOf(":") + 1) }));
      return { result: { answer: "create", record: parsed.data, ...(external.length > 0 ? { external } : {}), ...(field("confirmNew") === "1" ? { confirmNew: true } : {}) } };
    }
    case "link": {
      const [recordType, recordId] = [field("recordType"), field("recordId")];
      const errors: Record<string, string[]> = {};
      if (recordId === "") errors.recordId = ["required"];
      const named = field("citedDescriptionId") !== "" || field("citedReference") !== "";
      const { cited } = named ? await citedFromForm(db, tenantId, form) : { cited: null };
      if (cited && cited.descriptionId === "") errors["cited.descriptionId"] = ["required"];
      if (cited && cited.role === "") errors["cited.role"] = ["required"];
      return Object.keys(errors).length > 0 ? { errors } : { result: { answer: "link", recordType, recordId, ...(cited ? { cited } : {}) } };
    }
    case "topic":
      return field("topicName") === "" ? { errors: { topicName: ["required"] } } : { result: { answer: "topic", name: field("topicName") } };
    case "not_needed":
      return field("reason") === "" ? { errors: { reason: ["required"] } } : { result: { answer: "not_needed", reason: field("reason") } };
    default:
      return { errors: { answer: ["required"] } };
  }
}

export async function headingTaskAction(request: Request, context: Ctx, taskId: string): Promise<Response> {
  const { db, user, tenant, task, actor, named } = await requireAuthorityTask(context, taskId, HEADING_KIND);
  const form = await request.formData();
  const now = Date.now();
  const commented = await actOnTaskComments(db, tenant, user, task, form, now, named);
  if (commented) return commented;
  const field = (name: string) => String(form.get(name) ?? "");
  const c: EnvelopeContext = { db, tenant, actor, now };
  const move = { taskId: task.id, note: field("note").trim() || undefined, expectedWriteId: field("writeId") };
  const intent = field("intent");
  let out: TaskOutcome<object> | { ok: false; reason: "unknown_intent"; detail?: undefined };
  if (intent === "submit" || intent === "edit") {
    const given = await answerFromForm(db, tenant.id, form);
    if ("errors" in given) return Response.json({ ok: false, reason: "invalid_result", errors: given.errors }, { status: 400 });
    out = intent === "submit" ? await submitTask(c, { ...move, result: given.result }) : await approveTask(c, { ...move, editedResult: given.result });
  } else if (intent === "take") out = await assignTask(c, { ...move, to: { userId: actor.userId, standing: actor.standing } });
  else if (intent === "approve") out = await approveTask(c, move);
  else if (intent === "send_back") out = await sendBackTask(c, { ...move, note: field("note") });
  else if (intent === "release") out = await releaseTask(c, { ...move, note: field("note") });
  else if (intent === "withdraw") out = await withdrawTask(c, { ...move, note: field("note") });
  else out = { ok: false, reason: "unknown_intent" };
  return out.ok ? Response.json({ ok: true }) : Response.json({ ok: false, reason: out.reason, ...(out.detail ? { detail: out.detail } : {}) }, { status: REFUSAL_STATUS[out.reason] ?? 400 });
}

/** Whether the person of the request may answer the heading now, or change its answer and approve it. */
export async function answersHeadingTask(context: Ctx, taskId: string): Promise<boolean> {
  const db = drizzle(context.cloudflare.env.DB);
  const tenant: Tenant = context.get(tenantContext);
  const user: User = context.get(userContext);
  const task: TaskRow | null = tenant.workSystemEnabled && tenant.authoritiesEnabled ? await readTask(db, tenant.id, taskId) : null;
  if (task?.kind !== HEADING_KIND) return false;
  const actor = await loadTaskActor(db, tenant, user);
  return (task.assigneeId === user.id && mayAnswer(actor) && among(HELD_TASK_STATES, task.state)) || (await mayEdit(db, tenant, actor, task));
}

// @version v0.12.0
