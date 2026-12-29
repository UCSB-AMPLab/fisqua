/**
 * Tests — capture QC drafts and the send to the scanner
 *
 * This suite works a capture QC review the way the viewer does: the
 * doer's decisions go to the drafts route (`recordDraftsAction`), the
 * moves to the review's route (`moveQcTaskAction`), and the signed-in
 * decisions route (`recordDecisionsAction`) is tried while the review
 * holds the delivery. It pins:
 *
 *   - drafts never reach the unit: `/status` and `/decisions` read the
 *     set alone, and the doer's first draft starts the review, the
 *     answer carrying the write id the start gave the task, which every
 *     move here uses as the viewer does;
 *   - only the review's doer writes drafts (a bare 403 for anyone else,
 *     `no_review` with no review);
 *   - the decisions route refuses while a review holds the delivery
 *     (`review_in_progress`, naming the task), also when the review
 *     starts between the route's check and its batch, and refuses an
 *     admin whose flag was taken away in between;
 *   - Send to the scanner needs every opening decided; it turns the
 *     drafts into the set in one batch, each decision keeping who made
 *     it, with the sender's audit row, and deletes the drafts;
 *   - the send removes the earlier decision kept for an opening it
 *     decides, and no other;
 *   - a run started since the drafts were written refuses the send
 *     (`run_started`) and leaves the drafts;
 *   - a draft cleared after the send read the drafts refuses it
 *     (`drafts_changed`), keeping the drafts and writing no audit row,
 *     and the audit row of a send counts what the set received;
 *   - drafts whose notes pass the set's cap refuse the send (`too_large`)
 *     and stay;
 *   - for a volunteer doer, turning the workspace's volunteers switch off
 *     refuses a draft write already under way (403, nothing written) and
 *     the send, keeping the drafts.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, SECOND_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeUserContext } from "../helpers/context";
import { captureWorld, currentDelivery, decisionsAnswer, deliver, HOST, manifest, rows, runOn, status, volume, writeSet, type CaptureWorld } from "../helpers/capture-world";
import { captureQcKind } from "../../app/lib/tasks/kinds/capture-qc.server";
import { fileQcTask } from "../../app/lib/capture/qc-tasks.server";
import { recordDraftsAction } from "../../app/lib/capture/qc-drafts.server";
import { moveQcTaskAction } from "../../app/lib/capture/qc-task-moves.server";
import { recordDecisionsAction } from "../../app/lib/capture/qc.server";
import type { User } from "../../app/context";
import { racingDb } from "../helpers/racing-d1";

const A = "co-test-001";
let world: CaptureWorld;
let volumeId: string;
let deliveryId: string;
let doer: User;
const db = () => drizzle(env.DB);
const deps = () => ({ db: db(), now: () => world.clock.now, newId: () => crypto.randomUUID() });

const post = (path: string, body: unknown) =>
  new Request(`${HOST}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/** The review's write id as the drafts route last answered it, as the viewer keeps it. */
let viewerWriteId: string | null = null;

async function drafts(user: User, records: unknown[]) {
  try {
    const res = await recordDraftsAction(deps(), post(`/admin/capture/volumes/${volumeId}/drafts`, { manifestId: deliveryId, records }), volumeId, world.tenant, user, async () => {
      await env.DB.prepare("UPDATE tasks SET state = 'in_progress', write_id = ? WHERE subject_id = ?").bind(crypto.randomUUID(), deliveryId).run();
      return true;
    });
    const json = (await res.json()) as any;
    if (json?.task?.writeId) viewerWriteId = json.task.writeId;
    return { status: res.status, json };
  } catch (thrown) {
    if (thrown instanceof Response) return { status: thrown.status, json: null };
    throw thrown;
  }
}

async function move(user: User, intent: string, note?: string) {
  const res = await moveQcTaskAction(db(), post(`/admin/capture/volumes/${volumeId}/qc-task`, { intent, writeId: viewerWriteId, note }), volumeId, world.tenant, user, world.clock.now);
  return { status: res.status, json: (await res.json()) as any };
}

