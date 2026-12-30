/**
 * Create descriptions — the page's loader and action
 *
 * This module deals with what the Create descriptions page
 * (`/admin/cataloguing/promote`) reads and does, kept here so the route
 * module imports no server module outside its loader and action.
 *
 * The page has two forms. With `?task=`, it is a description creation
 * task's page (`loadPromotionTask`): open to the task's doer, its named
 * reviewer, whoever may review it now, whoever may assign it, and
 * records admins and workspace admins; anyone else gets 404. It shows
 * the volume, the task's entries with their fields and the codes held,
 * the parent description, each entry's link roles the federation no
 * longer approves, the notes the moves carried, how many of the
 * volume's descriptions still wait for their manifest, and what the
 * person may do: take, answer (set the codes and submit), review,
 * approve, release, write pending manifests again.
 *
 * Without a task, it is the workspace's view of description creation
 * (`loadPromotePage`), for records admins and workspace admins: the open
 * description creation tasks, the volumes with entries ready (each with a
 * project holding it), the approved entries that have no type, per
 * volume, with the reason they cannot become descriptions, and the
 * stored manifests still to be written.
 * Anyone else gets 404. Nothing on the page creates descriptions without
 * a task.
 *
 * Whoever may review a task here reviews it as the review queue offers
 * it: unnamed work only in a project holding the task's volume that they
 * belong to, unless they may apply the kind.
 *
 * `promotePageAction` runs one move by `_action`:
 *
 *   - `task_take`, `task_release` (with a note), `task_send_back` (with
 *     a note);
 *   - `task_submit`: the entries chosen and their codes, with the
 *     pattern used; each entry's `updatedAt` and fingerprint (its fields
 *     and the links a person wrote on it) are read here, so the approval
 *     can refuse an entry edited after submission;
 *   - `task_approve`, and `task_edit_approve` with codes changed and a
 *     note: the held result with the new codes, for the entries held;
 *   - `retry_manifests`: writes a task's stored manifests again (or the
 *     workspace's, without a task), for records admins and workspace
 *     admins; it refuses with `destination_changed`, writing none of
 *     those, when they were built for a destination other than the
 *     workspace's current one.
 *
 * Every move that can create descriptions (an approval, a submission
 * the envelope applies at once) first resolves the
 * workspace's storage destination, and refuses with
 * `tenant_destination_unset` before anything is written when it is not
 * set up. Once the move's batch has committed, the task's stored
 * manifests are written (`writePendingManifests`); the answer says how
 * many are still pending. An approval whose batch committed answers
 * success whatever fails after it: an error thrown once the task is done
 * is logged, and a manifest write that throws leaves the manifests
 * stored and waiting, counted when the count can be read. A submission
 * applied at once stores an operation id in its result: when the
 * submission throws, the task is read again, and the request succeeded
 * only when the task is done with that id; done by another request, the
 * answer is `submitted_elsewhere` (`approved_elsewhere` for an approval),
 * with the count waiting, or without a count when it cannot be read. The page counts the task's stored manifests,
 * read by the task, so they stay listed after its volume is deleted. A refusal answers `{ ok: false, reason,
 * detail? }`.
 *
 * One request makes at most `REQUEST_D1_CALL_BUDGET` D1 calls (900, under
 * the 1,000 D1 allows one invocation): the page counts the calls made
 * through its database, keeps `MIDDLEWARE_D1_CALL_RESERVE` for the
 * middleware's calls before the action, and the manifests a request
 * cannot write within what is left after those and the approval's own
 * stay pending (`deferred`), for a retry. A request with too little left
 * to start writes none and leaves the count out of its answer.
 *
 * `deps.destination` resolves the manifest writer and address, and
 * `deps.callBudget` the request's call budget; tests pass their own.
 *
 * @version v0.12.0
 */

import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import { ACCESS_REFUSAL_STATUS } from "../access-refusal";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { RouterContextProvider } from "react-router";
import { tenantContext, userContext, type Tenant, type User } from "../../context";
import { descriptions, entries, projects, projectVolumes, taskEvents, tasks, vocabularyValues, volumes, type TaskRow } from "../../db/schema";
import { hasCapability, requireWorkSystem, withFederationCapabilities, type FederationCapabilities } from "../tenant";
import { loadTaskActor } from "../tasks/actor.server";
import { approveTask, assignTask, readTask, releaseTask, sendBackTask, submitTask, type EnvelopeContext, type TaskOutcome } from "../tasks/envelope.server";
import { decideReview, mayAssign, mayReview, mayTake } from "../tasks/policy";
import { TASK_KINDS } from "../tasks/registry.server";
import { reviewerChange } from "../tasks/reviewer-change.server";
import type { TaskActor } from "../tasks/contract";
import { mayCreateDescriptions, promotionKind, taskEntryIds, type PromotionResult } from "../tasks/kinds/promotion.server";
import { OPEN_TASK_STATES, PROMOTION_KIND } from "../tasks/types";
import { lastPages } from "../pages/entry-ends";
import { outlineSql, readEntryEnds, type OutlineRow } from "../pages/entry-ends.server";
import { memberForTaskSql } from "../tasks/subject-holders.server";
import { isConfinedVolunteer } from "../volunteer.server";
import {
  entryFingerprint,
  readEntryLinkStamps,
  refusedLinkRoles,
  listPendingManifests,
  pendingManifestCount,
  pendingManifestTotal,
  presetManifestTarget,
  PENDING_PAGE_SIZE,
  REQUEST_D1_CALL_BUDGET,
  writePendingManifests,
  countD1Calls,
  type ManifestTarget,
} from "./promote.server";
import type { ManifestWriter } from "../pipeline/canonical.server";

