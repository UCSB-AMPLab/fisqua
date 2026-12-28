/**
 * Export — the authority records that have a code
 *
 * This module holds the condition every published file and count puts on
 * an entity or a place: its code is neither NULL nor empty. The site
 * builds a record's address, and every link to it, from the code, so a
 * record without one is left out of entities.json and places.json, of
 * the link files and of the counts shown before a publish.
 *
 * @version v0.12.0
 */
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

/** True for a code that is neither NULL nor empty: NULL compared with '' is NULL, which a WHERE refuses. */
export function hasCode(code: SQLWrapper): SQL {
  return sql`${code} <> ''`;
}

// @version v0.12.0