const ALL = [
  { captuaRecordId: 11, decision: "approved" },
  { captuaRecordId: 12, decision: "rejected", reason: "blur", side: "left" },
  { captuaRecordId: 14, decision: "excluded" },
];

beforeAll(applyMigrations);
beforeEach(async () => {
  viewerWriteId = null;
  world = await captureWorld([A]);
  ({ volumeId } = await deliver(world, manifest([volume(A)])));
  deliveryId = await currentDelivery(volumeId);
  expect((await fileQcTask(db(), world.tenant, deliveryId, world.clock.now)).ok).toBe(true);
  doer = await world.person({ name: "Test Doer", standing: "cataloguer" });
  await env.DB.prepare("UPDATE tasks SET state = 'assigned', assignee_id = ?, assigned_by = ?, assigned_at = 1 WHERE subject_id = ?")
    .bind(doer.id, world.admin.id, deliveryId)
    .run();
});

describe("drafts during a review", () => {
  it("keeps drafts from the unit and starts the review", async () => {
    const before = await status(world, A);
    const out = await drafts(doer, ALL);
    const [started] = await rows("SELECT state, write_id FROM tasks WHERE subject_id = ?", deliveryId);
    expect(out).toEqual({ status: 200, json: { drafts: 3, moved: true, task: { writeId: started.write_id, state: "in_progress" } } });
    expect(await rows("SELECT captua_record_id, decision, decided_by FROM capture_qc_drafts ORDER BY captua_record_id")).toEqual([
      { captua_record_id: 11, decision: "approved", decided_by: doer.id },
      { captua_record_id: 12, decision: "rejected", decided_by: doer.id },
      { captua_record_id: 14, decision: "excluded", decided_by: doer.id },
    ]);
    expect(await status(world, A)).toEqual(before);
    expect((await decisionsAnswer(world, A)).status).toBe(404);
    expect(await rows("SELECT delivery_id FROM capture_qc_sets")).toEqual([]);

    // A null decision removes the draft.
    expect((await drafts(doer, [{ captuaRecordId: 14, decision: null }])).status).toBe(200);
    expect(await rows("SELECT captua_record_id FROM capture_qc_drafts ORDER BY captua_record_id")).toEqual([
      { captua_record_id: 11 },
      { captua_record_id: 12 },
    ]);
  });

  it("answers with the task's current write id when another tab started the review first", async () => {
    // The start this request makes is refused: another tab started the review with its own write id.
    const winner = crypto.randomUUID();
    const res = await recordDraftsAction(deps(), post(`/admin/capture/volumes/${volumeId}/drafts`, { manifestId: deliveryId, records: ALL }), volumeId, world.tenant, doer, async () => {
      await env.DB.prepare("UPDATE tasks SET state = 'in_progress', write_id = ? WHERE subject_id = ?").bind(winner, deliveryId).run();
      return false;
    });
    expect(await res.json()).toEqual({ drafts: 3, moved: false, task: { writeId: winner, state: "in_progress" } });
  });

  it("lets only the review's doer write drafts", async () => {
    const other = await world.person({ name: "Test Other" });
    expect((await drafts(other, ALL)).status).toBe(403);
    expect((await drafts(world.admin, ALL)).status).toBe(403);
    await env.DB.prepare("UPDATE tasks SET state = 'withdrawn', closed_at = 1 WHERE subject_id = ?").bind(deliveryId).run();
    expect(await drafts(doer, ALL)).toMatchObject({ status: 409, json: { error: "no_review" } });
    expect(await rows("SELECT * FROM capture_qc_drafts")).toEqual([]);
  });

  it("refuses the signed-in decisions route while a review holds the delivery", async () => {
    const [task] = await rows("SELECT id FROM tasks WHERE subject_id = ?", deliveryId);
    const res = await recordDecisionsAction(deps(), post(`/admin/capture/volumes/${volumeId}/decisions`, { manifestId: deliveryId, records: ALL }), volumeId, world.tenant, world.admin);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "review_in_progress", task_id: task.id });
    expect(await rows("SELECT * FROM capture_qc_decisions")).toEqual([]);

    // With the review back in the backlog, the route writes again.
    await env.DB.prepare("UPDATE tasks SET state = 'backlog', assignee_id = NULL, assigned_by = NULL, assigned_at = NULL WHERE subject_id = ?").bind(deliveryId).run();
    const again = await recordDecisionsAction(deps(), post(`/admin/capture/volumes/${volumeId}/decisions`, { manifestId: deliveryId, records: ALL }), volumeId, world.tenant, world.admin);
    expect(again.status).toBe(200);
  });
});