type Ctx = Readonly<RouterContextProvider> & { cloudflare: { env: Env } };

/** Where the workspace's manifests go now, and the writer for it. */
export interface ManifestDestination extends ManifestTarget {
  writer: ManifestWriter;
}

export interface PromotePageDeps {
  /** The workspace's manifest writer and address; throws `TenantDestinationError` when it has none. */
  destination(db: DrizzleD1Database<any>, tenant: Tenant, env: Env): Promise<ManifestDestination>;
  /** At most this many D1 calls in one request; `REQUEST_D1_CALL_BUDGET` by default. */
  callBudget?: number;
}

/**
 * D1 calls kept for the middleware that runs before the action (the
 * language's workspace, the session's user and workspace, a grant, the
 * standing, the last-activity read and write, a grant's audit row, the
 * member and volunteer checks), which this page does not count. Above the
 * most those make on their longest path, with every read retried as often
 * as `retryD1Read` allows; `tests/promote/request-budget.test.ts` measures
 * that path against it.
 */
export const MIDDLEWARE_D1_CALL_RESERVE = 60;

/** The request's database, counting the D1 calls made through it, one per context. */
const requestDb = new WeakMap<object, { db: DrizzleD1Database<any>; calls: () => number }>();

function dbFor(context: Ctx): { db: DrizzleD1Database<any>; calls: () => number } {
  const held = requestDb.get(context);
  if (held) return held;
  const counted = countD1Calls(context.cloudflare.env.DB);
  const made = { db: drizzle(counted.binding), calls: counted.calls };
  requestDb.set(context, made);
  return made;
}

const defaultDeps: PromotePageDeps = {
  async destination(db, tenant, env) {
    const { resolveTenantDestination } = await import("../pipeline/tenant-destination.server");
    const { s3ManifestWriter } = await import("../pipeline/canonical.server");
    const d = await resolveTenantDestination(db, tenant, env);
    return {
      writer: s3ManifestWriter(
        { endpoint: d.manifestEndpoint, bucket: d.manifestBucket, keyId: d.manifestWrite.keyId, secretKey: d.manifestWrite.secretKey },
        undefined,
        d.manifestKeyPrefix,
      ),
      endpoint: d.manifestEndpoint,
      bucket: d.manifestBucket,
      keyPrefix: d.manifestKeyPrefix,
      manifestBaseUrl: d.manifestBaseUrl,
    };
  },
};

const NOTE_EVENTS = ["submitted", "sent_back", "approved", "edited", "released"] as const;
const HELD = ["assigned", "in_progress", "sent_back"];

/** The fields an entry carries over to its description, by name. */
export const MAPPED_FIELDS = [
  "title",
  "translatedTitle",
  "resourceType",
  "dateExpression",
  "dateStart",
  "dateEnd",
  "extent",
  "scopeContent",
  "language",
  "descriptionNotes",
  "internalNotes",
  "descriptionLevel",
] as const;

/** How many of the mapped fields an entry has filled. */
export const mappedFieldCount = (entry: Record<string, unknown>) => MAPPED_FIELDS.filter((f) => entry[f] != null && entry[f] !== "").length;

/** The person and the workspace; `requireWorkSystem` unless `workSystem` is "any". */
async function base(context: Ctx, workSystem: "on" | "any" = "on") {
  const user: User = context.get(userContext);
  const { db } = dbFor(context);
  const tenant = await withFederationCapabilities(db, context.get(tenantContext));
  if (workSystem === "on") requireWorkSystem(tenant);
  const actor = await loadTaskActor(db, tenant, user);
  return { user, db, tenant, actor };
}

/**
 * Whether `actor` may review the task now: as the envelope decides, and,
 * for unnamed work, only where the review queue offers it (a project
 * holding the task's volume that they belong to), unless they may apply
 * the kind (records admins, workspace admins).
 */
async function canReview(db: DrizzleD1Database<any>, actor: TaskActor, task: TaskRow): Promise<boolean> {
  if (!mayReviewPromotion(actor, task, true)) return false;
  if (mayReviewPromotion(actor, task, false)) return true;
  const member = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, task.id), memberForTaskSql(actor.userId)))
    .get();
  return member !== undefined;
}

