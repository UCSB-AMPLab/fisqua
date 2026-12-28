/**
 * Task envelope — who belongs to a subject, and which project a card uses
 *
 * This module deals with a volume that several projects hold. A task is
 * filed under one project, but the volume, and so the task's subject,
 * is reached through any project that holds it (`project_volumes`):
 *
 *   - `isMemberForVolume` is whether a person belongs to any project of
 *     the tenant that holds the volume: the test for naming them doer or
 *     reviewer of a task on the volume or one of its entries;
 *   - `composeMembersHeld` asks that again, or that they belong to one
 *     project, in the batch that gives them the work;
 *   - `memberForTaskSql` is the same test as SQL on a `tasks` row,
 *     through the volume the task covers (its `volume` record), for the
 *     unnamed review queues; a task on no volume (a possible duplicate, a
 *     split), a query and a follow-up count for the members of its own
 *     project;
 *   - `loadCardProjects` reads, for a person and a set of volumes, the
 *     projects that hold each volume and those the person belongs to,
 *     and returns the rule every card link follows: the task's project
 *     while it still holds the volume and the person belongs to it;
 *     else the first project by name that holds the volume and that the
 *     person belongs to; else the volume's home project.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { PERSON_ACCESS_CHANGED } from "../access-refusal";
import { composeBatchGuard } from "../batch-guard.server";
import { projectMembers, projects, projectVolumes } from "../../db/schema";
import { ofTenant } from "./by-id";
import { FOLLOW_UP_KINDS } from "./kinds/follow-up.server";
import { QUERY_TASK_KINDS } from "./kinds/query.server";

/** At most this many ids are bound in one read. */
const READ_CHUNK = 90;

export async function isMemberForVolume(db: DrizzleD1Database<any>, tenantId: string, volumeId: string, userId: string): Promise<boolean> {
  const row = await db
    .select({ id: projectMembers.id })
    .from(projectMembers)
    .innerJoin(projectVolumes, eq(projectVolumes.projectId, projectMembers.projectId))
    .where(and(eq(projectVolumes.tenantId, tenantId), eq(projectVolumes.volumeId, volumeId), eq(projectMembers.userId, userId)))
    .get();
  return row !== undefined;
}

/**
 * The guard that each of `people` still belongs to `of`: the project, or
 * any project of the tenant that holds the volume. It goes in the batch
 * that gives them the work or names them reviewer.
 */
export function composeMembersHeld(db: DrizzleD1Database<any>, tenantId: string, of: { projectId: string } | { volumeId: string }, people: readonly (string | null | undefined)[]): BatchItem<"sqlite">[] {
  const where = "projectId" in of
    ? sql`m.project_id = ${of.projectId}`
    : sql`m.project_id IN (SELECT pv.project_id FROM project_volumes pv WHERE pv.volume_id = ${of.volumeId} AND +pv.tenant_id = ${tenantId})`;
  return [...new Set(people)]
    .filter((id): id is string => !!id)
    .map((id) => composeBatchGuard(db, sql`EXISTS (SELECT 1 FROM project_members m WHERE m.user_id = ${id} AND ${where})`, PERSON_ACCESS_CHANGED));
}

/** The kinds of a record's own work, the queries and the follow-ups, as text of the statement: a bound value for each kind would count toward the limit of a hundred. */
const recordKinds = () => sql.raw([...QUERY_TASK_KINDS, ...FOLLOW_UP_KINDS].map((k) => `'${k}'`).join(", "));

/**
 * True on a `tasks` row when `userId` belongs to a project holding the
 * volume the task covers, or, for a task on no volume (a possible
 * duplicate, a split), for a query and for a follow-up, to the task's
 * own project. These two name the volume their record belongs to but
 * cover only the record, so the task stays with the project it was
 * filed under, whichever
 * project catalogs the volume. The `+` keeps the holders read by the
 * volume, and not through the workspace, for each task.
 */
export function memberForTaskSql(userId: string): SQL {
  return sql`(EXISTS (SELECT 1 FROM task_records r
    JOIN project_volumes pv ON pv.volume_id = r.record_id AND +pv.tenant_id = tasks.tenant_id
    JOIN project_members pm ON pm.project_id = pv.project_id
    WHERE r.task_id = tasks.id AND r.record_type = 'volume' AND pm.user_id = ${userId})
    OR ((tasks.volume_description_id IS NULL OR tasks.kind IN (${recordKinds()}))
      AND NOT EXISTS (SELECT 1 FROM task_records v WHERE v.task_id = tasks.id AND v.record_type = 'volume')
      AND EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = tasks.project_id AND m.user_id = ${userId})))`;
}

export type CardProject = (volumeId: string, taskProjectId: string | null | undefined, homeProjectId: string) => string;

export async function loadCardProjects(
  db: DrizzleD1Database<any>,
  tenantId: string,
  userId: string,
  volumeIds: readonly string[],
): Promise<CardProject> {
  const mine = new Set(
    (await db.select({ projectId: projectMembers.projectId }).from(projectMembers).where(eq(projectMembers.userId, userId)).all()).map((r) => r.projectId),
  );
  const holders = new Map<string, { projectId: string; name: string }[]>();
  const ids = [...new Set(volumeIds)];
  for (let i = 0; i < ids.length; i += READ_CHUNK) {
    const rows = await db
      .select({ volumeId: projectVolumes.volumeId, projectId: projectVolumes.projectId, name: projects.name })
      .from(projectVolumes)
      .innerJoin(projects, eq(projects.id, projectVolumes.projectId))
      .where(and(ofTenant(projectVolumes.tenantId, tenantId), inArray(projectVolumes.volumeId, ids.slice(i, i + READ_CHUNK))))
      .all();
    for (const r of rows) holders.set(r.volumeId, [...(holders.get(r.volumeId) ?? []), { projectId: r.projectId, name: r.name }]);
  }
  for (const list of holders.values()) list.sort((a, b) => a.name.localeCompare(b.name) || a.projectId.localeCompare(b.projectId));
  return (volumeId, taskProjectId, homeProjectId) => {
    const held = holders.get(volumeId) ?? [];
    if (taskProjectId && mine.has(taskProjectId) && held.some((h) => h.projectId === taskProjectId)) return taskProjectId;
    return held.find((h) => mine.has(h.projectId))?.projectId ?? homeProjectId;
  };
}

// @version v0.12.0
