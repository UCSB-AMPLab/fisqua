/**
 * Digitization — Reading the Page of a Volume
 *
 * This module deals with reading what the volume page and the page of one
 * of its pages show. The shapes are in `volume-page.ts`.
 *
 * `loadVolumeView` answers with the volume, and `loadVolumePageView` with
 * one of its pages and its neighbors. Both are for the people of the
 * Volumes screen (`captureAccess(...).worker`): a bare 404 without the
 * digitization capability or for a volume of another workspace, and a
 * bare 403 for anyone else. Whether the person may also mark and send
 * changes is in the answer (`changes.may`), as the action asks it: a
 * steward of the federation, in a workspace with the media pipeline.
 *
 * The pages and images are those readers see: the list kept with the
 * standing publication (`pipeline_published_pages`) and the images of its
 * run. A volume without a publication shows its present list and the
 * images of its last run that was reported, and one that no delivery
 * holds shows the pages it was registered with. The photographs beside
 * them are those of the delivery the publication names. One made before
 * that was kept shows the present delivery's, if it was received before
 * the publication, and otherwise none, since they could be of a retake
 * readers do not see yet. The strip of facts is about the work since the
 * volume was last reopened, so a run and a check made before that are not
 * in it, and the pages are checked once the last check of the last run is
 * finished. While that run has no check yet, `checkWait` says what it
 * waits for, as on the Volumes screen.
 *
 * `loadVolumeHistory` reads what happened to the volume from what other
 * modules store: deliveries, capture QC, runs, finished checks, changes
 * sent, new captures asked for (from a check, from these changes or from
 * a page flag in cataloguing) and publications, newest first, each with
 * the person when one is stored. Nothing is written for it. The newest
 * `HISTORY_LIMIT` of each kind are read. The history of one page is in
 * `loadVolumePageView`: when it was photographed and processed, what was
 * answered about it, and the new captures asked for. An answer that a
 * later check took over is one answer, on the day it was given.
 *
 * `volumeOfDescription` gives the volume of a description that has one,
 * for the link on the description's page.
 *
 * The number of queries does not grow with the volume's pages.
 *
 * @version v0.12.0
 */
import { sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { Tenant, User } from "../../context";
import { volumePagesSql } from "../pages/published-pages.server";
import { isMediaPipelineLead } from "../pipeline/access.server";
import { capturedSql, latestCheckIdSql } from "../pipeline/settings-sql";
import { runHoldsVolumesSql } from "../pipeline/run-state.server";
import { readTenantFederation } from "../pipeline/tenant-destination.server";
import { changesRefusal, isOutdated, processedWithSql, readChangeList, type ProcessedWith } from "../pipeline/volume-changes.server";
import { hasCapability, requireCapability } from "../tenant";
import { canWorkInArea } from "../user-access.server";
import type { CaptureQcReason, PageAnswer, PageCheckOutcome, QcProblem } from "../validation/enums";
import { captureAccess, loadVolumeScreenStates, personName } from "./screens.server";
import { tilesFor } from "./viewer.server";
import { appliedSettings, type HistoryEntry, type VolumePageView, type VolumeSheetPage, type VolumeView } from "./volume-page";

type Db = DrizzleD1Database<any>;

/** The most entries of each kind a history holds. */
export const HISTORY_LIMIT = 100;

const num = (v: unknown) => Number(v ?? 0);
const person = (r: { name: string | null; email: string | null }) => (r.email === null ? null : personName(r.name, r.email));

/** The id of the volume of a description, or null when Fisqua processes none for it. */
export async function volumeOfDescription(db: Db, tenantId: string, descriptionId: string): Promise<string | null> {
  const row = await db.get<{ id: string }>(sql`SELECT id FROM pipeline_volumes WHERE tenant_id = ${tenantId} AND description_id = ${descriptionId}`);
  return row?.id ?? null;
}

async function admit(db: Db, tenant: Tenant, user: User): Promise<void> {
  requireCapability(tenant, "digitization");
  if (!(await captureAccess(db, tenant, user)).worker) throw new Response(null, { status: 403 });
}

interface VolumeRow extends ProcessedWith {
  id: string;
  reference_code: string;
  state: string;
  last_run_id: string | null;
  description_id: string;
  title: string | null;
  is_published: number | null;
  published_at: number | null;
  publication_id: string | null;
  shown_run_id: string | null;
  tile_root: string | null;
  delivery_id: string | null;
  present_delivery_id: string | null;
  held: number;
  captured: number;
  route: "link" | "file" | null;
  check_id: string | null;
  flags_pending: number | null;
}

/** What every view of the volume shares; null when it is not the tenant's. */
async function readVolumeRow(db: Db, t: string, volumeId: string, now: number): Promise<VolumeRow | null> {
  return (
    (await db.get<VolumeRow>(sql`SELECT v.id, v.reference_code, v.state, v.last_run_id, v.description_id, s.title, s.is_published,
        b.published_at, b.id AS publication_id, rv.run_id AS shown_run_id, rv.tile_root, d.id AS present_delivery_id, d.route,
        CASE WHEN b.delivery_id IS NOT NULL THEN b.delivery_id WHEN b.id IS NULL OR d.received_at < b.published_at THEN d.id END AS delivery_id,
        ${latestCheckIdSql(t, sql`v.id`, sql`v.last_run_id`)} AS check_id,
        (SELECT w.flags_truncated = 1 AND w.flags_ingested_at IS NULL FROM pipeline_run_volumes w
          WHERE w.tenant_id = ${t} AND w.run_id = v.last_run_id AND w.pipeline_volume_id = v.id) AS flags_pending,
        EXISTS (SELECT 1 FROM pipeline_runs r WHERE r.tenant_id = ${t} AND r.id = v.held_by_run_id AND (${runHoldsVolumesSql(now)})) AS held,
        ${capturedSql(t, sql`v.id`)} AS captured, ${processedWithSql(t)}
      FROM pipeline_volumes v
      LEFT JOIN descriptions s ON s.tenant_id = ${t} AND s.id = v.description_id
      LEFT JOIN capture_deliveries d ON d.tenant_id = ${t} AND d.pipeline_volume_id = v.id AND d.state = 'registered'
      LEFT JOIN pipeline_publications b ON b.tenant_id = ${t} AND b.pipeline_volume_id = v.id AND b.status = 'published' AND b.superseded_at IS NULL
      LEFT JOIN pipeline_run_volumes rv ON rv.tenant_id = ${t} AND rv.id = COALESCE(b.run_volume_id,
        (SELECT l.id FROM pipeline_run_volumes l WHERE l.tenant_id = ${t} AND l.run_id = v.last_run_id AND l.pipeline_volume_id = v.id AND l.status IN ('prepared','review_pending')))
      WHERE v.tenant_id = ${t} AND v.id = ${volumeId}`)) ?? null
  );
}

/** The pages shown, in order (module header). */
async function readSheet(db: Db, t: string, v: VolumeRow): Promise<VolumeSheetPage[]> {
  type Row = { page_key: string; seq: number; turns: number; full_image: number };
  const whole = sql`EXISTS (SELECT 1 FROM pipeline_page_settings g WHERE g.tenant_id = ${t} AND g.pipeline_volume_id = ${v.id}
    AND g.page_key = p.page_key AND g.setting = 'full_image' AND g.image_sha256 = p.image_sha256) AS full_image`;
  let rows: Row[] = [];
  if (v.publication_id !== null) {
    rows = await db.all<Row>(sql`SELECT p.page_key, p.seq, p.quarter_turns AS turns, ${whole} FROM pipeline_published_pages p
      WHERE p.tenant_id = ${t} AND p.publication_id = ${v.publication_id} ORDER BY p.seq`);
  }
  if (rows.length === 0) {
    rows = await db.all<Row>(sql`SELECT p.page_key, p.seq, p.quarter_turns AS turns, ${whole} FROM (${volumePagesSql(t, v.id)}) p ORDER BY p.seq`);
  }
  if (rows.length === 0) {
    rows = await db.all<Row>(sql`SELECT p.page_key, ROW_NUMBER() OVER (ORDER BY p.seq) AS seq, 0 AS turns, 0 AS full_image FROM pipeline_volume_pages p
      WHERE p.tenant_id = ${t} AND p.pipeline_volume_id = ${v.id} ORDER BY p.seq`);
  }
  const flags = new Map<string, string[]>();
  if (v.shown_run_id !== null) {
    for (const f of await db.all<{ page_key: string; code: string }>(sql`SELECT DISTINCT i.page_key, i.code FROM pipeline_review_items i
      WHERE i.tenant_id = ${t} AND i.run_id = ${v.shown_run_id} AND i.pipeline_volume_id = ${v.id} ORDER BY i.page_key, i.code`)) {
      flags.set(f.page_key, [...(flags.get(f.page_key) ?? []), f.code]);
    }
  }
  return rows.map((r) => ({
    pageKey: r.page_key,
    position: num(r.seq),
    quarterTurns: num(r.turns),
    flags: flags.get(r.page_key) ?? [],
    fullImage: num(r.full_image) === 1,
  }));
}

/** The description's page on the workspace's public site; null when the workspace has none. */
function publicPageOf(tenant: Tenant, referenceCode: string): { url: string; site: string } | null {
  const base = tenant.publicSiteUrl?.trim().replace(/\/+$/, "");
  if (!base || !URL.canParse(base)) return null;
  return { url: `${base}/${encodeURIComponent(referenceCode)}/`, site: new URL(base).host };
}

async function baseView(db: Db, tenant: Tenant, user: User, v: VolumeRow, now: number, scriptVersion: string): Promise<Omit<VolumeView, "pages" | "facts">> {
  const t = tenant.id;
  const list = await readChangeList(db, t, v.id);
  const address = (await readTenantFederation(db, tenant))?.pipelineImageBaseUrl?.trim().replace(/\/+$/, "");
  const published = num(v.is_published) === 1;
  const state = (await loadVolumeScreenStates(db, t, [v.id], now)).get(v.id) ?? (v.state === "published" ? "published" : null);
  return {
    id: v.id,
    referenceCode: v.reference_code,
    title: v.title?.trim() || v.reference_code,
    state,
    checkWait: state !== "pages_to_check" || v.check_id !== null ? null : num(v.flags_pending) === 1 ? "flags" : "check",
    description: {
      id: v.description_id,
      published,
      mayOpen: canWorkInArea(user, "records"),
      publicPage: published ? publicPageOf(tenant, v.reference_code) : null,
    },
    imagesPublishedAt: v.published_at,
    imageBase: address && v.tile_root ? `${address}/${tenant.slug}/${v.tile_root}/` : null,
    deliveryId: v.delivery_id,
    previews: v.delivery_id !== null && (await tilesFor(db, t, v.delivery_id, now)).state === "ready",
    changes: {
      may: hasCapability(tenant, "media_pipeline") && (await isMediaPipelineLead(db, tenant, user)),
      runId: v.last_run_id,
      fromFile: v.route === "file",
      listId: list?.id ?? null,
      revision: list?.revision ?? 0,
      marks: list?.marks ?? [],
      refusal: changesRefusal({ state: v.state, held: num(v.held) === 1, captured: num(v.captured) === 1, lastRunId: v.last_run_id }, list?.runId ?? null),
      outdated: isOutdated(v, scriptVersion),
    },
  };
}

/** The strip: where each step of the volume stands since it was last reopened. */
async function readFacts(db: Db, t: string, v: VolumeRow): Promise<VolumeView["facts"]> {
  const row = await db.get<Record<string, number | string | null>>(sql`SELECT d.received_at,
      (SELECT COUNT(*) FROM capture_images i WHERE i.tenant_id = ${t} AND i.delivery_id = d.id AND i.record_status IN ('captured','in_review','approved')) AS photographs,
      q.state AS qc_state, q.decided_at, q.approved_count, q.rejected_count, q.excluded_count, q.opening_count,
      rv.reported_at, rv.expected_count, c.finished_at,
      (SELECT COUNT(*) FROM pipeline_page_answers a WHERE a.check_id = c.id) AS answered
    FROM pipeline_volumes v
    LEFT JOIN capture_deliveries d ON d.tenant_id = ${t} AND d.id = ${v.present_delivery_id}
    LEFT JOIN capture_qc_sets q ON q.tenant_id = ${t} AND q.delivery_id = d.id
    LEFT JOIN pipeline_run_volumes rv ON rv.tenant_id = ${t} AND rv.pipeline_volume_id = v.id AND rv.run_id = v.last_run_id
      AND rv.status IN ('prepared','review_pending') AND rv.created_at >= COALESCE(v.reopened_at, 0)
    LEFT JOIN pipeline_page_checks c ON c.tenant_id = ${t} AND c.id = ${latestCheckIdSql(t, sql`v.id`, sql`rv.run_id`)}
    WHERE v.tenant_id = ${t} AND v.id = ${v.id}`);
  const has = (key: string) => row !== undefined && row[key] !== null;
  return {
    captured: has("received_at") ? { at: num(row!.received_at), photographs: num(row!.photographs) } : null,
    captureQc: has("qc_state")
      ? {
          at: num(row!.decided_at), done: row!.qc_state === "approved", approved: num(row!.approved_count), rejected: num(row!.rejected_count),
          excluded: num(row!.excluded_count), openings: num(row!.opening_count),
        }
      : null,
    processed: has("reported_at") ? { at: num(row!.reported_at), pages: num(row!.expected_count) } : null,
    checked: has("finished_at") ? { at: num(row!.finished_at), answered: num(row!.answered) } : null,
  };
}

/** The volume's page (module header). */
export async function loadVolumeView(db: Db, tenant: Tenant, user: User, volumeId: string, now: number, scriptVersion: string): Promise<VolumeView> {
  await admit(db, tenant, user);
  const v = await readVolumeRow(db, tenant.id, volumeId, now);
  if (!v) throw new Response(null, { status: 404 });
  return { ...(await baseView(db, tenant, user, v, now, scriptVersion)), facts: await readFacts(db, tenant.id, v), pages: await readSheet(db, tenant.id, v) };
}

interface RunRow {
  started_at: number;
  reported_at: number | null;
  status: string;
  pages: number;
  preprocess: string | null;
  render: string | null;
  whole: number;
  name: string | null;
  email: string | null;
}

const processedEntry = (r: RunRow): HistoryEntry => ({
  kind: "processed",
  at: num(r.reported_at ?? r.started_at),
  person: person(r),
  status: r.status === "dispatched" ? "running" : r.status === "prepared" || r.status === "review_pending" ? "done" : "failed",
  pages: num(r.pages),
  settings: appliedSettings({ preprocess: r.preprocess === null ? null : JSON.parse(r.preprocess), render: r.render === null ? null : JSON.parse(r.render) }),
  whole: num(r.whole),
});

const newestFirst = (entries: HistoryEntry[]) => entries.map((e, i) => ({ e, i })).sort((a, b) => b.e.at - a.e.at || a.i - b.i).map(({ e }) => e);

/** The new captures asked for: of the whole volume, or of the page `pageKey` at `position`. */
async function readAsked(db: Db, t: string, volumeId: string, page: { pageKey: string; position: number } | null): Promise<HistoryEntry[]> {
  type Row = {
    position: number | null; reason: CaptureQcReason | null; problem: QcProblem | null; note: string | null; state: string;
    asked_at: number; closed_at: number | null; name: string | null; email: string | null; by_name: string | null; by_email: string | null;
  };
  const rows = [
    ...(await db.all<Row>(sql`SELECT q.position, q.reason, NULL AS problem, q.note, q.state, q.requested_at AS asked_at, q.closed_at,
        u.name, u.email, w.name AS by_name, w.email AS by_email
      FROM pipeline_capture_requests q JOIN users u ON u.id = q.requested_by LEFT JOIN users w ON w.id = q.closed_by
      WHERE q.tenant_id = ${t} AND q.pipeline_volume_id = ${volumeId} ${page ? sql`AND q.page_key = ${page.pageKey}` : sql``}
      ORDER BY q.requested_at DESC LIMIT ${HISTORY_LIMIT}`)),
    ...(await db.all<Row>(sql`SELECT p.position, NULL AS reason, q.problem, q.note, q.state, q.requested_at AS asked_at, q.closed_at,
        u.name, u.email, w.name AS by_name, w.email AS by_email
      FROM retake_requests q
      JOIN volumes c ON c.tenant_id = ${t} AND c.id = q.volume_id
      JOIN pipeline_volumes v ON v.tenant_id = ${t} AND v.description_id = c.description_id
      JOIN volume_pages p ON p.tenant_id = ${t} AND p.id = q.page_id
      JOIN users u ON u.id = q.requested_by LEFT JOIN users w ON w.id = q.closed_by
      WHERE q.tenant_id = ${t} AND v.id = ${volumeId} ${page ? sql`AND p.position = ${page.position}` : sql``}
      ORDER BY q.requested_at DESC LIMIT ${HISTORY_LIMIT}`)),
  ];
  return rows.flatMap((r): HistoryEntry[] => {
    const position = r.position === null ? null : num(r.position);
    return [
      { kind: "capture_asked", at: num(r.asked_at), person: person(r), position, reason: r.reason, problem: r.problem, note: r.note },
      ...(r.state === "withdrawn" && r.closed_at !== null
        ? [{ kind: "capture_withdrawn" as const, at: num(r.closed_at), person: person({ name: r.by_name, email: r.by_email }), position }]
        : []),
    ];
  });
}

/** The volume's history, newest first (module header), for a person `loadVolumeView` has admitted. */
export async function loadVolumeHistory(db: Db, tenantId: string, volumeId: string): Promise<HistoryEntry[]> {
  const t = tenantId;
  const deliveries = await db.all<{ received_at: number; openings: number; route: "link" | "file"; first: number }>(sql`SELECT d.received_at, d.openings, d.route,
      NOT EXISTS (SELECT 1 FROM capture_deliveries e WHERE e.tenant_id = ${t} AND e.pipeline_volume_id = ${volumeId} AND e.seq < d.seq) AS first
    FROM capture_deliveries d WHERE d.tenant_id = ${t} AND d.pipeline_volume_id = ${volumeId} ORDER BY d.seq DESC LIMIT ${HISTORY_LIMIT}`);
  const sets = await db.all<Record<string, any>>(sql`SELECT q.decided_at, q.approved_count, q.rejected_count, q.excluded_count, q.opening_count,
      (SELECT json_group_array(n.name) FROM (SELECT DISTINCT x.decided_by_name AS name FROM capture_qc_decisions x
        WHERE x.tenant_id = ${t} AND x.delivery_id = q.delivery_id ORDER BY 1) n) AS people
    FROM capture_qc_sets q WHERE q.tenant_id = ${t} AND q.pipeline_volume_id = ${volumeId} ORDER BY q.decided_at DESC LIMIT ${HISTORY_LIMIT}`);
  const runs = await db.all<RunRow>(sql`SELECT rv.created_at AS started_at, rv.reported_at, rv.status, rv.expected_count AS pages,
      json_extract(rv.resolved_recipe, '$.stages.preprocess') AS preprocess, json_extract(rv.resolved_recipe, '$.stages.render') AS render,
      (SELECT COUNT(DISTINCT json_extract(o.value, '$.page_key')) FROM json_each(rv.resolved_recipe, '$.page_overrides') o WHERE json_extract(o.value, '$.params.crop') = 'off') AS whole,
      u.name, u.email
    FROM pipeline_run_volumes rv JOIN pipeline_runs r ON r.tenant_id = ${t} AND r.id = rv.run_id LEFT JOIN users u ON u.id = r.user_id
    WHERE rv.tenant_id = ${t} AND rv.pipeline_volume_id = ${volumeId} ORDER BY rv.created_at DESC LIMIT ${HISTORY_LIMIT}`);
  const checks = await db.all<{ origin: string; outcome: PageCheckOutcome; finished_at: number; answered: number; name: string | null; email: string | null }>(sql`SELECT c.origin, c.outcome, c.finished_at,
      (SELECT COUNT(*) FROM pipeline_page_answers a WHERE a.check_id = c.id) AS answered, u.name, u.email
    FROM pipeline_page_checks c LEFT JOIN users u ON u.id = c.confirmed_by
    WHERE c.tenant_id = ${t} AND c.pipeline_volume_id = ${volumeId} AND c.finished_at IS NOT NULL AND c.outcome IS NOT NULL ORDER BY c.finished_at DESC LIMIT ${HISTORY_LIMIT}`);
  const publications = await db.all<{ published_at: number; name: string | null; email: string | null }>(sql`SELECT b.published_at, u.name, u.email
    FROM pipeline_publications b LEFT JOIN users u ON u.id = b.user_id
    WHERE b.tenant_id = ${t} AND b.pipeline_volume_id = ${volumeId} AND b.published_at IS NOT NULL ORDER BY b.published_at DESC LIMIT ${HISTORY_LIMIT}`);
  return newestFirst([
    ...publications.map((r): HistoryEntry => ({ kind: "published", at: num(r.published_at), person: person(r) })),
    ...(await readAsked(db, t, volumeId, null)),
    ...checks.map((r): HistoryEntry =>
      r.origin === "change"
        ? { kind: "changes_sent", at: num(r.finished_at), person: person(r), outcome: r.outcome, pages: num(r.answered) }
        : { kind: "checked", at: num(r.finished_at), person: person(r), outcome: r.outcome, answered: num(r.answered) },
    ),
    ...runs.map(processedEntry),
    ...sets.map((r): HistoryEntry => ({
      kind: "capture_qc", at: num(r.decided_at), person: null, approved: num(r.approved_count), rejected: num(r.rejected_count),
      excluded: num(r.excluded_count), openings: num(r.opening_count), people: JSON.parse(r.people) as string[],
    })),
    ...deliveries.map((r): HistoryEntry => ({ kind: "delivered", at: num(r.received_at), person: null, again: num(r.first) !== 1, openings: num(r.openings), route: r.route })),
  ]);
}

/** What happened to one page, newest first. */
async function readPageHistory(db: Db, t: string, v: VolumeRow, page: VolumeSheetPage): Promise<HistoryEntry[]> {
  const answers = await db.all<{ answer: PageAnswer; reason: CaptureQcReason | null; note: string | null; at: number; origin: string; name: string | null; email: string | null }>(sql`SELECT a.answer, a.reason, a.note,
      a.answered_at AS at, c.origin, u.name, u.email
    FROM pipeline_page_checks c JOIN pipeline_page_answers a ON a.check_id = c.id JOIN users u ON u.id = a.answered_by
    WHERE c.tenant_id = ${t} AND c.pipeline_volume_id = ${v.id} AND a.page_key = ${page.pageKey} AND c.finished_at IS NOT NULL
    GROUP BY a.answered_at, a.answered_by, a.answer, a.reason, a.note, c.origin ORDER BY a.answered_at DESC LIMIT ${HISTORY_LIMIT}`);
  const runs = await db.all<RunRow>(sql`SELECT rv.created_at AS started_at, rv.reported_at, rv.status, 1 AS pages,
      json_extract(rv.resolved_recipe, '$.stages.preprocess') AS preprocess, json_extract(rv.resolved_recipe, '$.stages.render') AS render,
      EXISTS (SELECT 1 FROM json_each(rv.resolved_recipe, '$.page_overrides') o
        WHERE json_extract(o.value, '$.page_key') = ${page.pageKey} AND json_extract(o.value, '$.params.crop') = 'off') AS whole, u.name, u.email
    FROM pipeline_run_volumes rv JOIN pipeline_runs r ON r.tenant_id = ${t} AND r.id = rv.run_id LEFT JOIN users u ON u.id = r.user_id
    WHERE rv.tenant_id = ${t} AND rv.pipeline_volume_id = ${v.id} AND rv.status IN ('prepared','review_pending')
      AND (rv.page_digests IS NULL OR EXISTS (SELECT 1 FROM json_each(rv.page_digests) j WHERE json_extract(j.value, '$[0]') = ${page.pageKey}))
    ORDER BY rv.created_at DESC LIMIT ${HISTORY_LIMIT}`);
  const deliveries = await db.all<{ received_at: number; route: "link" | "file" }>(sql`SELECT d.received_at, d.route FROM capture_deliveries d
    WHERE d.tenant_id = ${t} AND d.pipeline_volume_id = ${v.id} AND EXISTS (SELECT 1 FROM capture_images i
      WHERE i.tenant_id = ${t} AND i.delivery_id = d.id AND i.page_key = ${page.pageKey}) ORDER BY d.seq LIMIT 1`);
  return newestFirst([
    // A new capture asked for is told by its request, which says how it ended.
    ...answers.flatMap((r): HistoryEntry[] =>
      r.answer === "recapture" ? [] : [{ kind: "answered", at: num(r.at), person: person(r), answer: r.answer, asked: r.origin === "change", reason: r.reason, note: r.note }],
    ),
    ...(await readAsked(db, t, v.id, page)),
    ...runs.map(processedEntry),
    ...deliveries.map((r): HistoryEntry => ({ kind: "delivered", at: num(r.received_at), person: null, again: false, openings: 1, route: r.route })),
  ]);
}

/** One page of the volume (module header); a bare 404 when it is not among the pages shown. */
export async function loadVolumePageView(db: Db, tenant: Tenant, user: User, volumeId: string, pageKey: string, now: number, scriptVersion: string): Promise<VolumePageView> {
  await admit(db, tenant, user);
  const v = await readVolumeRow(db, tenant.id, volumeId, now);
  const pages = v ? await readSheet(db, tenant.id, v) : [];
  const at = pages.findIndex((p) => p.pageKey === pageKey);
  if (!v || at < 0) throw new Response(null, { status: 404 });
  return {
    volume: await baseView(db, tenant, user, v, now, scriptVersion),
    page: pages[at],
    previous: pages[at - 1]?.pageKey ?? null,
    next: pages[at + 1]?.pageKey ?? null,
    history: await readPageHistory(db, tenant.id, v, pages[at]),
  };
}

// @version v0.12.0
