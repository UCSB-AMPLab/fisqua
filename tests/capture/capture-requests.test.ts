/**
 * Tests — asking for a new capture before a volume is published
 *
 * This suite takes a captured volume through a run and a page check that
 * asks for a new capture (`app/lib/capture/capture-requests.server.ts`).
 * It pins:
 *
 *   - the volume goes back to capture only when the check is finished:
 *     the status call then answers `retakes_requested`, and a newer
 *     manifest, refused until then, is accepted and meets the request;
 *   - finishing is refused while a capture QC task holds the delivery,
 *     also when the task is opened after it was looked for, and the
 *     answers are kept;
 *   - a volume registered from a file takes no such answer, and a check
 *     that already has one is finished once the answer is changed;
 *   - the rejection written on the opening, one for the pages of a
 *     spread, with the side when only one of them is asked for;
 *   - a page setting given in the same check is kept for the next run;
 *   - a request withdrawn before the unit reads it gives the volume back
 *     to `prepared`, with the `reopened_at` it had and a new check over
 *     the page; one withdrawn after is only closed;
 *   - the decision kept for an opening is used up when its last request is
 *     withdrawn or met, and a withdrawal whose note put back would not
 *     fit is refused with nothing written;
 *   - the volume stays with capture when its pages or their rotations are
 *     no longer the ones that were processed;
 *   - an opening whose new capture is still to come is neither approved
 *     nor cleared in capture QC, and its volume is not processed;
 *   - a request filed on the published volume waits until the page
 *     check's requests are closed;
 *   - a check made again never accepts a run that a kept full image has
 *     made out of date;
 *   - what Retakes lists, and who may withdraw.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { catalogue, currentDelivery, decisionsAnswer, deliver, manifest, person, publish, rows, status, volume, writeSet } from "../helpers/capture-world";
import { insertRow } from "../helpers/media-pipeline";
import { giveQcReview } from "../helpers/qc-review";
import { deps, finishRun, processingWorld, report, SECTION, specOf, stateOf, type ProcessingWorld } from "../helpers/processing-world";
import { loadCaptureRequests, withdrawCaptureRequest } from "../../app/lib/capture/capture-requests.server";
import { recordDecisionsAction } from "../../app/lib/capture/qc.server";
import { sendDueRequests, withdrawRetakeRequest } from "../../app/lib/capture/retake-requests.server";
import { reopenStatements } from "../../app/lib/capture/reopen.server";
import { answerPage, finishCheck } from "../../app/lib/pipeline/page-check.server";
import { processVolumes } from "../../app/lib/pipeline/process.server";
import { saveLevelSettings } from "../../app/lib/pipeline/settings.server";
import type { PageAnswer } from "../../app/lib/validation/enums";

const REF = "co-test-001";
let world: ProcessingWorld;
let one: string;
/** The pages: a single, the two of a spread, and a single. */
let keys: string[];
beforeAll(applyMigrations);
beforeEach(async () => {
  world = await processingWorld([REF]);
  one = world.volumes[REF];
  const saved = await saveLevelSettings(deps(world), world.tenant, world.steward, { descriptionId: SECTION, bound: true, background: "dark", material: "tonal" });
  if (!saved.ok) throw new Error(saved.reason);
  keys = (await rows("SELECT page_key FROM pipeline_volume_pages WHERE pipeline_volume_id = ? ORDER BY seq", one)).map((r) => r.page_key);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

async function run(): Promise<string> {
  world.clock.now += 1000;
  const [r] = await processVolumes(deps(world), world.tenant, world.steward, { volumeIds: [one] });
  if (!r.ok) throw new Error(r.reason);
  await report(world, r.runId, one);
  return r.runId;
}
const lastCheck = async () => (await rows("SELECT * FROM pipeline_page_checks WHERE pipeline_volume_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", one))[0];
async function answer(pageKey: string, a: PageAnswer, extra: { reason?: any; note?: string } = {}) {
  const { id, revision } = await lastCheck();
  const out = await answerPage(deps(world), world.tenant, world.steward, { checkId: id, pageKey, revision, answer: a, ...extra });
  if (!out.ok) throw new Error(out.reason);
}
async function finish() {
  const { id, revision } = await lastCheck();
  world.clock.now += 1000;
  return finishCheck(deps(world), world.tenant, world.steward, { checkId: id, revision, confirmed: true });
}
/** A run, ended, and a check that asks for a new capture of `pages`. */
async function sentBack(pages: string[]): Promise<string> {
  const runId = await run();
  await finishRun(world, runId);
  for (const p of pages) await answer(p, "recapture", { reason: "blur" });
  expect(await finish()).toEqual({ ok: true, outcome: "recapture" });
  return runId;
}
const requests = () => rows("SELECT * FROM pipeline_capture_requests ORDER BY page_key");
const withdraw = async (index = 0) => {
  world.clock.now += 1000;
  return withdrawCaptureRequest(deps(world), world.tenant, world.steward, { requestId: (await requests())[index].id });
};
const decision = async (record: number) =>
  (await rows("SELECT decision, reason, side FROM capture_qc_decisions WHERE delivery_id = ? AND captua_record_id = ?", await currentDelivery(one), record))[0];
const stored = async () => (await rows("SELECT state, reopened_at, reopened_from, reopened_before FROM pipeline_volumes WHERE id = ?", one))[0];
/** Saves decisions in capture QC, as a reviewer does; returns the answer. */
const decide = async (records: Array<Record<string, unknown>>) => {
  const body = { manifestId: await currentDelivery(one), records };
  const res = await recordDecisionsAction(
    world.deps as any,
    new Request("https://fisqua.test/x", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    one, world.tenant, world.admin,
  );
  return { status: res.status, error: ((await res.json()) as any).error };
};
const retaken = () => deliver(world, manifest([volume(REF, { noRejected: true, retaken: true })]));

describe("asking", () => {
  it("sends the volume back once the check is finished, and not before", async () => {
    const runId = await run();
    await answer(keys[1], "recapture", { reason: "blur", note: "The corner is soft" });
    expect(await finish()).toEqual({ ok: false, reason: "run_open" });
    await finishRun(world, runId);
    await expect(retaken()).rejects.toThrow(/409.*run-started/s);
    expect(await stateOf(one)).toBe("prepared");
    expect(await finish()).toEqual({ ok: true, outcome: "recapture" });

    expect(await stored()).toEqual({ state: "received", reopened_at: world.clock.now, reopened_from: "prepared", reopened_before: null });
    expect(await decision(12)).toEqual({ decision: "rejected", reason: "blur", side: "left" });
    expect(await requests()).toMatchObject([
      { page_key: keys[1], captua_record_id: 12, role: "left", reason: "blur", note: "The corner is soft", state: "open", requested_by: world.steward.id },
    ]);
    expect((await status(world, REF)).state).toBe("retakes_requested");
    await retaken();
    expect(await requests()).toMatchObject([{ state: "met", closed_at: expect.any(Number), closed_by: null }]);
  });

  it("refuses notes on the two pages of a spread that are too long together, and notes the set cannot hold, keeping the answers", async () => {
    await finishRun(world, await run());
    await answer(keys[1], "recapture", { reason: "blur", note: "a".repeat(1500) });
    await answer(keys[2], "recapture", { reason: "blur", note: "b".repeat(1500) });
    expect(await finish()).toEqual({ ok: false, reason: "opening_notes_too_long" });
    expect((await lastCheck()).finished_at).toBeNull();
    await answer(keys[2], "recapture", { reason: "blur", note: "b" });
    // The delivery's requests already take all the bytes its notes may.
    const delivery = await currentDelivery(one);
    for (let i = 0; i < 125; i += 1) {
      await env.DB.prepare(`INSERT INTO capture_qc_requests (tenant_id, id, delivery_id, kind, after_record_id, note, requested_by, requested_by_name, requested_at, sent_at)
        VALUES (?, ?, ?, 'missing_opening', 14, ?, ?, 'Test Person', 1, 1)`).bind(world.tenant.id, `req-${i}`, delivery, "\u{10000}".repeat(2000), world.steward.id).run();
    }
    expect(await finish()).toEqual({ ok: false, reason: "notes_too_long" });
    expect((await lastCheck()).finished_at).toBeNull();
    expect(await requests()).toEqual([]);
    await env.DB.prepare("DELETE FROM capture_qc_requests").run();
    expect(await finish()).toEqual({ ok: true, outcome: "recapture" });
  });

  it("writes one rejection for the two pages of a spread, and one without a side for a single page", async () => {
    await sentBack([keys[0], keys[1], keys[2]]);
    expect(await decision(12)).toEqual({ decision: "rejected", reason: "blur", side: "both" });
    expect(await decision(11)).toEqual({ decision: "rejected", reason: "blur", side: null });
    expect(await requests()).toHaveLength(3);
  });

  it("leaves a request open when the new delivery has the same image", async () => {
    await sentBack([keys[0], keys[1]]);
    await retaken();
    expect((await requests()).map((r) => [r.page_key, r.state])).toEqual([[keys[0], "open"], [keys[1], "met"]]);
  });

  it("keeps the full image of another page for the next run", async () => {
    const first = await run();
    await finishRun(world, first);
    await answer(keys[0], "full_image");
    await answer(keys[1], "recapture", { reason: "blur" });
    expect(await finish()).toEqual({ ok: true, outcome: "recapture" });
    await retaken();
    await writeSet(world, one, [11, 12, 14].map((captuaRecordId) => ({ captuaRecordId, decision: "approved" as const })));
    const spec = await specOf(await run());
    const overrides = spec.volumes[0].recipe.page_overrides as Array<Record<string, any>>;
    expect(overrides.filter((o) => JSON.stringify(o).includes('"trim":"off"')).map((o) => o.page_key)).toEqual([keys[0]]);
  });
});

describe("asking while the capture is under review", () => {
  const asked = async () => {
    await finishRun(world, await run());
    await answer(keys[1], "recapture", { reason: "blur" });
  };
  const review = () => giveQcReview({ tenantId: T, volumeId: one, userId: world.admin.id, state: "in_review" });
  const unfinished = async () => {
    const check = await lastCheck();
    expect(check.finished_at).toBeNull();
    expect(await rows("SELECT page_key, answer, reason FROM pipeline_page_answers WHERE check_id = ?", check.id)).toEqual([{ page_key: keys[1], answer: "recapture", reason: "blur" }]);
    expect(await decision(12)).toMatchObject({ decision: "approved" });
    expect(await requests()).toEqual([]);
    expect(await stateOf(one)).toBe("prepared");
  };
  /** Finishes the check as `user`, with the review opened just before the batch is sent. */
  const finishAsReviewOpens = async (user: ProcessingWorld["steward"]) => {
    const { id, revision } = await lastCheck();
    const d = deps(world);
    const { batch } = d.db as any;
    const spy = vi.spyOn(d.db as any, "batch").mockImplementationOnce(async function (statements: unknown) {
      await review();
      return batch.call(d.db, statements);
    } as any);
    const out = await finishCheck(d, world.tenant, user, { checkId: id, revision, confirmed: true });
    expect(spy).toHaveBeenCalled();
    return out;
  };

  it("does not finish the check, keeps the answers, and finishes it after the review", async () => {
    await asked();
    const { taskId } = await review();
    expect(await finish()).toEqual({ ok: false, reason: "under_review" });
    await unfinished();
    await env.DB.prepare("UPDATE tasks SET state = 'done', closed_at = 1, review_required = 0 WHERE id = ?").bind(taskId).run();
    expect(await finish()).toEqual({ ok: true, outcome: "recapture" });
  });

  it("is refused by the batch when the review is opened after it was looked for", async () => {
    await asked();
    expect(await finishAsReviewOpens(world.steward)).toEqual({ ok: false, reason: "under_review" });
    await unfinished();
  });

  it("is refused by the batch for the person who has the check's task too", async () => {
    await asked();
    const holder = await person({ standing: "cataloguer" });
    await env.DB.prepare("UPDATE tasks SET state = 'in_progress', assignee_id = ?, assigned_by = ?, assigned_at = 1 WHERE subject_id = ?").bind(holder.id, world.steward.id, (await lastCheck()).id).run();
    expect(await finishAsReviewOpens(holder)).toEqual({ ok: false, reason: "under_review" });
    await unfinished();
  });

  it("does not hold a check that asks for no new capture", async () => {
    await finishRun(world, await run());
    await review();
    await answer(keys[1], "fine");
    expect(await finish()).toEqual({ ok: true, outcome: "accepted" });
  });
});

describe("a volume registered from a file", () => {
  it("takes no new capture, and its check is finished once an earlier answer is changed", async () => {
    await finishRun(world, await run());
    await answer(keys[1], "recapture", { reason: "blur" });
    await env.DB.prepare("UPDATE capture_deliveries SET route = 'file', scanner_id = NULL WHERE id = ?").bind(await currentDelivery(one)).run();
    await expect(answer(keys[0], "recapture", { reason: "blur" })).rejects.toThrow("registered_from_file");
    expect(await finish()).toEqual({ ok: false, reason: "registered_from_file" });
    expect((await lastCheck()).finished_at).toBeNull();
    expect(await rows("SELECT page_key, answer FROM pipeline_page_answers")).toEqual([{ page_key: keys[1], answer: "recapture" }]);
    expect(await stateOf(one)).toBe("prepared");
    await answer(keys[1], "fine");
    expect(await finish()).toEqual({ ok: true, outcome: "accepted" });
  });
});

describe("withdrawing", () => {
  it("gives the volume back, with a new check, while the unit has not read the request", async () => {
    const runId = await run();
    await finishRun(world, runId);
    await answer(keys[0], "defect", { note: "A stain" });
    await answer(keys[1], "recapture", { reason: "blur" });
    await finish();
    const first = await lastCheck();
    expect(await withdraw()).toEqual({ ok: true });
    expect(await stored()).toEqual({ state: "prepared", reopened_at: null, reopened_from: null, reopened_before: null });
    expect(await decision(12)).toEqual({ decision: "approved", reason: null, side: null });
    expect(await requests()).toMatchObject([{ state: "withdrawn", closed_by: world.steward.id }]);
    const again = await lastCheck();
    expect(again.id).not.toBe(first.id);
    expect(again).toMatchObject({ run_id: runId, pages: JSON.stringify([keys[1]]), finished_at: null });
    expect(await rows("SELECT page_key, answer, note FROM pipeline_page_answers WHERE check_id = ?", again.id)).toEqual([{ page_key: keys[0], answer: "defect", note: "A stain" }]);
    expect(await rows("SELECT state FROM tasks WHERE subject_id = ?", again.id)).toEqual([{ state: "backlog" }]);
    await answer(keys[1], "fine");
    expect(await finish()).toEqual({ ok: true, outcome: "accepted" });
  });

  it("puts back the opening's earlier decision, with its note, its person and its time, with the last request", async () => {
    const delivery = await currentDelivery(one);
    const whole = () => rows("SELECT decision, reason, side, note, problem, decided_by, decided_by_name, decided_at FROM capture_qc_decisions WHERE delivery_id = ? AND captua_record_id = 12", delivery);
    await env.DB.prepare("UPDATE capture_qc_decisions SET note = 'The stain is on the leaf itself', problem = 'dirt', decided_by = ?, decided_by_name = 'Test Reviewer', decided_at = 1234567 WHERE delivery_id = ? AND captua_record_id = 12")
      .bind(world.admin.id, delivery).run();
    const before = await whole();
    await sentBack([keys[1], keys[2]]);
    await withdraw(0);
    expect(await decision(12)).toMatchObject({ decision: "rejected" });
    expect(await withdraw(1)).toEqual({ ok: true });
    expect(await whole()).toEqual(before);
    expect(await stateOf(one)).toBe("prepared");
  });

  it("uses up the decision kept, when it is put back and when the request is met", async () => {
    const kept = () => rows("SELECT captua_record_id FROM capture_qc_prior_decisions");
    await sentBack([keys[1]]);
    expect(await kept()).toEqual([{ captua_record_id: 12 }]);
    await withdraw();
    expect(await kept()).toEqual([]);
    await answer(keys[1], "recapture", { reason: "blur" });
    expect(await finish()).toEqual({ ok: true, outcome: "recapture" });
    expect(await kept()).toEqual([{ captua_record_id: 12 }]);
    await retaken();
    expect(await kept()).toEqual([]);
  });

  it("is refused, with nothing written, when the note put back takes the delivery's notes over the cap", async () => {
    const delivery = await currentDelivery(one);
    await env.DB.prepare("UPDATE capture_qc_decisions SET note = ? WHERE delivery_id = ? AND captua_record_id = 12").bind("n".repeat(1000), delivery).run();
    await sentBack([keys[1]]);
    for (let i = 0; i < 125; i += 1) {
      await env.DB.prepare(`INSERT INTO capture_qc_requests (tenant_id, id, delivery_id, kind, after_record_id, note, requested_by, requested_by_name, requested_at, sent_at)
        VALUES (?, ?, ?, 'missing_opening', 14, ?, ?, 'Test Person', 1, 1)`).bind(world.tenant.id, `req-${i}`, delivery, "\u{10000}".repeat(2000), world.steward.id).run();
    }
    expect(await withdraw()).toEqual({ ok: false, reason: "notes_too_long" });
    expect(await requests()).toMatchObject([{ state: "open", closed_at: null }]);
    expect(await decision(12)).toMatchObject({ decision: "rejected" });
    expect(await rows("SELECT captua_record_id FROM capture_qc_prior_decisions")).toEqual([{ captua_record_id: 12 }]);
    expect(await stateOf(one)).toBe("received");
    await env.DB.prepare("DELETE FROM capture_qc_requests").run();
    expect(await withdraw()).toEqual({ ok: true });
    expect(await decision(12)).toMatchObject({ decision: "approved" });
  });

  it("waits for the last request, and keeps the rejection for the page still asked for", async () => {
    await sentBack([keys[1], keys[2]]);
    expect(await withdraw(0)).toEqual({ ok: true });
    expect(await stateOf(one)).toBe("received");
    expect(await decision(12)).toEqual({ decision: "rejected", reason: "blur", side: "right" });
    expect(await withdraw(1)).toEqual({ ok: true });
    expect(await stateOf(one)).toBe("prepared");
    expect(JSON.parse((await lastCheck()).pages).sort()).toEqual([keys[1], keys[2]].sort());
  });

  it("only closes the request once the unit has read it", async () => {
    await sentBack([keys[1]]);
    expect((await decisionsAnswer(world, REF)).status).toBe(200);
    expect(await withdraw()).toEqual({ ok: true });
    expect(await stateOf(one)).toBe("received");
    expect(await decision(12)).toMatchObject({ decision: "rejected" });
    expect(await requests()).toMatchObject([{ state: "withdrawn" }]);
    expect((await status(world, REF)).state).toBe("retakes_requested");
    expect(await withdraw()).toEqual({ ok: false, reason: "not_found" });
  });

  it.each([
    ["an opening was excluded", { captuaRecordId: 14, decision: "excluded" as const, turned: false }],
    ["a page was turned", { captuaRecordId: 14, decision: "approved" as const, turned: true }],
  ])("leaves the volume to be processed again when %s in the meantime", async (_, { turned, ...change }) => {
    await sentBack([keys[1]]);
    const [{ capture_id: captureId }] = await rows("SELECT capture_id FROM capture_images WHERE page_key = ?", keys[3]);
    await writeSet(world, one, [{ ...change, rotations: turned ? [{ captureId, role: "single", quarterTurns: 1 }] : [] }]);
    expect(await withdraw()).toEqual({ ok: true });
    expect(await decision(12)).toMatchObject({ decision: "approved" });
    expect(await stateOf(one)).toBe("received");
    expect((await lastCheck()).outcome).toBe("recapture");
    expect((await specOf(await run())).volumes[0].pages).toHaveLength(change.decision === "excluded" ? 3 : 4);
  });

  it("leaves the volume with capture while an opening is undecided", async () => {
    await sentBack([keys[1]]);
    expect((await decide([{ captuaRecordId: 14, decision: null }])).status).toBe(200);
    await withdraw();
    expect(await stateOf(one)).toBe("received");
    expect((await status(world, REF)).state).toBe("in_capture_qc");
  });

  it("never accepts the run when the first check kept a full image", async () => {
    const runId = await run();
    await finishRun(world, runId);
    await answer(keys[0], "full_image");
    await answer(keys[1], "recapture", { reason: "blur" });
    await finish();
    await withdraw();
    await answer(keys[0], "fine");
    await answer(keys[1], "fine");
    expect(await finish()).toEqual({ ok: true, outcome: "process_again" });
    expect(await stateOf(one)).toBe("prepared");
  });

  it("gives a volume reopened after publication back to prepared, not to published", async () => {
    await publish(world, one);
    world.clock.now += 1000;
    const reopenedAt = world.clock.now;
    await drizzle(env.DB).batch(reopenStatements(drizzle(env.DB), { tenantId: T, volumeId: one, now: reopenedAt }) as any);
    expect(await stored()).toEqual({ state: "received", reopened_at: reopenedAt, reopened_from: "published", reopened_before: null });
    await sentBack([keys[1]]);
    expect(await stored()).toMatchObject({ state: "received", reopened_from: "prepared", reopened_before: reopenedAt });
    await withdraw();
    expect(await stored()).toEqual({ state: "prepared", reopened_at: reopenedAt, reopened_from: null, reopened_before: null });
  });
});

describe("an opening whose new capture is still to come", () => {
  const AWAITED = { status: 409, error: "awaiting_retake" };
  const approve = (record: number) => decide([{ captuaRecordId: record, decision: "approved" }]);

  it("is neither approved nor cleared while the request is open", async () => {
    await sentBack([keys[1]]);
    expect(await approve(12)).toEqual(AWAITED);
    expect(await decide([{ captuaRecordId: 12, decision: null }])).toEqual(AWAITED);
    expect((await approve(14)).status).toBe(200);
  });

  it("is not approved or processed when the request was withdrawn after the unit read it", async () => {
    await sentBack([keys[1]]);
    await decisionsAnswer(world, REF);
    await withdraw();
    expect(await requests()).toMatchObject([{ state: "withdrawn", taken_back: 0 }]);
    expect(await approve(12)).toEqual(AWAITED);
    // An approval written some other way does not send it to be processed.
    await writeSet(world, one, [{ captuaRecordId: 12, decision: "approved" }]);
    const process = async () => (await processVolumes(deps(world), world.tenant, world.steward, { volumeIds: [one] }))[0];
    expect(await process()).toMatchObject({ ok: false, reason: "not_approved" });
    await writeSet(world, one, [{ captuaRecordId: 12, decision: "excluded" }]);
    expect(await process()).toMatchObject({ ok: true });
  });

  it("can be approved again once the unit has answered without a new image and the request is withdrawn", async () => {
    await sentBack([keys[0], keys[1]]);
    await retaken();
    expect(await approve(11)).toEqual(AWAITED);
    expect((await approve(12)).status).toBe(200);
    await withdraw(0);
    expect((await approve(11)).status).toBe(200);
  });
});

describe("a request on the published volume's page", () => {
  /** The volume, published and sent back by a page check, with a request on a published page waiting. */
  async function overlapping(): Promise<{ runId: string; send: () => ReturnType<typeof sendDueRequests>; withdrawPublished: () => ReturnType<typeof withdrawRetakeRequest> }> {
    await publish(world, one);
    const vol = await catalogue(world, one, 4);
    world.clock.now += 1000;
    const again = (id: string, page: number) =>
      insertRow("retake_requests", {
        id, tenant_id: T, volume_id: vol, page_id: `${vol}-p${page}`, problem: "blur", requested_by: world.admin.id, requested_at: world.clock.now,
        stage: "queued", kind: "replace", sent_by: world.admin.id,
      });
    const send = () => sendDueRequests(deps(world), { limit: 5, budget: 500 });
    await again("first", 3);
    expect(await send()).toEqual({ sent: 1, returned: 0 });
    await retaken();
    await writeSet(world, one, [11, 12, 14].map((captuaRecordId) => ({ captuaRecordId, decision: "approved" as const })));
    const runId = await sentBack([keys[0]]);
    await again("second", 4);
    return {
      runId,
      send,
      withdrawPublished: () => {
        world.clock.now += 1000;
        return withdrawRetakeRequest(deps(world), world.tenant, world.admin, { requestId: "second" });
      },
    };
  }

  it("waits while the volume is back in capture for a page check", async () => {
    const { runId, send } = await overlapping();
    expect(await send()).toEqual({ sent: 0, returned: 0 });
    expect(await rows("SELECT stage FROM retake_requests WHERE id = 'second'")).toEqual([{ stage: "queued" }]);
    await withdraw();
    expect(await stateOf(one)).toBe("prepared");
    expect(await lastCheck()).toMatchObject({ run_id: runId, pages: JSON.stringify([keys[0]]), finished_at: null });
  });

  it("and the check's own request can be withdrawn in either order", async () => {
    for (const order of ["check first", "published first"]) {
      world = await processingWorld([REF]);
      one = world.volumes[REF];
      const saved = await saveLevelSettings(deps(world), world.tenant, world.steward, { descriptionId: SECTION, bound: true, background: "dark", material: "tonal" });
      expect(saved.ok).toBe(true);
      const { runId, send, withdrawPublished } = await overlapping();
      const both = [() => withdraw(), withdrawPublished];
      for (const go of order === "check first" ? both : both.reverse()) expect(await go(), order).toEqual({ ok: true });
      expect([await stateOf(one), (await requests()).map((r) => r.state)], order).toEqual(["prepared", ["withdrawn"]]);
      expect(await lastCheck(), order).toMatchObject({ run_id: runId, pages: JSON.stringify([keys[0]]), finished_at: null, superseded_at: null });
      expect(await rows("SELECT state FROM retake_requests WHERE id = 'second'"), order).toEqual([{ state: "withdrawn" }]);
      expect(await send(), order).toEqual({ sent: 0, returned: 0 });
      expect(await stateOf(one), order).toBe("prepared");
      expect(await decision(11), order).toMatchObject({ decision: "approved" });
    }
  });
});

describe("Retakes", () => {
  it("keeps a request as sent, to be withdrawn, when a delivery left its image as it was", async () => {
    await sentBack([keys[0], keys[1]]);
    await retaken();
    expect(await loadCaptureRequests(drizzle(env.DB), T, true, world.clock.now)).toMatchObject([{ checkedPage: keys[0], status: "sent" }]);
  });

  it("lists the open requests with their page and who asked, for those who work in capture", async () => {
    await sentBack([keys[1]]);
    const db = drizzle(env.DB);
    expect(await loadCaptureRequests(db, T, true, world.clock.now)).toMatchObject([
      { referenceCode: REF, pagePosition: 2, checkedPage: keys[1], problem: "blur", askedBy: world.steward.name, status: "sent", captua: true },
    ]);
    expect(await loadCaptureRequests(db, T, false, world.clock.now)).toEqual([]);
    await withdraw();
    expect(await loadCaptureRequests(db, T, true, world.clock.now)).toEqual([]);
  });

  it("gives the page the number it had in the check, without the openings left out and whatever changes since", async () => {
    await writeSet(world, one, [{ captuaRecordId: 11, decision: "excluded" }]);
    await sentBack([keys[1]]);
    const listed = async () => (await loadCaptureRequests(drizzle(env.DB), T, true, world.clock.now)).map((r) => [r.checkedPage, r.pagePosition]);
    expect(await listed()).toEqual([[keys[1], 1]]);
    await writeSet(world, one, [{ captuaRecordId: 11, decision: "approved" }]);
    expect(await listed()).toEqual([[keys[1], 1]]);
  });

  it("does not withdraw another workspace's request", async () => {
    await sentBack([keys[1]]);
    expect(await withdrawCaptureRequest(deps(world), { id: "another-tenant" }, world.steward, { requestId: (await requests())[0].id })).toEqual({ ok: false, reason: "not_found" });
    expect(await requests()).toMatchObject([{ state: "open" }]);
  });
});

// @version v0.12.0