describe("the earlier decision kept for an opening asked for again", () => {
  it("is removed by the send for the openings it decides, and for no other", async () => {
    await writeSet(world, volumeId, [{ captuaRecordId: 14, decision: "approved" }]);
    for (const record of [11, 14]) {
      await env.DB.prepare(`INSERT INTO capture_qc_prior_decisions (tenant_id, delivery_id, captua_record_id, decision, decided_by, decided_by_name, decided_at)
        SELECT tenant_id, id, ?, 'approved', ?, 'Test Reviewer', 1 FROM capture_deliveries WHERE id = ?`).bind(record, world.admin.id, deliveryId).run();
    }
    expect((await drafts(doer, ALL.slice(0, 2))).status).toBe(200);
    expect(await rows("SELECT captua_record_id FROM capture_qc_prior_decisions ORDER BY 1")).toEqual([{ captua_record_id: 11 }, { captua_record_id: 14 }]);
    expect((await move(doer, "send")).status).toBe(200);
    expect(await rows("SELECT captua_record_id FROM capture_qc_prior_decisions")).toEqual([{ captua_record_id: 14 }]);
  });
});

describe("a review that starts during a signed-in save", () => {
  it("refuses the save, writing nothing", async () => {
    // No review holds the delivery when the route checks; one starts before its batch.
    await env.DB.prepare("UPDATE tasks SET state = 'backlog', assignee_id = NULL, assigned_by = NULL, assigned_at = NULL WHERE subject_id = ?").bind(deliveryId).run();
    const [task] = await rows("SELECT id FROM tasks WHERE subject_id = ?", deliveryId);
    const realBatch = env.DB.batch.bind(env.DB);
    (env.DB as any).batch = async (stmts: any) => {
      (env.DB as any).batch = realBatch;
      await env.DB.prepare("UPDATE tasks SET state = 'assigned', assignee_id = ?, assigned_by = ?, assigned_at = 1 WHERE subject_id = ?").bind(doer.id, world.admin.id, deliveryId).run();
      return realBatch(stmts);
    };
    try {
      const res = await recordDecisionsAction(deps(), post(`/admin/capture/volumes/${volumeId}/decisions`, { manifestId: deliveryId, records: ALL }), volumeId, world.tenant, world.admin);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "review_in_progress", task_id: task.id });
    } finally {
      (env.DB as any).batch = realBatch;
    }
    expect(await rows("SELECT * FROM capture_qc_decisions")).toEqual([]);
    expect(await rows("SELECT * FROM capture_qc_sets")).toEqual([]);
  });

  it("refuses the save of an admin whose flag was taken away before the batch", async () => {
    await env.DB.prepare("UPDATE tasks SET state = 'backlog', assignee_id = NULL, assigned_by = NULL, assigned_at = NULL WHERE subject_id = ?").bind(deliveryId).run();
    const admin = await world.person({ name: "Test Digitization Admin" });
    await env.DB.prepare("UPDATE users SET is_digitization_admin = 1 WHERE id = ?").bind(admin.id).run();
    const asAdmin = { ...admin, isDigitizationAdmin: true } as User;
    const realBatch = env.DB.batch.bind(env.DB);
    (env.DB as any).batch = async (stmts: any) => {
      (env.DB as any).batch = realBatch;
      await env.DB.prepare("UPDATE users SET is_digitization_admin = 0 WHERE id = ?").bind(admin.id).run();
      return realBatch(stmts);
    };
    let status = 0;
    try {
      const res = await recordDecisionsAction(deps(), post(`/admin/capture/volumes/${volumeId}/decisions`, { manifestId: deliveryId, records: ALL }), volumeId, world.tenant, asAdmin);
      status = res.status;
    } catch (thrown) {
      if (!(thrown instanceof Response)) throw thrown;
      status = thrown.status;
    } finally {
      (env.DB as any).batch = realBatch;
    }
    expect(status).toBe(403);
    expect(await rows("SELECT * FROM capture_qc_decisions")).toEqual([]);
  });

  it("refuses the save of an admin whose flag was taken away before the request, though the session still holds it", async () => {
    await env.DB.prepare("UPDATE tasks SET state = 'backlog', assignee_id = NULL, assigned_by = NULL, assigned_at = NULL WHERE subject_id = ?").bind(deliveryId).run();
    const admin = await world.person({ name: "Test Digitization Admin" });
    // The session was read with the flag; the row no longer holds it.
    const asAdmin = { ...admin, isDigitizationAdmin: true } as User;
    let status = 0;
    try {
      const res = await recordDecisionsAction(deps(), post(`/admin/capture/volumes/${volumeId}/decisions`, { manifestId: deliveryId, records: ALL }), volumeId, world.tenant, asAdmin);
      status = res.status;
    } catch (thrown) {
      if (!(thrown instanceof Response)) throw thrown;
      status = thrown.status;
    }
    expect(status).toBe(403);
    expect(await rows("SELECT * FROM capture_qc_decisions")).toEqual([]);
    expect(await rows("SELECT * FROM capture_qc_sets")).toEqual([]);

    // With the flag on the row, the same save lands.
    await env.DB.prepare("UPDATE users SET is_digitization_admin = 1 WHERE id = ?").bind(admin.id).run();
    const res = await recordDecisionsAction(deps(), post(`/admin/capture/volumes/${volumeId}/decisions`, { manifestId: deliveryId, records: ALL }), volumeId, world.tenant, asAdmin);
    expect(res.status).toBe(200);
  });
});

