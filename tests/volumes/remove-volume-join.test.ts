/**
 * Tests — letting a shared volume go
 *
 * This suite pins `removeVolumeFromProject` and the three routes that
 * use it. Removing a volume that another project also holds removes only
 * the leaving project's join row: the pages, entries and comments stay,
 * the `unstarted` guard does not apply, and `volumes.project_id` moves
 * to a project that still holds the volume when it named the leaving
 * one. Removing a volume no other project holds deletes it as before,
 * guard included. Deleting a project does the same for each of its
 * volumes, and leaves no join row naming it. The manage page's delete
 * removes the volume from its project only, when another holds it.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { seedProject, seedVolume, holdVolume, seedMember, seedPage, seedEntry, count, homeOf } from "../helpers/project-volumes";
import { tenantContext, userContext, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { removeVolumeFromProject } from "../../app/lib/volumes.server";
import { holdingProjects } from "../../app/lib/project-volumes.server";

const db = drizzle(env.DB);

async function buildContext(user: User) {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true }));
  (ctx as any).cloudflare = { env };
  await i18nextMiddleware(
    { request: new Request("http://neogranadina.fisqua.test/"), context: ctx, params: {} } as any,
    async () => new Response(null),
  );
  return ctx;
}

const post = (fields: Record<string, string>) =>
  new Request("http://neogranadina.fisqua.test/", {
    method: "POST",
    body: new URLSearchParams(fields),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });

async function outcome(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    return await fn();
  } catch (err) {
    return err;
  }
}

describe("removing a volume from a project", () => {
  let u: string, pA: string, pB: string, pC: string, shared: string, onlyInA: string;
  let before: number[];

  const counts = async (v: string) => [
    await count("volume_pages", `volume_id = '${v}'`),
    await count("entries", `volume_id = '${v}'`),
    await count("comments", `volume_id = '${v}'`),
  ];

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    u = (await createTestUser()).id;
    pA = await seedProject(u);
    pB = await seedProject(u);
    pC = await seedProject(u);
    shared = await seedVolume({ projectId: pA, status: "segmented" });
    await holdVolume(pA, shared, 10);
    await holdVolume(pB, shared, 20);
    const page = await seedPage(shared, 1);
    const entry = await seedEntry(shared, 0);
    await env.DB.prepare(
      "INSERT INTO comments (id, tenant_id, volume_id, page_id, author_id, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'A test comment', 1, 1)",
    ).bind(crypto.randomUUID(), T, shared, page, u).run();
    await env.DB.prepare(
      "INSERT INTO comments (id, tenant_id, volume_id, entry_id, author_id, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'Another test comment', 1, 1)",
    ).bind(crypto.randomUUID(), T, shared, entry, u).run();
    onlyInA = await seedVolume({ projectId: pA });
    await holdVolume(pA, onlyInA, 30);
    await seedPage(onlyInA, 1);
    before = await counts(shared);
  });

  it("removing a shared volume from one project keeps its pages, entries and comments", async () => {
    expect(await removeVolumeFromProject(db, { tenantId: T, projectId: pA, volumeId: shared })).toEqual({ ok: true, volumeDeleted: false });
    expect(await counts(shared)).toEqual(before);
    expect((await holdingProjects(db, T, shared)).map((p) => p.projectId)).toEqual([pB]);
  });

  it("removing the home project repoints project_id to a project that still holds the volume", async () => {
    await removeVolumeFromProject(db, { tenantId: T, projectId: pA, volumeId: shared });
    expect(await homeOf(shared)).toBe(pB);
  });

  it("removing a shared volume from a project that is not its home leaves project_id", async () => {
    await removeVolumeFromProject(db, { tenantId: T, projectId: pB, volumeId: shared });
    expect(await homeOf(shared)).toBe(pA);
  });

  it("removing a shared volume ignores the unstarted guard", async () => {
    // `shared` is segmented.
    expect(await removeVolumeFromProject(db, { tenantId: T, projectId: pB, volumeId: shared })).toEqual({ ok: true, volumeDeleted: false });
  });

  it("removing an unshared volume deletes it as before, and keeps the unstarted guard", async () => {
    expect(await removeVolumeFromProject(db, { tenantId: T, projectId: pA, volumeId: onlyInA })).toEqual({ ok: true, volumeDeleted: true });
    expect(await count("volumes", `id = '${onlyInA}'`)).toBe(0);
    expect(await count("project_volumes", `volume_id = '${onlyInA}'`)).toBe(0);
    const started = await seedVolume({ projectId: pC, status: "in_progress" });
    await holdVolume(pC, started, 40);
    expect(await removeVolumeFromProject(db, { tenantId: T, projectId: pC, volumeId: started })).toEqual({ ok: false, reason: "not_unstarted" });
    expect(await count("volumes", `id = '${started}'`)).toBe(1);
  });

  it("a volume of another project is not_in_project", async () => {
    expect(await removeVolumeFromProject(db, { tenantId: T, projectId: pC, volumeId: shared })).toEqual({ ok: false, reason: "not_in_project" });
    expect(await count("project_volumes", `volume_id = '${shared}'`)).toBe(2);
  });

  it("deleting a project keeps its shared volumes for the other project and deletes the rest", async () => {
    const superAdmin = makeUserContext({ id: u, isAdmin: true, isSuperAdmin: true } as Partial<User>);
    const { action } = await import("../../app/routes/_auth.projects.$id.settings");
    const ctx = await buildContext(superAdmin);
    const res = await outcome(() => action({ request: post({ _action: "deleteProject" }), context: ctx, params: { id: pA } } as any));
    expect(res instanceof Response ? res.status : res).toBe(302);
    expect(await homeOf(shared)).toBe(pB);
    expect(await counts(shared)).toEqual(before);
    expect(await count("volumes", `id = '${onlyInA}'`)).toBe(0);
    expect(await count("project_volumes", `project_id = '${pA}'`)).toBe(0);
    expect(await count("projects", `id = '${pA}'`)).toBe(0);
  });

  it("the volumes page's delete-volume removes a shared volume from this project only", async () => {
    await seedMember(pA, u, "lead");
    const { action } = await import("../../app/routes/_auth.projects.$id.volumes");
    const res = (await action({ request: post({ _action: "delete-volume", volumeId: shared }), context: await buildContext(makeUserContext({ id: u })), params: { id: pA } } as any)) as any;
    expect(res).toMatchObject({ _action: "delete-volume", deleted: true });
    expect((await holdingProjects(db, T, shared)).map((p) => p.projectId)).toEqual([pB]);
    expect(await counts(shared)).toEqual(before);
  });

  it("the manage page's delete removes the volume from this project only when another holds it", async () => {
    await seedMember(pA, u, "lead");
    const { action } = await import("../../app/routes/_auth.projects.$id.volumes.$volumeId.manage");
    const ctx = await buildContext(makeUserContext({ id: u }));
    const res = await outcome(() =>
      action({ request: post({ _action: "delete" }), context: ctx, params: { id: pA, volumeId: shared } } as any),
    );
    expect(res instanceof Response ? [res.status, res.headers.get("Location")] : res).toEqual([302, `/projects/${pA}/volumes`]);
    expect((await holdingProjects(db, T, shared)).map((p) => p.projectId)).toEqual([pB]);
    expect(await homeOf(shared)).toBe(pB);
    expect(await counts(shared)).toEqual(before);
  });
});

// @version v0.10.0
