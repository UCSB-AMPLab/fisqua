/**
 * Task envelope — the person acting, read from the database
 *
 * This module deals with building the `TaskActor` the envelope's policy
 * reads (`./contract.ts`) for the person making a request, so a route
 * can call the envelope with who is acting.
 *
 *   - `standing`: the person's standing in effect in the workspace, as
 *     the request carries it: the auth middleware reads it once per
 *     request (`loadStanding`), with the federation's default for a
 *     grant-holder and the platform admin's fixed Reviewer. A person
 *     with no standing is taken as a Volunteer here, and marked
 *     `noStanding`: the envelope refuses them every move of their own
 *     (start, submit, approve, send back), as the access checks
 *     (`loadSubjectAccess`) give them read-only access.
 *   - `isWorkspaceAdmin`: the request's effective `isAdmin`, so a
 *     steward grant counts as it does everywhere else.
 *   - `areaAdmin`: the module areas the person administers, from their
 *     flags: cataloguing from `isCollabAdmin`, records from
 *     `isRecordsAdmin`, authorities from `isAuthoritiesAdmin`, capture
 *     from `isDigitizationAdmin`; a super admin administers all four.
 *   - `leadOf`: the projects of the workspace in which the person has a
 *     lead membership; for a federation steward, every project of the
 *     federation's member workspaces. Someone who asks about known
 *     projects names them (`projectIds`), and a steward's are then read
 *     by their ids instead of from every project there is.
 *   - `reviewsNothing`: their standing lets them review nothing.
 *   - `isSteward`: `isFederationSteward`.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, eq, sql } from "drizzle-orm";
import type { Tenant, User } from "../../context";
import { projectMembers, projects, tenants } from "../../db/schema";
import { isFederationSteward, loadFederationRoles } from "../federation.server";
import type { TaskActor } from "./contract";
import { standingReviews } from "./policy";
import type { TaskModule } from "./types";

/** The person as an actor, given whether they are a steward and the projects they lead. */
function actorOf(tenant: Tenant, user: User, isSteward: boolean, leads: ReadonlyArray<{ id: string }>): TaskActor {
  const areaAdmin = new Set<TaskModule>();
  if (user.isCollabAdmin || user.isSuperAdmin) areaAdmin.add("cataloguing");
  if (user.isRecordsAdmin || user.isSuperAdmin) areaAdmin.add("records");
  if (user.isAuthoritiesAdmin || user.isSuperAdmin) areaAdmin.add("authorities");
  if (user.isDigitizationAdmin || user.isSuperAdmin) areaAdmin.add("capture");
  return {
    userId: user.id,
    standing: user.standing ?? "volunteer",
    tenantId: tenant.id,
    isWorkspaceAdmin: user.isAdmin,
    areaAdmin,
    leadOf: new Set(leads.map((r) => r.id)),
    isSteward,
    noStanding: user.standing === null,
    reviewsNothing: !standingReviews(tenant, user.standing),
  };
}

export async function loadTaskActor(db: DrizzleD1Database<any>, tenant: Tenant, user: User, opts: { projectIds?: readonly string[] } = {}): Promise<TaskActor> {
  const isSteward = await isFederationSteward(db, user, tenant);
  const leadRows = isSteward
    ? await db
        .select({ id: projects.id })
        .from(projects)
        .innerJoin(tenants, eq(tenants.id, projects.tenantId))
        .where(and(opts.projectIds ? sql`${projects.id} IN (SELECT value FROM json_each(${JSON.stringify(opts.projectIds)}))` : undefined, eq(tenants.federationId, tenant.federationId)))
        .all()
    : await db
        .select({ id: projectMembers.projectId })
        .from(projectMembers)
        .innerJoin(projects, eq(projects.id, projectMembers.projectId))
        .where(and(eq(projectMembers.userId, user.id), eq(projectMembers.role, "lead"), eq(projects.tenantId, tenant.id)))
        .all();

  return actorOf(tenant, user, isSteward, leadRows);
}

/** Many people as actors, by id, as `loadTaskActor` gives each on the projects `projectIds`, in a number of queries that does not grow with them. */
export async function loadTaskActors(db: DrizzleD1Database<any>, tenant: Tenant, people: readonly User[], projectIds: readonly string[]): Promise<Map<string, TaskActor>> {
  if (people.length === 0) return new Map();
  const ids = people.map((u) => u.id);
  const { isSteward } = await loadFederationRoles(db, tenant, ids);
  const among = (values: readonly string[]) => sql`(SELECT value FROM json_each(${JSON.stringify(values)}))`;
  const shared = await db
    .select({ id: projects.id })
    .from(projects)
    .innerJoin(tenants, eq(tenants.id, projects.tenantId))
    .where(and(sql`${projects.id} IN ${among(projectIds)}`, eq(tenants.federationId, tenant.federationId)))
    .all();
  const led = await db
    .select({ id: projectMembers.projectId, userId: projectMembers.userId })
    .from(projectMembers)
    .innerJoin(projects, eq(projects.id, projectMembers.projectId))
    .where(and(sql`${projectMembers.userId} IN ${among(ids)}`, eq(projectMembers.role, "lead"), eq(projects.tenantId, tenant.id)))
    .all();
  return new Map(people.map((u) => [u.id, isSteward(u) ? actorOf(tenant, u, true, shared) : actorOf(tenant, u, false, led.filter((l) => l.userId === u.id))]));
}

// @version v0.12.0
