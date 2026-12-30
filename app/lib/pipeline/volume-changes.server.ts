/**
 * Media Pipeline — Changing the Pages of a Published Volume
 *
 * This module deals with what a steward asks for on the page of a
 * published volume: a new capture of a page, its full image kept, or it
 * cropped again, and the whole volume processed again. Changes are marked
 * one by one and sent together.
 *
 * The marks are the answers of a page check of origin `change`
 * (`pipeline_page_checks`), opened over the volume's last run by the
 * first mark. It is one list for each volume, shared by everyone who may
 * send it; it files no task, and no reader of a run's checks reads it.
 *
 *   - `markPage` keeps the mark of one page, or takes it away. Each write
 *     names the list and the revision its writer saw, and raises the
 *     revision, so that of two writes from one revision the second is
 *     refused as `changed`. With the last mark gone the list is deleted.
 *     Every write, a discard and a send too, also names the run whose
 *     pages its writer saw; once the volume has another it is `changed`.
 *   - `discardChanges` deletes the list, whatever state the volume is in.
 *   - `sendChanges` finishes the list in one batch that also reopens the
 *     volume. With a new capture among the marks the volume goes back to
 *     the scanner (`recaptureStatements`), and the other marks are kept
 *     as page settings, for the run that follows. Without one, its new
 *     run is started at once; when the run cannot start, the volume stays
 *     in `received` and the reason is given with the answer, and it can
 *     be processed from the Volumes screen as any other.
 *   - With no list, `sendChanges` processes the volume again as it is.
 *     That is offered only when the settings of its level are not those
 *     it was last processed with, or the runner is a later version than
 *     the one that processed it (`isOutdated`): the same ones would give
 *     the same pages.
 *
 * Marks are kept and sent only while the volume is `published`, no run
 * holds it, and its last run is the one the list was opened over. A list
 * left open while the volume is reopened some other way is kept, and can
 * be discarded but not sent. A send is also refused where a retake asked
 * for in cataloguing is: when the cataloguing volume shows another
 * manifest or its pages are not those last published, and when the notes
 * are too long. A mark on a page that is no longer in the volume refuses
 * it as `changed`. A new capture is not sent while a capture QC task
 * holds the delivery, whose decisions are its reviewer's until it is
 * closed (`under_review`); the marks are kept.
 *
 * What the volume needs so that anything can be asked of it is a capture
 * delivery: without one there is neither a scanner to ask nor a photograph
 * a new run could take (`no_delivery`). A volume registered from a file
 * has no scanner either, so no new capture of it is marked or sent
 * (`registered_from_file`); what only needs processing is.
 *
 * The full image can be kept only of a page that was cropped, and a page
 * can be cropped again only when its full image was kept: the runner
 * makes the same crop of the same photograph.
 *
 * The publication, its pages, its tiles and its manifest are not touched:
 * readers see them until the volume is published again.
 *
 * Those who may process volumes mark and send
 * (`requireMediaPipelineAccess`: a bare 404 or 403 otherwise). What is
 * sent is written to the audit log. `volumeChangesAction` is the body of
 * the route: 200 with the result, 400 for a body of another shape, 404
 * for a volume of another workspace and 409 for a refusal, with its
 * reason.
 *
 * @version v0.12.0
 */
import { sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { z } from "zod";
import type { Tenant, User } from "../../context";
import { composeBatchGuard, isBatchGuardError } from "../batch-guard.server";
import { recaptureStatements } from "../capture/capture-requests.server";
import { noHoldingReviewSql, readHoldingQcTask, refusedByNotesCap } from "../capture/qc.server";
import { reopenStatements } from "../capture/reopen.server";
import { scriptVersionAfter } from "../capture/review-run.server";
import { withoutFragment } from "../iiif.server";
import { readPublishedPages, readVolumePages, volumePagesSql } from "../pages/published-pages.server";
import { CAPTURE_QC_REASONS, type CaptureQcReason } from "../validation/enums";
import { requireMediaPipelineAccess } from "./access.server";
import { rawBatchItem } from "./callback.server";
import type { StartRunDeps } from "./dispatch.server";
import { pageSettingStatements } from "./page-check.server";
import { processVolumes, readJsonBody, type ProcessRefusal } from "./process.server";
import { runHoldsVolumesSql } from "./run-state.server";
import { capturedSql, nearestScopeSql, settingsCurrentSql } from "./settings-sql";
import { stewardAuditStatement } from "./steward-audit.server";

type Db = DrizzleD1Database<any>;
type Batch = [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]];

