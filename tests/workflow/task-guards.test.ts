/**
 * Tests — what the task guards refuse
 *
 * This suite pins, against workerd's D1, the guards around the
 * segmentation and description tasks:
 *
 *   - a person with no standing makes no task move: they cannot start
 *     or submit a task given to them, nor approve one naming them;
 *   - a save lands only while the person still holds the task in an
 *     editable state: a release or reassignment between the access
 *     check and the save's batch makes the save fail (409) and write
 *     nothing, for the description editor and the segmentation outline;
 *   - work is given only to a member of the project (`not_member`);
 *   - the doer and the reviewer of an entry's done task may still open
 *     it, read only;
 *   - a lead's direct status move fails, in its own batch, while the
 *     volume or one of its entries has an open task;
 *   - a resegmentation withdraws a description task filed on a deleted
 *     entry after the save read the entries;
 *   - a task is filed only on a subject in a state its kind starts
 *     from, and a move whose subject transition touches nothing is
 *     refused (`subject_state`) and leaves the task where it was.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { RouterContextProvider } from "react-router";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { holdVolume, seedEntry, seedMember, seedProject, seedVolume } from "../helpers/project-volumes";
import { db, envCtx, giveTask, writeIdOf } from "../helpers/task-envelope";
import { tenantContext, userContext, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { racingDb } from "../helpers/racing-d1";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { approveTask, fileTask, startTask, submitTask } from "../../app/lib/tasks/envelope.server";
import { loadTaskActor } from "../../app/lib/tasks/actor.server";
import { assignSubject } from "../../app/lib/tasks/assign.server";
import { openTaskFor } from "../../app/lib/tasks/subject-task.server";
import { saveEntries, loadEntries } from "../../app/lib/entries.server";
import { transitionVolumeStatus } from "../../app/lib/workflow.server";

const tenant = () => makeTenantContext({ id: T, workSystemEnabled: true, volunteersEnabled: true });
const FULL = "title = 't', resource_type = 'texto', date_expression = 'd', scope_content = 's', language = 'spa', extent = 'e'";

async function context(user: User, DB: D1Database = env.DB): Promise<any> {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, tenant());
  (ctx as any).cloudflare = { env: { ...env, DB } };
  await i18nextMiddleware({ request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any, async () => new Response(null));
  return ctx;
}

describe("task guards", () => {
  let lead: User, cat: User, cat2: User, rev: User, outsider: User;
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
    outsider = await u("cataloguer");
    projectId = await seedProject(lead.id);
    await seedMember(projectId, lead.id, "lead");
    await seedMember(projectId, cat.id, "cataloguer");
    await seedMember(projectId, cat2.id, "cataloguer");
    await seedMember(projectId, rev.id, "reviewer");
    await env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_by, set_at) VALUES (?, ?, 'cataloguer', NULL, 1)").bind(T, outsider.id).run();
    volumeId = await seedVolume({ projectId, status: "approved" });
    await holdVolume(projectId, volumeId, 10);
    entryId = await seedEntry(volumeId, 0, "unassigned");
  });

  const ctxOf = async (u: User) => ({ db: db(), tenant: tenant(), actor: await loadTaskActor(db(), tenant(), u), now: Date.now() });
  const descTask = () => openTaskFor(db(), T, "cataloguing.description", { type: "entry", id: entryId });

  it("a person with no standing makes no task move", async () => {
    const taskId = await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat.id }, { reviewerId: rev.id });
    const catNone = { ...cat, standing: null };
    expect(await startTask(await ctxOf(catNone), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "not_allowed" });
    await env.DB.prepare(`UPDATE entries SET ${FULL}, description_status = 'in_progress' WHERE id = ?`).bind(entryId).run();
    expect(await submitTask(await ctxOf(catNone), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "not_allowed" });
    expect(await submitTask(await ctxOf(cat), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await approveTask(await ctxOf({ ...rev, standing: null }), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "not_allowed" });
  });

  it("a description save fails when the task was given to someone else after the check", async () => {
    await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat.id });
    const save = await import("../../app/routes/api.description.save");
    const DB = racingDb(async () => {
      await env.DB.prepare("UPDATE tasks SET assignee_id = ? WHERE subject_id = ?").bind(cat2.id, entryId).run();
    });
    const request = new Request("https://fisqua.test/api/description/save", {
      method: "POST",
      body: JSON.stringify({ entryId, fields: { title: "Tarde" } }),
      headers: { "Content-Type": "application/json" },
    });
    const res = (await save.action({ request, context: await context(cat, DB), params: {} } as any)) as Response;
    expect(res.status).toBe(409);
    const row = await env.DB.prepare("SELECT title FROM entries WHERE id = ?").bind(entryId).first<{ title: string | null }>();
    expect(row!.title).toBeNull();
  });

  it("an outline save fails when the task was released after the check", async () => {
    const segVolume = await seedVolume({ projectId, status: "in_progress" });
    await holdVolume(projectId, segVolume, 11);
    await giveTask("cataloguing.segmentation", projectId, { type: "volume", id: segVolume }, { userId: cat.id });
    const save = await import("../../app/routes/api.entries.save");
    const DB = racingDb(async () => {
      await env.DB.prepare("UPDATE tasks SET assignee_id = ? WHERE subject_id = ?").bind(cat2.id, segVolume).run();
    });
    const entries = JSON.stringify([{ id: crypto.randomUUID(), volumeId: segVolume, parentId: null, position: 0, startPage: 1, startY: 0, endPage: null, endY: null, type: null, subtype: null, title: null, modifiedBy: null, createdAt: 1, updatedAt: 1 }]);
    const res = (await save.action({
      request: new Request("https://fisqua.test/api/entries/save", { method: "POST", body: new URLSearchParams({ volumeId: segVolume, entries }) }),
      context: await context(cat, DB),
      params: {},
    } as any)) as Response;
    expect(res.status).toBe(409);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM entries WHERE volume_id = ?").bind(segVolume).first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it("work is given only to a member of the project", async () => {
    expect(await assignSubject(await ctxOf(lead), { kind: "cataloguing.description", projectId, subjectId: entryId, assigneeId: outsider.id })).toEqual({ ok: false, reason: "not_member" });
    expect(await descTask()).toBeNull();
  });

  it("the doer and the reviewer of a done task may still open the entry, read only", async () => {
    const taskId = await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat.id }, { reviewerId: rev.id });
    await env.DB.prepare(`UPDATE entries SET ${FULL}, description_status = 'in_progress' WHERE id = ?`).bind(entryId).run();
    await submitTask(await ctxOf(cat), { taskId, expectedWriteId: await writeIdOf(taskId) });
    expect(await approveTask(await ctxOf(rev), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    const page = await import("../../app/routes/_auth.description.$projectId.$entryId");
    for (const who of [cat, rev]) {
      const data = (await page.loader({ request: new Request("http://neogranadina.fisqua.test/"), context: await context(who), params: { projectId, entryId } } as any)) as any;
      expect(data.isReadOnly).toBe(true);
    }
    const stranger = (await page.loader({ request: new Request("http://neogranadina.fisqua.test/"), context: await context(cat2), params: { projectId, entryId } } as any).catch((e: unknown) => e)) as Response;
    expect(stranger.status).toBe(403);
  });

  it("a lead's direct move fails in its batch while an entry of the volume has an open task", async () => {
    await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat.id });
    const err = await transitionVolumeStatus(db(), volumeId, "unstarted", lead.id, ["lead"], projectId).catch((e) => e);
    expect(err).toBeInstanceOf(Response);
    expect((err as Response).status).toBe(409);
    const s = await env.DB.prepare("SELECT status FROM volumes WHERE id = ?").bind(volumeId).first<{ status: string }>();
    expect(s!.status).toBe("approved");
  });

  it("a resegmentation withdraws a task filed on a deleted entry after the save read the entries", async () => {
    const keep = (await loadEntries(db(), volumeId))[0];
    const drop = { ...keep, id: crypto.randomUUID(), position: 1, startPage: 2 };
    await saveEntries(db(), volumeId, [keep, drop]);
    await env.DB.prepare("UPDATE entries SET description_status = 'unassigned' WHERE id = ?").bind(drop.id).run();
    const late = drizzle(
      racingDb(async () => {
        await giveTask("cataloguing.description", projectId, { type: "entry", id: drop.id }, { userId: cat.id });
      }),
      { schema },
    );
    await saveEntries(late, volumeId, [keep]);
    const left = await env.DB.prepare("SELECT state FROM tasks WHERE subject_id = ?").bind(drop.id).first<{ state: string }>();
    expect(left!.state).toBe("withdrawn");
  });

  it("files a task only on a subject in a state its kind starts from", async () => {
    await env.DB.prepare("UPDATE entries SET description_status = 'approved' WHERE id = ?").bind(entryId).run();
    const out = await fileTask(envCtx(lead.id ? await loadTaskActor(db(), tenant(), lead) : null, { kinds: TASK_KINDS }), {
      kind: "cataloguing.description",
      projectId,
      subject: { type: "entry", id: entryId },
      origin: { kind: "person" },
      assignTo: { userId: cat.id, standing: "cataloguer" },
    });
    expect(out).toEqual({ ok: false, reason: "subject_state" });
    const segmented = await seedVolume({ projectId, status: "segmented" });
    const seg = await fileTask(envCtx(await loadTaskActor(db(), tenant(), lead), { kinds: TASK_KINDS }), {
      kind: "cataloguing.segmentation",
      projectId,
      subject: { type: "volume", id: segmented },
      origin: { kind: "person" },
    });
    expect(seg).toEqual({ ok: false, reason: "subject_state" });
  });

  it("refuses a move whose subject transition touches nothing, and leaves the task", async () => {
    const taskId = await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat.id });
    await env.DB.prepare(`UPDATE entries SET ${FULL}, description_status = 'approved' WHERE id = ?`).bind(entryId).run();
    expect(await submitTask(await ctxOf(cat), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "subject_state" });
    expect((await descTask())!.state).toBe("assigned");
  });
});

// @version v0.12.0
