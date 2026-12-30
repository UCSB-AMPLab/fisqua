/**
 * Capture — Reopening a Volume for a Retake
 *
 * This module deals with the one way a volume that has been processed
 * goes back to capture. A published volume takes no newer manifest, no capture
 * QC decision and no run, since each of them asks whether a run has ever
 * named the volume. When an admin sends a retake request, or registers a
 * retaken page with the command, the volume is reopened: its state goes
 * from `published` to `received` and `reopened_at` keeps when. From then
 * on only a run created after `reopened_at` counts as one that has named
 * it, so a new handover is accepted, reviewed and processed under the
 * rules of a first one, and the first new run closes the volume again.
 * Publishing clears `reopened_at`.
 *
 * A volume that has not been published goes back the same way, from
 * `prepared`, when its page check ends by asking for a new capture
 * (`capture-requests.server.ts`). `reopened_from` keeps the state the
 * volume was in, and `reopened_before` the `reopened_at` it had, since a
 * volume reopened after publication can be sent back again once it has
 * been processed. `reopened_pages` keeps the pages the volume was
 * processed with and their rotations.
 *
 *   - `ranSinceOpenSql(tenantId, volumeId)` is that question as an SQL
 *     condition: a run has named the volume since it was last opened to
 *     capture. For a volume never reopened, that is any run. Every rule
 *     that depends on whether a volume has run asks it.
 *   - `reopenStatements` reopens a published or prepared volume; on one
 *     in any other state it changes nothing.
 *   - `undoReopenStatements` gives a reopened volume back the state and
 *     the `reopened_at` it had, when an admin withdraws the last request before anything
 *     came of it: only while no delivery has been registered and no run
 *     created since, no other request sent on the volume's delivery is
 *     still at stage `sent`, no new capture asked for before publication
 *     is still open, no change sent on the published volume waits for a
 *     new run (`toProcessAgainSql`), and capture QC has asked for nothing else on
 *     it, neither a missing opening nor a retake of an opening. A volume
 *     goes back to `published` only if it has a publication standing,
 *     with the pages and the rotations that one was made from, where
 *     that list was kept, and to `prepared` only with those it was
 *     processed with and every opening approved or excluded: otherwise
 *     it stays with capture, to be processed again. A request withdrawn after the unit read
 *     it stays at that stage (`retake-requests.server.ts`), since the
 *     unit may still hand over a volume that answers it.
 *     A save of capture QC decisions (`settledBy`) does the same when it
 *     leaves nothing asked for on a volume that had been published: every
 *     opening approved or excluded, and no set read by the unit since the
 *     volume was reopened. Once the unit has read a rejection it may be
 *     bringing the retake, so the volume then stays with capture, and can
 *     also be processed again as it is.
 *   - `openingAskedSql` is a condition on a `capture_qc_sets` row: its
 *     volume is reopened and a missing opening has been asked for on the
 *     set's delivery. The status call then answers `retakes_requested`,
 *     since the decisions alone, all of them approvals, would answer
 *     `approved` for a volume that waits for the unit.
 *
 *   - `newCaptureDueSql` names the openings of a delivery whose new
 *     capture, asked for in a page check, is still to come from the unit.
 *
 * The page list, the tiles and the manifest of the earlier publication
 * stay in place while the volume is reopened.
 *
 * @version v0.12.0
 */
import { sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { publishedPagesSql, volumePagesSql } from "../pages/published-pages.server";
import { rawBatchItem } from "../pipeline/callback.server";

/** A run has named the volume since it was last opened to capture (module header). Either side may be a value or a column. */
export function ranSinceOpenSql(tenantId: string | SQL, volumeId: string | SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM pipeline_run_volumes orv
    JOIN pipeline_volumes opv ON opv.id = orv.pipeline_volume_id AND opv.tenant_id = ${tenantId}
    WHERE orv.tenant_id = ${tenantId} AND orv.pipeline_volume_id = ${volumeId}
      AND orv.created_at > COALESCE(opv.reopened_at, -1))`;
}

/** The `capture_qc_sets` row's volume is reopened and waits for a missing opening asked for on the set's delivery. */
export function openingAskedSql(): SQL<number> {
  return sql<number>`EXISTS (SELECT 1 FROM capture_qc_requests aq
    JOIN pipeline_volumes av ON av.tenant_id = aq.tenant_id AND av.id = capture_qc_sets.pipeline_volume_id
    WHERE aq.tenant_id = capture_qc_sets.tenant_id AND aq.delivery_id = capture_qc_sets.delivery_id
      AND aq.sent_at IS NOT NULL AND av.reopened_at IS NOT NULL)`;
}

/** A page list, each page with its rotation, as one value to compare; `[]` for an empty one. */
const pagesValueSql = (list: SQL): SQL =>
  sql`(SELECT json_group_array(json_array(tp.page_key, tp.quarter_turns)) FROM (SELECT * FROM (${list}) ORDER BY seq) tp)`;

/** The volume's pages as a run would take them. */
const takenPagesSql = (tenantId: string, volumeId: string): SQL => pagesValueSql(volumePagesSql(tenantId, volumeId));

/**
 * The openings of a delivery that a page check asked to have captured
 * again and the unit is still to bring, as `id` (module header): those of
 * the requests that are open while the delivery has the image they are
 * about, and of those withdrawn after the unit read them on this
 * delivery. `delivery` is the alias of a `capture_deliveries` row.
 */
export function newCaptureDueSql(delivery: string): SQL {
  const d = sql.raw(delivery);
  return sql`SELECT pr.captua_record_id AS id FROM pipeline_capture_requests pr
    WHERE ${d}.route = 'link' AND pr.tenant_id = ${d}.tenant_id AND pr.pipeline_volume_id = ${d}.pipeline_volume_id
      AND ((pr.state = 'open' AND EXISTS (SELECT 1 FROM capture_images pi WHERE pi.tenant_id = ${d}.tenant_id AND pi.delivery_id = ${d}.id
          AND pi.captua_record_id = pr.captua_record_id AND pi.role = pr.role AND pi.capture_sha256 = pr.image_sha256))
        OR (pr.state = 'withdrawn' AND pr.taken_back = 0 AND pr.delivery_id = ${d}.id))`;
}

/** The statement that reopens a published or prepared volume; the command line writes it into its file. */
export function reopenSql(args: { tenantId: string; volumeId: string; now: number }): SQL {
  return sql`UPDATE pipeline_volumes SET state = 'received', reopened_from = state, reopened_before = reopened_at,
      reopened_pages = CASE WHEN state = 'prepared' THEN ${takenPagesSql(args.tenantId, args.volumeId)} END,
      reopened_at = ${args.now}, updated_at = ${args.now}
    WHERE tenant_id = ${args.tenantId} AND id = ${args.volumeId} AND state IN ('published', 'prepared')`;
}

/** Reopens a published or prepared volume of the tenant. */
export function reopenStatements(
  db: DrizzleD1Database<any>,
  args: { tenantId: string; volumeId: string; now: number },
): BatchItem<"sqlite">[] {
  return [rawBatchItem(db, reopenSql(args))];
}

/**
 * Whether changes sent since `since` on the volume, while it was
 * published, are met only by a new run: a page to be cropped again or
 * kept whole, or the volume to be processed again. Either argument may
 * be a column.
 */
export function toProcessAgainSql(tenantId: string | SQL, volumeId: string | SQL, since: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM pipeline_page_checks c WHERE c.tenant_id = ${tenantId} AND c.pipeline_volume_id = ${volumeId}
    AND c.origin = 'change' AND c.finished_at >= ${since}
    AND (c.outcome = 'process_again' OR EXISTS (SELECT 1 FROM pipeline_page_answers a WHERE a.check_id = c.id AND a.answer IN ('full_image','crop_again'))))`;
}

/** A reopening has the Worker's time and a unit's read the database's; a read this close before it counts as after it. */
const CLOCK_MARGIN_MS = 5 * 60_000;

