/**
 * Volume pages — the page list a publication was made from
 *
 * This module deals with the page lists a published volume is compared
 * by. When a volume is published, the list it was processed from is kept
 * with the publication (`pipeline_published_pages`): for each page, its
 * place, its key, the opening (the capture record's id) and the role of
 * its image there, the image's digest and its rotation. A retake can
 * change a page's key and digest; the opening and the role stay, so they
 * are what a page is recognised by from one publication to the next.
 *
 *   - `volumePagesSql(tenantId, pipelineVolumeId)` selects the list as
 *     the volume stands: its stored pages, without those of openings
 *     capture QC excluded, numbered from 1 as a run numbers them, each
 *     joined to its image in the volume's registered delivery. A page is
 *     joined by its key and its master object, as dispatch joins them. A
 *     volume registered without a delivery gives no rows.
 *   - `publishedPagesStatement` keeps that list for a publication, for
 *     the publication's own batch.
 *   - `readVolumePages` and `readPublishedPages` read the two lists: the
 *     volume's own, and the one its standing publication was made from
 *     (empty for a volume published before the lists were kept).
 *
 * The list cannot change between a run and its publication: a newer
 * delivery is refused once a run has taken the volume.
 *
 * @version v0.12.0
 */
import { sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { rawBatchItem } from "../pipeline/callback.server";

/** One page of a volume's page list, as two lists are compared. */
export interface PublishedPage {
  /** The page's place, from 1. */
  seq: number;
  pageKey: string;
  /** The capture record (the opening) the page's image belongs to. */
  recordId: number;
  role: string;
  sha256: string;
  quarterTurns: number;
  rotateDeg: number | null;
}

/** The volume's page list as it stands, one row per page (module header). */
export function volumePagesSql(tenantId: string, pipelineVolumeId: string): SQL {
  return sql`SELECT ROW_NUMBER() OVER (ORDER BY p.seq) AS seq, p.page_key AS page_key,
      i.captua_record_id AS captua_record_id, i.role AS role,
      COALESCE(p.sha256, i.preview_sha256, i.capture_sha256) AS image_sha256,
      COALESCE(r.quarter_turns, 0) AS quarter_turns, i.rotate_deg AS rotate_deg
    FROM pipeline_volume_pages p
    JOIN capture_deliveries d
      ON d.tenant_id = p.tenant_id AND d.pipeline_volume_id = p.pipeline_volume_id AND d.state = 'registered'
    JOIN capture_images i
      ON i.tenant_id = d.tenant_id AND i.delivery_id = d.id AND i.page_key = p.page_key
      AND p.master_key = COALESCE(i.preview_key, i.capture_key)
      AND i.record_status IN ('in_review','approved','captured')
    LEFT JOIN capture_qc_rotations r
      ON r.tenant_id = i.tenant_id AND r.delivery_id = i.delivery_id AND r.captua_record_id = i.captua_record_id
      AND r.capture_id = i.capture_id AND r.role = i.role
    WHERE p.tenant_id = ${tenantId} AND p.pipeline_volume_id = ${pipelineVolumeId}
      AND NOT EXISTS (SELECT 1 FROM capture_qc_decisions q
        WHERE q.tenant_id = i.tenant_id AND q.delivery_id = i.delivery_id
          AND q.captua_record_id = i.captua_record_id AND q.decision = 'excluded')`;
}

/** Keeps the volume's page list for a publication, in the publication's batch. */
export function publishedPagesStatement(
  db: DrizzleD1Database<any>,
  args: { tenantId: string; pipelineVolumeId: string; publicationId: string },
): BatchItem<"sqlite"> {
  return rawBatchItem(
    db,
    sql`INSERT INTO pipeline_published_pages
      (tenant_id, pipeline_volume_id, publication_id, seq, page_key, captua_record_id, role, image_sha256, quarter_turns, rotate_deg)
      SELECT ${args.tenantId}, ${args.pipelineVolumeId}, ${args.publicationId},
             l.seq, l.page_key, l.captua_record_id, l.role, l.image_sha256, l.quarter_turns, l.rotate_deg
      FROM (${volumePagesSql(args.tenantId, args.pipelineVolumeId)}) l`,
  );
}

export interface PageRow {
  seq: number;
  page_key: string;
  captua_record_id: number;
  role: string;
  image_sha256: string;
  quarter_turns: number;
  rotate_deg: number | null;
}

export const toPage = (r: PageRow): PublishedPage => ({
  seq: Number(r.seq),
  pageKey: r.page_key,
  recordId: Number(r.captua_record_id),
  role: r.role,
  sha256: r.image_sha256,
  quarterTurns: Number(r.quarter_turns),
  rotateDeg: r.rotate_deg === null ? null : Number(r.rotate_deg),
});

/** The volume's page list as it stands, in order. */
export async function readVolumePages(
  db: DrizzleD1Database<any>,
  tenantId: string,
  pipelineVolumeId: string,
): Promise<PublishedPage[]> {
  return (await db.all<PageRow>(sql`${volumePagesSql(tenantId, pipelineVolumeId)} ORDER BY p.seq`)).map(toPage);
}

/** The list the volume's standing publication was made from, in order; empty when none was kept. */
export async function readPublishedPages(
  db: DrizzleD1Database<any>,
  tenantId: string,
  pipelineVolumeId: string,
): Promise<PublishedPage[]> {
  return (await db.all<PageRow>(publishedPagesSql(tenantId, pipelineVolumeId))).map(toPage);
}

/** The rows of `readPublishedPages`; `toPage` reads each. */
export function publishedPagesSql(tenantId: string, pipelineVolumeId: string): SQL {
  return sql`SELECT l.seq, l.page_key, l.captua_record_id, l.role, l.image_sha256, l.quarter_turns, l.rotate_deg
        FROM pipeline_published_pages l
        JOIN pipeline_publications b ON b.id = l.publication_id AND b.tenant_id = l.tenant_id
        WHERE l.tenant_id = ${tenantId} AND l.pipeline_volume_id = ${pipelineVolumeId}
          AND b.status = 'published' AND b.superseded_at IS NULL
        ORDER BY l.seq`;
}

// @version v0.12.0
