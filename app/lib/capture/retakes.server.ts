/**
 * Capture QC — What the Retakes Screen Reads
 *
 * This module deals with the read behind the Retakes screen: for each
 * volume of the tenant still in capture QC, the openings rejected for
 * retake and not yet approved (or excluded) again, each with where its retake stands
 * (`retakeStateOf` in `retakes.ts`). Every read is scoped to the
 * request's tenant; nothing here writes.
 *
 * A volume is read when its current delivery (the one `registered`)
 * holds a rejection, or when an earlier delivery of it rejected an
 * opening; a volume a pipeline run has named is left out, since its
 * decisions are fixed. A user who is not a worker (`captureAccess`)
 * sees only the volumes whose capture QC review names them
 * (`qcPersonOfVolumeSql`).
 *
 * `readVolumeRetakes` reads one volume, and the screen reads every
 * volume it lists the same way in bulk (`readRetakesOf`, a fixed number
 * of queries per chunk of volumes, not per volume): the current delivery's records
 * and decisions, each opening's latest earlier decision when it is a
 * rejection (`readEarlierRejections`), the
 * fetches the unit made of each delivery's decision set, and the images
 * of the openings concerned. An opening rejected earlier and undecided
 * now is compared with the images it had in the delivery that rejected
 * it, counting only the images of each delivery's openings
 * (`record_status` `in_review` or `approved`), each by capture id, role,
 * capture digest and `rotate_deg`: unchanged, its rejection still
 * stands as that delivery's; changed, it was replaced.
 *
 * A record the current manifest gives as `excluded` (not a page, as the
 * unit marked it), or as a placeholder closed with no image, which
 * `qcStatusOf` reads as `excluded`, is never a retake, whatever an
 * earlier delivery decided on it. A placeholder closed with an image is
 * an opening, as `qcStatusOf` reads it.
 *
 * A row is a retake: its opening's sequence, the page keys of its images
 * (left, right, then a single) in the current delivery, or, for an
 * opening missing from it, in the delivery that rejected it, the
 * rejection's reason, the image it asks to retake (its `side`, for an
 * opening with two images), note, who asked for it (the decider's name as the
 * unit was told it) and when, whole days since, and its state. Rows are
 * ordered by sequence, volumes by reference code.
 *
 * `loadRetakeRequests` reads the open retake requests filed from page
 * flags (`retake_requests`): the volume and page of the splitting
 * screen, the problem, the note, who asked and when, whole days since,
 * and how far each has gone (`RetakeRequestStatus`): a request no new
 * image can meet, or on a volume Fisqua has no page list for, says so;
 * one sent is in review once a delivery has come since, and processed
 * once a run has named the reopened volume. Requests whose page waits
 * for an entry come first. Each request an admin can act on carries what
 * its dialog offers (`RetakeChoices`): the pages of the flagged opening
 * with the page on each side, the gaps before and after that opening
 * (never one inside it), and the entries at each gap. For pages already
 * inserted at more than one place, that is the first of the places. Three queries read
 * it all, whatever the number of requests. Only those who work in
 * capture read them.
 *
 * `countUnchangedRejections` gives the queue the openings of a retake
 * that are undecided only because their rejection stands unchanged, so
 * they are not counted among the replaced openings to review again.
 *
 * `readEarlierRejections` reads the volume's earlier (`superseded`)
 * deliveries' decisions, newest delivery first, and keeps each record's
 * latest earlier decision when it is a rejection, with the delivery that
 * made it. The Retakes screen and the capture QC viewer
 * (`viewer.server.ts`, which shows a retaken opening's rejected images)
 * share it, so both read the same rejection as the one that counts; the
 * viewer keeps only the rejections the latest earlier delivery made
 * itself, while Retakes follows a rejection that still stands from an
 * older one.
 *
 * @version v0.12.0
 */