describe("a platform admin's decisions", () => {
  beforeEach(async () => {
    await env.DB.prepare("UPDATE tasks SET state = 'backlog', assignee_id = NULL, assigned_by = NULL, assigned_at = NULL, reviewer_id = NULL WHERE subject_id = ?").bind(deliveryId).run();
  });

  /** An admin of another workspace, acting here as a platform admin: the acting user carries this workspace and every flag. */
  async function platformAdmin(home: string = SECOND_TEST_TENANT_ID, storedAdmin = home === SECOND_TEST_TENANT_ID): Promise<User> {
    const row = await createTestUser({ tenantId: home, isAdmin: storedAdmin });
    await env.DB.prepare("UPDATE users SET is_platform_admin = 1 WHERE id = ?").bind(row.id).run();
    return makeUserContext({ id: row.id, tenantId: world.tenant.id, email: row.email, name: "Test Platform Admin", standing: "reviewer", isAdmin: true, isSuperAdmin: true, isDigitizationAdmin: true });
  }
  const save = async (user: User, d1: D1Database = env.DB) => {
    try {
      const res = await recordDecisionsAction({ db: drizzle(d1), now: () => world.clock.now, newId: () => crypto.randomUUID() }, post(`/admin/capture/volumes/${volumeId}/decisions`, { manifestId: deliveryId, records: ALL }), volumeId, world.tenant, user);
      return res.status;
    } catch (thrown) {
      if (!(thrown instanceof Response)) throw thrown;
      return thrown.status;
    }
  };

  it("saves across workspaces while the stored row holds the platform flag, recording the stored workspace as the actor's", async () => {
    const pa = await platformAdmin();
    expect(await save(pa)).toBe(200);
    expect(await rows("SELECT decided_count FROM capture_qc_sets")).toEqual([{ decided_count: 3 }]);
    expect(await rows("SELECT actor_tenant_id, target_tenant_id FROM audit_log WHERE action = 'capture_qc_decision' AND actor_user_id = ?", pa.id)).toEqual([
      { actor_tenant_id: SECOND_TEST_TENANT_ID, target_tenant_id: world.tenant.id },
    ]);
  });

  it("saves away for a platform admin with no stored admin flag, recording the stored workspace", async () => {
    const pa = await platformAdmin(SECOND_TEST_TENANT_ID, false);
    expect(await rows("SELECT is_admin, is_super_admin, is_digitization_admin FROM users WHERE id = ?", pa.id)).toEqual([
      { is_admin: 0, is_super_admin: 0, is_digitization_admin: 0 },
    ]);
    expect(await save(pa)).toBe(200);
    expect(await rows("SELECT actor_tenant_id, target_tenant_id FROM audit_log WHERE action = 'capture_qc_decision' AND actor_user_id = ?", pa.id)).toEqual([
      { actor_tenant_id: SECOND_TEST_TENANT_ID, target_tenant_id: world.tenant.id },
    ]);
  });

  it("records a platform admin named on the review with their stored workspace", async () => {
    const pa = await platformAdmin();
    await env.DB.prepare("UPDATE tasks SET reviewer_id = ? WHERE subject_id = ?").bind(pa.id, deliveryId).run();
    expect(await save(pa)).toBe(200);
    expect(await rows("SELECT actor_tenant_id, target_tenant_id FROM audit_log WHERE action = 'capture_qc_decision' AND actor_user_id = ?", pa.id)).toEqual([
      { actor_tenant_id: SECOND_TEST_TENANT_ID, target_tenant_id: world.tenant.id },
    ]);
  });

  it("records the stored workspace of someone named on the review whose platform flag went after their session was built", async () => {
    const pa = await platformAdmin();
    await env.DB.prepare("UPDATE tasks SET reviewer_id = ? WHERE subject_id = ?").bind(pa.id, deliveryId).run();
    await env.DB.prepare("UPDATE users SET is_platform_admin = 0 WHERE id = ?").bind(pa.id).run();
    // Named on the review, but with no way into the workspace left.
    expect(await save(pa)).toBe(403);
    // With a place in the federation and a standing, the save is theirs to make.
    await env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, 'reviewer', 1)").bind(world.tenant.id, pa.id).run();
    await env.DB.prepare("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) SELECT 'fm-pa', ?, federation_id, 'staff', 1 FROM tenants WHERE id = ?").bind(pa.id, world.tenant.id).run();
    expect(await save(pa)).toBe(200);
    expect(await rows("SELECT actor_tenant_id, target_tenant_id FROM audit_log WHERE action = 'capture_qc_decision' AND actor_user_id = ?", pa.id)).toEqual([
      { actor_tenant_id: SECOND_TEST_TENANT_ID, target_tenant_id: world.tenant.id },
    ]);
  });

  it("saves at home for a platform admin with no local admin flag, and refuses once the platform flag goes", async () => {
    const pa = await platformAdmin(world.tenant.id);
    expect(await rows("SELECT is_admin, is_super_admin, is_digitization_admin FROM users WHERE id = ?", pa.id)).toEqual([
      { is_admin: 0, is_super_admin: 0, is_digitization_admin: 0 },
    ]);
    expect(await save(pa)).toBe(200);
    expect(await rows("SELECT actor_tenant_id, target_tenant_id FROM audit_log WHERE action = 'capture_qc_decision' AND actor_user_id = ?", pa.id)).toEqual([
      { actor_tenant_id: world.tenant.id, target_tenant_id: world.tenant.id },
    ]);
    await env.DB.prepare("UPDATE users SET is_platform_admin = 0 WHERE id = ?").bind(pa.id).run();
    expect(await save(pa)).toBe(403);
  });

  it("refuses the save when the platform flag is taken away before the batch, writing nothing", async () => {
    const pa = await platformAdmin();
    const DB = racingDb(async () => {
      await env.DB.prepare("UPDATE users SET is_platform_admin = 0 WHERE id = ?").bind(pa.id).run();
    });
    expect(await save(pa, DB)).toBe(403);
    expect(await rows("SELECT * FROM capture_qc_sets")).toEqual([]);
  });
});

