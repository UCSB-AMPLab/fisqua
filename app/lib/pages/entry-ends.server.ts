/**
 * Pages — Where a Stored Entry Ends
 *
 * This module deals with reading a volume's outline, and with the rule
 * of `entry-ends.ts` in SQL, for the statements that must read the
 * entries as they stand when they run: page text copied in the batch
 * that moves the pages, the check that an entry still ends where it did,
 * and the manifests built from D1 rows.
 *
 *   - `outlineSql` reads the volume's entries in outline order.
 *   - `readEntryEnds` gives each entry's last page, by id, with
 *     `END_OF_VOLUME` for one that runs to the end of the volume.
 *   - `entryEndsSql` is a subquery with one row per entry of the volume:
 *     `id`, `start_page` and `end_page`, the last page it reaches.
 *
 * @version v0.12.0
 */
import { sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { END_OF_VOLUME, lastPages, type OutlineEntry } from "./entry-ends";

/** An entry of the outline as `outlineSql` reads it. */
export interface OutlineRow extends OutlineEntry {
  title: string | null;
  endY: number | null;
}

/** The columns of `OutlineRow`, of `entries e`. */
export const outlineColumns = sql.raw(
  "e.id, e.parent_id AS parentId, e.position, e.title, e.start_page AS startPage, e.start_y AS startY, e.end_page AS endPage, e.end_y AS endY",
);

/** The volume's entries in outline order. */
export function outlineSql(tenantId: string, volumeId: string): SQL {
  return sql`SELECT ${outlineColumns} FROM entries e WHERE e.tenant_id = ${tenantId} AND e.volume_id = ${volumeId} ORDER BY e.position, e.id`;
}

/** The last page of each entry of the volume, by id (module header). */
export async function readEntryEnds(db: DrizzleD1Database<any>, tenantId: string, volumeId: string): Promise<Map<string, number>> {
  return lastPages(await db.all<OutlineRow>(outlineSql(tenantId, volumeId)), END_OF_VOLUME);
}

/** The rule in SQL (module header); `volumeId` may be a scalar subquery. */
export function entryEndsSql(tenantId: string, volumeId: string | SQL): SQL {
  const own = (alias: string) => sql`${sql.raw(alias)}.tenant_id = ${tenantId} AND ${sql.raw(alias)}.volume_id = ${volumeId}`;
  const end = (limit: SQL) => sql`COALESCE(e.end_page, MAX(e.start_page, COALESCE(
      (SELECT CASE WHEN n.start_y > 0 THEN n.start_page ELSE n.start_page - 1 END FROM entries n
        WHERE ${own("n")} AND n.parent_id IS e.parent_id AND (n.position, n.id) > (e.position, e.id)
        ORDER BY n.position, n.id LIMIT 1), ${limit})))`;
  return sql`(WITH RECURSIVE ends(id, start_page, end_page) AS (
      SELECT e.id, e.start_page, ${end(sql.raw(String(END_OF_VOLUME)))} FROM entries e WHERE ${own("e")} AND e.parent_id IS NULL
      UNION ALL
      SELECT e.id, e.start_page, ${end(sql`up.end_page`)} FROM ends up JOIN entries e ON e.parent_id = up.id WHERE ${own("e")})
    SELECT id, start_page, end_page FROM ends)`;
}

// @version v0.12.0
