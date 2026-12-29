/**
 * Capture — Meeting a Retake Request
 *
 * This module deals with what an admin does with a retake request filed
 * from a page flag (`retake_requests`) on a volume Fisqua has processed:
 * send it to the scanner, withdraw it, and say which entry an inserted
 * page joins. The routes that call it admit admins only.
 *
 * `sendRetakeRequest` finds the opening behind the flagged page through
 * the page list the volume was last published from
 * (`pipeline_published_pages`), where a cataloguing page's position is
 * the list's `seq`. The volume must have a pipeline volume of the same
 * description, that list, and as many pages as it; otherwise the request
 * is `not_processed`. One that shows another manifest than the one last
 * published (any fragment on its address aside) is refused with
 * `cataloguing_volume_differs` before anything is written, since the
 * volume could be processed again and never published. What is sent
 * follows the problem:
 *
 *   - `repeated`, `out_of_order` and `blank` cannot be met by a new
 *     image (`not_retakable`);
 *   - `missing` is an insertion, sent as a `missing_opening` request
 *     after the opening before the gap. The unit inserts whole openings,
 *     so a gap between the two pages of one opening, or before page 1,
 *     where there is no opening to follow, is refused
 *     (`gap_not_between_openings`). The page joins one of the entries at
 *     the gap (`entriesAtGap`); a volume with no entry there takes none;
 *   - every other problem is a replacement, sent as a `rejected`
 *     decision on the opening, with the page's side when the opening has
 *     two images (an opening with one takes no side, whatever its role). Two requests on the two pages of one opening share its
 *     decision, whose side is then `both`. The opening's rotations stay.
 *
 * The contract asks for a note with a missing opening, and with the
 * reason `other`, which a problem that is not one of its reasons is sent
 * as. The note is the request's own; `note` stands in for a request that
 * has none. For a replacement it is then kept on the request, since every
 * request sent on an opening is named in its rejection. For a missing
 * page it names the page before the gap, so it is made for each send and
 * never kept: a queued request is sent with the gap as it is then, in
 * the language of the person who queued it.
 *
 * The decision, the reopening of the volume (`reopen.server.ts`) and the
 * request's own fields are one batch. A published volume, or one
 * reopened that has had no new delivery and no run since, takes the
 * decision on its current delivery. While a retake is under review or
 * being processed, that delivery is on its way to publication, so the
 * request waits at stage `queued` and `sendQueuedRequests` sends it once
 * the result is published. It waits there too while `MAX_SENT` requests
 * of the volume are with the unit, which bounds what one publication has
 * to apply, or while another missing page is asked for at the same gap,
 * since the unit could deliver the two in either order. One that can no
 * longer be sent goes back to `waiting`; one stopped by a change made at
 * the same time stays queued for the next pass.
 *
 * A send whose note would take the delivery's notes over what a set may
 * hold is refused with `notes_too_long`, and one whose note is longer
 * than a rejection's together with what the opening's rejection already
 * says with `opening_notes_too_long`, since a note cut short would lose
 * part of what was asked. A queued one goes back to `waiting`, and the
 * next is sent.
 *
 * A send reads the published page list, the other requests sent on the
 * opening and the delivery's decisions, and its batch goes through only
 * while the volume's pages, its publication and the revision of its
 * decisions are the ones read, and a withdrawal the same: two admins
 * acting on one opening at the same moment cannot lose each other's
 * rejection. Either tries once more from a fresh read, then answers
 * `changed`. A missing page is refused with `changed` at once when the
 * volume's pages have changed since its gap was chosen, since the gap's
 * number names another place in them. A queued one is sent with the gap
 * and the entry it was queued with, as publications have moved them, and
 * with the entry's range as it was when chosen (`SeenRange`).
 *
 * `withdrawRetakeRequest` closes a request. One sent and not yet fetched
 * by the unit is also taken back: a missing-opening request is deleted,
 * a rejection becomes the decision it replaced (or a rejection for the
 * other request on that opening), and the volume is published again when
 * nothing else was sent. The first request on an opening keeps the
 * decision it replaces (`capture_qc_prior_decisions`), and the last one
 * withdrawn writes it back with its note, its person and its time. What
 * is kept belongs to that one period: it is removed when it is written
 * back, when another delivery replaces the one it is of, and when capture
 * QC decides or clears the opening again, and a first request on an
 * opening without a decision leaves none. A withdrawal is refused, with
 * nothing written, when the note written back takes the delivery's notes
 * over what a set may hold (`notes_too_long`), or the notes of the
 * requests left on the opening are too long for one rejection
 * (`opening_notes_too_long`). An
 * opening that had none is approved rather than left undecided, since an
 * undecided opening would put a published delivery up for capture QC
 * again. Once the unit has fetched the request only
 * the request closes, and stays at stage `sent` on the delivery it was
 * sent on: the handover that answers it is reviewed as any other. Until
 * that handover comes the request still asks for its opening, so a
 * withdrawal of another request on it leaves the rejection, and it keeps
 * its place among the `MAX_SENT`, and one for a missing page its gap. One
 * taken back keeps none of what was sent.
 *
 * A rejection becomes an approval only when the requests wrote it. The
 * batch of a send, or of a withdrawal that rewrites the decision, gives
 * the decision and the request the same time from the database and the
 * same person, so a decision that has the time and the person of a
 * request on its opening is the requests' own. One saved by anyone else
 * since, even with the same values, is a reviewer's: a withdrawal leaves
 * it, and the volume stays reopened for it. A send on an opening a
 * reviewer has rejected adds to that rejection: the sides are joined,
 * the reviewer's reason, problem and note stay first, and what the
 * request says follows, with its reason when it is another one; the
 * reason and the note are each left out when the rejection already has
 * them. A
 * rejection has one reason, so one written for requests with different
 * reasons has the reason `other` and names them all in its note. The decision keeps the reviewer's name and time,
 * so it is still theirs when the request is withdrawn.
 *
 * Whether the unit has read a request is told by comparing the time it
 * was sent with the time of the unit's last fetch. The database takes
 * both in the batches that write them (`databaseNowSql`), so they are in
 * the order of the writes.
 *
 * `placeInsertedPages` answers a request at stage `needs_entry`, whose
 * pages are in the volume and outside any entry: it extends the entry
 * chosen over them, raises the volume's `pages_revision`, copies the page
 * text of the entry's description again, moves what open queries cite on
 * that description, queues the rebuild of the volume's description
 * manifests and marks the request met. Pages that came at more than one
 * place are placed one run at a time, in page order, those with no entry
 * beside them passed over: the request stays at `needs_entry` with the
 * pages still to be placed. The dialog names the `pages_revision` it was
 * opened on, which each placement raises, and the first and last page of
 * the run it showed, which an edit of the outline can change, so a
 * choice made for one run is never applied to another.
 *
 * @version v0.12.0
 */
import { sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import type { Tenant, User } from "../../context";
import { composeBatchGuard, isBatchGuardError } from "../batch-guard.server";
import enCapture from "../../locales/en/capture";
import esCapture from "../../locales/es/capture";
import { withoutFragment } from "../iiif.server";
import { countInvocationQueries } from "../invocation-queries.server";
import { entryRangeStatements, evidenceStatements, isPageChangeStale, pageTextStatements } from "../pages/apply.server";
import { outlineSql, type OutlineRow } from "../pages/entry-ends.server";
import { entriesAtGap, gapEntriesOf, placeableRunOf, seenRangeOf } from "../pages/entry-gap.server";
import { extendOver } from "../pages/entry-moves";
import { readPublishedPages, type PublishedPage } from "../pages/published-pages.server";
import { rawBatchItem } from "../pipeline/callback.server";
import { captureOutcomeOf, type QcProblem } from "../qc-problems";
import { CAPTURE_QC_REASONS, type CaptureQcReason, type CaptureQcSide } from "../validation/enums";
import { MAX_NOTE_CHARS, readStoredRecords } from "./link.server";
import {
  buildDecisionStatements,
  databaseNowSql,
  MISSING_PAGES_MINOR,
  openingsOf,
  payloadChunks,
  qcAuditDetails,
  readHoldingQcTask,
  refusedByNotesCap,
  UNNAMED_REVIEWER,
  type CaptureQcDeps,
  type PlannedDecision,
  type PlannedRequest,
} from "./qc.server";
import { ranSinceOpenSql, reopenStatements, undoReopenStatements } from "./reopen.server";
import { retakeKindOf } from "./retake-kind";

export { entriesAtGap };

/** Who acts: `tenantId` is their home workspace, for the audit row. */
export type RetakeActor = Pick<User, "id" | "name" | "email" | "tenantId"> & { impersonationSessionId?: string | null };

export type RetakeRefusal =
  | "not_found"
  | "already_sent"
  | "not_retakable"
  | "not_processed"
  | "cataloguing_volume_differs"
  | "no_scanner"
  | "scanner_too_old"
  | "gap_required"
  | "gap_not_between_openings"
  | "entry_not_at_gap"
  | "run_open"
  | "notes_too_long"
  | "opening_notes_too_long"
  | "changed";

export type RetakeOutcome = { ok: true } | { ok: false; reason: RetakeRefusal };

/** The most requests of one volume that are with the unit at a time. */
export const MAX_SENT = 40;

const no = (reason: RetakeRefusal) => ({ ok: false as const, reason });

/** The contract's reason for a replacement. */
export function reasonOf(problem: QcProblem): CaptureQcReason {
  const outcome = captureOutcomeOf(problem);
  return outcome.kind === "reject" ? outcome.reason : "other";
}

interface RequestRow {
  id: string;
  volume_id: string;
  position: number;
  problem: QcProblem;
  note: string | null;
  stage: "waiting" | "queued" | "sent" | "needs_entry";
  gap_after: number | null;
  entry_id: string | null;
  entry_seen: string | null;
  sent_at: number | null;
  sent_by: string | null;
  sent_delivery_id: string | null;
  sent_record_id: number | null;
  sent_request_id: string | null;
  inserted_page_ids: string | null;
  /** The volume's `pages_revision`, which the page's position is of. */
  revision: number;
}

async function readRequest(deps: CaptureQcDeps, tenantId: string, requestId: string): Promise<RequestRow | undefined> {
  return deps.db.get<RequestRow>(sql`SELECT r.id, r.volume_id, p.position, r.problem, r.note, r.stage, r.gap_after, r.entry_id, r.entry_seen,
      r.sent_at, r.sent_by, r.sent_delivery_id, r.sent_record_id, r.sent_request_id, r.inserted_page_ids, v.pages_revision AS revision
    FROM retake_requests r
    JOIN volumes v ON v.id = r.volume_id AND v.tenant_id = r.tenant_id
    JOIN volume_pages p ON p.id = r.page_id AND p.tenant_id = r.tenant_id
    WHERE r.tenant_id = ${tenantId} AND r.id = ${requestId} AND r.state = 'open'`);
}

/** The volume behind a cataloguing volume, with its current delivery. */
interface Processed {
  id: string;
  /** Nothing has come of the last publication: published, or reopened with no delivery and no run since. */
  idle: number;
  delivery_id: string | null;
  route: string | null;
  contract_minor: number | null;
  openings: number | null;
  /** The revision of the delivery's decisions; 0 when it has none. */
  set_revision: number;
  publication_id: string | null;
  /** The manifest last published, and the one the cataloguing volume was made from. */
  canonical_url: string | null;
  manifest_url: string;
}

/** On a `pipeline_volumes` row: the volume takes a request on its current delivery (module header). */
function idleSql(tenantId: string | SQL): SQL {
  return sql`(pipeline_volumes.state = 'published' OR (pipeline_volumes.state = 'received' AND pipeline_volumes.reopened_at IS NOT NULL
      AND COALESCE(pipeline_volumes.reopened_from, 'published') = 'published'
      AND NOT ${ranSinceOpenSql(tenantId, sql.raw("pipeline_volumes.id"))}
      AND NOT EXISTS (SELECT 1 FROM capture_deliveries nd WHERE nd.tenant_id = ${tenantId} AND nd.pipeline_volume_id = pipeline_volumes.id
        AND nd.state = 'registered' AND nd.received_at >= pipeline_volumes.reopened_at)))`;
}

/** The volume's published page list and its pipeline volume; null unless it can take a retake. */
async function readProcessed(
  deps: CaptureQcDeps,
  tenantId: string,
  volumeId: string,
): Promise<{ volume: Processed; pages: PublishedPage[] } | null> {
  const volume = await deps.db.get<Processed>(sql`SELECT pipeline_volumes.id, ${idleSql(tenantId)} AS idle,
      d.id AS delivery_id, d.route, d.contract_minor, d.openings,
      COALESCE((SELECT s.revision FROM capture_qc_sets s WHERE s.tenant_id = d.tenant_id AND s.delivery_id = d.id), 0) AS set_revision,
      b.id AS publication_id, b.canonical_url, v.manifest_url
    FROM volumes v
    JOIN pipeline_volumes ON pipeline_volumes.tenant_id = v.tenant_id AND pipeline_volumes.description_id = v.description_id
    LEFT JOIN capture_deliveries d ON d.tenant_id = v.tenant_id AND d.pipeline_volume_id = pipeline_volumes.id AND d.state = 'registered'
    LEFT JOIN pipeline_publications b ON b.tenant_id = v.tenant_id AND b.pipeline_volume_id = pipeline_volumes.id
      AND b.status = 'published' AND b.superseded_at IS NULL
    WHERE v.tenant_id = ${tenantId} AND v.id = ${volumeId}`);
  if (!volume?.delivery_id) return null;
  const pages = await readPublishedPages(deps.db, tenantId, volume.id);
  const count = await deps.db.get<{ n: number }>(
    sql`SELECT COUNT(*) AS n FROM volume_pages WHERE tenant_id = ${tenantId} AND volume_id = ${volumeId}`,
  );
  if (pages.length === 0 || pages.length !== Number(count?.n ?? 0)) return null;
  return { volume, pages };
}

export const nameOf = (user: Pick<User, "name">) => Array.from(user.name?.trim() || UNNAMED_REVIEWER).slice(0, 256).join("");
const noteOf = (text: string) => Array.from(text.trim()).slice(0, MAX_NOTE_CHARS).join("");
const batchOf = (deps: CaptureQcDeps, statements: BatchItem<"sqlite">[]) =>
  deps.db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);

