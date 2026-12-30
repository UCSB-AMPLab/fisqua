/**
 * Standings — the Rule and the Readers
 *
 * This module deals with a person's standing in a workspace as screens
 * and loaders read it. It holds nothing server-only, so a route's
 * browser code may import it; the audited write lives in
 * `./standings.server.ts`, which re-exports everything here.
 *
 * `effectiveStanding` is the one rule for the standing in effect: the
 * stored row's value when there is a row (`null` for "no standing", set
 * by a Cataloguing admin); with no row, Cataloguer by the federation's
 * default for a person who reaches the workspace through a federation
 * grant, and none for anyone else. It also says where the standing
 * comes from, so a page can mark the default.
 *
 * `loadStandings` reads the stored rows of many people of one workspace
 * at once, in chunks so no query binds too many values; a person with
 * no row is absent from the map. Only the screens that must tell "none"
 * from "never set" read it. `loadEffectiveStandings` is what lists and
 * pickers read: each person's standing in effect, through
 * `effectiveStanding`, with the federation's default for a person of
 * another workspace who holds a membership in this workspace's
 * federation and has no row here, and Reviewer for a platform admin,
 * who acts as one in every workspace (the standing the auth middleware
 * and the task envelope use), whatever row is stored.
 *
 * `StandingShown` is what a standing form showed and posts as its
 * baseline: a standing, `none`, `federation_default` or `unset`.
 *
 * @version v0.12.0
 */

import { and, eq, inArray, ne } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { federationMemberships, users, workspaceStandings } from "../db/schema";
import type { Tenant } from "../context";
import type { StandingSource } from "./people";
import type { Standing } from "./validation/enums";

/** At most this many ids are bound in one read. */
const READ_CHUNK = 90;

/** The standing in effect from a stored value (`undefined`: no row). */
export function effectiveStanding(
  stored: Standing | null | undefined,
  viaGrant: boolean,
): { standing: Standing | null; source: StandingSource } {
  if (stored !== undefined) return { standing: stored, source: "workspace" };
  if (viaGrant) return { standing: "cataloguer", source: "federation_default" };
  return { standing: null, source: "workspace" };
}

/** The stored standings of `userIds` in one workspace; people with no row are absent. */
export async function loadStandings(
  db: DrizzleD1Database<any>,
  tenantId: string,
  userIds: readonly string[],
): Promise<Map<string, Standing | null>> {
  const out = new Map<string, Standing | null>();
  const distinct = [...new Set(userIds)];
  for (let i = 0; i < distinct.length; i += READ_CHUNK) {
    const part = distinct.slice(i, i + READ_CHUNK);
    const rows = await db
      .select({ userId: workspaceStandings.userId, standing: workspaceStandings.standing })
      .from(workspaceStandings)
      .where(and(eq(workspaceStandings.tenantId, tenantId), inArray(workspaceStandings.userId, part)));
    for (const r of rows) out.set(r.userId, r.standing ?? null);
  }
  return out;
}

/**
 * The standings in effect of `userIds` in one workspace: the stored
 * row, else Cataloguer for a person of another workspace with a
 * membership in its federation, else none. Every id is in the map.
 */
export async function loadEffectiveStandings(
  db: DrizzleD1Database<any>,
  tenant: Pick<Tenant, "id" | "federationId">,
  userIds: readonly string[],
): Promise<Map<string, Standing | null>> {
  const stored = await loadStandings(db, tenant.id, userIds);
  const missing = [...new Set(userIds)].filter((id) => !stored.has(id));
  const grantHolders = new Set<string>();
  for (let i = 0; i < missing.length; i += READ_CHUNK) {
    const part = missing.slice(i, i + READ_CHUNK);
    const rows = await db
      .select({ userId: federationMemberships.userId })
      .from(federationMemberships)
      .innerJoin(users, eq(users.id, federationMemberships.userId))
      .where(
        and(
          eq(federationMemberships.federationId, tenant.federationId),
          ne(users.tenantId, tenant.id),
          inArray(federationMemberships.userId, part),
        ),
      );
    for (const r of rows) grantHolders.add(r.userId);
  }
  // A platform admin acts as a Reviewer in every workspace, as the auth
  // middleware sets it; lists show the same.
  const platformAdmins = new Set<string>();
  const all = [...new Set(userIds)];
  for (let i = 0; i < all.length; i += READ_CHUNK) {
    const rows = await db
      .select({ id: users.id })
      .from(users)
      .where(and(inArray(users.id, all.slice(i, i + READ_CHUNK)), eq(users.isPlatformAdmin, true)));
    for (const r of rows) platformAdmins.add(r.id);
  }
  const out = new Map<string, Standing | null>();
  for (const id of all) {
    out.set(id, platformAdmins.has(id) ? "reviewer" : effectiveStanding(stored.get(id), grantHolders.has(id)).standing);
  }
  return out;
}

/** What the page showed: a standing, none, the federation's default, or never set. */
export type StandingShown = Standing | "none" | "federation_default" | "unset";

// @version v0.12.0
