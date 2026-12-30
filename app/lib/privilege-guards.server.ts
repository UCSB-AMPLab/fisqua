/**
 * Batch guards that the privilege a write was allowed on is still held
 *
 * This module deals with the guards a write runs at the head of its
 * batch when a person's place in the workspace, not a task, allowed it:
 * the write goes in only while that place is still theirs, so access
 * taken away between the check and the batch refuses it. Each guard
 * reads the stored user row, never the acting user the request built,
 * since a platform admin's or a grant-holder's acting user carries
 * flags and a workspace that are not their own.
 *
 *   - `admittedSql` is the admission the auth middleware applies
 *     (`./acting-user.server.ts`): the stored home workspace is the
 *     destination and it is not turned off; or the stored platform-admin
 *     flag, while the destination is a workspace (kind `tenant`) that is
 *     not turned off; or, from another workspace, a membership in the
 *     destination's federation, the federation active and the
 *     destination still in it, and neither suspended nor turned off
 *     (`resolveGrant`).
 *   - `areaWorkSql` is the work in an area `canWorkInArea` allows, from
 *     the stored rows.
 *   - `composeAdminHeld` guards an admin's write: admission, and the
 *     admin's place the write was allowed on (`user.isAdmin`). At home
 *     that is the stored `is_admin` flag alone, which is what the acting
 *     user's `isAdmin` is read from; a super admin flag held beside it
 *     does not count. Otherwise the platform-admin flag, or the
 *     federation's steward membership.
 *   - `composeLeadHeld` guards a lead's write on a volume: admission,
 *     the work system on, since no membership counts without it
 *     (`activeProjectMemberships`), and a lead membership of a project
 *     of the workspace that holds the volume.
 *
 * Both fail with the code the caller gives, which the caller answers as
 * not allowed.
 *
 * A move that several kinds of access may allow (a task's, a comment's,
 * a capture QC decision's) uses one guard instead, `composeAccessHeld`:
 * whatever the check found the person to hold (`HeldAccess`) is asked
 * again of the stored rows, by the rules the auth middleware and
 * `loadTaskActor` apply to them, and all of it must still hold. Access
 * the person gained in the meantime refuses nothing. The workspace must
 * still be in the federation the request read it in, since a grant, a
 * steward and a shared record are all of that federation.
 *
 *   - `heldByActor` says what the person acting on tasks holds, from the
 *     task actor; `volumeHeld` what someone writing on a volume holds, a
 *     role in one of its projects or the workspace admin's access.
 *   - An operator in an impersonation session has their user row in the
 *     platform workspace, which no one else on a workspace's host has;
 *     with `asRequester` that row counts as one at home.
 *   - `composeAccessHeld` fails with `ACCESS_CHANGED` for the person
 *     making the request, and `PERSON_ACCESS_CHANGED` for a person the
 *     move gives work to or names as reviewer. `accessRefusal` reads
 *     which of the two stopped a batch (`./access-refusal.ts`).
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { sql, type SQL } from "drizzle-orm";
import type { User } from "../context";
import { ACCESS_CHANGED, PERSON_ACCESS_CHANGED, type AccessRefusal } from "./access-refusal";
import { composeBatchGuard, isBatchGuardError } from "./batch-guard.server";
import type { TaskActor } from "./tasks/contract";
import type { TaskModule } from "./tasks/types";
import { PLATFORM_TENANT_ID } from "./tenant";
import type { Standing } from "./validation/enums";

/** A destination workspace. */
type Workspace = { id: string; federationId: string };

/** The stored platform-admin admission to `tenant` (module header). */
export function platformAdminSql(userId: string, tenant: Workspace): SQL {
  return sql`EXISTS (SELECT 1 FROM users pu WHERE pu.id = ${userId} AND pu.is_platform_admin = 1 AND pu.tenant_id <> ${PLATFORM_TENANT_ID})
    AND EXISTS (SELECT 1 FROM tenants pt WHERE pt.id = ${tenant.id} AND pt.kind = 'tenant' AND pt.disabled_at IS NULL)`;
}

/** A live federation membership of `role` (any role when null) into `tenant`, for a person from another workspace. */
export function grantSql(userId: string, tenant: Workspace, role: "steward" | null): SQL {
  return sql`EXISTS (SELECT 1 FROM users gu WHERE gu.id = ${userId} AND gu.tenant_id <> ${tenant.id})
    AND EXISTS (SELECT 1 FROM federation_memberships gm JOIN federations gf ON gf.id = gm.federation_id
      WHERE gm.user_id = ${userId} AND gm.federation_id = ${tenant.federationId} AND gf.status = 'active' ${role ? sql`AND gm.role = ${role}` : sql``})
    AND EXISTS (SELECT 1 FROM tenants gt WHERE gt.id = ${tenant.id} AND gt.federation_id = ${tenant.federationId} AND gt.status = 'active' AND gt.disabled_at IS NULL)`;
}

