/**
 * A guard that stops a D1 batch
 *
 * This module deals with a statement that lets a `db.batch([...])` go
 * on only while a condition holds. D1 runs a batch as one transaction:
 * when one statement fails, nothing the batch wrote is kept, the
 * statements before the failing one included. A guard is a statement
 * built to fail on purpose when its condition is false, so a write that
 * depends on something the batch itself decides (an earlier guarded
 * `UPDATE` that matched no row, say) writes nothing at all when that
 * thing did not happen.
 *
 * `composeBatchGuard` gives `SELECT CASE WHEN <condition> THEN 1 ELSE
 * json_extract('{}', 'ABORT: <code>') END FROM (SELECT 1)`. The condition is read at the
 * guard's point in the batch, after the statements before it. When it is
 * false, SQLite refuses the path `ABORT: <code>` as a malformed JSON
 * path, with a message that quotes it (`bad JSON path: 'ABORT: <code>'`),
 * and D1 rolls the batch back. This is the form of
 * `scripts/lib/cli/guard.ts`, which calls `json()` on the same text, for
 * the app's batches: `json()` reports only "malformed JSON", without the
 * text, so a caller could not tell one guard from another, and a path
 * error carries it. `code` is a plain identifier, so the message cannot
 * be confused with a bound value.
 *
 * `isBatchGuardError` tells whether a failed batch was stopped by the
 * guard of a given code. It reads the messages along the error's cause
 * chain, as `./d1-error-cause` does, looking for the quoted path, so
 * neither a guard of another code nor any other failure matches.
 *
 * @version v0.10.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { sql, type SQL } from "drizzle-orm";

const CODE = /^[a-z][a-z0-9_]*$/;
const MAX_CAUSE_DEPTH = 5;

/** A statement that stops the batch, rolling all of it back, unless `condition` holds at its point. */
export function composeBatchGuard(db: DrizzleD1Database<any>, condition: SQL, code: string): BatchItem<"sqlite"> {
  if (!CODE.test(code)) throw new Error(`A batch guard code is a plain identifier: ${JSON.stringify(code)}`);
  // A select builder, not `db.run(sql)`: Drizzle's D1 batch takes a raw
  // statement only when it has no bound values, and a condition usually
  // has some.
  return db
    .select({ guard: sql`CASE WHEN ${condition} THEN 1 ELSE json_extract('{}', ${sql.raw(`'ABORT: ${code}'`)}) END` })
    .from(sql`(SELECT 1)`);
}

/** Whether `error` is D1's refusal of the guard of `code`. */
export function isBatchGuardError(error: unknown, code: string): boolean {
  const needle = `'ABORT: ${code}'`;
  let current: unknown = error;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH; depth += 1) {
    if (!(current instanceof Error)) return false;
    if (current.message.includes(`bad JSON path: ${needle}`)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

// @version v0.10.0
