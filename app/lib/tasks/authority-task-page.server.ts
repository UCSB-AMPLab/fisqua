/**
 * Task pages — possible duplicates and splits, read and acted on
 *
 * This module deals with the loaders and actions behind the pages of the
 * two authority-record kinds, kept here so the route modules import no
 * server module outside their loader and action.
 *
 * `loadTaskPage` and `taskPageAction` serve `/tareas/:taskId` for every
 * kind with a page: a query goes to `../queries/page.server.ts`
 * (`page: "query"`), a possible duplicate is read here (`page: "pair"`),
 * and a split is sent to the split page with its task
 * (`/admin/entities/:id/split?task=…`), since the split is done there;
 * a description creation task is sent to the Create descriptions page
 * with its task (`/admin/cataloguing/promote?task=…`). A record
 * proposal's page is read in `./proposal-page.server.ts`
 * (`page: "proposal"`), and the follow-up of a comment thread's in
 * `./follow-up-page.server.ts` (`page: "follow-up"`), and a heading of a
 * subject index's in `./heading-page.server.ts` (`page: "heading"`). Any
 * other kind answers 404.
 *
 * Who reads an authority task: a volunteer confined to their tasks only
 * while they hold it (assigned, in progress, sent back or in review) or
 * are named to review it; anyone else only as its doer, its named
 * reviewer, someone who may review it now, someone who may assign it, or
 * someone who works in the authorities area. Everyone else gets 404, so
 * the records and descriptions a task shows stay closed to them. Only the
 * envelope's rules say who may act.
 *
 * `loadPairTask` gives the pair's page: the task, both records with the
 * fields the comparison shows, its outside identifiers among them, and
 * each side's descriptions in this workspace, the people and places those
 * descriptions also name, and where the record came from
 * (`loadPairContextFor`), the facts the duplicate check stored for
 * the pair, the answer held, the notes the moves carried, and what the
 * person may do (take, answer, review, approve, release, file a split),
 * with whether their own answer would be applied without review, per
 * answer. `pairTaskAction` runs one move through the envelope by
 * `intent`: `take`, `submit`, `approve`, `edit` (an edited answer and a
 * required note), `send_back`, `release`, and `file_split`, which files a
 * split task on one of the pair's records, unassigned, in the workspace's
 * standing project. A refusal answers `{ ok: false, reason, detail? }`.
 *
 * A record merged away since still shows, with the record it was merged
 * into. One deleted since shows by its code, from the journal's row of
 * the deletion when that record was one the workspace saw, or else by its
 * id. The page of such a pair opens only once the task is closed, and
 * offers nothing to do. A record that exists and is another workspace's
 * keeps the page closed. `opensDecisionTask` says whether a heading's or
 * a pair's page opens, for the addresses that lead to one.
 *
 * A possible duplicate takes comments, which the page gives with it
 * (`comments`) and its action takes (`./task-comments.server.ts`).
 *
 * `loadSplitTask` and `splitTaskAction` serve the split page with a task:
 * the task as the page's task bar shows it, with the doer's choices, and
 * the moves `task_submit` (the split page's form as the result),
 * `task_approve`, `task_send_back` and `task_release`.
 *
 * `coveredByTask` says whether a person holds or reviews a task covering
 * every record given, for the evidence route's own check.
 *
 * @version v0.12.0
 */