/** `canReview`, given whether the person belongs to a project holding the task's volume. */
export const mayReviewPromotion = (actor: TaskActor, task: TaskRow, member: boolean) =>
  task.state === "in_review" && !actor.noStanding && mayReview(actor, task, promotionKind) && (task.reviewerId === actor.userId || mayCreateDescriptions(actor) || member);

/** Whether a person who is not only a volunteer opens a description creation task, given whether they may review it. */
export const mayOpenPromotion = (actor: TaskActor, task: TaskRow, reviews: boolean) =>
  task.assigneeId === actor.userId ||
  task.reviewerId === actor.userId ||
  reviews ||
  mayAssign(actor, { projectId: task.projectId, module: "cataloguing" }) ||
  mayCreateDescriptions(actor);

/** The description creation task and the person, after the access checks of the module header. */
async function requirePromotionTask(context: Ctx, taskId: string) {
  const { user, db, tenant, actor } = await base(context);
  const task = await readTask(db, tenant.id, taskId);
  if (!task || task.kind !== PROMOTION_KIND) throw new Response("Not Found", { status: 404 });
  const allowed =
    !(await isConfinedVolunteer(db, context)) && (mayOpenPromotion(actor, task, false) || (await canReview(db, actor, task)));
  if (!allowed) throw new Response("Not Found", { status: 404 });
  return { user, db, tenant, actor, task };
}

async function names(db: DrizzleD1Database<any>, ids: (string | null)[]) {
  const { actorNames } = await import("../queries/page.server");
  return actorNames(db, ids);
}

/** The volume's own description, under which the new ones go. */
async function parentOf(db: DrizzleD1Database<any>, tenantId: string, volume: { descriptionId: string | null; referenceCode: string }) {
  return (
    (await db
      .select({ id: descriptions.id, title: descriptions.title, referenceCode: descriptions.referenceCode })
      .from(descriptions)
      .where(and(eq(descriptions.tenantId, tenantId), volume.descriptionId ? eq(descriptions.id, volume.descriptionId) : eq(descriptions.referenceCode, volume.referenceCode)))
      .get()) ?? null
  );
}

