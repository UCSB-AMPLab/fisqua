/**
 * Entity and place creation, stamped and journalled
 *
 * This module deals with the one way the app makes a new entity or a
 * new place for a person: the new-entity and new-place forms, the new
 * sibling of a split, and an accepted proposal of a ruling all go
 * through it.
 *
 * `composeEntityCreate` and `composePlaceCreate` each return two batch
 * items: the insert, with `createdBy` and `updatedBy` set to the acting
 * user (migration 0137), and the `create` row of the stewardship
 * journal, whose diff is the snapshot of the whole row as it is stored
 * (`createSnapshotDiff`), the same contract
 * as the `delete` snapshot. `storedRowOf` (`stewardship.server.ts`)
 * makes that row before the insert: every column of the table, with the value given, or else the
 * schema's default (`legacyIds` `"[]"`, `knownOnlyFromRelation` false),
 * or else NULL. The insert writes that row, so the snapshot and the
 * stored row cannot differ. The
 * caller puts both in the batch that makes the record, so a refused
 * insert (a code another record of the federation holds, a batch guard
 * that fails) leaves no `create` row. Hand edits carry no run, so
 * `run_id` is NULL; a ruling passes its provenance line as the row's
 * note.
 *
 * The values type leaves out the two stamps, so a caller cannot set
 * them to anyone but the actor.
 *
 * @version v0.10.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { entities, places } from "../db/schema";
import { composeJournalEntry, createSnapshotDiff, storedRowOf } from "./stewardship.server";

/** Who makes the record, and when; the note is the journal row's. */
export interface AuthorityCreateJournal {
  userId: string;
  note?: string | null;
  now: number;
}

export type EntityCreateValues = Omit<typeof entities.$inferInsert, "createdBy" | "updatedBy">;
export type PlaceCreateValues = Omit<typeof places.$inferInsert, "createdBy" | "updatedBy">;

/** The new entity, stamped, and its `create` row, for the caller's batch. */
export function composeEntityCreate(
  db: DrizzleD1Database<any>,
  values: EntityCreateValues,
  journal: AuthorityCreateJournal,
): [BatchItem<"sqlite">, BatchItem<"sqlite">] {
  const stamped = storedRowOf(entities, { ...values, createdBy: journal.userId, updatedBy: journal.userId });
  return [
    db.insert(entities).values(stamped as typeof entities.$inferInsert),
    composeJournalEntry(db, {
      recordId: values.id,
      recordType: "entity",
      userId: journal.userId,
      kind: "create",
      diff: createSnapshotDiff(stamped),
      note: journal.note ?? null,
      now: journal.now,
    }),
  ];
}

/** The new place, stamped, and its `create` row, for the caller's batch. */
export function composePlaceCreate(
  db: DrizzleD1Database<any>,
  values: PlaceCreateValues,
  journal: AuthorityCreateJournal,
): [BatchItem<"sqlite">, BatchItem<"sqlite">] {
  const stamped = storedRowOf(places, { ...values, createdBy: journal.userId, updatedBy: journal.userId });
  return [
    db.insert(places).values(stamped as typeof places.$inferInsert),
    composeJournalEntry(db, {
      recordId: values.id,
      recordType: "place",
      userId: journal.userId,
      kind: "create",
      diff: createSnapshotDiff(stamped),
      note: journal.note ?? null,
      now: journal.now,
    }),
  ];
}

// @version v0.10.0
