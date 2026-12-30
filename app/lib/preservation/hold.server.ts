/**
 * Preservation — the Hold During a Deploy
 *
 * This module deals with the preservation hold (`preservation_hold`,
 * migration 0147): one row, set or lifted, that stops preservation
 * writes while `scripts/deploy.mjs --apply-migrations` applies
 * migrations and deploys the Worker that expects them. Without it, the
 * Worker that predates a migration keeps answering callbacks and
 * starting runs between the apply and the deploy, and a row it writes
 * then lacks the columns the migration added.
 *
 * `preservationHeldSql` is the condition, true while the row's `held`
 * is 1; no row is the hold off. A single statement that needs no
 * generation (the scheduled sweep's expiry) is guarded on it.
 * `preservationHeldResponse` is the answer every preservation callback
 * route gives while the hold is set: 503, which the runner's callback
 * client retries with the same key and body (it retries every status
 * of 500 and above, five attempts over about ten minutes), with
 * `Retry-After` and the error `preservation_held`. Nothing is written
 * for such a request, so it counts as no attempt and stores no answer.
 *
 * The hold has a generation, one more each time it is set
 * (`scripts/deploy.mjs` sets it only while it is off, and lifts only the
 * generation it set). Each preservation operation, a callback request
 * or a tick with its dispatches, reads the hold when it starts
 * (`readHold`); when it is set the operation stops there. Every write
 * the operation makes is guarded on `holdOffAt(generation)`, the hold
 * off at the generation the operation started at, so a hold set and
 * lifted again while the operation was paused still leaves the write
 * doing nothing. A batch of such writes starts with
 * `holdReadAt(generation)`, which reads the same condition inside the
 * batch's own transaction, and `heldInBatch` reads that statement's
 * result: the operation learns from the batch itself that its writes
 * were suppressed, and answers 503 or ends held, whatever the hold is
 * by the time it reads anything back. The intake tick checks the
 * hold before it starts, each claim of a run carries the guard, and the
 * hold is read again once the installation token for a dispatch is in
 * hand, immediately before the request. No preservation run is closed,
 * revoked or held for review while the hold is set: preservation runs
 * expire only through `expirePreservationRuns`
 * (`app/lib/pipeline/run-state.server.ts`), whose statement is guarded on
 * the hold in every scope, the scheduled sweep's included, and the
 * tick's review hold carries the guard. No statement that expires other
 * kinds of run reads the hold.
 *
 * A Worker that runs before migration 0147 has no `preservation_hold`
 * table: every read of the hold fails, so the tick fails and a
 * preservation callback is answered 500, which the runner retries.
 * Nothing is written. `scripts/deploy.mjs` deploys no Worker while a
 * migration is pending.
 *
 * @version v0.12.0
 */
import { sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";

/** True while the preservation hold is set. A single statement guarded on it needs no generation. */
export const preservationHeldSql = sql`EXISTS (SELECT 1 FROM preservation_hold WHERE id = 1 AND held = 1)`;

/** The hold as an operation reads it when it starts: whether it is set, and its generation (0 with no row). */
export interface HoldState {
  held: boolean;
  generation: number;
}

/** The hold now (module header). */
export async function readHold(db: DrizzleD1Database<any>): Promise<HoldState> {
  const row = await db.get<{ held: number; generation: number }>(sql`SELECT held, generation FROM preservation_hold WHERE id = 1`);
  return { held: Number(row?.held ?? 0) === 1, generation: Number(row?.generation ?? 0) };
}

/**
 * The condition of every guarded write of an operation that started at
 * `generation`: the hold is off, and still at that generation. A hold
 * set and lifted since the operation started has moved the generation
 * on, so the write does nothing.
 */
export const holdOffAt = (generation: number) =>
  sql`NOT EXISTS (SELECT 1 FROM preservation_hold WHERE id = 1 AND (held = 1 OR generation <> ${generation}))`;

/**
 * A statement for the head of a batch of an operation that started at
 * `generation`: whether the batch's own transaction finds the hold set
 * or moved on, which `heldInBatch` reads.
 */
export const holdReadAt = (generation: number) => sql`SELECT NOT ${holdOffAt(generation)} AS held`;

/** Whether the hold is set, or has moved past `generation`, now: an operation that started at it cannot carry on. */
export async function holdMovedFrom(db: DrizzleD1Database<any>, generation: number): Promise<boolean> {
  const now = await readHold(db);
  return now.held || now.generation !== generation;
}

/**
 * Whether `holdReadAt`, run in a batch, found the hold set or moved on.
 * `result` is that statement's entry in the batch's results: a D1 result
 * whose `results` hold one row, or the rows themselves. Anything else
 * is an error, since a batch that cannot say whether it was held cannot
 * be answered.
 */
export function heldInBatch(result: unknown): boolean {
  const rows = Array.isArray(result) ? result : (result as { results?: unknown } | null)?.results;
  const row = Array.isArray(rows) && rows.length === 1 ? (rows[0] as { held?: unknown }) : null;
  if (row === null || (Number(row.held) !== 0 && Number(row.held) !== 1)) {
    throw new Error("The batch's read of the preservation hold returned no row");
  }
  return Number(row.held) === 1;
}

/** Seconds the runner is told to wait; its own retry delays apply whatever this says. */
export const PRESERVATION_HELD_RETRY_AFTER_S = 60;

/** The answer to a preservation callback while the hold is set: 503, which the runner retries. */
export function preservationHeldResponse(): Response {
  return new Response(JSON.stringify({ error: "preservation_held" }), {
    status: 503,
    headers: { "Content-Type": "application/json", "Retry-After": String(PRESERVATION_HELD_RETRY_AFTER_S) },
  });
}

// @version v0.12.0
