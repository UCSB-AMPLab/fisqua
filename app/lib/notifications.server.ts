/**
 * Notification fan-out — who hears about a task or a reply, and when
 *
 * This module deals with the writing half of notifications: it turns
 * one event on a task (assigned, sent back, put in review, approved, a
 * comment) or in a comment thread on a record (a reply) into one
 * `notification_outbox` row per person who should hear about it.
 * No move sends mail inline. A person can give out or approve hundreds
 * of tasks at once, which must cause one email, not hundreds. So every
 * notifiable event writes rows
 * instead of messages, and the sweep that runs on the clock
 * (`notification-sweep.server.ts`) turns a pile of those rows into a
 * single digest.
 *
 * WHO HEARS OF A TASK is settled per event. When a
 * task is assigned, sent back or approved, its doer hears of it, the
 * person it is assigned to, since each of those moves hands them
 * something to do or tells them how their work fared. When a task is
 * put in review, the person who may review it hears of it: the reviewer
 * named on the task when there is one; else, for a task sent to the
 * stewards' pool, every steward of the federation of the task's
 * workspace, by the rule `isFederationSteward` applies (the lead
 * workspace's admins and the holders of a steward membership); else
 * every lead of the task's project and every member of it whose
 * standing in the task's workspace is Reviewer; of the stewards, leads
 * and Reviewers, only those who could approve the work (`able`). The envelope passes
 * `enqueueTaskNotifications` the audience its move wrote (`to`: a
 * person, the pool, or the project's leads and Reviewers), so a later
 * move that changes the task before the notification is written does
 * not take the event from the person the move named. Nobody is told when a task is
 * released or withdrawn.
 *
 * WHO HEARS OF A REPLY in a thread on a record (`enqueueThreadReply`) is
 * everyone who has written in it, whose comment is still there and who
 * opens the record's pages in the thread's workspace
 * (`loadRecordReaders`), since the notice names the record. The digest
 * asks that again when it is built. A new thread and a resolution are
 * told to nobody.
 *
 * WHO HEARS OF A COMMENT on a task (`enqueueTaskComment`) is its doer,
 * the reviewer named on it and everyone whose comment is still there, of
 * those who still open the task. The digest asks that again when it is
 * built.
 *
 * A TASK'S RECIPIENT MUST REACH ITS WORKSPACE (`reachingWorkspace`).
 * Whoever the move named, a row is written only for a person whose home
 * workspace is the task's, or who holds a membership in the federation
 * of the task's
 * that workspace while the workspace is live and the federation is active,
 * the conditions `resolveGrant` (`federation.server.ts`) applies to a
 * request. Anyone else would read the task's subject and the actor's
 * name in a workspace they cannot open, so they get no row.
 *
 * THREE INVARIANTS hold across every kind. The actor never hears about
 * their own action. A recipient appears at most once however many ways
 * they qualify. And a recipient whose digest frequency is `off` never
 * gets a row at all: the preference is prospective, so switching
 * notifications back on delivers what happens next, never a backlog of
 * what happened while they were away.
 *
 * FAILURE IS SILENT BY DESIGN. This function never throws. A lost
 * notification is an annoyance; a ruling that rolls back because the
 * mail bookkeeping failed is a broken workspace. Callers await it
 * after their primary write has committed, and a crash in the gap
 * between the two simply loses the notification — accepted, and the
 * reason the enqueue is not folded into the caller's batch.
 *
 * `writeOutboxRows` is the one write path the fan-outs share: it
 * subtracts the actor, drops recipients whose digest is `off` or who
 * have no users row, and inserts the rows, so the invariants hold for all
 * of them.
 *
 * A record proposal's approval or send-back is told to its proposer
 * instead (`proposal_ruled`), whatever their workspace, since they
 * filed it from their own.
 *
 * @version v0.12.0
 */

