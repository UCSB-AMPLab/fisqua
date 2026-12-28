/**
 * Standings — Reading and Writing a Person's Standing
 *
 * This module deals with a person's standing in a workspace (Volunteer,
 * Cataloguer or Reviewer), which `workspace_standings` holds, one row per
 * person and workspace. A row with a null standing means the workspace's
 * Cataloguing admin set "no standing"; no row means nobody has set one.
 *
 * `loadStanding` reads one person's standing for the request, through
 * `effectiveStanding` (`./standings.ts`, the one rule for the standing
 * in effect): the row's value when there is a row; with no row,
 * Cataloguer by the federation's default for a person reaching the
 * workspace through a federation grant (`viaGrant`), and no standing for
 * anyone else. The source it returns lets the user page mark the
 * default. The readers screens also use (`effectiveStanding`,
 * `loadStandings`, `loadEffectiveStandings`) live in `./standings.ts`,
 * which holds nothing server-only, and are re-exported here.
 *
 * `applySetStanding` is the one audited write. The page posts the
 * standing it showed (`shown`: a standing, `none` for a null row,
 * `federation_default` for a grant-holder with no row, `unset` for a
 * person with no row) and the one wanted (`to`). In one D1 batch, which
 * D1 runs as one transaction, Fisqua writes the `set_standing` audit row
 * only while the stored state is still the one the page showed, then the
 * upsert only while that audit row exists (the marker pattern of
 * `applyRoleChanges` in `access-changes.server.ts`), so either both land
 * or neither does. Volunteer is refused unless the workspace has the
 * work system and its volunteers switch on, and any write is refused
 * without the work system, whatever the form posted. Who may write, and
 * that nobody sets their own standing, is decided by the caller.
 *
 * @version v0.12.0
 */

import { and, eq } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { workspaceStandings } from "../db/schema";
import type { Tenant } from "../context";
import { recordAccessChange, type AccessActor, type Statement } from "./access-changes.server";
import type { StandingSource } from "./people";
import type { Standing } from "./validation/enums";
import { effectiveStanding, type StandingShown } from "./standings";

// The rule for a standing in effect and the readers lists use live in
// `./standings.ts`, which screens can import too; re-exported here for
// the server callers.
export { effectiveStanding, loadEffectiveStandings, loadStandings, type StandingShown } from "./standings";

/** One person's standing in a workspace, and where it comes from. */
export async function loadStanding(
  db: DrizzleD1Database<any>,
  tenantId: string,
  userId: string,
  viaGrant: boolean,
): Promise<{ standing: Standing | null; source: StandingSource }> {
  const rows = await db
    .select({ standing: workspaceStandings.standing })
    .from(workspaceStandings)
    .where(and(eq(workspaceStandings.tenantId, tenantId), eq(workspaceStandings.userId, userId)))
    .limit(1);
  return effectiveStanding(rows.length > 0 ? rows[0].standing ?? null : undefined, viaGrant);
}

export type SetStandingResult =
  | { ok: true }
  | { ok: false; error: "standing_changed" | "volunteers_off" | "work_system_off" };

/** The stored state is still `shown`. */
function storedStateIs(tenantId: string, userId: string, shown: StandingShown): Statement {
  if (shown === "unset" || shown === "federation_default") {
    return {
      sql: "NOT EXISTS (SELECT 1 FROM workspace_standings WHERE tenant_id = ? AND user_id = ?)",
      params: [tenantId, userId],
    };
  }
  if (shown === "none") {
    return {
      sql: "EXISTS (SELECT 1 FROM workspace_standings WHERE tenant_id = ? AND user_id = ? AND standing IS NULL)",
      params: [tenantId, userId],
    };
  }
  return {
    sql: "EXISTS (SELECT 1 FROM workspace_standings WHERE tenant_id = ? AND user_id = ? AND standing = ?)",
    params: [tenantId, userId, shown],
  };
}

/** Sets one person's standing with its audit row, or nothing (module header). */
export async function applySetStanding(args: {
  d1: D1Database;
  tenant: Pick<Tenant, "id" | "workSystemEnabled" | "volunteersEnabled">;
  targetUserId: string;
  shown: StandingShown;
  to: Standing | null;
  actor: AccessActor;
  now: number;
  newId: () => string;
}): Promise<SetStandingResult> {
  const { d1, tenant, targetUserId, shown, to, actor, now } = args;
  if (!tenant.workSystemEnabled) return { ok: false, error: "work_system_off" };
  if (to === "volunteer" && !tenant.volunteersEnabled) return { ok: false, error: "volunteers_off" };

  const auditId = args.newId();
  const audit = recordAccessChange({
    id: auditId,
    now,
    actor,
    action: "set_standing",
    tenantId: tenant.id,
    targetUserId,
    details: { from: shown === "none" ? null : shown, to },
    condition: storedStateIs(tenant.id, targetUserId, shown),
  });
  const write: Statement = {
    sql:
      "INSERT INTO workspace_standings (tenant_id, user_id, standing, set_by, set_at)\n" +
      "SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM audit_log WHERE id = ?)\n" +
      "ON CONFLICT (tenant_id, user_id) DO UPDATE SET standing = excluded.standing, set_by = excluded.set_by, set_at = excluded.set_at;",
    params: [tenant.id, targetUserId, to, actor.user.id, now, auditId],
  };
  await d1.batch([audit, write].map((s) => d1.prepare(s.sql).bind(...s.params)));
  const landed = await d1.prepare("SELECT 1 AS landed FROM audit_log WHERE id = ?").bind(auditId).first();
  return landed ? { ok: true } : { ok: false, error: "standing_changed" };
}

// @version v0.12.0