/** The rotations of a delivery's openings by record id, which a new decision on one keeps. */
export async function rotationsByRecord(deps: CaptureQcDeps, tenantId: string, deliveryId: string): Promise<Map<number, PlannedDecision["rotations"]>> {
  const rows = await deps.db.all<{ record: number; capture_id: string; role: string; quarter_turns: number }>(
    sql`SELECT captua_record_id AS record, capture_id, role, quarter_turns FROM capture_qc_rotations
      WHERE tenant_id = ${tenantId} AND delivery_id = ${deliveryId}`,
  );
  const out = new Map<number, PlannedDecision["rotations"]>();
  for (const r of rows) out.set(Number(r.record), [...(out.get(Number(r.record)) ?? []), { captureId: r.capture_id, role: r.role, quarterTurns: Number(r.quarter_turns) }]);
  return out;
}

/** The rotations of one opening of a delivery. */
export const rotationsOf = async (deps: CaptureQcDeps, tenantId: string, deliveryId: string, recordId: number) =>
  (await rotationsByRecord(deps, tenantId, deliveryId)).get(recordId) ?? [];

/** What one request asks of its opening. */
interface Ask {
  reason: CaptureQcReason;
  side: "left" | "right" | null;
  note: string | null;
}

/** Whether every decision's note is short enough to be sent (`MAX_NOTE_CHARS`); notes joined on one opening may not be. */
export const notesFit = (decisions: PlannedDecision[]) => decisions.every((d) => Array.from(d.note ?? "").length <= MAX_NOTE_CHARS);

/** The reasons a note has to name; `other` says nothing its own note does not. */
const named = (reasons: Iterable<CaptureQcReason>) => [...new Set(reasons)].filter((r) => r !== "other").join(", ");

/**
 * One rejection for every request sent on an opening. Its note is every
 * request's, uncut (`notesFit`), after their reasons when these differ.
 */
export function rejectionOf(recordId: number, asks: Ask[], rotations: PlannedDecision["rotations"]): PlannedDecision {
  const sides = new Set(asks.map((a) => a.side));
  const side: CaptureQcSide | null = sides.has(null) ? null : sides.size > 1 ? "both" : asks[0].side;
  const reasons = new Set(asks.map((a) => a.reason));
  const notes = [...new Set(asks.flatMap((a) => (a.note ? [a.note] : [])))];
  return {
    captuaRecordId: recordId,
    decision: "rejected",
    reason: reasons.size > 1 ? "other" : asks[0].reason,
    side,
    note: [...(reasons.size > 1 ? [named(reasons)] : []), ...notes].join("\n") || null,
    rotations,
  };
}

/**
 * What the other requests sent on the opening ask, for the side of each
 * one's page: those from page flags, and those a page check or the
 * volume's page made (`capture-requests.server.ts`). One withdrawn after the unit read it still asks: the unit
 * is bringing its retake back.
 */
async function otherAsks(
  deps: CaptureQcDeps,
  tenantId: string,
  request: Pick<RequestRow, "id" | "volume_id">,
  deliveryId: string,
  recordId: number,
  pages: PublishedPage[],
): Promise<Ask[]> {
  const sideAt = sideIn(pages);
  const rows = await deps.db.all<{ problem: QcProblem; note: string | null; position: number }>(
    sql`SELECT r.problem, r.note, p.position FROM retake_requests r JOIN volume_pages p ON p.id = r.page_id AND p.tenant_id = r.tenant_id
      WHERE r.tenant_id = ${tenantId} AND r.volume_id = ${request.volume_id} AND r.id <> ${request.id} AND r.state IN ('open', 'withdrawn')
        AND r.stage = 'sent' AND r.sent_delivery_id = ${deliveryId} AND r.sent_record_id = ${recordId} AND r.kind = 'replace'
      ORDER BY r.sent_at, r.id`,
  );
  const captures = await deps.db.all<{ reason: CaptureQcReason; note: string | null; role: string }>(
    sql`SELECT q.reason, q.note, q.role FROM pipeline_capture_requests q
      WHERE q.tenant_id = ${tenantId} AND q.delivery_id = ${deliveryId} AND q.captua_record_id = ${recordId}
        AND (q.state = 'open' OR (q.state = 'withdrawn' AND q.taken_back = 0))
      ORDER BY q.page_key`,
  );
  const pair = pages.filter((p) => p.recordId === recordId).length === 2;
  return [
    ...captures.map((q): Ask => ({ reason: q.reason, note: q.note, side: pair && (q.role === "left" || q.role === "right") ? q.role : null })),
    ...rows.map((r) => ({ reason: reasonOf(r.problem), note: r.note, side: sideAt(Number(r.position)) })),
  ];
}

/** An opening's decision on a delivery, as it stands. */
interface Standing {
  decision: string;
  reason: CaptureQcReason | null;
  side: CaptureQcSide | null;
  note: string | null;
  problem: string | null;
  decided_by: string;
  decided_by_name: string;
  decided_at: number;
  /** The last send or withdrawal on the opening wrote it, and nobody has saved one since (module header). */
  own: number;
}

/** The opening's decision, and whose it is; undefined when it has none. `pages` is the volume's published page list. */
async function readStanding(deps: CaptureQcDeps, tenantId: string, volumeId: string, deliveryId: string, recordId: number, pages: PublishedPage[]): Promise<Standing | undefined> {
  const positions = JSON.stringify(pages.flatMap((p, i) => (p.recordId === recordId ? [i + 1] : [])));
  return deps.db.get<Standing>(sql`SELECT x.decision, x.reason, x.side, x.note, x.problem, x.decided_by, x.decided_by_name, x.decided_at,
      EXISTS (SELECT 1 FROM retake_requests r JOIN volume_pages p ON p.id = r.page_id AND p.tenant_id = r.tenant_id
        WHERE r.tenant_id = ${tenantId} AND r.volume_id = ${volumeId} AND r.kind = 'replace'
          AND ((r.stage = 'sent' AND r.sent_delivery_id = x.delivery_id AND r.sent_record_id = x.captua_record_id
              AND r.sent_at = x.decided_at AND r.sent_by = x.decided_by)
            OR (r.stage = 'waiting' AND r.state = 'withdrawn' AND p.position IN (SELECT value FROM json_each(${positions}))
              AND r.closed_at = x.decided_at AND r.closed_by = x.decided_by)))
        OR EXISTS (SELECT 1 FROM pipeline_capture_requests q WHERE q.tenant_id = ${tenantId} AND q.delivery_id = x.delivery_id AND q.captua_record_id = x.captua_record_id
          AND ((q.requested_at = x.decided_at AND q.requested_by = x.decided_by) OR (q.closed_at = x.decided_at AND q.closed_by = x.decided_by))) AS own
    FROM capture_qc_decisions x WHERE x.tenant_id = ${tenantId} AND x.delivery_id = ${deliveryId} AND x.captua_record_id = ${recordId}`);
}

/**
 * Whether the decision of a `capture_qc_decisions` row aliased `x` was
 * written by the last send or withdrawal of a request on its opening,
 * from the pages of volume `volumeId` or from a page flag, and nobody has
 * saved one since: a request's own write gives the decision its time and
 * its person, and so does a withdrawal's. A page flag taken back keeps
 * nothing of its sending but its page.
 */