import { qcPersonOfVolumeSql } from "./qc-people.server";
import { and, asc, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import {
  captureDeliveries,
  captureImages,
  captureQcDecisions,
  captureQcFetches,
  descriptions,
  pipelineVolumes,
} from "../../db/schema";
import type { User } from "../../context";
import { decisionClass } from "../qc-problems";
import type { CaptureQcDecision, CaptureQcReason, CaptureQcSide, QcProblem, RetakeRequestStage } from "../validation/enums";
import { outlineColumns, type OutlineRow } from "../pages/entry-ends.server";
import { placeableRunOf, gapEntriesOf } from "../pages/entry-gap.server";
import { unpackJson } from "./link.server";
import { ranSinceOpenSql } from "./reopen.server";
import { retakeKindOf } from "./retake-kind";
import { isOpening, isOpeningRecord, qcStatusOf, type RecordStatusFields } from "./manifest";
import { retakeStateOf, type DecisionFetch, type RetakeState } from "./retakes";
import { waitingDays } from "./screens";

/** Ids per `IN (...)` read, under D1's 100 bound parameters. */
const READ_CHUNK = 50;

function chunks<T>(values: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += size) out.push(values.slice(i, i + size));
  return out;
}

export interface RetakeRow {
  captuaRecordId: number;
  /** The opening's sequence in the manifest that holds it. */
  sequence: number;
  pageKeys: string[];
  reason: CaptureQcReason | null;
  /** The rejection is a missing page (`side` names it), not a retake for a reason. */
  missingPage: boolean;
  side: CaptureQcSide | null;
  note: string | null;
  askedBy: string;
  askedAt: number;
  outstandingDays: number;
  state: RetakeState;
  sentAt: number | null;
  /** Whether the rejection is an earlier delivery's rather than the current one's. */
  fromEarlier: boolean;
}

export interface RetakeVolume {
  volumeId: string;
  referenceCode: string;
  title: string | null;
  /** Openings of the current delivery no one has decided yet. */
  undecided: number;
  /** When the unit last received a rejection of this volume; null while none has reached it. */
  sentAt: number | null;
  rows: RetakeRow[];
}

interface Decision {
  captuaRecordId: number;
  decision: CaptureQcDecision;
  reason: CaptureQcReason | null;
  side: CaptureQcSide | null;
  note: string | null;
  decidedByName: string;
  decidedAt: number;
  setRevision: number;
}

interface Image {
  captureId: string;
  role: string;
  sha256: string;
  /** The image's `rotate_deg`; null follows its EXIF orientation. */
  rotateDeg: number | null;
  pageKey: string;
  opening: boolean;
}

const ROLE_ORDER: Record<string, number> = { left: 0, right: 1, single: 2 };

export async function loadRetakes(
  db: DrizzleD1Database<any>,
  tenantId: string,
  user: Pick<User, "id">,
  worker: boolean,
  now: number,
): Promise<RetakeVolume[]> {
  // The current deliveries of volumes with a rejection, now or earlier.
  const candidates = await db
    .select({
      deliveryId: captureDeliveries.id,
      volumeId: pipelineVolumes.id,
      referenceCode: pipelineVolumes.referenceCode,
      title: descriptions.title,
      openings: captureDeliveries.openings,
      decided: sql<number | null>`(SELECT cs.decided_count FROM capture_qc_sets cs WHERE cs.tenant_id = ${tenantId}
        AND cs.delivery_id = ${captureDeliveries.id})`,
      mine: sql<number>`${qcPersonOfVolumeSql(tenantId, sql`${pipelineVolumes.id}`, user.id)}`,
    })
    .from(captureDeliveries)
    .innerJoin(
      pipelineVolumes,
      and(eq(pipelineVolumes.tenantId, tenantId), eq(pipelineVolumes.id, captureDeliveries.pipelineVolumeId)),
    )
    .leftJoin(
      descriptions,
      and(eq(descriptions.tenantId, tenantId), eq(descriptions.id, pipelineVolumes.descriptionId)),
    )
    .where(
      and(
        eq(captureDeliveries.tenantId, tenantId),
        eq(captureDeliveries.state, "registered"),
        sql`NOT ${ranSinceOpenSql(tenantId, sql`${pipelineVolumes.id}`)}`,
        sql`(EXISTS (SELECT 1 FROM capture_qc_sets rs WHERE rs.tenant_id = ${tenantId}
              AND rs.delivery_id = ${captureDeliveries.id} AND rs.rejected_count > 0)
          OR EXISTS (SELECT 1 FROM capture_qc_sets es JOIN capture_deliveries ed ON ed.tenant_id = ${tenantId}
                AND ed.id = es.delivery_id
              WHERE es.tenant_id = ${tenantId} AND es.rejected_count > 0
                AND ed.pipeline_volume_id = ${pipelineVolumes.id} AND ed.state = 'superseded'))`,
      ),
    )
    .orderBy(asc(pipelineVolumes.referenceCode))
    .all();

  const shown = candidates.filter((c) => worker || Number(c.mine) === 1);
  const retakes = await readRetakesOf(db, tenantId, shown, now);
  const out: RetakeVolume[] = [];
  for (const c of shown) {
    const rows = retakes.get(c.deliveryId) ?? [];
    if (rows.length === 0) continue;
    let sent: number | null = null;
    for (const r of rows) if (r.sentAt !== null && (sent === null || r.sentAt > sent)) sent = r.sentAt;
    out.push({
      volumeId: c.volumeId,
      referenceCode: c.referenceCode,
      title: c.title ?? null,
      undecided: Math.max(0, c.openings - Number(c.decided ?? 0)),
      sentAt: sent,
      rows,
    });
  }
  return out;
}

