/**
 * The Sources of an Entity Outside Its Page
 *
 * This module deals with the names that an entity's sources give away. A
 * merge or a split adds a line with the other record's name and code
 * (`provenance-line.ts`), and an entity the federation shares can name
 * one that belongs to a single workspace. An export for other
 * workspaces, or the list of possible duplicates in one of them, must
 * not carry that name. The entity's own page and its history look the
 * record up for their reader instead (`record-history.server.ts`).
 *
 * `withReadableSources` gives the rows back with "another record" for
 * the name and code of every record the workspaces given cannot open.
 * The text of an entity one of those workspaces owns is left as it is,
 * and so is every text when the federation has no workspace besides
 * them. A name is kept only while a record they can open has its code.
 * The stored text is not changed.
 *
 * @version v0.12.0
 */
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { entities, tenants } from "../db/schema";
import { authorityScope } from "./authority-ownership.server";
import { idsOf } from "./tasks/by-id";
import { codesNamed, provenanceOf, withoutUnknownNames } from "./provenance-line";

export async function withReadableSources<R extends { tenantId: string | null; sources: string | null }>(
  db: DrizzleD1Database<any>,
  federationId: string,
  tenantIds: readonly string[],
  rows: R[],
): Promise<R[]> {
  const naming = rows.filter((r) => r.sources !== null && r.tenantId === null && provenanceOf(r.sources)?.length !== 1);
  if (naming.length === 0) return rows;
  const outside = await db.select({ id: tenants.id }).from(tenants).where(and(eq(tenants.federationId, federationId), notInArray(tenants.id, sql`(${idsOf(tenantIds)})`))).limit(1).get();
  if (!outside) return rows;
  const codes = [...new Set(naming.flatMap((r) => codesNamed(r.sources!)))];
  const known = await db
    .select({ code: entities.entityCode })
    .from(entities)
    .where(and(authorityScope(entities, federationId, tenantIds), inArray(entities.entityCode, sql`(SELECT value FROM json_each(${JSON.stringify(codes)}))`)))
    .all();
  const readable = new Set(known.flatMap((r) => (r.code === null ? [] : [r.code])));
  const written = new Set(naming);
  return rows.map((r) => (written.has(r) ? { ...r, sources: withoutUnknownNames(r.sources!, readable) } : r));
}

// @version v0.12.0
