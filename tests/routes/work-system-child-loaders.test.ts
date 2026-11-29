/**
 * Tests — a child route asked for alone checks the work system itself
 *
 * This suite pins that a cataloguing child route checks the work system
 * in its own loader. React Router's single fetch lets a client ask for
 * one route's loader alone (`<path>.data?_routes=<route id>`), and then
 * the layouts above it do not run their loaders, so a gate in a layout's
 * loader does not guard its children. The suite sends that exact
 * request for the cataloguing projects panel, as a workspace admin of a
 * workspace with the work system off, through the real
 * `createRequestHandler` with the real root, `_auth`, cataloguing layout
 * and projects modules, and pins that the answer is a 404 that carries
 * none of the projects or their members' addresses.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { createRequestHandler, RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createSessionStorage } from "../../app/sessions.server";
import * as entry from "../../app/entry.server";
import * as rootModule from "../../app/root";
import * as authLayout from "../../app/routes/_auth";
import * as cataloguingLayout from "../../app/routes/_auth.admin.cataloguing";
import * as projectsPanel from "../../app/routes/_auth.admin.cataloguing.projects";

const SESSION_SECRET = "test-session-secret";
const PROJECTS_ID = "routes/_auth.admin.cataloguing.projects";

const handler = createRequestHandler(
  {
    entry: { module: entry as any },
    routes: {
      root: { id: "root", path: "", module: rootModule as any },
      "routes/_auth": { id: "routes/_auth", parentId: "root", module: authLayout as any },
      "routes/_auth.admin.cataloguing": { id: "routes/_auth.admin.cataloguing", parentId: "routes/_auth", module: cataloguingLayout as any },
      [PROJECTS_ID]: { id: PROJECTS_ID, parentId: "routes/_auth.admin.cataloguing", path: "admin/cataloguing/projects", module: projectsPanel as any },
    },
    assets: { version: "test", url: "/assets/manifest.js", entry: { module: "/entry.js", imports: [] }, routes: {} },
    future: { v8_middleware: true, unstable_trailingSlashAwareDataRequests: false } as any,
    basename: "/",
    publicPath: "/",
    assetsBuildDirectory: "build/client",
    ssr: true,
    isSpaMode: false,
    prerender: [],
    routeDiscovery: { mode: "lazy", manifestPath: "/__manifest" },
  } as any,
  "production",
);

async function askForPanelAlone(workSystem: boolean): Promise<Response> {
  await env.DB.prepare("UPDATE tenants SET crowdsourcing_enabled = ? WHERE id = ?").bind(workSystem ? 1 : 0, DEFAULT_TEST_TENANT_ID).run();
  const admin = await createTestUser({ tenantId: DEFAULT_TEST_TENANT_ID, isAdmin: true, email: "admin-single-fetch@example.test" });
  const member = await createTestUser({ tenantId: DEFAULT_TEST_TENANT_ID, email: "miembro-secreto@example.test" });
  const projectId = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES (?, ?, 'Proyecto reservado', ?, 1, 1)")
    .bind(projectId, DEFAULT_TEST_TENANT_ID, admin.id)
    .run();
  await env.DB.prepare("INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (?, ?, ?, 'lead', 1)").bind(crypto.randomUUID(), projectId, member.id).run();
  const { getSession, commitSession } = createSessionStorage(SESSION_SECRET);
  const session = await getSession();
  session.set("userId", admin.id);
  const request = new Request(`https://neogranadina.fisqua.test/admin/cataloguing/projects.data?_routes=${PROJECTS_ID}`, {
    headers: { Cookie: await commitSession(session), "cf-ray": "8f0a1b2c3d4e5f60-BOG", "Sec-Fetch-Dest": "empty" },
  });
  const context = new RouterContextProvider();
  (context as any).cloudflare = {
    env: { ...env, SESSION_SECRET },
    ctx: { waitUntil: () => {}, passThroughOnException: () => {} },
  };
  return handler(request, context);
}

describe("the cataloguing projects panel asked for alone", () => {
  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
  });

  it("answers 404 and shows nothing with the work system off", async () => {
    const response = await askForPanelAlone(false);
    const body = await response.text();
    expect(response.status).toBe(404);
    expect(body).not.toContain("Proyecto reservado");
    expect(body).not.toContain("miembro-secreto@example.test");
  });

  it("answers with the panel with the work system on", async () => {
    const response = await askForPanelAlone(true);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Proyecto reservado");
  });
});

// @version v0.10.0
