/**
 * The Stages of a Volume
 *
 * This module deals with putting the modules' stage reads side by side
 * for the volume board. `STAGE_READS` lists the reads by name: capture,
 * media pipeline, preservation, cataloguing and export. Each is a
 * `StageRead` (`volume-stage.ts`) in its own module's directory, so a
 * module's read is added to the board, replaced, or left out by changing
 * its line here and nothing else.
 *
 * `readStagesWith(reads, …)` runs the given reads for the same
 * description ids, one after another rather than in parallel, to keep
 * the read load on production D1 low, and joins their answers by
 * description id. An id that is not a description of the tenant is left
 * out, as each read leaves it out. `readVolumeStages` is that, with
 * `STAGE_READS`. Each module's read carries its own detail, including
 * the `failing` flag of capture, the media pipeline and preservation,
 * and preservation's `overdue` mark.
 *
 * Which descriptions are volumes, for the board's list, is the board's
 * question; this read answers for the ids it is given.
 *
 * @version v0.11.0
 */
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { StageRead } from "./volume-stage";
import { readCaptureStages } from "./capture/volume-stage.server";
import { readPipelineStages } from "./pipeline/volume-stage.server";
import { readPreservationStages } from "./preservation/volume-stage.server";
import { readCataloguingStages } from "./cataloguing-stage.server";
import { readExportStages } from "./export/volume-stage.server";

/** The board's module reads, by name, in the order they run. */
export const STAGE_READS = {
  capture: readCaptureStages,
  pipeline: readPipelineStages,
  preservation: readPreservationStages,
  cataloguing: readCataloguingStages,
  export: readExportStages,
} as const;

type StageOf<R> = R extends StageRead<infer S> ? S : never;
export type StagesOf<Reads extends Record<string, StageRead<any>>> = { [K in keyof Reads]: StageOf<Reads[K]> };
export type VolumeStages = StagesOf<typeof STAGE_READS>;

/** The stages `reads` give for each of `descriptionIds`; see the module header. */
export async function readStagesWith<Reads extends Record<string, StageRead<any>>>(
  reads: Reads,
  db: DrizzleD1Database<any>,
  tenantId: string,
  descriptionIds: string[],
  now: number,
): Promise<Map<string, StagesOf<Reads>>> {
  const answers: Array<[keyof Reads, Map<string, unknown>]> = [];
  for (const name of Object.keys(reads) as Array<keyof Reads>) {
    answers.push([name, await reads[name](db, tenantId, descriptionIds, now)]);
  }
  const out = new Map<string, StagesOf<Reads>>();
  if (answers.length === 0) return out;
  for (const id of answers[0][1].keys()) {
    const row: Partial<Record<keyof Reads, unknown>> = {};
    let complete = true;
    for (const [name, answer] of answers) {
      if (!answer.has(id)) complete = false;
      row[name] = answer.get(id);
    }
    if (complete) out.set(id, row as StagesOf<Reads>);
  }
  return out;
}

/** Every module's stage of each of `descriptionIds`. */
export function readVolumeStages(
  db: DrizzleD1Database<any>,
  tenantId: string,
  descriptionIds: string[],
  now: number,
): Promise<Map<string, VolumeStages>> {
  return readStagesWith(STAGE_READS, db, tenantId, descriptionIds, now);
}

// @version v0.11.0
