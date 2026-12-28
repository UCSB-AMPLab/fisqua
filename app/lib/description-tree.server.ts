/**
 * Description tree writes — reorder, move and the parents' counts
 *
 * This module deals with the writes that change where a description
 * sits in its tree: the swap of two siblings' order and the move of a
 * description, with everything under it, to another parent, both from
 * the descriptions tree, and the child counts a create, a delete or a
 * move changes on the parents. Each reorder or move is one batch with
 * its rows of the stewardship journal, so
 * the rows agree with what the write did.
 *
 *   - `swapDescriptionPositions` moves each of two siblings to the
 *     other's position. The first moves only while both hold the
 *     positions, parents and versions read, so they are still the
 *     siblings read; the second only once the first has moved in this
 *     batch, which the first's journal row records, so the two move
 *     together or not at all. Each move writes an `update` row of its
 *     position just before it, under its own condition, and stamps
 *     `updatedBy`.
 *   - `moveDescription` writes one `update` row of the moved
 *     description's own fields that change (`parentId`,
 *     `rootDescriptionId`, `depth`, `position`, `pathCache`), then its
 *     UPDATE, both under one condition: the description holds the
 *     version and parent read, the new parent holds the version read,
 *     and the new parent is not the description or under it
 *     (`notOwnAncestor`). That last check is made by the database at the
 *     write, so a concurrent move that puts the new parent under the
 *     moved record makes the move change nothing. The same condition
 *     refuses a move that would change the processing settings of a
 *     captured volume while it is being published, as saving settings is
 *     refused then (`publishing`). The subtree's root,
 *     depth and path cache (`subtreeFollows`, which moves each of those rows' versions,
 *     so a later move that read one of them before is refused, and the
 *     version guards above stand for the root, depth and path read) and
 *     the two parents' counts
 *     (`parentCountDown`, `parentCountUp`) follow in the same batch, each
 *     only once this batch's journal row exists: the row is the witness
 *     that the move landed in this batch.
 *
 *     Moving the subtree's versions marks every record under the moved
 *     one as changed for the publish's fingerprints and for any scan of
 *     what changed since a time. That is intended: each of those records
 *     has a new place in the hierarchy (its root, depth and path).
 *   - `parentCountUp` and `parentCountDown` move a parent's child count
 *     by one and its version past the one it holds, since the count is
 *     part of the parent's published record. The new-description form
 *     and the description delete use them too.
 *
 * What is not journalled, and why: a parent's child count and version,
 * and the subtree's `root_description_id` and `depth`, are derived from
 * where the records sit, which the moved description's own row already
 * records; a revert recomputes counts in its last step either way. These
 * writes live in their own functions, apart from the journalled ones, so
 * the journal coverage scan scores them apart.
 *
 * The subtree's UPDATE is raw SQL, since it starts from a recursive
 * walk; `rawBatchItem` (`pipeline/callback.server.ts`) prepares it so it
 * can carry its bound values inside a batch.
 *
 * Hand edits carry no run, so every row's `run_id` is NULL.
 *
 * @version v0.12.0
 */
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { descriptions } from "../db/schema";
import { composeGuardedJournalEntry, computeDiff } from "./stewardship.server";
import { nextVersion, nextVersionSql } from "./record-version.server";
import { rawBatchItem } from "./pipeline/callback.server";
import { moveChangesPublishingSql } from "./pipeline/settings-sql";

/** The parent's child count one higher, and its version moved; only where `guard` holds, if given. */
export function parentCountUp(
  db: DrizzleD1Database<any>,
  tenantId: string,
  parentId: string,
  now: number = Date.now(),
  guard?: SQL,
): BatchItem<"sqlite"> {
  return db
    .update(descriptions)
    .set({
      childCount: sql`${descriptions.childCount} + 1`,
      updatedAt: nextVersionSql(descriptions.updatedAt, now),
    })
    .where(and(eq(descriptions.tenantId, tenantId), eq(descriptions.id, parentId), guard));
}

/** The parent's child count one lower, never below zero, and its version moved; only where `guard` holds, if given. */
export function parentCountDown(
  db: DrizzleD1Database<any>,
  tenantId: string,
  parentId: string,
  now: number = Date.now(),
  guard?: SQL,
): BatchItem<"sqlite"> {
  return db
    .update(descriptions)
    .set({
      childCount: sql`max(0, ${descriptions.childCount} - 1)`,
      updatedAt: nextVersionSql(descriptions.updatedAt, now),
    })
    .where(and(eq(descriptions.tenantId, tenantId), eq(descriptions.id, parentId), guard));
}