export async function loadPromotionTask(context: Ctx, taskId: string) {
  const { db, tenant, actor, task } = await requirePromotionTask(context, taskId);
  const volume = await db
    .select({ id: volumes.id, name: volumes.name, referenceCode: volumes.referenceCode, descriptionId: volumes.descriptionId, manifestUrl: volumes.manifestUrl, pageCount: volumes.pageCount })
    .from(volumes)
    .where(and(eq(volumes.id, task.subjectId), eq(volumes.tenantId, tenant.id)))
    .get();
  const ids = await taskEntryIds(db, task.id);
  const rows = ids.length
    ? await db
        .select()
        .from(entries)
        .where(and(eq(entries.tenantId, tenant.id), sql`${entries.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`))
        .orderBy(asc(entries.startPage), asc(entries.position))
        .all()
    : [];
  // The last page each entry reaches, which most entries leave out of their row.
  const ends = volume ? lastPages(await db.all<OutlineRow>(outlineSql(tenant.id, volume.id)), volume.pageCount) : new Map<string, number>();
  const events = await db
    .select({ event: taskEvents.event, note: taskEvents.note, actorUserId: taskEvents.actorUserId, actorLabel: taskEvents.actorLabel, createdAt: taskEvents.createdAt })
    .from(taskEvents)
    .where(and(eq(taskEvents.taskId, task.id), inArray(taskEvents.event, [...NOTE_EVENTS])))
    .orderBy(asc(taskEvents.createdAt))
    .all();
  const submittedBy = await db
    .select({ actorUserId: taskEvents.actorUserId })
    .from(taskEvents)
    .where(and(eq(taskEvents.taskId, task.id), eq(taskEvents.event, "submitted")))
    .orderBy(sql`${taskEvents.createdAt} DESC`)
    .limit(1)
    .get();
  const people = await names(db, [task.assigneeId, task.reviewerId, submittedBy?.actorUserId ?? null, ...events.map((e) => e.actorUserId)]);
  // The roles of the entries' links that the federation no longer approves, shown before anyone submits.
  const refusedRoles = await refusedLinkRoles(db, tenant.id, tenant.federationId, rows.map((e) => e.id));
  const refusedCodes = [...new Set([...refusedRoles.values()].flat())];
  const roleLabels = new Map(
    (refusedCodes.length
      ? await db
          .select({ list: vocabularyValues.list, code: vocabularyValues.code, labelEn: vocabularyValues.labelEn, labelEs: vocabularyValues.labelEs })
          .from(vocabularyValues)
          .where(and(eq(vocabularyValues.federationId, tenant.federationId), inArray(vocabularyValues.list, ["entity_role", "place_role"]), sql`${vocabularyValues.code} IN (SELECT value FROM json_each(${JSON.stringify(refusedCodes)}))`))
          .all()
      : []
    ).map((v) => [v.code, { en: v.labelEn, es: v.labelEs }]),
  );
  const parent = volume ? await parentOf(db, tenant.id, volume) : null;
  const doer = task.assigneeId === actor.userId;
  const assigner = mayAssign(actor, { projectId: task.projectId, module: "cataloguing" });
  const reviewing = await canReview(db, actor, task);
  const admin = mayCreateDescriptions(actor);
  return {
    task: {
      id: task.id,
      state: task.state,
      writeId: task.writeId,
      assignee: task.assigneeId ? (people.get(task.assigneeId) ?? "") : null,
      reviewer: task.reviewerId ? (people.get(task.reviewerId) ?? null) : null,
      reviewerChange: await reviewerChange(db, tenant, actor, task),
      submittedBy: submittedBy?.actorUserId ? (people.get(submittedBy.actorUserId) ?? null) : null,
      result: task.result ? (JSON.parse(task.result) as PromotionResult) : null,
      notes: events
        .filter((e) => e.note)
        .map((e) => ({ event: e.event, note: e.note!, by: e.actorUserId ? (people.get(e.actorUserId) ?? "") : (e.actorLabel ?? ""), at: e.createdAt })),
      may: {
        take: task.state === "backlog" && !actor.noStanding && actor.standing !== "volunteer" && (mayTake(actor) || assigner),
        answer: doer && HELD.includes(task.state) && !actor.noStanding,
        review: reviewing,
        approve: reviewing && admin,
        release: ["assigned", "in_progress"].includes(task.state) && (doer || assigner),
        // A records admin or workspace admin with the Reviewer standing has their own work applied when they submit it.
        appliesOnSubmit: doer && admin && !decideReview(actor, "workspace", true).required,
        retry: admin,
      },
    },
    volume: volume ? { id: volume.id, name: volume.name, referenceCode: volume.referenceCode, manifestUrl: volume.manifestUrl } : null,
    parent,
    entries: rows.map((e) => ({
      id: e.id,
      title: e.title,
      startPage: e.startPage,
      endPage: ends.get(e.id) ?? e.startPage,
      parentId: e.parentId,
      status: e.descriptionStatus,
      promotedDescriptionId: e.promotedDescriptionId,
      fieldCount: mappedFieldCount(e),
      refusedRoles: (refusedRoles.get(e.id) ?? []).map((code) => ({ code, en: roleLabels.get(code)?.en ?? null, es: roleLabels.get(code)?.es ?? null })),
    })),
    // Read by the task, so a task whose volume is gone still lists them.
    pendingManifests: await pendingManifestCount(db, tenant.id, { taskId: task.id }),
  };
}

export type PromotionTaskView = Awaited<ReturnType<typeof loadPromotionTask>>;

/**
 * The page of the workspace's list to show: `?page=` when it is a
 * positive safe integer, held to the last page there is; page 1 for
 * anything else, a number past the safe integers included.
 */
export function pendingListPage(asked: string | null, total: number): number {
  const last = Math.max(1, Math.ceil(total / PENDING_PAGE_SIZE));
  if (!asked || !/^[1-9][0-9]*$/.test(asked)) return 1;
  const n = Number(asked);
  return Number.isSafeInteger(n) ? Math.min(n, last) : 1;
}

/**
 * The workspace's view of description creation, for records admins and
 * workspace admins; anyone else gets 404. It always holds one page
 * (`?page=`, `PENDING_PAGE_SIZE` rows, chosen by `pendingListPage`)
 * of the stored manifests still to be written, and how many there are
 * in all. With the work system on, it also holds
 * the open description creation tasks and the volumes with approved
 * entries no open task covers, counted without the covered ones, each
 * with a project holding it (not archived) in which the person may assign
 * cataloguing work, when there is one: that project's Pendientes makes
 * the task. With the work system off, neither is read.
 */
