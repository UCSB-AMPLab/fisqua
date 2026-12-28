/**
 * Tests — segmentation of a volume as a task
 *
 * This suite drives the segmentation kind
 * (`app/lib/tasks/kinds/segmentation.server.ts`) through the envelope
 * against workerd's D1: filed and assigned, submitted, then approved
 * or sent back, with a Cataloguer doing the work and with a Reviewer,
 * whose own work goes in without review. It pins that the volume moves
 * with the task and each move writes its `status_changed` row, that a
 * volume with no entries or not yet in progress is not done, and that
 * a volume has one open segmentation task at a time.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase } from "../helpers/db";
import { seedEntry, seedVolume } from "../helpers/project-volumes";
import { envCtx, seedTaskWorld, writeIdOf, eventsOf, type TaskWorld } from "../helpers/task-envelope";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { approveTask, fileTask, readTask, sendBackTask, submitTask } from "../../app/lib/tasks/envelope.server";
import type { TaskActor } from "../../app/lib/tasks/contract";
import { DEFAULT_TEST_TENANT_ID } from "../helpers/db";

const ctx = (a: TaskActor | null) => envCtx(a, { kinds: TASK_KINDS });
const statusOf = async (id: string) => (await env.DB.prepare("SELECT status FROM volumes WHERE id = ?").bind(id).first<{ status: string }>())!.status;
const activity = async (volumeId: string) =>
  (
    await env.DB.prepare("SELECT user_id, event, detail FROM activity_log WHERE volume_id = ? ORDER BY created_at, rowid").bind(volumeId).all<{ user_id: string; event: string; detail: string }>()
  ).results.map((r) => ({ userId: r.user_id, event: r.event, ...JSON.parse(r.detail) }));

describe("segmentation as a task", () => {
  let w: TaskWorld;
  let volumeId: string;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
    volumeId = await seedVolume({ projectId: w.projectId, descriptionId: w.volDesc, referenceCode: "co-test-1" });
  });

  async function given(doer: TaskActor): Promise<string> {
    const out = await fileTask(ctx(w.lead), {
      kind: "cataloguing.segmentation",
      projectId: w.projectId,
      subject: { type: "volume", id: volumeId },
      origin: { kind: "person" },
      assignTo: doer,
    });
    if (!out.ok) throw new Error(out.reason);
    return out.taskId;
  }
  const segment = async () => {
    await env.DB.prepare("UPDATE volumes SET status = 'in_progress' WHERE id = ?").bind(volumeId).run();
    await seedEntry(volumeId, 0, "unassigned");
  };
  const submit = async (doer: TaskActor, taskId: string) => submitTask(ctx(doer), { taskId, expectedWriteId: await writeIdOf(taskId) });

  it("files the task on the volume, covering it with work access", async () => {
    const taskId = await given(w.cat);
    const task = await readTask(ctx(null).db, DEFAULT_TEST_TENANT_ID, taskId);
    expect(task).toMatchObject({ kind: "cataloguing.segmentation", subjectType: "volume", subjectId: volumeId, volumeDescriptionId: w.volDesc, state: "assigned", assigneeId: w.cat.userId });
    const records = await env.DB.prepare("SELECT record_type, access FROM task_records WHERE task_id = ?").bind(taskId).all();
    expect(records.results).toEqual([{ record_type: "volume", access: "work" }]);
  });

  it("a volume has one open segmentation task", async () => {
    await given(w.cat);
    const again = await fileTask(ctx(w.lead), { kind: "cataloguing.segmentation", projectId: w.projectId, subject: { type: "volume", id: volumeId }, origin: { kind: "person" } });
    expect(again).toEqual({ ok: false, reason: "subject_has_task" });
  });

  it("is not done until the volume is in progress with an entry", async () => {
    const taskId = await given(w.cat);
    expect(await submit(w.cat, taskId)).toEqual({ ok: false, reason: "not_done" });
    await env.DB.prepare("UPDATE volumes SET status = 'in_progress' WHERE id = ?").bind(volumeId).run();
    expect(await submit(w.cat, taskId)).toEqual({ ok: false, reason: "not_done" });
    await seedEntry(volumeId, 0, "unassigned");
    expect(await submit(w.cat, taskId)).toEqual({ ok: true });
  });

  it("a Cataloguer's submission puts the volume in segmented; approval approves it", async () => {
    const taskId = await given(w.cat);
    await segment();
    expect(await submit(w.cat, taskId)).toEqual({ ok: true });
    expect(await statusOf(volumeId)).toBe("segmented");
    expect((await readTask(ctx(null).db, DEFAULT_TEST_TENANT_ID, taskId))!.state).toBe("in_review");

    expect(await approveTask(ctx(w.rev), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await statusOf(volumeId)).toBe("approved");
    expect(await activity(volumeId)).toEqual([
      { userId: w.cat.userId, event: "status_changed", from: "in_progress", to: "segmented", comment: null },
      { userId: w.rev.userId, event: "status_changed", from: "segmented", to: "approved", comment: null },
    ]);
  });

  it("a send-back returns the volume to in progress with the note", async () => {
    const taskId = await given(w.cat);
    await segment();
    await submit(w.cat, taskId);
    expect(await sendBackTask(ctx(w.rev), { taskId, note: "Faltan dos documentos", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await statusOf(volumeId)).toBe("in_progress");
    expect((await readTask(ctx(null).db, DEFAULT_TEST_TENANT_ID, taskId))!.state).toBe("sent_back");
    expect((await activity(volumeId)).at(-1)).toEqual({ userId: w.rev.userId, event: "status_changed", from: "segmented", to: "in_progress", comment: "Faltan dos documentos" });
    expect((await eventsOf(taskId)).at(-1)).toMatchObject({ event: "sent_back", note: "Faltan dos documentos" });
    // The doer resubmits the same task.
    expect(await submit(w.cat, taskId)).toEqual({ ok: true });
    expect(await statusOf(volumeId)).toBe("segmented");
  });

  it("a Reviewer's own submission approves the volume at once, with no review", async () => {
    const taskId = await given(w.rev);
    await segment();
    expect(await submit(w.rev, taskId)).toEqual({ ok: true });
    expect(await statusOf(volumeId)).toBe("approved");
    expect(await readTask(ctx(null).db, DEFAULT_TEST_TENANT_ID, taskId)).toMatchObject({ state: "done", reviewRequired: false });
    expect((await activity(volumeId)).map((r) => `${r.from}>${r.to}`)).toEqual(["in_progress>segmented", "segmented>approved"]);
    const review = await env.DB.prepare("SELECT COUNT(*) AS n FROM notification_outbox WHERE task_id = ? AND kind = 'task_in_review'").bind(taskId).first<{ n: number }>();
    expect(review!.n).toBe(0);
  });

  it("the card links to the viewer", async () => {
    const taskId = await given(w.cat);
    const task = (await readTask(ctx(null).db, DEFAULT_TEST_TENANT_ID, taskId))!;
    const kind = TASK_KINDS.get("cataloguing.segmentation")!;
    const facts = (await kind.readSubject(ctx(null).db, ctx(null).tenant, { type: "volume", id: volumeId }))!;
    expect(facts.label).toContain("co-test-1");
    expect(kind.card(facts, task).href).toBe(`/projects/${w.projectId}/volumes/${volumeId}`);
  });
});

// @version v0.12.0
