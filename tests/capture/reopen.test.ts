/**
 * Tests — reopening a published volume for a retake
 *
 * This suite drives a volume that has been handed over, processed and
 * published, and pins what reopening it changes: a newer manifest is
 * refused 409 `run-started` while the volume is published, accepted once
 * it is reopened, and refused again after a run created later; the
 * status call answers `retakes_requested` for a reopened volume with a
 * rejection, or with a missing opening asked for, and `published` again
 * once the reopening is undone; capture QC holds the reopened volume
 * from dispatch until its new handover is approved; and the undo does
 * nothing once a delivery has been registered, a run created, or another
 * request of the volume sent, or while an opening is rejected.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { captureWorld, currentDelivery, deliver, manifest, publish, rows, runOn, status, volume, writeSet, type CaptureWorld } from "../helpers/capture-world";
import { insertRow } from "../helpers/media-pipeline";
import { reopenStatements, undoReopenStatements } from "../../app/lib/capture/reopen.server";
import { readCaptureQcPending } from "../../app/lib/capture/hold.server";

const REF = "co-test-001";
const db = () => drizzle(env.DB);
const batch = (s: unknown[]) => db().batch(s as any);

let world: CaptureWorld;
let volumeId: string;

/** Hands the volume over, approves it, runs it and marks it published. */
async function publishedVolume(): Promise<void> {
  volumeId = (await deliver(world, manifest([volume(REF, { noRejected: true })]))).volumeId;
  await writeSet(world, volumeId, [11, 12, 14].map((id) => ({ captuaRecordId: id, decision: "approved" as const })));
  await publish(world, volumeId);
  world.clock.now += 1000;
}
const reopen = () => batch(reopenStatements(db(), { tenantId: T, volumeId, now: world.clock.now }));
const undo = () => batch(undoReopenStatements(db(), { tenantId: T, volumeId }));
const stored = async () => (await rows("SELECT state, reopened_at FROM pipeline_volumes WHERE id = ?", volumeId))[0];
const retaken = () => deliver(world, manifest([volume(REF, { noRejected: true, retaken: true })]));

/** A cataloguing volume of the same description, with one sent request on it. */
async function sentRequest(id: string, deliveryId: string | null): Promise<void> {
  const [{ description_id: descriptionId }] = await rows("SELECT description_id FROM pipeline_volumes WHERE id = ?", volumeId);
  await insertRow("projects", { id: "p-1", tenant_id: T, name: "P", created_by: world.admin.id, created_at: 1, updated_at: 1 });
  await insertRow("volumes", {
    id: "v-1", tenant_id: T, project_id: "p-1", name: "V", reference_code: REF, manifest_url: "https://m.example/x", page_count: 1,
    description_id: descriptionId, created_at: 1, updated_at: 1,
  });
  await insertRow("volume_pages", { id: "pg-1", tenant_id: T, volume_id: "v-1", position: 1, image_url: "https://i.example/1", width: 1, height: 1, created_at: 1 });
  await insertRow("retake_requests", {
    id, tenant_id: T, volume_id: "v-1", page_id: "pg-1", problem: "blur", requested_by: world.admin.id, requested_at: 1, stage: "sent", sent_at: 1, sent_delivery_id: deliveryId,
  });
}

beforeAll(async () => {
  await applyMigrations();
});
beforeEach(async () => {
  world = await captureWorld([REF]);
  await publishedVolume();
});