export async function loadPromotePage(request: Request, context: Ctx) {
  const { db, tenant, actor } = await base(context, "any");
  if (!mayCreateDescriptions(actor)) throw new Response("Not Found", { status: 404 });
  // One page of the list, and the total: retrying writes the whole workspace's, whatever page is shown. The total is
  // read first, so the page asked for is held to the pages there are (a retry can leave fewer than the page shown).
  const pendingTotal = await pendingManifestTotal(db, tenant.id);
  const page = pendingListPage(new URL(request.url).searchParams.get("page"), pendingTotal);
  const list = await listPendingManifests(db, tenant.id, page);
  const paged = { pendingTotal, pendingPage: page, pendingPageSize: PENDING_PAGE_SIZE };
  // With the work system off, the manifests stay reachable, without the tasks they came from.
  if (!hasCapability(tenant, "work_system")) return { workSystem: false, tasks: [], volumes: [], untyped: [], pending: list.map((p) => ({ ...p, taskId: null })), ...paged };
  const pending = list;
  const open = await db
    .select({ id: tasks.id, state: tasks.state, name: volumes.name, referenceCode: volumes.referenceCode })
    .from(tasks)
    .leftJoin(volumes, eq(volumes.id, tasks.subjectId))
    .where(and(eq(tasks.tenantId, tenant.id), eq(tasks.kind, PROMOTION_KIND), inArray(tasks.state, [...OPEN_TASK_STATES])))
    .orderBy(asc(tasks.createdAt))
    .all();
  const openStates = sql.join(OPEN_TASK_STATES.map((st) => sql`${st}`), sql`, `);
  // Approved items without a description that no open description creation task covers.
  const ready = await db
    .select({ id: volumes.id, name: volumes.name, referenceCode: volumes.referenceCode, promotableCount: sql<number>`count(${entries.id})` })
    .from(volumes)
    .innerJoin(entries, and(eq(entries.volumeId, volumes.id), eq(entries.tenantId, tenant.id)))
    .where(
      and(
        eq(volumes.tenantId, tenant.id),
        eq(entries.type, "item"),
        eq(entries.descriptionStatus, "approved"),
        sql`${entries.promotedDescriptionId} IS NULL`,
        sql`NOT EXISTS (SELECT 1 FROM task_records r JOIN tasks t ON t.id = r.task_id
          WHERE r.record_type = 'entry' AND r.record_id = ${entries.id} AND t.tenant_id = ${tenant.id} AND t.kind = ${PROMOTION_KIND} AND t.state IN (${openStates}))`,
      ),
    )
    .groupBy(volumes.id)
    .orderBy(volumes.referenceCode)
    .all();
  const holders = ready.length
    ? await db
        .select({ volumeId: projectVolumes.volumeId, projectId: projectVolumes.projectId })
        .from(projectVolumes)
        .innerJoin(projects, and(eq(projects.id, projectVolumes.projectId), isNull(projects.archivedAt)))
        .where(and(eq(projectVolumes.tenantId, tenant.id), sql`${projectVolumes.volumeId} IN (SELECT value FROM json_each(${JSON.stringify(ready.map((r) => r.id))}))`))
        .orderBy(asc(projectVolumes.addedAt))
        .all()
    : [];
  const holder = new Map<string, string>();
  for (const h of holders) {
    if (!holder.has(h.volumeId) && mayAssign(actor, { projectId: h.projectId, module: "cataloguing" })) holder.set(h.volumeId, h.projectId);
  }
  // Approved entries with no type cannot become descriptions; they are listed per volume, so someone can set it:
  // every such volume, with how many it has, and one page of its entries (`UNTYPED_PAGE_SIZE`), the first unless
  // the request names the volume and the page (`untypedVolume`, `untypedPage`).
  const params = new URL(request.url).searchParams;
  const askedVolume = params.get("untypedVolume");
  const askedPage = /^[1-9][0-9]{0,5}$/.test(params.get("untypedPage") ?? "") ? Number(params.get("untypedPage")) : 1;
  const untypedWhere = sql`e.tenant_id = ${tenant.id} AND e.type IS NULL AND e.description_status = 'approved' AND e.promoted_description_id IS NULL`;
  const untypedVolumes = await db.all<{ volumeId: string; name: string; referenceCode: string; total: number }>(
    sql`SELECT v.id AS volumeId, v.name AS name, v.reference_code AS referenceCode, count(*) AS total
        FROM entries e JOIN volumes v ON v.id = e.volume_id WHERE ${untypedWhere}
        GROUP BY v.id ORDER BY v.reference_code`,
  );
  const pageOf = (volumeId: string, total: number) => (volumeId === askedVolume ? Math.min(askedPage, Math.max(1, Math.ceil(total / UNTYPED_PAGE_SIZE))) : 1);
  const offsets = JSON.stringify(Object.fromEntries(untypedVolumes.map((v) => [v.volumeId, (pageOf(v.volumeId, Number(v.total)) - 1) * UNTYPED_PAGE_SIZE])));
  // One read for every volume's page: each entry's place in its volume, kept when it falls in that volume's page.
  const untypedRows = untypedVolumes.length
    ? await db.all<{ id: string; title: string | null; startPage: number; volumeId: string }>(
        sql`SELECT id, title, startPage, volumeId FROM (
              SELECT e.id AS id, e.title AS title, e.start_page AS startPage, e.volume_id AS volumeId,
                ROW_NUMBER() OVER (PARTITION BY e.volume_id ORDER BY e.start_page, e.position, e.id) AS n
              FROM entries e WHERE ${untypedWhere})
            WHERE n > json_extract(${offsets}, '$."' || volumeId || '"') AND n <= json_extract(${offsets}, '$."' || volumeId || '"') + ${UNTYPED_PAGE_SIZE}
            ORDER BY volumeId, n`,
      )
    : [];
  const byVolume = new Map<string, Array<{ id: string; title: string | null; startPage: number }>>();
  for (const r of untypedRows) byVolume.set(r.volumeId, [...(byVolume.get(r.volumeId) ?? []), { id: r.id, title: r.title, startPage: r.startPage }]);
  const untyped = untypedVolumes.map((v) => ({
    volumeId: v.volumeId,
    name: v.name,
    referenceCode: v.referenceCode,
    total: Number(v.total),
    page: pageOf(v.volumeId, Number(v.total)),
    pageSize: UNTYPED_PAGE_SIZE,
    entries: byVolume.get(v.volumeId) ?? [],
  }));
  return {
    workSystem: true,
    tasks: open.map((t) => ({ id: t.id, state: t.state, volume: t.name || t.referenceCode || null })),
    untyped,
    volumes: ready.map((r) => ({ ...r, promotableCount: Number(r.promotableCount), projectId: holder.get(r.id) ?? null })),
    pending,
    ...paged,
  };
}