/** What can be asked of one page. */
export const PAGE_CHANGES = ["recapture", "full_image", "crop_again"] as const;
export type PageChange = (typeof PAGE_CHANGES)[number];

export interface MarkedPage {
  pageKey: string;
  change: PageChange;
  reason: CaptureQcReason | null;
  note: string | null;
}

/** The changes marked on a volume and not sent. */
export interface ChangeList {
  id: string;
  runId: string;
  revision: number;
  marks: MarkedPage[];
}

export type ChangeRefusal =
  | "not_published"
  | "run_open"
  | "other_version"
  | "no_delivery"
  | "registered_from_file"
  | "under_review"
  | "changed"
  | "unknown_page"
  | "not_offered"
  | "reason_required"
  | "note_required"
  | "cataloguing_volume_differs"
  | "pages_differ"
  | "notes_too_long"
  | "opening_notes_too_long";

const CHANGED = "volume_changes_changed";
const no = (reason: ChangeRefusal) => ({ ok: false as const, reason });

/** The volume's open list of changes; null when nothing is marked. */
export async function readChangeList(db: Db, tenantId: string, volumeId: string): Promise<ChangeList | null> {
  const rows = await db.all<{ id: string; run_id: string; revision: number; page_key: string | null; answer: PageChange; reason: CaptureQcReason | null; note: string | null }>(
    sql`SELECT c.id, c.run_id, c.revision, a.page_key, a.answer, a.reason, a.note
      FROM pipeline_page_checks c LEFT JOIN pipeline_page_answers a ON a.check_id = c.id
      WHERE c.tenant_id = ${tenantId} AND c.pipeline_volume_id = ${volumeId} AND c.origin = 'change' AND c.finished_at IS NULL AND c.superseded_at IS NULL
      ORDER BY a.page_key`,
  );
  if (rows.length === 0) return null;
  return {
    id: rows[0].id,
    runId: rows[0].run_id,
    revision: Number(rows[0].revision),
    marks: rows.flatMap((r) => (r.page_key === null ? [] : [{ pageKey: r.page_key, change: r.answer, reason: r.reason, note: r.note }])),
  };
}

/** A run holds the volume of a `pipeline_volumes` row aliased `v`. */
const heldSql = (tenantId: string, now: number) => sql`EXISTS (SELECT 1 FROM pipeline_runs r WHERE r.tenant_id = ${tenantId} AND r.id = v.held_by_run_id AND (${runHoldsVolumesSql(now)}))`;

/** What a volume was last processed with, for `isOutdated`. */
export interface ProcessedWith {
  /** The version of the runner; null when the volume could not be processed now. */
  script_version: string | null;
  settings_current: number;
}

/**
 * The columns of `ProcessedWith` on a `pipeline_volumes` row aliased `v`.
 * A volume cannot be processed while no level at or above it has
 * settings.
 */
export const processedWithSql = (tenantId: string): SQL => sql`(SELECT orn.script_version FROM pipeline_runs orn
      WHERE orn.tenant_id = ${tenantId} AND orn.id = v.last_run_id AND EXISTS (SELECT 1 FROM pipeline_recipe_declarations od
        WHERE od.tenant_id = ${tenantId} AND od.scope_description_id = ${nearestScopeSql(tenantId, sql`v.description_id`)})) AS script_version,
    ${settingsCurrentSql(tenantId, sql`v.id`, sql`v.last_run_id`)} AS settings_current`;

/** Whether a new run would take other settings than the last one, or a later version of the runner. */
export const isOutdated = (p: ProcessedWith, scriptVersion: string): boolean =>
  p.script_version !== null && (Number(p.settings_current) !== 1 || scriptVersionAfter(scriptVersion, p.script_version));

interface VolumeRow {
  state: string;
  last_run_id: string | null;
  held: number;
  captured: number;
  delivery_id: string | null;
  route: "link" | "file" | null;
}

const readVolume = (db: Db, tenantId: string, volumeId: string, now: number) =>
  db.get<VolumeRow>(sql`SELECT v.state, v.last_run_id, ${heldSql(tenantId, now)} AS held, ${capturedSql(tenantId, sql`v.id`)} AS captured, d.id AS delivery_id, d.route
    FROM pipeline_volumes v LEFT JOIN capture_deliveries d ON d.tenant_id = ${tenantId} AND d.pipeline_volume_id = v.id AND d.state = 'registered'
    WHERE v.tenant_id = ${tenantId} AND v.id = ${volumeId}`);