/**
 * The root and depth of everything under `descriptionId`, moved to
 * `newRootId` and by `depthShift`, the moved record's old path replaced
 * by its new one at the start of each path cache, with each row's
 * version moved past
 * the one it holds, only where `guard` holds. The version moves so that
 * a write that read one of these rows before the move (a move of it, or
 * of a record under it) fails its version guard.
 */
export function subtreeFollows(
  db: DrizzleD1Database<any>,
  descriptionId: string,
  newRootId: string,
  depthShift: number,
  guard: SQL,
  now: number,
  paths: { from: string; to: string },
): BatchItem<"sqlite"> {
  // Every path a descendant can hold is its parent's path, a separator
  // and its own segment: `/` and its id where it was created, imported or
  // moved, ` > ` and its title where it was promoted. So it starts with
  // the moved record's path as read and one of the two separators, and
  // that path is replaced by the new one. A path that starts with neither
  // (a cache already out of step, or the empty cache of a capped import)
  // is left as it is.
  const byId = `${paths.from}/`;
  const byTitle = `${paths.from} > `;
  return rawBatchItem(db, sql`
    WITH RECURSIVE subtree AS (
      SELECT id FROM descriptions WHERE parent_id = ${descriptionId}
      UNION
      SELECT d.id FROM descriptions d JOIN subtree s ON d.parent_id = s.id
    )
    UPDATE descriptions SET
      root_description_id = ${newRootId},
      depth = depth + ${depthShift},
      updated_at = CASE WHEN updated_at >= ${now} THEN updated_at + 1 ELSE ${now} END,
      path_cache = CASE WHEN ${paths.from} <> '' AND (substr(path_cache, 1, length(${byId})) = ${byId} OR substr(path_cache, 1, length(${byTitle})) = ${byTitle})
        THEN ${paths.to} || substr(path_cache, length(${paths.from}) + 1) ELSE path_cache END
    WHERE id IN (SELECT id FROM subtree) AND ${guard}
  `);
}

/**
 * The new parent's ancestor chain, itself included, read at write time,
 * does not contain the moved record. `UNION` ends the walk on a chain
 * that already loops.
 */
export function notOwnAncestor(descriptionId: string, newParentId: string): SQL {
  return sql`NOT EXISTS (WITH RECURSIVE up(id, parent_id) AS (SELECT id, parent_id FROM descriptions WHERE id = ${newParentId} UNION SELECT d.id, d.parent_id FROM descriptions d JOIN up ON d.id = up.parent_id) SELECT 1 FROM up WHERE up.id = ${descriptionId})`;
}

/** A sibling as a reorder reads it. */
export interface SiblingAsRead {
  id: string;
  position: number;
  parentId: string | null;
  updatedAt: number;
}

/** A description of the tenant still holds the position, parent and version read, under its own alias. */
const holdsAsRead = (tenantId: string, r: SiblingAsRead): SQL =>
  sql`EXISTS (SELECT 1 FROM descriptions AS held WHERE held.tenant_id = ${tenantId} AND held.id = ${r.id} AND held.position = ${r.position} AND held.parent_id IS ${r.parentId} AND held.updated_at = ${r.updatedAt})`;

/** Swap the positions of two siblings, as read, in one batch with their journal rows. */
export async function swapDescriptionPositions(
  db: DrizzleD1Database<any>,
  tenantId: string,
  a: SiblingAsRead,
  b: SiblingAsRead,
  journal: { userId: string; now: number; taskId?: string | null; reviewedBy?: string | null },
): Promise<boolean> {
  const { userId, now } = journal;
  const task = { taskId: journal.taskId ?? null, reviewedBy: journal.reviewedBy ?? null };
  const aRow = crypto.randomUUID();
  // a moves while both hold the position, parent and version read, so
  // they are still the siblings read; b moves only once a's row of this
  // batch is written.
  const aMoves = and(
    eq(descriptions.tenantId, tenantId),
    eq(descriptions.id, a.id),
    eq(descriptions.position, a.position),
    sql`${descriptions.parentId} IS ${a.parentId}`,
    eq(descriptions.updatedAt, a.updatedAt),
    holdsAsRead(tenantId, b),
  )!;
  const bMoves = and(
    eq(descriptions.tenantId, tenantId),
    eq(descriptions.id, b.id),
    eq(descriptions.position, b.position),
    sql`${descriptions.parentId} IS ${b.parentId}`,
    eq(descriptions.updatedAt, b.updatedAt),
    sql`EXISTS (SELECT 1 FROM changelog WHERE id = ${aRow})`,
  )!;
  const diffOf = (from: number, to: number) => ({ position: { old: from, new: to } });
  const results = await db.batch([
    composeGuardedJournalEntry(
      db,
      { id: aRow, recordId: a.id, recordType: "description", userId, kind: "update", diff: diffOf(a.position, b.position), now, ...task },
      sql`EXISTS (SELECT 1 FROM ${descriptions} WHERE ${aMoves})`,
    ),
    db
      .update(descriptions)
      .set({ position: b.position, updatedBy: userId, updatedAt: nextVersionSql(descriptions.updatedAt, now) })
      .where(aMoves),
    composeGuardedJournalEntry(
      db,
      { recordId: b.id, recordType: "description", userId, kind: "update", diff: diffOf(b.position, a.position), now, ...task },
      sql`EXISTS (SELECT 1 FROM ${descriptions} WHERE ${bMoves})`,
    ),
    db
      .update(descriptions)
      .set({ position: a.position, updatedBy: userId, updatedAt: nextVersionSql(descriptions.updatedAt, now) })
      .where(bMoves),
  ]);
  const changes = (r: unknown) => (r as { meta?: { changes?: number } }).meta?.changes ?? 0;
  return changes(results[1]) > 0 && changes(results[3]) > 0;
}