export type PromoteWorkspaceView = Awaited<ReturnType<typeof loadPromotePage>>;

/** How many approved entries without a type are listed for a volume at a time. */
export const UNTYPED_PAGE_SIZE = 100;

type Answer = { ok: true; moved: string; manifestsWritten?: number; manifestsPending?: number; result?: unknown } | { ok: false; reason: string; detail?: string | null; errorDetail?: Record<string, string | number> };

const STATUS: Record<string, number> = {
  changed: 409,
  ...ACCESS_REFUSAL_STATUS,
  not_allowed: 403,
  note_required: 400,
  invalid_result: 400,
  invalid: 400,
  subject_not_found: 404,
  record_changed: 409,
  tenant_destination_unset: 409,
  destination_changed: 409,
  approved_elsewhere: 409,
  submitted_elsewhere: 409,
};

const answer = (a: Answer) => Response.json(a, { status: a.ok ? 200 : (STATUS[a.reason] ?? 400) });
const refusal = (out: Extract<TaskOutcome<object>, { ok: false }>): Answer => ({ ok: false, reason: out.reason, detail: out.detail ?? null });

/** The codes posted: a JSON array of `{ id, referenceCode }`. */
function postedCodes(form: FormData): Array<{ id: string; referenceCode: string }> | null {
  try {
    const parsed = JSON.parse(String(form.get("entries") ?? "[]"));
    if (!Array.isArray(parsed)) return null;
    const out: Array<{ id: string; referenceCode: string }> = [];
    for (const p of parsed) {
      if (typeof p?.id !== "string" || typeof p?.referenceCode !== "string") return null;
      out.push({ id: p.id, referenceCode: p.referenceCode.trim() });
    }
    return out;
  } catch {
    return null;
  }
}

async function destinationOrRefusal(db: DrizzleD1Database<any>, tenant: Tenant, env: Env, deps: PromotePageDeps): Promise<ManifestDestination | Answer> {
  try {
    return await deps.destination(db, tenant, env);
  } catch (err) {
    const { TenantDestinationError } = await import("../pipeline/tenant-destination.server");
    if (err instanceof TenantDestinationError) return { ok: false, reason: err.code };
    throw err;
  }
}

/** The manifests still pending, of the task or the workspace; null when they cannot be counted. */
const pendingNow = (db: DrizzleD1Database<any>, tenantId: string, taskId?: string) =>
  (taskId ? pendingManifestCount(db, tenantId, { taskId }) : pendingManifestTotal(db, tenantId)).catch(() => null);

/**
 * Writes the stored manifests of a task (or of the workspace). The
 * answer counts those written and those still pending, a run with no
 * call budget left to start included. A retry refuses with
 * `destination_changed` when some were built for a destination other
 * than the workspace's current one: they are not written. After a move
 * whose batch committed (`committed`), the answer is a success whatever
 * the writing met, with the counts it can give.
 */
async function writeManifests(
  db: DrizzleD1Database<any>,
  tenantId: string,
  dest: ManifestDestination,
  moved: string,
  userId: string,
  taskId?: string,
  committed = false,
): Promise<Answer> {
  // What is left of the request's D1 calls after the middleware's (reserved) and the action's own; the manifests past it are deferred.
  const budget = (budgetOf.get(db) ?? REQUEST_D1_CALL_BUDGET) - MIDDLEWARE_D1_CALL_RESERVE - (callsOf.get(db)?.() ?? 0);
  let out: Awaited<ReturnType<typeof writePendingManifests>>;
  const progress = { written: [] as string[] };
  try {
    out = await writePendingManifests(db, { tenantId, writer: dest.writer, destination: dest, taskId, userId, callBudget: budget, progress });
  } catch (err) {
    // The move's batch has committed: a failure while writing its manifests (D1 overloaded, say) leaves
    // the rest stored and waiting for a retry, and the answer stays a success, with the manifests written
    // before the failure and the count waiting when it can be read.
    console.error("Manifests left waiting after a committed move", err);
    const pending = await pendingNow(db, tenantId, taskId);
    const written = progress.written.length;
    return pending === null ? { ok: true, moved, manifestsWritten: written } : { ok: true, moved, manifestsWritten: written, manifestsPending: pending };
  }
  // A run with no room to start wrote nothing: every manifest is still waiting.
  if (out.notStarted) {
    const pending = await pendingNow(db, tenantId, taskId);
    return pending === null ? { ok: true, moved, manifestsWritten: 0 } : { ok: true, moved, manifestsWritten: 0, manifestsPending: pending };
  }
  if (!committed && (out.movedPending ?? 0) > 0) return { ok: false, reason: "destination_changed" };
  return { ok: true, moved, manifestsWritten: out.written.length, manifestsPending: out.pending ?? 0 };
}