/** The person's live admission to `tenant`, from the stored rows (module header). */
export function admittedSql(userId: string, tenant: Workspace): SQL {
  return sql`((EXISTS (SELECT 1 FROM users hu WHERE hu.id = ${userId} AND hu.tenant_id = ${tenant.id})
      AND EXISTS (SELECT 1 FROM tenants ht WHERE ht.id = ${tenant.id} AND ht.disabled_at IS NULL))
    OR (${platformAdminSql(userId, tenant)})
    OR (${grantSql(userId, tenant, null)}))`;
}

/**
 * The person's work in `area` of `tenant`, from the stored rows, as
 * `canWorkInArea` decides it: at home, a workspace admin, a super admin
 * or the area's admin; a platform admin; or a federation grant, whose
 * steward is admin-equivalent and whose staff work in every area.
 */
export function areaWorkSql(userId: string, tenant: Workspace, area: "records" | "authorities"): SQL {
  const flag = area === "records" ? sql`aw.is_records_admin = 1` : sql`aw.is_authorities_admin = 1`;
  return sql`((EXISTS (SELECT 1 FROM users aw WHERE aw.id = ${userId} AND aw.tenant_id = ${tenant.id} AND (aw.is_admin = 1 OR aw.is_super_admin = 1 OR ${flag})))
    OR (${platformAdminSql(userId, tenant)})
    OR (${grantSql(userId, tenant, null)}))`;
}

/** The guard that the person still holds the admin access the write was allowed on (module header). */
export function composeAdminHeld(db: DrizzleD1Database<any>, person: { userId: string }, tenant: Workspace, code: string): BatchItem<"sqlite"> {
  const homeAdmin = sql`EXISTS (SELECT 1 FROM users au WHERE au.id = ${person.userId} AND au.tenant_id = ${tenant.id} AND au.is_admin = 1)
    AND EXISTS (SELECT 1 FROM tenants at WHERE at.id = ${tenant.id} AND at.disabled_at IS NULL)`;
  return composeBatchGuard(db, sql`((${homeAdmin}) OR (${platformAdminSql(person.userId, tenant)}) OR (${grantSql(person.userId, tenant, "steward")}))`, code);
}

/** The guard that the person is still admitted and still leads a project holding the volume (module header). */
export function composeLeadHeld(db: DrizzleD1Database<any>, person: { userId: string }, tenant: Workspace, volumeId: string, code: string): BatchItem<"sqlite"> {
  return composeBatchGuard(
    db,
    sql`${admittedSql(person.userId, tenant)}
      AND EXISTS (SELECT 1 FROM tenants WHERE id = ${tenant.id} AND crowdsourcing_enabled = 1)
      AND EXISTS (SELECT 1 FROM project_members pm
        JOIN projects p ON p.id = pm.project_id AND p.tenant_id = ${tenant.id}
        JOIN project_volumes pv ON pv.project_id = pm.project_id AND pv.tenant_id = ${tenant.id}
        WHERE pm.user_id = ${person.userId} AND pm.role = 'lead' AND pv.volume_id = ${volumeId})`,
    code,
  );
}

// ---------------------------------------------------------------------------
// One guard for whatever the check found (module header)
// ---------------------------------------------------------------------------

/** What a person was found to hold in the workspace; a field left out is not asked again. */
export interface HeldAccess {
  userId: string;
  /** The person makes the request, so an operator's own row counts as one at home. */
  asRequester?: boolean;
  /** Their standing in effect, or one that allows more. */
  standing?: Standing;
  /** The workspace admin's access: the home flag, a platform admin or a steward's grant. */
  admin?: boolean;
  /** The areas whose own admin they are. */
  areas?: Iterable<TaskModule>;
  /** A federation grant, which works in every area. */
  grant?: boolean;
  steward?: boolean;
  /** Works in this area, by any of the ways `canWorkInArea` allows. */
  worksIn?: "records" | "authorities" | "capture";
  /** Administers this area, as `canAdministerArea` allows. */
  administers?: "records" | "authorities";
  /** Leads each of these projects; a steward leads every project of the federation. */
  leads?: readonly string[];
  /** Has one of these roles in a project that holds the volume; `admin` is asked apart. */
  onVolume?: { volumeId: string; roles: readonly string[] };
  /**
   * The workspace still takes volunteers, asked while their standing is
   * Volunteer; `confined` asks it only of someone who is nothing more
   * (`isVolunteerOnly`), as the pages of volumes and tasks do.
   */
  volunteersOn?: boolean | "confined";
  /** Could review: some standing, and not a volunteer's where the workspace takes none or `volunteers` says none may. */
  reviews?: { volunteers: "allowed" | "with_other_access" | "refused" };
}

