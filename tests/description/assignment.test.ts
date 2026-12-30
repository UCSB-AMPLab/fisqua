/**
 * Tests — assigning work files a task
 *
 * This suite pins `app/lib/tasks/assign.server.ts` and the routes that
 * call it, against workerd's D1:
 *
 *   - giving an entry's description to someone with no task on it files
 *     the task and gives it to them in one batch, with the activity row
 *     the screens show; the entry's own status is unchanged;
 *   - giving it to someone else moves the same task; clearing the pick
 *     releases it to the backlog; naming a reviewer names it on the task;
 *   - a reviewer cannot be named on a subject with no task;
 *   - a person with no standing cannot be given work;
 *   - only someone who may assign (a lead, a workspace admin, the
 *     cataloguing area's admin) assigns: the backlog page refuses a
 *     project member who is not a lead;
 *   - a project's backlog page assigns a selection of backlog rows;
 *   - promoting a volume to description sets its entries to not started.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, test, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { holdVolume, seedEntry, seedMember, seedProject, seedVolume } from "../helpers/project-volumes";
import { db } from "../helpers/task-envelope";
import { tenantContext, userContext, type User } from "../../app/context";
import { assignSubject, setSubjectReviewer } from "../../app/lib/tasks/assign.server";
import { loadTaskActor } from "../../app/lib/tasks/actor.server";
import { openTaskFor } from "../../app/lib/tasks/subject-task.server";
import { promoteVolumeToDescription } from "../../app/lib/description.server";
import { i18nextMiddleware } from "../../app/middleware/i18next";

const tenant = () => makeTenantContext({ id: T, workSystemEnabled: true });

async function context(user: User): Promise<any> {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, tenant());
  (ctx as any).cloudflare = { env };
  await i18nextMiddleware({ request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any, async () => new Response(null));
  return ctx;
}
const form = (fields: Record<string, string>) =>
  new Request("http://neogranadina.fisqua.test/", { method: "POST", body: new URLSearchParams(fields) });

describe("assigning work files a task", () => {
  let lead: User, cat: User, cat2: User, rev: User, none: User;
  let projectId: string, volumeId: string, entryId: string;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    const u = async (standing: User["standing"]) => {
      const row = await createTestUser();
      return makeUserContext({ id: row.id, email: row.email, standing });
    };
    lead = await u(null);
    cat = await u("cataloguer");
    cat2 = await u("cataloguer");
    rev = await u("reviewer");
    none = await u(null);
    projectId = await seedProject(lead.id);
    await seedMember(projectId, lead.id, "lead");
    await seedMember(projectId, cat.id, "cataloguer");
    await seedMember(projectId, cat2.id, "cataloguer");
    await seedMember(projectId, rev.id, "reviewer");
    await seedMember(projectId, none.id, "member");
    volumeId = await seedVolume({ projectId, status: "approved" });
    entryId = await seedEntry(volumeId, 0, "unassigned");
  });

  const asLead = async () => ({ db: db(), tenant: tenant(), actor: await loadTaskActor(db(), tenant(), lead), now: Date.now() });
  const target = () => ({ kind: "cataloguing.description" as const, projectId, subjectId: entryId });
  const task = () => openTaskFor(db(), T, "cataloguing.description", { type: "entry", id: entryId });

  test("giving an entry to someone files its task and gives it to them, with the activity row", async () => {
    expect(await assignSubject(await asLead(), { ...target(), assigneeId: cat.id })).toEqual({ ok: true });
    expect(await task()).toMatchObject({ state: "assigned", assigneeId: cat.id, assignedBy: lead.id, originKind: "person" });
    const status = await env.DB.prepare("SELECT description_status AS s FROM entries WHERE id = ?").bind(entryId).first<{ s: string }>();
    expect(status!.s).toBe("unassigned");
    const row = await env.DB.prepare("SELECT user_id, detail FROM activity_log WHERE event = 'description_assignment_changed'").first<{ user_id: string; detail: string }>();
    expect(row!.user_id).toBe(lead.id);
    expect(JSON.parse(row!.detail)).toMatchObject({ entryId, describerId: cat.id });
  });

  test("reassigning moves the same task; clearing releases it; the reviewer is named on the task", async () => {
    await assignSubject(await asLead(), { ...target(), assigneeId: cat.id });
    const first = (await task())!.id;
    await assignSubject(await asLead(), { ...target(), assigneeId: cat2.id });
    expect(await task()).toMatchObject({ id: first, assigneeId: cat2.id });
    expect(await setSubjectReviewer(await asLead(), { ...target(), reviewerId: rev.id })).toEqual({ ok: true });
    expect((await task())!.reviewerId).toBe(rev.id);
    await assignSubject(await asLead(), { ...target(), assigneeId: null });
    expect(await task()).toMatchObject({ id: first, state: "backlog", assigneeId: null });
  });

  test("a reviewer cannot be named with no task, and a person with no standing cannot be given work", async () => {
    expect(await setSubjectReviewer(await asLead(), { ...target(), reviewerId: rev.id })).toEqual({ ok: false, reason: "no_task" });
    expect(await assignSubject(await asLead(), { ...target(), assigneeId: none.id })).toEqual({ ok: false, reason: "no_standing" });
    expect(await task()).toBeNull();
  });

  test("the backlog page refuses to give an entry's description for a member who is not a lead, and gives it for a lead", async () => {
    const page = await import("../../app/routes/_auth.projects.$id.pendientes");
    const call = async (as: User) => {
      try {
        const res = await page.action({ request: form({ _action: "create", kind: "cataloguing.description", volumeId, entryId, assigneeId: cat.id }), context: await context(as), params: { id: projectId } } as any);
        return res instanceof Response ? res.status : 200;
      } catch (e) {
        if (e instanceof Response) return e.status;
        throw e;
      }
    };
    expect(await call(cat2)).toBe(403);
    expect(await task()).toBeNull();
    expect(await call(lead)).toBe(200);
    expect((await task())!.assigneeId).toBe(cat.id);
  });

  test("a project's backlog page assigns a selection of backlog rows", async () => {
    const v2 = await seedVolume({ projectId });
    const v3 = await seedVolume({ projectId });
    await holdVolume(projectId, v2, 1);
    await holdVolume(projectId, v3, 1);
    const page = await import("../../app/routes/_auth.projects.$id.pendientes");
    const ids: string[] = [];
    for (const v of [v2, v3]) {
      const body = new FormData();
      body.set("_action", "create");
      body.set("kind", "cataloguing.segmentation");
      body.set("volumeId", v);
      const res = (await page.action({ request: new Request("http://neogranadina.fisqua.test/", { method: "POST", body }), context: await context(lead), params: { id: projectId } } as any)) as Response;
      expect(res.status).toBe(200);
      ids.push((await openTaskFor(db(), T, "cataloguing.segmentation", { type: "volume", id: v }))!.id);
    }
    const body = new FormData();
    body.set("_action", "assign");
    for (const id of ids) body.append("taskId", id);
    body.set("assigneeId", cat.id);
    const res = (await page.action({ request: new Request("http://neogranadina.fisqua.test/", { method: "POST", body }), context: await context(lead), params: { id: projectId } } as any)) as Response;
    expect(await res.json()).toMatchObject({ ok: true, assigned: 2, skipped: 0 });
    for (const v of [v2, v3]) {
      expect((await openTaskFor(db(), T, "cataloguing.segmentation", { type: "volume", id: v }))!.assigneeId).toBe(cat.id);
    }
  });

  test("promoting a volume to description sets its entries to not started", async () => {
    await env.DB.prepare("UPDATE entries SET description_status = NULL WHERE id = ?").bind(entryId).run();
    await promoteVolumeToDescription(db(), volumeId);
    const status = await env.DB.prepare("SELECT description_status AS s FROM entries WHERE id = ?").bind(entryId).first<{ s: string }>();
    expect(status!.s).toBe("unassigned");
  });
});

// @version v0.12.0
