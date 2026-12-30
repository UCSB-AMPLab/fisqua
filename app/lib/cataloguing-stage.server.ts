/**
 * Cataloguing Stage of a Volume
 *
 * This module deals with the cataloguing module's answer to "what stage
 * is this volume at", for a list of volume descriptions
 * (`volume-stage.ts` gives the contract). A description's cataloguing
 * volume is the `volumes` row anchored to it (`volumes.description_id`);
 * a description with none is at `none`.
 *
 * `cataloguingStageOf` is the pure rule. Segmentation runs on the volume:
 * `unstarted`; `segmenting` while it is in progress (a send-back
 * returns it there); `segmented` once it is segmented (its task waits
 * for review). Once the segmentation is
 * approved, the stage follows the volume's item entries, the entries
 * that are described and promoted: `segmentation_approved` while every
 * one is still not started and given to nobody, `describing` once any
 * has a description task or is in progress or further on, `described` once all are described,
 * `reviewed` once all are approved or promoted, and `promoted` once all
 * are promoted. "Described" counts an entry that is described, approved
 * or promoted. Entries of other types (blank pages, front and
 * back matter, test images) are never described, so they are not
 * counted. The test pins this mapping so that any change to it is
 * deliberate.
 *
 * `readCataloguingStages` reads, per chunk of ids: the tenant's
 * descriptions among them, the volumes anchored to those, the projects
 * holding each volume (by when they took it), and the item entry counts
 * per volume. Four statements per chunk, one after another; nothing is
 * written.
 *
 * @version v0.12.0
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { descriptions, entries, projectVolumes, volumes } from "../db/schema";
import type { VolumeStatus } from "./validation/enums";
import { chunked, type StageRead } from "./volume-stage";
import { DESCRIPTION_KIND } from "./tasks/types";

export type CataloguingStage =
  | "none"
  | "unstarted"
  | "segmenting"
  | "segmented"
  | "segmentation_approved"
  | "describing"
  | "described"
  | "reviewed"
  | "promoted";

export interface CataloguingStageRead {
  stage: CataloguingStage;
  volumeId: string | null;
  projectIds: string[];
  /** Item entries: all, past `unassigned`, described or later, approved or promoted, promoted. */
  entries: { total: number; started: number; described: number; approved: number; promoted: number };
}

const NO_ENTRIES: CataloguingStageRead["entries"] = { total: 0, started: 0, described: 0, approved: 0, promoted: 0 };

/** The cataloguing stage of a volume in `status` with these item entry counts. */
export function cataloguingStageOf(status: VolumeStatus, counts: CataloguingStageRead["entries"]): CataloguingStage {
  switch (status) {
    case "unstarted":
      return "unstarted";
    case "in_progress":
      return "segmenting";
    case "segmented":
      return "segmented";
    case "approved": {
      const { total, started, described, approved, promoted } = counts;
      if (total > 0 && promoted === total) return "promoted";
      if (total > 0 && approved === total) return "reviewed";
      if (total > 0 && described === total) return "described";
      if (started > 0 || described > 0) return "describing";
      return "segmentation_approved";
    }
  }
}

export const readCataloguingStages: StageRead<CataloguingStageRead> = async (db, tenantId, descriptionIds) => {
  const out = new Map<string, CataloguingStageRead>();
  for (const ids of chunked(descriptionIds)) {
    const known = await db
      .select({ id: descriptions.id })
      .from(descriptions)
      .where(and(eq(descriptions.tenantId, tenantId), inArray(descriptions.id, ids)))
      .all();
    if (known.length === 0) continue;

    const vols = await db
      .select({ id: volumes.id, descriptionId: volumes.descriptionId, status: volumes.status })
      .from(volumes)
      .where(and(eq(volumes.tenantId, tenantId), inArray(volumes.descriptionId, known.map((k) => k.id))))
      .all();
    const volumeIds = vols.map((v) => v.id);

    const holders = new Map<string, string[]>();
    const counts = new Map<string, CataloguingStageRead["entries"]>();
    if (volumeIds.length > 0) {
      const rows = await db
        .select({ volumeId: projectVolumes.volumeId, projectId: projectVolumes.projectId })
        .from(projectVolumes)
        .where(and(eq(projectVolumes.tenantId, tenantId), inArray(projectVolumes.volumeId, volumeIds)))
        .orderBy(projectVolumes.addedAt, projectVolumes.projectId)
        .all();
      for (const r of rows) holders.set(r.volumeId, [...(holders.get(r.volumeId) ?? []), r.projectId]);

      const tallies = await db
        .select({
          volumeId: entries.volumeId,
          total: sql<number>`count(*)`,
          // Started: past not started, or given to someone (a description
          // task on the entry that was not withdrawn). The entry's columns
          // are named with their table: inside the subquery a bare `id`
          // would be the task's.
          started: sql<number>`sum(CASE WHEN coalesce(${entries.descriptionStatus}, 'unassigned') != 'unassigned' OR EXISTS (SELECT 1 FROM tasks t WHERE t.tenant_id = entries.tenant_id AND t.kind = ${DESCRIPTION_KIND} AND t.subject_type = 'entry' AND t.subject_id = entries.id AND t.state != 'withdrawn') THEN 1 ELSE 0 END)`,
          described: sql<number>`sum(CASE WHEN ${entries.descriptionStatus} IN ('described', 'approved', 'promoted') THEN 1 ELSE 0 END)`,
          approved: sql<number>`sum(CASE WHEN ${entries.descriptionStatus} IN ('approved', 'promoted') THEN 1 ELSE 0 END)`,
          promoted: sql<number>`sum(CASE WHEN ${entries.descriptionStatus} = 'promoted' THEN 1 ELSE 0 END)`,
        })
        .from(entries)
        .where(and(eq(entries.tenantId, tenantId), inArray(entries.volumeId, volumeIds), eq(entries.type, "item")))
        .groupBy(entries.volumeId)
        .all();
      for (const t of tallies) {
        counts.set(t.volumeId, {
          total: Number(t.total),
          started: Number(t.started),
          described: Number(t.described),
          approved: Number(t.approved),
          promoted: Number(t.promoted),
        });
      }
    }

    const byDescription = new Map(vols.map((v) => [v.descriptionId, v]));
    for (const { id } of known) {
      const v = byDescription.get(id);
      if (!v) {
        out.set(id, { stage: "none", volumeId: null, projectIds: [], entries: { ...NO_ENTRIES } });
        continue;
      }
      const c = counts.get(v.id) ?? { ...NO_ENTRIES };
      out.set(id, { stage: cataloguingStageOf(v.status, c), volumeId: v.id, projectIds: holders.get(v.id) ?? [], entries: c });
    }
  }
  return out;
};

// @version v0.12.0
