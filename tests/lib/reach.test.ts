/**
 * Tests — the workspaces a person reaches
 *
 * This suite pins `reachableWorkspaces`: a person with no grant reaches
 * their home workspace only; a federation grant adds every live
 * workspace of the federation, marked with the grant's role; a suspended
 * workspace, a disabled one and one whose federation is suspended drop
 * out; a platform admin reaches every live workspace. It also pins the
 * standing the person holds in each one and whether they see all of its
 * tasks.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, SECOND_TEST_TENANT_ID, seedDisabledTenant } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { reachableWorkspaces, workspaceOrigin } from "../../app/lib/tasks/reach.server";

const MEMBER_ID = "55555555-5555-4555-8555-555555555555";
const URL_ = "https://second-tenant.fisqua.test/tablero";

async function seedMemberWorkspace(status: "active" | "suspended" = "active") {
  await env.DB.prepare(
    "INSERT INTO tenants (id, slug, name, kind, descriptive_standard, status, crowdsourcing_enabled, vocabulary_hub_enabled, publish_pipeline_enabled, multi_repository_enabled, federation_id, created_at, updated_at) VALUES (?, 'member', 'Member Workspace', 'tenant', 'isadg', ?, 1, 0, 0, 0, ?, 1, 1)",
  )
    .bind(MEMBER_ID, status, DEFAULT_TEST_FEDERATION_ID)
    .run();
}

async function grant(userId: string, role: "steward" | "staff") {
  await env.DB.prepare("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES (?, ?, ?, ?, 1)")
    .bind(crypto.randomUUID(), userId, DEFAULT_TEST_FEDERATION_ID, role)
    .run();
}

const db = () => drizzle(env.DB);
const second = () => makeTenantContext({ id: SECOND_TEST_TENANT_ID, slug: "second-tenant", name: "Second Test Tenant", federationId: "f2222222-2222-4222-8222-222222222222" });

describe("workspaceOrigin", () => {
  it("builds a workspace's address from its slug and the configured host suffix, never the request's own host", () => {
    expect(workspaceOrigin("https://catalogacion.zasqua.org/tablero", "ahr", ".fisqua.org")).toBe("https://ahr.fisqua.org");
    expect(workspaceOrigin("https://catalogacion.zasqua.org/tablero", "ahr", "fisqua.org")).toBe("https://ahr.fisqua.org");
    expect(workspaceOrigin("https://catalogacion.zasqua.org/tablero", "ahr")).toBe("https://ahr.fisqua.org");
    expect(workspaceOrigin("https://neogranadina.staging.fisqua.org/tablero", "ahr")).toBe("https://ahr.staging.fisqua.org");
    expect(workspaceOrigin("http://neogranadina.localhost:5173/tablero", "ahr")).toBe("http://ahr.localhost:5173");
    // On a local host the configured suffix gives way to the local one, with the port.
    expect(workspaceOrigin("http://neogranadina.localhost:5173/tablero", "ahr", ".fisqua.org")).toBe("http://ahr.localhost:5173");
    expect(workspaceOrigin("http://localhost:5173/tablero", "ahr", ".fisqua.org")).toBe("http://ahr.localhost:5173");
  });
});

describe("reachableWorkspaces", () => {
  beforeAll(applyMigrations);
  beforeEach(cleanDatabase);

  it("reaches only the home workspace without a grant", async () => {
    const row = await createTestUser({ tenantId: SECOND_TEST_TENANT_ID });
    const user = makeUserContext({ id: row.id, tenantId: SECOND_TEST_TENANT_ID, standing: "cataloguer" });
    const out = await reachableWorkspaces(db(), user, second(), { requestUrl: URL_, impersonating: false });
    expect(out.map((w) => [w.name, w.via, w.current, w.seesAll, w.standing])).toEqual([["Second Test Tenant", "home", true, false, "cataloguer"]]);
    expect(out[0].origin).toBe("https://second-tenant.fisqua.test");
  });

  it("adds the live workspaces of a federation the person holds a grant in", async () => {
    await seedMemberWorkspace();
    const row = await createTestUser({ tenantId: SECOND_TEST_TENANT_ID });
    await grant(row.id, "staff");
    await env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_by, set_at) VALUES (?, ?, 'reviewer', NULL, 1)").bind(MEMBER_ID, row.id).run();
    const user = makeUserContext({ id: row.id, tenantId: SECOND_TEST_TENANT_ID, standing: "cataloguer" });
    const out = await reachableWorkspaces(db(), user, second(), { requestUrl: URL_, impersonating: false });
    expect(out.map((w) => [w.name, w.via, w.viaGrant, w.seesAll, w.standing])).toEqual([
      ["Member Workspace", "staff", true, false, "reviewer"],
      ["Neogranadina", "staff", true, false, "cataloguer"],
      ["Second Test Tenant", "home", false, false, "cataloguer"],
    ]);
    expect(out.find((w) => w.id === DEFAULT_TEST_TENANT_ID)!.origin).toBe("https://neogranadina.fisqua.test");
  });

  it("a steward sees every task of the workspaces the grant reaches", async () => {
    const row = await createTestUser({ tenantId: SECOND_TEST_TENANT_ID });
    await grant(row.id, "steward");
    const user = makeUserContext({ id: row.id, tenantId: SECOND_TEST_TENANT_ID, standing: "cataloguer" });
    const out = await reachableWorkspaces(db(), user, second(), { requestUrl: URL_, impersonating: false });
    expect(out.find((w) => w.id === DEFAULT_TEST_TENANT_ID)).toMatchObject({ via: "steward", seesAll: true });
  });

  it("drops a suspended workspace and the workspaces of a suspended federation", async () => {
    await seedMemberWorkspace("suspended");
    const row = await createTestUser({ tenantId: SECOND_TEST_TENANT_ID });
    await grant(row.id, "staff");
    const user = makeUserContext({ id: row.id, tenantId: SECOND_TEST_TENANT_ID });
    const names = async () => (await reachableWorkspaces(db(), user, second(), { requestUrl: URL_, impersonating: false })).map((w) => w.name);
    expect(await names()).toEqual(["Neogranadina", "Second Test Tenant"]);
    await env.DB.prepare("UPDATE federations SET status = 'suspended' WHERE id = ?").bind(DEFAULT_TEST_FEDERATION_ID).run();
    expect(await names()).toEqual(["Second Test Tenant"]);
  });

  it("reads the home workspace's own flags when the request is on another workspace", async () => {
    const row = await createTestUser({ tenantId: DEFAULT_TEST_TENANT_ID, isAdmin: true });
    await env.DB.prepare("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES (?, ?, 'f2222222-2222-4222-8222-222222222222', 'staff', 1)").bind(crypto.randomUUID(), row.id).run();
    const user = makeUserContext({ id: row.id, tenantId: DEFAULT_TEST_TENANT_ID, isAdmin: false });
    const out = await reachableWorkspaces(db(), user, second(), { requestUrl: URL_, impersonating: false });
    expect(out.map((w) => [w.name, w.via, w.current, w.seesAll])).toEqual([
      ["Neogranadina", "home", false, true],
      ["Second Test Tenant", "staff", true, false],
    ]);
  });

  it("a platform admin reaches every live workspace, as a Reviewer who sees every task", async () => {
    await seedDisabledTenant();
    const row = await createTestUser({ tenantId: SECOND_TEST_TENANT_ID });
    await env.DB.prepare("UPDATE users SET is_platform_admin = 1 WHERE id = ?").bind(row.id).run();
    const user = makeUserContext({ id: row.id, tenantId: SECOND_TEST_TENANT_ID, isAdmin: true, standing: "reviewer" });
    const out = await reachableWorkspaces(db(), user, second(), { requestUrl: URL_, impersonating: false });
    expect(out.map((w) => w.name)).toEqual(["DACS Test Tenant", "Neogranadina", "RAD Test Tenant", "Second Test Tenant"]);
    expect(out.every((w) => w.via === "platform_admin" && w.seesAll && w.standing === "reviewer")).toBe(true);
    // Inside an impersonation session the flag does not apply.
    const imp = await reachableWorkspaces(db(), user, second(), { requestUrl: URL_, impersonating: true });
    expect(imp.map((w) => w.name)).toEqual(["Second Test Tenant"]);
  });
});

// @version v0.12.0