describe("sending to the scanner", () => {
  it("needs every opening decided, then turns the drafts into the set", async () => {
    await drafts(doer, ALL.slice(0, 2));
    expect(await move(doer, "send")).toEqual({ status: 409, json: { ok: false, reason: "not_done" } });
    world.clock.now += 1000;
    await drafts(doer, ALL.slice(2));
    expect(await move(doer, "send")).toEqual({ status: 200, json: { ok: true } });

    expect(await rows("SELECT state FROM tasks WHERE subject_id = ?", deliveryId)).toEqual([{ state: "in_review" }]);
    expect(await rows("SELECT * FROM capture_qc_drafts")).toEqual([]);
    expect(await rows("SELECT revision, decided_count, approved_count, rejected_count, excluded_count, state FROM capture_qc_sets")).toEqual([
      { revision: 1, decided_count: 3, approved_count: 1, rejected_count: 1, excluded_count: 1, state: "retakes_requested" },
    ]);
    expect(await rows("SELECT captua_record_id, decided_by, side, set_revision FROM capture_qc_decisions ORDER BY captua_record_id")).toEqual([
      { captua_record_id: 11, decided_by: doer.id, side: null, set_revision: 1 },
      { captua_record_id: 12, decided_by: doer.id, side: "left", set_revision: 1 },
      { captua_record_id: 14, decided_by: doer.id, side: null, set_revision: 1 },
    ]);
    expect(await rows("SELECT actor_user_id, action FROM audit_log WHERE action = 'capture_qc_decision'")).toEqual([
      { actor_user_id: doer.id, action: "capture_qc_decision" },
    ]);
    const answer = await decisionsAnswer(world, A);
    expect(answer.status).toBe(200);
    expect(answer.json!.records.map((r: any) => [r.captuaRecordId, r.decision, r.decidedBy])).toEqual([
      [11, "approved", "Test Doer"],
      [12, "rejected", "Test Doer"],
      [14, "excluded", "Test Doer"],
    ]);
  });

  it("refuses the send when a draft is cleared after the send read them, keeping the drafts", async () => {
    await drafts(doer, ALL);
    // The drafts route clears one opening between the send's reads and its batch.
    const realBatch = env.DB.batch.bind(env.DB);
    let armed = true;
    (env.DB as any).batch = async (stmts: any) => {
      if (armed) {
        armed = false;
        (env.DB as any).batch = realBatch;
        expect((await drafts(doer, [{ captuaRecordId: 14, decision: null }])).status).toBe(200);
      }
      return realBatch(stmts);
    };
    try {
      expect(await move(doer, "send")).toEqual({ status: 409, json: { ok: false, reason: "drafts_changed" } });
    } finally {
      (env.DB as any).batch = realBatch;
    }
    expect(await rows("SELECT captua_record_id FROM capture_qc_drafts ORDER BY captua_record_id")).toEqual([
      { captua_record_id: 11 },
      { captua_record_id: 12 },
    ]);
    expect(await rows("SELECT * FROM capture_qc_sets")).toEqual([]);
    expect(await rows("SELECT * FROM audit_log WHERE action = 'capture_qc_decision'")).toEqual([]);
    expect(await rows("SELECT state FROM tasks WHERE subject_id = ?", deliveryId)).toEqual([{ state: "in_progress" }]);

    // Decided again, the send goes through, and its audit row counts what the set received.
    await drafts(doer, ALL.slice(2));
    expect(await move(doer, "send")).toEqual({ status: 200, json: { ok: true } });
    const [audit] = await rows("SELECT details FROM audit_log WHERE action = 'capture_qc_decision'");
    const [set] = await rows("SELECT approved_count, rejected_count, excluded_count FROM capture_qc_sets");
    expect(JSON.parse(audit.details).counts).toMatchObject({ accepted: set.approved_count, rejected: set.rejected_count, excluded: set.excluded_count });
  });

  it("refuses the send when a draft is cleared after the completeness count, though a saved decision keeps the opening decided", async () => {
    // A saved decision on 14 underneath the drafts.
    await writeSet(world, volumeId, [{ captuaRecordId: 14, decision: "excluded" }]);
    await drafts(doer, [...ALL.slice(0, 2), { captuaRecordId: 14, decision: "approved" }]);
    const original = captureQcKind.isDone!;
    captureQcKind.isDone = async (...args) => {
      const done = await original(...args);
      captureQcKind.isDone = original;
      expect((await drafts(doer, [{ captuaRecordId: 14, decision: null }])).status).toBe(200);
      return done;
    };
    try {
      expect(await move(doer, "send")).toEqual({ status: 409, json: { ok: false, reason: "drafts_changed" } });
    } finally {
      captureQcKind.isDone = original;
    }
    expect(await rows("SELECT captua_record_id, decision FROM capture_qc_decisions")).toEqual([{ captua_record_id: 14, decision: "excluded" }]);
    expect(await rows("SELECT state FROM tasks WHERE subject_id = ?", deliveryId)).toEqual([{ state: "in_progress" }]);
  });

  it("refuses a send whose notes pass the set's cap, keeping the drafts", async () => {
    // 600 openings of 2,000-byte notes pass the 1,000,000-byte cap.
    const many = Array.from({ length: 600 }, (_, i) => ({ captua_record_id: 1000 + i }));
    await env.DB.prepare("UPDATE capture_deliveries SET openings = openings + ? WHERE id = ?").bind(many.length, deliveryId).run();
    await drafts(doer, ALL);
    const note = "n".repeat(2000);
    for (let i = 0; i < many.length; i += 10) {
      const values = many.slice(i, i + 10).map(() => "(?, ?, ?, 'approved', ?, ?, 'Test Doer', 1, '[]')").join(", ");
      const binds = many.slice(i, i + 10).flatMap((m) => [world.tenant.id, deliveryId, m.captua_record_id, note, doer.id]);
      await env.DB.prepare(`INSERT INTO capture_qc_drafts (tenant_id, delivery_id, captua_record_id, decision, note, decided_by, decided_by_name, decided_at, rotations) VALUES ${values}`)
        .bind(...binds)
        .run();
    }
    expect(await move(doer, "send")).toEqual({ status: 409, json: { ok: false, reason: "too_large" } });
    expect(await rows("SELECT COUNT(*) AS n FROM capture_qc_drafts")).toEqual([{ n: 603 }]);
    expect(await rows("SELECT * FROM capture_qc_sets")).toEqual([]);
  });

  it("counts the notes of drafted requests for missing openings in the cap", async () => {
    await drafts(doer, ALL);
    const note = "\u{10000}".repeat(2000);
    for (let i = 0; i < 126; i += 1) {
      await env.DB.prepare(`INSERT INTO capture_qc_requests (tenant_id, id, delivery_id, kind, after_record_id, note, requested_by, requested_by_name, requested_at)
        VALUES (?, ?, ?, 'missing_opening', 14, ?, ?, 'Test Doer', 1)`).bind(world.tenant.id, `req-${i}`, deliveryId, note, doer.id).run();
    }
    expect(await move(doer, "send")).toEqual({ status: 409, json: { ok: false, reason: "too_large" } });
    expect(await rows("SELECT COUNT(*) AS n FROM capture_qc_requests WHERE sent_at IS NULL")).toEqual([{ n: 126 }]);
    expect(await rows("SELECT * FROM capture_qc_sets")).toEqual([]);
  });

  it("sends again after a send-back with the write id the doer's next draft returned", async () => {
    await drafts(doer, ALL);
    expect(await move(doer, "send")).toEqual({ status: 200, json: { ok: true } });
    // The reviewer reads the review's write id from the page.
    const [review] = await rows("SELECT write_id FROM tasks WHERE subject_id = ?", deliveryId);
    const back = await moveQcTaskAction(db(), post(`/admin/capture/volumes/${volumeId}/qc-task`, { intent: "send_back", writeId: review.write_id, note: "Opening 12 is fine" }), volumeId, world.tenant, world.admin, world.clock.now);
    expect(back.status).toBe(200);
    world.clock.now += 1000;
    const out = await drafts(doer, [{ captuaRecordId: 12, decision: "approved" }]);
    expect(out.json.moved).toBe(true);
    expect(out.json.task.state).toBe("in_progress");
    expect(await move(doer, "send")).toEqual({ status: 200, json: { ok: true } });
  });

  it("refuses the send once a run has started, keeping the drafts", async () => {
    await drafts(doer, ALL);
    await runOn(world, volumeId);
    expect(await move(doer, "send")).toEqual({ status: 409, json: { ok: false, reason: "run_started" } });
    expect(await rows("SELECT captua_record_id FROM capture_qc_drafts")).toHaveLength(3);
    expect(await rows("SELECT state FROM tasks WHERE subject_id = ?", deliveryId)).toEqual([{ state: "in_progress" }]);
  });
});

