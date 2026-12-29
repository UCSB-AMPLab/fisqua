/**
 * Description delete — the record, its links and the journal rows that
 * keep them
 *
 * This module deals with deleting one description by hand, which the
 * description page and the tree both do. A description is deleted with
 * every entity and place link it has, and every link to a related
 * description (the schema's cascade removes them), so the journal keeps each of those links as well as the record,
 * and the delete can be read back whole.
 *
 * `deleteDescription` reads the whole row first and refuses a record
 * with children, and a record that a cataloguing volume is anchored to
 * (`has_volume`, with the volume's id): the volume has to leave its
 * projects first. It refuses a record that an open record proposal
 * cites (`has_open_proposals`): the proposal waits on a steward or on
 * its proposer, and closes first; the batch asks again, so a proposal
 * filed after the read refuses it too. A closed proposal does not hold it:
 * deleting the description sets its citation to NULL (migration 0153),
 * and the proposal keeps the citation's code and title. It refuses a
 * record with an open comment thread (`has_open_thread`), asked again in
 * the batch in the same way; its other threads are deleted with it, by
 * the schema's cascade. An open query about the record, or about one of
 * its links to people, refuses it too (`has_open_query`,
 * `tasks/open-query.ts`), and the batch asks again. A preservation
 * object linked to the record refuses it (`has_preservation_object`,
 * `preservation/linked-object.ts`), asked again in the batch: the schema
 * would clear the link, and the object would be left to its code alone.
 * It then sends one batch, in this order:
 *
 *   1. a guard that fails the batch unless the description still holds
 *      the version read, so nothing below runs for a record edited or
 *      deleted since the read;
 *   2. an `unlink` row for each of its entity links and each of its
 *      place links, read from the stored junction rows
 *      (`composeStoredLinkJournal`), and for each of its links to
 *      related descriptions, against it, read from the stored pair rows
 *      (`composeDescriptionLinkUnlinks`), under the same condition;
 *   3. the tasks whose volume it is let it go (`composeTasksLetGo`): a
 *      query on a volume that only capture has delivered names it, and
 *      would hold it otherwise;
 *   4. the `delete` row, the snapshot of every field read
 *      (`deleteSnapshotDiff`), under the same condition
 *      (`composeGuardedJournalEntry`);
 *   5. the DELETE, on the tenant, the id and the version read;
 *   6. the version move of the descriptions that record its code as a
 *      former one (`formerCodeHoldersFollow`), which publish that code
 *      again once it is free;
 *   7. the parent's child count, one lower, with the parent's version
 *      moved past the one it holds (`parentCountDown`, in
 *      `description-tree.server.ts`), since the count is part of the
 *      parent's published record.
 *
 * A batch the guard fails writes nothing, and the outcome is `changed`;
 * the pages answer with their generic refusal. Hand edits carry no run,
 * so every row's `run_id` is NULL.
 *
 * @version v0.12.0
 */
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { descriptionEntities, descriptionPlaces, descriptions, proposalTasks, tasks, volumes } from "../db/schema";
import { OPEN_TASK_STATES } from "./tasks/types";
import { composeBatchGuard, isBatchGuardError } from "./batch-guard.server";
import { composeGuardedJournalEntry, composeStoredLinkJournal, deleteSnapshotDiff } from "./stewardship.server";
import { formerCodeHoldersFollow } from "./export/former-codes.server";
import { composeDescriptionLinkUnlinks } from "./description-links.server";
import { parentCountDown } from "./description-tree.server";
import { hasOpenThread, openThreadSql } from "./record-threads.server";
import { openQuerySql } from "./tasks/open-query";
import { linkedObjectSql } from "./preservation/linked-object";

export type DescriptionDeleteOutcome =
  | { ok: true }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "has_children"; count: number }
  | { ok: false; reason: "has_volume"; volumeId: string }
  | { ok: false; reason: "has_open_proposals"; count: number }
  | { ok: false; reason: "has_open_thread" }
  | { ok: false; reason: "has_open_query" }
  | { ok: false; reason: "has_preservation_object" }
  | { ok: false; reason: "changed" };

const CHANGED = "the description changed since it was read";
const OPEN_PROPOSALS = "open_proposals";
const OPEN_THREAD = "open_thread";
const OPEN_QUERY = "open_query";
const LINKED_OBJECT = "preservation_object";

/** The update that clears the descriptions as the volume of the tenant's tasks, which otherwise hold them (RESTRICT). */
export const composeTasksLetGo = (db: DrizzleD1Database<any>, tenantId: string, ids: readonly string[], guard?: SQL) =>
  db
    .update(tasks)
    .set({ volumeDescriptionId: null })
    .where(and(eq(tasks.tenantId, tenantId), sql`${tasks.volumeDescriptionId} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`, guard));