export type DescriptionMoveOutcome = { ok: true } | { ok: false; reason: "changed" | "publishing" };

type Description = typeof descriptions.$inferSelect;

/** Move `desc` under `newParent`, as both were read, in one journalled batch; see the module header. */
export async function moveDescription(
  db: DrizzleD1Database<any>,
  args: { tenantId: string; desc: Description; newParent: Description; userId: string; now: number; taskId?: string | null; reviewedBy?: string | null },
): Promise<DescriptionMoveOutcome> {
  const { tenantId, desc, newParent, userId, now } = args;
  const task = { taskId: args.taskId ?? null, reviewedBy: args.reviewedBy ?? null };
  const siblings = await db
    .select({ id: descriptions.id })
    .from(descriptions)
    .where(and(eq(descriptions.tenantId, tenantId), eq(descriptions.parentId, newParent.id)))
    .all();
  const newDepth = newParent.depth + 1;
  const place = {
    parentId: newParent.id,
    rootDescriptionId: newParent.rootDescriptionId || newParent.id,
    depth: newDepth,
    position: siblings.length,
    pathCache: newParent.pathCache ? `${newParent.pathCache}/${desc.id}` : desc.id,
  };
  const movedVersion = nextVersion(desc.updatedAt, now);
  const diff = computeDiff(desc as unknown as Record<string, unknown>, place);
  // A move to where the description already is changes nothing.
  if (!diff) return { ok: true };

  const publishing = moveChangesPublishingSql(tenantId, desc.id, desc.parentId, newParent.id);
  const moveWhere = and(
    eq(descriptions.tenantId, tenantId),
    eq(descriptions.id, desc.id),
    eq(descriptions.updatedAt, desc.updatedAt),
    sql`${descriptions.parentId} IS ${desc.parentId}`,
    sql`EXISTS (SELECT 1 FROM descriptions AS np WHERE np.tenant_id = ${tenantId} AND np.id = ${newParent.id} AND np.updated_at = ${newParent.updatedAt})`,
    notOwnAncestor(desc.id, newParent.id),
    sql`NOT ${publishing}`,
  )!;
  // Everything after the move runs only once this batch's journal row is
  // written, which happens exactly when the move's own condition holds.
  // A value the row could hold for another reason (its version, its
  // parent) is no witness: the same move sent twice from one read gives
  // both batches the same version.
  const rowId = crypto.randomUUID();
  const moved = sql`EXISTS (SELECT 1 FROM changelog WHERE id = ${rowId})`;

  const statements: BatchItem<"sqlite">[] = [
    composeGuardedJournalEntry(
      db,
      { id: rowId, recordId: desc.id, recordType: "description", userId, kind: "update", diff, now, ...task },
      sql`EXISTS (SELECT 1 FROM ${descriptions} WHERE ${moveWhere})`,
    ),
    db
      .update(descriptions)
      .set({ ...place, updatedBy: userId, updatedAt: movedVersion })
      .where(moveWhere),
    subtreeFollows(db, desc.id, place.rootDescriptionId, newDepth - desc.depth, moved, now, {
      from: desc.pathCache ?? "",
      to: place.pathCache,
    }),
    ...(desc.parentId ? [parentCountDown(db, tenantId, desc.parentId, now, moved)] : []),
    parentCountUp(db, tenantId, newParent.id, now, moved),
  ];
  const results = await db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  const update = results[1] as { meta?: { changes?: number } };
  if ((update.meta?.changes ?? 0) > 0) return { ok: true };
  const why = await db.get<{ publishing: number }>(sql`SELECT ${publishing} AS publishing`);
  return { ok: false, reason: Number(why?.publishing) === 1 ? "publishing" : "changed" };
}

// @version v0.12.0
