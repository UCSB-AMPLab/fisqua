/**
 * Whether two function terms can be merged, and the guard that holds it
 *
 * This module deals with the state two vocabulary terms must be in for
 * one to be merged into the other, shared by the two places a merge is
 * made: the vocabulary review and the function's page. A merge takes two
 * distinct terms of the acting federation, neither merged into another
 * nor deprecated; the review, whose card pairs a proposed term with an
 * approved one, also requires that pairing, in either survivor
 * direction (`mergeRefusal`). A term read in any other state answers
 * `conflict`: a page read before another merge, approval or rejection of
 * the pair is stale, and merging from it could close a circle (each term
 * merged into the other) or undo a ruling made since.
 *
 * The merge's batch opens with `composeTermsAsReadGuard`, which stops it
 * whole unless both terms still hold the status read, unmerged, in the
 * federation, whether or not the merge moves any entity: a merge,
 * approval or rejection landing between the read and the batch refuses
 * it, and `isTermsMovedError` tells that refusal apart. The function
 * page's save uses the same guard for the one term it writes, so a save
 * from a page read before a merge or ruling on the term writes nothing.
 *
 * The page's save carries the editable fields as the form loaded them
 * (`EditableAsRead`) and its batch opens with `composeEditableAsReadGuard`,
 * which compares each of them with the stored row: a rename or ruling in
 * the same second as the load still refuses a stale save, and a recount,
 * which writes no editable field, refuses none. A split takes the same
 * term-state guard as a merge and `composeSelectionOnTermGuard`, which
 * refuses it whole unless every entity it was confirmed for is still on
 * its source. A merge or split of every entity on the term ("select
 * all", with any unticked entities excluded) takes
 * `composeAllOnTermGuard` instead, which refuses it unless their number
 * is still the one the dialog showed and every excluded entity is still
 * on the term. Every refusal of
 * these guards is told apart by `isTermsMovedError`.
 *
 * A term is deprecated on its own only while it is unmerged, not yet
 * deprecated, and in the status the page that asks showed
 * (`deprecationWhere`); the update writes nothing otherwise, and the
 * action answers `conflict`.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { and, eq, isNull, ne, sql, type SQL } from "drizzle-orm";
import { entities, vocabularyTerms } from "../db/schema";
import { composeBatchGuard, isBatchGuardError } from "./batch-guard.server";

/** A term as the merge read it. */
export interface TermAsRead {
  id: string;
  status: string;
  mergedInto: string | null;
}

const TERMS_MOVED = "terms_moved";

/** Why a merge of `source` into `target` cannot be made, or null when it can (module header). */
export function mergeRefusal(source: TermAsRead | undefined, target: TermAsRead | undefined, opts: { reviewPairing?: boolean } = {}): "conflict" | null {
  if (!source || !target || source.id === target.id) return "conflict";
  const open = (t: TermAsRead) => t.mergedInto === null && t.status !== "deprecated";
  if (!open(source) || !open(target)) return "conflict";
  if (opts.reviewPairing) {
    const statuses = [source.status, target.status].sort().join("+");
    if (statuses !== "approved+proposed") return "conflict";
  }
  return null;
}

/** A guard, for the front of a merge's batch, that both terms still hold the status read, unmerged, in `federationId`. */
export function composeTermsAsReadGuard(db: DrizzleD1Database<any>, federationId: string, terms: readonly TermAsRead[]): BatchItem<"sqlite"> {
  const held = terms.map(
    (t) =>
      sql`EXISTS (SELECT 1 FROM ${vocabularyTerms} WHERE ${vocabularyTerms.id} = ${t.id} AND ${vocabularyTerms.federationId} = ${federationId} AND ${vocabularyTerms.mergedInto} IS NULL AND ${vocabularyTerms.status} = ${t.status})`,
  );
  return composeBatchGuard(db, sql.join(held, sql` AND `), TERMS_MOVED);
}

/** The fields a function term's edit form edits, as the form loaded them. */
export interface EditableAsRead {
  canonical: string;
  category: string | null;
  status: string;
  notes: string | null;
}

/** The editable fields of `term`, in the shape the form carries them. */
export function editableOf(term: EditableAsRead): EditableAsRead {
  return { canonical: term.canonical, category: term.category ?? null, status: term.status, notes: term.notes ?? null };
}

/** The snapshot a save submitted (`asRead`), or null when it is missing or malformed. */
export function parseEditableAsRead(raw: unknown): EditableAsRead | null {
  if (typeof raw !== "string") return null;
  let v: any;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  const nullableText = (x: unknown) => x === null || typeof x === "string";
  if (!v || typeof v !== "object" || typeof v.canonical !== "string" || typeof v.status !== "string" || !nullableText(v.category) || !nullableText(v.notes)) return null;
  return { canonical: v.canonical, category: v.category, status: v.status, notes: v.notes };
}

/** Whether every editable field of `term` is the one in `asRead`. */
export function sameEditable(term: EditableAsRead, asRead: EditableAsRead): boolean {
  const t = editableOf(term);
  return t.canonical === asRead.canonical && t.category === asRead.category && t.status === asRead.status && t.notes === asRead.notes;
}

