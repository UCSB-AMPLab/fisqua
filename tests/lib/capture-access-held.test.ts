/**
 * Tests — access asked again as capture QC is written
 *
 * This suite takes access away between the check of a capture QC write
 * and its batch (`racingDb`), or between the reads of the review tiles.
 * It pins that the decisions of a steward or of someone on a staff grant
 * are refused `access_changed` with nothing written once their place in
 * the federation is gone, and so are the drafts of someone who has the
 * review; that giving a review to someone else, sending
 * it back and approving it are refused the same way; and that a
 * missing-opening request is neither saved again after its removal nor
 * left out unsaid when another took its id.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations } from "../helpers/db";
import { createGrantUser } from "../helpers/auth";
import { captureWorld, currentDelivery, deliver, HOST, manifest, rows, volume, writeSet, type CaptureWorld } from "../helpers/capture-world";
import { racingDb } from "../helpers/racing-d1";
import { recordDecisionsAction } from "../../app/lib/capture/qc.server";
import { recordDraftsAction } from "../../app/lib/capture/qc-drafts.server";
import { moveQcTaskAction } from "../../app/lib/capture/qc-task-moves.server";
import { assignQcReviewAction, fileQcTask } from "../../app/lib/capture/qc-tasks.server";
import type { User } from "../../app/context";

const A = "co-test-001";
let world: CaptureWorld;
let volumeId: string;
let deliveryId: string;

const run = (sql: string, ...args: unknown[]) => env.DB.prepare(sql).bind(...args).run();
const deps = (DB: D1Database) => ({ db: drizzle(DB), now: () => world.clock.now, newId: () => crypto.randomUUID() });
const post = (path: string, body: unknown) => new Request(`${HOST}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
async function answer(p: Promise<Response>) {
  const res = await p.catch((e: unknown) => {
    if (e instanceof Response) return e;
    throw e;
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
const decide = (user: User, body: Record<string, unknown>, DB: D1Database = env.DB) =>
  answer(recordDecisionsAction(deps(DB), post(`/admin/capture/volumes/${volumeId}/decisions`, { manifestId: deliveryId, records: [], ...body }), volumeId, world.tenant, user));
const drafts = (user: User, body: Record<string, unknown>, DB: D1Database = env.DB) =>
  answer(recordDraftsAction(deps(DB), post(`/admin/capture/volumes/${volumeId}/drafts`, { manifestId: deliveryId, records: [], ...body }), volumeId, world.tenant, user, async () => false));
const task = async () => (await rows("SELECT * FROM tasks WHERE subject_id = ?", deliveryId))[0] as Record<string, any>;

beforeAll(applyMigrations);
beforeEach(async () => {
  world = await captureWorld([A]);
  ({ volumeId } = await deliver(world, manifest([volume(A)], "1.9")));
  deliveryId = await currentDelivery(volumeId);
});

const APPROVE_11 = { records: [{ captuaRecordId: 11, decision: "approved" }] };

describe("the decisions of someone from another workspace of the federation", () => {
  for (const role of ["steward", "staff"] as const) {
    it(`are saved for ${role}, and refused with nothing written once the membership ends before the write`, async () => {
      const user = await createGrantUser(role);
      expect((await decide(user, APPROVE_11)).status).toBe(200);
      const before = await rows("SELECT revision FROM capture_qc_sets");
      const ended = racingDb(async () => void (await run("DELETE FROM federation_memberships WHERE user_id = ?", user.id)));
      expect(await decide(user, { records: [{ captuaRecordId: 14, decision: "excluded" }] }, ended)).toEqual({ status: 403, json: { error: "access_changed" } });
      expect(await rows("SELECT revision FROM capture_qc_sets")).toEqual(before);
      expect(await rows("SELECT captua_record_id FROM capture_qc_decisions")).toEqual([{ captua_record_id: 11 }]);
    });
  }
});

describe("the moves of a review", () => {
  let doer: User;
  let volunteer: User;
  beforeEach(async () => {
    await run("UPDATE tenants SET volunteers_enabled = 1 WHERE id = ?", world.tenant.id);
    world.tenant = { ...world.tenant, volunteersEnabled: true };
    expect((await fileQcTask(drizzle(env.DB), world.tenant, deliveryId, world.clock.now)).ok).toBe(true);
    doer = await world.person({ name: "Test Doer" });
    volunteer = await world.person({ name: "Test Volunteer", standing: "volunteer" });
    await run("UPDATE tasks SET state = 'assigned', assignee_id = ?, assigned_by = ?, assigned_at = 1 WHERE subject_id = ?", doer.id, world.admin.id, deliveryId);
  });

  it("gives it to no one whose standing ended, and takes no order from someone no longer an admin", async () => {
    const before = await task();
    const give = (DB: D1Database) =>
      answer(assignQcReviewAction(drizzle(DB), post(`/admin/capture/volumes/${volumeId}/assign`, { reviewerId: volunteer.id }), volumeId, world.tenant, world.admin, world.clock.now));
    const out = await give(racingDb(async () => void (await run("DELETE FROM workspace_standings WHERE user_id = ?", volunteer.id))));
    expect(out).toEqual({ status: 409, json: { error: "person_access_changed" } });
    await run("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, 'volunteer', 1)", world.tenant.id, volunteer.id);
    expect(await give(racingDb(async () => void (await run("UPDATE users SET is_admin = 0 WHERE id = ?", world.admin.id))))).toEqual({ status: 403, json: { error: "access_changed" } });
    expect(await task()).toEqual(before);
  });

  for (const intent of ["approve", "send_back"] as const) {
    it(`does not ${intent} it for a volunteer once the workspace takes none`, async () => {
      await run("UPDATE tasks SET state = 'in_review', review_required = 1, reviewer_id = ?, write_id = 'w-1' WHERE subject_id = ?", volunteer.id, deliveryId);
      await writeSet(world, volumeId, [
        { captuaRecordId: 11, decision: "approved" },
        { captuaRecordId: 12, decision: "approved" },
        { captuaRecordId: 14, decision: "excluded" },
      ] as any);
      const before = await task();
      const off = racingDb(async () => void (await run("UPDATE tenants SET volunteers_enabled = 0 WHERE id = ?", world.tenant.id)));
      const out = await answer(moveQcTaskAction(drizzle(off), post(`/admin/capture/volumes/${volumeId}/qc-task`, { intent, writeId: "w-1", note: "Again" }), volumeId, world.tenant, volunteer, world.clock.now));
      expect(out).toMatchObject({ status: 403, json: { ok: false, reason: "access_changed" } });
      expect(await task()).toEqual(before);
    });
  }

  it("saves neither a draft nor a decision of someone who has the review once their place in the federation ended", async () => {
    // A grant with no standing of its own has the federation's default.
    const staff: User = { ...(await createGrantUser("staff")), standing: "cataloguer" };
    await run("UPDATE tasks SET assignee_id = ? WHERE subject_id = ?", staff.id, deliveryId);
    const ended = () => racingDb(async () => void (await run("DELETE FROM federation_memberships WHERE user_id = ?", staff.id)));
    expect(await drafts(staff, APPROVE_11, ended())).toEqual({ status: 403, json: { error: "access_changed" } });
    expect(await rows("SELECT * FROM capture_qc_drafts")).toEqual([]);
    await run("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) SELECT 'fm-again', ?, federation_id, 'staff', 1 FROM tenants WHERE id = ?", staff.id, world.tenant.id);
    expect((await drafts(staff, APPROVE_11)).status).toBe(200);
    // Decisions are taken while nobody holds the review; its named reviewer is one of its people.
    await run("UPDATE tasks SET state = 'backlog', assignee_id = NULL, assigned_by = NULL, assigned_at = NULL, reviewer_id = ? WHERE subject_id = ?", staff.id, deliveryId);
    expect(await decide(staff, APPROVE_11, ended())).toEqual({ status: 403, json: { error: "access_changed" } });
    expect(await rows("SELECT * FROM capture_qc_decisions")).toEqual([]);
  });

  it("does not save again a request the doer removed, however late it is sent, until the review ends", async () => {
    const request = { id: "req-viewer-0101", afterRecordId: 14, count: 2, note: "Two leaves after f. 6 were skipped" };
    expect((await drafts(doer, { requests: [request] })).status).toBe(200);
    expect((await drafts(doer, { clearRequests: [request.id] })).status).toBe(200);
    expect((await drafts(doer, { requests: [request] })).status).toBe(200);
    expect(await rows("SELECT id FROM capture_qc_requests")).toEqual([]);
    // Removed before it was ever saved: the write that asks for it is still on its way.
    const late = { ...request, id: "req-viewer-0102" };
    expect((await drafts(doer, { clearRequests: [late.id] })).status).toBe(200);
    expect((await drafts(doer, { requests: [late, { ...request, id: "req-viewer-0103" }] })).status).toBe(200);
    expect(await rows("SELECT id FROM capture_qc_requests")).toEqual([{ id: "req-viewer-0103" }]);
  });

  it("refuses a draft request whose id another took in the meantime, unless it is the same request", async () => {
    const request = { id: "req-viewer-0104", afterRecordId: 14, count: 2, note: "Two leaves were skipped" };
    const first = (over: object) => racingDb(async () => void (await drafts(doer, { requests: [{ ...request, ...over }] })));
    expect(await drafts(doer, { ...APPROVE_11, requests: [request] }, first({ count: 3 }))).toEqual({ status: 409, json: { error: "request_id_conflict", request_ids: [request.id] } });
    expect(await rows("SELECT count FROM capture_qc_requests")).toEqual([{ count: 3 }]);
    expect(await rows("SELECT * FROM capture_qc_drafts")).toEqual([]);
    const same = { ...request, id: "req-viewer-0105" };
    expect((await drafts(doer, { requests: [same] }, racingDb(async () => void (await drafts(doer, { requests: [same] }))))).status).toBe(200);
  });
});

it("refuses a request sent with decisions whose id another took in the meantime, writing nothing", async () => {
  await writeSet(world, volumeId, [{ captuaRecordId: 11, decision: "approved" }]);
  const request = { id: "req-viewer-0106", afterRecordId: 14, count: 2, note: "Two leaves were skipped" };
  const first = racingDb(async () => void (await decide(world.admin, { requests: [{ ...request, note: "One leaf was skipped" }] })));
  expect(await decide(world.admin, { records: [{ captuaRecordId: 14, decision: "excluded" }], requests: [request] }, first)).toEqual({ status: 409, json: { error: "request_id_conflict", request_ids: [request.id] } });
  expect(await rows("SELECT note FROM capture_qc_requests")).toEqual([{ note: "One leaf was skipped" }]);
  expect(await rows("SELECT captua_record_id FROM capture_qc_decisions")).toEqual([{ captua_record_id: 11 }]);
});

// @version v0.12.0
