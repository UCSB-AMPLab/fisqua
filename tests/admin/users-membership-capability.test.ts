/**
 * Tests — the user page's cataloguing writes and the work system
 *
 * The user page sets a person's standing (`setStanding`) and no longer
 * changes project memberships: those are managed on the Team page and
 * a project's members page. This suite pins that the action checks the
 * work system itself before it sets a standing (404 with it off, and
 * nothing written), and that the old membership intents
 * (`assignToProject`, `changeRole`, `removeFromProject`) change nothing
 * whether the work system is on or off.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { grantContext, impersonationContext, tenantContext, userContext } from "../../app/context";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { action } from "../../app/routes/_auth.admin.users.$id";

const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
const memberships = async (userId: string) =>
  (await env.DB.prepare("SELECT project_id, role FROM project_members WHERE user_id = ? ORDER BY project_id").bind(userId).all()).results;

describe("the user page's cataloguing writes", () => {
  let adminId: string;
  let targetId: string;
  let projectA: string;
  let projectB: string;
  let membershipId: string;

  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
    adminId = (await createTestUser({ email: "admin-memberships@example.test", isAdmin: true })).id;
    await run("UPDATE users SET is_user_manager = 1 WHERE id = ?", adminId);
    targetId = (await createTestUser({ email: "target-memberships@example.test" })).id;
    projectA = crypto.randomUUID();
    projectB = crypto.randomUUID();
    for (const id of [projectA, projectB]) {
      await run("INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES (?, ?, 'Proyecto', ?, 1, 1)", id, DEFAULT_TEST_TENANT_ID, adminId);
    }
    membershipId = crypto.randomUUID();
    await run("INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (?, ?, ?, 'member', 1)", membershipId, projectA, targetId);
  });

  async function post(fields: Record<string, string>, workSystem: boolean): Promise<unknown> {
    const request = new Request("http://neogranadina.fisqua.test/admin/users/x", { method: "POST", body: new URLSearchParams(fields) });
    const ctx = new RouterContextProvider();
    ctx.set(userContext, makeUserContext({ id: adminId, tenantId: DEFAULT_TEST_TENANT_ID, isAdmin: true, isUserManager: true }));
    ctx.set(tenantContext, makeTenantContext({ id: DEFAULT_TEST_TENANT_ID, workSystemEnabled: workSystem }));
    ctx.set(impersonationContext, null);
    ctx.set(grantContext, null);
    (ctx as any).cloudflare = { env };
    await (i18nextMiddleware as any)({ request, params: {}, context: ctx }, async () => new Response(null));
    try {
      return await action({ request, params: { id: targetId }, context: ctx } as any);
    } catch (e) {
      return e;
    }
  }

  const INTENTS = () => ({
    assignToProject: { _action: "assignToProject", projectId: projectB, role: "member" },
    changeRole: { _action: "changeRole", membershipId, role: "lead", shown_role: "member" },
    removeFromProject: { _action: "removeFromProject", membershipId, shown_role: "member" },
  });
  const standingOf = async () =>
    (await env.DB.prepare("SELECT standing FROM workspace_standings WHERE user_id = ?").bind(targetId).first<{ standing: string }>())?.standing;

  it("with the work system off, setStanding answers 404 and writes nothing", async () => {
    const out = await post({ _action: "setStanding", standing: "reviewer", standingShown: "unset" }, false);
    expect(out instanceof Response ? out.status : out).toBe(404);
    expect(await standingOf()).toBeUndefined();
  });

  it("with the work system on, setStanding writes the standing", async () => {
    expect(await post({ _action: "setStanding", standing: "reviewer", standingShown: "unset" }, true)).toMatchObject({ ok: true });
    expect(await standingOf()).toBe("reviewer");
  });

  it("the old membership intents change nothing, with the work system on or off", async () => {
    const before = await memberships(targetId);
    for (const workSystem of [false, true]) {
      for (const [intent, fields] of Object.entries(INTENTS())) {
        expect(await post(fields, workSystem), intent).toMatchObject({ ok: false });
        expect(await memberships(targetId), intent).toEqual(before);
      }
    }
  });
});

// @version v0.12.0