/** Why changes cannot be marked on the volume or sent, or null. */
export function changesRefusal(v: { state: string; held: boolean; captured: boolean; lastRunId: string | null }, listRunId: string | null): ChangeRefusal | null {
  if (v.state !== "published" || v.lastRunId === null) return "not_published";
  if (v.held) return "run_open";
  if (!v.captured) return "no_delivery";
  return listRunId !== null && listRunId !== v.lastRunId ? "other_version" : null;
}

const refusalOf = (v: VolumeRow, list: ChangeList | null) =>
  changesRefusal({ state: v.state, held: Number(v.held) === 1, captured: Number(v.captured) === 1, lastRunId: v.last_run_id }, list?.runId ?? null);

/** The volume is still published from run `runId`, with no run holding it. */
const openToChangesSql = (tenantId: string, volumeId: string, runId: string, now: number) => sql`EXISTS (SELECT 1 FROM pipeline_volumes v
  WHERE v.tenant_id = ${tenantId} AND v.id = ${volumeId} AND v.state = 'published' AND v.last_run_id = ${runId} AND NOT ${heldSql(tenantId, now)})`;

/** The list is still open at `revision`. */
const listAtSql = (tenantId: string, volumeId: string, listId: string, revision: number) => sql`EXISTS (SELECT 1 FROM pipeline_page_checks c
  WHERE c.tenant_id = ${tenantId} AND c.id = ${listId} AND c.pipeline_volume_id = ${volumeId} AND c.origin = 'change' AND c.revision = ${revision}
    AND c.finished_at IS NULL AND c.superseded_at IS NULL)`;

/** The volume has no open list. */
const noListSql = (tenantId: string, volumeId: string) => sql`NOT EXISTS (SELECT 1 FROM pipeline_page_checks c WHERE c.tenant_id = ${tenantId}
  AND c.pipeline_volume_id = ${volumeId} AND c.origin = 'change' AND c.finished_at IS NULL AND c.superseded_at IS NULL)`;

/** Volume `volumeId` was last processed by run `runId`. */
const lastRunSql = (tenantId: string, volumeId: string, runId: string | null) =>
  sql`EXISTS (SELECT 1 FROM pipeline_volumes v WHERE v.tenant_id = ${tenantId} AND v.id = ${volumeId} AND v.last_run_id IS ${runId})`;

/** What a write names: the volume's last run as its writer saw it, and the list's id and revision, or null when there was no list. */
export interface ListSeen {
  runId: string | null;
  listId: string | null;
  revision: number;
}

const isSeen = (list: ChangeList | null, seen: ListSeen) => (list === null ? seen.listId === null : list.id === seen.listId && list.revision === seen.revision);

/** Deletes a list its batch has found to be the tenant's (`listAtSql`). */
const deleteStatements = (db: Db, tenantId: string, checkId: string): BatchItem<"sqlite">[] => [
  rawBatchItem(db, sql`DELETE FROM pipeline_page_answers WHERE check_id = ${checkId}`),
  rawBatchItem(db, sql`DELETE FROM pipeline_page_checks WHERE tenant_id = ${tenantId} AND id = ${checkId}`),
];

/** Runs the batch; false when its guard found something other than what was read. */
async function written(db: Db, statements: BatchItem<"sqlite">[]): Promise<boolean> {
  try {
    await db.batch(statements as Batch);
    return true;
  } catch (err) {
    if (isBatchGuardError(err, CHANGED)) return false;
    throw err;
  }
}

export type MarkResult = { ok: true; listId: string | null; revision: number } | { ok: false; reason: ChangeRefusal };

export interface MarkInput extends ListSeen {
  volumeId: string;
  pageKey: string;
  /** Null takes the page's mark away. */
  change: PageChange | null;
  reason?: CaptureQcReason | null;
  note?: string | null;
}

