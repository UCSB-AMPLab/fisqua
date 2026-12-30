/**
 * Comments on a task
 *
 * This module deals with what people write to each other on a task: a
 * list of comments, oldest first, with no replies under them. Only the
 * kinds of `TASK_COMMENT_KINDS` take comments: a heading of a subject
 * index and a possible duplicate, whose answer is discussed. On every
 * other kind the notes of its moves carry the exchange.
 *
 * Whoever opens the task reads its comments and adds to them; the caller
 * has checked that (`requireAuthorityTask`) and passes the task it read.
 * As on a record's threads, only its author edits a comment, and the
 * author or an authorities admin deletes it; a deleted comment stays in
 * the table with `deleted_at` set and is given to nobody. Once the task
 * is closed its comments can be read, and nobody adds to them or changes
 * them; the statements that write ask that again (409). They also ask
 * that the person still has the access they write with (`composeWriter`,
 * over `../privilege-guards.server.ts`): their work in authorities, or
 * else their standing, and the administration of the area to delete
 * someone else's comment; and, for someone who opened the task only as
 * its doer or reviewer, that it still names them (`named`, from
 * `requireAuthorityTask`). Access that changed writes nothing (403).
 *
 * `actOnTaskComments` answers the three forms of the page (`addComment`,
 * `editComment`, `deleteComment`, by `_action`), and tells the others in
 * the exchange of a new comment (`enqueueTaskComment`).
 *
 * A comment by a load has its name instead of a person's and may carry
 * a passage of the index (`quote`).
 *
 * @version v0.12.0
 */
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, asc, eq, isNull, sql, type SQL } from "drizzle-orm";
import type { Tenant, User } from "../../context";
import { comments, descriptions, users, type TaskRow } from "../../db/schema";
import type { ThreadComment } from "../../components/admin/decision-comment";
import { ACCESS_CHANGED } from "../access-refusal";
import { composeBatchGuard, isBatchGuardError } from "../batch-guard.server";
import { enqueueTaskComment } from "../notifications.server";
import { decisionCommentRole } from "../people";
import { accessHeldSql, accessRefusal } from "../privilege-guards.server";
import { commentText } from "../record-threads.server";
import { canAdministerArea, canWorkInArea } from "../user-access.server";
import { ofTenant } from "./by-id";
import { DUPLICATE_PAIR_KIND } from "./kinds/duplicate.server";
import { HEADING_KIND } from "./kinds/heading.server";
import { loadTaskReader } from "./readers.server";
import { OPEN_TASK_STATES } from "./types";

/** The kinds whose tasks take comments. */
export const TASK_COMMENT_KINDS: ReadonlySet<string> = new Set([HEADING_KIND, DUPLICATE_PAIR_KIND]);

/** Why an act on a task's comments is refused. */
export type TaskCommentRefusal = "length" | "forbidden" | "gone" | "closed" | typeof ACCESS_CHANGED;
export type TaskCommentAnswer = { ok: true } | { ok: false; error: TaskCommentRefusal };

const TASK_CLOSED = "comment_task_closed";
const isOpen = (task: Pick<TaskRow, "state">) => (OPEN_TASK_STATES as readonly string[]).includes(task.state);

/** True while the task is open, of its workspace and of a kind that takes comments. */
const takesComments = (task: Pick<TaskRow, "id" | "tenantId">): SQL =>
  sql`EXISTS (SELECT 1 FROM tasks t WHERE t.id = ${task.id} AND t.tenant_id = ${task.tenantId}
    AND t.kind IN (${sql.join([...TASK_COMMENT_KINDS].map((k) => sql`${k}`), sql`, `)})
    AND t.state IN (${sql.join(OPEN_TASK_STATES.map((s) => sql`${s}`), sql`, `)}))`;

/** True on a comment of the task that is still there. */
const ofTask = (task: Pick<TaskRow, "id" | "tenantId">): SQL => and(eq(comments.taskId, task.id), ofTenant(comments.tenantId, task.tenantId), isNull(comments.deletedAt))!;

/** The comments of a task the person has opened, with what they may do in them; null for a kind that takes none. */
export async function loadTaskComments(db: DrizzleD1Database<any>, user: User, task: TaskRow) {
  if (!TASK_COMMENT_KINDS.has(task.kind)) return null;
  const rows = await db
    .select({
      id: comments.id,
      author: users.name,
      email: users.email,
      authorId: comments.authorId,
      authorLabel: comments.authorLabel,
      role: comments.authorRole,
      pronouns: users.pronouns,
      body: comments.text,
      quote: comments.quote,
      quoteRef: comments.quoteRef,
      note: comments.note,
      createdAt: comments.createdAt,
      editedAt: comments.editedAt,
    })
    .from(comments)
    .leftJoin(users, eq(users.id, comments.authorId))
    .where(ofTask(task))
    .orderBy(asc(comments.createdAt), asc(comments.id))
    .all();
  const list: ThreadComment[] = rows.map(({ email, authorLabel, ...r }) => ({ ...r, author: r.author ?? email ?? authorLabel ?? "", isSystem: r.authorId === null }));
  // The descriptions of the workspace that a quoted passage's code names, which the page links for whoever opens them.
  const refs = !canWorkInArea(user, "records") ? "[]" : JSON.stringify([...new Set(list.flatMap((c) => (c.quoteRef ? [c.quoteRef] : [])))]);
  const quoted = refs === "[]" ? [] : await db.select({ id: descriptions.id, code: descriptions.referenceCode }).from(descriptions).where(and(eq(descriptions.tenantId, task.tenantId), sql`${descriptions.referenceCode} IN (SELECT value FROM json_each(${refs}))`)).all();
  return { list, refIds: Object.fromEntries(quoted.map((q) => [q.code, q.id])) as Record<string, string>, open: isOpen(task), viewer: { userId: user.id, isAdmin: canAdministerArea(user, "authorities") } };
}
export type TaskComments = NonNullable<Awaited<ReturnType<typeof loadTaskComments>>>;

