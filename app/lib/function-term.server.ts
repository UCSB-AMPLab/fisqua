/**
 * A person's primary function and its vocabulary term
 *
 * This module deals with which term of the federation's vocabulary a
 * typed primary function names, the way the entity editor resolves one
 * the typeahead did not pick: an unmerged term whose name is the text,
 * case and accents aside (`foldName`); else a new term, proposed by the
 * person who typed it; and none for an empty text. The entity editor
 * and an approved record proposal both use it, so `primary_function_id`
 * always follows `primary_function`.
 *
 * The lookup before the batch reads the candidates and compares them
 * folded. When none matches, the new term is written in the caller's
 * batch, and only while no term of that name exists as the batch runs
 * (`insert`, compared with SQLite's `lower()`); the record names the
 * term by a subquery that reads it then (`idSql`), so two approvals of
 * one new office at once end with one term. `id` is the term the lookup
 * found, or the id the new term takes when the insert writes it. A
 * caller may add a condition the insert is written under (`when`): the
 * entity editor passes its record's version, so a save that loses to
 * another edit writes no term.
 *
 * `composeTermCounts` gives the statements that recount the entities of
 * the terms an entity left and joined, for the batch that moved it,
 * after the entity's update. A term's `entity_count` is the number of
 * entities in the federation whose primary function it is, whichever
 * workspace owns them, since the term is the federation's (a merged or
 * deprecated term included, while entities still name it). The caller
 * names its federation: only a term of that federation is written, and
 * only that federation's entities are counted. Every writer
 * of the count uses these statements inside its own batch, each count
 * read by a subquery as the batch runs, so no writer leaves a count it
 * read before another's batch. The page of a term shows the entities a
 * workspace sees, counted apart from this.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { and, eq, getTableColumns, isNull, sql, type SQL } from "drizzle-orm";
import { entities, vocabularyTerms } from "../db/schema";
import { foldName } from "./fold-name";

export interface FunctionTerm {
  /** The term found, or the id a new term takes; null for an empty text. */
  id: string | null;
  /** The new term, written only while none of its name exists; null when one was found. */
  insert: BatchItem<"sqlite"> | null;
  /** The term's id as the batch reads it; null for an empty text. */
  idSql: SQL | null;
}

/** The term a typed function names (module header). */
export async function resolveFunctionTerm(
  db: DrizzleD1Database<any>,
  federationId: string,
  text: string | null | undefined,
  proposedBy: string,
  now: number,
  /** A condition the new term is written under besides its name being free: the record's version, say, so a save that loses writes no term. */
  when?: SQL,
): Promise<FunctionTerm> {
  const t = text?.trim();
  if (!t) return { id: null, insert: null, idSql: null };
  const folded = foldName(t);
  // Folding can shorten a name by its combining marks, never lengthen it.
  const candidates = await db
    .select({ id: vocabularyTerms.id, canonical: vocabularyTerms.canonical })
    .from(vocabularyTerms)
    .where(and(eq(vocabularyTerms.federationId, federationId), isNull(vocabularyTerms.mergedInto), sql`length(${vocabularyTerms.canonical}) BETWEEN ${folded.length} AND ${t.length * 2}`))
    .orderBy(vocabularyTerms.createdAt, vocabularyTerms.id)
    .all();
  const held = candidates.find((c) => foldName(c.canonical) === folded);
  if (held) return { id: held.id, insert: null, idSql: sql`${held.id}` };
  const id = crypto.randomUUID();
  const sameName = sql`${vocabularyTerms.federationId} = ${federationId} AND ${vocabularyTerms.mergedInto} IS NULL AND lower(${vocabularyTerms.canonical}) = lower(${t})`;
  const values: Record<string, unknown> = { id, federationId, canonical: t, category: null, status: "proposed", mergedInto: null, entityCount: 0, proposedBy, createdAt: now, updatedAt: now };
  const list = sql.join(
    Object.keys(getTableColumns(vocabularyTerms)).map((k) => (values[k] === undefined || values[k] === null ? sql`NULL` : sql`${values[k]}`)),
    sql`, `,
  );
  return {
    id,
    insert: db.insert(vocabularyTerms).select(sql`SELECT ${list} WHERE NOT EXISTS (SELECT 1 FROM ${vocabularyTerms} WHERE ${sameName})${when ? sql` AND ${when}` : sql``}`),
    idSql: sql`(SELECT ${vocabularyTerms.id} FROM ${vocabularyTerms} WHERE ${sameName} ORDER BY ${vocabularyTerms.createdAt}, ${vocabularyTerms.id} LIMIT 1)`,
  };
}

/** Recounts the entities of `federationId` naming each of its terms given (an id, or its id as the batch reads it), for the batch after the entity's update. */
export function composeTermCounts(db: DrizzleD1Database<any>, federationId: string, termIds: readonly (string | SQL | null | undefined)[], now: number): BatchItem<"sqlite">[] {
  const seen = new Set<string>();
  const out: BatchItem<"sqlite">[] = [];
  for (const id of termIds) {
    if (!id) continue;
    if (typeof id === "string") {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    out.push(
      db
        .update(vocabularyTerms)
        .set({ entityCount: sql`(SELECT COUNT(*) FROM ${entities} WHERE ${entities.federationId} = ${federationId} AND ${entities.primaryFunctionId} = ${vocabularyTerms.id})`, updatedAt: now })
        .where(sql`${vocabularyTerms.id} = ${id} AND ${vocabularyTerms.federationId} = ${federationId}`),
    );
  }
  return out;
}

// @version v0.12.0