/** How far an open request has gone, as Retakes shows it (module header). */
export type RetakeRequestStatus = RetakeRequestStage | "not_retakable" | "not_processed" | "review" | "processing";

/** A page the request's dialog shows, by its place in the volume. */
export interface RetakeDialogPage {
  position: number;
  imageUrl: string;
  /** Its key in the page list the volume was published from; the command names pages by it. */
  pageKey: string;
}

/** A gap a missing page can go in: after page `after` (0 is before page 1), with the entries at it. */
export interface RetakeGap {
  after: number;
  /** The last of the pages already inserted there; absent while none is. */
  through?: number;
  entries: Array<{ id: string; title: string | null; startPage: number }>;
}

/** What the dialog of a request offers (module header); `gaps` is empty for a replacement. */
export interface RetakeChoices {
  pages: RetakeDialogPage[];
  gaps: RetakeGap[];
}

/** An open retake request filed from a page flag, as Retakes lists it. */
export interface RetakeRequestRow {
  id: string;
  volumeId: string;
  /** The volume in the media pipeline, whose page the row links to; absent or null for one Fisqua does not process. */
  pipelineVolumeId?: string | null;
  referenceCode: string;
  volumeName: string;
  /** The volume's `pages_revision`, read before the pages offered: a gap chosen in them is a page's number. */
  pagesRevision: number;
  /** The page's place in the volume; null for one its page list no longer has. */
  pagePosition: number | null;
  problem: QcProblem;
  note: string | null;
  askedBy: string;
  askedAt: number;
  outstandingDays: number;
  /** What meets it; null when no new image can. */
  kind: "replace" | "insert" | null;
  status: RetakeRequestStatus;
  /** Whether a Captua unit handed the volume over, so the request can be sent to it. */
  captua: boolean;
  /** Set while the request waits to be sent, or for an entry. */
  choices: RetakeChoices | null;
  /** The page's key, for a request a page check made before publication (`capture-requests.server.ts`). */
  checkedPage?: string;
}

interface RequestListRow {
  id: string;
  volume_id: string;
  pipeline_volume_id: string | null;
  reference_code: string;
  volume_name: string;
  pages_revision: number;
  position: number;
  problem: QcProblem;
  note: string | null;
  asked_by: string;
  requested_at: number;
  stage: RetakeRequestStage;
  sent_at: number | null;
  /** A JSON list of the positions of the pages that wait for an entry. */
  inserted_at: string;
  state: string | null;
  route: string | null;
  received_at: number | null;
  ran: number | null;
  listed: number;
  pages: number;
}

/** Where an open request stands. Pure. */
function requestStatusOf(r: RequestListRow): RetakeRequestStatus {
  if (r.stage === "waiting") {
    if (retakeKindOf(r.problem) === null) return "not_retakable";
    return r.route !== null && r.listed > 0 && Number(r.listed) === Number(r.pages) ? "waiting" : "not_processed";
  }
  if (r.stage !== "sent" || r.state === "published") return r.stage;
  if (Number(r.ran) === 1) return "processing";
  return r.received_at !== null && r.sent_at !== null && Number(r.received_at) >= Number(r.sent_at) ? "review" : "sent";
}

/**
 * The tenant's open retake requests, filed when a page flag was resolved
 * as a retake request: those that wait for an entry first, then by
 * volume reference code and page. Only those who work in capture read
 * them; a capture QC reviewer reads none.
 */