export const ownDecisionSql = (volumeId: string): SQL => sql`(EXISTS (SELECT 1 FROM pipeline_capture_requests oq WHERE oq.tenant_id = x.tenant_id
      AND oq.delivery_id = x.delivery_id AND oq.captua_record_id = x.captua_record_id
      AND ((oq.requested_at = x.decided_at AND oq.requested_by = x.decided_by) OR (oq.closed_at = x.decided_at AND oq.closed_by = x.decided_by)))
    OR EXISTS (SELECT 1 FROM retake_requests f WHERE f.tenant_id = x.tenant_id AND f.kind = 'replace' AND f.stage = 'sent' AND f.sent_delivery_id = x.delivery_id
      AND f.sent_record_id = x.captua_record_id AND f.sent_at = x.decided_at AND f.sent_by = x.decided_by)
    OR EXISTS (SELECT 1 FROM retake_requests f JOIN volume_pages p ON p.id = f.page_id AND p.tenant_id = f.tenant_id
      JOIN pipeline_published_pages l ON l.tenant_id = f.tenant_id AND l.pipeline_volume_id = ${volumeId} AND l.seq = p.position
      JOIN pipeline_publications b ON b.id = l.publication_id AND b.tenant_id = l.tenant_id AND b.status = 'published' AND b.superseded_at IS NULL
      WHERE f.tenant_id = x.tenant_id AND f.kind = 'replace' AND f.stage = 'waiting' AND f.state = 'withdrawn'
        AND f.closed_at = x.decided_at AND f.closed_by = x.decided_by AND l.captua_record_id = x.captua_record_id))`;

/**
 * Keeps the decisions the requests about to be written on these openings
 * replace; before those decisions are written. An opening nothing is
 * asked of yet first loses whatever was kept for it, so that one without
 * a decision keeps none.
 */
export function keepPriorStatements(deps: CaptureQcDeps, a: { tenantId: string; volumeId: string; deliveryId: string; records: number[] }): BatchItem<"sqlite">[] {
  return payloadChunks(a.records).flatMap((ids) => [
    rawBatchItem(
      deps.db,
      sql`DELETE FROM capture_qc_prior_decisions WHERE tenant_id = ${a.tenantId} AND delivery_id = ${a.deliveryId}
        AND captua_record_id IN (SELECT value FROM json_each(${ids}))
        AND NOT EXISTS (SELECT 1 FROM capture_qc_decisions x WHERE x.tenant_id = ${a.tenantId} AND x.delivery_id = ${a.deliveryId}
          AND x.captua_record_id = capture_qc_prior_decisions.captua_record_id AND ${ownDecisionSql(a.volumeId)})`,
    ),
    rawBatchItem(
      deps.db,
      sql`INSERT INTO capture_qc_prior_decisions (tenant_id, delivery_id, captua_record_id, decision, reason, side, note, problem, decided_by, decided_by_name, decided_at)
        SELECT x.tenant_id, x.delivery_id, x.captua_record_id, x.decision, x.reason, x.side, x.note, x.problem, x.decided_by, x.decided_by_name, x.decided_at
        FROM capture_qc_decisions x
        WHERE x.tenant_id = ${a.tenantId} AND x.delivery_id = ${a.deliveryId} AND x.captua_record_id IN (SELECT value FROM json_each(${ids}))
          AND NOT ${ownDecisionSql(a.volumeId)}`,
    ),
  ]);
}

/** The decision an opening goes back to once nothing is asked of it, and whose it is: null for an approval in place of one it never had. */
export async function priorDecision(
  deps: CaptureQcDeps,
  a: { tenantId: string; deliveryId: string; recordId: number; rotations: PlannedDecision["rotations"] },
): Promise<{ decision: PlannedDecision; reviewer: Omit<Standing, "own"> | null }> {
  const prior = await deps.db.get<Omit<Standing, "own">>(sql`SELECT decision, reason, side, note, problem, decided_by, decided_by_name, decided_at
    FROM capture_qc_prior_decisions WHERE tenant_id = ${a.tenantId} AND delivery_id = ${a.deliveryId} AND captua_record_id = ${a.recordId}`);
  const of = { captuaRecordId: a.recordId, rotations: a.rotations };
  return prior
    ? { decision: { ...of, decision: prior.decision as PlannedDecision["decision"], reason: prior.reason, side: prior.side, note: prior.note, problem: prior.problem }, reviewer: prior }
    : { decision: { ...of, decision: "approved", reason: null, side: null, note: null }, reviewer: null };
}

/** Whether a rejection already gives the reason, as its own or in a line of its note that names reasons (`named`). */
function givesReason(standing: Standing, reason: CaptureQcReason): boolean {
  if (reason === "other" || reason === standing.reason) return true;
  return (standing.note ?? "").split("\n").some((line) => {
    const parts = line.split(", ");
    return parts.includes(reason) && parts.every((p) => (CAPTURE_QC_REASONS as readonly string[]).includes(p));
  });
}

/**
 * A reviewer's rejection with one request more: its reason, problem and
 * note come first, and only what it does not say yet is added.
 */
function addedTo(standing: Standing, recordId: number, ask: Ask, rotations: PlannedDecision["rotations"]): PlannedDecision {
  const added = [
    givesReason(standing, ask.reason) ? null : named([ask.reason]),
    `\n${standing.note ?? ""}\n`.includes(`\n${ask.note}\n`) ? null : ask.note,
  ];
  return {
    captuaRecordId: recordId,
    decision: "rejected",
    reason: standing.reason,
    problem: standing.problem,
    side: standing.side === null || ask.side === null ? null : standing.side === ask.side ? ask.side : "both",
    note: [standing.note, ...added].filter(Boolean).join("\n") || null,
    rotations,
  };
}

/** Gives the decision just written the database's time, or, for one that stays a reviewer's, that reviewer's name and time. */
export const stampSql = (tenantId: string, deliveryId: string, recordId: number, reviewer: Pick<Standing, "decided_by" | "decided_by_name" | "decided_at"> | null) =>
  sql`UPDATE capture_qc_decisions SET ${
    reviewer === null
      ? sql`decided_at = ${databaseNowSql}`
      : sql`decided_by = ${reviewer.decided_by}, decided_by_name = ${reviewer.decided_by_name}, decided_at = ${reviewer.decided_at}`
  } WHERE tenant_id = ${tenantId} AND delivery_id = ${deliveryId} AND captua_record_id = ${recordId}`;

/** The time of the opening's decision, for the request whose send or withdrawal wrote it. */
export const decidedAtSql = (tenantId: string, deliveryId: string, recordId: number) =>
  sql`(SELECT decided_at FROM capture_qc_decisions WHERE tenant_id = ${tenantId} AND delivery_id = ${deliveryId} AND captua_record_id = ${recordId})`;

/** The side a page is of its opening; null when the opening has one image. */
function sideIn(pages: PublishedPage[]): (position: number) => Ask["side"] {
  return (position) => {
    const page = pages[position - 1];
    if (!page || pages.filter((p) => p.recordId === page.recordId).length !== 2) return null;
    return page.role === "left" || page.role === "right" ? page.role : null;
  };
}