/** The operation id of a stored promotion result; null when it has none or does not parse. */
function operationOf(result: string | null): string | null {
  try {
    const parsed = result ? (JSON.parse(result) as { operationId?: unknown }) : null;
    return typeof parsed?.operationId === "string" ? parsed.operationId : null;
  } catch {
    return null;
  }
}

/**
 * The refusal for a task another request closed: with the count of its
 * manifests still waiting, or with no count when they cannot be counted,
 * so the page never reports none waiting when it does not know.
 */
async function elsewhere(db: DrizzleD1Database<any>, tenantId: string, taskId: string, reason: "approved_elsewhere" | "submitted_elsewhere"): Promise<Answer> {
  const pending = await pendingNow(db, tenantId, taskId);
  return pending === null ? { ok: false, reason } : { ok: false, reason, errorDetail: { count: pending } };
}

/** The request's call budget and count, by its database, for `writeManifests`. */
const budgetOf = new WeakMap<object, number>();
const callsOf = new WeakMap<object, () => number>();

export async function promotePageAction(request: Request, context: Ctx, deps: PromotePageDeps = defaultDeps): Promise<Response> {
  const counted = dbFor(context);
  budgetOf.set(counted.db, deps.callBudget ?? REQUEST_D1_CALL_BUDGET);
  callsOf.set(counted.db, counted.calls);
  const form = await request.formData();
  const intent = String(form.get("_action") ?? "");
  const env = context.cloudflare.env;
  // Descriptions are created only through a task.
  if (intent === "create") return answer({ ok: false, reason: "invalid" });
  if (intent === "retry_manifests" && !form.get("taskId")) {
    const { db, tenant, actor } = await base(context, "any");
    if (!mayCreateDescriptions(actor)) return answer({ ok: false, reason: "not_allowed" });
    const dest = await destinationOrRefusal(db, tenant, env, deps);
    if ("ok" in dest) return answer(dest);
    return answer(await writeManifests(db, tenant.id, dest, intent, actor.userId));
  }

  const taskId = String(form.get("taskId") ?? "");
  if (taskId === "") {
    // A move with no task names nothing to move; the work system is still checked first.
    await base(context);
    return answer({ ok: false, reason: "invalid" });
  }
  const { db, tenant, actor, task } = await requirePromotionTask(context, taskId);
  const writeId = String(form.get("writeId") ?? "");
  const note = typeof form.get("note") === "string" ? String(form.get("note")) : undefined;
  const c: EnvelopeContext = { db, tenant: tenant as Tenant & FederationCapabilities, actor, now: Date.now(), kinds: TASK_KINDS };
  const admin = mayCreateDescriptions(actor);

  switch (intent) {
    case "task_take": {
      const out = await assignTask(c, { taskId, to: { userId: actor.userId, standing: actor.standing }, expectedWriteId: writeId });
      return answer(out.ok ? { ok: true, moved: intent } : refusal(out));
    }
    case "task_release": {
      const out = await releaseTask(c, { taskId, note, expectedWriteId: writeId });
      return answer(out.ok ? { ok: true, moved: intent } : refusal(out));
    }
    case "task_send_back": {
      // A review move needs the review right itself, whoever may open the page.
      if (!(await canReview(db, actor, task))) return answer({ ok: false, reason: "not_allowed" });
      const out = await sendBackTask(c, { taskId, note: note ?? "", expectedWriteId: writeId });
      return answer(out.ok ? { ok: true, moved: intent } : refusal(out));
    }
    case "retry_manifests": {
      if (!admin) return answer({ ok: false, reason: "not_allowed" });
      const dest = await destinationOrRefusal(db, tenant, env, deps);
      if ("ok" in dest) return answer(dest);
      return answer(await writeManifests(db, tenant.id, dest, intent, actor.userId, taskId));
    }
    case "task_submit": {
      const codes = postedCodes(form);
      if (!codes || codes.length === 0) return answer({ ok: false, reason: "invalid_result" });
      // Each entry's `updated_at` and the fingerprint of its fields as they are now, so an edit after
      // submission refuses the approval.
      const read = await db
        .select()
        .from(entries)
        .where(and(eq(entries.tenantId, tenant.id), sql`${entries.id} IN (SELECT value FROM json_each(${JSON.stringify(codes.map((x) => x.id))}))`))
        .all();
      const links = await readEntryLinkStamps(db, tenant.id, read.map((r) => r.id));
      const ends = await readEntryEnds(db, tenant.id, task.subjectId);
      const stamps = new Map<string, { updatedAt: number; fingerprint: string }>();
      for (const r of read) stamps.set(r.id, { updatedAt: r.updatedAt, fingerprint: await entryFingerprint(r, ends.get(r.id) as number, links.get(r.id)) });
      if (codes.some((x) => !stamps.has(x.id))) return answer({ ok: false, reason: "invalid_result" });
      const pattern = typeof form.get("pattern") === "string" && String(form.get("pattern")).trim() !== "" ? String(form.get("pattern")).trim() : null;
      // Work the envelope applies at once creates descriptions: the destination must be set up first.
      const applies = admin && !decideReview(actor, "workspace", true).required;
      const operationId = applies ? crypto.randomUUID() : undefined;
      const result: PromotionResult = {
        entries: codes.map((x) => ({ id: x.id, referenceCode: x.referenceCode, ...stamps.get(x.id)! })),
        pattern,
        ...(operationId ? { operationId } : {}),
      };
      const dest = applies ? await destinationOrRefusal(db, tenant, env, deps) : null;
      if (dest && "ok" in dest) return answer(dest);
      if (dest) presetManifestTarget(db, dest);
      let out: TaskOutcome;
      try {
        out = await submitTask(c, { taskId, result, note, expectedWriteId: writeId });
      } catch (err) {
        // A submission applied at once whose answer was lost: it succeeded when the task as stored is
        // done with this request's result (its operation id). Done by another submission, the answer
        // says so; anything else is the error.
        if (!dest || !operationId) throw err;
        const stored = await readTask(db, tenant.id, taskId).catch(() => null);
        if (stored?.state !== "done") throw err;
        console.error("A submission committed before an error", err);
        if (operationOf(stored.result) !== operationId) return answer(await elsewhere(db, tenant.id, taskId, "submitted_elsewhere"));
        return answer(await writeManifests(db, tenant.id, dest, intent, actor.userId, taskId, true));
      }
      if (!out.ok) return answer(refusal(out));
      // The submission committed: a failed read of the task leaves the manifests to the page's retry.
      const after = await readTask(db, tenant.id, taskId).catch((err) => {
        console.error("Task unread after a committed submission", err);
        return null;
      });
      if (dest && after?.state === "done") return answer(await writeManifests(db, tenant.id, dest, intent, actor.userId, taskId, true));
      return answer({ ok: true, moved: intent });
    }
    case "task_approve":
    case "task_edit_approve": {
      if (!(await canReview(db, actor, task))) return answer({ ok: false, reason: "not_allowed" });
      let editedResult: PromotionResult | undefined;
      if (intent === "task_edit_approve") {
        const held = task.result ? (JSON.parse(task.result) as PromotionResult) : null;
        const codes = postedCodes(form);
        if (!held || !codes) return answer({ ok: false, reason: "invalid_result" });
        const byId = new Map(codes.map((x) => [x.id, x.referenceCode]));
        // The reviewer changes codes of the entries held, or leaves some out; the stamps stay the ones submitted.
        const kept = held.entries.filter((e) => byId.has(e.id)).map((e) => ({ ...e, referenceCode: byId.get(e.id)! }));
        editedResult = { entries: kept, pattern: held.pattern };
      }
      const dest = await destinationOrRefusal(db, tenant, env, deps);
      if ("ok" in dest) return answer(dest);
      presetManifestTarget(db, dest);
      let out: TaskOutcome;
      try {
        out = await approveTask(c, { taskId, editedResult, note, expectedWriteId: writeId });
      } catch (err) {
        // An error after a batch committed (a D1 answer lost on the way back, say) is not a failed
        // approval when the task as stored is done by this request's approval: this approver, and
        // the result this request approved. Done by another approval, the answer says so.
        const stored = await readTask(db, tenant.id, taskId).catch(() => null);
        if (stored?.state !== "done") throw err;
        console.error("An approval committed before an error", err);
        const mine =
          stored.reviewerId === actor.userId &&
          (editedResult === undefined ? stored.reviewOutcome === "approved" : stored.reviewOutcome === "edited" && stored.result === JSON.stringify(editedResult));
        if (!mine) return answer(await elsewhere(db, tenant.id, taskId, "approved_elsewhere"));
        out = { ok: true };
      }
      if (!out.ok) return answer(refusal(out));
      return answer(await writeManifests(db, tenant.id, dest, intent, actor.userId, taskId, true));
    }
    default:
      return answer({ ok: false, reason: "invalid" });
  }
}

// @version v0.12.0
