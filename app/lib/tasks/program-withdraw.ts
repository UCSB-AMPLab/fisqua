/**
 * Task envelope — tasks a program withdraws in a caller's batch
 *
 * This module deals with the statements that withdraw open tasks on
 * behalf of a program, in the batch of a write that takes their subjects
 * away. It imports nothing but the schema and the task states, so the
 * merge composers, which the command line also loads, can use it.
 *
 *   - `composeProgramWithdrawWhere` withdraws the open tasks a SQL
 *     condition picks, when the batch runs: each gets a `withdrawn`
 *     event, from the state it is in, with the note and the program's
 *     label, and is closed. A task filed after the caller read anything
 *     is withdrawn too.
 *   - `composeWithdrawForRecords` picks the open possible-duplicate,
 *     split, authority query and change-proposal tasks that cover any of the records
 *     given (`task_records`), in any workspace of the federation: a
 *     record merged away or deleted takes them with it, with the note
 *     "Record merged" or "Record deleted". A task on the survivor alone
 *     is kept.
 *   - `composeWithdrawForEntityLinks` picks the open queries on the
 *     description links of an entity being merged away, before the merge
 *     moves or drops those links.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { sql, type SQL } from "drizzle-orm";
import { taskEvents, tasks } from "../../db/schema";
import { OPEN_TASK_STATES } from "./types";

/** The note on a task withdrawn because its record was merged away. */
export const RECORD_MERGED_NOTE = "Record merged";
/** The note on a task withdrawn because its record was deleted. */
export const RECORD_DELETED_NOTE = "Record deleted";
/** The program that withdraws them. */
export const RECORD_GONE_LABEL = "Fisqua";

/** The kinds whose open tasks go with a person or place record that is merged away or deleted. */
export const RECORD_TASK_KINDS = ["authorities.duplicate-pair", "authorities.split", "authorities.reading", "authorities.name-form", "authorities.proposal"] as const;

/**
 * The statements that withdraw, on behalf of a program, the open tasks
 * a caller's batch is taking the subjects of (module header). `which` is
 * the SQL condition on a `tasks` row (written against the table name
 * `tasks`) that picks them, open state aside.
 */
export function composeProgramWithdrawWhere(
  db: DrizzleD1Database<any>,
  input: { which: SQL; note: string; actorLabel: string; now: number },
): BatchItem<"sqlite">[] {
  const open = sql.join(OPEN_TASK_STATES.map((st) => sql`${st}`), sql`, `);
  const where = sql`tasks.state IN (${open}) AND (${input.which})`;
  return [
    db.insert(taskEvents).select(
      sql`SELECT lower(hex(randomblob(16))), tasks.id, 'withdrawn', NULL, ${input.actorLabel}, NULL, tasks.state, 'withdrawn', ${input.note}, NULL, ${input.now} FROM tasks WHERE ${where}`,
    ),
    db
      .update(tasks)
      .set({ state: "withdrawn", closedAt: input.now, writeId: sql`lower(hex(randomblob(16)))`, updatedAt: input.now })
      .where(where),
  ];
}

/**
 * The statements that withdraw the open tasks covering any of `ids`
 * (records of `recordType`), for the batch that merges them away or
 * deletes them. The ids go as one JSON parameter.
 */
export function composeWithdrawForRecords(
  db: DrizzleD1Database<any>,
  input: { recordType: "entity" | "place"; ids: readonly string[]; gone: "merged" | "deleted"; now: number },
): BatchItem<"sqlite">[] {
  if (input.ids.length === 0) return [];
  const kinds = sql.join(RECORD_TASK_KINDS.map((k) => sql`${k}`), sql`, `);
  return composeProgramWithdrawWhere(db, {
    which: sql`tasks.kind IN (${kinds}) AND EXISTS (SELECT 1 FROM task_records r WHERE r.task_id = tasks.id AND r.record_type = ${input.recordType}
      AND r.record_id IN (SELECT value FROM json_each(${JSON.stringify(input.ids)})))`,
    note: input.gone === "merged" ? RECORD_MERGED_NOTE : RECORD_DELETED_NOTE,
    actorLabel: RECORD_GONE_LABEL,
    now: input.now,
  });
}

/**
 * The statements that withdraw the open queries on a description's link
 * to `entityId` (covered as `entity-link`), for a batch that merges the
 * entity away: the merge moves or drops each of its links, so a query
 * about one no longer finds what it asked about. They select the links
 * as they stand when they run, so they go before the merge's link moves.
 */
export function composeWithdrawForEntityLinks(
  db: DrizzleD1Database<any>,
  input: { entityId: string; now: number },
): BatchItem<"sqlite">[] {
  const kinds = sql.join(RECORD_TASK_KINDS.map((k) => sql`${k}`), sql`, `);
  return composeProgramWithdrawWhere(db, {
    which: sql`tasks.kind IN (${kinds}) AND EXISTS (SELECT 1 FROM task_records r WHERE r.task_id = tasks.id AND r.record_type = 'entity-link'
      AND r.record_id IN (SELECT id FROM description_entities WHERE entity_id = ${input.entityId}))`,
    note: RECORD_MERGED_NOTE,
    actorLabel: RECORD_GONE_LABEL,
    now: input.now,
  });
}

// @version v0.12.0
