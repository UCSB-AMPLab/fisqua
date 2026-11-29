/**
 * Tests — the user directory reads no memberships with the work system off
 *
 * This suite pins that the user directory reads no project memberships
 * while the work system is off. The directory (`loadUsersList`) counts
 * each person's project memberships for the Cataloguing badge. Without
 * the work system the workspace has no Cataloguing area and the badge is
 * not shown, so the memberships are not read either. The suite records
 * every statement the directory sends and checks that none reads
 * `project_members` with the work system off, and that one does with it
 * on.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext } from "../helpers/context";
import { loadUsersList } from "../../app/lib/users-area.server";

/** The test D1, recording the SQL of every statement prepared on it. */
function recordingD1(seen: string[]): D1Database {
  return new Proxy(env.DB as any, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (prop === "prepare") {
        return (q: string) => {
          seen.push(q);
          return value.call(target, q);
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as D1Database;
}

describe("the user directory and the work system", () => {
  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
    const lead = await createTestUser({ email: "lead-directory@example.test" });
    const projectId = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES (?, ?, 'Proyecto', ?, 1, 1)").bind(projectId, DEFAULT_TEST_TENANT_ID, lead.id).run();
    await env.DB.prepare("INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (?, ?, ?, 'lead', 1)").bind(crypto.randomUUID(), projectId, lead.id).run();
  });

  const list = async (workSystem: boolean) => {
    const seen: string[] = [];
    await loadUsersList(drizzle(recordingD1(seen)), makeTenantContext({ id: DEFAULT_TEST_TENANT_ID, workSystemEnabled: workSystem }), { query: "", area: null });
    return seen.filter((q) => /"project_members"/.test(q));
  };

  it("reads no memberships with the work system off", async () => {
    expect(await list(false)).toEqual([]);
  });

  it("counts memberships with the work system on", async () => {
    expect(await list(true)).toHaveLength(1);
  });
});

// @version v0.10.0
