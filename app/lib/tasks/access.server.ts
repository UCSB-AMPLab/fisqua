/**
 * Task envelope — the access a task gives to records
 *
 * This module deals with what a person may do on a record because a
 * task of theirs covers it. A task lists its records in `task_records`,
 * each with `work` or `read` access, when it is filed. The access lasts
 * while the task is theirs and open, and ends when the task is done,
 * withdrawn, released or given to someone else, because it is read from
 * the task's current state and people every time, never stored.
 *
 *   - `taskAccess` gives the highest level the person's tasks give on a
 *     record, in one indexed read of `task_records` joined to `tasks` in
 *     the tenant:
 *       - `work`: they are the doer of a task in `assigned`,
 *         `in_progress` or `sent_back` that covers the record with
 *         `work`;
 *       - `review`: they are the named reviewer of a task in
 *         `in_review` that covers it with `work`;
 *       - `read`: either of those covers it with `read`, or they are the
 *         doer of a task in `in_review`, which they may read but no
 *         longer change;
 *       - `none` otherwise, and always for a volunteer whose workspace
 *         has the volunteers switch off. The levels rank none, read,
 *         work, review: a reviewer may edit what they review.
 *   - `requireTaskAccess` throws a 404 for `none` (a record the person
 *     was not given does not exist for them, as `requireProjectRole`
 *     answers), and a 403 when the level is lower than the one needed.
 *
 * No route calls these yet. They will sit beside the volume,
 * description and page access checks, for the people who reach records
 * only through their tasks.
 *
 * @version v0.10.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, eq, inArray, or } from "drizzle-orm";
import { taskRecords, tasks } from "../../db/schema";
import type { Tenant } from "../../context";
import type { FederationCapabilities } from "../tenant";
import type { TaskPerson } from "./contract";
import { volunteerSwitchedOff } from "./policy";
import { HELD_TASK_STATES } from "./types";

export type TaskAccess = "none" | "read" | "work" | "review";

const RANK: Record<TaskAccess, number> = { none: 0, read: 1, work: 2, review: 3 };
const HELD: readonly string[] = HELD_TASK_STATES;

export async function taskAccess(
  db: DrizzleD1Database<any>,
  tenant: Tenant & FederationCapabilities,
  person: TaskPerson,
  record: { type: string; id: string },
): Promise<TaskAccess> {
  if (volunteerSwitchedOff(tenant, person)) return "none";
  const tenantId = tenant.id;
  const userId = person.userId;
  const rows = await db
    .select({ state: tasks.state, assigneeId: tasks.assigneeId, reviewerId: tasks.reviewerId, access: taskRecords.access })
    .from(taskRecords)
    .innerJoin(tasks, eq(tasks.id, taskRecords.taskId))
    .where(
      and(
        eq(taskRecords.recordType, record.type),
        eq(taskRecords.recordId, record.id),
        eq(tasks.tenantId, tenantId),
        inArray(tasks.state, [...HELD_TASK_STATES, "in_review"]),
        or(eq(tasks.assigneeId, userId), eq(tasks.reviewerId, userId)),
      ),
    )
    .all();
  let best: TaskAccess = "none";
  const raise = (level: TaskAccess) => {
    if (RANK[level] > RANK[best]) best = level;
  };
  for (const r of rows) {
    if (r.assigneeId === userId && HELD.includes(r.state)) raise(r.access === "work" ? "work" : "read");
    if (r.assigneeId === userId && r.state === "in_review") raise("read");
    if (r.reviewerId === userId && r.state === "in_review") raise(r.access === "work" ? "review" : "read");
  }
  return best;
}

export async function requireTaskAccess(
  db: DrizzleD1Database<any>,
  tenant: Tenant & FederationCapabilities,
  person: TaskPerson,
  record: { type: string; id: string },
  needed: Exclude<TaskAccess, "none">,
): Promise<TaskAccess> {
  const level = await taskAccess(db, tenant, person, record);
  if (level === "none") throw new Response(null, { status: 404 });
  if (RANK[level] < RANK[needed]) throw new Response(null, { status: 403 });
  return level;
}

// @version v0.10.0
