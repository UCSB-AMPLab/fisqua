/**
 * Tests — moving a volume through its segmentation task
 *
 * This suite drives `/api/workflow` and `/api/entries/save` against
 * workerd's D1 with a volume whose segmentation task a lead has filed
 * and given to a cataloguer. It pins that only the task's doer saves,
 * starts and submits: a cataloguer who is not the doer can neither save
 * the outline nor move the volume; that the doer's first save starts
 * the task, and its answer says so (`moved`), so the viewer reloads
 * what it shows; that a submission waits for review and the reviewer
 * approves or sends it back with a note; that a send-back without a
 * note is refused; and that a Reviewer who submits their own work
 * approves the volume at once, writing no review notification.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { seedMember, seedProject, seedVolume } from "../helpers/project-volumes";
import { db } from "../helpers/task-envelope";
import { tenantContext, userContext, type User } from "../../app/context";
import { action as workflowAction } from "../../app/routes/api.workflow";
import { action as saveAction } from "../../app/routes/api.entries.save";
import { fileTask } from "../../app/lib/tasks/envelope.server";
import { loadTaskActor } from "../../app/lib/tasks/actor.server";
import { openTaskFor } from "../../app/lib/tasks/subject-task.server";

const tenant = () => makeTenantContext({ id: DEFAULT_TEST_TENANT_ID, workSystemEnabled: true });

function context(user: User): any {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, tenant());
  (ctx as any).cloudflare = { env };
  return ctx;
}

const post = (url: string, body: Record<string, string>) =>
  new Request(`https://fisqua.test${url}`, { method: "POST", body: new URLSearchParams(body) });

const statusOf = async (id: string) => (await env.DB.prepare("SELECT status FROM volumes WHERE id = ?").bind(id).first<{ status: string }>())!.status;

describe("a volume's segmentation task through the routes", () => {
  let lead: User, cat: User, other: User, rev: User;
  let projectId: string, volumeId: string;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    const u = async (standing: User["standing"]) => {
      const row = await createTestUser();
      return makeUserContext({ id: row.id, email: row.email, standing });
    };
    lead = await u(null);
    cat = await u("cataloguer");
    other = await u("cataloguer");
    rev = await u("reviewer");
    projectId = await seedProject(lead.id);
    await seedMember(projectId, lead.id, "lead");
    await seedMember(projectId, cat.id, "cataloguer");
    await seedMember(projectId, other.id, "cataloguer");
    await seedMember(projectId, rev.id, "reviewer");
    volumeId = await seedVolume({ projectId });
  });

  async function giveTo(person: User) {
    const out = await fileTask(
      { db: db(), tenant: tenant(), actor: await loadTaskActor(db(), tenant(), lead), now: Date.now() },
      { kind: "cataloguing.segmentation", projectId, subject: { type: "volume", id: volumeId }, origin: { kind: "person" }, assignTo: { userId: person.id, standing: person.standing ?? "volunteer" } },
    );
    if (!out.ok) throw new Error(out.reason);
  }
  const task = () => openTaskFor(db(), DEFAULT_TEST_TENANT_ID, "cataloguing.segmentation", { type: "volume", id: volumeId });
  const entriesJson = () =>
    JSON.stringify([{ id: crypto.randomUUID(), volumeId, parentId: null, position: 0, startPage: 1, startY: 0, endPage: null, endY: null, type: null, subtype: null, title: null, modifiedBy: null, createdAt: 1, updatedAt: 1 }]);
  const save = (as: User) => saveAction({ request: post("/api/entries/save", { volumeId, entries: entriesJson() }), context: context(as), params: {} } as any);
  const move = (as: User, intent: string, note?: string) =>
    workflowAction({ request: post("/api/workflow", { volumeId, projectId, intent, ...(note !== undefined ? { note } : {}) }), context: context(as), params: {} } as any);

  it("a cataloguer who is not the doer can neither save nor move the volume", async () => {
    await giveTo(cat);
    expect((await save(other)).status).toBe(403);
    const res = await move(other, "start");
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ ok: false, reason: "not_allowed" });
    expect((await task())!.state).toBe("assigned");
  });

  it("the save says when it moved the work, so the viewer can show the submit button at once", async () => {
    await giveTo(cat);
    expect(await (await save(cat)).json()).toEqual({ success: true, moved: true });
    expect(await (await save(cat)).json()).toEqual({ success: true, moved: false });
  });

  it("the doer's first save starts the task and the volume; submission waits for review; approval approves", async () => {
    await giveTo(cat);
    expect((await save(cat)).status).toBe(200);
    expect((await task())!.state).toBe("in_progress");
    expect(await statusOf(volumeId)).toBe("in_progress");

    expect((await move(cat, "submit")).status).toBe(200);
    expect(await statusOf(volumeId)).toBe("segmented");
    expect((await task())!.state).toBe("in_review");
    // The doer reviews nothing of their own.
    expect((await move(cat, "approve")).status).toBe(403);

    expect((await move(rev, "approve")).status).toBe(200);
    expect(await statusOf(volumeId)).toBe("approved");
    expect(await task()).toBeNull();
  });

  it("a send-back needs a note and returns the same task to its doer", async () => {
    await giveTo(cat);
    await save(cat);
    await move(cat, "submit");
    const bare = await move(rev, "send_back", "  ");
    expect(bare.status).toBe(400);
    expect(await bare.json()).toMatchObject({ reason: "note_required" });
    expect((await move(rev, "send_back", "Faltan folios")).status).toBe(200);
    expect(await statusOf(volumeId)).toBe("in_progress");
    expect((await task())!.state).toBe("sent_back");
    // The doer's next save takes the task back.
    await save(cat);
    expect((await task())!.state).toBe("in_progress");
  });

  it("a Reviewer's own submission approves the volume at once, with no review notification", async () => {
    await giveTo(rev);
    await save(rev);
    const id = (await task())!.id;
    expect((await move(rev, "submit")).status).toBe(200);
    expect(await statusOf(volumeId)).toBe("approved");
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM notification_outbox WHERE task_id = ? AND kind = 'task_in_review'").bind(id).first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it("a volume with no task cannot be moved through the route", async () => {
    const res = await move(cat, "submit");
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ reason: "no_task" });
  });
});

// @version v0.12.0