describe("a volunteer's review with the volunteers switch", () => {
  let volunteer: User;
  beforeEach(async () => {
    await env.DB.prepare("UPDATE tenants SET volunteers_enabled = 1 WHERE id = ?").bind(world.tenant.id).run();
    volunteer = await world.person({ name: "Test Volunteer", standing: "volunteer" });
    await env.DB.prepare("UPDATE tasks SET assignee_id = ? WHERE subject_id = ?").bind(volunteer.id, deliveryId).run();
  });

  it("refuses a draft write when the switch is turned off before the write lands, writing nothing", async () => {
    const DB = racingDb(async () => {
      await env.DB.prepare("UPDATE tenants SET volunteers_enabled = 0 WHERE id = ?").bind(world.tenant.id).run();
    });
    let status = 0;
    try {
      const res = await recordDraftsAction({ db: drizzle(DB), now: () => world.clock.now, newId: () => crypto.randomUUID() }, post(`/admin/capture/volumes/${volumeId}/drafts`, { manifestId: deliveryId, records: ALL }), volumeId, world.tenant, volunteer, async () => true);
      status = res.status;
    } catch (thrown) {
      if (!(thrown instanceof Response)) throw thrown;
      status = thrown.status;
    }
    expect(status).toBe(403);
    expect(await rows("SELECT * FROM capture_qc_drafts")).toEqual([]);
    expect(await rows("SELECT state FROM tasks WHERE subject_id = ?", deliveryId)).toEqual([{ state: "assigned" }]);
  });

  it("saves and sends for someone whose stored Volunteer standing is no longer the one in effect", async () => {
    await env.DB.prepare("UPDATE users SET is_platform_admin = 1 WHERE id = ?").bind(volunteer.id).run();
    await env.DB.prepare("UPDATE tenants SET volunteers_enabled = 0 WHERE id = ?").bind(world.tenant.id).run();
    const promoted: User = { ...volunteer, standing: "reviewer" };
    expect((await drafts(promoted, ALL)).status).toBe(200);
    expect((await move(promoted, "send")).status).toBe(200);
  });

  it("refuses the drafts of a doer left with no standing before reading them, and in the batch", async () => {
    const send = async (user: User, body: BodyInit, DB: D1Database = env.DB) => {
      const request = new Request(`https://neogranadina.fisqua.test/admin/capture/volumes/${volumeId}/drafts`, { method: "POST", headers: { "Content-Type": "application/json" }, body });
      const res = await recordDraftsAction({ db: drizzle(DB), now: () => world.clock.now, newId: () => crypto.randomUUID() }, request, volumeId, world.tenant, user, async () => true);
      return [res.status, await res.json()];
    };
    const none = () => env.DB.prepare("UPDATE workspace_standings SET standing = NULL WHERE user_id = ?").bind(volunteer.id).run();
    const refused = [403, { error: "access_changed" }];
    expect(await send(volunteer, JSON.stringify({ manifestId: deliveryId, records: ALL }), racingDb(async () => void (await none())))).toEqual(refused);
    expect(await send({ ...volunteer, standing: null }, "not JSON")).toEqual(refused);
    expect(await rows("SELECT * FROM capture_qc_drafts")).toEqual([]);
  });

  it("writes drafts with the switch on, and refuses the send once it is off, keeping the drafts", async () => {
    expect((await drafts(volunteer, ALL)).status).toBe(200);
    await env.DB.prepare("UPDATE tenants SET volunteers_enabled = 0 WHERE id = ?").bind(world.tenant.id).run();
    const out = await move(volunteer, "send");
    expect(out.status).not.toBe(200);
    expect(await rows("SELECT * FROM capture_qc_sets")).toEqual([]);
    expect((await rows("SELECT captua_record_id FROM capture_qc_drafts")).length).toBe(3);
    expect(await rows("SELECT state FROM tasks WHERE subject_id = ?", deliveryId)).toEqual([{ state: "in_progress" }]);
  });
});

// @version v0.12.0
