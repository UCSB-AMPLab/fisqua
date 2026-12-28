/**
 * Tests — capture QC as a kind of task: filing
 *
 * This suite delivers capture manifests over the link, as a Captua unit
 * does, and files their capture QC reviews (`fileQcTask`, `sweepQcTasks`
 * in `app/lib/capture/qc-tasks.server.ts`; the kind in
 * `app/lib/tasks/kinds/capture-qc.server.ts`). It pins:
 *
 *   - one review per delivery, filed by the program as "Fisqua (bot)"
 *     into the workspace's standing project for capture QC, «Captura:
 *     <workspace>», which the program's own user makes once, with no
 *     Lead; a second filing on the same delivery is refused, and the
 *     task covers the delivery and its volume;
 *   - first and retake reviews told apart, each with the openings it
 *     covers and how many are decided, drafts counted, and the advice
 *     line only on a first review whose set is not sent;
 *   - a retake's registration withdrawing the replaced delivery's
 *     unfinished review in its own batch;
 *   - nothing filed for a delivery with nothing to review (every
 *     opening decided, every opening carried over, a run on the volume),
 *     nor where the work system is off;
 *   - done meaning every opening decided, by a draft or in the set;
 *   - the sweep filing every delivery that never had a review, once.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { captureWorld, currentDelivery, deliver, manifest, rows, runOn, volume, writeSet, type CaptureWorld } from "../helpers/capture-world";
import { fileQcTask, sweepQcTasks } from "../../app/lib/capture/qc-tasks.server";
import { captureQcKind } from "../../app/lib/tasks/kinds/capture-qc.server";
import { PROGRAM_USER_ID } from "../../app/lib/program-user";
import { REPLACED_DELIVERY_NOTE } from "../../app/lib/capture/qc-task-close";

const A = "co-test-001";
const B = "co-test-002";
let world: CaptureWorld;
const db = () => drizzle(env.DB);

async function draft(deliveryId: string, recordId: number, decision = "approved") {
  await env.DB.prepare(
    "INSERT INTO capture_qc_drafts (tenant_id, delivery_id, captua_record_id, decision, decided_by, decided_by_name, decided_at) VALUES (?, ?, ?, ?, ?, 'Test Admin', ?)",
  )
    .bind(T, deliveryId, recordId, decision, world.admin.id, world.clock.now)
    .run();
}

async function taskOf(deliveryId: string) {
  return (await rows("SELECT * FROM tasks WHERE kind = 'capture.qc' AND subject_id = ?", deliveryId))[0];
}

beforeAll(applyMigrations);
beforeEach(async () => {
  world = await captureWorld([A, B]);
});

describe("filing a delivery's review", () => {
  it("files one review per delivery, in the capture project the program makes once", async () => {
    const { volumeId } = await deliver(world, manifest([volume(A)]));
    const deliveryId = await currentDelivery(volumeId);
    const out = await fileQcTask(db(), world.tenant, deliveryId, world.clock.now);
    expect(out.ok).toBe(true);
    const task = await taskOf(deliveryId);
    expect(task).toMatchObject({ subject_type: "delivery", state: "backlog", origin_kind: "program", origin_label: "Fisqua (bot)", origin_user_id: null });
    const [project] = await rows("SELECT * FROM projects WHERE id = ?", task.project_id);
    expect(project).toMatchObject({ name: `Captura: ${world.tenant.name}`, settings: '{"standing":"capture"}', created_by: PROGRAM_USER_ID });
    expect(await rows("SELECT * FROM project_members WHERE project_id = ?", project.id)).toEqual([]);
    expect(await rows("SELECT record_type, record_id, access FROM task_records WHERE task_id = ? ORDER BY record_type", task.id)).toEqual([
      { record_type: "capture-delivery", record_id: deliveryId, access: "work" },
      { record_type: "pipeline-volume", record_id: volumeId, access: "work" },
    ]);

    expect(await fileQcTask(db(), world.tenant, deliveryId, world.clock.now)).toMatchObject({ ok: false, reason: "subject_has_task" });

    const second = await deliver(world, manifest([volume(B)]));
    expect((await fileQcTask(db(), world.tenant, await currentDelivery(second.volumeId), world.clock.now)).ok).toBe(true);
    expect(await rows("SELECT id FROM projects WHERE settings = '{\"standing\":\"capture\"}'")).toHaveLength(1);
    expect((await taskOf(await currentDelivery(second.volumeId))).project_id).toBe(project.id);
  });

  it("tells a first review from a retake review, with the openings each covers and the advice line", async () => {
    const { volumeId } = await deliver(world, manifest([volume(A)]));
    const first = await currentDelivery(volumeId);
    await fileQcTask(db(), world.tenant, first, world.clock.now);
    const label = async (id: string) => (await captureQcKind.labelSubjects!(db(), T, [id])).get(id);
    expect(await label(first)).toMatchObject({ code: A, href: `/admin/capture/qc/${volumeId}`, capture: { pass: "first", decided: 0, total: 3 }, advice: true });
    await draft(first, 11);
    expect((await label(first))!.capture).toEqual({ pass: "first", decided: 1, total: 3 });

    // The set is sent: the advice drops.
    await writeSet(world, volumeId, [
      { captuaRecordId: 11, decision: "approved" },
      { captuaRecordId: 12, decision: "rejected", reason: "blur", side: "left" },
      { captuaRecordId: 14, decision: "approved" },
    ]);
    expect((await label(first))!.advice).toBe(false);

    // A retake: the replaced delivery's unfinished review is withdrawn in the registration batch.
    world.clock.now += 60_000;
    await deliver(world, manifest([volume(A, { retaken: true })]));
    const retake = await currentDelivery(volumeId);
    expect(retake).not.toBe(first);
    const old = await taskOf(first);
    expect(old.state).toBe("withdrawn");
    expect(await rows("SELECT event, actor_label, note FROM task_events WHERE task_id = ? AND event = 'withdrawn'", old.id)).toEqual([
      { event: "withdrawn", actor_label: "Fisqua (bot)", note: REPLACED_DELIVERY_NOTE },
    ]);

    expect((await fileQcTask(db(), world.tenant, retake, world.clock.now)).ok).toBe(true);
    expect(await label(retake)).toMatchObject({ capture: { pass: "retake", decided: 0, total: 1 }, advice: false });
    await draft(retake, 12);
    expect((await label(retake))!.capture).toEqual({ pass: "retake", decided: 1, total: 1 });
  });

  it("files nothing for a delivery with nothing to review, nor where the work system is off", async () => {
    const { volumeId } = await deliver(world, manifest([volume(A)]));
    const all = [
      { captuaRecordId: 11, decision: "approved" as const },
      { captuaRecordId: 12, decision: "approved" as const },
      { captuaRecordId: 14, decision: "approved" as const },
    ];
    await writeSet(world, volumeId, all);
    expect(await fileQcTask(db(), world.tenant, await currentDelivery(volumeId), world.clock.now)).toEqual({ ok: false, reason: "not_startable" });

    // A retake that changed nothing: every opening carried over.
    world.clock.now += 60_000;
    await deliver(world, manifest([volume(A)]));
    expect(await fileQcTask(db(), world.tenant, await currentDelivery(volumeId), world.clock.now)).toEqual({ ok: false, reason: "not_startable" });

    // A run on the volume.
    const other = await deliver(world, manifest([volume(B)]));
    await runOn(world, other.volumeId);
    expect(await fileQcTask(db(), world.tenant, await currentDelivery(other.volumeId), world.clock.now)).toEqual({ ok: false, reason: "not_startable" });

    await env.DB.prepare("UPDATE tenants SET crowdsourcing_enabled = 0 WHERE id = ?").bind(T).run();
    expect(await fileQcTask(db(), { ...world.tenant, workSystemEnabled: false }, await currentDelivery(other.volumeId), world.clock.now)).toEqual({ ok: false, reason: "kind_unavailable" });
    expect(await rows("SELECT id FROM tasks")).toEqual([]);
  });

  it("is done when every opening is decided, by a draft or in the set", async () => {
    const { volumeId } = await deliver(world, manifest([volume(A)]));
    const d = await currentDelivery(volumeId);
    const done = () => captureQcKind.isDone!(db(), world.tenant, { type: "delivery", id: d });
    expect(await done()).toBe(false);
    await writeSet(world, volumeId, [{ captuaRecordId: 11, decision: "approved" }]);
    await draft(d, 12);
    expect(await done()).toBe(false);
    await draft(d, 14, "excluded");
    expect(await done()).toBe(true);
  });

  it("sweeps up every delivery that never had a review, once", async () => {
    await deliver(world, manifest([volume(A)]));
    await deliver(world, manifest([volume(B)]));
    expect(await sweepQcTasks(db(), world.clock.now)).toEqual({ filed: 2, skipped: 0 });
    expect(await sweepQcTasks(db(), world.clock.now)).toEqual({ filed: 0, skipped: 0 });
    expect(await rows("SELECT id FROM tasks WHERE kind = 'capture.qc'")).toHaveLength(2);
  });
});

// @version v0.12.0
