/**
 * Tests — missing pages, missing-opening requests and the shared problems
 *
 * This suite delivers a volume over the link (openings 11 and 14 single
 * images, 12 a pair) and works capture QC's §10.4 additions through the
 * signed-in decisions route (`recordDecisionsAction`), the drafts route
 * and Send to the scanner, and a page flag through `resolveQcFlag`. It
 * pins:
 *
 *   - the shared vocabulary: two groups and other, all fourteen codes,
 *     each mapped to the decision capture QC sends (`captureOutcomeOf`),
 *     a note required for other only;
 *   - a missing page on a pair, under contract 1.9, is stored with its
 *     side and problem, counts as a rejection in the set, and reaches
 *     the unit with its side and no rotations;
 *   - a request for openings never captured is stored and listed in the
 *     unit's answer (`requests[]`) under contract 1.9;
 *   - a handover under a contract older than 1.9 refuses both
 *     (`contract_too_old`), and its answer carries no `requests`;
 *   - an opening with one image cannot have a missing page
 *     (`missing_page_single_record`), and a run started refuses both
 *     (`run_started`);
 *   - during a review, a request is a draft the unit cannot read until
 *     the review is sent; the send stamps it; a newer delivery deletes
 *     the replaced one's unsent requests and drafts, and keeps its sent
 *     requests;
 *   - a page flag resolved as a retake request files one open retake
 *     request, which Retakes lists for workers; another resolution files
 *     none; a flag's note is required for other only;
 *   - a page flag records any problem of the vocabulary (`problem`),
 *     keeping `problem_type` to its six codes (`other` for the rest, with
 *     a note required); a flag from before 0161 reads by its problem
 *     type; 0161 adds and backfills a column, no rebuild, so comments
 *     survive;
 *   - migration 0160's rebuild keeps every decision and rotation, and
 *     its problem lists match the vocabulary.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "../../app/db/schema";
import { applyMigrations, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { migrationStatements } from "../helpers/migration-file";
import {
  captureWorld,
  currentDelivery,
  decisionsAnswer,
  deliver,
  HOST,
  manifest,
  rows,
  runOn,
  volume,
  writeSet,
  type CaptureWorld,
} from "../helpers/capture-world";
import { recordDecisionsAction } from "../../app/lib/capture/qc.server";
import { recordDraftsAction } from "../../app/lib/capture/qc-drafts.server";
import { moveQcTaskAction } from "../../app/lib/capture/qc-task-moves.server";
import { fileQcTask } from "../../app/lib/capture/qc-tasks.server";
import { readCaptureQcPending } from "../../app/lib/capture/hold.server";
import { imagesByPairsSql, loadRetakeRequests, loadRetakes, readVolumeRetakes } from "../../app/lib/capture/retakes.server";
import { sql } from "drizzle-orm";
import { recordingD1 } from "../helpers/recording-d1";
import { createQcFlag, getOpenQcFlags, getQcFlagsForVolume, resolveQcFlag } from "../../app/lib/qc-flags.server";
import {
  captureOutcomeOf,
  FLAG_PROBLEM_TYPES,
  groupOf,
  IMAGE_PROBLEMS,
  noteRequired,
  SEQUENCE_PROBLEMS,
} from "../../app/lib/qc-problems";
import { CAPTURE_QC_REASONS, QC_PROBLEMS } from "../../app/lib/validation/enums";
import type { User } from "../../app/context";

const A = "co-test-001";
const db = () => drizzle(env.DB);
let world: CaptureWorld;
let volumeId: string;
let deliveryId: string;

const deps = () => ({ db: db(), now: () => world.clock.now, newId: () => crypto.randomUUID() });
const post = (path: string, body: unknown) =>
  new Request(`${HOST}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

async function decide(body: Record<string, unknown>, user: User = world.admin) {
  try {
    const res = await recordDecisionsAction(deps(), post(`/admin/capture/volumes/${volumeId}/decisions`, { manifestId: deliveryId, records: [], ...body }), volumeId, world.tenant, user);
    return { status: res.status, json: (await res.json()) as any };
  } catch (thrown) {
    if (thrown instanceof Response) return { status: thrown.status, json: null };
    throw thrown;
  }
}

async function setUp(version: string) {
  world = await captureWorld([A]);
  ({ volumeId } = await deliver(world, manifest([volume(A)], version)));
  deliveryId = await currentDelivery(volumeId);
}

const MISSING_12 = { captuaRecordId: 12, decision: "missing_page", side: "left", problem: "missing" };
const REQUEST_14 = { afterRecordId: 14, count: 2, expected: "ff. 7-8", note: "Two leaves after f. 6 were skipped" };

beforeAll(applyMigrations);

describe("the shared vocabulary", () => {
  it("has two groups and other, fourteen codes in all", () => {
    expect([...IMAGE_PROBLEMS, ...SEQUENCE_PROBLEMS, "other"].sort()).toEqual([...QC_PROBLEMS].sort());
    expect(QC_PROBLEMS).toHaveLength(14);
    expect(groupOf("glare")).toBe("image");
    expect(groupOf("out_of_order")).toBe("sequence");
    expect(FLAG_PROBLEM_TYPES).toEqual(["damaged", "repeated", "out_of_order", "missing", "blank", "other"]);
  });

  it("maps each problem to the decision capture QC sends", () => {
    for (const reason of CAPTURE_QC_REASONS) expect(captureOutcomeOf(reason)).toEqual({ kind: "reject", reason });
    expect(captureOutcomeOf("repeated")).toEqual({ kind: "exclude" });
    expect(captureOutcomeOf("missing")).toEqual({ kind: "missing" });
    for (const p of ["damaged", "out_of_order", "blank"] as const) expect(captureOutcomeOf(p)).toEqual({ kind: "approve" });
  });

  it("requires a note for other only", () => {
    expect(QC_PROBLEMS.filter(noteRequired)).toEqual(["other"]);
  });
});

describe("missing pages and requests under contract 1.9", () => {
  it("stores a missing page with its side and problem, counts it as a rejection, and sends it with its side", async () => {
    await setUp("1.9");
    expect(await rows("SELECT contract_minor FROM capture_deliveries WHERE id = ?", deliveryId)).toEqual([{ contract_minor: 9 }]);
    const out = await decide({ records: [MISSING_12, { captuaRecordId: 11, decision: "approved", problem: "blank" }] });
    expect(out.status).toBe(200);
    expect(await rows("SELECT captua_record_id, decision, reason, side, problem FROM capture_qc_decisions ORDER BY captua_record_id")).toEqual([
      { captua_record_id: 11, decision: "approved", reason: null, side: null, problem: "blank" },
      { captua_record_id: 12, decision: "missing_page", reason: null, side: "left", problem: "missing" },
    ]);
    expect(await rows("SELECT rejected_count, approved_count, decided_count FROM capture_qc_sets")).toEqual([
      { rejected_count: 1, approved_count: 1, decided_count: 2 },
    ]);
    const answer = await decisionsAnswer(world, A);
    expect(answer.status).toBe(200);
    expect(answer.json!.records.find((r: any) => r.captuaRecordId === 12)).toMatchObject({ decision: "missing_page", side: "left", rotations: [] });
    expect(answer.json!.records.find((r: any) => r.captuaRecordId === 12).reason).toBeUndefined();
    expect(answer.json!.requests).toEqual([]);
  });

  it("refuses a missing page with no side, with a reason or on a pair's both sides", async () => {
    await setUp("1.9");
    for (const bad of [
      { captuaRecordId: 12, decision: "missing_page" },
      { captuaRecordId: 12, decision: "missing_page", side: "both" },
      { captuaRecordId: 12, decision: "missing_page", side: "left", reason: "blur" },
    ]) {
      expect((await decide({ records: [bad] })).status).toBe(400);
    }
    expect(await rows("SELECT * FROM capture_qc_decisions")).toEqual([]);
  });

  it("refuses a missing page on an opening with one image", async () => {
    await setUp("1.9");
    const out = await decide({ records: [{ captuaRecordId: 11, decision: "missing_page", side: "left" }] });
    expect(out).toMatchObject({ status: 422, json: { error: "missing_page_single_record" } });
  });

  it("stores a request and lists it in the unit's answer", async () => {
    await setUp("1.9");
    await writeSet(world, volumeId, [{ captuaRecordId: 11, decision: "approved" }]);
    world.clock.now += 1000;
    const out = await decide({ requests: [REQUEST_14] });
    expect(out.status).toBe(200);
    const stored = await rows("SELECT kind, after_record_id, count, expected, note, requested_by, sent_at FROM capture_qc_requests");
    expect(stored).toEqual([
      { kind: "missing_opening", after_record_id: 14, count: 2, expected: "ff. 7-8", note: REQUEST_14.note, requested_by: world.admin.id, sent_at: world.clock.now },
    ]);
    const answer = await decisionsAnswer(world, A);
    expect(answer.json!.requests).toHaveLength(1);
    expect(answer.json!.requests[0]).toMatchObject({
      kind: "missing_opening",
      afterRecordId: 14,
      count: 2,
      expected: "ff. 7-8",
      note: REQUEST_14.note,
      requestedBy: "Test Admin",
    });
    expect(typeof answer.json!.requests[0].requestId).toBe("string");
  });

  it("saves a request sent twice under the viewer's id once", async () => {
    await setUp("1.9");
    await writeSet(world, volumeId, [{ captuaRecordId: 11, decision: "approved" }]);
    const once = { ...REQUEST_14, id: "req-viewer-0001" };
    const first = await decide({ requests: [once] });
    expect(first.status).toBe(200);
    const audits = async () => (await rows("SELECT id FROM audit_log WHERE action = 'capture_qc_decision'")).length;
    const auditsBefore = await audits();
    world.clock.now += 1000;
    // The replay answers what the first save answered, with no new revision, set name or audit row.
    expect(await decide({ requests: [once] })).toEqual({ status: 200, json: { ...first.json, replayed: true } });
    expect(await rows("SELECT revision, decisions_id FROM capture_qc_sets")).toEqual([{ revision: first.json.revision, decisions_id: first.json.decisionsId }]);
    expect(await audits()).toBe(auditsBefore);
    expect(await rows("SELECT id, after_record_id FROM capture_qc_requests")).toEqual([{ id: "req-viewer-0001", after_record_id: 14 }]);
    expect((await decide({ requests: [{ ...REQUEST_14, id: "not an id" }] })).status).toBe(400);
  });

  it("ends a replay on its own read: a review that held the delivery at that read refuses it, even once released, with no write or audit row", async () => {
    await setUp("1.9");
    await writeSet(world, volumeId, [{ captuaRecordId: 11, decision: "approved" }]);
    const once = { ...REQUEST_14, id: "req-viewer-0006" };
    expect((await decide({ requests: [once] })).status).toBe(200);
    const [before] = await rows("SELECT revision FROM capture_qc_sets");
    const audits = (await rows("SELECT id FROM audit_log WHERE action = 'capture_qc_decision'")).length;
    // A review takes the delivery just before the replay's read and is released just after it.
    expect((await fileQcTask(db(), world.tenant, deliveryId, world.clock.now)).ok).toBe(true);
    await env.DB.prepare("UPDATE tasks SET state = 'backlog' WHERE subject_id = ?").bind(deliveryId).run();
    let batches = 0;
    const raced = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            batches++;
            return target.batch(stmts);
          };
        }
        if (prop === "prepare") {
          return (query: string) => {
            const stmt = target.prepare(query);
            if (!/AS taskId/.test(query)) return stmt;
            // Run the read inside the window: the review holds it, then is released.
            const around = (run: () => Promise<unknown>) => async () => {
              await target.prepare("UPDATE tasks SET state = 'assigned', assignee_id = ?, assigned_by = ?, assigned_at = 1 WHERE subject_id = ?").bind(world.admin.id, world.admin.id, deliveryId).run();
              const out = await run();
              await target.prepare("UPDATE tasks SET state = 'backlog', assignee_id = NULL, assigned_by = NULL, assigned_at = NULL WHERE subject_id = ?").bind(deliveryId).run();
              return out;
            };
            return new Proxy(stmt, {
              get(s2, p2) {
                if (p2 === "bind") return (...args: unknown[]) => {
                  const bound = s2.bind(...args);
                  return new Proxy(bound, {
                    get(b, p3) {
                      const v = (b as any)[p3];
                      if (["raw", "all", "first", "run"].includes(String(p3))) return (...a: unknown[]) => around(() => v.apply(b, a))();
                      return typeof v === "function" ? v.bind(b) : v;
                    },
                  });
                };
                const v = (s2 as any)[p2];
                return typeof v === "function" ? v.bind(s2) : v;
              },
            });
          };
        }
        const v = (target as any)[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    let out: { status: number; json: any };
    try {
      const res = await recordDecisionsAction({ ...deps(), db: drizzle(raced, { schema }) }, post(`/admin/capture/volumes/${volumeId}/decisions`, { manifestId: deliveryId, records: [], requests: [once] }), volumeId, world.tenant, world.admin);
      out = { status: res.status, json: await res.json() };
    } catch (thrown) {
      if (!(thrown instanceof Response)) throw thrown;
      out = { status: thrown.status, json: null };
    }
    expect(out).toMatchObject({ status: 409, json: { error: "review_in_progress" } });
    expect(batches).toBe(0);
    expect(await rows("SELECT revision FROM capture_qc_sets")).toEqual([before]);
    expect((await rows("SELECT id FROM audit_log WHERE action = 'capture_qc_decision'")).length).toBe(audits);
    // Released now: the review no longer holds the delivery.
    expect(await rows("SELECT state FROM tasks WHERE subject_id = ?", deliveryId)).toEqual([{ state: "backlog" }]);
  });

  it("marks a replay, and refuses it as the write would once the saver's flag is gone", async () => {
    await setUp("1.9");
    await writeSet(world, volumeId, [{ captuaRecordId: 11, decision: "approved" }]);
    const admin = await world.person({ name: "Test Digitization Admin" });
    await env.DB.prepare("UPDATE users SET is_digitization_admin = 1 WHERE id = ?").bind(admin.id).run();
    const asAdmin = { ...admin, isDigitizationAdmin: true } as User;
    const once = { ...REQUEST_14, id: "req-viewer-0004" };
    const first = await decide({ requests: [once] }, asAdmin);
    expect(first.status).toBe(200);
    expect(first.json.replayed).toBeUndefined();
    expect(await decide({ requests: [once] }, asAdmin)).toEqual({ status: 200, json: { ...first.json, replayed: true } });
    await env.DB.prepare("UPDATE users SET is_digitization_admin = 0 WHERE id = ?").bind(admin.id).run();
    expect((await decide({ requests: [once] }, asAdmin)).status).toBe(403);
  });

  it("counts the notes of requests in what a set's notes may take, and refuses more", async () => {
    await setUp("1.9");
    // Four bytes a character: 8,000 bytes a note, so 125 of them pass 1,000,000 with any other.
    const note = "\u{10000}".repeat(2000);
    const saved = await decide({ requests: Array.from({ length: 100 }, () => ({ afterRecordId: 14, note })) });
    expect(saved.status).toBe(200);
    expect(await rows("SELECT notes_bytes FROM capture_qc_sets")).toEqual([{ notes_bytes: 800_000 }]);
    const before = await rows("SELECT * FROM capture_qc_sets");
    const over = await decide({ requests: Array.from({ length: 26 }, () => ({ afterRecordId: 14, note })) });
    expect(over).toEqual({ status: 413, json: { error: "decisions_too_large", max_notes_bytes: 1_000_000 } });
    expect(await rows("SELECT * FROM capture_qc_sets")).toEqual(before);
    expect(await rows("SELECT COUNT(*) AS n FROM capture_qc_requests")).toEqual([{ n: 100 }]);
  });

  it("refuses a body naming one fresh request id twice, writing nothing", async () => {
    await setUp("1.9");
    await writeSet(world, volumeId, [{ captuaRecordId: 11, decision: "approved" }]);
    const [before] = await rows("SELECT revision FROM capture_qc_sets");
    const out = await decide({ requests: [{ ...REQUEST_14, id: "req-viewer-0005" }, { ...REQUEST_14, afterRecordId: 11, id: "req-viewer-0005" }] });
    expect(out).toEqual({ status: 409, json: { error: "request_id_conflict", request_ids: ["req-viewer-0005"] } });
    expect(await rows("SELECT * FROM capture_qc_requests")).toEqual([]);
    expect(await rows("SELECT revision FROM capture_qc_sets")).toEqual([before]);
  });

  it("refuses a saved request's id reused with other content, writing nothing", async () => {
    await setUp("1.9");
    await writeSet(world, volumeId, [{ captuaRecordId: 11, decision: "approved" }]);
    const once = { ...REQUEST_14, id: "req-viewer-0002" };
    expect((await decide({ requests: [once] })).status).toBe(200);
    const [before] = await rows("SELECT revision FROM capture_qc_sets");
    for (const changed of [{ ...once, note: "Another note" }, { ...once, count: 1 }, { ...once, afterRecordId: 11 }]) {
      expect(await decide({ requests: [changed] })).toEqual({ status: 409, json: { error: "request_id_conflict", request_ids: ["req-viewer-0002"] } });
    }
    expect(await rows("SELECT revision FROM capture_qc_sets")).toEqual([before]);
    expect(await rows("SELECT id, after_record_id, count, note FROM capture_qc_requests")).toEqual([
      { id: "req-viewer-0002", after_record_id: 14, count: 2, note: REQUEST_14.note },
    ]);
  });

  it("refuses a saved request's id reused on another delivery", async () => {
    await setUp("1.9");
    await writeSet(world, volumeId, [{ captuaRecordId: 11, decision: "approved" }]);
    const once = { ...REQUEST_14, id: "req-viewer-0003" };
    expect((await decide({ requests: [once] })).status).toBe(200);
    // The request row moved to another delivery of the workspace stands in for a second delivery.
    const other = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO capture_deliveries (tenant_id, id, route, body_sha256, state, answer_status, answer_body, records, openings, received_at, seq) SELECT tenant_id, ?, 'file', body_sha256, 'refused', answer_status, answer_body, records, openings, received_at, (SELECT MAX(seq) + 1 FROM capture_deliveries) FROM capture_deliveries LIMIT 1",
    ).bind(other).run();
    await env.DB.prepare("UPDATE capture_qc_requests SET delivery_id = ? WHERE id = 'req-viewer-0003'").bind(other).run();
    expect(await decide({ requests: [once] })).toEqual({ status: 409, json: { error: "request_id_conflict", request_ids: ["req-viewer-0003"] } });
  });

  it("refuses a request after a record that is not an opening, or with no note", async () => {
    await setUp("1.9");
    expect((await decide({ requests: [{ ...REQUEST_14, afterRecordId: 99 }] })).status).toBeGreaterThanOrEqual(400);
    expect((await decide({ requests: [{ afterRecordId: 14, count: null }] })).status).toBe(400);
    expect((await decide({ requests: [{ ...REQUEST_14, count: 101 }] })).status).toBe(400);
    expect(await rows("SELECT * FROM capture_qc_requests")).toEqual([]);
  });

  it("refuses both once a run has started", async () => {
    await setUp("1.9");
    await runOn(world, volumeId);
    expect(await decide({ records: [MISSING_12] })).toMatchObject({ status: 409, json: { error: "run_started" } });
    expect(await decide({ requests: [REQUEST_14] })).toMatchObject({ status: 409, json: { error: "run_started" } });
  });
});

describe("the hold on processing", () => {
  const held = async () => (await readCaptureQcPending(db(), T, [volumeId])).length === 1;
  const APPROVED = [
    { captuaRecordId: 11, decision: "approved" },
    { captuaRecordId: 12, decision: "approved" },
    { captuaRecordId: 14, decision: "excluded", problem: "repeated" },
  ];
  const setUpClean = async () => {
    world = await captureWorld([A]);
    ({ volumeId } = await deliver(world, manifest([volume(A, { noRejected: true })], "1.9")));
    deliveryId = await currentDelivery(volumeId);
  };

  it("keeps a volume held while a sent request waits, until the next delivery is reviewed with every opening approved or excluded", async () => {
    await setUpClean();
    expect((await decide({ records: APPROVED })).status).toBe(200);
    expect(await rows("SELECT state FROM capture_qc_sets")).toEqual([{ state: "approved" }]);
    expect(await held()).toBe(false);
    world.clock.now += 1000;
    expect((await decide({ requests: [REQUEST_14] })).status).toBe(200);
    expect(await rows("SELECT state FROM capture_qc_sets")).toEqual([{ state: "approved" }]);
    expect(await held()).toBe(true);

    // The next delivery answers the request: once its openings are all approved or excluded, the volume goes on.
    world.clock.now += 60_000;
    // Opening 12 is captured again, so the new delivery waits for its review; the others are carried over.
    await deliver(world, manifest([volume(A, { noRejected: true, retaken: true })], "1.9"));
    deliveryId = await currentDelivery(volumeId);
    expect(await held()).toBe(true);
    const doer = await world.person({ name: "Test Doer" });
    if ((await rows("SELECT 1 FROM tasks WHERE subject_id = ?", deliveryId)).length === 0) {
      expect((await fileQcTask(db(), world.tenant, deliveryId, world.clock.now)).ok).toBe(true);
    }
    await env.DB.prepare("UPDATE tasks SET state = 'assigned', assignee_id = ?, assigned_by = ?, assigned_at = 1 WHERE subject_id = ?")
      .bind(doer.id, world.admin.id, deliveryId)
      .run();
    const res = await recordDraftsAction(deps(), post(`/admin/capture/volumes/${volumeId}/drafts`, { manifestId: deliveryId, records: [APPROVED[1]] }), volumeId, world.tenant, doer, async () => {
      await env.DB.prepare("UPDATE tasks SET state = 'in_progress', write_id = ? WHERE subject_id = ?").bind(crypto.randomUUID(), deliveryId).run();
      return true;
    });
    expect(res.status).toBe(200);
    expect(await held()).toBe(true);
    const [task] = await rows("SELECT write_id FROM tasks WHERE subject_id = ?", deliveryId);
    const sent = await moveQcTaskAction(db(), post(`/admin/capture/volumes/${volumeId}/qc-task`, { intent: "send", writeId: task.write_id }), volumeId, world.tenant, doer, world.clock.now);
    expect(sent.status).toBe(200);
    expect(await held()).toBe(false);
  });

  it("does not hold a volume for a request still drafted in a review", async () => {
    await setUpClean();
    expect((await decide({ records: APPROVED })).status).toBe(200);
    await env.DB.prepare(
      "INSERT INTO capture_qc_requests (tenant_id, id, delivery_id, kind, after_record_id, note, requested_by, requested_by_name, requested_at, sent_at) VALUES (?, 'r-draft', ?, 'missing_opening', 14, 'Skipped', ?, 'Test Admin', 1, NULL)",
    )
      .bind(T, deliveryId, world.admin.id)
      .run();
    expect(await held()).toBe(false);
  });
});

describe("carrying decisions forward", () => {
  it("keeps the problem of an approval or exclusion carried to a newer delivery", async () => {
    await setUp("1.9");
    await writeSet(world, volumeId, [
      { captuaRecordId: 11, decision: "approved", problem: "blank" },
      { captuaRecordId: 14, decision: "excluded", problem: "repeated", note: "Same as opening 1" },
    ]);
    world.clock.now += 60_000;
    await deliver(world, manifest([volume(A)], "1.9"));
    const next = await currentDelivery(volumeId);
    expect(next).not.toBe(deliveryId);
    expect(await rows("SELECT captua_record_id, decision, note, problem FROM capture_qc_decisions WHERE delivery_id = ? ORDER BY captua_record_id", next)).toEqual([
      { captua_record_id: 11, decision: "approved", note: null, problem: "blank" },
      { captua_record_id: 14, decision: "excluded", note: "Same as opening 1", problem: "repeated" },
    ]);
  });
});

describe("a handover under a contract older than 1.9", () => {
  it("refuses missing pages and requests, and answers with no requests", async () => {
    await setUp("1.8");
    expect(await rows("SELECT contract_minor FROM capture_deliveries WHERE id = ?", deliveryId)).toEqual([{ contract_minor: 8 }]);
    expect(await decide({ records: [MISSING_12] })).toMatchObject({ status: 409, json: { error: "contract_too_old" } });
    expect(await decide({ requests: [REQUEST_14] })).toMatchObject({ status: 409, json: { error: "contract_too_old" } });
    expect((await decide({ records: [{ captuaRecordId: 11, decision: "rejected", reason: "glare", problem: "glare" }] })).status).toBe(200);
    const answer = await decisionsAnswer(world, A);
    expect(answer.json!.requests).toBeUndefined();
  });

  it("treats a delivery registered before the version was kept as older than 1.9", async () => {
    await setUp("1.9");
    await env.DB.prepare("UPDATE capture_deliveries SET contract_minor = NULL WHERE id = ?").bind(deliveryId).run();
    expect(await decide({ records: [MISSING_12] })).toMatchObject({ status: 409, json: { error: "contract_too_old" } });
  });
});

describe("requests during a review", () => {
  it("keeps a request as a draft the unit cannot read, and sends it with the review", async () => {
    await setUp("1.9");
    expect((await fileQcTask(db(), world.tenant, deliveryId, world.clock.now)).ok).toBe(true);
    const doer = await world.person({ name: "Test Doer" });
    await env.DB.prepare("UPDATE tasks SET state = 'assigned', assignee_id = ?, assigned_by = ?, assigned_at = 1 WHERE subject_id = ?")
      .bind(doer.id, world.admin.id, deliveryId)
      .run();
    const drafts = async (body: Record<string, unknown>) => {
      const res = await recordDraftsAction(deps(), post(`/admin/capture/volumes/${volumeId}/drafts`, { manifestId: deliveryId, records: [], ...body }), volumeId, world.tenant, doer, async () => {
        await env.DB.prepare("UPDATE tasks SET state = 'in_progress', write_id = ? WHERE subject_id = ?").bind(crypto.randomUUID(), deliveryId).run();
        return true;
      });
      return res.status;
    };
    expect(await drafts({ records: [MISSING_12, { captuaRecordId: 11, decision: "approved" }, { captuaRecordId: 14, decision: "excluded", problem: "repeated" }], requests: [REQUEST_14] })).toBe(200);
    expect(await rows("SELECT after_record_id, sent_at FROM capture_qc_requests")).toEqual([{ after_record_id: 14, sent_at: null }]);
    expect((await decisionsAnswer(world, A)).status).toBe(404);

    // A second request, then removed before the send.
    expect(await drafts({ requests: [{ afterRecordId: 11, count: null, note: "One opening skipped" }] })).toBe(200);
    const [second] = await rows("SELECT id FROM capture_qc_requests WHERE after_record_id = 11");
    expect(await drafts({ clearRequests: [second.id] })).toBe(200);
    expect(await rows("SELECT after_record_id FROM capture_qc_requests")).toEqual([{ after_record_id: 14 }]);

    world.clock.now += 5000;
    const [task] = await rows("SELECT write_id FROM tasks WHERE subject_id = ?", deliveryId);
    const sent = await moveQcTaskAction(db(), post(`/admin/capture/volumes/${volumeId}/qc-task`, { intent: "send", writeId: task.write_id }), volumeId, world.tenant, doer, world.clock.now);
    expect(sent.status).toBe(200);
    expect(await rows("SELECT sent_at FROM capture_qc_requests")).toEqual([{ sent_at: world.clock.now }]);
    expect(await rows("SELECT captua_record_id, decision, side, problem FROM capture_qc_decisions ORDER BY captua_record_id")).toEqual([
      { captua_record_id: 11, decision: "approved", side: null, problem: null },
      { captua_record_id: 12, decision: "missing_page", side: "left", problem: "missing" },
      { captua_record_id: 14, decision: "excluded", side: null, problem: "repeated" },
    ]);
    expect(await rows("SELECT rejected_count, state FROM capture_qc_sets")).toEqual([{ rejected_count: 1, state: "retakes_requested" }]);
    const answer = await decisionsAnswer(world, A);
    expect(answer.json!.requests.map((q: any) => q.afterRecordId)).toEqual([14]);
    // Retakes lists the missing page as a rejection, naming its page.
    expect((await readVolumeRetakes(db(), T, deliveryId, volumeId, world.clock.now)).map((r) => [r.captuaRecordId, r.missingPage, r.side, r.reason])).toEqual([
      [12, true, "left", null],
    ]);
  });

  it("deletes a replaced delivery's unsent requests and drafts, and keeps its sent requests", async () => {
    await setUp("1.9");
    await writeSet(world, volumeId, [{ captuaRecordId: 11, decision: "approved" }]);
    expect((await decide({ requests: [REQUEST_14] })).status).toBe(200);
    expect((await fileQcTask(db(), world.tenant, deliveryId, world.clock.now)).ok).toBe(true);
    const doer = await world.person({ name: "Test Doer" });
    await env.DB.prepare("UPDATE tasks SET state = 'assigned', assignee_id = ?, assigned_by = ?, assigned_at = 1 WHERE subject_id = ?")
      .bind(doer.id, world.admin.id, deliveryId)
      .run();
    const res = await recordDraftsAction(
      deps(),
      post(`/admin/capture/volumes/${volumeId}/drafts`, { manifestId: deliveryId, records: [{ captuaRecordId: 14, decision: "approved" }], requests: [{ afterRecordId: 11, count: null, note: "One opening skipped" }] }),
      volumeId,
      world.tenant,
      doer,
      async () => {
        await env.DB.prepare("UPDATE tasks SET state = 'in_progress', write_id = ? WHERE subject_id = ?").bind(crypto.randomUUID(), deliveryId).run();
        return true;
      },
    );
    expect(res.status).toBe(200);
    expect(await rows("SELECT after_record_id, sent_at IS NULL AS draft FROM capture_qc_requests ORDER BY after_record_id")).toEqual([
      { after_record_id: 11, draft: 1 },
      { after_record_id: 14, draft: 0 },
    ]);

    world.clock.now += 60_000;
    await deliver(world, manifest([volume(A)], "1.9"));
    expect(await currentDelivery(volumeId)).not.toBe(deliveryId);
    expect(await rows("SELECT delivery_id, after_record_id FROM capture_qc_requests")).toEqual([{ delivery_id: deliveryId, after_record_id: 14 }]);
    expect(await rows("SELECT * FROM capture_qc_drafts WHERE delivery_id = ?", deliveryId)).toEqual([]);
  });

  it("refuses the removal of a request on the signed-in decisions route", async () => {
    await setUp("1.9");
    expect((await decide({ clearRequests: [crypto.randomUUID()] })).status).toBe(400);
  });
});

describe("retake requests from page flags", () => {
  async function flagFixture(problemType: "damaged" | "other", description: string) {
    world = await captureWorld([A]);
    const now = world.clock.now;
    const reporter = await world.person({ name: "Test Reporter" });
    const projectId = crypto.randomUUID();
    const catalogueVolumeId = crypto.randomUUID();
    const pageId = crypto.randomUUID();
    await db().insert(schema.projects).values({ id: projectId, tenantId: T, name: "QC Project", createdBy: reporter.id, createdAt: now, updatedAt: now });
    await db().insert(schema.volumes).values({
      id: catalogueVolumeId,
      tenantId: T,
      projectId,
      name: "QC Volume",
      referenceCode: "co-test-qc",
      manifestUrl: "https://example.com/manifest.json",
      pageCount: 1,
      status: "in_progress",
      createdAt: now,
      updatedAt: now,
    });
    await db().insert(schema.volumePages).values({
      id: pageId,
      tenantId: T,
      volumeId: catalogueVolumeId,
      position: 3,
      imageUrl: "https://example.com/image-a.jpg",
      width: 800,
      height: 1200,
      label: "f.2r",
      createdAt: now,
    });
    const { id } = await createQcFlag(db(), { volumeId: catalogueVolumeId, pageId, reportedBy: reporter.id, problem: problemType, description });
    return { flagId: id, pageId, catalogueVolumeId };
  }

  it("files one open request when a flag is resolved as a retake request, and Retakes lists it for workers", async () => {
    const { flagId, pageId } = await flagFixture("damaged", "");
    await resolveQcFlag(db(), flagId, world.admin.id, "resolved", "retake_requested", "Torn corner, retake with a weight");
    expect(await rows("SELECT page_id, qc_flag_id, problem, note, requested_by, state, closed_at FROM retake_requests")).toEqual([
      { page_id: pageId, qc_flag_id: flagId, problem: "damaged", note: "Torn corner, retake with a weight", requested_by: world.admin.id, state: "open", closed_at: null },
    ]);
    const listed = await loadRetakeRequests(db(), T, true, world.clock.now);
    expect(listed).toMatchObject([{ referenceCode: "co-test-qc", volumeName: "QC Volume", pagePosition: 3, problem: "damaged", askedBy: "Test Admin" }]);
    expect(await loadRetakeRequests(db(), T, false, world.clock.now)).toEqual([]);
    // Capture QC does not read it: no decision, set or task.
    expect(await rows("SELECT * FROM capture_qc_decisions")).toEqual([]);
  });

  it("lets one of two resolutions land, refuses the other with 409, and files one request", async () => {
    const { flagId, catalogueVolumeId } = await flagFixture("damaged", "");
    const lead = await world.person({ name: "Test Lead" });
    const outcomes = await Promise.allSettled([
      resolveQcFlag(db(), flagId, world.admin.id, "resolved", "retake_requested", "First", { tenantId: T, volumeId: catalogueVolumeId }),
      resolveQcFlag(db(), flagId, lead.id, "resolved", "retake_requested", "Second", { tenantId: T, volumeId: catalogueVolumeId }),
    ]);
    const refused = outcomes.filter((o) => o.status === "rejected");
    expect(refused).toHaveLength(1);
    expect(((refused[0] as PromiseRejectedResult).reason as Response).status).toBe(409);
    const [flag] = await rows("SELECT resolved_by, resolver_note FROM qc_flags");
    expect(await rows("SELECT requested_by, note FROM retake_requests")).toEqual([{ requested_by: flag.resolved_by, note: flag.resolver_note }]);
    // A resolution scoped to another volume finds nothing.
    await expect(resolveQcFlag(db(), flagId, lead.id, "wontfix", "ignored", null, { tenantId: T, volumeId: crypto.randomUUID() })).rejects.toMatchObject({ status: 404 });
  });

  it("refuses a resolution whose flag was resolved after it was read", async () => {
    const { flagId, catalogueVolumeId } = await flagFixture("damaged", "");
    // The flag is read open, then another resolution lands before this batch.
    const realBatch = env.DB.batch.bind(env.DB);
    let first = true;
    (env.DB as any).batch = async (stmts: any) => {
      if (first) {
        first = false;
        await env.DB.prepare("UPDATE qc_flags SET status = 'wontfix', resolution_action = 'ignored', resolved_by = ?, resolved_at = 1 WHERE id = ?").bind(world.admin.id, flagId).run();
      }
      return realBatch(stmts);
    };
    try {
      await expect(resolveQcFlag(db(), flagId, world.admin.id, "resolved", "retake_requested", "Late", { tenantId: T, volumeId: catalogueVolumeId })).rejects.toMatchObject({ status: 409 });
    } finally {
      (env.DB as any).batch = realBatch;
    }
    expect(await rows("SELECT * FROM retake_requests")).toEqual([]);
    expect(await rows("SELECT status, resolution_action FROM qc_flags")).toEqual([{ status: "wontfix", resolution_action: "ignored" }]);
  });

  it("files none for another resolution", async () => {
    const { flagId } = await flagFixture("other", "Stamp over the text");
    await resolveQcFlag(db(), flagId, world.admin.id, "wontfix", "ignored", null);
    expect(await rows("SELECT * FROM retake_requests")).toEqual([]);
  });

  it("takes a flag's note from the flag when the resolver gives none", async () => {
    const { flagId } = await flagFixture("other", "Stamp over the text");
    await resolveQcFlag(db(), flagId, world.admin.id, "resolved", "retake_requested", null);
    expect(await rows("SELECT problem, note FROM retake_requests")).toEqual([{ problem: "other", note: "Stamp over the text" }]);
  });

  it("requires a flag's note for other only", async () => {
    await flagFixture("damaged", "");
    const [{ volume_id, page_id }] = await rows("SELECT volume_id, page_id FROM qc_flags");
    const reporter = (await rows("SELECT reported_by FROM qc_flags"))[0].reported_by;
    await expect(createQcFlag(db(), { volumeId: volume_id, pageId: page_id, reportedBy: reporter, problem: "other", description: " " })).rejects.toBeInstanceOf(Response);
  });
});

describe("a page flag's problem in the shared vocabulary", () => {
  async function fixture() {
    world = await captureWorld([A]);
    const now = world.clock.now;
    const reporter = await world.person({ name: "Test Reporter" });
    const projectId = crypto.randomUUID();
    const catalogueVolumeId = crypto.randomUUID();
    const pageId = crypto.randomUUID();
    await db().insert(schema.projects).values({ id: projectId, tenantId: T, name: "QC Project", createdBy: reporter.id, createdAt: now, updatedAt: now });
    await db().insert(schema.volumes).values({
      id: catalogueVolumeId, tenantId: T, projectId, name: "QC Volume", referenceCode: "co-test-qc",
      manifestUrl: "https://example.com/manifest.json", pageCount: 1, status: "in_progress", createdAt: now, updatedAt: now,
    });
    await db().insert(schema.volumePages).values({
      id: pageId, tenantId: T, volumeId: catalogueVolumeId, position: 1, imageUrl: "https://example.com/a.jpg",
      width: 800, height: 1200, label: "f.1r", createdAt: now,
    });
    return { reporter, catalogueVolumeId, pageId };
  }

  it("round-trips a sequence problem, and stores an image-quality problem as other with its note required", async () => {
    const { reporter, catalogueVolumeId, pageId } = await fixture();
    const missing = await createQcFlag(db(), { volumeId: catalogueVolumeId, pageId, reportedBy: reporter.id, problem: "missing", description: "" });
    await expect(createQcFlag(db(), { volumeId: catalogueVolumeId, pageId, reportedBy: reporter.id, problem: "glare", description: "" })).rejects.toBeInstanceOf(Response);
    const glare = await createQcFlag(db(), { volumeId: catalogueVolumeId, pageId, reportedBy: reporter.id, problem: "glare", description: "Lamp reflection" });
    expect(await rows("SELECT id, problem, problem_type FROM qc_flags ORDER BY problem")).toEqual([
      { id: glare.id, problem: "glare", problem_type: "other" },
      { id: missing.id, problem: "missing", problem_type: "missing" },
    ]);
    const open = await getOpenQcFlags(db(), catalogueVolumeId);
    expect(Object.fromEntries(open.map((f) => [f.id, f.problem]))).toEqual({ [missing.id]: "missing", [glare.id]: "glare" });
    const all = await getQcFlagsForVolume(db(), catalogueVolumeId);
    expect(all.find((f) => f.id === glare.id)?.problem).toBe("glare");
    // A retake request from the glare flag carries its problem.
    await resolveQcFlag(db(), glare.id, world.admin.id, "resolved", "retake_requested", null);
    expect(await rows("SELECT problem FROM retake_requests")).toEqual([{ problem: "glare" }]);
  });

  it("reads a flag from before migration 0161 by its problem type, and the migration keeps its comments", async () => {
    const { reporter, catalogueVolumeId, pageId } = await fixture();
    const { id } = await createQcFlag(db(), { volumeId: catalogueVolumeId, pageId, reportedBy: reporter.id, problem: "repeated", description: "Same as f. 3" });
    await env.DB.prepare("UPDATE qc_flags SET problem = NULL WHERE id = ?").bind(id).run();
    await env.DB.prepare(
      "INSERT INTO comments (id, tenant_id, volume_id, qc_flag_id, author_id, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'A comment on the flag', 1, 1)",
    ).bind(crypto.randomUUID(), T, catalogueVolumeId, id, reporter.id).run();
    expect((await getOpenQcFlags(db(), catalogueVolumeId))[0].problem).toBe("repeated");

    const statements = migrationStatements("0161_qc_flags_problem.sql");
    expect(statements.some((s) => /DROP TABLE|CREATE TABLE/i.test(s))).toBe(false);
    // The column exists in the test database; the backfill runs as written.
    for (const s of statements.filter((x) => !x.startsWith("ALTER TABLE"))) await env.DB.prepare(s).run();
    expect(await rows("SELECT problem, problem_type FROM qc_flags")).toEqual([{ problem: "repeated", problem_type: "repeated" }]);
    expect(await rows("SELECT text FROM comments WHERE qc_flag_id = ?", id)).toEqual([{ text: "A comment on the flag" }]);
  });
});

describe("migration 0160", () => {
  it("keeps every decision and rotation through the rebuild", async () => {
    await setUp("1.9");
    await writeSet(world, volumeId, [
      { captuaRecordId: 11, decision: "approved", rotations: [{ captureId: "cap-co-test-001-img_0001_c0", role: "single", quarterTurns: 1 }] },
      { captuaRecordId: 12, decision: "rejected", reason: "blur", side: "right" },
    ]);
    const before = await rows("SELECT * FROM capture_qc_decisions ORDER BY captua_record_id");
    const rotationsBefore = await rows("SELECT * FROM capture_qc_rotations");
    expect(rotationsBefore).toHaveLength(1);
    const statements = migrationStatements("0160_capture_qc_missing_pages.sql");
    const rebuild = statements.slice(0, statements.findIndex((s) => s.startsWith("CREATE TABLE capture_qc_requests")));
    await env.DB.batch(rebuild.map((s) => env.DB.prepare(s)));
    expect(await rows("SELECT * FROM capture_qc_decisions ORDER BY captua_record_id")).toEqual(before);
    expect(await rows("SELECT * FROM capture_qc_rotations")).toEqual(rotationsBefore);
    expect(await rows("SELECT count(*) AS n FROM capture_qc_sets")).toEqual([{ n: 1 }]);
  });

  it("lists the vocabulary's codes in each problem CHECK", () => {
    const text = migrationStatements("0160_capture_qc_missing_pages.sql").join("\n");
    const lists = [...text.matchAll(/problem (?:IS NULL OR problem )?IN \(([^)]*)\)/g)].map((m) => m[1].replace(/'/g, "").split(","));
    expect(lists.length).toBeGreaterThanOrEqual(2);
    for (const list of lists) expect(list).toEqual([...QC_PROBLEMS]);
  });
});

describe("the Retakes screen's reads", () => {
  it("looks up each delivery and record pair's images on all three columns of the record index", async () => {
    const pairs = JSON.stringify([{ d: "delivery-1", r: 11 }]);
    const plan = (await drizzle(env.DB).all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${imagesByPairsSql(T, pairs)}`)).map((r) => r.detail);
    // The pairs are scanned first; each is one lookup on all three columns of the index.
    expect(plan[0]).toMatch(/^SCAN j VIRTUAL TABLE/);
    expect(plan).toHaveLength(2);
    expect(plan[1]).toMatch(/capture_images_record_idx \(tenant_id=\? AND delivery_id=\? AND captua_record_id=\?\)/);
  });

  it("keeps an earlier delivery's missing page a missing page once a newer delivery leaves it undecided", async () => {
    await setUp("1.9");
    await writeSet(world, volumeId, [{ captuaRecordId: 11, decision: "approved" }, MISSING_12 as any]);
    world.clock.now += 60 * 60 * 1000;
    await deliver(world, manifest([volume(A)], "1.9"));
    const next = await currentDelivery(volumeId);
    expect(next).not.toBe(deliveryId);
    const listed = await readVolumeRetakes(db(), T, next, volumeId, world.clock.now);
    expect(listed.map((r) => [r.captuaRecordId, r.fromEarlier, r.missingPage, r.side, r.reason])).toEqual([[12, true, true, "left", null]]);
  });

  it("lists 200 volumes with a missing page in a fixed number of queries", async () => {
    const codes = Array.from({ length: 200 }, (_, i) => `co-test-${String(i + 1).padStart(3, "0")}`);
    world = await captureWorld(codes);
    for (const c of codes) {
      await deliver(world, manifest([volume(c)], "1.9"));
      world.clock.now += 60 * 60 * 1000;
    }
    const volumes = await rows("SELECT id FROM pipeline_volumes ORDER BY reference_code");
    expect(volumes).toHaveLength(200);
    for (const v of volumes) await writeSet(world, v.id as string, [MISSING_12 as any]);

    const rec = recordingD1();
    const screen = await loadRetakes(drizzle(rec.db), T, world.admin, true, world.clock.now);
    expect(screen).toHaveLength(200);
    expect(screen.every((v) => v.rows.some((r) => r.captuaRecordId === 12 && r.missingPage && r.side === "left"))).toBe(true);
    // One candidate read, then a fixed number per chunk of volumes: far under D1's 1,000 per request.
    expect(rec.statements.length).toBeLessThanOrEqual(40);
  });
});

// @version v0.12.0