/** Gives a reopened volume back the state it had, while nothing has come of the reopening (module header). */
export function undoReopenStatements(
  db: DrizzleD1Database<any>,
  args: { tenantId: string; volumeId: string; settledBy?: { deliveryId: string; writeId: string } },
): BatchItem<"sqlite">[] {
  const { tenantId: t, volumeId: v, settledBy: s } = args;
  const settled = s
    ? sql`AND reopened_from IS NOT 'prepared'
          AND EXISTS (SELECT 1 FROM capture_qc_sets ss JOIN capture_deliveries sd ON sd.tenant_id = ss.tenant_id AND sd.id = ss.delivery_id
            WHERE ss.tenant_id = ${t} AND ss.delivery_id = ${s.deliveryId} AND ss.write_id = ${s.writeId} AND ss.state = 'approved' AND sd.state = 'registered')
          AND NOT EXISTS (SELECT 1 FROM capture_qc_fetches sf WHERE sf.tenant_id = ${t} AND sf.delivery_id = ${s.deliveryId}
            AND sf.last_fetched_at >= pipeline_volumes.reopened_at - ${CLOCK_MARGIN_MS})`
    : sql``;
  return [
    rawBatchItem(
      db,
      sql`UPDATE pipeline_volumes SET state = COALESCE(reopened_from, 'published'), reopened_at = reopened_before,
          reopened_from = NULL, reopened_before = NULL, reopened_pages = NULL
        WHERE tenant_id = ${t} AND id = ${v} AND state = 'received' AND reopened_at IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM capture_deliveries nd WHERE nd.tenant_id = ${t} AND nd.pipeline_volume_id = ${v}
            AND nd.state IN ('registered', 'superseded') AND nd.received_at >= pipeline_volumes.reopened_at)
          AND NOT ${ranSinceOpenSql(t, v)}
          AND (reopened_from IS 'prepared' OR (${pagesValueSql(publishedPagesSql(t, v))} IN ('[]', ${takenPagesSql(t, v)})
            AND EXISTS (SELECT 1 FROM pipeline_publications sb WHERE sb.tenant_id = ${t} AND sb.pipeline_volume_id = ${v} AND sb.status = 'published' AND sb.superseded_at IS NULL)))
          AND (reopened_from IS NOT 'prepared' OR (reopened_pages = ${takenPagesSql(t, v)}
            AND EXISTS (SELECT 1 FROM capture_deliveries ad WHERE ad.tenant_id = ${t} AND ad.pipeline_volume_id = ${v} AND ad.state = 'registered'
              AND (ad.openings = 0 OR EXISTS (SELECT 1 FROM capture_qc_sets az WHERE az.tenant_id = ${t} AND az.delivery_id = ad.id AND az.state = 'approved')))))
          AND NOT EXISTS (SELECT 1 FROM retake_requests q
            JOIN capture_deliveries qd ON qd.tenant_id = q.tenant_id AND qd.id = q.sent_delivery_id
            WHERE q.tenant_id = ${t} AND qd.pipeline_volume_id = ${v} AND qd.state = 'registered'
              AND q.stage = 'sent' AND q.state IN ('open', 'withdrawn'))
          AND NOT EXISTS (SELECT 1 FROM pipeline_capture_requests pr WHERE pr.tenant_id = ${t} AND pr.pipeline_volume_id = ${v} AND pr.state = 'open')
          AND NOT ${toProcessAgainSql(t, sql.raw("pipeline_volumes.id"), sql.raw("pipeline_volumes.reopened_at"))}
          AND NOT EXISTS (SELECT 1 FROM capture_deliveries cd WHERE cd.tenant_id = ${t} AND cd.pipeline_volume_id = ${v} AND cd.state = 'registered'
            AND (EXISTS (SELECT 1 FROM capture_qc_requests cq WHERE cq.tenant_id = ${t} AND cq.delivery_id = cd.id AND cq.sent_at IS NOT NULL)
              OR EXISTS (SELECT 1 FROM capture_qc_sets cs WHERE cs.tenant_id = ${t} AND cs.delivery_id = cd.id AND cs.rejected_count > 0)))
          ${settled}`,
    ),
  ];
}

/**
 * The statement that marks met the new captures asked for before a
 * volume was published (`capture-requests.server.ts`) that the delivery
 * just written answers: its image of the opening and side is another
 * one. `writeId` names the batch that wrote the delivery.
 */
export function requestsMetSql(a: { tenantId: string; volumeId: string; deliveryId: string; writeId: string; now: number }): SQL {
  return sql`UPDATE pipeline_capture_requests SET state = 'met', closed_at = ${a.now}
    WHERE tenant_id = ${a.tenantId} AND pipeline_volume_id = ${a.volumeId} AND state = 'open'
      AND EXISTS (SELECT 1 FROM capture_images mi JOIN capture_deliveries md ON md.tenant_id = ${a.tenantId} AND md.id = mi.delivery_id
        WHERE mi.tenant_id = ${a.tenantId} AND mi.delivery_id = ${a.deliveryId} AND md.state = 'registered' AND md.write_id = ${a.writeId}
          AND mi.captua_record_id = pipeline_capture_requests.captua_record_id AND mi.role = pipeline_capture_requests.role
          AND mi.capture_sha256 <> pipeline_capture_requests.image_sha256)`;
}

/**
 * The statement that removes the earlier decisions kept for the openings
 * of the volume's former deliveries (`capture_qc_prior_decisions`), once
 * the delivery just written has replaced them: no withdrawal puts a
 * decision back on a delivery that is no longer the current one.
 */
export function priorsUsedSql(a: { tenantId: string; volumeId: string; deliveryId: string; writeId: string }): SQL {
  return sql`DELETE FROM capture_qc_prior_decisions
    WHERE tenant_id = ${a.tenantId} AND delivery_id IN (SELECT pd.id FROM capture_deliveries pd
        WHERE pd.tenant_id = ${a.tenantId} AND pd.pipeline_volume_id = ${a.volumeId} AND pd.state = 'superseded')
      AND EXISTS (SELECT 1 FROM capture_deliveries nd WHERE nd.tenant_id = ${a.tenantId} AND nd.id = ${a.deliveryId}
        AND nd.state = 'registered' AND nd.write_id = ${a.writeId})`;
}

// @version v0.12.0
