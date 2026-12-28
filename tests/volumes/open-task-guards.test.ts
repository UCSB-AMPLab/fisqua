/**
 * Tests — what an open task stops, and the tenant of the volume reads
 *
 * This suite pins, against workerd's D1:
 *
 *   - a lead's direct status move on the manage page is refused while
 *     the volume or one of its entries has an open task, and goes
 *     through once it has none, so a segmented volume with no task (a
 *     reviewer-only assignment before tasks) can still be approved or
 *     sent back by its lead;
 *   - promoting a volume to description is refused while any of its
 *     entries has an open description task, and leaves the entries as
 *     they were;
 *   - `getProjectVolumes` says, per volume, whether it or one of its
 *     entries has an open task, and the manage loader's `canDelete`
 *     agrees, as `deleteVolume` does;
 *   - `getProjectVolumes` and `forceDeleteVolume` read only the
 *     request's workspace: another workspace's volume is not listed
 *     and not deleted;
 *   - the manage page offers as reviewers only the members whose
 *     naming would be accepted, and whoever is named already.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as T2 } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { count, holdVolume, seedEntry, seedMember, seedProject, seedVolume } from "../helpers/project-volumes";
import { db, giveTask } from "../helpers/task-envelope";
import { tenantContext, userContext, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { forceDeleteVolume, getProjectVolumes } from "../../app/lib/volumes.server";
import { promoteVolumeToDescription } from "../../app/lib/description.server";

async function context(user: User): Promise<any> {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true }));
  (ctx as any).cloudflare = { env };
  await i18nextMiddleware({ request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any, async () => new Response(null));
  return ctx;
}
const form = (fields: Record<string, string>) => new Request("http://neogranadina.fisqua.test/", { method: "POST", body: new URLSearchParams(fields) });
const statusOf = async (id: string) => (await env.DB.prepare("SELECT status FROM volumes WHERE id = ?").bind(id).first<{ status: string }>())!.status;

describe("open tasks guard a volume", () => {
  let lead: User, cat: string, projectId: string, volumeId: string, entryId: string;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    const row = await createTestUser();
    lead = makeUserContext({ id: row.id, email: row.email });
    cat = (await createTestUser()).id;
    projectId = await seedProject(lead.id);
    await seedMember(projectId, lead.id, "lead");
    volumeId = await seedVolume({ projectId, status: "in_progress" });
    await holdVolume(projectId, volumeId, 10);
    entryId = await seedEntry(volumeId, 0, "unassigned");
  });

  const manage = async () => import("../../app/routes/_auth.projects.$id.volumes.$volumeId.manage");
  const override = async (targetStatus: string) =>
    (await manage()).action({ request: form({ _action: "transitionStatus", targetStatus }), context: await context(lead), params: { id: projectId, volumeId } } as any) as Promise<any>;

  it("refuses a lead's direct status move while the volume has an open segmentation task", async () => {
    await giveTask("cataloguing.segmentation", projectId, { type: "volume", id: volumeId }, { userId: cat });
    const out = await override("approved");
    expect(out).toMatchObject({ ok: false, error: "This volume, or one of its entries, has an open task, so the volume's status can't be changed here." });
    expect(await statusOf(volumeId)).toBe("in_progress");
  });

  it("lets a lead move a volume with no open task", async () => {
    expect(await override("segmented")).toMatchObject({ ok: true });
    expect(await statusOf(volumeId)).toBe("segmented");
  });

  it("lets a lead approve or send back a segmented volume that has no open task, by a direct move", async () => {
    await env.DB.prepare("UPDATE volumes SET status = 'segmented' WHERE id = ?").bind(volumeId).run();
    expect(await override("in_progress")).toMatchObject({ ok: true });
    expect(await statusOf(volumeId)).toBe("in_progress");
    await env.DB.prepare("UPDATE volumes SET status = 'segmented' WHERE id = ?").bind(volumeId).run();
    expect(await override("approved")).toMatchObject({ ok: true });
    expect(await statusOf(volumeId)).toBe("approved");
  });

  it("refuses to promote a volume one of whose entries has an open description task", async () => {
    await env.DB.prepare("UPDATE volumes SET status = 'approved' WHERE id = ?").bind(volumeId).run();
    await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat });
    const err = await promoteVolumeToDescription(db(), volumeId).catch((e) => e);
    expect(err).toBeInstanceOf(Response);
    expect((err as Response).status).toBe(409);
    const s = await env.DB.prepare("SELECT description_status AS s FROM entries WHERE id = ?").bind(entryId).first<{ s: string | null }>();
    expect(s!.s).toBe("unassigned");
  });

  it("offers as reviewers only those who could be named, and the one named already", async () => {
    const person = async (name: string, role: "lead" | "reviewer") => {
      const { id } = await createTestUser({ name });
      await seedMember(projectId, id, role);
      return id;
    };
    const idle = await person("Idle lead", "lead");
    const rev = await person("Reviewer", "reviewer");
    const offered = async () =>
      ((await (await manage()).loader({ request: new Request("http://neogranadina.fisqua.test/"), context: await context(lead), params: { id: projectId, volumeId } } as any)) as any).reviewers.map((m: any) => m.userId);
    expect(await offered()).toContain(rev);
    expect(await offered()).not.toContain(idle);
    expect(await offered()).not.toContain(cat);
    await giveTask("cataloguing.segmentation", projectId, { type: "volume", id: volumeId }, { userId: cat });
    const name = async (userId: string) => (await manage()).action({ request: form({ _action: "assignReviewer", userId }), context: await context(lead), params: { id: projectId, volumeId } } as any);
    expect(await name(rev)).toMatchObject({ ok: true });
    expect(await name(idle)).toMatchObject({ ok: false });
    await env.DB.prepare("UPDATE workspace_standings SET standing = NULL WHERE user_id = ?").bind(rev).run();
    expect(await offered()).toContain(rev);
  });

  it("marks a volume with an open task, on it or an entry, as not deletable, in the list and on the manage page", async () => {
    await env.DB.prepare("UPDATE volumes SET status = 'unstarted' WHERE id = ?").bind(volumeId).run();
    const listed = async () => (await getProjectVolumes(db(), projectId, T))[0];
    const loaderCanDelete = async () =>
      ((await (await manage()).loader({ request: new Request("http://neogranadina.fisqua.test/"), context: await context(lead), params: { id: projectId, volumeId } } as any)) as any).canDelete;
    expect((await listed()).hasOpenTasks).toBe(false);
    expect(await loaderCanDelete()).toBe(true);
    await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat });
    expect((await listed()).hasOpenTasks).toBe(true);
    expect(await loaderCanDelete()).toBe(false);
  });

  it("reads and force-deletes only in the request's workspace", async () => {
    const other = await seedProject(lead.id, T2);
    const foreign = await seedVolume({ projectId: other, tenantId: T2 });
    await holdVolume(other, foreign, 10, T2);
    expect(await getProjectVolumes(db(), other, T)).toEqual([]);
    const err = await forceDeleteVolume(db(), foreign, T).catch((e) => e);
    expect((err as Response).status).toBe(404);
    expect(await count("volumes", `id = '${foreign}'`)).toBe(1);
    await forceDeleteVolume(db(), volumeId, T);
    expect(await count("volumes", `id = '${volumeId}'`)).toBe(0);
  });
});

// @version v0.12.0