/** Keeps the change marked on one page, or takes it away (module header). */
export async function markPage(deps: StartRunDeps, tenant: Tenant, user: User, input: MarkInput): Promise<MarkResult> {
  const { db } = deps;
  await requireMediaPipelineAccess(db, tenant, user);
  const t = tenant.id;
  const now = deps.now();
  const volume = await readVolume(db, t, input.volumeId, now);
  if (!volume) throw new Response(null, { status: 404 });
  if (volume.last_run_id !== input.runId) return no("changed");
  const list = await readChangeList(db, t, input.volumeId);
  const refusal = refusalOf(volume, list);
  if (refusal) return no(refusal);
  if (!isSeen(list, input)) return no("changed");
  const runId = volume.last_run_id as string;
  const open = composeBatchGuard(db, openToChangesSql(t, input.volumeId, runId, now), CHANGED);
  const checkId = list?.id ?? deps.newId();

  if (input.change === null) {
    if (!list?.marks.some((m) => m.pageKey === input.pageKey)) return no("changed");
    const last = list.marks.length === 1;
    const done = await written(db, [
      open,
      composeBatchGuard(db, listAtSql(t, input.volumeId, list.id, list.revision), CHANGED),
      ...(last
        ? deleteStatements(db, t, list.id)
        : [
            rawBatchItem(db, sql`DELETE FROM pipeline_page_answers WHERE check_id = ${checkId} AND page_key = ${input.pageKey}`),
            rawBatchItem(db, sql`UPDATE pipeline_page_checks SET revision = revision + 1 WHERE tenant_id = ${t} AND id = ${list.id}`),
          ]),
    ]);
    return done ? { ok: true, listId: last ? null : list.id, revision: last ? 0 : list.revision + 1 } : no("changed");
  }

  const page = await db.get<{ sha: string | null; full_image: number }>(sql`SELECT p.sha256 AS sha,
      EXISTS (SELECT 1 FROM pipeline_page_settings g WHERE g.tenant_id = ${t} AND g.pipeline_volume_id = ${input.volumeId} AND g.page_key = p.page_key
        AND g.setting = 'full_image' AND g.image_sha256 = p.sha256) AS full_image
    FROM pipeline_volume_pages p WHERE p.tenant_id = ${t} AND p.pipeline_volume_id = ${input.volumeId} AND p.page_key = ${input.pageKey}
      AND EXISTS (SELECT 1 FROM (${volumePagesSql(t, input.volumeId)}) l WHERE l.page_key = p.page_key)`);
  if (!page) return no("unknown_page");
  if (input.change === "recapture" && volume.route !== "link") return no("registered_from_file");
  const whole = Number(page.full_image) === 1;
  if ((input.change === "full_image" && (whole || page.sha === null)) || (input.change === "crop_again" && !whole)) return no("not_offered");
  const note = input.change === "recapture" && input.note?.trim() ? input.note.trim() : null;
  const reason = input.change === "recapture" ? (input.reason ?? null) : null;
  if (input.change === "recapture" && reason === null) return no("reason_required");
  if (reason === "other" && note === null) return no("note_required");

  const done = await written(db, [
    open,
    ...(list
      ? [
          composeBatchGuard(db, listAtSql(t, input.volumeId, list.id, list.revision), CHANGED),
          rawBatchItem(db, sql`UPDATE pipeline_page_checks SET revision = revision + 1 WHERE tenant_id = ${t} AND id = ${list.id}`),
        ]
      : [
          composeBatchGuard(db, noListSql(t, input.volumeId), CHANGED),
          rawBatchItem(
            db,
            sql`INSERT INTO pipeline_page_checks (id, tenant_id, pipeline_volume_id, run_id, revision, origin, created_at)
              SELECT ${checkId}, ${t}, v.id, ${runId}, 1, 'change', ${now} FROM pipeline_volumes v WHERE v.tenant_id = ${t} AND v.id = ${input.volumeId}`,
          ),
        ]),
    rawBatchItem(
      db,
      sql`INSERT INTO pipeline_page_answers (check_id, page_key, answer, reason, note, answered_by, answered_at)
        VALUES (${checkId}, ${input.pageKey}, ${input.change}, ${reason}, ${note}, ${user.id}, ${now})
        ON CONFLICT (check_id, page_key) DO UPDATE SET answer = excluded.answer, reason = excluded.reason, note = excluded.note,
          answered_by = excluded.answered_by, answered_at = excluded.answered_at`,
    ),
  ]);
  return done ? { ok: true, listId: checkId, revision: (list?.revision ?? 0) + 1 } : no("changed");
}