export async function loadRetakeRequests(
  db: DrizzleD1Database<any>,
  tenantId: string,
  worker: boolean,
  now: number,
): Promise<RetakeRequestRow[]> {
  if (!worker) return [];
  const rows = await db.all<RequestListRow>(sql`SELECT r.id, r.volume_id, pipeline_volumes.id AS pipeline_volume_id, v.reference_code, v.name AS volume_name, v.pages_revision, p.position, r.problem, r.note,
      COALESCE(u.name, u.email) AS asked_by, r.requested_at, r.stage, r.sent_at,
      (SELECT json_group_array(i.position) FROM volume_pages i WHERE i.tenant_id = ${tenantId} AND i.volume_id = r.volume_id
        AND i.id IN (SELECT value FROM json_each(COALESCE(r.inserted_page_ids, '[]')))) AS inserted_at,
      pipeline_volumes.state, d.route, d.received_at,
      ${ranSinceOpenSql(tenantId, sql.raw("pipeline_volumes.id"))} AS ran,
      (SELECT COUNT(*) FROM pipeline_published_pages l JOIN pipeline_publications b ON b.id = l.publication_id AND b.tenant_id = ${tenantId}
        WHERE l.tenant_id = ${tenantId} AND l.pipeline_volume_id = pipeline_volumes.id AND b.status = 'published' AND b.superseded_at IS NULL) AS listed,
      (SELECT COUNT(*) FROM volume_pages c WHERE c.tenant_id = ${tenantId} AND c.volume_id = r.volume_id) AS pages
    FROM retake_requests r
    JOIN volumes v ON v.id = r.volume_id AND v.tenant_id = ${tenantId}
    JOIN volume_pages p ON p.id = r.page_id
    JOIN users u ON u.id = r.requested_by
    LEFT JOIN pipeline_volumes ON pipeline_volumes.tenant_id = ${tenantId} AND pipeline_volumes.description_id = v.description_id
    LEFT JOIN capture_deliveries d ON d.tenant_id = ${tenantId} AND d.pipeline_volume_id = pipeline_volumes.id AND d.state = 'registered'
    WHERE r.tenant_id = ${tenantId} AND r.state = 'open'
    ORDER BY r.stage = 'needs_entry' DESC, v.reference_code, p.position, r.requested_at`);
  const listed = rows.map((r) => ({ r, status: requestStatusOf(r) }));
  const choices = await readChoices(db, tenantId, listed.filter((x) => x.status === "waiting" || x.status === "needs_entry").map((x) => x.r));
  return listed.map(({ r, status }) => ({
    id: r.id,
    volumeId: r.volume_id,
    pipelineVolumeId: r.pipeline_volume_id,
    referenceCode: r.reference_code,
    volumeName: r.volume_name,
    pagesRevision: Number(r.pages_revision),
    pagePosition: Number(r.position),
    problem: r.problem,
    note: r.note,
    askedBy: r.asked_by,
    askedAt: Number(r.requested_at),
    outstandingDays: waitingDays(Number(r.requested_at), now),
    kind: retakeKindOf(r.problem),
    status,
    captua: r.route === "link",
    choices: choices.get(r.id) ?? null,
  }));
}

function grouped<T>(rows: T[], keyOf: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const list = out.get(keyOf(row));
    if (list) list.push(row);
    else out.set(keyOf(row), [row]);
  }
  return out;
}

