/**
 * Who Opens the Records of a Workspace — for people who are not on the request
 *
 * This module deals with one question about other people, many at once:
 * whether a person opens the pages of an area's records (`records` for
 * descriptions and repositories, `authorities` for people and places) in
 * a workspace. A page asks it of the person on the request; whatever
 * names a record to someone else, or gives them work on it, asks it here:
 * the notices of a reply, the digest, the people a follow-up can be given
 * to, and the cards of another workspace on the work board.
 *
 * The rules are the pages' own, read from the stored rows:
 *
 *   - the workspace is live, has the work system, to which comments and
 *     tasks belong, and, for authorities, has that capability;
 *   - a person at home there is an admin of the workspace or of the area
 *     (`canAdministerArea`);
 *   - a person of another workspace has a membership in its federation,
 *     which must be active, as the workspace must not be suspended
 *     (`resolveGrant`);
 *   - a platform admin opens every live workspace
 *     (`admitsAsPlatformAdmin`).
 *
 * Both lists are bound as one value each, so the number of people and
 * workspaces changes neither the statements nor what they bind.
 *
 * @version v0.12.0
 */
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, eq, sql } from "drizzle-orm";
import { federationMemberships, federations, tenants, users } from "../db/schema";
import { admitsAsPlatformAdmin, platformAdminsAmong } from "./platform-admin.server";
import { PLATFORM_TENANT_ID } from "./tenant";
import { canAdministerArea } from "./user-access.server";

export type RecordArea = "records" | "authorities";

/** Whether a person opens an area's records in a workspace; false for anyone and any workspace not asked about. */
export type RecordReaders = (userId: string, tenantId: string, area: RecordArea) => boolean;

/** Reads what `RecordReaders` answers from, for every person in every workspace given. */
export async function loadRecordReaders(db: DrizzleD1Database<any>, userIds: readonly string[], tenantIds: readonly string[]): Promise<RecordReaders> {
  if (userIds.length === 0 || tenantIds.length === 0) return () => false;
  const people = [...new Set(userIds)];
  const platformAdmins = await platformAdminsAmong(db, people);
  const rows = await db
    .select({
      userId: users.id,
      home: users.tenantId,
      isAdmin: users.isAdmin,
      isSuperAdmin: users.isSuperAdmin,
      isRecordsAdmin: users.isRecordsAdmin,
      isAuthoritiesAdmin: users.isAuthoritiesAdmin,
      isImportsAdmin: users.isImportsAdmin,
      isDigitizationAdmin: users.isDigitizationAdmin,
      tenantId: tenants.id,
      kind: tenants.kind,
      status: tenants.status,
      disabledAt: tenants.disabledAt,
      workSystem: tenants.workSystemEnabled,
      authorities: tenants.authoritiesEnabled,
      federationStatus: federations.status,
      membership: federationMemberships.id,
    })
    .from(users)
    .innerJoin(tenants, sql`${tenants.id} IN (SELECT value FROM json_each(${JSON.stringify([...new Set(tenantIds)])}))`)
    .leftJoin(federations, eq(federations.id, tenants.federationId))
    .leftJoin(federationMemberships, and(eq(federationMemberships.userId, users.id), eq(federationMemberships.federationId, tenants.federationId)))
    .where(sql`${users.id} IN (SELECT value FROM json_each(${JSON.stringify(people)}))`)
    .all();
  const open = new Set<string>();
  for (const r of rows) {
    if (r.kind !== "tenant" || r.disabledAt !== null || !r.workSystem) continue;
    const everywhere = admitsAsPlatformAdmin({ isPlatformAdmin: platformAdmins.has(r.userId), tenantId: r.home }, r);
    const granted = r.home !== r.tenantId && r.home !== PLATFORM_TENANT_ID && r.membership !== null && r.status !== "suspended" && r.federationStatus === "active";
    for (const area of ["records", "authorities"] as const) {
      if (area === "authorities" && !r.authorities) continue;
      if (everywhere || granted || (r.home === r.tenantId && canAdministerArea(r, area))) open.add(`${r.userId} ${r.tenantId} ${area}`);
    }
  }
  return (userId, tenantId, area) => open.has(`${userId} ${tenantId} ${area}`);
}

// @version v0.12.0