/** The task as the person opened it; `named` is true while it names them, for someone who opens it only as its doer or reviewer. */
interface Opened {
  tenant: Tenant;
  user: User;
  task: TaskRow;
  named: SQL | null;
}

/**
 * The guard that the person still has the access they comment with
 * (module header). The doer or reviewer needs a standing in effect,
 * whichever it is; a Lead with none comments by leading the project.
 */
const composeWriter = (db: DrizzleD1Database<any>, { tenant, user, named }: Opened, moderating = false) =>
  composeBatchGuard(
    db,
    sql`${accessHeldSql(tenant, {
      userId: user.id,
      asRequester: true,
      ...(canWorkInArea(user, "authorities") ? { worksIn: "authorities" as const } : { standing: user.standing ?? (named ? "volunteer" : undefined), volunteersOn: user.standing === "volunteer" && "confined" }),
      administers: moderating ? "authorities" : undefined,
    })} ${named ? sql`AND ${named}` : sql``}`,
    ACCESS_CHANGED,
  );

/** Adds a comment to an open task. */
async function add(db: DrizzleD1Database<any>, opened: Opened, raw: string, now: number): Promise<TaskCommentRefusal | null> {
  const { user, task } = opened;
  const text = commentText(raw);
  if (text === null) return "length";
  const row = { id: crypto.randomUUID(), tenantId: task.tenantId, taskId: task.id, authorId: user.id, authorRole: decisionCommentRole(user) ?? null, text, createdAt: now, updatedAt: now };
  try {
    await db.batch([composeWriter(db, opened), composeBatchGuard(db, takesComments(task), TASK_CLOSED), db.insert(comments).values(row)]);
  } catch (e) {
    if (accessRefusal(e)) return ACCESS_CHANGED;
    if (isBatchGuardError(e, TASK_CLOSED)) return "closed";
    throw e;
  }
  return null;
}

/** Changes one comment of an open task, or says why not. `mayChange` is asked of its author's id. */
async function change(db: DrizzleD1Database<any>, opened: Opened, commentId: string, set: Partial<typeof comments.$inferInsert>, mayChange: (authorId: string | null) => boolean): Promise<TaskCommentRefusal | null> {
  const { user, task } = opened;
  const which = and(eq(comments.id, commentId), ofTask(task));
  const held = await db.select({ authorId: comments.authorId }).from(comments).where(which).get();
  if (!held) return "gone";
  if (!mayChange(held.authorId)) return "forbidden";
  let changed: Array<{ id: string }>;
  try {
    [, changed] = await db.batch([composeWriter(db, opened, held.authorId !== user.id), db.update(comments).set(set).where(and(which, takesComments(task))).returning({ id: comments.id })]);
  } catch (e) {
    if (accessRefusal(e)) return ACCESS_CHANGED;
    throw e;
  }
  if (changed.length > 0) return null;
  return (await db.select({ id: comments.id }).from(comments).where(which).get()) ? "closed" : "gone";
}

const STATUS: Record<TaskCommentRefusal, number> = { length: 400, forbidden: 403, gone: 404, closed: 409, access_changed: 403 };

/** Does one act of the page on the comments of a task the person has opened (`named` as `Opened` has it); null when the form is not one of them. */
export async function actOnTaskComments(db: DrizzleD1Database<any>, tenant: Tenant, user: User, task: TaskRow, form: FormData, now: number, named: SQL | null): Promise<Response | null> {
  const opened: Opened = { tenant, user, task, named };
  const field = (name: string) => String(form.get(name) ?? "");
  const act = field("_action");
  if (!TASK_COMMENT_KINDS.has(task.kind) || !["addComment", "editComment", "deleteComment"].includes(act)) return null;
  const answer = (error: TaskCommentRefusal | null) =>
    error ? Response.json({ ok: false, error } satisfies TaskCommentAnswer, { status: STATUS[error] }) : Response.json({ ok: true } satisfies TaskCommentAnswer);
  if (!isOpen(task)) return answer("closed");
  if (act === "addComment") {
    const refused = await add(db, opened, field("body"), now);
    if (!refused) await enqueueTaskComment(db, { task, actorUserId: user.id, opens: async (id) => (await loadTaskReader(db, id, task.tenantId)).opens(task), now });
    return answer(refused);
  }
  if (act === "deleteComment") {
    return answer(await change(db, opened, field("commentId"), { deletedAt: now, deletedBy: user.id, updatedAt: now }, (author) => author === user.id || canAdministerArea(user, "authorities")));
  }
  const text = commentText(field("body"));
  if (text === null) return answer("length");
  return answer(await change(db, opened, field("commentId"), { text, editedAt: now, updatedAt: now }, (author) => author === user.id));
}

// @version v0.12.0
