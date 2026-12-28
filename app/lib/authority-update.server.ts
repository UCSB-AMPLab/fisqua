/**
 * Entity and place field updates, guarded and journalled
 *
 * This module deals with the one way a person's change to an existing
 * entity's or place's fields is written: the record pages' edit forms,
 * an approved record proposal that changes a shared record, and a run
 * that applies a name-form ruling, or reverts one, all go through
 * `composeAuthorityUpdate`.
 *
 * It returns the batch items of the save, in order:
 *
 *   1. the journal's `update` row of the fields that changed, written
 *      only while the record still holds the version read
 *      (`composeGuardedJournalEntry` under the update's own condition),
 *      so a save that lost the race leaves no row; none when nothing
 *      changed;
 *   2. the caller's statements that belong between the row and the
 *      update (the entity's function rows, say);
 *   3. the update itself, conditioned on the record's id, the
 *      workspace's scope and `updated_at` as read, which sets the new
 *      fields, `updated_by` and `updated_at`.
 *
 * The update is last, so a caller reading the batch's results finds its
 * change count at the end: zero means another save landed first. A
 * caller that cannot read the results (a task's hook, whose batch the
 * envelope sends) puts `composeRecordUnchangedGuard` ahead of the items,
 * which stops the whole batch when the record has moved.
 *
 * The journal row carries the task and its approver when a task's
 * approval writes the change, the run and the task it cites when a run
 * writes it, and `userId` is whoever the change is credited to: the
 * person saving, the person who proposed it, or the person who started
 * the run.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { and, eq, sql } from "drizzle-orm";
import { entities, places } from "../db/schema";
import { authorityScope, type AuthorityRecordType } from "./authority-ownership.server";
import { computeDiff } from "./changelog.server";
import { composeGuardedJournalEntry } from "./stewardship.server";
import { composeBatchGuard } from "./batch-guard.server";

export interface AuthorityUpdateJournal {
  userId: string;
  note?: string | null;
  /** The new version, past the one read (`nextVersion`). */
  now: number;
  taskId?: string | null;
  reviewedBy?: string | null;
  /** The run the write belongs to, and the query task whose ruling it applies. */
  runId?: string | null;
  citedTaskId?: string | null;
}

export interface AuthorityUpdateInput {
  recordType: AuthorityRecordType;
  federationId: string;
  /** The workspace whose scope the record must be in. */
  tenantId: string;
  id: string;
  /** `updated_at` as read; the save is written only while the record holds it. */
  readUpdatedAt: number;
  /** The record as read, for the diff (with any derived field the caller diffs, such as the function lines). */
  before: Record<string, unknown>;
  /** The columns to write. */
  fields: Record<string, unknown>;
  /** What the diff compares against `before`, when it differs from `fields`; `fields` otherwise. */
  diffAfter?: Record<string, unknown>;
  journal: AuthorityUpdateJournal;
  /** Statements that go between the journal row and the update. */
  between?: BatchItem<"sqlite">[];
}

const tableOf = (t: AuthorityRecordType) => (t === "entity" ? entities : places);

/** The guarded save of a record's fields and its journal row, the update last (module header). */
export function composeAuthorityUpdate(db: DrizzleD1Database<any>, p: AuthorityUpdateInput): BatchItem<"sqlite">[] {
  const table = tableOf(p.recordType);
  const saveWhere = and(authorityScope(table, p.federationId, p.tenantId), eq(table.id, p.id), eq(table.updatedAt, p.readUpdatedAt))!;
  const diff = computeDiff(p.before, p.diffAfter ?? p.fields);
  return [
    ...(diff
      ? [
          composeGuardedJournalEntry(
            db,
            {
              recordId: p.id,
              recordType: p.recordType,
              userId: p.journal.userId,
              kind: "update",
              diff,
              note: p.journal.note ?? null,
              now: p.journal.now,
              taskId: p.journal.taskId ?? null,
              reviewedBy: p.journal.reviewedBy ?? null,
              runId: p.journal.runId ?? null,
              citedTaskId: p.journal.citedTaskId ?? null,
            },
            sql`EXISTS (SELECT 1 FROM ${table} WHERE ${saveWhere})`,
          ),
        ]
      : []),
    ...(p.between ?? []),
    (db.update(table) as any).set({ ...p.fields, updatedBy: p.journal.userId, updatedAt: p.journal.now }).where(saveWhere),
  ];
}

/** The code of the guard that stops a batch when the record has moved since it was read. */
export const RECORD_MOVED = "record_moved";

/** A guard, for the front of a batch, that stops it unless the record still holds the version read. */
export function composeRecordUnchangedGuard(db: DrizzleD1Database<any>, recordType: AuthorityRecordType, id: string, readUpdatedAt: number): BatchItem<"sqlite"> {
  const table = tableOf(recordType);
  return composeBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${table} WHERE ${table.id} = ${id} AND ${table.updatedAt} = ${readUpdatedAt} AND ${table.mergedInto} IS NULL)`, RECORD_MOVED);
}

// @version v0.12.0
