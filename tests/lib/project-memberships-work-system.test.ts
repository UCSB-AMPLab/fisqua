/**
 * Tests — project memberships grant nothing with the work system off
 *
 * This suite pins that a project membership grants nothing while the
 * work system is off. A project membership belongs to the work system.
 * With it off, a membership must not make an otherwise restricted member
 * count as staff, and the signed-in layout must not report that one
 * exists. Both read memberships through `activeProjectMemberships`,
 * which reads none when the work system is off. The suite covers the
 * helper, the member access rule and the layout's report, with the work
 * system off and on.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { grantContext, impersonationContext, tenantContext, userContext } from "../../app/context";
import * as projectsServer from "../../app/lib/projects.server";
import { memberAccess } from "../../app/lib/reader.server";
import { loader as authLoader } from "../../app/routes/_auth";

const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();

describe("project memberships and the work system", () => {
  let memberId: string;

  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
    const lead = await createTestUser({ email: "lead-memberships@example.test" });
    memberId = (await createTestUser({ email: "member-memberships@example.test" })).id;
    const projectId = crypto.randomUUID();
    await run("INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES (?, ?, 'Proyecto', ?, 1, 1)", projectId, DEFAULT_TEST_TENANT_ID, lead.id);
    await run("INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (?, ?, ?, 'cataloguer', 1)", crypto.randomUUID(), projectId, memberId);
  });

  const tenant = (workSystem: boolean) => makeTenantContext({ id: DEFAULT_TEST_TENANT_ID, workSystemEnabled: workSystem, digitizationEnabled: false });
  const member = () => makeUserContext({ id: memberId, tenantId: DEFAULT_TEST_TENANT_ID, isAdmin: false, isSuperAdmin: false, isCollabAdmin: false, isUserManager: false, isCataloguer: false, isArchiveUser: false });

  it("activeProjectMemberships reads none with the work system off", async () => {
    const db = drizzle(env.DB);
    expect(await projectsServer.activeProjectMemberships(db, tenant(false), memberId)).toEqual([]);
    expect(await projectsServer.activeProjectMemberships(db, tenant(true), memberId)).toHaveLength(1);
  });

  it("a member is not staff by a project membership with the work system off", async () => {
    const db = drizzle(env.DB);
    const held = { hasGrant: false, isImpersonating: false };
    expect(await memberAccess(db, tenant(false), member(), held)).not.toBe("staff");
    expect(await memberAccess(db, tenant(true), member(), held)).toBe("staff");
  });

  it("the signed-in layout reports no membership with the work system off", async () => {
    const layout = async (workSystem: boolean) => {
      const context = new RouterContextProvider();
      context.set(userContext, member());
      context.set(tenantContext, tenant(workSystem));
      context.set(impersonationContext, null);
      context.set(grantContext, null);
      (context as any).cloudflare = { env };
      return (await authLoader({ request: new Request("https://neogranadina.fisqua.test/dashboard"), context, params: {} } as any)) as {
        hasAnyProjectMembership: boolean;
      };
    };
    expect((await layout(false)).hasAnyProjectMembership).toBe(false);
    expect((await layout(true)).hasAnyProjectMembership).toBe(true);
  });
});

// @version v0.10.0