/** The stage-`sent` state a statement must find the request in, and the fetches that would carry it. */
export const fetchedSinceSql = (tenantId: string, deliveryId: string, sentAt: number) =>
  sql`EXISTS (SELECT 1 FROM capture_qc_fetches f WHERE f.tenant_id = ${tenantId} AND f.delivery_id = ${deliveryId}
    AND f.last_fetched_at >= ${sentAt})`;

const SEND_CLOSED = "retake_send_closed";
const REQUEST_CHANGED = "retake_request_changed";
/** What the write was worked out from has changed: it is worked out again. */
const READ_STALE = "retake_read_stale";
const TAKE_BACK_CLOSED = "retake_take_back_closed";

export interface SendRetake {
  requestId: string;
  /** For a missing page: the page position it follows. */
  gapAfter?: number | null;
  /** For a missing page: the volume's `pages_revision` when the gap was chosen. */
  pagesRevision?: number | null;
  /** For a missing page: the entry it joins. */
  entryId?: string | null;
  /** The note for a request that has none. */
  note?: string | null;
  /** The language of the note Fisqua writes for a missing page when `note` is not given. */
  locale?: "en" | "es";
}

/** What the unit is told of a missing page when the request has no note. */
const missingNote = (gapAfter: number, locale: "en" | "es") =>
  (locale === "es" ? esCapture : enCapture).retakes.note_missing.replace("{{n}}", String(gapAfter));

/** The guard that the volume's pages and its publication are the ones read. */
const pagesGuard = (deps: CaptureQcDeps, t: string, request: RequestRow, volume: Processed) =>
  composeBatchGuard(
    deps.db,
    sql`EXISTS (SELECT 1 FROM volumes w WHERE w.tenant_id = ${t} AND w.id = ${request.volume_id} AND w.pages_revision = ${request.revision})
      AND EXISTS (SELECT 1 FROM pipeline_publications b WHERE b.tenant_id = ${t} AND b.id = ${volume.publication_id}
        AND b.status = 'published' AND b.superseded_at IS NULL)`,
    READ_STALE,
  );

/**
 * Whether one more request of the volume can be sent: fewer than
 * `MAX_SENT` are with the unit, and for a missing page none at the same
 * gap. A request withdrawn after the unit read it counts for both while
 * the unit's next handover is still to come. The
 * volume and the gap may be columns.
 */
const roomSql = (tenantId: string | SQL, volumeId: string | SQL, gapAfter: number | null | SQL) => {
  const withUnit = sql`FROM retake_requests o WHERE o.tenant_id = ${tenantId} AND o.volume_id = ${volumeId} AND o.stage = 'sent'
    AND (o.state = 'open' OR (o.state = 'withdrawn' AND EXISTS (SELECT 1 FROM capture_deliveries od
      WHERE od.tenant_id = ${tenantId} AND od.id = o.sent_delivery_id AND od.state = 'registered')))`;
  return sql`((SELECT COUNT(*) ${withUnit}) < ${MAX_SENT}
    AND NOT EXISTS (SELECT 1 ${withUnit} AND o.kind = 'insert' AND o.gap_after = ${gapAfter}))`;
};

type SendResult = { ok: true; stage: "sent" | "queued" } | { ok: false; reason: RetakeRefusal; stale?: boolean };

/** Sends the request to the unit, or queues it while it has to wait (module header). */
export async function sendRetakeRequest(
  deps: CaptureQcDeps,
  tenant: Pick<Tenant, "id">,
  user: RetakeActor,
  args: SendRetake,
): Promise<RetakeOutcome> {
  const out = await sendFrom(deps, tenant, user, args, "waiting");
  return out.ok ? { ok: true } : no(out.reason);
}

/**
 * Sends a request that is at stage `from`, trying once more when what it
 * read has changed. A gap is the number of a page, so a missing page is
 * not tried again on a number given for the pages of another revision:
 * one chosen in the dialog is refused, and one queued is read again with
 * the gap the publication moved it to.
 */
async function sendFrom(deps: CaptureQcDeps, tenant: Pick<Tenant, "id">, user: RetakeActor, args: SendRetake, from: "waiting" | "queued"): Promise<SendResult> {
  let chosenOn = args.pagesRevision ?? null;
  for (let again = false; ; again = true) {
    const request = await readRequest(deps, tenant.id, args.requestId);
    if (!request) return no("not_found");
    if (request.stage !== from) return no("already_sent");
    const revision = Number(request.revision);
    if (from === "waiting" && retakeKindOf(request.problem) === "insert") {
      if (chosenOn !== null && chosenOn !== revision) return no("changed");
      chosenOn = revision;
    }
    const out = await trySend(deps, tenant, user, args, request, from);
    // A refusal can come of a request read before a publication and pages read after it.
    const stale = !out.ok && (out.stale || (await pagesRevisionOf(deps, tenant.id, request.volume_id)) !== revision);
    if (!stale) return out;
    if (again) return no("changed");
  }
}

const pagesRevisionOf = async (deps: CaptureQcDeps, tenantId: string, volumeId: string) =>
  Number((await deps.db.get<{ n: number }>(sql`SELECT pages_revision AS n FROM volumes WHERE tenant_id = ${tenantId} AND id = ${volumeId}`))?.n);