/** What the dialog of each request offers, by request (module header). */
async function readChoices(db: DrizzleD1Database<any>, tenantId: string, requests: RequestListRow[]): Promise<Map<string, RetakeChoices>> {
  const out = new Map<string, RetakeChoices>();
  if (requests.length === 0) return out;

  // The published pages around each flagged page: an opening has two at most.
  const near = await db.all<{ id: string; seq: number; page_key: string; record: number; image_url: string }>(sql`SELECT r.id, l.seq, l.page_key,
      l.captua_record_id AS record, g.image_url
    FROM json_each(${JSON.stringify(requests.map((r) => r.id))}) j
    JOIN retake_requests r ON r.tenant_id = ${tenantId} AND r.id = j.value
    JOIN volumes v ON v.tenant_id = ${tenantId} AND v.id = r.volume_id
    JOIN volume_pages p ON p.tenant_id = ${tenantId} AND p.id = r.page_id
    JOIN pipeline_volumes w ON w.tenant_id = ${tenantId} AND w.description_id = v.description_id
    JOIN pipeline_publications b ON b.tenant_id = ${tenantId} AND b.pipeline_volume_id = w.id AND b.status = 'published' AND b.superseded_at IS NULL
    JOIN pipeline_published_pages l ON l.tenant_id = ${tenantId} AND l.publication_id = b.id AND l.seq BETWEEN p.position - 2 AND p.position + 2
    JOIN volume_pages g ON g.tenant_id = ${tenantId} AND g.volume_id = v.id AND g.position = l.seq
    ORDER BY r.id, l.seq`);
  const nearOf = grouped(near, (n) => n.id);

  const volumeIds = [...new Set(requests.filter((r) => retakeKindOf(r.problem) === "insert").map((r) => r.volume_id))];
  const outline = volumeIds.length === 0 ? [] : await db.all<OutlineRow & { volume_id: string }>(sql`SELECT e.volume_id, ${outlineColumns}
    FROM json_each(${JSON.stringify(volumeIds)}) j JOIN entries e ON e.tenant_id = ${tenantId} AND e.volume_id = j.value
    ORDER BY e.volume_id, e.position, e.id`);
  const outlineOf = grouped(outline, (e) => e.volume_id);

  for (const r of requests) {
    const at = (after: number, width = 0): RetakeGap => ({
      after,
      entries: gapEntriesOf(outlineOf.get(r.volume_id) ?? [], after, width).map((e) => ({ id: e.id, title: e.title, startPage: e.startPage })),
    });
    const around = nearOf.get(r.id) ?? [];
    const flagged = around.find((n) => Number(n.seq) === Number(r.position));
    const own = around.filter((n) => n.record === flagged?.record).map((n) => Number(n.seq));
    const first = Math.min(...own);
    const last = Math.max(...own);
    const pages = around
      .filter((n) => Number(n.seq) >= first - 1 && Number(n.seq) <= last + 1)
      .map((n) => ({ position: Number(n.seq), imageUrl: n.image_url, pageKey: n.page_key }));
    let gaps: RetakeGap[] = [];
    if (r.stage === "needs_entry") {
      const run = placeableRunOf(outlineOf.get(r.volume_id) ?? [], JSON.parse(r.inserted_at) as number[]);
      if (run) gaps = [{ ...at(run.from - 1, run.to - run.from + 1), through: run.to }];
    } else if (retakeKindOf(r.problem) === "insert" && own.length > 0) {
      // A unit inserts after an opening, so it cannot insert before the first.
      gaps = [...(first > 1 || r.route !== "link" ? [at(first - 1)] : []), at(last)];
    }
    out.set(r.id, { pages, gaps });
  }
  return out;
}

/** Per retake delivery, its openings undecided because their earlier rejection stands unchanged. */
export async function countUnchangedRejections(
  db: DrizzleD1Database<any>,
  tenantId: string,
  targets: Array<{ deliveryId: string; volumeId: string }>,
  now: number,
): Promise<Map<string, number>> {
  const read = await readRetakesOf(db, tenantId, targets, now);
  return new Map(
    targets.map(({ deliveryId }) => [
      deliveryId,
      (read.get(deliveryId) ?? []).filter((r) => r.fromEarlier && (r.state === "requested" || r.state === "sent")).length,
    ]),
  );
}

type RecordRow = RecordStatusFields & { captuaRecordId: number; sequence: number };

/** Deliveries per records read: each row carries a whole manifest's records. */
const RECORDS_CHUNK = 10;
/** Delivery and record pairs per images read, passed as one JSON value. */
const IMAGE_PAIRS_CHUNK = 400;

/** The records of each of `deliveryIds`, by delivery. */
async function readRecordsOf(db: DrizzleD1Database<any>, tenantId: string, deliveryIds: string[]): Promise<Map<string, RecordRow[]>> {
  const out = new Map<string, RecordRow[]>();
  for (const part of chunks([...new Set(deliveryIds)], RECORDS_CHUNK)) {
    const rows = await db
      .select({ id: captureDeliveries.id, records: captureDeliveries.records })
      .from(captureDeliveries)
      .where(and(eq(captureDeliveries.tenantId, tenantId), inArray(captureDeliveries.id, part)))
      .all();
    for (const r of rows) out.set(r.id, r.records ? (JSON.parse(await unpackJson(r.records)) as RecordRow[]) : []);
  }
  return out;
}