/** Delete one description of the tenant with its links, journalled; see the module header. */
export async function deleteDescription(
  db: DrizzleD1Database<any>,
  args: {
    tenantId: string;
    descriptionId: string;
    userId: string;
    now: number;
    /** Runs between the reads and the batch; tests land a concurrent write there. */
    afterRead?: () => Promise<void>;
  },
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
  // A record proposal waiting on a steward or its proposer cites the
  // description; a closed one lets it go (its citation goes to NULL).
  const open = await db
    .select({ n: sql<number>`COUNT(*)` })
    .from(proposalTasks)
    .innerJoin(tasks, eq(tasks.id, proposalTasks.taskId))
    .where(and(eq(proposalTasks.citedDescriptionId, id), inArray(tasks.state, [...OPEN_TASK_STATES])))
    .get();
  if (open && Number(open.n) > 0) return { ok: false, reason: "has_open_proposals", count: Number(open.n) };

  if (await hasOpenThread(db, "description", id)) return { ok: false, reason: "has_open_thread" };
  const held = await db.select({ query: sql<number>`${openQuerySql(id)}`, object: sql<number>`${linkedObjectSql(id)}` }).from(sql`(SELECT 1)`).get();
  if (Number(held?.query) === 1) return { ok: false, reason: "has_open_query" };
  if (Number(held?.object) === 1) return { ok: false, reason: "has_preservation_object" };

  await args.afterRead?.();
  // Checked again as the batch runs: a proposal filed after the read holds the description too.
  const openProposals = sql`EXISTS (SELECT 1 FROM ${proposalTasks} p JOIN ${tasks} t ON t.id = p.task_id WHERE p.cited_description_id = ${id} AND t.state IN ${sql.raw(`(${OPEN_TASK_STATES.map((s) => `'${s}'`).join(", ")})`)})`;
  const asRead = sql`EXISTS (SELECT 1 FROM ${descriptions} WHERE ${descriptions.tenantId} = ${tenantId} AND ${descriptions.id} = ${id} AND ${descriptions.updatedAt} = ${read.updatedAt})`;
  const holders = formerCodeHoldersFollow(db, tenantId, [read.referenceCode], now);
  const journal = { userId, now };
  const statements: BatchItem<"sqlite">[] = [
    db.select({ asRead: sql<number>`CASE WHEN ${asRead} THEN 1 ELSE json(${CHANGED}) END` }).from(sql`(SELECT 1)`),
    composeBatchGuard(db, sql`NOT ${openProposals}`, OPEN_PROPOSALS),
    composeBatchGuard(db, sql`NOT ${openThreadSql("description", id)}`, OPEN_THREAD),
    composeBatchGuard(db, sql`NOT ${openQuerySql(id)}`, OPEN_QUERY),
    composeBatchGuard(db, sql`NOT ${linkedObjectSql(id)}`, LINKED_OBJECT),
    composeStoredLinkJournal(db, { ...journal, junction: "entity", where: and(eq(descriptionEntities.descriptionId, id), asRead)!, kind: "unlink" }),
    composeStoredLinkJournal(db, { ...journal, junction: "place", where: and(eq(descriptionPlaces.descriptionId, id), asRead)!, kind: "unlink" }),
    composeDescriptionLinkUnlinks(db, { descriptionId: id, tenantId, guard: asRead }, journal),
    composeTasksLetGo(db, tenantId, [id], asRead),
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
    if (isBatchGuardError(err, OPEN_PROPOSALS)) {
      const n = await db.select({ n: sql<number>`COUNT(*)` }).from(proposalTasks).innerJoin(tasks, eq(tasks.id, proposalTasks.taskId)).where(and(eq(proposalTasks.citedDescriptionId, id), inArray(tasks.state, [...OPEN_TASK_STATES]))).get();
      return { ok: false, reason: "has_open_proposals", count: Number(n?.n ?? 1) };
    }
    if (isBatchGuardError(err, OPEN_THREAD)) return { ok: false, reason: "has_open_thread" };
    if (isBatchGuardError(err, OPEN_QUERY)) return { ok: false, reason: "has_open_query" };
    if (isBatchGuardError(err, LINKED_OBJECT)) return { ok: false, reason: "has_preservation_object" };
    const current = await db.select({ updatedAt: descriptions.updatedAt }).from(descriptions).where(here).get();
    if (!current || current.updatedAt !== read.updatedAt) return { ok: false, reason: "changed" };
    throw err;
  }
  return { ok: true };
}

// @version v0.12.0