/** Deletes the volume's list of changes (module header). */
export async function discardChanges(deps: StartRunDeps, tenant: Tenant, user: User, input: ListSeen & { volumeId: string }): Promise<{ ok: true } | { ok: false; reason: ChangeRefusal }> {
  const { db } = deps;
  await requireMediaPipelineAccess(db, tenant, user);
  if (input.listId === null) return no("changed");
  const done = await written(db, [
    composeBatchGuard(db, sql`${lastRunSql(tenant.id, input.volumeId, input.runId)} AND ${listAtSql(tenant.id, input.volumeId, input.listId, input.revision)}`, CHANGED),
    ...deleteStatements(db, tenant.id, input.listId),
  ]);
  return done ? { ok: true } : no("changed");
}

export type SendResult =
  /** `notStarted` says why the new run did not start; null when it did, or when a new capture is awaited first. */
  | { ok: true; outcome: "recapture" | "process_again"; notStarted: ProcessRefusal | null }
  | { ok: false; reason: ChangeRefusal };

/** Why the published volume's pages cannot be changed, or null: the comparisons its next publication makes, made before anything is asked. */
async function pagesRefusal(db: Db, tenantId: string, volumeId: string): Promise<ChangeRefusal | null> {
  const row = await db.get<{ canonical_url: string | null; manifest_url: string | null; pages: number }>(sql`SELECT b.canonical_url, w.manifest_url,
      (SELECT COUNT(*) FROM volume_pages p WHERE p.tenant_id = ${tenantId} AND p.volume_id = w.id) AS pages
    FROM pipeline_volumes v
    LEFT JOIN pipeline_publications b ON b.tenant_id = v.tenant_id AND b.pipeline_volume_id = v.id AND b.status = 'published' AND b.superseded_at IS NULL
    LEFT JOIN volumes w ON w.tenant_id = v.tenant_id AND w.description_id = v.description_id
    WHERE v.tenant_id = ${tenantId} AND v.id = ${volumeId}`);
  if (!row || row.canonical_url === null) return "not_published";
  const published = await readPublishedPages(db, tenantId, volumeId);
  if (row.manifest_url !== null) {
    if (withoutFragment(row.manifest_url) !== withoutFragment(row.canonical_url)) return "cataloguing_volume_differs";
    if (Number(row.pages) !== published.length) return "pages_differ";
  }
  if (published.length === 0) return null;
  const listed = await readVolumePages(db, tenantId, volumeId);
  const same = listed.length === published.length && listed.every((p, i) => p.pageKey === published[i].pageKey && p.quarterTurns === published[i].quarterTurns);
  return same ? null : "pages_differ";
}

