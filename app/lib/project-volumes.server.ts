/**
 * The Projects That Hold a Volume
 *
 * This module deals with `project_volumes`, the table that records which
 * projects hold which cataloguing volume (migration 0139). A volume is
 * one row per volume description, with its pages, entries and
 * segmentation stored once; a project holds it through this join, and
 * several projects of one workspace can hold the same volume. A project
 * holds only volumes of its own workspace.
 *
 * `volumeInProjectSql` is the condition a statement over `volumes` uses
 * to ask whether a project holds a volume: the volume is in the project
 * when a join row says so, whatever `volumes.project_id` names. `holdingProjects` lists a
 * volume's projects in the workspace, in the order they took it.
 *
 * `requireVolumeRole` is the role check for a volume reached without a
 * project in hand (a page, an entry, a comment, a flag). A person's role
 * in any project that holds the volume applies on it, until volume work
 * moves onto tasks. It answers 404 when the volume is not in the request
 * workspace or no project of that workspace holds it, and 403 when the
 * person holds none of the required roles in any holding project. It
 * returns the first holding project in which the person has a required
 * role (for an admin, the first holding project), which callers record
 * on activity rows, and the person's memberships across every holding
 * project, from which callers derive lead or workflow roles. The
 * memberships are read through `activeProjectMemberships`, so none
 * counts while the workspace has the work system off.
 *
 * `composeAddToProject` and `composeRepointHome` are batch statements.
 * The first adds a join row only when the project and the volume are
 * both in the workspace given, and is a no-op when the row exists. The
 * second keeps `volumes.project_id` meaningful: until a later release
 * drops it, that column names the volume's first holding project, so
 * when the project it names lets the volume go, it moves to the earliest
 * other holding project. When no other project holds the volume, the
 * volume is deleted by its caller instead, and the column is left alone.
 * `composeRepointHomes` does the same for every volume of a project
 * being deleted.
 *
 * @version v0.10.0
 */
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { projects, projectVolumes, volumes } from "../db/schema";
import { activeProjectMemberships } from "./projects.server";

/** True for a row of `volumes` that `projectId` holds. */
export function volumeInProjectSql(projectId: string): SQL {
  return sql`EXISTS (SELECT 1 FROM project_volumes pv WHERE pv.volume_id = "volumes"."id" AND pv.project_id = ${projectId})`;
}

/** The volume's holding projects in `tenantId`, by when they took it. */
export async function holdingProjects(
  db: DrizzleD1Database<any>,
  tenantId: string,
  volumeId: string,
): Promise<Array<{ projectId: string; addedAt: number }>> {
  return db
    .select({ projectId: projectVolumes.projectId, addedAt: projectVolumes.addedAt })
    .from(projectVolumes)
    .innerJoin(projects, eq(projects.id, projectVolumes.projectId))
    .where(
      and(
        eq(projectVolumes.volumeId, volumeId),
        eq(projectVolumes.tenantId, tenantId),
        eq(projects.tenantId, tenantId),
      ),
    )
    .orderBy(projectVolumes.addedAt, projectVolumes.projectId)
    .all();
}

/**
 * The role check for a volume through any project that holds it. See the
 * module header for the rule and the statuses.
 */
export async function requireVolumeRole(
  db: DrizzleD1Database<any>,
  tenant: { id: string; workSystemEnabled: boolean },
  userId: string,
  volumeId: string,
  requiredRoles: string[],
  isAdmin = false,
): Promise<{ projectId: string; memberships: VolumeMembership[] }> {
  const tenantId = tenant.id;
  const volume = await db
    .select({ id: volumes.id })
    .from(volumes)
    .where(and(eq(volumes.id, volumeId), eq(volumes.tenantId, tenantId)))
    .get();
  if (!volume) throw new Response("Not Found", { status: 404 });

  const holders = await holdingProjects(db, tenantId, volumeId);
  if (holders.length === 0) throw new Response("Not Found", { status: 404 });

  // The person's memberships, through `activeProjectMemberships`, so that
  // none counts while the workspace has the work system off; then those
  // in the volume's holding projects.
  const holderIds = new Set(holders.map((h) => h.projectId));
  const memberships = (await activeProjectMemberships(db, tenant, userId)).filter((m) => holderIds.has(m.projectId));

  if (isAdmin) return { projectId: holders[0].projectId, memberships };

  const chosen = holders.find((h) =>
    memberships.some((m) => m.projectId === h.projectId && requiredRoles.includes(m.role)),
  );
  if (!chosen) throw new Response("Forbidden", { status: 403 });
  return { projectId: chosen.projectId, memberships };
}

/** A membership `requireVolumeRole` counts: one of the person's, in a project that holds the volume. */
export type VolumeMembership = { id: string; projectId: string; role: string };

/**
 * Adds `volumeId` to `projectId`, only when both are in `tenantId`; a
 * no-op when the project already holds the volume.
 */
export function composeAddToProject(
  db: DrizzleD1Database<any>,
  row: { tenantId: string; projectId: string; volumeId: string; addedBy: string | null; now: number },
): BatchItem<"sqlite"> {
  return db
    .insert(projectVolumes)
    .select(
      sql`SELECT ${crypto.randomUUID()}, ${row.tenantId}, ${row.projectId}, ${row.volumeId}, ${row.addedBy}, ${row.now}
        WHERE EXISTS (SELECT 1 FROM projects p WHERE p.id = ${row.projectId} AND p.tenant_id = ${row.tenantId})
          AND EXISTS (SELECT 1 FROM volumes v WHERE v.id = ${row.volumeId} AND v.tenant_id = ${row.tenantId})`,
    )
    .onConflictDoNothing({ target: [projectVolumes.projectId, projectVolumes.volumeId] });
}

/**
 * When `volumes.project_id` names `leavingProjectId`, moves it to the
 * earliest other holding project; no change otherwise, or when no other
 * project holds the volume.
 */
export function composeRepointHome(
  db: DrizzleD1Database<any>,
  tenantId: string,
  volumeId: string,
  leavingProjectId: string,
): BatchItem<"sqlite"> {
  const otherHolder = sql`(SELECT pv.project_id FROM project_volumes pv
    WHERE pv.volume_id = ${volumeId} AND pv.tenant_id = ${tenantId} AND pv.project_id != ${leavingProjectId}
    ORDER BY pv.added_at, pv.project_id LIMIT 1)`;
  return db
    .update(volumes)
    .set({ projectId: otherHolder })
    .where(
      and(
        eq(volumes.id, volumeId),
        eq(volumes.tenantId, tenantId),
        eq(volumes.projectId, leavingProjectId),
        sql`${otherHolder} IS NOT NULL`,
      ),
    );
}

/**
 * For a project being deleted: moves `volumes.project_id` of every
 * volume that names `leavingProjectId` and that another project also
 * holds to the earliest other holder. Volumes no other project holds
 * are left to be deleted with the project.
 */
export function composeRepointHomes(
  db: DrizzleD1Database<any>,
  tenantId: string,
  leavingProjectId: string,
): BatchItem<"sqlite"> {
  const otherHolder = sql`(SELECT pv.project_id FROM project_volumes pv
    WHERE pv.volume_id = "volumes"."id" AND pv.tenant_id = ${tenantId} AND pv.project_id != ${leavingProjectId}
    ORDER BY pv.added_at, pv.project_id LIMIT 1)`;
  return db
    .update(volumes)
    .set({ projectId: otherHolder })
    .where(and(eq(volumes.tenantId, tenantId), eq(volumes.projectId, leavingProjectId), sql`${otherHolder} IS NOT NULL`));
}

// @version v0.10.0