async function trySend(
  deps: CaptureQcDeps,
  tenant: Pick<Tenant, "id">,
  user: RetakeActor,
  args: SendRetake,
  request: RequestRow,
  fromStage: "waiting" | "queued",
): Promise<SendResult> {
  const { db } = deps;
  const t = tenant.id;
  const kind = retakeKindOf(request.problem);
  if (kind === null) return no("not_retakable");
  const found = await readProcessed(deps, t, request.volume_id);
  if (!found) return no("not_processed");
  const { volume, pages } = found;
  const deliveryId = volume.delivery_id as string;
  if (volume.route !== "link") return no("no_scanner");
  // The pages are of a publication made after the volume was read.
  if (volume.canonical_url === null) return { ok: false, reason: "changed", stale: true };
  if (withoutFragment(volume.manifest_url) !== withoutFragment(volume.canonical_url)) return no("cataloguing_volume_differs");

  // What is asked for: the opening, and for a missing page its gap and entry.
  let record: number;
  let gapAfter: number | null = null;
  let entryId: string | null = null;
  // The range the person chose the entry with; publication compares it, so an edit made while the request waited is told.
  let seen: string | null = null;
  if (kind === "insert") {
    // A queued request keeps its own gap and entry, read with the revision its pages are of.
    const chosen = fromStage === "queued" ? { gapAfter: request.gap_after, entryId: request.entry_id } : args;
    if (chosen.gapAfter === undefined || chosen.gapAfter === null) return no("gap_required");
    gapAfter = Number(chosen.gapAfter);
    const before = pages[gapAfter - 1];
    if (!Number.isInteger(gapAfter) || !before || pages[gapAfter]?.recordId === before.recordId) return no("gap_not_between_openings");
    if (volume.contract_minor === null || Number(volume.contract_minor) < MISSING_PAGES_MINOR) return no("scanner_too_old");
    const outline = await db.all<OutlineRow>(outlineSql(t, request.volume_id));
    const at = gapEntriesOf(outline, gapAfter);
    entryId = at.find((e) => e.id === chosen.entryId)?.id ?? null;
    if (entryId === null && (at.length > 0 || chosen.entryId)) return no("entry_not_at_gap");
    seen = fromStage === "queued" ? request.entry_seen : entryId && JSON.stringify(seenRangeOf(outline, entryId, pages.length));
    record = before.recordId;
  } else {
    const page = pages[request.position - 1];
    if (!page) return no("not_processed");
    record = page.recordId;
  }

  const reason = kind === "replace" ? reasonOf(request.problem) : null;
  const given = args.note?.trim() ? noteOf(args.note) : null;
  const note =
    (request.note?.trim() ? noteOf(request.note) : null) ??
    given ??
    (gapAfter !== null ? missingNote(gapAfter, args.locale ?? "en") : reason === "other" ? `New image needed: ${request.problem}` : null);

  const now = deps.now();
  /** The request's own fields, only while it is still at the stage read; then the guard that it was. */
  const mark = (stage: "queued" | "sent", sent: { requestId: string | null; at: SQL | null }): BatchItem<"sqlite">[] => [
    rawBatchItem(
      db,
      sql`UPDATE retake_requests SET kind = ${kind}, gap_after = ${gapAfter}, entry_id = ${entryId}, entry_seen = ${seen},
          note = COALESCE(note, ${kind === "replace" ? note : null}), sent_by = ${user.id}, stage = ${stage},
          sent_at = ${sent.at}, sent_delivery_id = ${stage === "sent" ? deliveryId : null},
          sent_record_id = ${stage === "sent" ? record : null}, sent_request_id = ${sent.requestId}
        WHERE tenant_id = ${t} AND id = ${request.id} AND state = 'open' AND stage = ${fromStage}`,
    ),
    composeBatchGuard(db, sql`changes() = 1`, REQUEST_CHANGED),
  ];

  const stopped = (err: unknown): SendResult => {
    if (isBatchGuardError(err, READ_STALE)) return { ok: false, reason: "changed", stale: true };
    if (isBatchGuardError(err, SEND_CLOSED)) return no("run_open");
    if (isBatchGuardError(err, REQUEST_CHANGED)) return no("changed");
    if (refusedByNotesCap(err)) return no("notes_too_long");
    throw err;
  };

  const room = await db.get<{ n: number }>(sql`SELECT ${roomSql(t, request.volume_id, gapAfter)} AS n`);
  if (Number(volume.idle) !== 1 || Number(room?.n) !== 1) {
    if (fromStage === "queued") return { ok: true, stage: "queued" };
    try {
      await batchOf(deps, [pagesGuard(deps, t, request, volume), ...mark("queued", { requestId: null, at: null })]);
      return { ok: true, stage: "queued" };
    } catch (err) {
      return stopped(err);
    }
  }

  if (await readHoldingQcTask(db, t, deliveryId)) return no("changed");
  const stored = await db.get<{ records: string | null }>(sql`SELECT records FROM capture_deliveries WHERE tenant_id = ${t} AND id = ${deliveryId}`);
  if (!openingsOf(await readStoredRecords(stored?.records ?? null)).has(record)) return no("changed");

  const decisions: PlannedDecision[] = [];
  // A rejection that is not the requests' own, which the request is added to.
  let reviewer: Standing | null = null;
  const requests: PlannedRequest[] = [];
  if (kind === "insert") {
    requests.push({ id: deps.newId(), afterRecordId: record, count: null, expected: null, note: note as string });
  } else {
    const ask: Ask = { reason: reason as CaptureQcReason, note, side: sideIn(pages)(request.position) };
    const rotations = await rotationsOf(deps, t, deliveryId, record);
    const standing = await readStanding(deps, t, request.volume_id, deliveryId, record, pages);
    if (standing?.decision === "rejected" && Number(standing.own) !== 1) {
      reviewer = standing;
      decisions.push(addedTo(standing, record, ask, rotations));
    } else {
      decisions.push(rejectionOf(record, [...(await otherAsks(deps, t, request, deliveryId, record, pages)), ask], rotations));
    }
  }
  if (!notesFit(decisions)) return no("opening_notes_too_long");
  const writeId = deps.newId();
  const statements: BatchItem<"sqlite">[] = [
    composeBatchGuard(
      db,
      sql`EXISTS (SELECT 1 FROM pipeline_volumes WHERE pipeline_volumes.tenant_id = ${t} AND pipeline_volumes.id = ${volume.id} AND ${idleSql(t)})`,
      SEND_CLOSED,
    ),
    pagesGuard(deps, t, request, volume),
    composeBatchGuard(db, sql`${roomSql(t, request.volume_id, gapAfter)} AND ${setRevisionSql(t, deliveryId, Number(volume.set_revision))}`, READ_STALE),
    ...reopenStatements(db, { tenantId: t, volumeId: volume.id, now }),
    ...(kind === "replace" && reviewer === null ? keepPriorStatements(deps, { tenantId: t, volumeId: volume.id, deliveryId, records: [record] }) : []),
    ...buildDecisionStatements(db, {
      tenantId: t,
      volumeId: volume.id,
      deliveryId,
      openingCount: Number(volume.openings),
      decisions,
      requests,
      keepsPrior: kind === "replace" && reviewer === null,
      userId: user.id,
      userName: nameOf(user),
      decisionsId: deps.newId(),
      writeId,
      now,
      audit: {
        id: deps.newId(),
        actorUserId: user.id,
        actorEmail: user.email,
        actorTenantId: user.tenantId,
        impersonationSessionId: user.impersonationSessionId ?? null,
        details: qcAuditDetails(deliveryId, decisions),
      },
    }),
    composeBatchGuard(db, setWrittenSql(t, deliveryId, writeId), SEND_CLOSED),
    ...(kind === "replace" ? [rawBatchItem(db, stampSql(t, deliveryId, record, reviewer))] : []),
    ...mark("sent", { requestId: requests[0]?.id ?? null, at: kind === "replace" && reviewer === null ? decidedAtSql(t, deliveryId, record) : databaseNowSql }),
  ];
  try {
    await batchOf(deps, statements);
    return { ok: true, stage: "sent" };
  } catch (err) {
    return stopped(err);
  }
}

/** The delivery's decisions are at the revision read (0: it has none). */
export const setRevisionSql = (tenantId: string, deliveryId: string, revision: number) =>
  sql`COALESCE((SELECT r.revision FROM capture_qc_sets r WHERE r.tenant_id = ${tenantId} AND r.delivery_id = ${deliveryId}), 0) = ${revision}`;

/** The delivery's set carries the write's id: every statement of the decisions batch passed its guard. */
export const setWrittenSql = (tenantId: string, deliveryId: string, writeId: string) =>
  sql`EXISTS (SELECT 1 FROM capture_qc_sets w WHERE w.tenant_id = ${tenantId} AND w.delivery_id = ${deliveryId} AND w.write_id = ${writeId})`;

/** The D1 queries one queued send is started with: two tries of its reads and its batch. */
const QUERIES_PER_SEND = 80;

/**
 * Sends the requests queued on a cataloguing volume that can go to the
 * unit now, each as the person who queued it (module header), while
 * `remaining` gives enough queries for one more.
 */
