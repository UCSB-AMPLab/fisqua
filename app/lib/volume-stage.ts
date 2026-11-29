/**
 * Volume Stage Reads — the shared contract
 *
 * This module deals with the shape every module's "what stage is this
 * volume at" read takes. A volume, across Fisqua, is a volume
 * description: capture, the media pipeline, preservation, cataloguing
 * and export each anchor their own rows to the description record. Each
 * module answers for a list of description ids with one batch read in
 * its own directory, and the volume board puts the five answers side by
 * side (`volume-stages.server.ts`).
 *
 * `StageRead<S>` is the signature of such a read. Its contract:
 *
 *   - every asked id that is a description of the tenant is in the
 *     returned map, with the module's `"none"` stage (or its nearest
 *     equivalent) when the module has nothing for it;
 *   - an id that is not a description of the tenant is left out;
 *   - the ids are read in chunks of `STAGE_READ_CHUNK`, one chunk after
 *     another, so that no statement binds more than D1's 100 parameters
 *     and the read load on production D1 stays low;
 *   - nothing is written.
 *
 * `chunked` splits a list into those chunks.
 *
 * @version v0.10.0
 */
import type { DrizzleD1Database } from "drizzle-orm/d1";

/** Ids per statement in a stage read; D1 binds at most 100 parameters. */
export const STAGE_READ_CHUNK = 90;

export type StageRead<S> = (
  db: DrizzleD1Database<any>,
  tenantId: string,
  descriptionIds: string[],
  now: number,
) => Promise<Map<string, S>>;

/** The distinct ids of `ids`, in chunks of at most `STAGE_READ_CHUNK`. */
export function chunked(ids: readonly string[]): string[][] {
  const distinct = [...new Set(ids)];
  const out: string[][] = [];
  for (let i = 0; i < distinct.length; i += STAGE_READ_CHUNK) out.push(distinct.slice(i, i + STAGE_READ_CHUNK));
  return out;
}

// @version v0.10.0
