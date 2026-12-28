/**
 * Record Threads — comment threads on descriptions, repositories,
 * entities and places
 *
 * This module deals with what staff write to each other on a record. A
 * thread is a first comment and one level of replies in `comments`, open
 * until `resolved_at` is set on the first. Threads are never published
 * and never exported.
 *
 * `threadAccess` settles, for one reader and one record, whose threads
 * they reach, and every other function here takes what it returns. The
 * caller has checked that the reader may open the record's own page.
 *
 *   - A thread belongs to the workspace it was started in. Its staff read
 *     it and answer it.
 *   - An entity or a place can be shared by the workspaces of a
 *     federation. The federation's stewards read and answer every
 *     workspace's threads on it; the staff of another workspace are told
 *     nothing of them, and any act on one is a 404.
 *   - A reply takes the thread's workspace, not its writer's.
 *
 * Whoever reads a thread may reply, resolve it and reopen it, and a
 * reply reopens a resolved one. Only a comment's author edits it. The
 * author deletes it, or an admin of the area in the thread's own
 * workspace; the replies go with a first comment. A deleted comment
 * stays in the table with `deleted_at` set and is given to nobody.
 *
 * An admin of the area turns a thread of their workspace into a task
 * (`./tasks/follow-up-page.server.ts`), which each thread is given with
 * (`addTasks`). While that task is open nobody resolves the thread or
 * deletes its first comment (409): finishing the task resolves it. An act
 * that finds, when it writes, that the comment was deleted or the thread
 * given a task since it was read is refused in the same way.
 *
 * Every write asks again, as it is made, for the access it was allowed
 * on (`composeAccess`, over `./privilege-guards.server.ts`): that the
 * person still works in the area, still is a steward when that is how
 * they read the thread, and still administers the area when they delete
 * someone else's comment. The batch fails with `ACCESS_CHANGED`
 * otherwise, and nothing is written.
 *
 * `threadEvents` gives a record's history when each thread was started
 * and when it was resolved. `threadCount` is the number a record's own
 * page gives in its header.
 *
 * `openThreadSql` and `hasOpenThread` are for whatever deletes a record.
 * A record with an open thread, of any workspace, is not deleted, and
 * the refusal says only that there is one. The other threads go with the
 * record, by the foreign keys of `comments`.
 *
 * @version v0.12.0
 */
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { alias } from "drizzle-orm/sqlite-core";
import { and, asc, eq, isNull, or, sql, type SQL } from "drizzle-orm";
import type { Tenant, User } from "../context";
import { comments, descriptions, entities, places, repositories, tasks, tenants, users } from "../db/schema";
import { composeBatchGuard, isBatchGuardError } from "./batch-guard.server";
import { isFederationSteward } from "./federation.server";
import { decisionCommentRole } from "./people";
import { composeAccessHeld } from "./privilege-guards.server";
import type { HistoryRecordType } from "./record-history";
import { COMMENT_MAX, type RecordThread } from "./record-threads";
import { ofTenant, ofWorkspaceOrShared } from "./tasks/by-id";
import { OPEN_TASK_STATES } from "./tasks/types";
import { canAdministerArea } from "./user-access.server";

/** The column of `comments` that names each type of record. */
export const TARGET = { description: "descriptionId", repository: "repositoryId", entity: "entityId", place: "placeId" } as const;

const THREAD_GONE = "thread_gone";
const notFound = () => new Response("Comment not found", { status: 404 });

/** Each type of record: its table, and the columns a person knows it by. */
export const RECORDS = {
  description: { table: descriptions, name: descriptions.title, code: descriptions.referenceCode },
  repository: { table: repositories, name: repositories.name, code: repositories.code },
  entity: { table: entities, name: entities.displayName, code: entities.entityCode },
  place: { table: places, name: places.displayName, code: places.placeCode },
} as const;

/** The area whose staff open the pages of a type of record. */
export const areaOf = (type: HistoryRecordType) => (type === "entity" || type === "place" ? "authorities" : "records");

