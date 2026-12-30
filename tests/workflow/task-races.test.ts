/**
 * Tests — the task guards hold against requests in between
 *
 * This suite pins, against workerd's D1 with a second request landing
 * between a write's checks and its batch (`tests/helpers/racing-d1.ts`):
 *
 *   - a save fails when the task moved at all since the check, even if
 *     it came back to an editable state for the same person;
 *   - filing refuses a subject deleted, or moved out of a startable
 *     state, after the envelope read it;
 *   - clearing an outline withdraws the task of an entry another save
 *     added after this one read the entries;
 *   - force deletion withdraws a task filed while it ran;
 *   - promotion fails when a description task is filed after its check,
 *     and sets only entries not yet in description;
 *   - a named reviewer, like a doer, must be a member of the project;
 *   - an unnamed review queue holds only the projects the reviewer
 *     belongs to, or all of them for a workspace admin;
 *   - home cards link through the task's project, not the volume's
 *     first holder.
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
import { db, giveTask, seedTaskRow } from "../helpers/task-envelope";
import { racingDb } from "../helpers/racing-d1";
import { tenantContext, userContext, type User } from "../../app/context";
import { loadTaskActor } from "../../app/lib/tasks/actor.server";
import { assignSubject, setSubjectReviewer } from "../../app/lib/tasks/assign.server";
import { assignBacklog, fileForSubjects } from "../../app/lib/tasks/backlog.server";
import { openTaskFor } from "../../app/lib/tasks/subject-task.server";
import { loadEntries, saveEntries } from "../../app/lib/entries.server";
import { forceDeleteVolume } from "../../app/lib/volumes.server";
import { promoteVolumeToDescription } from "../../app/lib/description.server";
import { reviewableBy } from "../../app/lib/tasks/subject-task.server";
import { taskCards } from "../../app/lib/tasks/board.server";

const scopeOf = (userId: string, seesAll = false) => ({
  userId,
  workspaces: [{ id: T, slug: "neogranadina", name: "Neogranadina", origin: "https://neogranadina.fisqua.test", current: true, seesAll }],
});
const tenant = () => makeTenantContext({ id: T, workSystemEnabled: true, volunteersEnabled: true });
const raceDb = (hook: () => Promise<void>) => drizzle(racingDb(hook), { schema });
const stateOf = async (subjectId: string) =>
  (await env.DB.prepare("SELECT state FROM tasks WHERE subject_id = ? ORDER BY created_at DESC LIMIT 1").bind(subjectId).first<{ state: string }>())?.state ?? null;

describe("task guards against requests in between", () => {
  let lead: User, cat: User, rev: User, outsider: User;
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
    rev = await u("reviewer");
    outsider = await u("reviewer");
    projectId = await seedProject(lead.id);
    await seedMember(projectId, lead.id, "lead");
    await seedMember(projectId, cat.id, "cataloguer");
    await seedMember(projectId, rev.id, "reviewer");
    await env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_by, set_at) VALUES (?, ?, 'reviewer', NULL, 1)").bind(T, outsider.id).run();
    volumeId = await seedVolume({ projectId, status: "approved" });
    await holdVolume(projectId, volumeId, 10);
    entryId = await seedEntry(volumeId, 0, "unassigned");
  });

  const asLead = async (d = db()) => ({ db: d, tenant: tenant(), actor: await loadTaskActor(db(), tenant(), lead), now: Date.now() });

  it("gives work to nobody who left the projects holding the volume after the check", async () => {
    const leaves = (id: string) => raceDb(async () => void (await env.DB.prepare("DELETE FROM project_members WHERE user_id = ?").bind(id).run()));
    const stays = async (id: string, role: "cataloguer" | "reviewer") => seedMember(projectId, id, role);
    const none = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks WHERE assignee_id IS NOT NULL OR reviewer_id IS NOT NULL").first<{ n: number }>())!.n;
    const target = { kind: "cataloguing.description" as const, projectId, subjectId: entryId };
    const gone = { ok: false, reason: "person_access_changed" };

    // The volume's own picker, filing the task and naming a reviewer.
    expect(await assignSubject(await asLead(leaves(cat.id)), { ...target, assigneeId: cat.id })).toEqual(gone);
    await stays(cat.id, "cataloguer");
    expect(await assignSubject(await asLead(leaves(rev.id)), { ...target, assigneeId: cat.id, reviewerId: rev.id })).toEqual(gone);
    await stays(rev.id, "reviewer");

    // The new-task dialog.
    const file = { ...target, volumeId, entryIds: [entryId], assigneeId: cat.id, reviewerId: null, prepare: false };
    expect(await fileForSubjects(await asLead(leaves(cat.id)), file)).toMatchObject(gone);
    await stays(cat.id, "cataloguer");
    expect(await none()).toBe(0);

    // The backlog: the second task of a selection is refused once the person leaves after the first.
    const other = await seedEntry(volumeId, 1, "unassigned");
    const taskIds = [];
    for (const id of [entryId, other]) taskIds.push(await seedTaskRow({ projectId, originUserId: lead.id, state: "backlog", kind: "cataloguing.description", subjectType: "entry", subjectId: id }));
    let batches = 0;
    const c = await asLead();
    const db2 = new Proxy(c.db, {
      get(target, key) {
        const v = Reflect.get(target, key, target);
        if (key !== "batch") return typeof v === "function" ? v.bind(target) : v;
        return async (items: any) => {
          batches += 1;
          if (batches === 2) await env.DB.prepare("DELETE FROM project_members WHERE user_id = ?").bind(cat.id).run();
          return target.batch(items);
        };
      },
    });
    expect(await assignBacklog({ ...c, db: db2 }, { projectId, taskIds, assigneeId: cat.id, reviewerId: null })).toEqual({ ...gone, assigned: 1, skipped: 0 });
    expect(await none()).toBe(1);
  });

  it("a save fails when the project's lead left it after the check", async () => {
    const save = await import("../../app/routes/api.description.save");
    const ctx = new RouterContextProvider();
    ctx.set(userContext, lead);
    ctx.set(tenantContext, tenant());
    (ctx as any).cloudflare = { env: { ...env, DB: racingDb(async () => void (await env.DB.prepare("DELETE FROM project_members WHERE user_id = ?").bind(lead.id).run())) } };
    const request = new Request("https://fisqua.test/api/description/save", { method: "POST", body: JSON.stringify({ entryId, fields: { title: "Tarde" } }), headers: { "Content-Type": "application/json" } });
    const res = (await save.action({ request, context: ctx, params: {} } as any)) as Response;
    expect([res.status, await res.json()]).toEqual([403, { error: "access_changed" }]);
    expect((await env.DB.prepare("SELECT title FROM entries WHERE id = ?").bind(entryId).first<{ title: string | null }>())!.title).toBeNull();
  });

  it("a save fails when the task moved since the check, even back to an editable state", async () => {
    await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat.id });
    const save = await import("../../app/routes/api.description.save");
    const ctx = new RouterContextProvider();
    ctx.set(userContext, cat);
    ctx.set(tenantContext, tenant());
    (ctx as any).cloudflare = {
      env: { ...env, DB: racingDb(async () => { await env.DB.prepare("UPDATE tasks SET write_id = 'moved-and-back' WHERE subject_id = ?").bind(entryId).run(); }) },
    };
    const request = new Request("https://fisqua.test/api/description/save", { method: "POST", body: JSON.stringify({ entryId, fields: { title: "Tarde" } }), headers: { "Content-Type": "application/json" } });
    expect(((await save.action({ request, context: ctx, params: {} } as any)) as Response).status).toBe(409);
    expect((await env.DB.prepare("SELECT title FROM entries WHERE id = ?").bind(entryId).first<{ title: string | null }>())!.title).toBeNull();
  });

  it("a Lead's save starts the entry only while someone holds its task, and records it once", async () => {
    await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat.id });
    const save = await import("../../app/routes/api.description.save");
    const saved = async (between: string) => {
      const ctx = new RouterContextProvider();
      ctx.set(userContext, lead);
      ctx.set(tenantContext, tenant());
      (ctx as any).cloudflare = { env: { ...env, DB: racingDb(async () => void (await env.DB.prepare(between).run())) } };
      const request = new Request("https://fisqua.test/api/description/save", { method: "POST", body: JSON.stringify({ entryId, fields: { title: "Carta" } }), headers: { "Content-Type": "application/json" } });
      expect(((await save.action({ request, context: ctx, params: {} } as any)) as Response).status).toBe(200);
      const entry = await env.DB.prepare("SELECT title, description_status AS status, (SELECT COUNT(*) FROM activity_log WHERE event = 'description_status_changed') AS recorded FROM entries WHERE id = ?").bind(entryId).first();
      await env.DB.prepare("UPDATE entries SET description_status = 'unassigned' WHERE id = ?").bind(entryId).run();
      return entry;
    };
    expect(await saved("UPDATE entries SET description_status = 'in_progress'")).toEqual({ title: "Carta", status: "in_progress", recorded: 0 });
    expect(await saved("SELECT 1")).toEqual({ title: "Carta", status: "in_progress", recorded: 1 });
    expect(await saved("UPDATE tasks SET state = 'backlog', assignee_id = NULL")).toEqual({ title: "Carta", status: "unassigned", recorded: 1 });
  });

  it("filing refuses an entry deleted, or a volume moved, after the envelope read it", async () => {
    const gone = await asLead(raceDb(async () => { await env.DB.prepare("DELETE FROM entries WHERE id = ?").bind(entryId).run(); }));
    expect(await assignSubject(gone, { kind: "cataloguing.description", projectId, subjectId: entryId, assigneeId: cat.id })).toEqual({ ok: false, reason: "subject_state" });
    expect(await stateOf(entryId)).toBeNull();
    const fresh = await seedVolume({ projectId, status: "unstarted" });
    const moved = await asLead(raceDb(async () => { await env.DB.prepare("UPDATE volumes SET status = 'segmented' WHERE id = ?").bind(fresh).run(); }));
    expect(await assignSubject(moved, { kind: "cataloguing.segmentation", projectId, subjectId: fresh, assigneeId: cat.id })).toEqual({ ok: false, reason: "subject_state" });
    expect(await stateOf(fresh)).toBeNull();
  });

  it("clearing an outline withdraws the task of an entry added after the save read the entries", async () => {
    const late = crypto.randomUUID();
    const d = raceDb(async () => {
      await env.DB.prepare("INSERT INTO entries (id, tenant_id, volume_id, position, start_page, description_status, created_at, updated_at) VALUES (?, ?, ?, 5, 3, 'unassigned', 1, 1)").bind(late, T, volumeId).run();
      await giveTask("cataloguing.description", projectId, { type: "entry", id: late }, { userId: cat.id });
    });
    await saveEntries(d, volumeId, []);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM entries WHERE volume_id = ?").bind(volumeId).first<{ n: number }>()).toEqual({ n: 0 });
    expect(await stateOf(late)).toBe("withdrawn");
  });

  it("force deletion withdraws a task filed while it ran", async () => {
    const d = raceDb(async () => {
      await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat.id });
    });
    await forceDeleteVolume(d, volumeId, T);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM volumes WHERE id = ?").bind(volumeId).first<{ n: number }>()).toEqual({ n: 0 });
    expect(await stateOf(entryId)).toBe("withdrawn");
  });

  it("promotion fails when a description task is filed after its check, and sets only entries not yet in description", async () => {
    const fresh = await seedEntry(volumeId, 1, null as unknown as string);
    await env.DB.prepare("UPDATE entries SET description_status = NULL WHERE id = ?").bind(fresh).run();
    const d = raceDb(async () => {
      await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat.id });
    });
    const err = await promoteVolumeToDescription(d, volumeId).catch((e) => e);
    expect((err as Response).status).toBe(409);
    expect((await env.DB.prepare("SELECT description_status AS s FROM entries WHERE id = ?").bind(fresh).first<{ s: string | null }>())!.s).toBeNull();
    await env.DB.prepare("UPDATE tasks SET state = 'withdrawn', closed_at = 1 WHERE subject_id = ?").bind(entryId).run();
    await env.DB.prepare("UPDATE entries SET description_status = 'approved' WHERE id = ?").bind(entryId).run();
    await promoteVolumeToDescription(db(), volumeId);
    const rows = await env.DB.prepare("SELECT id, description_status AS s FROM entries WHERE volume_id = ? ORDER BY position").bind(volumeId).all<{ id: string; s: string }>();
    expect(rows.results.map((r) => r.s)).toEqual(["approved", "unassigned"]);
  });

  it("a named reviewer must be a member of the project", async () => {
    expect(await assignSubject(await asLead(), { kind: "cataloguing.description", projectId, subjectId: entryId, assigneeId: cat.id, reviewerId: outsider.id })).toEqual({ ok: false, reason: "not_member" });
    expect(await stateOf(entryId)).toBeNull();
    await assignSubject(await asLead(), { kind: "cataloguing.description", projectId, subjectId: entryId, assigneeId: cat.id });
    expect(await setSubjectReviewer(await asLead(), { kind: "cataloguing.description", projectId, subjectId: entryId, reviewerId: outsider.id })).toEqual({ ok: false, reason: "not_member" });
    expect((await openTaskFor(db(), T, "cataloguing.description", { type: "entry", id: entryId }))!.reviewerId).toBeNull();
  });

  it("an unnamed review queue holds only the reviewer's projects, or all for a workspace admin", async () => {
    const other = await seedProject(lead.id);
    const vB = await seedVolume({ projectId: other, status: "segmented" });
    await seedTaskRow({ projectId: other, originUserId: cat.id, kind: "cataloguing.segmentation", subjectType: "volume", subjectId: vB, assigneeId: cat.id, state: "in_review", reviewRequired: true });
    const forRev = await reviewableBy(db(), tenant(), await loadTaskActor(db(), tenant(), rev));
    expect(forRev).toEqual([]);
    const admin = { ...rev, isAdmin: true };
    const forAdmin = await reviewableBy(db(), tenant(), await loadTaskActor(db(), tenant(), admin));
    expect(forAdmin.map((t) => t.subjectId)).toEqual([vB]);
  });

  it("home cards link through the task's project", async () => {
    const other = await seedProject(lead.id);
    await seedMember(other, cat.id, "cataloguer");
    const shared = await seedVolume({ projectId, status: "unstarted" });
    await holdVolume(projectId, shared, 1);
    await holdVolume(other, shared, 2);
    await giveTask("cataloguing.segmentation", other, { type: "volume", id: shared }, { userId: cat.id });
    const cards = await taskCards(db(), scopeOf(cat.id), { assigneeId: cat.id }, { now: Date.now() });
    expect(cards.map((c) => [c.task.subjectId, c.href])).toEqual([[shared, `/projects/${other}/volumes/${shared}`]]);
  });
});

// @version v0.12.0
