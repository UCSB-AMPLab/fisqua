/**
 * Tests — deleting a project while a volume is added to it
 *
 * This suite pins that the project delete on the settings page is one
 * batch that finds the project's volumes inside its own statements,
 * rather than from a list read before it. The delete runs on a D1
 * binding whose first batch first adds two volumes to the project, one
 * held by it alone and one shared with another project, as a lead
 * adding volumes at that moment would. The delete still succeeds; the
 * new sole volume goes with its pages, the shared one stays for the
 * other project with `project_id` moved to it, and no join row names the
 * deleted project.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { seedProject, seedVolume, holdVolume, seedPage, count, homeOf } from "../helpers/project-volumes";
import { tenantContext, userContext, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";

/** `base`, whose first batch runs `meanwhile` before it. */
function interleavedD1(base: D1Database, meanwhile: () => Promise<unknown>): D1Database {
  let done = false;
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          if (!done) {
            done = true;
            await meanwhile();
          }
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function deleteProject(user: User, projectId: string, DB: D1Database) {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true }));
  (ctx as any).cloudflare = { env: { ...env, DB } };
  await i18nextMiddleware(
    { request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any,
    async () => new Response(null),
  );
  const { action } = await import("../../app/routes/_auth.projects.$id.settings");
  try {
    return await action({
      request: new Request("http://neogranadina.fisqua.test/", {
        method: "POST",
        body: new URLSearchParams({ _action: "deleteProject" }),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      }),
      context: ctx,
      params: { id: projectId },
    } as any);
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
}

describe("deleting a project while a volume is added to it", () => {
  let u: string, pA: string, pB: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    u = (await createTestUser({ isAdmin: true })).id;
    pA = await seedProject(u);
    pB = await seedProject(u);
  });

  it("finds the volumes added after it began, and deletes the project", async () => {
    const shared = await seedVolume({ projectId: pA });
    await holdVolume(pA, shared, 10);
    await holdVolume(pB, shared, 20);
    const onlyInA = await seedVolume({ projectId: pA });
    await holdVolume(pA, onlyInA, 30);
    let lateSole = "";
    let lateShared = "";
    const DB = interleavedD1(env.DB, async () => {
      lateSole = await seedVolume({ projectId: pA });
      await holdVolume(pA, lateSole, 40);
      await seedPage(lateSole, 1);
      lateShared = await seedVolume({ projectId: pA });
      await holdVolume(pA, lateShared, 50);
      await holdVolume(pB, lateShared, 60);
    });
    const superAdmin = makeUserContext({ id: u, isAdmin: true, isSuperAdmin: true } as Partial<User>);
    const res = await deleteProject(superAdmin, pA, DB);
    expect(res instanceof Response ? res.status : res).toBe(302);
    expect(await count("projects", `id = '${pA}'`)).toBe(0);
    expect(await count("project_volumes", `project_id = '${pA}'`)).toBe(0);
    expect(await count("volumes", `id IN ('${onlyInA}', '${lateSole}')`)).toBe(0);
    expect(await count("volume_pages", `volume_id = '${lateSole}'`)).toBe(0);
    expect([await homeOf(shared), await homeOf(lateShared)]).toEqual([pB, pB]);
  });
});

// @version v0.10.0