/** True on a record of the type that the workspace has, or that its federation shares. */
export const recordScope = (tenant: Pick<Tenant, "id" | "federationId">, type: HistoryRecordType): SQL =>
  type === "entity" || type === "place" ? ofWorkspaceOrShared(RECORDS[type].table, tenant) : ofTenant(RECORDS[type].table.tenantId, tenant.id);

/** A record of the workspace, with its name and code; its `tenantId` is null when a federation shares it. */
export async function readRecord(db: DrizzleD1Database<any>, tenant: Pick<Tenant, "id" | "federationId">, type: HistoryRecordType, id: string) {
  const { table, name, code } = RECORDS[type];
  return db.select({ id: table.id, tenantId: table.tenantId, name, code }).from(table).where(and(eq(table.id, id), recordScope(tenant, type))).get();
}

export interface ThreadAccess {
  user: User;
  tenant: Tenant;
  record: { type: HistoryRecordType; id: string };
  /** The reader is a steward, who reads the threads of every workspace on this record. */
  readsAll: boolean;
}

/** What the reader reaches of the record's threads (module header). */
export async function threadAccess(db: DrizzleD1Database<any>, user: User, tenant: Tenant, record: ThreadAccess["record"]): Promise<ThreadAccess> {
  const shareable = areaOf(record.type) === "authorities";
  return { user, tenant, record, readsAll: shareable && (await isFederationSteward(db, user, tenant)) };
}

/** True on a comment of the record that the reader may read. */
const readable = ({ tenant, record, readsAll }: ThreadAccess): SQL =>
  and(eq(comments[TARGET[record.type]], record.id), isNull(comments.deletedAt), readsAll ? undefined : ofTenant(comments.tenantId, tenant.id))!;

/** The guard that the reader still has the access a write was allowed on (module header). */
const composeAccess = (db: DrizzleD1Database<any>, { user, tenant, record, readsAll }: ThreadAccess, moderating = false): BatchItem<"sqlite"> => {
  const area = areaOf(record.type);
  return composeAccessHeld(db, tenant, { userId: user.id, asRequester: true, worksIn: area, steward: readsAll, administers: moderating ? area : undefined });
};

/** The text of a comment as it is kept: trimmed, each line break one character, as the browser counts it; null when it is empty or too long. */
export function commentText(raw: string): string | null {
  const text = raw.replace(/\r\n?/g, "\n").trim();
  return text.length === 0 || text.length > COMMENT_MAX ? null : text;
}

function textOf(raw: string): string {
  const text = commentText(raw);
  if (text === null) throw new Response("A comment has 1 to 2,000 characters", { status: 400 });
  return text;
}

/** The first comment of a thread the reader may read; a 404 for anything else. */
async function firstComment(db: DrizzleD1Database<any>, access: ThreadAccess, threadId: string) {
  const row = await db
    .select({ id: comments.id, tenantId: comments.tenantId, resolvedAt: comments.resolvedAt })
    .from(comments)
    .where(and(eq(comments.id, threadId), isNull(comments.parentId), readable(access)))
    .get();
  if (!row) throw notFound();
  return row;
}

/** Starts a thread in the reader's workspace and gives its id. */
export async function startThread(db: DrizzleD1Database<any>, access: ThreadAccess, raw: string, now: number): Promise<string> {
  const id = crypto.randomUUID();
  await db.batch([composeAccess(db, access), db.insert(comments).values({ ...newComment(access, raw, now), id, tenantId: access.tenant.id })]);
  return id;
}

const newComment = ({ user, record }: ThreadAccess, raw: string, now: number) => ({
  [TARGET[record.type]]: record.id,
  authorId: user.id,
  authorRole: decisionCommentRole(user) ?? null,
  text: textOf(raw),
  createdAt: now,
  updatedAt: now,
});

/** Adds a reply to a thread, which it reopens if it was resolved, and gives the reply's id. */
export async function replyInThread(db: DrizzleD1Database<any>, access: ThreadAccess, threadId: string, raw: string, now: number): Promise<string> {
  textOf(raw);
  const thread = await firstComment(db, access, threadId);
  const id = crypto.randomUUID();
  try {
    await db.batch(composeReply(db, access, thread, raw, now, id));
  } catch (e) {
    if (isBatchGuardError(e, THREAD_GONE)) throw notFound();
    throw e;
  }
  return id;
}

