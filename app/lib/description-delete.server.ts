/**
 * Description delete — the record, its links and the journal rows that
 * keep them
 *
 * This module deals with deleting one description by hand, which the
 * description page and the tree both do. A description is deleted with
 * every entity and place link it has (the schema's cascade removes
 * them), so the journal keeps each of those links as well as the record,
 * and the delete can be read back whole.
 *
 * `deleteDescription` reads the whole row first and refuses a record
 * with children, and a record that a cataloguing volume is anchored to
 * (`has_volume`, with the volume's id): the volume has to leave its
 * projects first. It then sends one batch, in this order:
 *
 *   1. a guard that fails the batch unless the description still holds
 *      the version read, so nothing below runs for a record edited or
 *      deleted since the read;
 *   2. an `unlink` row for each of its entity links and each of its
 *      place links, read from the stored junction rows
 *      (`composeStoredLinkJournal`), under the same condition;
 *   3. the `delete` row, the snapshot of every field read
 *      (`deleteSnapshotDiff`), under the same condition
 *      (`composeGuardedJournalEntry`);
 *   4. the DELETE, on the tenant, the id and the version read;
 *   5. the version move of the descriptions that record its code as a
 *      former one (`formerCodeHoldersFollow`), which publish that code
 *      again once it is free;
 *   6. the parent's child count, one lower, with the parent's version
 *      moved past the one it holds (`parentCountDown`, in
 *      `description-tree.server.ts`), since the count is part of the
 *      parent's published record.
 *
 * A batch the guard fails writes nothing, and the outcome is `changed`;
 * the pages answer with their generic refusal. Hand edits carry no run,
 * so every row's `run_id` is NULL.
 *
 * @version v0.10.0
 */
import { and, eq, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { descriptionEntities, descriptionPlaces, descriptions, volumes } from "../db/schema";
import { composeGuardedJournalEntry, composeStoredLinkJournal, deleteSnapshotDiff } from "./stewardship.server";
import { formerCodeHoldersFollow } from "./export/former-codes.server";
import { parentCountDown } from "./description-tree.server";

export type DescriptionDeleteOutcome =
  | { ok: true }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "has_children"; count: number }
  | { ok: false; reason: "has_volume"; volumeId: string }
  | { ok: false; reason: "changed" };

const CHANGED = "the description changed since it was read";

/** Delete one description of the tenant with its links, journalled; see the module header. */
export async function deleteDescription(
  db: DrizzleD1Database<any>,
  args: { tenantId: string; descriptionId: string; userId: string; now: number },
): Promise<DescriptionDeleteOutcome> {
  const { tenantId, descriptionId: id, userId, now } = args;
  const here = and(eq(descriptions.tenantId, tenantId), eq(descriptions.id, id));
  const read = await db.select().from(descriptions).where(here).get();
  if (!read) return { ok: false, reason: "not_found" };
  if (read.childCount > 0) return { ok: false, reason: "has_children", count: read.childCount };
  // A cataloguing volume anchored to the description holds it
  // (`volumes.description_id` is RESTRICT): refuse before any write.
  const volume = await db
    .select({ id: volumes.id })
    .from(volumes)
    .where(and(eq(volumes.tenantId, tenantId), eq(volumes.descriptionId, id)))
    .get();
  if (volume) return { ok: false, reason: "has_volume", volumeId: volume.id };

  const asRead = sql`EXISTS (SELECT 1 FROM ${descriptions} WHERE ${descriptions.tenantId} = ${tenantId} AND ${descriptions.id} = ${id} AND ${descriptions.updatedAt} = ${read.updatedAt})`;
  const holders = formerCodeHoldersFollow(db, tenantId, [read.referenceCode], now);
  const journal = { userId, now };
  const statements: BatchItem<"sqlite">[] = [
    db.select({ asRead: sql<number>`CASE WHEN ${asRead} THEN 1 ELSE json(${CHANGED}) END` }).from(sql`(SELECT 1)`),
    composeStoredLinkJournal(db, { ...journal, junction: "entity", where: and(eq(descriptionEntities.descriptionId, id), asRead)!, kind: "unlink" }),
    composeStoredLinkJournal(db, { ...journal, junction: "place", where: and(eq(descriptionPlaces.descriptionId, id), asRead)!, kind: "unlink" }),
    composeGuardedJournalEntry(
      db,
      { recordId: id, recordType: "description", userId, kind: "delete", diff: deleteSnapshotDiff(read), now },
      asRead,
    ),
    db.delete(descriptions).where(and(here, eq(descriptions.updatedAt, read.updatedAt))),
    ...(holders ? [holders] : []),
    ...(read.parentId ? [parentCountDown(db, tenantId, read.parentId, now)] : []),
  ];

  try {
    await db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  } catch (err) {
    const current = await db.select({ updatedAt: descriptions.updatedAt }).from(descriptions).where(here).get();
    if (!current || current.updatedAt !== read.updatedAt) return { ok: false, reason: "changed" };
    throw err;
  }
  return { ok: true };
}

// @version v0.10.0
