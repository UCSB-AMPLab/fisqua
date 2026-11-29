/**
 * Media Pipeline Stage of a Volume
 *
 * This module deals with the media pipeline's answer to "what stage is
 * this volume at", for a list of volume descriptions (`../volume-stage.ts`
 * gives the contract). A description's pipeline volume is the
 * `pipeline_volumes` row anchored to it (`description_id`, unique in the
 * workspace); a description with none is at `none`. (The cataloguing
 * kanban in `pipeline.server.ts` is another thing; this is the media
 * pipeline.)
 *
 * `pipelineStageOf` maps a pipeline volume's state to the stage:
 * `received` stays itself; `prepared` and `ready` are `processed`;
 * `published` stays itself.
 *
 * A pipeline volume has no failed state, so `failing` says whether the
 * volume's latest run failed: the run the capture screens read
 * (`readLatestRuns`), judged by the capture link's own rule
 * (`captureLinkState`), which takes a published, prepared or ready
 * volume as past its runs. The read also carries the volume's
 * `restricted` flag and its open review count.
 *
 * Per chunk of ids it reads the tenant's descriptions among them, their
 * pipeline volumes, and those volumes' latest runs; nothing is written.
 *
 * @version v0.10.0
 */
import { and, eq, inArray } from "drizzle-orm";
import { descriptions, pipelineVolumes } from "../../db/schema";
import type { PipelineVolumeState } from "../validation/enums";
import { readLatestRuns } from "../capture/link.server";
import { captureLinkState } from "../capture/status";
import { chunked, type StageRead } from "../volume-stage";

export type PipelineStage = "none" | "received" | "processed" | "published";

export interface PipelineStageRead {
  stage: PipelineStage;
  pipelineVolumeId: string | null;
  restricted: boolean;
  openReviewCount: number;
  failing: boolean;
}

/** The media pipeline stage of a pipeline volume in `state`; null is no pipeline volume. */
export function pipelineStageOf(state: PipelineVolumeState | null): PipelineStage {
  switch (state) {
    case null:
      return "none";
    case "received":
      return "received";
    case "prepared":
    case "ready":
      return "processed";
    case "published":
      return "published";
  }
}

export const readPipelineStages: StageRead<PipelineStageRead> = async (db, tenantId, descriptionIds, now) => {
  const out = new Map<string, PipelineStageRead>();
  for (const ids of chunked(descriptionIds)) {
    const known = await db
      .select({ id: descriptions.id })
      .from(descriptions)
      .where(and(eq(descriptions.tenantId, tenantId), inArray(descriptions.id, ids)))
      .all();
    if (known.length === 0) continue;

    const vols = await db
      .select({
        id: pipelineVolumes.id,
        descriptionId: pipelineVolumes.descriptionId,
        state: pipelineVolumes.state,
        restricted: pipelineVolumes.restricted,
        openReviewCount: pipelineVolumes.openReviewCount,
        createdAt: pipelineVolumes.createdAt,
        updatedAt: pipelineVolumes.updatedAt,
        heldByRunId: pipelineVolumes.heldByRunId,
      })
      .from(pipelineVolumes)
      .where(and(eq(pipelineVolumes.tenantId, tenantId), inArray(pipelineVolumes.descriptionId, known.map((k) => k.id))))
      .all();
    const runs = vols.length > 0 ? await readLatestRuns(db, tenantId, vols.map((v) => v.id), now) : new Map();

    const byDescription = new Map(vols.map((v) => [v.descriptionId, v]));
    for (const { id } of known) {
      const v = byDescription.get(id);
      if (!v) {
        out.set(id, { stage: "none", pipelineVolumeId: null, restricted: false, openReviewCount: 0, failing: false });
        continue;
      }
      const run = runs.get(v.id) ?? null;
      const failing = run !== null && captureLinkState({ delivery: null, volume: v, run }).state === "failed";
      out.set(id, {
        stage: pipelineStageOf(v.state),
        pipelineVolumeId: v.id,
        restricted: v.restricted,
        openReviewCount: v.openReviewCount,
        failing,
      });
    }
  }
  return out;
};

// @version v0.10.0