export async function sendQueuedRequests(
  deps: CaptureQcDeps,
  tenantId: string,
  volumeId: string,
  remaining: () => number = () => Infinity,
): Promise<{ sent: number; returned: number }> {
  const { db } = deps;
  const queued = await db.all<{ id: string; user_id: string; name: string | null; email: string; user_tenant: string; locale: "en" | "es" | null }>(
    sql`SELECT r.id, u.id AS user_id, u.name, u.email, u.tenant_id AS user_tenant, u.locale
      FROM retake_requests r JOIN users u ON u.id = r.sent_by
      WHERE r.tenant_id = ${tenantId} AND r.volume_id = ${volumeId} AND r.state = 'open' AND r.stage = 'queued'
        AND ${roomSql(tenantId, volumeId, sql.raw("r.gap_after"))}
      ORDER BY r.requested_at, r.id`,
  );
  const done = { sent: 0, returned: 0 };
  for (const q of queued) {
    if (remaining() < QUERIES_PER_SEND) break;
    const out = await sendFrom(
      deps,
      { id: tenantId },
      { id: q.user_id, name: q.name, email: q.email, tenantId: q.user_tenant },
      // Fisqua's own fallback language, for a person who has chosen none.
      { requestId: q.id, locale: q.locale ?? "es" },
      "queued",
    );
    if (out.ok) {
      if (out.stage === "sent") done.sent += 1;
    } else if (out.reason !== "changed" && out.reason !== "run_open") {
      await db.run(sql`UPDATE retake_requests SET stage = 'waiting' WHERE tenant_id = ${tenantId} AND id = ${q.id} AND state = 'open' AND stage = 'queued'`);
      done.returned += 1;
    }
  }
  return done;
}

/**
 * Sends the requests that wait on volumes able to take them: published,
 * or reopened with nothing delivered or run since. The publish request
 * does it for its own volume and the sweep for every workspace, `limit`
 * volumes and `budget` D1 queries at most; what is left stays queued for
 * the next pass. A volume whose send fails is logged by the error's name
 * and does not stop the next.
 */
export async function sendDueRequests(
  deps: CaptureQcDeps,
  args: { limit: number; budget: number; pipelineVolumeId?: string },
): Promise<{ sent: number; returned: number }> {
  const counter = countInvocationQueries((deps.db as unknown as { $client: D1Database }).$client);
  const counted: CaptureQcDeps = { ...deps, db: drizzle(counter.d1) as CaptureQcDeps["db"] };
  const remaining = () => args.budget - counter.used();
  const due = await counted.db.all<{ tenant_id: string; volume_id: string }>(sql`SELECT DISTINCT r.tenant_id, r.volume_id
    FROM retake_requests r
    JOIN volumes v ON v.id = r.volume_id AND v.tenant_id = r.tenant_id
    JOIN pipeline_volumes ON pipeline_volumes.tenant_id = r.tenant_id AND pipeline_volumes.description_id = v.description_id
    WHERE r.state = 'open' AND r.stage = 'queued' AND ${idleSql(sql.raw("pipeline_volumes.tenant_id"))}
      AND ${roomSql(sql.raw("r.tenant_id"), sql.raw("r.volume_id"), sql.raw("r.gap_after"))}
      AND COALESCE(${args.pipelineVolumeId ?? null}, pipeline_volumes.id) = pipeline_volumes.id
    ORDER BY r.tenant_id, r.volume_id LIMIT ${args.limit}`);
  const out = { sent: 0, returned: 0 };
  for (const d of due) {
    if (remaining() < QUERIES_PER_SEND) break;
    try {
      const done = await sendQueuedRequests(counted, d.tenant_id, d.volume_id, remaining);
      out.sent += done.sent;
      out.returned += done.returned;
    } catch (err) {
      console.error(`retake requests: a queued send failed: ${err instanceof Error ? err.name : "error"}`);
    }
  }
  return out;
}

/** Closes the request, and takes it back from the unit while the unit has not fetched it (module header). */
export async function withdrawRetakeRequest(
  deps: CaptureQcDeps,
  tenant: Pick<Tenant, "id">,
  user: RetakeActor,
  args: { requestId: string },
): Promise<RetakeOutcome> {
  const first = await tryWithdraw(deps, tenant, user, args);
  const out = !first.ok && first.stale ? await tryWithdraw(deps, tenant, user, args) : first;
  return out.ok ? { ok: true } : no(out.reason);
}

async function tryWithdraw(
  deps: CaptureQcDeps,
  tenant: Pick<Tenant, "id">,
  user: RetakeActor,
  args: { requestId: string },
): Promise<{ ok: true } | { ok: false; reason: RetakeRefusal; stale?: boolean }> {
  const { db } = deps;
  const t = tenant.id;
  const request = await readRequest(deps, t, args.requestId);
  if (!request) return no("not_found");
  const now = deps.now();
  /** One taken back was never with the unit, and keeps nothing of having been sent. */
  const close = (takenBack: boolean, at: SQL | number = now) => [
    rawBatchItem(
      db,
      sql`UPDATE retake_requests SET state = 'withdrawn', closed_at = ${at}, closed_by = ${user.id}
          ${takenBack ? sql`, stage = 'waiting', sent_at = NULL, sent_delivery_id = NULL, sent_record_id = NULL, sent_request_id = NULL` : sql``}
        WHERE tenant_id = ${t} AND id = ${request.id} AND state = 'open' AND stage = ${request.stage}`,
    ),
    composeBatchGuard(db, sql`changes() = 1`, REQUEST_CHANGED),
  ];

  try {
    if (request.stage === "sent") {
      const taken = await takeBackStatements(deps, t, user, request, now);
      if (taken === "opening_notes_too_long") return no(taken);
      if (taken) {
        try {
          await batchOf(deps, [...taken.statements, ...close(true, taken.at), ...undoReopenStatements(db, { tenantId: t, volumeId: taken.volumeId })]);
          return { ok: true };
        } catch (err) {
          // The unit fetched it, or a handover arrived, since the read.
          if (!isBatchGuardError(err, TAKE_BACK_CLOSED)) throw err;
        }
      }
    }
    await batchOf(deps, close(false));
    return { ok: true };
  } catch (err) {
    if (isBatchGuardError(err, READ_STALE)) return { ok: false, reason: "changed", stale: true };
    if (isBatchGuardError(err, REQUEST_CHANGED)) return no("changed");
    if (refusedByNotesCap(err)) return no("notes_too_long");
    throw err;
  }
}

/**
 * The statements that take a sent request back; null when the unit may
 * have it, or its delivery is no longer the current one, and
 * `opening_notes_too_long` when the notes of the requests left on the
 * opening do not fit in one rejection.
 */
