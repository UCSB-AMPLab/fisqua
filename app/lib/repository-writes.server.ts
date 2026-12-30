/**
 * Repository writes — creation and deletion, journalled
 *
 * This module deals with the two hand writes that make or remove a
 * repository: the new-repository form and the repository page's delete.
 * Each goes in one batch with its row of the stewardship journal, so
 * the row agrees with what the write did.
 *
 * `composeRepositoryCreate` returns two batch items: the insert of the
 * whole row the values store (`storedRowOf`: each column's value, or
 * its default, or NULL), with `createdBy` and `updatedBy` set to the
 * acting user (migration 0138), and the `create` row whose diff is that
 * row's snapshot (`createSnapshotDiff`), stamps included. The values
 * type leaves out the two stamps, so a caller cannot set them to anyone
 * but the actor. The caller puts both in the batch
 * that makes the repository, so a code another repository of the
 * workspace holds refuses both.
 *
 * `deleteRepository` reads the whole row and refuses a repository that
 * holds descriptions, the workspace's last repository, and one with an
 * open comment thread (its other threads are deleted with it, by the
 * schema's cascade). It then sends one batch: the `delete` row, the snapshot
 * of every field read (`deleteSnapshotDiff`), and the DELETE, both under
 * one condition the database checks at the write: the repository holds
 * the version read, holds no description, has no open thread, and is not
 * the workspace's last. A repository saved, given a description or left alone since the
 * read is not deleted, leaves no row, and the outcome is `changed`. The
 * repository's funder rows go with it by the schema's cascade; they are
 * outside the journalled tables and get no row.
 *
 * Hand edits carry no run, so `run_id` is NULL.
 *
 * @version v0.12.0
 */
import { and, eq, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { descriptions, repositories } from "../db/schema";
import { hasOpenThread, openThreadSql } from "./record-threads.server";
import {
  composeGuardedJournalEntry,
  composeJournalEntry,
  createSnapshotDiff,
  deleteSnapshotDiff,
  storedRowOf,
} from "./stewardship.server";

export type RepositoryCreateValues = Omit<typeof repositories.$inferInsert, "createdBy" | "updatedBy">;

/** The new repository, stamped, and its `create` row, for the caller's batch. */
export function composeRepositoryCreate(
  db: DrizzleD1Database<any>,
  values: RepositoryCreateValues,
  journal: { userId: string; now: number; taskId?: string | null; reviewedBy?: string | null },
): [BatchItem<"sqlite">, BatchItem<"sqlite">] {
  const row = storedRowOf(repositories, { ...values, createdBy: journal.userId, updatedBy: journal.userId });
  return [
    db.insert(repositories).values(row as typeof repositories.$inferInsert),
    composeJournalEntry(db, {
      recordId: values.id,
      recordType: "repository",
      userId: journal.userId,
      kind: "create",
      diff: createSnapshotDiff(row),
      now: journal.now,
      taskId: journal.taskId ?? null,
      reviewedBy: journal.reviewedBy ?? null,
    }),
  ];
}

export type RepositoryDeleteOutcome =
  | { ok: true }
  | { ok: false; reason: "not_found" | "has_descriptions" | "last_repository" | "has_open_thread" | "changed" };

/** Delete one repository of the tenant, journalled; see the module header. */
export async function deleteRepository(
  db: DrizzleD1Database<any>,
  args: { tenantId: string; repositoryId: string; userId: string; now: number; taskId?: string | null; reviewedBy?: string | null },
): Promise<RepositoryDeleteOutcome> {
  const { tenantId, repositoryId: id, userId, now } = args;
  const here = and(eq(repositories.tenantId, tenantId), eq(repositories.id, id))!;
  const read = await db.select().from(repositories).where(here).get();
  if (!read) return { ok: false, reason: "not_found" };
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)` })
    .from(descriptions)
    .where(and(eq(descriptions.tenantId, tenantId), eq(descriptions.repositoryId, id)))
    .all();
  if (count > 0) return { ok: false, reason: "has_descriptions" };
  const [{ count: repositoryCount }] = await db
    .select({ count: sql<number>`count(*)` })
    .from(repositories)
    .where(eq(repositories.tenantId, tenantId))
    .all();
  if (repositoryCount <= 1) return { ok: false, reason: "last_repository" };
  if (await hasOpenThread(db, "repository", id)) return { ok: false, reason: "has_open_thread" };

  const deleteWhere = and(
    here,
    eq(repositories.updatedAt, read.updatedAt),
    sql`NOT EXISTS (SELECT 1 FROM descriptions AS held WHERE held.repository_id = ${id})`,
    sql`NOT ${openThreadSql("repository", id)}`,
    sql`(SELECT count(*) FROM repositories AS other WHERE other.tenant_id = ${tenantId}) > 1`,
  )!;
  const [, deleted] = await db.batch([
    composeGuardedJournalEntry(
      db,
      { recordId: id, recordType: "repository", userId, kind: "delete", diff: deleteSnapshotDiff(read), now, taskId: args.taskId ?? null, reviewedBy: args.reviewedBy ?? null },
      sql`EXISTS (SELECT 1 FROM ${repositories} WHERE ${deleteWhere})`,
    ),
    db.delete(repositories).where(deleteWhere),
  ]);
  if (((deleted as { meta?: { changes?: number } }).meta?.changes ?? 0) > 0) return { ok: true };
  // A thread started since the read holds it too.
  return { ok: false, reason: (await hasOpenThread(db, "repository", id)) ? "has_open_thread" : "changed" };
}

// @version v0.12.0