import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import { ACCESS_REFUSAL_STATUS } from "../access-refusal";
import { and, asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { redirect, type RouterContextProvider } from "react-router";
import { tenantContext, userContext, type Tenant, type User } from "../../context";
import { changelog, duplicateCandidates, entities, places, projects, taskEvents, type TaskRow } from "../../db/schema";
import { hasCapability, requireWorkSystem, withFederationCapabilities, type FederationCapabilities } from "../tenant";
import { authorityScope, type AuthorityRecordType } from "../authority-ownership.server";
import type { HistoryValue } from "../record-history";
import { loadPairContextFor, type PairDescription, type PairNeighbour, type PairOrigin } from "../pair-context.server";
import type { PairFacts } from "../duplicate-facts";
import { ensureStandingProject } from "../projects.server";
import { splitInputFromForm } from "../authority-split.server";
import { isConfinedVolunteer } from "../volunteer.server";
import { canWorkInArea } from "../user-access.server";
import { loadTaskActor } from "./actor.server";
import { approveTask, assignTask, fileTask, readTask, releaseTask, sendBackTask, submitTask, type EnvelopeContext, type TaskOutcome } from "./envelope.server";
import { decideReview, mayAssign, mayClaimUnnamed, mayTake, mayTakeNow } from "./policy";
import { kindOf, TASK_KINDS } from "./registry.server";
import { reviewerChange } from "./reviewer-change.server";
import { taskAccess } from "./access.server";
import type { TaskActor } from "./contract";
import { DUPLICATE_PAIR_KIND, maySettle, pairIds, SPLIT_KIND, type PairResult, type SplitResult } from "./kinds/duplicate.server";
import { isQueryTaskKind } from "./kinds/query.server";
import { isFollowUpKind } from "./kinds/follow-up.server";
import { HEADING_KIND } from "./kinds/heading.server";
import { PROPOSAL_KIND } from "./kinds/proposal.server";
import { PROMOTION_KIND } from "./types";

type Ctx = Readonly<RouterContextProvider> & { cloudflare: { env: Env } };

const NOTE_EVENTS = ["submitted", "sent_back", "approved", "edited", "released"] as const;
const HELD = ["assigned", "in_progress", "sent_back"];

/** The HTTP status of a refused move. */
export const REFUSAL_STATUS: Record<string, number> = {
  ...ACCESS_REFUSAL_STATUS,
  changed: 409,
  not_allowed: 403,
  steward_required: 403,
  volunteers_off: 403,
  not_for_volunteers: 403,
  note_required: 400,
  invalid_result: 400,
  subject_not_found: 404,
  already_merged: 409,
  already_ruled: 409,
  record_changed: 409,
  record_exists: 409,
  no_code_prefix: 409,
  evidence_refused: 409,
  link_collision: 409,
};

/**
 * Whether the person opens a task of an authority kind: a volunteer who
 * is only that, while they hold it or review it as its named reviewer;
 * anyone else with a part in it, or who works in authorities. A kind
 * closed to volunteers (`closedToVolunteers`) opens to one only if they
 * work in authorities.
 */
export function mayOpenAuthorityTask(user: User, actor: TaskActor, confined: boolean, task: TaskRow): boolean {
  if (actor.standing === "volunteer" && !actor.noStanding && kindOf(task.kind)?.closedToVolunteers) return !confined && canWorkInArea(user, "authorities");
  if (confined) return (task.assigneeId === user.id && [...HELD, "in_review"].includes(task.state)) || (task.reviewerId === user.id && task.state === "in_review");
  return task.assigneeId === user.id || task.reviewerId === user.id || canReview(actor, task) || mayAssign(actor, { projectId: task.projectId, module: "authorities" }) || canWorkInArea(user, "authorities");
}

/**
 * Whether the person opens a heading because they may take it, as the
 * envelope decides that (`mayTakeNow`), until someone holds it. It is
 * kept apart from `mayOpenAuthorityTask`, which also says who is told of
 * a task: nobody is told of one they only may take.
 */
export const opensToTake = (tenant: Tenant & FederationCapabilities, actor: TaskActor, task: TaskRow): boolean =>
  task.kind === HEADING_KIND && mayTakeNow(tenant, kindOf(HEADING_KIND)!, actor, task);

/** The task of an authority kind, the person and their actor, after the access checks of the module header. */
export async function requireAuthorityTask(context: Ctx, taskId: string, kind: string) {
  const user: User = context.get(userContext);
  const db = drizzle(context.cloudflare.env.DB);
  const tenant = await withFederationCapabilities(db, context.get(tenantContext));
  requireWorkSystem(tenant);
  const task = await readTask(db, tenant.id, taskId);
  if (!task || task.kind !== kind || !hasCapability(tenant, "authorities")) throw new Response("Not Found", { status: 404 });
  const actor = await loadTaskActor(db, tenant, user);
  // With no part in the task, the records and descriptions it shows stay closed.
  const confined = await isConfinedVolunteer(db, context);
  const toTake = opensToTake(tenant, actor, task);
  if (!mayOpenAuthorityTask(user, actor, confined, task) && !toTake) throw new Response("Not Found", { status: 404 });
  // Whoever opens it only as its doer or its reviewer writes on it while it still names them.
  const onlyAsNamed = !toTake && !mayOpenAuthorityTask(user, actor, confined, { ...task, assigneeId: null, reviewerId: null });
  const named: SQL | null = onlyAsNamed
    ? sql`EXISTS (SELECT 1 FROM tasks n WHERE n.id = ${task.id} AND (n.assignee_id = ${user.id} OR (n.reviewer_id = ${user.id} ${confined ? sql`AND n.state = 'in_review'` : sql``})))`
    : null;
  return { db, user, tenant, task, actor, named };
}

/** The address of a split task's page: the split page of its record, with the task. */
export const splitTaskPath = (task: Pick<TaskRow, "id" | "subjectType" | "subjectId">) =>
  `/admin/${task.subjectType === "place" ? "places" : "entities"}/${task.subjectId}/split?task=${task.id}`;

export async function loadTaskPage(request: Request, context: Ctx, taskId: string) {
  const db = drizzle(context.cloudflare.env.DB);
  const tenant = context.get(tenantContext);
  const task = await readTask(db, tenant.id, taskId);
  if (task && isQueryTaskKind(task.kind)) {
    const { loadQueryTask } = await import("../queries/page.server");
    return { page: "query" as const, ...(await loadQueryTask(request, context, taskId)) };
  }
  if (task?.kind === SPLIT_KIND) {
    await requireAuthorityTask(context, taskId, SPLIT_KIND);
    throw redirect(splitTaskPath(task));
  }
  if (task?.kind === DUPLICATE_PAIR_KIND) return loadPairTask(request, context, taskId);
  if (task?.kind === PROPOSAL_KIND) {
    const { loadProposalTask } = await import("./proposal-page.server");
    return loadProposalTask(context, taskId);
  }
  if (task && isFollowUpKind(task.kind)) {
    const { loadFollowUpTask } = await import("./follow-up-page.server");
    return loadFollowUpTask(context, taskId);
  }
  if (task?.kind === HEADING_KIND) {
    const { loadHeadingTask } = await import("./heading-page.server");
    return loadHeadingTask(context, taskId);
  }
  // Description creation is done on the Create descriptions page, which checks who may open it.
  if (task?.kind === PROMOTION_KIND) throw redirect(`/admin/cataloguing/promote?task=${task.id}`);
  throw new Response("Not Found", { status: 404 });
}

export async function taskPageAction(request: Request, context: Ctx, taskId: string): Promise<Response> {
  const db = drizzle(context.cloudflare.env.DB);
  const tenant = context.get(tenantContext);
  const task = await readTask(db, tenant.id, taskId);
  if (task && isQueryTaskKind(task.kind)) {
    const { queryTaskAction } = await import("../queries/page.server");
    return queryTaskAction(request, context, taskId);
  }
  if (task?.kind === DUPLICATE_PAIR_KIND) return pairTaskAction(request, context, taskId);
  if (task?.kind === PROPOSAL_KIND) {
    const { proposalTaskAction } = await import("./proposal-page.server");
    return proposalTaskAction(request, context, taskId);
  }
  if (task && isFollowUpKind(task.kind)) {
    const { followUpTaskAction } = await import("./follow-up-page.server");
    return followUpTaskAction(request, context, taskId);
  }
  if (task?.kind === HEADING_KIND) {
    const { headingTaskAction } = await import("./heading-page.server");
    return headingTaskAction(request, context, taskId);
  }
  throw new Response("Not Found", { status: 404 });
}

/** The names (else emails) of the people a task names, by id. */
async function names(db: DrizzleD1Database<any>, ids: (string | null)[]): Promise<Map<string, string>> {
  const { actorNames } = await import("../queries/page.server");
  return actorNames(db, ids);
}

/** The comments of a possible duplicate, for its page. */
async function commentsOf(db: DrizzleD1Database<any>, user: User, task: TaskRow) {
  const { loadTaskComments } = await import("./task-comments.server");
  return (await loadTaskComments(db, user, task))!;
}

async function notesOf(db: DrizzleD1Database<any>, taskId: string) {
  return db
    .select({ event: taskEvents.event, note: taskEvents.note, actorUserId: taskEvents.actorUserId, actorLabel: taskEvents.actorLabel, createdAt: taskEvents.createdAt })
    .from(taskEvents)
    .where(and(eq(taskEvents.taskId, taskId), inArray(taskEvents.event, [...NOTE_EVENTS])))
    .orderBy(asc(taskEvents.createdAt))
    .all();
}

/** Whether `actor` may review the task now, as the envelope will decide. */
export const canReviewTask = (actor: TaskActor, task: TaskRow) => canReview(actor, task);

function canReview(actor: TaskActor, task: TaskRow): boolean {
  return (
    task.state === "in_review" &&
    task.assigneeId !== actor.userId &&
    !actor.noStanding &&
    !(actor.standing === "volunteer" && kindOf(task.kind)?.closedToVolunteers) &&
    // A kind may let others review its work whoever is named, but never the stewards' pool.
    (task.stewardRequired ? actor.isSteward : task.reviewerPool === null && !actor.reviewsNothing && kindOf(task.kind)?.mayReviewKind?.(actor) ? true : task.reviewerId ? task.reviewerId === actor.userId : task.reviewerPool ? actor.isSteward : mayClaimUnnamed(actor, task.projectId))
  );
}

/** A description naming a record of the pair, with the labels of the roles the record holds in it. */
export interface PairTaskDescription extends PairDescription {
  roleLabels: string[];
}

/** One record of a pair as the comparison shows it. */
export interface PairTaskRecord {
  id: string;
  code: string;
  name: string;
  entityType: string | null;
  dates: string | null;
  nameVariants: string[];
  /** As the record's history gives them; null when there are none. */
  sources: HistoryValue | null;
  placeType: string | null;
  /** Outside identifiers: a place has a TGN id, any other record the other three. */
  tgnId: string | null;
  wikidataId: string | null;
  viafId: string | null;
  dbeId: string | null;
  /** The record a merged one went into, when the workspace sees it. */
  mergedInto: string | null;
  /** What became of a record that is no longer one to work on. */
  gone: "merged" | "deleted" | null;
  /** The code of the record a merged one went into, when the workspace sees it. */
  goneInto: string | null;
  shared: boolean;
  descriptions: PairTaskDescription[];
  descriptionTotal: number;
  /** The people, families and bodies named in the same descriptions, and the places. */
  entities: PairNeighbour[];
  places: PairNeighbour[];
  /** Null for a deleted record. */
  origin: PairOrigin | null;
}

const variants = (json: string | null): string[] => {
  try {
    const v = JSON.parse(json || "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

async function readPairRecords(db: DrizzleD1Database<any>, tenant: Tenant, recordType: AuthorityRecordType, ids: string[]) {
  if (recordType === "place") {
    const rows = await db
      .select({ id: places.id, code: places.placeCode, name: places.displayName, placeType: places.placeType, nameVariants: places.nameVariants, tgnId: places.tgnId, mergedInto: places.mergedInto, tenantId: places.tenantId, createdAt: places.createdAt, legacyIds: places.legacyIds })
      .from(places)
      .where(and(authorityScope(places, tenant.federationId, tenant.id), inArray(places.id, ids)))
      .all();
    return rows.map((r) => ({ ...r, entityType: null, dates: null, sources: null, wikidataId: null, viafId: null, dbeId: null }));
  }
  const rows = await db
    .select({ id: entities.id, code: entities.entityCode, name: entities.displayName, entityType: entities.entityType, dates: entities.datesOfExistence, nameVariants: entities.nameVariants, sources: entities.sources, wikidataId: entities.wikidataId, viafId: entities.viafId, dbeId: entities.dbeId, mergedInto: entities.mergedInto, tenantId: entities.tenantId, createdAt: entities.createdAt, legacyIds: entities.legacyIds })
    .from(entities)
    .where(and(authorityScope(entities, tenant.federationId, tenant.id), inArray(entities.id, ids)))
    .all();
  return rows.map((r) => ({ ...r, placeType: null, tgnId: null, entityType: r.entityType as string | null }));
}

/** The records among `ids` that are in no workspace: deleted, or never there. */
export async function deletedAmong(db: DrizzleD1Database<any>, recordType: AuthorityRecordType, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const table = recordType === "place" ? places : entities;
  const there = await db.select({ id: table.id }).from(table).where(sql`${table.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`).all();
  const exist = new Set(there.map((r) => r.id));
  return new Set(ids.filter((id) => !exist.has(id)));
}

/** Whether a task is closed, so that its page can be read with a record of its pair deleted. */
export const isClosedTask = (task: Pick<TaskRow, "state">): boolean => task.state === "done" || task.state === "withdrawn";

/** The codes of deleted records the workspace saw, its own or its federation's shared ones, from the journal's row of each deletion. */
async function deletedCodes(db: DrizzleD1Database<any>, tenant: Tenant, recordType: AuthorityRecordType, ids: readonly string[]): Promise<Map<string, string>> {
  const rows = await db.select({ id: changelog.recordId, diff: changelog.diff }).from(changelog)
    .where(and(inArray(changelog.recordId, [...ids]), eq(changelog.recordType, recordType), eq(changelog.kind, "delete"))).all();
  const codes = new Map<string, string>();
  for (const r of rows) {
    const old = (field: string) => (JSON.parse(r.diff) as Record<string, { old?: unknown } | undefined>)[field]?.old ?? null;
    const code = old(recordType === "place" ? "placeCode" : "entityCode");
    const owner = old("tenantId");
    if (typeof code === "string" && old("federationId") === tenant.federationId && (owner === null || owner === tenant.id)) codes.set(r.id, code);
  }
  return codes;
}

/** The two records of a pair's task as its page may show them, a deleted one as null; null when the page does not open on them. */
async function readPairSides(db: DrizzleD1Database<any>, tenant: Tenant, task: TaskRow) {
  const recordType: AuthorityRecordType = task.subjectType === "place-pair" ? "place" : "entity";
  const ids = pairIds(task.subjectId);
  if (!ids) return null;
  const rows = await readPairRecords(db, tenant, recordType, ids);
  const row = (id: string) => rows.find((r) => r.id === id) ?? null;
  const missing = ids.filter((id) => row(id) === null);
  if (missing.length > 0 && (!isClosedTask(task) || (await deletedAmong(db, recordType, missing)).size < missing.length)) return null;
  return { recordType, ids, rowA: row(ids[0]), rowB: row(ids[1]), missing };
}

/** Whether the page of a heading's task, or of a possible duplicate's, opens for the person; false for any other kind. */
export async function opensDecisionTask(context: Ctx, task: TaskRow): Promise<boolean> {
  if (task.kind !== HEADING_KIND && task.kind !== DUPLICATE_PAIR_KIND) return false;
  try {
    const { db, tenant } = await requireAuthorityTask(context, task.id, task.kind);
    return task.kind === HEADING_KIND || (await readPairSides(db, tenant, task)) !== null;
  } catch (e) {
    if (e instanceof Response && e.status === 404) return false;
    throw e;
  }
}

export async function loadPairTask(request: Request, context: Ctx, taskId: string) {
  const { db, user, tenant, task, actor } = await requireAuthorityTask(context, taskId, DUPLICATE_PAIR_KIND);
  const sides = await readPairSides(db, tenant, task);
  if (!sides) throw new Response("Not Found", { status: 404 });
  const { recordType, ids, rowA, rowB, missing } = sides;
  const seed = (id: string, row: typeof rowA) => ({ id, createdAt: row?.createdAt ?? 0, legacyIds: row?.legacyIds ?? null });
  const context2 = await loadPairContextFor(db, {
    context,
    requestUrl: request.url,
    kind: recordType === "place" ? "places" : "entities",
    seeds: [seed(ids[0], rowA), seed(ids[1], rowB)],
    ownedHere: new Set([rowA, rowB].flatMap((r) => (r?.tenantId === tenant.id ? [r.id] : []))),
  });
  const codes = missing.length > 0 ? await deletedCodes(db, tenant, recordType, missing) : new Map<string, string>();
  // The records the merged ones went into, by their codes: one of the pair, or another the workspace sees.
  const into = [rowA, rowB].flatMap((r) => (r?.mergedInto ? [r.mergedInto] : []));
  const survivors = into.length > 0 ? await readPairRecords(db, tenant, recordType, into) : [];
  // A merge or a split adds a line to the sources that names the other record.
  const { readableSources } = await import("../record-history.server");
  const [sourcesA, sourcesB] = await readableSources(db, tenant, user, [rowA?.sources ?? "", rowB?.sources ?? ""]);
  // The role labels come from the federation's lists; a relation side's from the relation roles.
  const { readRolePickers } = await import("../vocabulary.server");
  const { entityRoleLabel, placeRoleLabel } = await import("../role-options");
  const roles = await readRolePickers(db, tenant.federationId, context);
  const described = (d: PairDescription): PairTaskDescription => ({
    ...d,
    roleLabels: [
      ...d.roles.map((x) => (recordType === "place" ? placeRoleLabel(roles.labels, x) : entityRoleLabel(roles.labels, x))),
      ...d.relationRoles.map((x) => entityRoleLabel(roles.labels, x, true)),
    ],
  });
  const deleted = (id: string): PairTaskRecord => ({
    id, code: codes.get(id) ?? id, name: codes.get(id) ?? id, entityType: null, dates: null, nameVariants: [], sources: null, placeType: null, tgnId: null, wikidataId: null, viafId: null, dbeId: null,
    mergedInto: null, gone: "deleted", goneInto: null, shared: false, descriptions: [], descriptionTotal: 0, entities: [], places: [], origin: null,
  });
  const survivorOf = (r: NonNullable<typeof rowA>) => survivors.find((x) => x.id === r.mergedInto) ?? null;
  const view = (r: NonNullable<typeof rowA>, sources: HistoryValue): PairTaskRecord => ({
    id: r.id,
    code: r.code ?? r.id,
    name: r.name,
    entityType: r.entityType,
    dates: r.dates ?? null,
    nameVariants: variants(r.nameVariants),
    sources: sources.is === "empty" ? null : sources,
    placeType: r.placeType ?? null,
    tgnId: r.tgnId ?? null,
    wikidataId: r.wikidataId ?? null,
    viafId: r.viafId ?? null,
    dbeId: r.dbeId ?? null,
    mergedInto: survivorOf(r)?.id ?? null,
    gone: r.mergedInto ? "merged" : null,
    goneInto: survivorOf(r)?.code ?? null,
    shared: r.tenantId === null,
    descriptions: context2[r.id].descriptions.map(described),
    descriptionTotal: context2[r.id].descriptionTotal,
    entities: context2[r.id].entities,
    places: context2[r.id].places,
    origin: context2[r.id].origin,
  });
  const a = rowA ? view(rowA, sourcesA) : deleted(ids[0]);
  const b = rowB ? view(rowB, sourcesB) : deleted(ids[1]);

  // The facts the duplicate check stored for the pair, when it stored any. They
  // hold the dates and offices of both records, so a deleted one leaves none.
  let facts: PairFacts | null = null;
  if (recordType === "entity" && missing.length === 0) {
    const stored = await db
      .select({ facts: duplicateCandidates.facts })
      .from(duplicateCandidates)
      .where(and(eq(duplicateCandidates.tenantId, tenant.id), eq(duplicateCandidates.idA, ids[0]), eq(duplicateCandidates.idB, ids[1])))
      .get();
    if (stored?.facts) {
      const { resolveFacts } = await import("../duplicate-stored.server");
      try {
        facts = (await resolveFacts(db, tenant, [JSON.parse(stored.facts) as PairFacts]))[0] ?? null;
      } catch {
        facts = null;
      }
    }
  }

  const project = await db.select({ id: projects.id, name: projects.name }).from(projects).where(eq(projects.id, task.projectId)).get();
  const events = await notesOf(db, task.id);
  const people = await names(db, [task.originUserId, task.assigneeId, task.reviewerId, ...events.map((e) => e.actorUserId)]);
  const doer = task.assigneeId === actor.userId;
  const held = doer && HELD.includes(task.state);
  const assigner = mayAssign(actor, { projectId: task.projectId, module: "authorities" });
  const scope = a.shared || b.shared ? "federation" : "workspace";
  const facts_ = { scope } as Parameters<typeof maySettle>[1];
  const result = task.result ? (JSON.parse(task.result) as PairResult) : null;
  const reviewing = canReview(actor, task);

  return {
    page: "pair" as const,
    task: {
      id: task.id,
      kind: task.kind,
      state: task.state,
      writeId: task.writeId,
      createdAt: task.createdAt,
      reviewOutcome: task.reviewOutcome,
      reviewerPool: task.reviewerPool,
    },
    recordKind: recordType === "place" ? ("places" as const) : ("entities" as const),
    project: project ?? null,
    filer: task.originLabel ?? (task.originUserId ? (people.get(task.originUserId) ?? null) : null),
    assignee: task.assigneeId ? { id: task.assigneeId, name: people.get(task.assigneeId) ?? "" } : null,
    reviewer: task.reviewerId ? (people.get(task.reviewerId) ?? null) : null,
    shared: scope === "federation",
    a,
    b,
    facts,
    result,
    notes: events
      .filter((e) => e.note)
      .map((e) => ({ event: e.event, note: e.note!, by: e.actorUserId ? (people.get(e.actorUserId) ?? "") : (e.actorLabel ?? ""), at: e.createdAt })),
    comments: await commentsOf(db, user, task),
    may: {
      take: task.state === "backlog" && !actor.noStanding && (mayTake(actor) || assigner),
      answer: held && !actor.noStanding,
      review: reviewing,
      // A merge is approved only by someone who settles authority records.
      approve: reviewing && (result?.answer !== "merge" || maySettle(actor, facts_)),
      release: ["assigned", "in_progress"].includes(task.state) && (doer || assigner),
      fileSplit: (held || assigner) && !actor.noStanding && !a.gone && !b.gone,
      // The records' own pages, which the comparison links the names to.
      openRecords: canWorkInArea(user, "authorities"),
    },
    reviewWaived: {
      merge: !decideReview(actor, scope, maySettle(actor, facts_)).required,
      apart: !decideReview(actor, scope).required,
      unsure: !decideReview(actor, scope).required,
    },
    reviewerChange: await reviewerChange(db, tenant, actor, task),
    me: user.id,
  };
}

export type PairTaskPage = Awaited<ReturnType<typeof loadPairTask>>;

function parseJson(raw: FormDataEntryValue | null): unknown {
  if (typeof raw !== "string") return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

const answer = (out: TaskOutcome<object>) =>
  out.ok
    ? Response.json({ ok: true })
    : Response.json({ ok: false, reason: out.reason, ...(out.detail ? { detail: out.detail } : {}) }, { status: REFUSAL_STATUS[out.reason] ?? 400 });

export async function pairTaskAction(request: Request, context: Ctx, taskId: string): Promise<Response> {
  const { db, user, tenant, task, actor, named } = await requireAuthorityTask(context, taskId, DUPLICATE_PAIR_KIND);
  const form = await request.formData();
  const { actOnTaskComments } = await import("./task-comments.server");
  const commented = await actOnTaskComments(db, tenant, user, task, form, Date.now(), named);
  if (commented) return commented;
  const intent = String(form.get("intent") ?? "");
  const writeId = String(form.get("writeId") ?? "");
  const note = typeof form.get("note") === "string" ? String(form.get("note")) : undefined;
  const c: EnvelopeContext = { db, tenant, actor, now: Date.now(), kinds: TASK_KINDS };
  switch (intent) {
    case "take":
      return answer(await assignTask(c, { taskId: task.id, to: { userId: actor.userId, standing: actor.standing }, expectedWriteId: writeId }));
    case "submit":
      return answer(await submitTask(c, { taskId: task.id, result: parseJson(form.get("result")), note, expectedWriteId: writeId }));
    case "approve":
      return answer(await approveTask(c, { taskId: task.id, note, expectedWriteId: writeId }));
    case "edit":
      return answer(await approveTask(c, { taskId: task.id, editedResult: parseJson(form.get("result")), note, expectedWriteId: writeId }));
    case "send_back":
      return answer(await sendBackTask(c, { taskId: task.id, note: note ?? "", expectedWriteId: writeId }));
    case "release":
      return answer(await releaseTask(c, { taskId: task.id, note, expectedWriteId: writeId }));
    case "file_split": {
      const recordId = String(form.get("recordId") ?? "");
      const ids = pairIds(task.subjectId);
      if (!ids || !ids.includes(recordId)) return Response.json({ ok: false, reason: "invalid" }, { status: 400 });
      const project = await ensureStandingProject(db, tenant, user.id);
      const out = await fileTask(c, {
        kind: SPLIT_KIND,
        projectId: project.id,
        subject: { type: task.subjectType === "place-pair" ? "place" : "entity", id: recordId },
        origin: { kind: "person" },
      });
      return out.ok ? Response.json({ ok: true, taskId: out.taskId }) : answer(out);
    }
    default:
      return Response.json({ ok: false, reason: "unknown_intent" }, { status: 400 });
  }
}

/** The split task the split page shows, for the record it is on; 404 for any other. */
export async function loadSplitTask(context: Ctx, recordType: AuthorityRecordType, recordId: string, taskId: string) {
  const { db, tenant, task, actor } = await requireAuthorityTask(context, taskId, SPLIT_KIND);
  if (task.subjectType !== recordType || task.subjectId !== recordId) throw new Response("Not Found", { status: 404 });
  const events = await notesOf(db, task.id);
  const people = await names(db, [task.assigneeId, task.reviewerId, ...events.map((e) => e.actorUserId)]);
  const doer = task.assigneeId === actor.userId;
  const held = doer && HELD.includes(task.state);
  const assigner = mayAssign(actor, { projectId: task.projectId, module: "authorities" });
  const shared = (await db
    .select({ tenantId: recordType === "place" ? places.tenantId : entities.tenantId })
    .from(recordType === "place" ? places : entities)
    .where(eq(recordType === "place" ? places.id : entities.id, recordId))
    .get())?.tenantId === null;
  const facts = { scope: shared ? "federation" : "workspace" } as Parameters<typeof maySettle>[1];
  const reviewing = canReview(actor, task);
  return {
    id: task.id,
    state: task.state,
    writeId: task.writeId,
    reviewerPool: task.reviewerPool,
    assignee: task.assigneeId ? (people.get(task.assigneeId) ?? "") : null,
    reviewer: task.reviewerId ? (people.get(task.reviewerId) ?? null) : null,
    reviewerChange: await reviewerChange(db, tenant, actor, task),
    shared,
    result: task.result ? (JSON.parse(task.result) as SplitResult) : null,
    notes: events
      .filter((e) => e.note)
      .map((e) => ({ event: e.event, note: e.note!, by: e.actorUserId ? (people.get(e.actorUserId) ?? "") : (e.actorLabel ?? ""), at: e.createdAt })),
    may: {
      take: task.state === "backlog" && !actor.noStanding && (mayTake(actor) || assigner),
      answer: held && !actor.noStanding,
      review: reviewing,
      approve: reviewing && maySettle(actor, facts),
      release: ["assigned", "in_progress"].includes(task.state) && (doer || assigner),
    },
  };
}

export type SplitTaskView = Awaited<ReturnType<typeof loadSplitTask>>;

/** A split page's task move (`task_*`), answered as the page reads it. */
export async function splitTaskAction(context: Ctx, recordType: AuthorityRecordType, recordId: string, form: FormData) {
  const taskId = String(form.get("taskId") ?? "");
  const { db, tenant, task, actor } = await requireAuthorityTask(context, taskId, SPLIT_KIND);
  if (task.subjectType !== recordType || task.subjectId !== recordId) throw new Response("Not Found", { status: 404 });
  const intent = String(form.get("_action") ?? "");
  const writeId = String(form.get("writeId") ?? "");
  const note = typeof form.get("note") === "string" ? String(form.get("note")) : undefined;
  const c: EnvelopeContext = { db, tenant, actor, now: Date.now(), kinds: TASK_KINDS };
  let out: TaskOutcome<object>;
  switch (intent) {
    case "task_take":
      out = await assignTask(c, { taskId, to: { userId: actor.userId, standing: actor.standing }, expectedWriteId: writeId });
      break;
    case "task_submit": {
      const { force: _force, malformed, ...input } = splitInputFromForm(form);
      // A list of links that is not a list of ids is refused, never submitted as no links.
      if (malformed) return { ok: false as const, taskRefusal: "invalid_result", detail: null };
      out = await submitTask(c, { taskId, result: input, note, expectedWriteId: writeId });
      break;
    }
    case "task_approve":
      out = await approveTask(c, { taskId, note, expectedWriteId: writeId });
      break;
    case "task_send_back":
      out = await sendBackTask(c, { taskId, note: note ?? "", expectedWriteId: writeId });
      break;
    case "task_release":
      out = await releaseTask(c, { taskId, note, expectedWriteId: writeId });
      break;
    default:
      return { ok: false as const, taskRefusal: "unknown_intent" };
  }
  return out.ok ? { ok: true as const, taskMoved: intent } : { ok: false as const, taskRefusal: out.reason, detail: out.detail ?? null };
}

/**
 * Whether the person holds or reviews a task that covers every record
 * given (`taskAccess` at work or review), for a route that a task's
 * records open beyond its usual gate.
 */
export async function coveredByTask(
  db: DrizzleD1Database<any>,
  tenant: Tenant & FederationCapabilities,
  user: User,
  records: ReadonlyArray<{ type: string; id: string }>,
): Promise<boolean> {
  if (!user.standing) return false;
  for (const r of records) {
    const level = await taskAccess(db, tenant, { userId: user.id, standing: user.standing }, r);
    if (level !== "work" && level !== "review") return false;
  }
  return records.length > 0;
}

// @version v0.12.0
