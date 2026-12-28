/**
 * Open Queries on a Description
 *
 * This module deals with one condition, asked by whatever deletes a
 * description: whether a query about it (how a passage should be read,
 * or which form of a name belongs in its fields) is still open. A query
 * counts when it covers the description itself or one of its links to
 * people, which are deleted with it. A covered link that was removed and
 * made again has another id, so the description it was on when the query
 * was filed (`task_records.description_id`) counts too. The page and the tree
 * (`description-delete.server.ts`), an import's revert and the command
 * line all ask it here.
 *
 * `openQueryOn` gives the condition as text on a column of the statement
 * around it; `openQuerySql` gives it on a value or a column, for a
 * statement built with Drizzle.
 *
 * @version v0.12.0
 */
import { sql, type SQL } from "drizzle-orm";
import { OPEN_TASK_STATES } from "./types";

/** The condition, true when the description whose id is `column` has an open query (module header). */
export const openQueryOn = (column: string): string =>
  `EXISTS (SELECT 1 FROM task_records qr JOIN tasks qt ON qt.id = qr.task_id JOIN query_tasks qq ON qq.task_id = qt.id ` +
  `WHERE qt.state IN (${OPEN_TASK_STATES.map((s) => `'${s}'`).join(", ")}) ` +
  `AND ((qr.record_type = 'description' AND qr.record_id = ${column}) OR qr.description_id = ${column} ` +
  `OR (qr.record_type = 'entity-link' AND qr.record_id IN (SELECT de.id FROM description_entities de WHERE de.description_id = ${column}))))`;

/** The same condition on a value or a column. */
export function openQuerySql(id: string | SQL): SQL {
  const parts = openQueryOn("\u0000").split("\u0000");
  return sql.join(parts.map((part, i) => (i === 0 ? sql.raw(part) : sql`${id}${sql.raw(part)}`)));
}

// @version v0.12.0