async function takeBackStatements(
  deps: CaptureQcDeps,
  t: string,
  user: RetakeActor,
  request: RequestRow,
  now: number,
): Promise<{ statements: BatchItem<"sqlite">[]; volumeId: string; at?: SQL } | "opening_notes_too_long" | null> {
  const { db } = deps;
  const deliveryId = request.sent_delivery_id;
  const found = await readProcessed(deps, t, request.volume_id);
  if (!found || deliveryId === null || found.volume.delivery_id !== deliveryId || Number(found.volume.idle) !== 1) return null;
  const sentAt = Number(request.sent_at);
  const fetched = await db.get<{ n: number }>(sql`SELECT ${fetchedSinceSql(t, deliveryId, sentAt)} AS n`);
  if (Number(fetched?.n) === 1) return null;
  const volumeId = found.volume.id;
  const statements = [
    composeBatchGuard(
      db,
      sql`NOT ${fetchedSinceSql(t, deliveryId, sentAt)}
        AND EXISTS (SELECT 1 FROM pipeline_volumes WHERE pipeline_volumes.tenant_id = ${t} AND pipeline_volumes.id = ${volumeId} AND ${idleSql(t)})`,
      TAKE_BACK_CLOSED,
    ),
    pagesGuard(deps, t, request, found.volume),
    composeBatchGuard(db, setRevisionSql(t, deliveryId, Number(found.volume.set_revision)), READ_STALE),
  ];
  if (request.sent_request_id !== null) {
    statements.push(
      rawBatchItem(db, sql`DELETE FROM capture_qc_requests WHERE tenant_id = ${t} AND delivery_id = ${deliveryId} AND id = ${request.sent_request_id}`),
    );
    return { statements, volumeId };
  }
  const record = Number(request.sent_record_id);
  const standing = await readStanding(deps, t, request.volume_id, deliveryId, record, found.pages);
  // Closed at the time of this write, which no earlier decision has.
  if (Number(standing?.own) !== 1) return { statements, volumeId, at: databaseNowSql };
  const asks = await otherAsks(deps, t, request, deliveryId, record, found.pages);
  const rotations = await rotationsOf(deps, t, deliveryId, record);
  const { decision, reviewer } =
    asks.length > 0 ? { decision: rejectionOf(record, asks, rotations), reviewer: null } : await priorDecision(deps, { tenantId: t, deliveryId, recordId: record, rotations });
  if (!notesFit([decision])) return "opening_notes_too_long";
  const writeId = deps.newId();
  statements.push(
    ...buildDecisionStatements(db, {
      tenantId: t,
      volumeId,
      deliveryId,
      openingCount: Number(found.volume.openings),
      decisions: [decision],
      keepsPrior: asks.length > 0,
      userId: user.id,
      userName: nameOf(user),
      decisionsId: deps.newId(),
      writeId,
      now,
      audit: {
        id: deps.newId(),
        actorUserId: user.id,
        actorEmail: user.email,
        actorTenantId: user.tenantId,
        impersonationSessionId: user.impersonationSessionId ?? null,
        details: qcAuditDetails(deliveryId, [decision]),
      },
    }),
    composeBatchGuard(db, setWrittenSql(t, deliveryId, writeId), TAKE_BACK_CLOSED),
    rawBatchItem(db, stampSql(t, deliveryId, record, reviewer)),
  );
  // A decision given back to its person is not the withdrawal's.
  return { statements, volumeId, at: reviewer === null ? decidedAtSql(t, deliveryId, record) : databaseNowSql };
}

/** Gives the pages inserted for a request an entry (module header). */
export async function placeInsertedPages(
  deps: CaptureQcDeps,
  tenant: Pick<Tenant, "id">,
  user: Pick<User, "id">,
  args: { requestId: string; entryId: string; pagesRevision: number | null; from: number | null; through: number | null },
): Promise<RetakeOutcome> {
  const { db } = deps;
  const t = tenant.id;
  const request = await readRequest(deps, t, args.requestId);
  if (!request || request.stage !== "needs_entry" || request.inserted_page_ids === null) return no("not_found");
  if (args.pagesRevision !== request.revision) return no("changed");
  const v = request.volume_id;
  const inserted = new Set(JSON.parse(request.inserted_page_ids) as string[]);
  const volume = await db.get<{ page_count: number; description_id: string }>(sql`SELECT page_count, description_id FROM volumes WHERE tenant_id = ${t} AND id = ${v}`);
  const pages = await db.all<{ id: string; position: number; image_url: string }>(
    sql`SELECT id, position, image_url FROM volume_pages WHERE tenant_id = ${t} AND volume_id = ${v} ORDER BY position`,
  );
  const placed = pages.filter((p) => inserted.has(p.id));
  if (!volume || placed.length === 0) return no("changed");
  const before = await db.all<OutlineRow>(outlineSql(t, v));
  const run = placeableRunOf(before, placed.map((p) => Number(p.position)));
  // An edit of the outline can make another group the next one, with the pages where they were.
  if (!run || run.from !== args.from || run.to !== args.through) return no("changed");
  if (!run.entries.some((e) => e.id === args.entryId)) return no("entry_not_at_gap");
  const { from, to } = run;
  const rest = placed.filter((p) => Number(p.position) < from || Number(p.position) > to).map((p) => p.id);
  const after = extendOver(before, args.entryId, from, to, pages.length);
  if (!after) return no("entry_not_at_gap");
  const now = deps.now();
  const entries = entryRangeStatements(db, { tenantId: t, volumeId: v, before, after, now });
  try {
    await batchOf(deps, [
      composeBatchGuard(db, sql`EXISTS (SELECT 1 FROM volumes w WHERE w.tenant_id = ${t} AND w.id = ${v} AND w.pages_revision = ${request.revision})`, REQUEST_CHANGED),
      ...entries.guards,
      ...entries.statements,
      rawBatchItem(db, sql`UPDATE volumes SET pages_revision = pages_revision + 1, updated_at = ${now} WHERE tenant_id = ${t} AND id = ${v}`),
      rawBatchItem(
        db,
        sql`UPDATE volume_page_changes SET state = 'manifests', cursor = NULL, finished_at = NULL
          WHERE id = (SELECT c.id FROM volume_page_changes c WHERE c.tenant_id = ${t} AND c.volume_id = ${v} ORDER BY c.created_at DESC, c.id DESC LIMIT 1)`,
      ),
      rawBatchItem(
        db,
        sql`UPDATE retake_requests SET ${
          rest.length > 0
            ? sql`inserted_page_ids = ${JSON.stringify(rest)}`
            : sql`state = 'met', entry_id = ${args.entryId}, closed_at = ${now}, closed_by = ${user.id}`
        }
          WHERE tenant_id = ${t} AND id = ${request.id} AND state = 'open' AND stage = 'needs_entry' AND inserted_page_ids = ${request.inserted_page_ids}`,
      ),
      composeBatchGuard(db, sql`changes() = 1`, REQUEST_CHANGED),
      ...(await pageTextStatements(db, { tenantId: t, volumeId: v, descriptionId: volume.description_id, pageCount: Number(volume.page_count), now })),
      ...(await evidenceStatements(db, {
        tenantId: t,
        volumeId: v,
        images: new Map(pages.map((p) => [Number(p.position), p.image_url])),
        moved: new Map(pages.map((p) => [Number(p.position), { position: Number(p.position), imageUrl: p.image_url }])),
        before,
        after,
      })),
    ]);
    return { ok: true };
  } catch (err) {
    if (isBatchGuardError(err, REQUEST_CHANGED) || isPageChangeStale(err)) return no("changed");
    throw err;
  }
}

// @version v0.12.0
