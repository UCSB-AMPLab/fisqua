/**
 * Tests — project memberships on the user page need the work system
 *
 * This suite pins that the user page's action checks the work system
 * itself before it changes a person's project memberships. It does so
 * through three intents: `assignToProject`, `changeRole` and
 * `removeFromProject`. Projects belong to the work system, and the
 * loader only hides the section when it is off. With the work system
 * off, each intent answers 404 and leaves the memberships as they were;
 * with it on, each one still does its work.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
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

describe("project memberships on the user page", () => {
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
    await run("INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (?, ?, ?, 'cataloguer', 1)", membershipId, projectA, targetId);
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
    assignToProject: { _action: "assignToProject", projectId: projectB, role: "reviewer" },
    changeRole: { _action: "changeRole", membershipId, role: "reviewer", shown_role: "cataloguer" },
    removeFromProject: { _action: "removeFromProject", membershipId, shown_role: "cataloguer" },
  });

  it("with the work system off, each membership intent answers 404 and changes nothing", async () => {
    const before = await memberships(targetId);
    for (const [intent, fields] of Object.entries(INTENTS())) {
      const out = await post(fields, false);
      expect(out instanceof Response ? out.status : out, intent).toBe(404);
      expect(await memberships(targetId), intent).toEqual(before);
    }
  });

  it("with the work system on, each membership intent does its work", async () => {
    const { assignToProject, changeRole, removeFromProject } = INTENTS();
    expect(await post(assignToProject, true)).toMatchObject({ ok: true });
    expect(await post(changeRole, true)).toMatchObject({ ok: true });
    expect(await memberships(targetId)).toEqual([
      { project_id: [projectA, projectB].sort()[0], role: "reviewer" },
      { project_id: [projectA, projectB].sort()[1], role: "reviewer" },
    ]);
    expect(await post({ ...removeFromProject, shown_role: "reviewer" }, true)).toMatchObject({ ok: true });
    expect(await memberships(targetId)).toEqual([{ project_id: projectB, role: "reviewer" }]);
  });
});

// @version v0.10.0