/**
 * The images of a JSON list of `{d, r}` delivery and record pairs. The
 * pairs are the outer loop (`CROSS JOIN` keeps that order in SQLite), so
 * each pair is one lookup on `capture_images_record_idx` by all three of
 * its columns.
 */
export function imagesByPairsSql(tenantId: string, pairsJson: string): SQL {
  return sql`SELECT ci.delivery_id, ci.captua_record_id, ci.capture_id, ci.role, ci.capture_sha256, ci.rotate_deg, ci.page_key, ci.record_status
    FROM json_each(${pairsJson}) j
    CROSS JOIN capture_images ci
    WHERE ci.tenant_id = ${tenantId} AND ci.delivery_id = json_extract(j.value, '$.d')
      AND ci.captua_record_id = json_extract(j.value, '$.r')`;
}

/** The images of each delivery and record pair, by delivery, then record. */
async function readImagesOf(
  db: DrizzleD1Database<any>,
  tenantId: string,
  pairs: Array<{ d: string; r: number }>,
): Promise<Map<string, Map<number, Image[]>>> {
  const out = new Map<string, Map<number, Image[]>>();
  for (const part of chunks(pairs, IMAGE_PAIRS_CHUNK)) {
    const rows = await db.all<{
      delivery_id: string;
      captua_record_id: number;
      capture_id: string;
      role: string;
      capture_sha256: string;
      rotate_deg: number | null;
      page_key: string;
      record_status: string | null;
    }>(imagesByPairsSql(tenantId, JSON.stringify(part)));
    for (const r of rows) {
      const byRecord = out.get(r.delivery_id) ?? new Map<number, Image[]>();
      const list = byRecord.get(r.captua_record_id) ?? [];
      list.push({
        captureId: r.capture_id,
        role: r.role,
        sha256: r.capture_sha256,
        rotateDeg: r.rotate_deg,
        pageKey: r.page_key,
        opening: r.record_status !== null && isOpening(r.record_status),
      });
      byRecord.set(r.captua_record_id, list);
      out.set(r.delivery_id, byRecord);
    }
  }
  return out;
}

/** The images of an opening, one key per image; null when it has none. */
function signature(images: Image[] | undefined): string | null {
  const own = (images ?? []).filter((i) => i.opening);
  if (own.length === 0) return null;
  return own
    .map((i) => `${i.captureId}\u0000${i.role}\u0000${i.sha256}\u0000${i.rotateDeg ?? "exif"}`)
    .sort()
    .join("\u0001");
}

/** Page keys, left, right, then a single; an opening's own images where they are told apart. */
function pageKeysOf(images: Image[] | undefined): string[] {
  const all = images ?? [];
  const own = all.filter((i) => i.opening);
  return (own.length > 0 ? own : all)
    .slice()
    .sort((a, b) => (ROLE_ORDER[a.role] ?? 3) - (ROLE_ORDER[b.role] ?? 3) || a.pageKey.localeCompare(b.pageKey))
    .map((i) => i.pageKey);
}

const DECISION_COLUMNS = {
  captuaRecordId: captureQcDecisions.captuaRecordId,
  decision: captureQcDecisions.decision,
  reason: captureQcDecisions.reason,
  side: captureQcDecisions.side,
  note: captureQcDecisions.note,
  decidedByName: captureQcDecisions.decidedByName,
  decidedAt: captureQcDecisions.decidedAt,
  setRevision: captureQcDecisions.setRevision,
};

/**
 * Each record's latest earlier decision, by record, when it is a
 * rejection: the decisions of the volume's `superseded` deliveries,
 * newest delivery first, so the first seen for a record is its latest.
 * A record whose latest earlier decision approved it is absent.
 */
export async function readEarlierRejections(
  db: DrizzleD1Database<any>,
  tenantId: string,
  volumeId: string,
): Promise<Map<number, Decision & { deliveryId: string }>> {
  return (await readEarlierRejectionsOf(db, tenantId, [volumeId])).get(volumeId) ?? new Map();
}