const HOME = sql`u.tenant_id = t.id`;
const OPERATOR = sql.raw(`u.tenant_id = '${PLATFORM_TENANT_ID}'`);
const PLATFORM_ADMIN = sql.raw(`(u.is_platform_admin = 1 AND u.tenant_id <> '${PLATFORM_TENANT_ID}' AND t.kind = 'tenant')`);
const GRANT = sql.raw(`(u.tenant_id NOT IN (t.id, '${PLATFORM_TENANT_ID}') AND t.status = 'active' AND f.status = 'active' AND m.role IS NOT NULL)`);
const STEWARD_GRANT = sql`(${GRANT} AND m.role = 'steward')`;
const STEWARD = sql`(f.status = 'active' AND (m.role = 'steward' OR (t.id = f.lead_tenant_id AND ((${HOME} AND u.is_admin = 1) OR ${PLATFORM_ADMIN}))))`;
/** The standing in effect (`effectiveStanding`), Reviewer for a platform admin. */
const STANDING = sql`(CASE WHEN ${PLATFORM_ADMIN} THEN 'reviewer' WHEN s.user_id IS NOT NULL THEN s.standing WHEN ${GRANT} THEN 'cataloguer' END)`;
/** Each standing with those that allow more. */
const STANDINGS_FROM: Record<Standing, string> = { volunteer: "'volunteer', 'cataloguer', 'reviewer'", cataloguer: "'cataloguer', 'reviewer'", reviewer: "'reviewer'" };
const VOLUNTEERS_ON = sql`(t.volunteers_enabled = 1 AND t.crowdsourcing_enabled = 1)`;
const AREA_FLAG: Record<TaskModule, SQL> = {
  cataloguing: sql`u.is_collab_admin`,
  records: sql`u.is_records_admin`,
  authorities: sql`u.is_authorities_admin`,
  capture: sql`u.is_digitization_admin`,
};
/** A role flag of their own, or a grant: what makes someone more than a volunteer (`isVolunteerOnly`). */
const MORE_THAN_VOLUNTEER = sql`(${PLATFORM_ADMIN} OR (f.status = 'active' AND m.role IS NOT NULL) OR (${HOME} AND 1 IN (u.is_admin, u.is_super_admin, u.is_collab_admin,
  u.is_user_manager, u.is_records_admin, u.is_authorities_admin, u.is_imports_admin, u.is_digitization_admin)))`;

/** The person `u` in the workspace `t`, with what the terms above read. */
const personIn = (tenantId: string, userId: string): SQL => sql`FROM users u JOIN tenants t ON t.id = ${tenantId} AND t.disabled_at IS NULL
    LEFT JOIN federations f ON f.id = t.federation_id
    LEFT JOIN federation_memberships m ON m.user_id = u.id AND m.federation_id = t.federation_id
    LEFT JOIN workspace_standings s ON s.user_id = u.id AND s.tenant_id = t.id
    WHERE u.id = ${userId}`;

/** True while the person's standing in effect is Volunteer and the workspace takes no volunteers. */
export function volunteerOffSql(tenantId: string, userId: string): SQL {
  return sql`EXISTS (SELECT 1 ${personIn(tenantId, userId)} AND ${STANDING} = 'volunteer' AND NOT ${VOLUNTEERS_ON})`;
}