/**
 * A guard, for the front of a save's batch, that term `id` is unmerged
 * and every field the form edits still holds the value the form loaded:
 * any write to them since, in whatever second, refuses the save, while a
 * write to the term's count alone does not.
 */
export function composeEditableAsReadGuard(db: DrizzleD1Database<any>, federationId: string, id: string, asRead: EditableAsRead): BatchItem<"sqlite"> {
  return composeBatchGuard(
    db,
    sql`EXISTS (SELECT 1 FROM ${vocabularyTerms} WHERE ${vocabularyTerms.id} = ${id} AND ${vocabularyTerms.federationId} = ${federationId} AND ${vocabularyTerms.mergedInto} IS NULL AND ${vocabularyTerms.canonical} = ${asRead.canonical} AND ${vocabularyTerms.category} IS ${asRead.category} AND ${vocabularyTerms.status} = ${asRead.status} AND ${vocabularyTerms.notes} IS ${asRead.notes})`,
    TERMS_MOVED,
  );
}

/**
 * A guard, for the front of a split's batch, that every entity of `ids`
 * (distinct) is still on term `termId` within `scope`: one whose function
 * changed since the split was confirmed refuses it whole.
 */
export function composeSelectionOnTermGuard(db: DrizzleD1Database<any>, termId: string, scope: SQL | undefined, ids: readonly string[]): BatchItem<"sqlite"> {
  return composeBatchGuard(
    db,
    sql`(SELECT COUNT(*) FROM ${entities} WHERE ${scope ?? sql`1`} AND ${entities.primaryFunctionId} = ${termId} AND ${entities.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))) = ${ids.length}`,
    TERMS_MOVED,
  );
}

/**
 * A guard, for the front of a merge's or split's batch that moves every
 * entity of term `termId` within `scope` but the `excluded` ones ("select
 * all", then some unticked), that their number is still `expected`, the
 * count the dialog showed, and that every excluded entity is still on
 * the term: one that arrived or left since refuses it whole. The move
 * itself is one set-based statement on the term (`exceptExcluded`), and
 * the exclusions travel as one JSON parameter, so no number of entities
 * reaches the statement's parameter limit.
 */
export function composeAllOnTermGuard(db: DrizzleD1Database<any>, termId: string, scope: SQL | undefined, expected: number, excluded: readonly string[] = []): BatchItem<"sqlite"> {
  return composeBatchGuard(db, allOnTermAsShownSql(termId, scope, expected, excluded), TERMS_MOVED);
}

function allOnTermAsShownSql(termId: string, scope: SQL | undefined, expected: number, excluded: readonly string[]): SQL {
  const onTerm = sql`${scope ?? sql`1`} AND ${entities.primaryFunctionId} = ${termId}`;
  return sql`(SELECT COUNT(*) FROM ${entities} WHERE ${onTerm}) = ${expected} AND (SELECT COUNT(*) FROM ${entities} WHERE ${onTerm} AND ${entities.id} IN (SELECT value FROM json_each(${JSON.stringify(excluded)}))) = ${excluded.length}`;
}

/** Whether term `termId` still holds `expected` entities within `scope`, the `excluded` ones among them: what `composeAllOnTermGuard` holds the batch to. */
export async function allOnTermAsShown(db: DrizzleD1Database<any>, termId: string, scope: SQL | undefined, expected: number, excluded: readonly string[]): Promise<boolean> {
  const row = await db.select({ ok: sql<number>`CASE WHEN ${allOnTermAsShownSql(termId, scope, expected, excluded)} THEN 1 ELSE 0 END` }).from(sql`(SELECT 1)`).get();
  return Number(row?.ok) === 1;
}

/** The condition that leaves the `excluded` entities out of a set-based move, or undefined when there are none. */
export function exceptExcluded(excluded: readonly string[]): SQL | undefined {
  return excluded.length > 0 ? sql`${entities.id} NOT IN (SELECT value FROM json_each(${JSON.stringify(excluded)}))` : undefined;
}

/** The condition of a standalone deprecation of `id`, shown in `statusAsRead` (module header). */
export function deprecationWhere(federationId: string, id: string, statusAsRead: string): SQL {
  return and(
    eq(vocabularyTerms.id, id),
    eq(vocabularyTerms.federationId, federationId),
    isNull(vocabularyTerms.mergedInto),
    ne(vocabularyTerms.status, "deprecated"),
    sql`${vocabularyTerms.status} = ${statusAsRead}`,
  )!;
}

/** How many rows a D1 write changed (0 when the result carries no count). */
export function rowsChanged(result: unknown): number {
  return (result as { meta?: { changes?: number } }).meta?.changes ?? 0;
}

/** Whether a failed batch was stopped by `composeTermsAsReadGuard`. */
export function isTermsMovedError(err: unknown): boolean {
  return isBatchGuardError(err, TERMS_MOVED);
}

// @version v0.12.0