/** `readEarlierRejections` for each of `volumeIds`, by volume. */
async function readEarlierRejectionsOf(
  db: DrizzleD1Database<any>,
  tenantId: string,
  volumeIds: string[],
): Promise<Map<string, Map<number, Decision & { deliveryId: string }>>> {
  const out = new Map<string, Map<number, Decision & { deliveryId: string }>>();
  for (const part of chunks([...new Set(volumeIds)], READ_CHUNK)) {
    const rows = (await db
      .select({ ...DECISION_COLUMNS, deliveryId: captureQcDecisions.deliveryId, volumeId: captureDeliveries.pipelineVolumeId })
      .from(captureQcDecisions)
      .innerJoin(
        captureDeliveries,
        and(eq(captureDeliveries.tenantId, tenantId), eq(captureDeliveries.id, captureQcDecisions.deliveryId)),
      )
      .where(
        and(
          eq(captureQcDecisions.tenantId, tenantId),
          inArray(captureDeliveries.pipelineVolumeId, part),
          eq(captureDeliveries.state, "superseded"),
        ),
      )
      .orderBy(desc(captureDeliveries.seq))
      .all()) as Array<Decision & { deliveryId: string; volumeId: string }>;
    for (const { volumeId, ...d } of rows) {
      const latest = out.get(volumeId) ?? new Map<number, Decision & { deliveryId: string }>();
      if (!latest.has(d.captuaRecordId)) latest.set(d.captuaRecordId, d);
      out.set(volumeId, latest);
    }
  }
  for (const latest of out.values()) {
    for (const [id, d] of latest) if (decisionClass(d.decision) !== "rejected") latest.delete(id);
  }
  return out;
}

/** One volume's retakes (module header). */
export async function readVolumeRetakes(
  db: DrizzleD1Database<any>,
  tenantId: string,
  deliveryId: string,
  volumeId: string,
  now: number,
): Promise<RetakeRow[]> {
  return (await readRetakesOf(db, tenantId, [{ deliveryId, volumeId }], now)).get(deliveryId) ?? [];
}

/**
 * The retakes of each volume's current delivery, by delivery, read in
 * bulk: a fixed number of queries per chunk of volumes, not per volume,
 * so the screen stays inside D1's per-request query limit.
 */