describe("reopening a published volume", () => {
  it("reopens a prepared volume, and gives it back its state and the reopening it had", async () => {
    await reopen();
    const first = world.clock.now;
    world.clock.now += 1000;
    await runOn(world, volumeId);
    await env.DB.prepare("UPDATE pipeline_volumes SET state = 'prepared', held_by_run_id = NULL WHERE id = ?").bind(volumeId).run();
    world.clock.now += 1000;
    await reopen();
    expect(await stored()).toEqual({ state: "received", reopened_at: world.clock.now });
    await undo();
    expect(await stored()).toEqual({ state: "prepared", reopened_at: first });
    await env.DB.prepare("UPDATE pipeline_volumes SET state = 'ready' WHERE id = ?").bind(volumeId).run();
    await reopen();
    expect(await stored()).toEqual({ state: "ready", reopened_at: first });
  });

  it("refuses a newer manifest until it is reopened, and again after a later run", async () => {
    await expect(retaken()).rejects.toThrow(/409.*run-started/s);
    await reopen();
    expect(await stored()).toEqual({ state: "received", reopened_at: world.clock.now });
    world.clock.now += 1000;
    const first = await currentDelivery(volumeId);
    await retaken();
    expect(await currentDelivery(volumeId)).not.toBe(first);

    world.clock.now += 1000;
    await runOn(world, volumeId);
    await env.DB.prepare("UPDATE pipeline_volumes SET held_by_run_id = NULL WHERE id = ?").bind(volumeId).run();
    await expect(retaken()).rejects.toThrow(/409.*run-started/s);
  });

  it("changes nothing on a volume already reopened", async () => {
    await reopen();
    const before = await stored();
    world.clock.now += 1000;
    await reopen();
    expect(await stored()).toEqual(before);
  });

  it("answers retakes_requested for a reopened volume with a rejection, which the undo leaves open until it is taken back", async () => {
    expect((await status(world, REF)).state).toBe("published");
    await reopen();
    await writeSet(world, volumeId, [{ captuaRecordId: 12, decision: "rejected", reason: "blur", side: "left" }]);
    expect((await status(world, REF)).state).toBe("retakes_requested");
    await undo();
    expect((await stored()).state).toBe("received");
    await writeSet(world, volumeId, [{ captuaRecordId: 12, decision: "approved" }]);
    await undo();
    expect(await stored()).toEqual({ state: "published", reopened_at: null });
    expect((await status(world, REF)).state).toBe("published");
  });

  it("answers retakes_requested for a reopened volume that waits for a missing opening", async () => {
    await reopen();
    expect((await status(world, REF)).state).toBe("approved");
    await insertRow("capture_qc_requests", {
      tenant_id: T, id: crypto.randomUUID(), delivery_id: await currentDelivery(volumeId), kind: "missing_opening", after_record_id: 11, note: "n",
      requested_by: world.admin.id, requested_by_name: "A", requested_at: 1, sent_at: 1,
    });
    expect((await status(world, REF)).state).toBe("retakes_requested");
  });

  it("is held from dispatch until its new handover is approved", async () => {
    await reopen();
    await writeSet(world, volumeId, [{ captuaRecordId: 12, decision: "rejected", reason: "blur", side: "left" }]);
    expect(await readCaptureQcPending(db(), T, [volumeId])).toEqual([volumeId]);
    world.clock.now += 1000;
    await retaken();
    expect(await readCaptureQcPending(db(), T, [volumeId])).toEqual([volumeId]);
    // The other openings' approvals came over; only the retaken one is decided here.
    await writeSet(world, volumeId, [{ captuaRecordId: 12, decision: "approved" }]);
    expect(await readCaptureQcPending(db(), T, [volumeId])).toEqual([]);
  });
});

describe("undoing it", () => {
  beforeEach(reopen);

  it("does nothing once a delivery has been registered", async () => {
    world.clock.now += 1000;
    await retaken();
    await undo();
    expect((await stored()).state).toBe("received");
  });

  it("does nothing once a run has been created", async () => {
    world.clock.now += 1000;
    await runOn(world, volumeId);
    await undo();
    expect((await stored()).state).toBe("received");
  });

  it("does nothing while another request of the volume is sent", async () => {
    await sentRequest("q-1", await currentDelivery(volumeId));
    await undo();
    expect((await stored()).state).toBe("received");
    // Withdrawn after the unit read it, it stays at stage `sent`: the unit may still answer it.
    await env.DB.prepare("UPDATE retake_requests SET state = 'withdrawn', closed_at = 2 WHERE id = 'q-1'").run();
    await undo();
    expect((await stored()).state).toBe("received");
    // Taken back before the unit read it, it does not.
    await env.DB.prepare("UPDATE retake_requests SET stage = 'waiting', sent_at = NULL, sent_delivery_id = NULL WHERE id = 'q-1'").run();
    await undo();
    expect((await stored()).state).toBe("published");
  });

  it("does not wait for a request sent on an earlier delivery and never answered", async () => {
    await sentRequest("q-1", null);
    await undo();
    expect((await stored()).state).toBe("published");
  });
});

// @version v0.12.0