/** Sends the changes marked, or processes the volume again when none is (module header). */
export async function sendChanges(deps: StartRunDeps, tenant: Tenant, user: User, input: ListSeen & { volumeId: string }): Promise<SendResult> {
  const { db } = deps;
  await requireMediaPipelineAccess(db, tenant, user);
  const t = tenant.id;
  const v = input.volumeId;
  const now = deps.now();
  const volume = await readVolume(db, t, v, now);
  if (!volume) throw new Response(null, { status: 404 });
  if (volume.last_run_id !== input.runId) return no("changed");
  const list = await readChangeList(db, t, v);
  const refusal = refusalOf(volume, list);
  if (refusal) return no(refusal);
  if (!isSeen(list, input)) return no("changed");
  const runId = volume.last_run_id as string;
  if (list === null) {
    const last = await db.get<ProcessedWith>(sql`SELECT ${processedWithSql(t)} FROM pipeline_volumes v WHERE v.tenant_id = ${t} AND v.id = ${v}`);
    if (!last || !isOutdated(last, deps.env.PIPELINE_SCRIPT_VERSION ?? "")) return no("not_offered");
  }
  const differs = await pagesRefusal(db, t, v);
  if (differs) return no(differs);
  const marks = list?.marks ?? [];
  if (marks.length > 0) {
    const listed = new Set((await readVolumePages(db, t, v)).map((p) => p.pageKey));
    if (marks.some((m) => !listed.has(m.pageKey))) return no("changed");
  }

  const checkId = list?.id ?? deps.newId();
  const captures = marks.filter((m) => m.change === "recapture");
  const outcome = captures.length > 0 ? "recapture" : "process_again";
  const deliveryId = volume.delivery_id as string;
  if (captures.length > 0) {
    if (volume.route !== "link") return no("registered_from_file");
    if (await readHoldingQcTask(db, t, deliveryId)) return no("under_review");
  }
  let back = reopenStatements(db, { tenantId: t, volumeId: v, now });
  if (captures.length > 0) {
    const asked = await recaptureStatements(deps, tenant, user, {
      checkId, volumeId: v, now, guard: CHANGED,
      pages: captures.map((m) => ({ pageKey: m.pageKey, reason: m.reason as CaptureQcReason, note: m.note })),
    });
    if (typeof asked === "string") return no(asked);
    back = asked;
  }
  const count = (change: PageChange) => marks.filter((m) => m.change === change).length;
  try {
    const done = await written(db, [
      composeBatchGuard(db, sql`${openToChangesSql(t, v, runId, now)} AND ${list ? listAtSql(t, v, list.id, list.revision) : noListSql(t, v)}
        ${captures.length > 0 ? sql`AND ${noHoldingReviewSql(t, deliveryId)}` : sql``}`, CHANGED),
      list
        ? rawBatchItem(
            db,
            sql`UPDATE pipeline_page_checks SET outcome = ${outcome}, confirmed_by = ${user.id}, confirmed_at = ${now}, finished_at = ${now}, revision = revision + 1
              WHERE tenant_id = ${t} AND id = ${list.id}`,
          )
        : rawBatchItem(
            db,
            sql`INSERT INTO pipeline_page_checks (id, tenant_id, pipeline_volume_id, run_id, revision, origin, outcome, confirmed_by, confirmed_at, finished_at, created_at)
              SELECT ${checkId}, ${t}, v.id, ${runId}, 1, 'change', ${outcome}, ${user.id}, ${now}, ${now}, ${now} FROM pipeline_volumes v WHERE v.tenant_id = ${t} AND v.id = ${v}`,
          ),
      ...pageSettingStatements(db, { tenantId: t, checkId, volumeId: v, now }),
      ...back,
      stewardAuditStatement(db, {
        id: deps.newId(), tenantId: t, user, kind: "pipeline_volume", objectId: v, step: "volume_changes_sent", now,
        details: { checkId, runId, outcome, recapture: captures.length, full_image: count("full_image"), crop_again: count("crop_again") },
      }),
    ]);
    if (!done) return no("changed");
  } catch (err) {
    if (refusedByNotesCap(err)) return no("notes_too_long");
    throw err;
  }
  if (outcome === "recapture") return { ok: true, outcome, notStarted: null };

  // Only a run created after the reopening counts as one that has taken the volume.
  const after: StartRunDeps = { ...deps, now: () => Math.max(deps.now(), now + 1) };
  try {
    const [run] = await processVolumes(after, tenant, user, { volumeIds: [v] });
    return { ok: true, outcome, notStarted: run.ok ? null : run.reason };
  } catch (err) {
    console.error(`volume changes: the run of volume ${v} did not start (tenant ${t}): ${err instanceof Error ? err.name : "error"}`);
    return { ok: true, outcome, notStarted: "not_started" };
  }
}

// ---------------------------------------------------------------------------
// The route's action
// ---------------------------------------------------------------------------

const seen = { runId: z.string().min(1).max(64).nullable(), listId: z.string().min(1).max(64).nullable(), revision: z.number().int().min(0) };
const changesBody = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("mark"),
      ...seen,
      pageKey: z.string().min(1).max(512),
      change: z.enum(PAGE_CHANGES).nullable(),
      reason: z.enum(CAPTURE_QC_REASONS).nullish(),
      note: z.string().max(2000).nullish(),
    })
    .strict(),
  z.object({ action: z.literal("discard"), ...seen }).strict(),
  z.object({ action: z.literal("send"), ...seen }).strict(),
]);

/** `POST /admin/capture/volumes/:volumeId/changes` (module header). */
export async function volumeChangesAction(deps: StartRunDeps, request: Request, volumeId: string, tenant: Tenant, user: User): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  await requireMediaPipelineAccess(deps.db, tenant, user);
  const headers = { "Cache-Control": "no-store" };
  const body = await readJsonBody(request, changesBody);
  if (body === null) return Response.json({ ok: false, reason: "invalid_request" }, { status: 400, headers });
  const input = { runId: body.runId, listId: body.listId, revision: body.revision, volumeId };
  const result =
    body.action === "mark"
      ? await markPage(deps, tenant, user, { ...input, pageKey: body.pageKey, change: body.change, reason: body.reason, note: body.note })
      : body.action === "discard"
        ? await discardChanges(deps, tenant, user, input)
        : await sendChanges(deps, tenant, user, input);
  return Response.json(result, { status: result.ok ? 200 : 409, headers });
}

// @version v0.12.0
