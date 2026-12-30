/**
 * Volume Entries Server Helpers
 *
 * This module deals with the read and write side of the `entries`
 * table — the per-volume list of segmentation entries that the
 * segmentation viewer paints over the IIIF canvas. `loadEntries`
 * returns every entry for a volume in `position` order, falling back
 * to a synthetic auto-entry pinned to page one when the volume has
 * never been segmented; that fallback matches the initial-state
 * contract (auto-boundary on page 1, type unset) so the viewer always has a
 * starting boundary to render.
 *
 * `saveEntries` implements the additive-diff save the viewer drives
 * on autosave. It loads the existing ids, partitions the incoming
 * payload into UPDATE / INSERT / DELETE buckets, only touches the
 * segmentation-relevant columns on UPDATE so description data written
 * separately is preserved, and writes the whole outline in one D1 batch,
 * so either all of the save is stored or none of it. The rows go in as
 * JSON lists, so the number of statements does not grow with the number
 * of entries.
 * An entry the save deletes that has an open description task, or is
 * covered by an open description creation task, has the task withdrawn, by the program label `Fisqua (resegmentation)` with
 * the note "Entry removed when the volume was resegmented", in the same
 * batch as the delete; a closed task is left as it is. A caller may put
 * guards first in the batch (`guards`), so a save by someone who no
 * longer holds the volume's task writes nothing. One such guard is
 * `composePagesUnchangedGuard`: an outline drawn on pages that have
 * since been renumbered (`volumes.pages_revision`) is not written over
 * the ranges moved with them (`PagesChangedError`). A save that would
 * delete an entry an open record proposal cites is refused before
 * anything is written (`EntryCitedError`, naming the proposals), and
 * the batch checks the same again as it runs
 * (`entry-citations.server.ts`).
 * `validateEntries` enforces the per-entry invariants (non-empty id,
 * matching `volumeId`, `position >= 0`, `startPage >= 1`, `startY` /
 * `endY` in `[0, 1]`, type from the closed enum), and that no entry is
 * named twice, before any SQL runs,
 * so a malformed payload fails fast with a useful message rather than
 * surfacing as a CHECK violation deep in the batch. An entry whose end
 * is not after its start (`endsBeforeStart`) is refused as well, unless
 * that is the range already stored, which must not stop the volume's
 * other changes from being saved.
 *
 * @version v0.12.0
 */
