/**
 * Tests — filing, assigning, releasing and withdrawing tasks
 *
 * This suite pins the first half of `app/lib/tasks/envelope.server.ts`
 * against workerd's D1, with the fixture kinds of
 * `tests/helpers/task-kinds.ts`: a filed task lands in the backlog with
 * its covered records and a `filed` event; a program files under its
 * label; every refusal writes nothing; a one-open kind refuses a second
 * open task on a subject; a lead assigns, a cataloguer takes, a
 * volunteer is given work only with the volunteers switch on and a kind
 * that allows it; a move against a stale `write_id` writes nothing; and
 * release and withdrawal move the task as they should.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { applyMigrations, cleanDatabase } from "../helpers/db";
import { fixtureKind } from "../helpers/task-kinds";
import { buildRegistry } from "../../app/lib/tasks/registry.server";
import { approveTask, assignTask, fileTask, readTask, releaseTask, submitTask, withdrawTask } from "../../app/lib/tasks/envelope.server";
import { count, db, envCtx, eventsOf, recordsOf, seedTaskWorld, writeIdOf, type TaskWorld } from "../helpers/task-envelope";
import { DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import type { TaskActor } from "../../app/lib/tasks/contract";

describe("filing and assigning tasks", () => {
  let w: TaskWorld;
  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
  });

  const file = (a: TaskActor | null = w.lead, over: Partial<Parameters<typeof fileTask>[1]> = {}, ctxOver: Parameters<typeof envCtx>[1] = {}) =>
    fileTask(envCtx(a, ctxOver), { kind: "records.fixture-note", projectId: w.projectId, subject: { type: "description", id: w.descId }, origin: { kind: "person" }, ...over });
  const filed = async () => {
    const out = await file();
    if (!out.ok) throw new Error(out.reason);
    return out.taskId;
  };

  it("files a task into the backlog with its records and a filed event", async () => {
    const out = await file();
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(await readTask(db(), DEFAULT_TEST_TENANT_ID, out.taskId)).toMatchObject({
      state: "backlog",
      assigneeId: null,
      originKind: "person",
      originUserId: w.lead.userId,
      volumeDescriptionId: null,
      kind: "records.fixture-note",
      subjectType: "description",
      subjectId: w.descId,
      reviewRequired: null,
    });
    expect(await recordsOf(out.taskId)).toEqual([{ recordType: "description", recordId: w.descId, access: "work" }]);
    expect((await eventsOf(out.taskId)).map((e) => [e.event, e.actorUserId])).toEqual([["filed", w.lead.userId]]);
  });

  it("files a program's task under its label", async () => {
    const out = await file(null, { origin: { kind: "program", label: "Fisqua (bot)" } });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(await readTask(db(), DEFAULT_TEST_TENANT_ID, out.taskId)).toMatchObject({ originKind: "program", originLabel: "Fisqua (bot)", originUserId: null });
    expect(await eventsOf(out.taskId)).toEqual([expect.objectContaining({ event: "filed", actorUserId: null, actorLabel: "Fisqua (bot)" })]);
  });

  it("files a task already assigned, with an assigned event", async () => {
    const out = await file(w.lead, { assignTo: w.cat, reviewerId: w.rev.userId });
    if (!out.ok) throw new Error(out.reason);
    expect(await readTask(db(), DEFAULT_TEST_TENANT_ID, out.taskId)).toMatchObject({ state: "assigned", assigneeId: w.cat.userId, assignedBy: w.lead.userId, reviewerId: w.rev.userId });
    expect((await eventsOf(out.taskId)).map((e) => e.event)).toEqual(["filed", "assigned", "reviewer_set"]);
  });

  it("refuses every filing with the work system off", async () => {
    expect(await file(w.lead, {}, { tenant: { workSystemEnabled: false } })).toEqual({ ok: false, reason: "capability_off" });
    expect(await count("tasks")).toBe(0);
  });

  it("refuses an unknown kind, a kind whose capabilities are off, a project of another tenant, a subject of another tenant", async () => {
    expect(await file(w.lead, { kind: "records.nothing" })).toEqual({ ok: false, reason: "unknown_kind" });
    const authorityKinds = buildRegistry([fixtureKind({ requires: ["authorities"] })]);
    expect(await file(w.lead, {}, { kinds: authorityKinds, tenant: { authoritiesEnabled: false } })).toEqual({ ok: false, reason: "kind_unavailable" });
    expect(await file(w.lead, { projectId: w.otherProjectId })).toEqual({ ok: false, reason: "project_not_found" });
    expect(await file(w.lead, { subject: { type: "description", id: w.otherDescId } })).toEqual({ ok: false, reason: "subject_not_found" });
    expect(await file(w.lead, { subject: { type: "entry", id: w.descId } })).toEqual({ ok: false, reason: "subject_type" });
    expect(await count("tasks")).toBe(0);
    expect(await count("task_events")).toBe(0);
  });

  it("refuses a filing by someone who may not assign the work", async () => {
    expect(await file(w.cat)).toEqual({ ok: false, reason: "not_allowed" });
    expect(await file(w.lead, { assignTo: w.cat, reviewerId: w.cat.userId })).toEqual({ ok: false, reason: "self_review" });
    expect(await count("tasks")).toBe(0);
  });

  it("refuses a second open task on a subject for a one-open kind, and writes nothing for it", async () => {
    await filed();
    expect(await file()).toEqual({ ok: false, reason: "subject_has_task" });
    expect(await count("tasks")).toBe(1);
    expect(await count("task_records")).toBe(1);
    expect(await count("task_events")).toBe(1);
  });

  it("files a second open task on a subject when the kind allows more than one", async () => {
    const kinds = buildRegistry([fixtureKind({ oneOpenPerSubject: false })]);
    expect((await file(w.lead, {}, { kinds })).ok).toBe(true);
    expect((await file(w.lead, {}, { kinds })).ok).toBe(true);
    expect(await count("tasks")).toBe(2);
  });

  it("a lead assigns a backlog task; a cataloguer cannot assign it to someone else", async () => {
    const taskId = await filed();
    expect(await assignTask(envCtx(w.cat), { taskId, to: w.cat2, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "not_allowed" });
    expect(await assignTask(envCtx(w.lead), { taskId, to: w.cat, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await readTask(db(), DEFAULT_TEST_TENANT_ID, taskId)).toMatchObject({ state: "assigned", assigneeId: w.cat.userId, assignedBy: w.lead.userId });
    expect((await eventsOf(taskId)).at(-1)).toMatchObject({ event: "assigned", actorUserId: w.lead.userId, namedUserId: w.cat.userId });
  });

  it("a cataloguer takes a backlog task; a volunteer cannot", async () => {
    const taskId = await filed();
    expect(await assignTask(envCtx(w.vol), { taskId, to: w.vol, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "not_allowed" });
    expect(await assignTask(envCtx(w.cat), { taskId, to: w.cat, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await readTask(db(), DEFAULT_TEST_TENANT_ID, taskId)).toMatchObject({ assigneeId: w.cat.userId, assignedBy: w.cat.userId });
    // Taken work is not taken again from under its doer.
    expect(await assignTask(envCtx(w.cat2), { taskId, to: w.cat2, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "not_allowed" });
  });

  it("taking a task never changes its reviewer: a taker who names one is refused, and the lead's reviewer still approves", async () => {
    const out = await file(w.lead, { reviewerId: w.rev.userId });
    if (!out.ok) throw new Error(out.reason);
    const taskId = out.taskId;
    expect(await assignTask(envCtx(w.cat), { taskId, to: w.cat, reviewerId: w.rev2.userId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "not_allowed" });
    expect(await assignTask(envCtx(w.cat), { taskId, to: w.cat, reviewerId: null, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "not_allowed" });
    expect(await readTask(db(), DEFAULT_TEST_TENANT_ID, taskId)).toMatchObject({ assigneeId: null, reviewerId: w.rev.userId });
    expect(await assignTask(envCtx(w.cat), { taskId, to: w.cat, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await readTask(db(), DEFAULT_TEST_TENANT_ID, taskId)).toMatchObject({ assigneeId: w.cat.userId, reviewerId: w.rev.userId });
    expect(await submitTask(envCtx(w.cat), { taskId, result: { text: "Escritura" }, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await approveTask(envCtx(w.rev2), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "not_allowed" });
    expect(await approveTask(envCtx(w.rev), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
  });

  it("a filer who may file but not assign cannot name a reviewer", async () => {
    const kinds = buildRegistry([fixtureKind({ mayFile: () => true })]);
    expect(await file(w.cat, { reviewerId: w.rev.userId }, { kinds })).toEqual({ ok: false, reason: "not_allowed" });
    expect((await file(w.cat, {}, { kinds })).ok).toBe(true);
  });

  it("a volunteer can be given a task only with the volunteers switch on and a kind that allows it", async () => {
    const taskId = await filed();
    const fresh = () => writeIdOf(taskId);
    expect(await assignTask(envCtx(w.lead, { tenant: { volunteersEnabled: false } }), { taskId, to: w.vol, expectedWriteId: await fresh() })).toEqual({ ok: false, reason: "not_for_volunteers" });
    const noVolunteers = buildRegistry([fixtureKind({ volunteers: false })]);
    expect(await assignTask(envCtx(w.lead, { kinds: noVolunteers }), { taskId, to: w.vol, expectedWriteId: await fresh() })).toEqual({ ok: false, reason: "not_for_volunteers" });
    expect(await assignTask(envCtx(w.lead), { taskId, to: w.vol, expectedWriteId: await fresh() })).toEqual({ ok: true });
  });

  it("an assignment that names the assignee as reviewer is refused", async () => {
    const taskId = await filed();
    expect(await assignTask(envCtx(w.lead), { taskId, to: w.cat, reviewerId: w.cat.userId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "self_review" });
  });

  it("an assignment made against a stale write_id writes nothing and reports changed", async () => {
    const taskId = await filed();
    expect(await assignTask(envCtx(w.lead), { taskId, to: w.cat, expectedWriteId: "stale" })).toEqual({ ok: false, reason: "changed" });
    expect((await eventsOf(taskId)).map((e) => e.event)).toEqual(["filed"]);
    expect(await readTask(db(), DEFAULT_TEST_TENANT_ID, taskId)).toMatchObject({ state: "backlog", assigneeId: null });
  });

  it("two assignments read at the same write_id: the second writes nothing", async () => {
    const taskId = await filed();
    const read = await writeIdOf(taskId);
    expect(await assignTask(envCtx(w.lead), { taskId, to: w.cat, expectedWriteId: read })).toEqual({ ok: true });
    expect(await assignTask(envCtx(w.lead), { taskId, to: w.cat2, expectedWriteId: read })).toEqual({ ok: false, reason: "changed" });
    expect(await readTask(db(), DEFAULT_TEST_TENANT_ID, taskId)).toMatchObject({ assigneeId: w.cat.userId });
    expect((await eventsOf(taskId)).map((e) => e.event)).toEqual(["filed", "assigned"]);
  });

  it("release returns the task to the backlog; withdraw closes it and needs a note", async () => {
    const taskId = await filed();
    await assignTask(envCtx(w.lead), { taskId, to: w.cat, expectedWriteId: await writeIdOf(taskId) });
    expect(await releaseTask(envCtx(w.cat2), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "not_allowed" });
    expect(await releaseTask(envCtx(w.cat), { taskId, note: "No puedo", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await readTask(db(), DEFAULT_TEST_TENANT_ID, taskId)).toMatchObject({ state: "backlog", assigneeId: null, assignedBy: null, assignedAt: null });
    expect((await eventsOf(taskId)).at(-1)).toMatchObject({ event: "released", namedUserId: w.cat.userId, note: "No puedo" });

    expect(await withdrawTask(envCtx(w.cat), { taskId, note: "x", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "not_allowed" });
    expect(await withdrawTask(envCtx(w.lead), { taskId, note: "  ", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "note_required" });
    expect(await withdrawTask(envCtx(w.lead), { taskId, note: "Ya no hace falta", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    const task = await readTask(db(), DEFAULT_TEST_TENANT_ID, taskId);
    expect(task).toMatchObject({ state: "withdrawn" });
    expect(task!.closedAt).not.toBeNull();
    expect((await eventsOf(taskId)).at(-1)).toMatchObject({ event: "withdrawn", note: "Ya no hace falta" });
    // A withdrawn task frees its subject for a new one.
    expect((await file()).ok).toBe(true);
  });

  it("a withdrawn task cannot be moved again", async () => {
    const taskId = await filed();
    await withdrawTask(envCtx(w.lead), { taskId, note: "Ya no", expectedWriteId: await writeIdOf(taskId) });
    expect(await assignTask(envCtx(w.lead), { taskId, to: w.cat, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "changed" });
  });

  it("withdraw composes the kind's onWithdraw statements in its batch", async () => {
    let called = 0;
    const kinds = buildRegistry([
      fixtureKind({
        async onWithdraw(_db, ctx) {
          called += 1;
          expect(ctx.journal).toMatchObject({ taskId: ctx.task.id, reviewedBy: null });
          return [];
        },
      }),
    ]);
    const out = await file(w.lead, {}, { kinds });
    if (!out.ok) throw new Error(out.reason);
    expect(await withdrawTask(envCtx(w.lead, { kinds }), { taskId: out.taskId, note: "Ya no", expectedWriteId: await writeIdOf(out.taskId) })).toEqual({ ok: true });
    expect(called).toBe(1);
  });

  it("readTask does not read a task of another tenant", async () => {
    const taskId = await filed();
    expect(await readTask(db(), "22222222-2222-4222-8222-222222222222", taskId)).toBeNull();
  });
});

// @version v0.10.0