/** True while the person holds all of `held` in the workspace, from the stored rows (module header). */
export function accessHeldSql(tenant: Workspace, held: HeldAccess): SQL {
  const own = held.asRequester ? sql`(${HOME} OR ${OPERATOR})` : HOME;
  const all: SQL[] = [sql`(${own} OR ${PLATFORM_ADMIN} OR ${GRANT})`];
  if (held.standing) all.push(sql`${STANDING} IN (${sql.raw(STANDINGS_FROM[held.standing])})`);
  if (held.admin) all.push(sql`((${own} AND u.is_admin = 1) OR ${PLATFORM_ADMIN} OR ${STEWARD_GRANT})`);
  for (const area of held.areas ?? []) {
    all.push(sql`((${own} AND (${AREA_FLAG[area]} = 1 OR u.is_super_admin = 1)) OR ${PLATFORM_ADMIN} ${area === "cataloguing" ? sql`OR ${STEWARD_GRANT}` : sql``})`);
  }
  if (held.grant) all.push(sql`(${GRANT} OR ${PLATFORM_ADMIN})`);
  if (held.steward) all.push(STEWARD);
  if (held.worksIn) all.push(sql`((${own} AND 1 IN (u.is_admin, u.is_super_admin, ${AREA_FLAG[held.worksIn]})) OR ${PLATFORM_ADMIN} OR ${GRANT})`);
  if (held.administers) all.push(sql`((${own} AND 1 IN (u.is_admin, u.is_super_admin, ${AREA_FLAG[held.administers]})) OR ${PLATFORM_ADMIN} OR ${STEWARD_GRANT})`);
  if (held.leads?.length) {
    all.push(sql`(${STEWARD} OR NOT EXISTS (SELECT 1 FROM json_each(${JSON.stringify(held.leads)}) l WHERE l.value NOT IN (
      SELECT pm.project_id FROM project_members pm JOIN projects p ON p.id = pm.project_id AND p.tenant_id = t.id WHERE pm.user_id = u.id AND pm.role = 'lead')))`);
  }
  if (held.onVolume) {
    all.push(sql`(t.crowdsourcing_enabled = 1 AND EXISTS (SELECT 1 FROM project_members vm JOIN project_volumes pv ON pv.project_id = vm.project_id AND pv.tenant_id = t.id
      WHERE vm.user_id = u.id AND pv.volume_id = ${held.onVolume.volumeId} AND vm.role IN (SELECT value FROM json_each(${JSON.stringify(held.onVolume.roles)}))))`);
  }
  if (held.volunteersOn) all.push(sql`(${STANDING} <> 'volunteer' OR ${VOLUNTEERS_ON}${held.volunteersOn === "confined" ? sql` OR ${MORE_THAN_VOLUNTEER}` : sql``})`);
  if (held.reviews) {
    const { volunteers } = held.reviews;
    const asVolunteer = volunteers === "refused" ? sql`0` : volunteers === "allowed" ? VOLUNTEERS_ON : sql`(${VOLUNTEERS_ON} AND ${MORE_THAN_VOLUNTEER})`;
    all.push(sql`(${STANDING} IN ('cataloguer', 'reviewer') OR (${STANDING} = 'volunteer' AND ${asVolunteer}))`);
  }
  return sql`EXISTS (SELECT 1 ${personIn(tenant.id, held.userId)} AND t.federation_id = ${tenant.federationId} AND ${sql.join(all, sql` AND `)})`;
}

/** The guard that the person still holds all of `held`; it goes before the statements it allows. */
export function composeAccessHeld(db: DrizzleD1Database<any>, tenant: Workspace, held: HeldAccess, code: AccessRefusal = ACCESS_CHANGED): BatchItem<"sqlite"> {
  return composeBatchGuard(db, accessHeldSql(tenant, held), code);
}

/** Which of the two access guards stopped the batch, or null. */
export function accessRefusal(error: unknown): AccessRefusal | null {
  return isBatchGuardError(error, ACCESS_CHANGED) ? ACCESS_CHANGED : isBatchGuardError(error, PERSON_ACCESS_CHANGED) ? PERSON_ACCESS_CHANGED : null;
}

/** What the acting user writes on a volume with: the admin's access, or one of `roles` in a project that holds it (module header). */
export function volumeHeld(user: Pick<User, "id" | "isAdmin" | "standing">, volumeId: string, roles: readonly string[]): HeldAccess {
  return { userId: user.id, asRequester: true, ...(user.isAdmin ? { admin: true } : { onVolume: { volumeId, roles }, standing: user.standing ?? undefined, volunteersOn: user.standing === "volunteer" && "confined" }) };
}

/** What the person acting on tasks of `projectIds` holds, as `loadTaskActor` read it (module header). */
export function heldByActor(actor: TaskActor, projectIds: readonly string[], volunteersOn: boolean): HeldAccess {
  return {
    userId: actor.userId,
    asRequester: true,
    standing: actor.noStanding ? undefined : actor.standing,
    admin: actor.isWorkspaceAdmin,
    areas: actor.areaAdmin,
    steward: actor.isSteward,
    leads: [...new Set(projectIds)].filter((id) => actor.leadOf.has(id)),
    volunteersOn: actor.standing === "volunteer" && !actor.noStanding && volunteersOn,
  };
}

// @version v0.12.0
