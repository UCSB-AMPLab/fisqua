/**
 * Tests — description of an entry as a task
 *
 * This suite drives the description kind
 * (`app/lib/tasks/kinds/description.server.ts`) through the envelope
 * against workerd's D1: filed and assigned, submitted, then approved
 * or sent back, with a Cataloguer doing the work and with a Reviewer,
 * whose own work goes in without review. It pins that the entry moves
 * with the task and each move writes its `description_status_changed`
 * row, that an entry missing a required field is not done, and that
 * the task covers the entry for work and its volume for reading.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { seedEntry, seedVolume } from "../helpers/project-volumes";
import { envCtx, seedTaskWorld, writeIdOf, type TaskWorld } from "../helpers/task-envelope";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { approveTask, fileTask, readTask, sendBackTask, submitTask } from "../../app/lib/tasks/envelope.server";
import type { TaskActor } from "../../app/lib/tasks/contract";

const ctx = (a: TaskActor | null) => envCtx(a, { kinds: TASK_KINDS });
const statusOf = async (id: string) =>
  (await env.DB.prepare("SELECT description_status AS s FROM entries WHERE id = ?").bind(id).first<{ s: string }>())!.s;
const activity = async (entryId: string) =>
  (
    await env.DB.prepare("SELECT user_id, detail FROM activity_log WHERE event = 'description_status_changed' ORDER BY created_at, rowid").all<{ user_id: string; detail: string }>()
  ).results
    .map((r) => ({ userId: r.user_id, ...JSON.parse(r.detail) }))
    .filter((r) => r.entryId === entryId);

async function describe_(entryId: string) {
  await env.DB.prepare(
    "UPDATE entries SET title = 'Venta de tierras', resource_type = 'texto', date_expression = '1712', scope_content = 'Venta', language = 'spa', extent = '2 folios' WHERE id = ?",
  )
    .bind(entryId)
    .run();
}

describe("description as a task", () => {
  let w: TaskWorld;
  let volumeId: string;
  let entryId: string;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
    volumeId = await seedVolume({ projectId: w.projectId, descriptionId: w.volDesc, status: "approved", referenceCode: "co-test-2" });
    entryId = await seedEntry(volumeId, 0, "unassigned");
  });

  async function given(doer: TaskActor): Promise<string> {
    const out = await fileTask(ctx(w.lead), {
      kind: "cataloguing.description",
      projectId: w.projectId,
      subject: { type: "entry", id: entryId },
      origin: { kind: "person" },
      assignTo: doer,
    });
    if (!out.ok) throw new Error(out.reason);
    return out.taskId;
  }
  const submit = async (doer: TaskActor, taskId: string) => submitTask(ctx(doer), { taskId, expectedWriteId: await writeIdOf(taskId) });

  it("covers the entry for work and its volume for reading", async () => {
    const taskId = await given(w.cat);
    const records = await env.DB.prepare("SELECT record_type, record_id, access FROM task_records WHERE task_id = ? ORDER BY record_type").bind(taskId).all();
    expect(records.results).toEqual([
      { record_type: "entry", record_id: entryId, access: "work" },
      { record_type: "volume", record_id: volumeId, access: "read" },
    ]);
    expect(await readTask(ctx(null).db, DEFAULT_TEST_TENANT_ID, taskId)).toMatchObject({ volumeDescriptionId: w.volDesc });
  });

  it("is not done while a required field is empty", async () => {
    const taskId = await given(w.cat);
    expect(await submit(w.cat, taskId)).toEqual({ ok: false, reason: "not_done" });
    await describe_(entryId);
    expect(await submit(w.cat, taskId)).toEqual({ ok: true });
  });

  it("a Cataloguer's submission describes the entry; approval approves it", async () => {
    const taskId = await given(w.cat);
    await env.DB.prepare("UPDATE entries SET description_status = 'in_progress' WHERE id = ?").bind(entryId).run();
    await describe_(entryId);
    await submit(w.cat, taskId);
    expect(await statusOf(entryId)).toBe("described");
    expect(await approveTask(ctx(w.rev), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await statusOf(entryId)).toBe("approved");
    expect(await activity(entryId)).toEqual([
      { userId: w.cat.userId, entryId, from: "in_progress", to: "described" },
      { userId: w.rev.userId, entryId, from: "described", to: "approved" },
    ]);
  });

  it("a send-back returns the entry to in progress", async () => {
    const taskId = await given(w.cat);
    await describe_(entryId);
    await submit(w.cat, taskId);
    expect(await sendBackTask(ctx(w.rev), { taskId, note: "Revisa la fecha", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await statusOf(entryId)).toBe("in_progress");
    expect((await readTask(ctx(null).db, DEFAULT_TEST_TENANT_ID, taskId))!.state).toBe("sent_back");
  });

  it("a Reviewer's own submission approves the entry at once", async () => {
    const taskId = await given(w.rev);
    await describe_(entryId);
    expect(await submit(w.rev, taskId)).toEqual({ ok: true });
    expect(await statusOf(entryId)).toBe("approved");
    expect(await readTask(ctx(null).db, DEFAULT_TEST_TENANT_ID, taskId)).toMatchObject({ state: "done", reviewRequired: false });
    expect((await activity(entryId)).map((r) => `${r.from}>${r.to}`)).toEqual(["unassigned>described", "described>approved"]);
  });

  it("labels the card with the entry's title and links to the editor", async () => {
    const taskId = await given(w.cat);
    const kind = TASK_KINDS.get("cataloguing.description")!;
    let facts = (await kind.readSubject(ctx(null).db, ctx(null).tenant, { type: "entry", id: entryId }))!;
    expect(facts.label).toBe("co-test-2 #1");
    await describe_(entryId);
    facts = (await kind.readSubject(ctx(null).db, ctx(null).tenant, { type: "entry", id: entryId }))!;
    expect(facts.label).toBe("Venta de tierras");
    const task = (await readTask(ctx(null).db, DEFAULT_TEST_TENANT_ID, taskId))!;
    expect(kind.card(facts, task).href).toBe(`/projects/${w.projectId}/describe/${entryId}`);
  });
});

// @version v0.12.0