async function readRetakesOf(
  db: DrizzleD1Database<any>,
  tenantId: string,
  targets: Array<{ deliveryId: string; volumeId: string }>,
  now: number,
): Promise<Map<string, RetakeRow[]>> {
  const out = new Map<string, RetakeRow[]>();
  if (targets.length === 0) return out;
  const deliveryIds = targets.map((x) => x.deliveryId);
  const volumeIds = targets.map((x) => x.volumeId);

  const recordsOf = await readRecordsOf(db, tenantId, deliveryIds);

  const currentByDelivery = new Map<string, Decision[]>();
  for (const part of chunks(deliveryIds, READ_CHUNK)) {
    const rows = (await db
      .select({ ...DECISION_COLUMNS, deliveryId: captureQcDecisions.deliveryId })
      .from(captureQcDecisions)
      .where(and(eq(captureQcDecisions.tenantId, tenantId), inArray(captureQcDecisions.deliveryId, part)))
      .all()) as Array<Decision & { deliveryId: string }>;
    for (const { deliveryId, ...d } of rows) {
      const list = currentByDelivery.get(deliveryId);
      if (list) list.push(d);
      else currentByDelivery.set(deliveryId, [d]);
    }
  }

  // Each record's latest earlier decision, when it rejected the record.
  const earlierByVolume = await readEarlierRejectionsOf(db, tenantId, volumeIds);

  // The unit's fetches of every delivery of the volumes.
  const fetchesOf = new Map<string, DecisionFetch[]>();
  for (const part of chunks(volumeIds, READ_CHUNK)) {
    const fetchRows = await db
      .select({
        deliveryId: captureQcFetches.deliveryId,
        setRevision: captureQcFetches.setRevision,
        firstFetchedAt: captureQcFetches.firstFetchedAt,
      })
      .from(captureQcFetches)
      .innerJoin(
        captureDeliveries,
        and(eq(captureDeliveries.tenantId, tenantId), eq(captureDeliveries.id, captureQcFetches.deliveryId)),
      )
      .where(and(eq(captureQcFetches.tenantId, tenantId), inArray(captureDeliveries.pipelineVolumeId, part)))
      .all();
    for (const f of fetchRows) {
      const list = fetchesOf.get(f.deliveryId) ?? [];
      list.push({ setRevision: f.setRevision, firstFetchedAt: f.firstFetchedAt });
      fetchesOf.set(f.deliveryId, list);
    }
  }

  // Per volume, the records concerned: the current delivery's rejections,
  // and every record an earlier delivery last rejected.
  interface Plan {
    deliveryId: string;
    records: RecordRow[];
    current: Decision[];
    currentOf: Map<number, Decision>;
    earlierOf: Map<number, Decision & { deliveryId: string }>;
    concerned: number[];
  }
  const plans: Plan[] = [];
  const pairs: Array<{ d: string; r: number }> = [];
  const earlierRecordsNeeded = new Set<string>();
  for (const { deliveryId, volumeId } of targets) {
    const records = recordsOf.get(deliveryId) ?? [];
    const current = currentByDelivery.get(deliveryId) ?? [];
    const currentOf = new Map(current.map((d) => [d.captuaRecordId, d]));
    const earlierOf = earlierByVolume.get(volumeId) ?? new Map<number, Decision & { deliveryId: string }>();
    const concerned = new Set<number>();
    for (const d of current) if (decisionClass(d.decision) === "rejected") concerned.add(d.captuaRecordId);
    for (const id of earlierOf.keys()) if (!currentOf.has(id)) concerned.add(id);
    if (concerned.size === 0) continue;
    const known = new Set(records.map((r) => r.captuaRecordId));
    for (const id of concerned) {
      pairs.push({ d: deliveryId, r: id });
      const e = earlierOf.get(id);
      if (e && !currentOf.has(id)) {
        pairs.push({ d: e.deliveryId, r: id });
        if (!known.has(id)) earlierRecordsNeeded.add(e.deliveryId);
      }
    }
    plans.push({ deliveryId, records, current, currentOf, earlierOf, concerned: [...concerned] });
  }

  // Their images, now and in each delivery that rejected them earlier,
  // and the records of an earlier delivery that holds an opening the
  // current manifest lacks.
  const imagesOf = await readImagesOf(db, tenantId, pairs);
  const earlierRecordsOf = await readRecordsOf(db, tenantId, [...earlierRecordsNeeded]);

  for (const { deliveryId, records, currentOf, earlierOf, concerned } of plans) {
    const openings = new Map(records.filter(isOpeningRecord).map((r) => [r.captuaRecordId, r.sequence]));
    // A record the current manifest gives as excluded, or as a placeholder
    // closed with no image, is not a page, so no earlier rejection of it stands.
    const excludedNow = new Set(records.filter((r) => qcStatusOf(r) === "excluded").map((r) => r.captuaRecordId));
    const sequenceOf = new Map(records.map((r) => [r.captuaRecordId, r.sequence]));
    const currentImages = imagesOf.get(deliveryId) ?? new Map<number, Image[]>();

    const rows: RetakeRow[] = [];
    for (const id of concerned) {
      const cur = currentOf.get(id) ?? null;
      const e = cur === null ? earlierOf.get(id) ?? null : null;
      const inCurrent = openings.has(id);
      const eImages = e ? imagesOf.get(e.deliveryId)?.get(id) : undefined;
      const now_ = signature(currentImages.get(id));
      const standing = retakeStateOf({
        inCurrent,
        excludedNow: excludedNow.has(id),
        current: cur,
        currentFetches: fetchesOf.get(deliveryId) ?? [],
        earlier: e && {
          decision: e.decision,
          setRevision: e.setRevision,
          sameImages: now_ !== null && now_ === signature(eImages),
          fetches: fetchesOf.get(e.deliveryId) ?? [],
        },
      });
      if (standing === null) continue;
      const asked = (cur ?? e) as Decision;
      const earlierSequence = e ? earlierRecordsOf.get(e.deliveryId)?.find((r) => r.captuaRecordId === id)?.sequence : undefined;
      const sequence = openings.get(id) ?? sequenceOf.get(id) ?? earlierSequence ?? 0;
      rows.push({
        captuaRecordId: id,
        sequence,
        pageKeys: pageKeysOf(standing.state === "missing" ? eImages : currentImages.get(id)),
        reason: asked.reason,
        missingPage: asked.decision === "missing_page",
        side: asked.side,
        note: asked.note,
        askedBy: asked.decidedByName,
        askedAt: asked.decidedAt,
        outstandingDays: waitingDays(asked.decidedAt, now),
        state: standing.state,
        sentAt: standing.sentAt,
        fromEarlier: standing.fromEarlier,
      });
    }
    rows.sort((a, b) => a.sequence - b.sequence || a.captuaRecordId - b.captuaRecordId);
    out.set(deliveryId, rows);
  }
  return out;
}

// @version v0.12.0
