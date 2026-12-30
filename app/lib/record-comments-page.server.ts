/**
 * The Comments Page — loading it and acting on it
 *
 * This module deals with the page of comments of one record, which the
 * four types of record share: each route names its type and passes its
 * arguments on.
 *
 * Whoever may open the record's own page may open this one: staff who
 * work in records for a description or a repository of the workspace;
 * staff who work in authorities, in a workspace with that capability,
 * for an entity or a place the workspace has or its federation shares.
 * The page belongs to the work system and does not exist without it.
 * Both the loader and the action check this for themselves.
 *
 * An act names itself in `_action`. One that cannot be done (a text of
 * the wrong length, a comment that is gone, one that is someone else's)
 * is answered with the reason, so the page keeps what was typed. A
 * reply, once it is written, is told to the others in the thread
 * (`enqueueThreadReply`). An admin of the area turns a thread into a
 * task, given to someone or left in the backlog, with an instruction
 * that is kept as a reply; when no task is made, nothing is kept.
 *
 * @version v0.12.0
 */
import { data, type RouterContextProvider } from "react-router";
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import { tenantContext, userContext } from "../context";
import { enqueueThreadReply } from "./notifications.server";
import type { HistoryRecordType } from "./record-history";
import { ACCESS_CHANGED } from "./access-refusal";
import { accessRefusal } from "./privilege-guards.server";
import { mayTurnIntoTask, type ThreadRefusal } from "./record-threads";
import { areaOf, deleteThreadComment, editThreadComment, listThreads, readRecord, replyInThread, setThreadResolved, startThread, threadAccess, type ThreadAccess } from "./record-threads.server";
import { requireCapability, requireWorkSystem } from "./tenant";
import { followUpPeople } from "./tasks/kinds/follow-up.server";
import { turnIntoTask } from "./tasks/follow-up-page.server";
import { canAdministerArea, requireAreaWork } from "./user-access.server";

interface PageArgs {
  request: Request;
  params: { id: string };
  context: Readonly<RouterContextProvider> & { cloudflare: { env: Env } };
}

async function openPage({ params, context }: PageArgs, type: HistoryRecordType) {
  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  requireWorkSystem(tenant);
  requireAreaWork(user, areaOf(type));
  if (areaOf(type) === "authorities") requireCapability(tenant, "authorities");
  const db = drizzle(context.cloudflare.env.DB);
  const found = await readRecord(db, tenant, type, params.id);
  if (!found) throw new Response("Not found", { status: 404 });
  const record = { id: found.id, name: found.name, code: found.code };
  return { db, record, access: await threadAccess(db, user, tenant, { type, id: record.id }) };
}

/** The record and its threads, for the reader, and, where one of the threads can be turned into a task, the people it can be given to. */
export async function loadComments(args: PageArgs, type: HistoryRecordType) {
  const { db, record, access } = await openPage(args, type);
  const threads = await listThreads(db, access);
  const offers = canAdministerArea(access.user, areaOf(type)) && threads.some(mayTurnIntoTask);
  return { record, userId: access.user.id, threads, assignees: offers ? await followUpPeople(db, access.tenant, areaOf(type)) : [] };
}

const REFUSALS: Record<number, ThreadRefusal> = { 400: "length", 403: "forbidden", 404: "gone", 409: "in_task" };

/** Does one act of the page. */
export async function actOnComments(args: PageArgs, type: HistoryRecordType) {
  const { db, access } = await openPage(args, type);
  const form = await args.request.formData();
  const field = (name: string) => String(form.get(name) ?? "");
  try {
    const error = await act(db, access, field);
    if (error) return data({ ok: false as const, error }, { status: 409 });
  } catch (e) {
    if (accessRefusal(e)) return data({ ok: false as const, error: ACCESS_CHANGED }, { status: 403 });
    const error = e instanceof Response ? REFUSALS[e.status] : undefined;
    if (!error) throw e;
    return data({ ok: false as const, error }, { status: (e as Response).status });
  }
  return { ok: true as const };
}

async function act(db: DrizzleD1Database<any>, access: ThreadAccess, field: (name: string) => string): Promise<ThreadRefusal | null> {
  const now = Date.now();
  const threadId = field("threadId");
  const commentId = field("commentId");
  switch (field("_action")) {
    case "startThread":
      await startThread(db, access, field("body"), now);
      return null;
    case "reply":
      await replyInThread(db, access, threadId, field("body"), now);
      await enqueueThreadReply(db, { threadId, actorUserId: access.user.id, now });
      return null;
    case "turnIntoTask":
      if (!(await turnIntoTask(db, access, { threadId, assigneeId: field("assigneeId"), instruction: field("instruction") }, now))) return "not_made";
      if (field("instruction").trim() !== "") await enqueueThreadReply(db, { threadId, actorUserId: access.user.id, now });
      return null;
    case "resolve":
    case "reopen":
      await setThreadResolved(db, access, threadId, field("_action") === "resolve", now);
      return null;
    case "editComment":
      await editThreadComment(db, access, commentId, field("body"), now);
      return null;
    case "deleteComment":
      await deleteThreadComment(db, access, commentId, now);
      return null;
    default:
      throw new Response("Unknown action", { status: 422 });
  }
}

// @version v0.12.0
