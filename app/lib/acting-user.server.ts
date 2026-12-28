/**
 * Acting user — a person as the auth middleware admits them to a workspace
 *
 * This module builds, outside a request, the acting person the auth
 * middleware (`app/middleware/auth.server.ts`) would put on a request
 * that person makes on a workspace's host: the user row as
 * `requireUser` reads it; the platform admin's admission
 * (`admitsAsPlatformAdmin`, then `platformAdminEffectiveUser`); else,
 * from another workspace, the federation grant (`resolveGrant`, then
 * `applyGrantEffectiveRole`); the tenant check (`requireTenantUser`);
 * and the standing in that workspace (`loadStanding`, Reviewer for a
 * platform admin). It calls the same functions, in the same order.
 *
 * `actingUsersOn` gives many people so, in a number of queries that does
 * not grow with each of them.
 *
 * The notification sweep uses it to decide where a digest's link goes,
 * so the link names only a page the reader can open. Null when the
 * person is gone, the workspace is gone or disabled, or the person does
 * not reach the workspace. Impersonation never applies: the sweep
 * acts for no operator.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { sql } from "drizzle-orm";
import type { Tenant, User } from "../context";
import { users } from "../db/schema";
import { requireUser, userOfRow } from "./auth.server";
import { applyGrantEffectiveRole, loadFederationRoles, resolveGrant, type GrantAccess } from "./federation.server";
import { admitsAsPlatformAdmin, platformAdminEffectiveUser } from "./platform-admin.server";
import { effectiveStanding, loadStanding, loadStandings } from "./standings.server";
import { findTenantById, PLATFORM_TENANT_ID, requireTenantUser } from "./tenant";

/** A person on a workspace, as a request of theirs there would carry them. */
export interface ActingUser {
  user: User;
  tenant: Tenant;
  grant: GrantAccess | null;
}

/** Whether the host of the workspace answers anyone but the operator. */
const isLive = (tenant: Tenant) => tenant.disabledAt === null && tenant.kind === "tenant";

/** Whether the person needs a grant to reach the workspace, and so whether one is looked for. */
const needsGrant = (stored: User, tenant: Tenant) => !admitsAsPlatformAdmin(stored, tenant) && stored.tenantId !== tenant.id && stored.tenantId !== PLATFORM_TENANT_ID;

/** The person with the flags they act with in the workspace, given their grant; null when they do not reach it. A platform admin has their standing too. */
function admit(stored: User, tenant: Tenant, grant: GrantAccess | null): User | null {
  const platformAdmin = admitsAsPlatformAdmin(stored, tenant);
  try {
    requireTenantUser(tenant, stored, { grant: grant ? { federationId: grant.federationId } : null, platformAdmin });
  } catch (e) {
    if (e instanceof Response) return null;
    throw e;
  }
  const user = grant ? applyGrantEffectiveRole(stored, grant) : stored;
  return platformAdmin ? { ...platformAdminEffectiveUser(user, tenant), standing: "reviewer", standingSource: "platform_admin" } : user;
}

/** The person `userId` on workspace `tenantId`, as the auth middleware admits them; null when it would not (module header). */
export async function actingUserOn(db: DrizzleD1Database<any>, userId: string, tenantId: string): Promise<ActingUser | null> {
  const stored = (await requireUser(db, userId)) as User | null;
  if (!stored) return null;
  const tenant = await findTenantById(db, tenantId);
  if (!tenant || !isLive(tenant)) return null;
  const grant = needsGrant(stored, tenant) ? await resolveGrant(db, stored, tenant) : null;
  const user = admit(stored, tenant, grant);
  if (!user) return null;
  if (user.standingSource === "platform_admin") return { user, tenant, grant };
  const { standing, source } = await loadStanding(db, tenant.id, stored.id, grant !== null);
  return { user: { ...user, standing, standingSource: source }, tenant, grant };
}

/** Those of `userIds` who reach the workspace, by id, each as `actingUserOn` gives them. */
export async function actingUsersOn(db: DrizzleD1Database<any>, userIds: readonly string[], tenant: Tenant): Promise<Map<string, ActingUser>> {
  const out = new Map<string, ActingUser>();
  if (userIds.length === 0 || !isLive(tenant)) return out;
  const rows = await db.select().from(users).where(sql`${users.id} IN (SELECT value FROM json_each(${JSON.stringify(userIds)}))`).all();
  const { grantOf } = await loadFederationRoles(db, tenant, userIds);
  const standings = await loadStandings(db, tenant.id, userIds);
  for (const row of rows) {
    const stored = userOfRow(row) as User;
    const grant = needsGrant(stored, tenant) ? grantOf(stored) : null;
    const user = admit(stored, tenant, grant);
    if (!user) continue;
    const { standing, source } = effectiveStanding(standings.get(stored.id), grant !== null);
    out.set(stored.id, { user: user.standingSource === "platform_admin" ? user : { ...user, standing, standingSource: source }, tenant, grant });
  }
  return out;
}

// @version v0.12.0