/** The statements that add a reply to a thread the caller has read, for a batch; they fail it when the thread is gone. */
export function composeReply(db: DrizzleD1Database<any>, access: ThreadAccess, thread: { id: string; tenantId: string | null }, raw: string, now: number, id: string = crypto.randomUUID()) {
  return [
    composeAccess(db, access),
    composeBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${comments} WHERE ${and(eq(comments.id, thread.id), isNull(comments.deletedAt))})`, THREAD_GONE),
    db.insert(comments).values({ ...newComment(access, raw, now), id, tenantId: thread.tenantId, parentId: thread.id }),
    db.update(comments).set({ resolvedAt: null, resolvedBy: null }).where(eq(comments.id, thread.id)),
  ] satisfies [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]];
}

/** True when a thread on the record (its first comment's id, or a column that gives it) has a task still open. */
export const openFollowUpSql = (type: string, recordId: string, thread: string | SQL): SQL =>
  sql`EXISTS (SELECT 1 FROM tasks f WHERE f.subject_type = ${type} AND f.subject_id = ${recordId} AND f.origin_kind = 'thread' AND f.origin_ref = ${thread}
    AND f.state IN (${sql.join(OPEN_TASK_STATES.map((s) => sql`${s}`), sql`, `)}))`;

/** Refuses an act that would close a thread whose task is open. */
async function requireNoTask(db: DrizzleD1Database<any>, { record }: ThreadAccess, threadId: string): Promise<void> {
  const row = await db.select({ held: sql<number>`${openFollowUpSql(record.type, record.id, threadId)}` }).from(sql`(SELECT 1)`).get();
  if (Number(row?.held) === 1) throw new Response("The thread has an open task", { status: 409 });
}

/** Resolves or reopens a thread; false when it already was. */
export async function setThreadResolved(db: DrizzleD1Database<any>, access: ThreadAccess, threadId: string, resolved: boolean, now: number): Promise<boolean> {
  await firstComment(db, access, threadId);
  if (resolved) await requireNoTask(db, access, threadId);
  const write = db
    .update(comments)
    .set(resolved ? { resolvedAt: now, resolvedBy: access.user.id } : { resolvedAt: null, resolvedBy: null })
    .where(and(eq(comments.id, threadId), isNull(comments.deletedAt), resolved ? and(isNull(comments.resolvedAt), sql`NOT ${openFollowUpSql(access.record.type, access.record.id, threadId)}`) : sql`${comments.resolvedAt} IS NOT NULL`))
    .returning({ id: comments.id });
  const [, changed] = await db.batch([composeAccess(db, access), write]);
  if (changed.length > 0) return true;
  // Nothing was written: the thread was deleted, it already was as asked, or it was given a task since it was read. The
  // thread as it is now says which; whether the task is still open does not, since it may have been closed meanwhile.
  const current = await firstComment(db, access, threadId);
  if ((current.resolvedAt !== null) === resolved) return false;
  throw new Response("The thread changed while it was being resolved", { status: 409 });
}

/** Any comment of the record's threads that the reader may read; a 404 for anything else. */
async function anyComment(db: DrizzleD1Database<any>, access: ThreadAccess, commentId: string) {
  const row = await db
    .select({ tenantId: comments.tenantId, authorId: comments.authorId, parentId: comments.parentId, text: comments.text })
    .from(comments)
    .where(and(eq(comments.id, commentId), readable(access)))
    .get();
  if (!row) throw notFound();
  return row;
}

/** Rewrites a comment, by its author alone. Saving the same text changes nothing. */
export async function editThreadComment(db: DrizzleD1Database<any>, access: ThreadAccess, commentId: string, raw: string, now: number): Promise<void> {
  const text = textOf(raw);
  const comment = await anyComment(db, access, commentId);
  if (comment.authorId !== access.user.id) throw new Response("Only the author can edit their comment", { status: 403 });
  if (text === comment.text) return;
  const [, changed] = await db.batch([
    composeAccess(db, access),
    db.update(comments).set({ text, editedAt: now, updatedAt: now }).where(and(eq(comments.id, commentId), isNull(comments.deletedAt))).returning({ id: comments.id }),
  ]);
  if (changed.length === 0) throw notFound();
}

/** Whether the reader may delete a comment: its author, or an admin of the record's area in the thread's workspace. */
function mayDelete({ user, tenant, record }: ThreadAccess, comment: { authorId: string | null; tenantId: string | null }): boolean {
  return comment.authorId === user.id || moderates({ user, tenant, record }, comment.tenantId);
}

/** Whether the reader may delete anyone's comment in a thread of the workspace `threadTenant`. */
const moderates = ({ user, tenant, record }: Pick<ThreadAccess, "user" | "tenant" | "record">, threadTenant: string | null): boolean =>
  threadTenant === tenant.id && canAdministerArea(user, areaOf(record.type));

/** Deletes a comment, and its replies with a first one. */
export async function deleteThreadComment(db: DrizzleD1Database<any>, access: ThreadAccess, commentId: string, now: number): Promise<void> {
  const comment = await anyComment(db, access, commentId);
  if (!mayDelete(access, comment)) throw new Response("Only the author or an admin can delete this comment", { status: 403 });
  if (comment.parentId === null) await requireNoTask(db, access, commentId);
  const write = db
    .update(comments)
    .set({ deletedAt: now, deletedBy: access.user.id, updatedAt: now })
    .where(and(or(eq(comments.id, commentId), eq(comments.parentId, commentId)), readable(access), sql`NOT ${openFollowUpSql(access.record.type, access.record.id, commentId)}`))
    .returning({ id: comments.id });
  const [, changed] = await db.batch([composeAccess(db, access, comment.authorId !== access.user.id), write]);
  if (changed.length > 0) return;
  // Nothing was deleted: a task was made from the thread since it was read, or someone else deleted the comment.
  await requireNoTask(db, access, commentId);
  throw notFound();
}

/** How many open threads on the record the reader reads. */
export async function countOpenThreads(db: DrizzleD1Database<any>, access: ThreadAccess): Promise<number> {
  const row = await db.select({ n: sql<number>`count(*)` }).from(comments).where(and(readable(access), isNull(comments.parentId), isNull(comments.resolvedAt))).get();
  return Number(row?.n ?? 0);
}

/** The record's threads: the open ones, by their last comment, then the resolved, by when they were; newest first. */
export async function listThreads(db: DrizzleD1Database<any>, access: ThreadAccess): Promise<RecordThread[]> {
  const resolver = alias(users, "resolver");
  const rows = await db
    .select({
      id: comments.id,
      parentId: comments.parentId,
      tenantId: comments.tenantId,
      workspace: tenants.name,
      author: users.name,
      authorId: comments.authorId,
      role: comments.authorRole,
      pronouns: users.pronouns,
      body: comments.text,
      createdAt: comments.createdAt,
      editedAt: comments.editedAt,
      resolvedAt: comments.resolvedAt,
      resolvedBy: resolver.name,
    })
    .from(comments)
    .leftJoin(users, eq(users.id, comments.authorId))
    .leftJoin(resolver, eq(resolver.id, comments.resolvedBy))
    .leftJoin(tenants, eq(tenants.id, comments.tenantId))
    .where(readable(access))
    .orderBy(asc(comments.createdAt), asc(comments.id))
    .all();
  const threads = new Map<string, RecordThread>();
  for (const r of rows) {
    if (r.parentId !== null) continue;
    const resolved = r.resolvedAt === null ? null : { by: r.resolvedBy, at: r.resolvedAt };
    threads.set(r.id, { id: r.id, workspace: r.tenantId === access.tenant.id ? null : r.workspace, resolved, lastAt: r.createdAt, moderated: moderates(access, r.tenantId), task: null, comments: [] });
  }
  await addTasks(db, access, threads);
  for (const r of rows) {
    const thread = threads.get(r.parentId ?? r.id);
    if (!thread) continue;
    thread.lastAt = Math.max(thread.lastAt, r.createdAt);
    const comment = {
      id: r.id, author: r.author ?? "", authorId: r.authorId, role: r.role, pronouns: r.pronouns, isSystem: false,
      body: r.body, quote: null, quoteRef: null, note: null, createdAt: r.createdAt, editedAt: r.editedAt,
    };
    // Two comments of one moment are in the order of their ids; the first of the thread stays first.
    if (r.parentId === null) thread.comments.unshift(comment);
    else thread.comments.push(comment);
  }
  return [...threads.values()].sort(
    (a, b) => Number(a.resolved !== null) - Number(b.resolved !== null) || (b.resolved?.at ?? b.lastAt) - (a.resolved?.at ?? a.lastAt) || (a.id < b.id ? 1 : -1),
  );
}

/** Puts on each thread the last task made from it, linked in its own workspace. */
async function addTasks(db: DrizzleD1Database<any>, { tenant, record }: ThreadAccess, threads: Map<string, RecordThread>): Promise<void> {
  if (threads.size === 0) return;
  const rows = await db
    .select({ id: tasks.id, tenantId: tasks.tenantId, state: tasks.state, threadId: tasks.originRef })
    .from(tasks)
    .where(and(eq(tasks.subjectType, record.type), eq(tasks.subjectId, record.id), eq(tasks.originKind, "thread")))
    .orderBy(asc(tasks.createdAt), asc(tasks.id))
    .all();
  for (const r of rows) {
    const thread = threads.get(r.threadId ?? "");
    if (thread) thread.task = { open: (OPEN_TASK_STATES as readonly string[]).includes(r.state), state: r.state, href: r.tenantId === tenant.id ? `/tareas/${r.id}` : null };
  }
}

/** The open threads the reader reads on the record, for the link in its header; null in a workspace without the work system, where threads have no page. */
export async function threadCount(db: DrizzleD1Database<any>, user: User, tenant: Tenant, record: ThreadAccess["record"]): Promise<number | null> {
  return tenant.workSystemEnabled ? countOpenThreads(db, await threadAccess(db, user, tenant, record)) : null;
}

/** A thread started or resolved. `id` is its own, so two of one moment have an order. */
export interface ThreadEvent {
  id: string;
  threadId: string;
  at: number;
  action: "start" | "resolve";
  person: string | null;
}

/** When the threads the reader reads on the record were started and resolved, newest first, at most `limit` before the cursor. */
export async function threadEvents(db: DrizzleD1Database<any>, access: ThreadAccess, before: { at: number; id: string } | null, limit: number): Promise<ThreadEvent[]> {
  const first = sql`FROM ${comments} WHERE ${readable(access)} AND ${comments.parentId} IS NULL`;
  return db.all<ThreadEvent>(sql`
    SELECT e.id AS id, e.thread_id AS threadId, e.at AS at, e.action AS action, u.name AS person FROM (
      SELECT ${comments.id} AS id, ${comments.id} AS thread_id, ${comments.createdAt} AS at, 'start' AS action, ${comments.authorId} AS user_id ${first}
      UNION ALL
      SELECT ${comments.id} || '-resolved', ${comments.id}, ${comments.resolvedAt}, 'resolve', ${comments.resolvedBy} ${first} AND ${comments.resolvedAt} IS NOT NULL
    ) e LEFT JOIN users u ON u.id = e.user_id
    WHERE ${before ? sql`e.at < ${before.at} OR (e.at = ${before.at} AND e.id < ${before.id})` : sql`1`}
    ORDER BY e.at DESC, e.id DESC LIMIT ${limit}`);
}

/** True when the record that `id` gives (a value, or a column of the statement around it) has an open thread of any workspace. */
export const openThreadSql = (type: HistoryRecordType, id: string | SQL): SQL =>
  sql`EXISTS (SELECT 1 FROM comments th WHERE th.${sql.raw(comments[TARGET[type]].name)} = ${id} AND th.parent_id IS NULL AND th.resolved_at IS NULL AND th.deleted_at IS NULL)`;

/** Whether the record has an open thread of any workspace. */
export async function hasOpenThread(db: DrizzleD1Database<any>, type: HistoryRecordType, id: string): Promise<boolean> {
  const row = await db.select({ open: sql<number>`${openThreadSql(type, id)}` }).from(sql`(SELECT 1)`).get();
  return Number(row?.open) === 1;
}

// @version v0.12.0
