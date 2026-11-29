/**
 * Export Stage of a Volume
 *
 * This module deals with the export's answer to "what stage is this
 * volume at", for a list of volume descriptions (`../volume-stage.ts`
 * gives the contract). It reads three columns of each description of the
 * tenant: whether it is published, when a publish run last wrote it into
 * its fonds' file in R2 (`last_exported_at`), and when it was last
 * edited (`updated_at`).
 *
 * `exportStageOf`: a description that is not published is
 * `unpublished`; a published one with no export is `awaiting_export`;
 * otherwise it is `exported`, and `changedSinceExport` says whether it
 * was edited after that export, the comparison the publish badge makes.
 *
 * Fisqua knows only that a publish run wrote the description into the
 * file Zasqua builds from. Whether zasqua.org has built from that file
 * is not recorded in Fisqua, so `exported` is the nearest this read can
 * come to "published on Zasqua".
 *
 * @version v0.10.0
 */
import { and, eq, inArray } from "drizzle-orm";
import { descriptions } from "../../db/schema";
import { chunked, type StageRead } from "../volume-stage";

export type ExportStage = "unpublished" | "awaiting_export" | "exported";

export interface ExportStageRead {
  stage: ExportStage;
  exportedAt: number | null;
  changedSinceExport: boolean;
}

/** The export stage of a description with these three columns. */
export function exportStageOf(row: { isPublished: boolean | null; lastExportedAt: number | null; updatedAt: number }): ExportStageRead {
  if (!row.isPublished) return { stage: "unpublished", exportedAt: row.lastExportedAt, changedSinceExport: false };
  if (row.lastExportedAt === null) return { stage: "awaiting_export", exportedAt: null, changedSinceExport: false };
  return { stage: "exported", exportedAt: row.lastExportedAt, changedSinceExport: row.updatedAt > row.lastExportedAt };
}

export const readExportStages: StageRead<ExportStageRead> = async (db, tenantId, descriptionIds) => {
  const out = new Map<string, ExportStageRead>();
  for (const ids of chunked(descriptionIds)) {
    const rows = await db
      .select({
        id: descriptions.id,
        isPublished: descriptions.isPublished,
        lastExportedAt: descriptions.lastExportedAt,
        updatedAt: descriptions.updatedAt,
      })
      .from(descriptions)
      .where(and(eq(descriptions.tenantId, tenantId), inArray(descriptions.id, ids)))
      .all();
    for (const r of rows) out.set(r.id, exportStageOf(r));
  }
  return out;
};

// @version v0.10.0