import { and, eq, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { listFederationStewardIds } from "./federation.server";
import { loadRecordReaders } from "./record-readers.server";

/** The record proposal kind, whose rulings go to the proposer (`./tasks/kinds/proposal.server.ts`). */
const PROPOSAL_TASK_KIND = "authorities.proposal";

/** What a proposer reads of a ruling: how it went, the note, and the record's name as it stood. */
export interface ProposalRulingDetail {
  outcome: "approved" | "edited" | "declined" | "sent_back";
  note: string | null;
  label: string;
}

/** The ruling a move committed, as the envelope passes it: its event, its note and the result it holds. */
export interface TaskRuling {
  event: "approved" | "edited" | "sent_back";
  note: string | null;
  result: string | null;
  /** The subject's label as the move read it, before its batch. */
  label?: string | null;
}

/**
 * What a proposer reads of the ruling the move committed: the outcome
 * from its event (an approval with changes is a decline when its result
 * declines), its note, and the record's name: for an approval, the
 * first name the ruled result gives that is not blank (a steward's
 * correction included), else the name the move read before its batch;
 * for a decline or a send-back, the name the move read. Built from the
 * ruling the envelope passes, never from whatever is current when this
 * runs, and kept with the outbox row.
 */
async function proposalRuling(db: DrizzleD1Database<any>, taskId: string, ruling: TaskRuling): Promise<string> {
  let result: any = null;
  try {
    result = ruling.result ? JSON.parse(ruling.result) : null;
  } catch {
    result = null;
  }
  const declined = ruling.event === "edited" && result?.decision === "decline";
  const outcome = ruling.event === "sent_back" ? "sent_back" : declined ? "declined" : ruling.event === "edited" ? "edited" : "approved";
  // An approval names the record by the first name of the ruled result
  // that is not blank, a steward's correction included; else, and for a
  // decline or a send-back, by the name the move read before its batch.
  // Nothing is read after the ruling.
  const named = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const proposed = result && !declined ? (result.action === "new" ? named(result.record?.name) : (named(result.changes?.displayName) ?? named(result.changes?.label))) : null;
  const approved = outcome === "approved" || outcome === "edited";
  const label = (approved ? (proposed ?? named(ruling.label)) : (named(ruling.label) ?? proposed)) ?? "";
  const detail: ProposalRulingDetail = { outcome, note: ruling.note, label };
  return JSON.stringify(detail);
}
import {
  comments,
  federationMemberships,
  federations,
  notificationOutbox,
  projectMembers,
  projects,
  tasks,
  tenants,
  users,
  workspaceStandings,
  type NotificationKind,
  type TaskNotificationKind,
  type TaskRow,
} from "../db/schema";

/**
 * Fan one task event out into the outbox and report how many rows were
 * written. Called by the task envelope after a move has committed, with
 * the audience that move wrote (`to`). The task row is read only for
 * its workspace and project, which no move changes. `actorUserId` is
 * null when a program made the move.
 */
export type TaskAudience =
  | { userId: string }
  /**
   * The federation's stewards, or the project's leads and the members
   * whose standing in its workspace is Reviewer; `able` gives those of
   * the people named who could review the work, and the rest are not told.
   */
  | (({ reviewerPool: "federation_stewards" } | { projectLeads: true }) & { able: (userIds: string[]) => Promise<ReadonlySet<string>> });

export async function enqueueTaskNotifications(
  db: DrizzleD1Database<any>,
  args: {
    kind: TaskNotificationKind;
    taskId: string;
    /** null when a program made the move. */
    actorUserId: string | null;
    /** Who the committed move named: a person, the stewards' pool, or the project's leads and Reviewers. */
    to: TaskAudience;
    /** For an approval or a send-back, the ruling the move committed. */
    ruling?: TaskRuling;
    now?: number;
  },
): Promise<number> {
  const now = args.now ?? Date.now();
  try {
    const task = await db
      .select({
        id: tasks.id,
        tenantId: tasks.tenantId,
        projectId: tasks.projectId,
        kind: tasks.kind,
        originUserId: tasks.originUserId,
        tenantStatus: tenants.status,
        tenantDisabledAt: tenants.disabledAt,
        federationId: tenants.federationId,
        federationStatus: federations.status,
      })
      .from(tasks)
      .innerJoin(tenants, eq(tenants.id, tasks.tenantId))
      .leftJoin(federations, eq(federations.id, tenants.federationId))
      .where(eq(tasks.id, args.taskId))
      .get();
    if (!task) return 0;

    // A record proposal's ruling is told to its proposer, whatever their
    // workspace: they filed it from their own, and the digest links them
    // there (`proposal_ruled`), so the filter below does not apply.
    if (task.kind === PROPOSAL_TASK_KIND && (args.kind === "task_approved" || args.kind === "task_sent_back")) {
      if (!task.originUserId) return 0;
      return await writeOutboxRows(db, new Set([task.originUserId]), {
        kind: "proposal_ruled",
        taskId: task.id,
        commentId: null,
        actorUserId: args.actorUserId,
        now,
        // Without the committed ruling nothing is told: no later event stands in for it.
        detail: args.ruling ? await proposalRuling(db, task.id, args.ruling) : null,
      });
    }

    const to = args.to;
    const named = new Set<string>();
    if ("userId" in to) {
      named.add(to.userId);
    } else if ("reviewerPool" in to) {
      // The stewards as `isFederationSteward` counts them on the task's
      // workspace: the steward memberships, and its home admins when it
      // is the federation's lead.
      for (const id of await to.able(await listFederationStewardIds(db, task.federationId, task.tenantId))) named.add(id);
    } else {
      // The project's leads and its members whose standing in the
      // task's workspace is Reviewer. A member with no standing row
      // reads as Cataloguer and is not included.
      const audience = await db
        .select({ userId: projectMembers.userId })
        .from(projectMembers)
        .innerJoin(projects, eq(projects.id, projectMembers.projectId))
        .leftJoin(
          workspaceStandings,
          and(
            eq(workspaceStandings.tenantId, projects.tenantId),
            eq(workspaceStandings.userId, projectMembers.userId),
          ),
        )
        .where(
          and(
            eq(projectMembers.projectId, task.projectId),
            or(eq(projectMembers.role, "lead"), eq(workspaceStandings.standing, "reviewer")),
          ),
        )
        .all();
      for (const id of await to.able([...new Set(audience.map((row) => row.userId))])) named.add(id);
    }

    const recipients = await reachingWorkspace(db, named, task);

    return await writeOutboxRows(db, recipients, {
      kind: args.kind,
      taskId: task.id,
      commentId: null,
      actorUserId: args.actorUserId,
      now,
    });
  } catch (err) {
    console.error("task notification enqueue failed", err);
    return 0;
  }
}

/**
 * Fan a reply in a comment thread on a record out into the outbox, one
 * row for each person who has written in it, still has a comment there
 * and opens the record, and report how many were written. Called once
 * the reply is in.
 */
export async function enqueueThreadReply(
  db: DrizzleD1Database<any>,
  args: { /** The thread's first comment. */ threadId: string; actorUserId: string | null; now?: number },
): Promise<number> {
  try {
    const thread = await db
      .select({ tenantId: comments.tenantId, entityId: comments.entityId, placeId: comments.placeId })
      .from(comments)
      .where(eq(comments.id, args.threadId))
      .get();
    if (!thread?.tenantId) return 0;
    const writers = await db
      .selectDistinct({ id: comments.authorId })
      .from(comments)
      .where(and(or(eq(comments.id, args.threadId), eq(comments.parentId, args.threadId)), isNotNull(comments.authorId), isNull(comments.deletedAt)))
      .all();
    const ids = writers.flatMap((w) => (w.id ? [w.id] : []));
    const opens = await loadRecordReaders(db, ids, [thread.tenantId]);
    const area = thread.entityId !== null || thread.placeId !== null ? "authorities" : "records";
    const recipients = new Set(ids.filter((id) => opens(id, thread.tenantId!, area)));
    return await writeOutboxRows(db, recipients, {
      kind: "thread_reply",
      taskId: null,
      commentId: args.threadId,
      actorUserId: args.actorUserId,
      now: args.now ?? Date.now(),
    });
  } catch (err) {
    console.error("thread notification enqueue failed", err);
    return 0;
  }
}

/**
 * Fan a comment on a task out into the outbox: one row for its doer, its
 * named reviewer and each person with a comment there, of those for whom
 * `opens` says the task still opens, and report how many were written.
 * Called once the comment is in.
 */
export async function enqueueTaskComment(
  db: DrizzleD1Database<any>,
  args: { task: Pick<TaskRow, "id" | "assigneeId" | "reviewerId">; actorUserId: string; opens: (userId: string) => Promise<boolean>; now: number },
): Promise<number> {
  const { task, actorUserId, opens, now } = args;
  try {
    const writers = await db
      .selectDistinct({ id: comments.authorId })
      .from(comments)
      .where(and(eq(comments.taskId, task.id), isNotNull(comments.authorId), isNull(comments.deletedAt)))
      .all();
    const recipients = new Set<string>();
    for (const id of new Set([task.assigneeId, task.reviewerId, ...writers.map((w) => w.id)])) {
      if (id !== null && id !== actorUserId && (await opens(id))) recipients.add(id);
    }
    return await writeOutboxRows(db, recipients, { kind: "task_comment", taskId: task.id, commentId: null, actorUserId, now });
  } catch (err) {
    console.error("task comment notification enqueue failed", err);
    return 0;
  }
}

/** The people of `named` who reach a workspace: their home, or a grant while the workspace is live and its federation active. */
async function reachingWorkspace(
  db: DrizzleD1Database<any>,
  named: ReadonlySet<string>,
  workspace: { tenantId: string; tenantStatus: string; tenantDisabledAt: number | null; federationId: string; federationStatus: string | null },
): Promise<Set<string>> {
  const grantsOpen = workspace.tenantStatus !== "suspended" && workspace.tenantDisabledAt === null && workspace.federationStatus === "active";
  const recipients = new Set<string>();
  const candidates = [...named];
  const LOOKUP_CHUNK = 50;
  for (let i = 0; i < candidates.length; i += LOOKUP_CHUNK) {
    const rows = await db
      .select({ id: users.id })
      .from(users)
      .leftJoin(
        federationMemberships,
        and(
          eq(federationMemberships.userId, users.id),
          eq(federationMemberships.federationId, workspace.federationId),
        ),
      )
      .where(
        and(
          inArray(users.id, candidates.slice(i, i + LOOKUP_CHUNK)),
          grantsOpen
            ? or(eq(users.tenantId, workspace.tenantId), isNotNull(federationMemberships.id))
            : eq(users.tenantId, workspace.tenantId),
        ),
      )
      .all();
    for (const row of rows) recipients.add(row.id);
  }
  return recipients;
}

/**
 * Writes one outbox row per deliverable recipient and returns how many.
 * The actor is subtracted after the audience is built, so a person who
 * qualifies twice over still never hears of their own move. Throws on a
 * failed read or write; every caller catches.
 */
async function writeOutboxRows(
  db: DrizzleD1Database<any>,
  recipients: Set<string>,
  row: {
    kind: NotificationKind;
    taskId: string | null;
    /** The first comment of the thread a `thread_reply` row tells of. */
    commentId: string | null;
    actorUserId: string | null;
    now: number;
    /** The ruling a `proposal_ruled` row tells, as JSON. */
    detail?: string | null;
  },
): Promise<number> {
  if (row.actorUserId) recipients.delete(row.actorUserId);
  const candidates = [...recipients];
  if (candidates.length === 0) return 0;

  // The `off` filter is a join rather than a per-id read, and it
  // doubles as an existence check: an id with no surviving users row
  // drops out here instead of failing the insert's FK.
  const LOOKUP_CHUNK = 50;
  const deliverable: string[] = [];
  for (let i = 0; i < candidates.length; i += LOOKUP_CHUNK) {
    const rows = await db
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          inArray(users.id, candidates.slice(i, i + LOOKUP_CHUNK)),
          ne(users.digestFrequency, "off"),
        ),
      )
      .all();
    for (const r of rows) deliverable.push(r.id);
  }
  if (deliverable.length === 0) return 0;

  // 9 columns per row (81 binds per chunk), with margin under D1's bind
  // cap of 100.
  const CHUNK = 9;
  for (let i = 0; i < deliverable.length; i += CHUNK) {
    await db.insert(notificationOutbox).values(
      deliverable.slice(i, i + CHUNK).map((userId) => ({
        id: crypto.randomUUID(),
        userId,
        kind: row.kind,
        taskId: row.taskId,
        commentId: row.commentId,
        actorUserId: row.actorUserId,
        createdAt: row.now,
        sentAt: null,
        detail: row.detail ?? null,
      })),
    );
  }
  return deliverable.length;
}

// @version v0.12.0
