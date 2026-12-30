/**
 * Tests — reading the tasks on subjects and people
 *
 * This suite pins `app/lib/tasks/subject-task.server.ts` against
 * workerd's D1: the open task on a subject and not a closed one; the
 * open tasks of many subjects at once; a person's tasks by kind, state
 * and project, in their own tenant only; the tasks in review a person
 * may review; and the note of a task's latest send-back.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID, SECOND_TEST_TENANT_ID } from "../helpers/db";
import { db, envCtx, seedTaskRow, seedTaskWorld, type TaskWorld } from "../helpers/task-envelope";
import { holdVolume, seedVolume } from "../helpers/project-volumes";
import { lastSendBackNote, openTaskFor, openTasksFor, reviewableBy, tasksOf } from "../../app/lib/tasks/subject-task.server";

const KIND = "records.fixture-note";

describe("reading tasks on subjects and people", () => {
  let w: TaskWorld;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
  });

  it("finds the open task on a subject, not a closed one", async () => {
    const subjectId = crypto.randomUUID();
    await seedTaskRow({ projectId: w.projectId, originUserId: w.lead.userId, subjectId, state: "withdrawn", closedAt: 1 });
    expect(await openTaskFor(db(), DEFAULT_TEST_TENANT_ID, KIND, { type: "description", id: subjectId })).toBeNull();
    const open = await seedTaskRow({ projectId: w.projectId, originUserId: w.lead.userId, subjectId, assigneeId: w.cat.userId });
    expect((await openTaskFor(db(), DEFAULT_TEST_TENANT_ID, KIND, { type: "description", id: subjectId }))!.id).toBe(open);
    expect(await openTaskFor(db(), SECOND_TEST_TENANT_ID, KIND, { type: "description", id: subjectId })).toBeNull();
  });

  it("finds the open tasks of many subjects at once", async () => {
    const ids = Array.from({ length: 95 }, () => crypto.randomUUID());
    for (const id of ids.slice(0, 3)) await seedTaskRow({ projectId: w.projectId, originUserId: w.lead.userId, subjectId: id });
    const found = await openTasksFor(db(), DEFAULT_TEST_TENANT_ID, KIND, "description", ids);
    expect([...found.keys()].sort()).toEqual(ids.slice(0, 3).sort());
  });

  it("lists a person's tasks by kind, state and project", async () => {
    const a = await seedTaskRow({ projectId: w.projectId, originUserId: w.lead.userId, assigneeId: w.cat.userId });
    const b = await seedTaskRow({ projectId: w.projectId, originUserId: w.lead.userId, assigneeId: w.cat.userId, state: "in_review", reviewRequired: true, reviewerId: w.rev.userId });
    await seedTaskRow({ projectId: w.projectId, originUserId: w.lead.userId, assigneeId: w.cat2.userId });
    expect((await tasksOf(db(), DEFAULT_TEST_TENANT_ID, { assigneeId: w.cat.userId })).map((t) => t.id).sort()).toEqual([a, b].sort());
    expect((await tasksOf(db(), DEFAULT_TEST_TENANT_ID, { assigneeId: w.cat.userId, states: ["in_review"] })).map((t) => t.id)).toEqual([b]);
    expect((await tasksOf(db(), DEFAULT_TEST_TENANT_ID, { reviewerId: w.rev.userId })).map((t) => t.id)).toEqual([b]);
    expect(await tasksOf(db(), DEFAULT_TEST_TENANT_ID, { assigneeId: w.cat.userId, kind: "cataloguing.description" })).toEqual([]);
    expect(await tasksOf(db(), DEFAULT_TEST_TENANT_ID, { assigneeId: w.cat.userId, projectId: crypto.randomUUID() })).toEqual([]);
  });

  it("lists the tasks in review a person may review", async () => {
    await env.DB.prepare("INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (?, ?, ?, 'member', 1)").bind(crypto.randomUUID(), w.projectId, w.rev.userId).run();
    const named = await seedTaskRow({ projectId: w.projectId, originUserId: w.lead.userId, assigneeId: w.cat.userId, state: "in_review", reviewRequired: true, reviewerId: w.rev.userId });
    const open = await seedTaskRow({ projectId: w.projectId, originUserId: w.lead.userId, assigneeId: w.cat.userId, state: "in_review", reviewRequired: true });
    // Unnamed work shows on a volume a project of the reviewer holds.
    const vol = await seedVolume({ projectId: w.projectId });
    await holdVolume(w.projectId, vol, 1);
    await env.DB.prepare("INSERT INTO task_records (task_id, record_type, record_id, access) VALUES (?, 'volume', ?, 'read')").bind(open, vol).run();
    await seedTaskRow({ projectId: w.projectId, originUserId: w.lead.userId, assigneeId: w.cat.userId, state: "in_review", reviewRequired: true, reviewerId: w.rev2.userId });
    const own = await seedTaskRow({ projectId: w.projectId, originUserId: w.lead.userId, assigneeId: w.rev.userId, state: "in_review", reviewRequired: true });
    const mine = (await reviewableBy(db(), envCtx(null).tenant, w.rev)).map((t) => t.id).sort();
    expect(mine).toEqual([named, open].sort());
    expect(mine).not.toContain(own);
    // A Cataloguer reviews nothing unnamed.
    expect(await reviewableBy(db(), envCtx(null).tenant, w.cat2)).toEqual([]);
  });

  it("reads the note of the latest send-back", async () => {
    const taskId = await seedTaskRow({ projectId: w.projectId, originUserId: w.lead.userId, assigneeId: w.cat.userId });
    expect(await lastSendBackNote(db(), taskId)).toBeNull();
    const ev = (note: string, at: number) =>
      env.DB.prepare("INSERT INTO task_events (id, task_id, event, actor_user_id, from_state, to_state, note, created_at) VALUES (?, ?, 'sent_back', ?, 'in_review', 'sent_back', ?, ?)")
        .bind(crypto.randomUUID(), taskId, w.rev.userId, note, at)
        .run();
    await ev("Primera", 1);
    await ev("Segunda", 2);
    expect(await lastSendBackNote(db(), taskId)).toBe("Segunda");
  });
});

// @version v0.12.0
