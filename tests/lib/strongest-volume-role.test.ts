/**
 * Tests — the strongest role across a shared volume's projects
 *
 * This suite pins the rule a route follows when it has to pick a
 * role: a person's role on a volume is the strongest they hold in any
 * project that holds it, not the role in whichever holding project comes
 * first or in the project the request names. The person here is a
 * cataloguer in the volume's first project and a lead in its second,
 * and is not assigned to the volume, so only the lead role lets them
 * write. Saving the outline, accepting corrections, moving the volume's
 * status through the first project, and opening the viewer or the
 * description page through the first project all act as a lead.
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
import { seedProject, seedVolume, holdVolume, seedMember, seedPage, seedEntry } from "../helpers/project-volumes";
import { tenantContext, userContext, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";

async function buildContext(user: User) {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true }));
  (ctx as any).cloudflare = { env };
  await i18nextMiddleware(
    { request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any,
    async () => new Response(null),
  );
  return ctx;
}

const form = (fields: Record<string, string>) =>
  new Request("http://neogranadina.fisqua.test/", {
    method: "POST",
    body: new URLSearchParams(fields),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
const get = () => new Request("http://neogranadina.fisqua.test/");

async function statusOf(fn: () => Promise<unknown>): Promise<number> {
  try {
    const r = await fn();
    return r instanceof Response ? r.status : 200;
  } catch (err) {
    if (err instanceof Response) return err.status;
    throw err;
  }
}

describe("the strongest role across the projects that hold a volume", () => {
  let u: string, pA: string, pB: string, v: string, entry: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    const owner = (await createTestUser()).id;
    u = (await createTestUser()).id;
    pA = await seedProject(owner);
    pB = await seedProject(owner);
    v = await seedVolume({ projectId: pA, status: "in_progress" });
    await holdVolume(pA, v, 10);
    await holdVolume(pB, v, 20);
    await seedPage(v, 1);
    entry = await seedEntry(v, 0);
    await seedMember(pA, u, "cataloguer");
    await seedMember(pB, u, "lead");
  });

  it("an entry save by a lead of the second project is accepted", async () => {
    const save = await import("../../app/routes/api.entries.save");
    const ctx = await buildContext(makeUserContext({ id: u }));
    const entries = JSON.stringify([{ id: entry, volumeId: v, parentId: null, position: 0, startPage: 1, startY: 0, endPage: null, endY: null, type: null, title: null, modifiedBy: null }]);
    expect(await statusOf(() => save.action({ request: form({ volumeId: v, entries }), context: ctx, params: {} } as any))).toBe(200);
  });

  it("accepting corrections by a lead of the second project is accepted", async () => {
    await env.DB.prepare("UPDATE volumes SET status = 'sent_back' WHERE id = ?").bind(v).run();
    const save = await import("../../app/routes/api.entries.save");
    const ctx = await buildContext(makeUserContext({ id: u }));
    expect(await statusOf(() => save.action({ request: form({ _action: "accept-corrections", volumeId: v }), context: ctx, params: {} } as any))).toBe(200);
    expect((await env.DB.prepare("SELECT status FROM volumes WHERE id = ?").bind(v).first<{ status: string }>())?.status).toBe("in_progress");
  });

  it("a status move only a lead may make, asked through the first project, is accepted", async () => {
    const workflow = await import("../../app/routes/api.workflow");
    const ctx = await buildContext(makeUserContext({ id: u }));
    expect(
      await statusOf(() => workflow.action({ request: form({ volumeId: v, projectId: pA, targetStatus: "approved" }), context: ctx, params: {} } as any)),
    ).toBe(200);
  });

  it("the viewer and the description page, opened through the first project, give the lead role", async () => {
    const ctx = await buildContext(makeUserContext({ id: u }));
    const viewer = await import("../../app/routes/_auth.viewer.$projectId.$volumeId");
    const viewed = (await viewer.loader({ request: get(), context: ctx, params: { projectId: pA, volumeId: v } } as any)) as any;
    expect([viewed.userRole, viewed.accessLevel]).toEqual(["lead", "edit"]);
    const page = await import("../../app/routes/_auth.description.$projectId.$entryId");
    const described = (await page.loader({ request: get(), context: ctx, params: { projectId: pA, entryId: entry } } as any)) as any;
    expect(described.userRole).toBe("lead");
  });
});

// @version v0.10.0