import { and, eq, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { comments, entries, volumes } from "../db/schema";
import { answersPin } from "./comments.server";
import type { Entry } from "./boundary-types";
import { ENTRY_TYPES } from "./validation/enums";
import { composeProgramWithdrawWhere, orphanDescriptionTasksSql } from "./tasks/envelope.server";
import { DESCRIPTION_KIND } from "./tasks/types";
import { orphanPromotionTasksSql } from "./tasks/kinds/promotion.server";
import { composeEntriesUncitedGuard, ENTRY_CITED, EntryCitedError, openCitingProposals } from "./entry-citations.server";
import { composeBatchGuard, isBatchGuardError } from "./batch-guard.server";
import { endsBeforeStart } from "./pages/entry-ends";
import { sameRange } from "./pages/entry-gap.server";
import { rawBatchItem } from "./pipeline/callback.server";
import { jsonChunks } from "./promote/promote.server";

/** The note and program label of a description task withdrawn because its entry was removed. */
export const RESEGMENTATION_NOTE = "Entry removed when the volume was resegmented";
export const RESEGMENTATION_LABEL = "Fisqua (resegmentation)";

/** The code of the guard that the volume's pages are the ones the outline was drawn on. */
export const PAGES_CHANGED = "pages_changed";

/** A save refused by that guard. */
export class PagesChangedError extends Error {
  constructor() {
    super(PAGES_CHANGED);
    this.name = "PagesChangedError";
  }
}

/** Fails its batch when the volume's pages were changed after `revision` was read. */
export function composePagesUnchangedGuard(db: DrizzleD1Database<any>, tenantId: string, volumeId: string, revision: number): BatchItem<"sqlite"> {
  return composeBatchGuard(
    db,
    sql`EXISTS (SELECT 1 FROM volumes w WHERE w.tenant_id = ${tenantId} AND w.id = ${volumeId} AND w.pages_revision = ${revision})`,
    PAGES_CHANGED,
  );
}

/**
 * Load all entries for a volume, ordered by position.
 * If no entries exist, returns a single auto-entry at page 1
 * (the initial state: auto-boundary on page 1, type unset).
 */
export async function loadEntries(
  db: DrizzleD1Database<any>,
  volumeId: string
): Promise<Entry[]> {
  const rows = await db
    .select()
    .from(entries)
    .where(eq(entries.volumeId, volumeId))
    .orderBy(entries.position)
    .all();

  if (rows.length > 0) {
    return rows.map(rowToEntry);
  }

  // No entries -- return default auto-entry at page 1
  const now = Date.now();
  return [
    {
      id: crypto.randomUUID(),
      volumeId,
      parentId: null,
      position: 0,
      startPage: 1,
      startY: 0,
      endPage: null,
      endY: null,
      type: null,
      subtype: null,
      title: null,
      modifiedBy: null,
      translatedTitle: null,
      resourceType: null,
      dateExpression: null,
      dateStart: null,
      dateEnd: null,
      extent: null,
      scopeContent: null,
      language: null,
      descriptionNotes: null,
      internalNotes: null,
      descriptionLevel: null,
      descriptionStatus: null,
      assignedDescriber: null,
      assignedDescriptionReviewer: null,
      createdAt: now,
      updatedAt: now,
    },
  ];
}

/**
 * Diff-based save for entries in a volume.
 *
 * Strategy: load existing entry IDs, partition incoming entries into
 * update (ID exists), insert (new ID), delete (ID missing from incoming).
 * UPDATE only touches segmentation-relevant fields, preserving description
 * data that may have been written separately.
 *
 * Everything goes in one batch, so a refused save writes nothing.
 */
export async function saveEntries(
  db: DrizzleD1Database<any>,
  volumeId: string,
  entriesToSave: Entry[],
  /** Statements put first in the batch, such as a guard that the saver still holds the volume's task. */
  guards: BatchItem<"sqlite">[] = [],
): Promise<void> {
  // Validate entries shape
  validateEntries(entriesToSave, volumeId);

  const now = Date.now();

  // An entry inherits its tenant from its parent volume. Resolve it once
  // so every inserted row carries tenant_id explicitly (the schema has no
  // default). Every entry in the payload shares this volumeId
  // (validateEntries enforces it), so one lookup suffices.
  const volumeRow = await db
    .select({ tenantId: volumes.tenantId })
    .from(volumes)
    .where(eq(volumes.id, volumeId))
    .get();
  if (!volumeRow) {
    throw new Error(`saveEntries: volume ${volumeId} not found`);
  }
  const tenantId = volumeRow.tenantId;

  // 1. Load existing entry IDs for this volume
  const existingRows = await db
    .select({ id: entries.id, startPage: entries.startPage, startY: entries.startY, endPage: entries.endPage, endY: entries.endY })
    .from(entries)
    .where(eq(entries.volumeId, volumeId))
    .all();
  const existingIds = new Set(existingRows.map((r) => r.id));
  const stored = new Map(existingRows.map((r) => [r.id, r]));
  for (const e of entriesToSave) {
    const was = stored.get(e.id);
    // An end left out of the payload stays as it is stored.
    const kept = <K extends "endPage" | "endY">(key: K) => (e[key] === undefined ? (was?.[key] ?? null) : e[key]);
    const range = { startPage: e.startPage, startY: e.startY, endPage: kept("endPage"), endY: kept("endY") };
    if (endsBeforeStart(range) && !(was && sameRange(was, range))) throw new Error("an entry ends before it starts");
  }

  // 2. Partition incoming entries
  const incomingIds = new Set(entriesToSave.map((e) => e.id));

  const toUpdate: Entry[] = [];
  const toInsert: Entry[] = [];
  for (const e of entriesToSave) {
    if (existingIds.has(e.id)) {
      toUpdate.push(e);
    } else {
      toInsert.push(e);
    }
  }

  const toDeleteIds = [...existingIds].filter((id) => !incomingIds.has(id));
  // An empty outline removes every entry of the volume as the batch runs, one added since they were read included.
  const clearing = entriesToSave.length === 0;
  const deletes = clearing || toDeleteIds.length > 0;

  // An entry an open record proposal cites is not deleted: the save is
  // refused, naming the proposals, before anything is written. The batch
  // asks again, so a proposal filed meanwhile stops it as well.
  const deletingSql = clearing
    ? sql`SELECT x.id FROM entries x WHERE x.volume_id = ${volumeId}`
    : sql`SELECT value FROM json_each(${JSON.stringify(toDeleteIds)})`;
  const cited = () => openCitingProposals(db, deletingSql);
  if (deletes) {
    const names = await cited();
    if (names.length > 0) throw new EntryCitedError(names);
  }

  // 3. The statements
  const statements: BatchItem<"sqlite">[] = [];

  if (deletes) {
    statements.push(
      composeEntriesUncitedGuard(db, deletingSql),
      // A reply to a comment on a page of this volume, stored on the entry (as before 0.12.0),
      // moves to the page, so it stays with its thread when the entry goes.
      db
        .update(comments)
        .set({ entryId: null, pageId: sql`(SELECT p.page_id FROM comments p WHERE p.id = ${comments.parentId})` })
        .where(and(sql`${comments.entryId} IN (${deletingSql})`, answersPin)),
      db.delete(entries).where(and(eq(entries.volumeId, volumeId), sql`${entries.id} IN (${deletingSql})`)),
      // The withdrawal finds the tasks when the batch runs, so a task filed
      // after this save read the entries is withdrawn too.
      ...composeProgramWithdrawWhere(db, {
        which: sql`(${orphanDescriptionTasksSql(tenantId, volumeId, DESCRIPTION_KIND)}) OR (${orphanPromotionTasksSql(tenantId, volumeId)})`,
        note: RESEGMENTATION_NOTE,
        actorLabel: RESEGMENTATION_LABEL,
        now,
      }),
    );
  }

  const at = (key: string) => sql.raw(`json_extract(j.value, '$.${key}')`);

  // The stored entries -- only segmentation-relevant fields. A field left
  // out of the payload stays as it is stored, and so does a height that
  // only differs in the last digit, which it can lose on its way through
  // JSON.
  const kept = (column: string, key: string) => sql`CASE WHEN json_type(j.value, ${sql.raw(`'$.${key}'`)}) IS NULL THEN ${sql.raw(`entries.${column}`)} ELSE ${at(key)} END`;
  const height = (column: string, key: string) =>
    sql`CASE WHEN ABS(${sql.raw(`entries.${column}`)} - ${at(key)}) < 1e-9 THEN ${sql.raw(`entries.${column}`)} ELSE ${kept(column, key)} END`;
  const updates = toUpdate.map((e) => ({
    id: e.id,
    parentId: e.parentId,
    position: e.position,
    startPage: e.startPage,
    startY: e.startY,
    endPage: e.endPage,
    endY: e.endY,
    type: e.type,
    modifiedBy: e.modifiedBy,
  }));
  for (const part of jsonChunks(updates)) {
    statements.push(
      rawBatchItem(
        db,
        sql`UPDATE entries SET parent_id = ${kept("parent_id", "parentId")}, position = ${at("position")}, start_page = ${at("startPage")},
            start_y = ${height("start_y", "startY")}, end_page = ${kept("end_page", "endPage")}, end_y = ${height("end_y", "endY")},
            type = ${kept("type", "type")}, modified_by = ${kept("modified_by", "modifiedBy")}, updated_at = ${now}
          FROM json_each(${part}) j
          WHERE entries.volume_id = ${volumeId} AND entries.id = ${at("id")}`,
      ),
    );
  }

  // The new entries, with every field, description included.
  for (const part of jsonChunks(toInsert)) {
    statements.push(
      rawBatchItem(
        db,
        sql`INSERT INTO entries (id, tenant_id, volume_id, parent_id, position, start_page, start_y, end_page, end_y, type, title, modified_by,
            translated_title, resource_type, date_expression, date_start, date_end, extent, scope_content, language, description_notes,
            internal_notes, description_level, description_status, created_at, updated_at)
          SELECT ${at("id")}, ${tenantId}, ${volumeId}, ${at("parentId")}, ${at("position")}, ${at("startPage")}, ${at("startY")}, ${at("endPage")},
            ${at("endY")}, ${at("type")}, ${at("title")}, ${at("modifiedBy")}, ${at("translatedTitle")}, ${at("resourceType")},
            ${at("dateExpression")}, ${at("dateStart")}, ${at("dateEnd")}, ${at("extent")}, ${at("scopeContent")}, ${at("language")},
            ${at("descriptionNotes")}, ${at("internalNotes")},
            CASE WHEN json_type(j.value, '$.descriptionLevel') IS NULL THEN 'item' ELSE ${at("descriptionLevel")} END,
            CASE WHEN json_type(j.value, '$.descriptionStatus') IS NULL THEN 'unassigned' ELSE ${at("descriptionStatus")} END,
            ${at("createdAt")}, ${now}
          FROM json_each(${part}) j`,
      ),
    );
  }

  // 4. Nothing to do
  if (statements.length === 0) return;

  // 5. One batch: all of it or none
  try {
    await db.batch([...guards, ...statements] as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  } catch (err) {
    if (isBatchGuardError(err, ENTRY_CITED)) throw new EntryCitedError(await cited());
    if (isBatchGuardError(err, PAGES_CHANGED)) throw new PagesChangedError();
    throw err;
  }
}

/**
 * Validate that the entries array has the expected shape.
 * Throws if validation fails.
 */
function validateEntries(entriesToSave: Entry[], volumeId: string): void {
  if (!Array.isArray(entriesToSave)) {
    throw new Error("entries must be an array");
  }

  const named = new Set<string>();
  for (const entry of entriesToSave) {
    if (typeof entry.id !== "string" || entry.id.length === 0) {
      throw new Error("each entry must have a non-empty string id");
    }
    if (named.has(entry.id)) throw new Error("an entry is named twice");
    named.add(entry.id);
    if (entry.volumeId !== volumeId) {
      throw new Error("entry volumeId must match the target volumeId");
    }
    if (typeof entry.position !== "number" || entry.position < 0) {
      throw new Error("each entry must have a non-negative position");
    }
    if (typeof entry.startPage !== "number" || entry.startPage < 1) {
      throw new Error("each entry must have a positive startPage");
    }
    if (typeof entry.startY !== "number" || entry.startY < 0 || entry.startY > 1) {
      throw new Error("each entry must have a startY between 0 and 1");
    }
    if (entry.endY !== null && entry.endY !== undefined) {
      if (typeof entry.endY !== "number" || entry.endY < 0 || entry.endY > 1) {
        throw new Error("endY must be a number between 0 and 1, or null");
      }
    }
    if (entry.type !== null && !(ENTRY_TYPES as readonly string[]).includes(entry.type)) {
      throw new Error(`invalid entry type: ${entry.type}`);
    }
  }
}

/**
 * Convert a DB row to an Entry object.
 */
function rowToEntry(row: typeof entries.$inferSelect): Entry {
  return {
    id: row.id,
    volumeId: row.volumeId,
    parentId: row.parentId,
    position: row.position,
    startPage: row.startPage,
    startY: row.startY,
    endPage: row.endPage,
    endY: row.endY,
    type: row.type,
    subtype: row.subtype,
    title: row.title,
    modifiedBy: row.modifiedBy,
    translatedTitle: row.translatedTitle,
    resourceType: row.resourceType,
    dateExpression: row.dateExpression,
    dateStart: row.dateStart,
    dateEnd: row.dateEnd,
    extent: row.extent,
    scopeContent: row.scopeContent,
    language: row.language,
    descriptionNotes: row.descriptionNotes,
    internalNotes: row.internalNotes,
    descriptionLevel: row.descriptionLevel,
    descriptionStatus: row.descriptionStatus,
    // Who describes and reviews an entry lives on its description task;
    // the outline does not carry it.
    assignedDescriber: null,
    assignedDescriptionReviewer: null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// @version v0.12.0
