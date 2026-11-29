/**
 * Tests — a project that has tasks is not deleted
 *
 * This suite pins the `deleteProject` action of the project settings
 * route. `tasks.project_id` RESTRICTs its project, and the action
 * deletes a project's entries, pages and volumes one awaited statement
 * at a time before the project itself, so without a check first a
 * project with tasks would lose its volumes and then fail on its own
 * delete. The action sends the check and every delete as one D1 batch,
 * the check first, and refuses with `project_has_tasks`; a task filed
 * while the action runs leaves the project as it was. A project with no
 * task is deleted as before.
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
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { tenantContext, userContext } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { action } from "../../app/routes/_auth.projects.$id.settings";
import { backfillProjectVolumes } from "../helpers/project-volumes";

const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
const countWhere = async (table: string, column: string, value: string) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).bind(value).first<{ n: number }>())!.n;

describe("deleting a project with tasks", () => {
  let adminId: string;
  let projectId: string;
  let volumeId: string;

  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
    adminId = (await createTestUser({ email: "superadmin-delete@example.test", isAdmin: true })).id;
    await run("UPDATE users SET is_super_admin = 1 WHERE id = ?", adminId);
    projectId = crypto.randomUUID();
    volumeId = crypto.randomUUID();
    await run("INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES (?, ?, 'Project', ?, 1, 1)", projectId, DEFAULT_TEST_TENANT_ID, adminId);
    await run(
      "INSERT INTO volumes (id, tenant_id, project_id, name, reference_code, manifest_url, page_count, created_at, updated_at) VALUES (?, ?, ?, 'Tomo 1', 'co-test-1', 'https://example.test/m.json', 2, 1, 1)",
      volumeId,
      DEFAULT_TEST_TENANT_ID,
      projectId,
    );
    for (const [id, position] of [["e-1", 0], ["e-2", 1]] as const) {
      await run("INSERT INTO entries (id, tenant_id, volume_id, position, start_page, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1, 1)", id, DEFAULT_TEST_TENANT_ID, volumeId, position);
    }
    // Hold the volume in its project, as migration 0139's backfill does.
    await backfillProjectVolumes();
  });

  const insertTask = () =>
    run(
      "INSERT INTO tasks (id, tenant_id, project_id, kind, subject_type, subject_id, origin_kind, origin_user_id, state, write_id, created_at, updated_at) VALUES (?, ?, ?, 'records.fixture-note', 'description', 'd-1', 'person', ?, 'backlog', 'w', 1, 1)",
      crypto.randomUUID(),
      DEFAULT_TEST_TENANT_ID,
      projectId,
      adminId,
    );

  async function post(database: D1Database = env.DB): Promise<unknown> {
    const ctx = new RouterContextProvider();
    ctx.set(userContext, makeUserContext({ id: adminId, tenantId: DEFAULT_TEST_TENANT_ID, isAdmin: true, isSuperAdmin: true }));
    ctx.set(tenantContext, makeTenantContext({ id: DEFAULT_TEST_TENANT_ID, workSystemEnabled: true }));
    (ctx as any).cloudflare = { env: { ...env, DB: database } };
    await i18nextMiddleware({ request: new Request("http://neogranadina.fisqua.test/"), context: ctx, params: {} } as any, async () => new Response(null));
    const request = new Request("http://neogranadina.fisqua.test/", {
      method: "POST",
      body: new URLSearchParams({ _action: "deleteProject" }),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    return action({ request, params: { id: projectId }, context: ctx } as any);
  }

  it("a project with a task is not deleted, and its volumes and entries stay", async () => {
    await insertTask();
    expect(await post()).toMatchObject({ ok: false, error: "project_has_tasks" });
    expect(await countWhere("projects", "id", projectId)).toBe(1);
    expect(await countWhere("volumes", "project_id", projectId)).toBe(1);
    expect(await countWhere("entries", "volume_id", volumeId)).toBe(2);
  });

  it("a task filed after the action read the project but before its writes leaves the project whole", async () => {
    // Another request files a task after this one has read what it needs
    // and before its writes reach D1.
    let filed = false;
    const racing = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (!filed) {
              filed = true;
              await insertTask();
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const out = await post(racing).catch((e) => e);
    expect(out).toMatchObject({ ok: false, error: "project_has_tasks" });
    expect(await countWhere("projects", "id", projectId)).toBe(1);
    expect(await countWhere("volumes", "project_id", projectId)).toBe(1);
    expect(await countWhere("entries", "volume_id", volumeId)).toBe(2);
  });

  it("a project without tasks is deleted as before", async () => {
    const out = await post();
    expect(out).toBeInstanceOf(Response);
    expect((out as Response).status).toBe(302);
    expect(await countWhere("projects", "id", projectId)).toBe(0);
    expect(await countWhere("volumes", "project_id", projectId)).toBe(0);
    expect(await countWhere("entries", "volume_id", volumeId)).toBe(0);
  });
});

// @version v0.10.0
