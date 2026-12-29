/**
 * Tests — changing the pages of a published volume
 *
 * This suite takes a captured volume through a run, its check and its
 * publication, and changes its pages
 * (`app/lib/pipeline/volume-changes.server.ts`). It pins:
 *
 *   - each mark, what it needs and when it is offered; two people marking
 *     from one revision, and a write from the page of an earlier run; a
 *     mark taken away, and the list discarded;
 *   - when nothing can be marked or sent, and who may;
 *   - a send with a new capture, whose other marks wait for the next run,
 *     and one without, whose run starts at once, or does not and leaves
 *     the volume to be processed;
 *   - a new capture refused while a capture QC task holds the delivery,
 *     and for a volume registered from a file; and asked for of the
 *     page's own image when another one has its page key;
 *   - the volume processed again, only with newer settings or a runner
 *     whose version is a later one;
 *   - the refusals a retake request has too;
 *   - a new capture withdrawn, which gives the volume back to
 *     `published`, unless a new run is still asked for; and a page flag on
 *     the same opening, in whatever order the two are withdrawn;
 *   - the decision an opening had before anything was asked of it, put
 *     back with the last request withdrawn;
 *   - that the publication, its pages and its images are the same until
 *     the next one;
 *   - the check of the new run, which asks for the pages that changed.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { catalogue, currentDelivery, decisionsAnswer, deliver, manifest, rows, status, volume, writeSet } from "../helpers/capture-world";
import { insertRow } from "../helpers/media-pipeline";
import { giveQcReview } from "../helpers/qc-review";
import { deps, digestOf, finishRun, passGate, processingWorld, publishProcessed, report, SECTION, specOf, stateOf, type ProcessingWorld, type WorldDeps } from "../helpers/processing-world";
import { loadCaptureRequests, withdrawCaptureRequest } from "../../app/lib/capture/capture-requests.server";
import { reopenStatements } from "../../app/lib/capture/reopen.server";
import { sendDueRequests, withdrawRetakeRequest } from "../../app/lib/capture/retake-requests.server";
import { loadCaptureVolumes } from "../../app/lib/capture/screens.server";
import { answerPage, finishCheck } from "../../app/lib/pipeline/page-check.server";
import { processVolumes } from "../../app/lib/pipeline/process.server";
import { saveLevelSettings } from "../../app/lib/pipeline/settings.server";
import { discardChanges, markPage, readChangeList, sendChanges, volumeChangesAction, type MarkInput } from "../../app/lib/pipeline/volume-changes.server";
import type { User } from "../../app/context";

const REF = "co-test-001";
let world: ProcessingWorld;
let one: string;
let first: string;
/** The pages: a single, the two of a spread, and a single. */
let keys: string[];
const db = () => drizzle(env.DB);
beforeAll(applyMigrations);
beforeEach(async () => {
  world = await processingWorld([REF]);
  one = world.volumes[REF];
  await settings("dark");
  keys = (await rows("SELECT page_key FROM pipeline_volume_pages WHERE pipeline_volume_id = ? ORDER BY seq", one)).map((r) => r.page_key);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  first = await run();
  await checked({ [keys[3]]: { answer: "defect", note: "A stain" } });
  await publishProcessed(world, one);
});

/** New settings of the volume's level, with their pass. */
async function settings(background: "dark" | "light") {
  const saved = await saveLevelSettings(deps(world), world.tenant, world.steward, { descriptionId: SECTION, bound: true, background, material: "tonal" });
  if (!saved.ok) throw new Error(saved.reason);
  await passGate(world, saved.declarationId);
}
async function reported(runId: string, digests?: Record<string, string>) {
  expect((await report(world, runId, one, { digests })).status).toBe(200);
  await finishRun(world, runId);
}
async function run(digests?: Record<string, string>): Promise<string> {
  world.clock.now += 1000;
  const [r] = await processVolumes(deps(world), world.tenant, world.steward, { volumeIds: [one] });
  if (!r.ok) throw new Error(r.reason);
  await reported(r.runId, digests);
  return r.runId;
}
/** The last run started, reported or not. */
const lastRun = async () => (await rows("SELECT id FROM pipeline_runs ORDER BY created_at DESC, rowid DESC LIMIT 1"))[0].id as string;
const lastCheck = async () => (await rows("SELECT * FROM pipeline_page_checks WHERE pipeline_volume_id = ? AND origin = 'run' ORDER BY created_at DESC, rowid DESC LIMIT 1", one))[0];
/** Answers and finishes the last run's check. */
async function checked(answers: Record<string, any> = {}) {
  const check = await lastCheck();
  let { revision } = check;
  for (const [pageKey, a] of Object.entries(answers)) {
    const out = await answerPage(deps(world), world.tenant, world.steward, { checkId: check.id, pageKey, revision, ...a });
    if (!out.ok) throw new Error(out.reason);
    revision = out.revision;
  }
  expect(await finishCheck(deps(world), world.tenant, world.steward, { checkId: check.id, revision, confirmed: true })).toEqual({ ok: true, outcome: "accepted" });
}
const seen = async () => {
  const list = await readChangeList(db(), T, one);
  const [{ last_run_id }] = await rows("SELECT last_run_id FROM pipeline_volumes WHERE id = ?", one);
  return { runId: last_run_id as string, listId: list?.id ?? null, revision: list?.revision ?? 0 };
};
const mark = async (pageKey: string, change: MarkInput["change"], extra: Partial<MarkInput> & { user?: User } = {}) => {
  const { user, ...rest } = extra;
  world.clock.now += 1000;
  return markPage(deps(world), world.tenant, user ?? world.steward, { volumeId: one, ...(await seen()), pageKey, change, ...rest });
};
const marked = async (...args: Parameters<typeof mark>) => expect(await mark(...args)).toMatchObject({ ok: true });
const send = async (over: Parameters<typeof deps>[1] = {}, at: Partial<{ runId: string; listId: string | null; revision: number }> = {}) => {
  world.clock.now += 1000;
  return sendChanges(deps(world, over), world.tenant, world.steward, { volumeId: one, ...(await seen()), ...at });
};
const marks = async () => (await readChangeList(db(), T, one))?.marks.map((m) => [m.pageKey, m.change]) ?? null;
const stored = async () => (await rows("SELECT state, reopened_at, reopened_from, reopened_before FROM pipeline_volumes WHERE id = ?", one))[0];
const requests = () => rows("SELECT * FROM pipeline_capture_requests ORDER BY page_key");
const withdraw = async (index = 0) => {
  world.clock.now += 1000;
  return withdrawCaptureRequest(deps(world), world.tenant, world.steward, { requestId: (await requests())[index].id });
};
const decision = async (record: number) =>
  (await rows("SELECT decision, reason, side, note FROM capture_qc_decisions WHERE delivery_id = ? AND captua_record_id = ?", await currentDelivery(one), record))[0];
/** The whole decision of an opening, with whose it is and when. */
const standing = async (record: number) =>
  (await rows("SELECT decision, reason, side, note, problem, decided_by, decided_by_name, decided_at FROM capture_qc_decisions WHERE delivery_id = ? AND captua_record_id = ?", await currentDelivery(one), record))[0];
/** Gives an opening's approval a note, a problem, a reviewer and a time of its own; returns it. */
async function reviewed(record: number, note = "The stain is on the leaf itself") {
  const reviewer = await world.person({ name: "Test Reviewer", standing: "reviewer" });
  await env.DB.prepare("UPDATE capture_qc_decisions SET note = ?, problem = 'dirt', decided_by = ?, decided_by_name = 'Test Reviewer', decided_at = 1234567 WHERE delivery_id = ? AND captua_record_id = ?")
    .bind(note, reviewer.id, await currentDelivery(one), record).run();
  return standing(record);
}
const approveAll = async () => writeSet(world, one, [11, 12, 14].map((captuaRecordId) => ({ captuaRecordId, decision: "approved" as const })));
/** The pages a run was told to keep whole. */
const wholeIn = async (runId: string) =>
  ((await specOf(runId)).volumes[0].recipe.page_overrides as Array<Record<string, any>>).filter((o) => o.stage === "render").map((o) => o.page_key);
/** What readers see of the volume, which only a publication changes. */
const shown = async () => ({
  publications: await rows("SELECT * FROM pipeline_publications ORDER BY id"),
  pages: await rows("SELECT * FROM pipeline_published_pages ORDER BY publication_id, seq"),
  images: await rows("SELECT v.current_tile_root, d.iiif_manifest_url, d.has_digital FROM pipeline_volumes v JOIN descriptions d ON d.id = v.description_id WHERE v.id = ?", one),
});

describe("marking", () => {
  it("opens one list over the last run, which files no task, and keeps each mark in it", async () => {
    const tasks = await rows("SELECT id FROM tasks");
    expect(await mark(keys[1], "recapture", { reason: "blur", note: "  The corner is soft. " })).toEqual({ ok: true, listId: expect.any(String), revision: 1 });
    expect(await mark(keys[0], "full_image")).toMatchObject({ ok: true, revision: 2 });
    const list = await readChangeList(db(), T, one);
    expect(list).toEqual({
      id: list!.id, runId: first, revision: 2,
      marks: [
        { pageKey: keys[0], change: "full_image", reason: null, note: null },
        { pageKey: keys[1], change: "recapture", reason: "blur", note: "The corner is soft." },
      ].sort((a, b) => (a.pageKey < b.pageKey ? -1 : 1)),
    });
    expect(await rows("SELECT origin, pages, finished_at FROM pipeline_page_checks WHERE id = ?", list!.id)).toEqual([{ origin: "change", pages: null, finished_at: null }]);
    expect(await rows("SELECT id FROM tasks")).toEqual(tasks);
    expect(await rows("SELECT page_key FROM pipeline_page_settings")).toEqual([]);
    expect(await stateOf(one)).toBe("published");
  });

  it("asks for the reason of a new capture, and for a note when the reason is another", async () => {
    expect(await mark(keys[1], "recapture")).toEqual({ ok: false, reason: "reason_required" });
    expect(await mark(keys[1], "recapture", { reason: "other", note: " " })).toEqual({ ok: false, reason: "note_required" });
    expect(await mark("no-such-page", "recapture", { reason: "blur" })).toEqual({ ok: false, reason: "unknown_page" });
    expect(await marks()).toBeNull();
  });

  it("offers the full image of a cropped page, and a new crop of a page kept whole", async () => {
    expect(await mark(keys[0], "crop_again")).toEqual({ ok: false, reason: "not_offered" });
    const [{ sha256 }] = await rows("SELECT sha256 FROM pipeline_volume_pages WHERE page_key = ?", keys[0]);
    await insertRow("pipeline_page_settings", {
      tenant_id: T, pipeline_volume_id: one, page_key: keys[0], image_sha256: sha256, setting: "full_image", check_id: (await lastCheck()).id, set_by: world.steward.id, set_at: 1,
    });
    expect(await mark(keys[0], "full_image")).toEqual({ ok: false, reason: "not_offered" });
    await marked(keys[0], "crop_again");
  });

  it("refuses the second of two people who mark from one revision", async () => {
    await marked(keys[0], "full_image");
    const at = await seen();
    expect(await mark(keys[1], "full_image", at)).toMatchObject({ ok: true, revision: 2 });
    expect(await mark(keys[3], "full_image", at)).toEqual({ ok: false, reason: "changed" });
    expect(await mark(keys[3], "full_image", { listId: null, revision: 0 })).toEqual({ ok: false, reason: "changed" });
    expect((await marks())!.map(([k]) => k).sort()).toEqual([keys[0], keys[1]].sort());
  });

  it("opens one list when two people mark first at once", async () => {
    const at = { volumeId: one, runId: first, listId: null, revision: 0, change: "full_image" as const };
    const both = await Promise.all([keys[0], keys[1]].map((pageKey) => markPage(deps(world), world.tenant, world.steward, { ...at, pageKey })));
    expect(both.map((r) => r.ok).sort()).toEqual([false, true]);
    expect(await marks()).toHaveLength(1);
  });

  it("refuses every write made from the page of an earlier run", async () => {
    const early = { runId: first, listId: null, revision: 0 };
    world.clock.now += 1000;
    await db().batch(reopenStatements(db(), { tenantId: T, volumeId: one, now: world.clock.now }) as any);
    await run();
    await publishProcessed(world, one);
    expect(await mark(keys[1], "recapture", { reason: "blur", ...early })).toEqual({ ok: false, reason: "changed" });
    await settings("light");
    expect(await send({}, early)).toEqual({ ok: false, reason: "changed" });
    await marked(keys[0], "full_image");
    const now = await seen();
    expect(await send({}, { runId: first })).toEqual({ ok: false, reason: "changed" });
    expect(await discardChanges(deps(world), world.tenant, world.steward, { volumeId: one, ...now, runId: first })).toEqual({ ok: false, reason: "changed" });
    expect(await marks()).toHaveLength(1);
    expect(await stateOf(one)).toBe("published");
  });

  it("takes a mark away, and the list with the last one", async () => {
    await marked(keys[0], "full_image");
    await marked(keys[1], "full_image");
    expect(await mark(keys[0], null)).toMatchObject({ ok: true, revision: 3 });
    expect(await marks()).toEqual([[keys[1], "full_image"]]);
    expect(await mark(keys[1], null)).toEqual({ ok: true, listId: null, revision: 0 });
    expect(await rows("SELECT id FROM pipeline_page_checks WHERE origin = 'change'")).toEqual([]);
    await marked(keys[1], "full_image");
  });

  it("discards the list at the revision seen", async () => {
    await marked(keys[0], "full_image");
    const at = await seen();
    await marked(keys[1], "full_image");
    const discard = (s: typeof at) => discardChanges(deps(world), world.tenant, world.steward, { volumeId: one, ...s });
    expect(await discard(at)).toEqual({ ok: false, reason: "changed" });
    expect(await discard(await seen())).toEqual({ ok: true });
    expect(await marks()).toBeNull();
    expect(await rows("SELECT a.page_key FROM pipeline_page_answers a JOIN pipeline_page_checks c ON c.id = a.check_id WHERE c.origin = 'change'")).toEqual([]);
  });
});

describe("when nothing can be changed", () => {
  const set = (assignment: string) => env.DB.prepare(`UPDATE pipeline_volumes SET ${assignment} WHERE id = ?`).bind(one).run();

  it.each(["received", "prepared", "ready"])("refuses a volume in %s", async (state) => {
    await set(`state = '${state}'`);
    expect(await mark(keys[0], "full_image")).toEqual({ ok: false, reason: "not_published" });
    expect(await send()).toEqual({ ok: false, reason: "not_published" });
  });

  it("refuses one a run holds, and one without a capture delivery", async () => {
    await env.DB.prepare("UPDATE pipeline_runs SET status = 'running', token_revoked_at = NULL, completed_at = NULL, token_expires_at = ? WHERE id = ?").bind(world.clock.now + 1e9, first).run();
    await set(`held_by_run_id = '${first}'`);
    expect(await mark(keys[0], "full_image")).toEqual({ ok: false, reason: "run_open" });
    await set("held_by_run_id = NULL");
    await env.DB.prepare("UPDATE capture_deliveries SET state = 'superseded', superseded_by = id, superseded_at = 1").run();
    expect(await mark(keys[0], "recapture", { reason: "blur" })).toEqual({ ok: false, reason: "no_delivery" });
    expect(await send()).toEqual({ ok: false, reason: "no_delivery" });
  });

  it("takes no new capture for a volume registered from a file, and the changes that need only processing", async () => {
    await marked(keys[1], "recapture", { reason: "blur" });
    await env.DB.prepare("UPDATE capture_deliveries SET route = 'file', scanner_id = NULL WHERE id = ?").bind(await currentDelivery(one)).run();
    expect(await send()).toEqual({ ok: false, reason: "registered_from_file" });
    expect(await marks()).toEqual([[keys[1], "recapture"]]);
    expect(await stateOf(one)).toBe("published");
    expect(await mark(keys[1], null)).toMatchObject({ ok: true });
    expect(await mark(keys[1], "recapture", { reason: "blur" })).toEqual({ ok: false, reason: "registered_from_file" });
    await marked(keys[1], "full_image");
    expect(await send()).toEqual({ ok: true, outcome: "process_again", notStarted: null });
  });

  it("keeps a list left open when the volume is reopened another way, to be discarded and not sent", async () => {
    await marked(keys[0], "full_image");
    world.clock.now += 1000;
    await db().batch(reopenStatements(db(), { tenantId: T, volumeId: one, now: world.clock.now }) as any);
    expect(await send()).toEqual({ ok: false, reason: "not_published" });
    // Published again from another run, the list is of the earlier version.
    await run();
    await publishProcessed(world, one);
    expect(await send()).toEqual({ ok: false, reason: "other_version" });
    expect(await mark(keys[1], "full_image")).toEqual({ ok: false, reason: "other_version" });
    expect(await marks()).toEqual([[keys[0], "full_image"]]);
    expect(await discardChanges(deps(world), world.tenant, world.steward, { volumeId: one, ...(await seen()) })).toEqual({ ok: true });
    await marked(keys[1], "full_image");
  });

  it("is open to the federation's stewards only", async () => {
    const other = await world.person({ name: "Test Cataloguer", isAdmin: false, standing: "reviewer" });
    await expect(mark(keys[0], "full_image", { user: other })).rejects.toMatchObject({ status: 403 });
    await expect(sendChanges(deps(world), world.tenant, other, { volumeId: one, ...(await seen()) })).rejects.toMatchObject({ status: 403 });
    await expect(discardChanges(deps(world), world.tenant, other, { volumeId: one, ...(await seen()) })).rejects.toMatchObject({ status: 403 });
    await expect(markPage(deps(world), { ...world.tenant, mediaPipelineEnabled: false } as any, world.steward, { volumeId: one, runId: first, listId: null, revision: 0, pageKey: keys[0], change: "full_image" })).rejects.toMatchObject({ status: 404 });
    await expect(markPage(deps(world), world.tenant, world.steward, { volumeId: "elsewhere", runId: first, listId: null, revision: 0, pageKey: keys[0], change: "full_image" })).rejects.toMatchObject({ status: 404 });
  });
});

describe("sending a new capture", () => {
  it("sends the volume back to the scanner and keeps the other marks for the run after the retake", async () => {
    await marked(keys[1], "recapture", { reason: "blur", note: "The corner is soft" });
    await marked(keys[0], "full_image");
    const list = await seen();
    const sent = world.sent.length;
    expect(await send()).toEqual({ ok: true, outcome: "recapture", notStarted: null });
    expect(world.sent).toHaveLength(sent);
    expect(await stored()).toEqual({ state: "received", reopened_at: world.clock.now, reopened_from: "published", reopened_before: null });
    expect(await rows("SELECT outcome, confirmed_by, finished_at FROM pipeline_page_checks WHERE id = ?", list.listId)).toEqual([
      { outcome: "recapture", confirmed_by: world.steward.id, finished_at: world.clock.now },
    ]);
    expect(await decision(12)).toEqual({ decision: "rejected", reason: "blur", side: "left", note: "The corner is soft" });
    expect(await requests()).toMatchObject([{ page_key: keys[1], check_id: list.listId, state: "open", position: 2 }]);
    expect((await status(world, REF)).state).toBe("retakes_requested");
    expect((await loadCaptureRequests(db(), T, true, world.clock.now)).map((r) => [r.pagePosition, r.status])).toEqual([[2, "sent"]]);
    expect(await rows("SELECT page_key FROM pipeline_page_settings")).toEqual([{ page_key: keys[0] }]);
    expect(await rows("SELECT json_extract(details, '$.outcome') AS outcome FROM audit_log WHERE json_extract(details, '$.step') = 'volume_changes_sent'")).toEqual([{ outcome: "recapture" }]);

    await deliver(world, manifest([volume(REF, { noRejected: true, retaken: true })]));
    expect(await requests()).toMatchObject([{ state: "met" }]);
    await approveAll();
    expect(await wholeIn(await run())).toEqual([keys[0]]);
  });

  it("counts the reasons it names in the length of the note", async () => {
    await marked(keys[1], "recapture", { reason: "blur", note: "a".repeat(995) });
    await marked(keys[2], "recapture", { reason: "glare", note: "b".repeat(995) });
    expect(await send()).toEqual({ ok: false, reason: "opening_notes_too_long" });
    await marked(keys[2], "recapture", { reason: "glare", note: "b".repeat(980) });
    expect(await send()).toMatchObject({ ok: true, outcome: "recapture" });
    expect((await decision(12)).note.startsWith("blur, glare\naaa")).toBe(true);
  });

  it("refuses notes too long for the opening, and keeps the list", async () => {
    await marked(keys[1], "recapture", { reason: "blur", note: "a".repeat(1500) });
    await marked(keys[2], "recapture", { reason: "blur", note: "b".repeat(1500) });
    expect(await send()).toEqual({ ok: false, reason: "opening_notes_too_long" });
    expect(await stateOf(one)).toBe("published");
    expect(await marks()).toHaveLength(2);
  });
});

describe("a new capture and the review of the capture", () => {
  it("is refused while a capture QC task holds the delivery, and the marks are kept", async () => {
    await marked(keys[1], "recapture", { reason: "blur" });
    const before = await standing(12);
    const { taskId } = await giveQcReview({ tenantId: T, volumeId: one, userId: world.admin.id, state: "in_review" });
    expect(await send()).toEqual({ ok: false, reason: "under_review" });
    expect(await standing(12)).toEqual(before);
    expect(await marks()).toEqual([[keys[1], "recapture"]]);
    expect(await stateOf(one)).toBe("published");
    await env.DB.prepare("UPDATE tasks SET state = 'done', closed_at = 1, review_required = 0 WHERE id = ?").bind(taskId).run();
    expect(await send()).toMatchObject({ ok: true, outcome: "recapture" });
  });

  it("is refused by the batch when the task is opened after it was looked for", async () => {
    await marked(keys[1], "recapture", { reason: "blur" });
    const d = deps(world);
    const { batch } = d.db as any;
    const spy = vi.spyOn(d.db as any, "batch").mockImplementationOnce(async function (this: unknown, statements: unknown) {
      await giveQcReview({ tenantId: T, volumeId: one, userId: world.admin.id, state: "in_review" });
      return batch.call(d.db, statements);
    } as any);
    expect(await send({ db: d.db })).toMatchObject({ ok: false });
    expect(spy).toHaveBeenCalled();
    expect(await decision(12)).toMatchObject({ decision: "approved" });
    expect(await marks()).toHaveLength(1);
    expect(await stateOf(one)).toBe("published");
  });

  it("does not stop the changes that need only processing", async () => {
    await marked(keys[0], "full_image");
    await giveQcReview({ tenantId: T, volumeId: one, userId: world.admin.id, state: "in_review" });
    expect(await send()).toMatchObject({ ok: true, outcome: "process_again" });
  });

  it.each(["rejected", "in_review"])("asks for the page's own image when another one, %s, has its page key", async (recordStatus) => {
    const delivery = await currentDelivery(one);
    const [image] = await rows("SELECT * FROM capture_images WHERE delivery_id = ? AND page_key = ?", delivery, keys[1]);
    for (const [captureId, record] of [["0-before", 1], ["z-after", 99]] as const) {
      await insertRow("capture_images", {
        ...image, id: captureId, capture_id: captureId, captua_record_id: record, role: "single", record_status: recordStatus,
        capture_key: `other/${captureId}.jpg`, preview_key: null, preview_sha256: null, capture_sha256: "e".repeat(64),
      });
    }
    await marked(keys[1], "recapture", { reason: "blur" });
    expect(await send()).toMatchObject({ ok: true, outcome: "recapture" });
    expect(await requests()).toMatchObject([{ page_key: keys[1], captua_record_id: 12, role: "left", image_sha256: image.capture_sha256 }]);
    expect(await decision(12)).toMatchObject({ decision: "rejected", side: "left" });
    expect(await decision(99)).toBeUndefined();
  });
});

describe("sending without a new capture", () => {
  it("starts the new run at once, with the page as asked", async () => {
    await marked(keys[0], "full_image");
    expect(await send()).toEqual({ ok: true, outcome: "process_again", notStarted: null });
    const second = await lastRun();
    expect(second).not.toBe(first);
    expect(await wholeIn(second)).toEqual([keys[0]]);
    expect(await stored()).toMatchObject({ state: "received", reopened_from: "published" });
    // The run counts as one that has taken the volume since: no newer manifest is accepted.
    await expect(deliver(world, manifest([volume(REF, { noRejected: true, retaken: true })]))).rejects.toThrow(/409/);
  });

  it("leaves the volume to be processed when the run cannot start, and gives the reason", async () => {
    await marked(keys[0], "full_image");
    await env.DB.prepare("UPDATE pipeline_volumes SET restricted = 1 WHERE id = ?").bind(one).run();
    expect(await send()).toEqual({ ok: true, outcome: "process_again", notStarted: "restricted" });
    expect(await stored()).toMatchObject({ state: "received", reopened_from: "published" });
    await env.DB.prepare("UPDATE pipeline_volumes SET restricted = 0 WHERE id = ?").bind(one).run();
    const [row] = await loadCaptureVolumes(db(), T, world.clock.now, world.scriptVersion);
    expect(row).toMatchObject({ state: "approved" });
    // Decisions saved again in capture QC do not give it back to `published`.
    await approveAll();
    expect(await stateOf(one)).toBe("received");
    expect(await wholeIn(await run())).toEqual([keys[0]]);
  });

  it("says so when the start fails", async () => {
    await marked(keys[0], "full_image");
    const broken = { putSpec: async () => { throw new Error("no bucket"); }, presignGet: async () => "https://x.test/" };
    expect(await send({ specStore: broken as unknown as WorldDeps["specStore"] })).toEqual({ ok: true, outcome: "process_again", notStarted: "not_started" });
    expect(await stateOf(one)).toBe("received");
  });
});

describe("processing the volume again", () => {
  it("is refused while its settings and the runner are those it was published with", async () => {
    expect(await send()).toEqual({ ok: false, reason: "not_offered" });
    expect(await stateOf(one)).toBe("published");
  });

  it("starts a run with newer settings", async () => {
    await settings("light");
    expect(await send()).toEqual({ ok: true, outcome: "process_again", notStarted: null });
    expect((await specOf(await lastRun())).volumes[0].recipe.capture.background).toBe("light");
    expect(await rows("SELECT origin, outcome FROM pipeline_page_checks WHERE origin = 'change'")).toEqual([{ origin: "change", outcome: "process_again" }]);
  });

  it("starts a run on a newer runner", async () => {
    world.scriptVersion = "v1.9.9";
    expect(await send()).toMatchObject({ ok: true, outcome: "process_again" });
  });

  it.each(["v1.8.0", "v1.9.0", "v0.99.99", "v1.9.1", "", "main"])("is not offered on the runner %j, which is not newer than v1.9.1", async (version) => {
    world.scriptVersion = version;
    expect(await send()).toEqual({ ok: false, reason: "not_offered" });
    expect(await stateOf(one)).toBe("published");
  });

  it("compares the numbers of the versions, not their text", async () => {
    world.scriptVersion = "v1.10.0";
    expect(await send()).toMatchObject({ ok: true, outcome: "process_again" });
  });

  it("is refused when somebody has marked a page meanwhile", async () => {
    await settings("light");
    await marked(keys[0], "full_image");
    expect(await send({}, { listId: null, revision: 0 })).toEqual({ ok: false, reason: "changed" });
  });
});

describe("a send the next publication would refuse", () => {
  beforeEach(async () => {
    await marked(keys[0], "full_image");
  });
  const refused = async (reason: string) => {
    expect(await send()).toEqual({ ok: false, reason });
    expect(await stateOf(one)).toBe("published");
    expect(await marks()).toHaveLength(1);
  };

  it("is refused when the cataloguing volume shows another manifest or other pages", async () => {
    const id = await catalogue(world, one, 4);
    await env.DB.prepare("UPDATE volumes SET manifest_url = 'https://manifests.example.org/other' WHERE id = ?").bind(id).run();
    await refused("cataloguing_volume_differs");
    await env.DB.prepare("UPDATE volumes SET manifest_url = (SELECT canonical_url || '#1' FROM pipeline_publications) WHERE id = ?").bind(id).run();
    await env.DB.prepare("DELETE FROM volume_pages WHERE id = ?").bind(`${id}-p4`).run();
    await refused("pages_differ");
  });

  it("is refused when the volume's pages are not those published", async () => {
    await env.DB.prepare("UPDATE pipeline_published_pages SET quarter_turns = 1 WHERE page_key = ?").bind(keys[3]).run();
    await refused("pages_differ");
  });

  it("is refused when a marked page is no longer in the volume", async () => {
    await env.DB.prepare("UPDATE pipeline_page_answers SET page_key = 'gone' WHERE check_id = ?").bind((await seen()).listId).run();
    await refused("changed");
  });
});

describe("withdrawing the new capture", () => {
  it("gives the volume back to published as it was, without a new check", async () => {
    const before = await shown();
    await marked(keys[1], "recapture", { reason: "blur" });
    await marked(keys[2], "recapture", { reason: "glare" });
    await send();
    const checks = await rows("SELECT id FROM pipeline_page_checks");
    expect(await withdraw(0)).toEqual({ ok: true });
    expect(await stateOf(one)).toBe("received");
    expect(await withdraw(1)).toEqual({ ok: true });
    expect(await stored()).toEqual({ state: "published", reopened_at: null, reopened_from: null, reopened_before: null });
    expect(await decision(12)).toMatchObject({ decision: "approved" });
    expect(await rows("SELECT id FROM pipeline_page_checks")).toEqual(checks);
    expect(await shown()).toEqual(before);
    await marked(keys[1], "recapture", { reason: "blur" });
  });

  it("puts the opening's earlier decision back, with its note, its person and its time, once nothing is asked of it", async () => {
    const before = await reviewed(12);
    await marked(keys[1], "recapture", { reason: "blur" });
    await marked(keys[2], "recapture", { reason: "glare" });
    await send();
    await withdraw(0);
    expect(await decision(12)).toMatchObject({ decision: "rejected", reason: "glare" });
    await withdraw(1);
    expect(await standing(12)).toEqual(before);
    expect(await stateOf(one)).toBe("published");
    // The same again: what is kept is the decision as it then stood.
    const later = await reviewed(12, "Another note");
    await marked(keys[1], "recapture", { reason: "blur" });
    await send();
    await withdraw((await requests()).findIndex((r) => r.state === "open"));
    expect(await standing(12)).toEqual(later);
    expect(await stateOf(one)).toBe("published");
  });

  it("leaves a decision someone has saved since", async () => {
    await reviewed(12);
    await marked(keys[1], "recapture", { reason: "blur" });
    await send();
    await writeSet(world, one, [{ captuaRecordId: 12, decision: "approved", note: "Seen again" }]);
    const since = await standing(12);
    expect(await withdraw()).toEqual({ ok: true });
    expect(await standing(12)).toEqual(since);
  });

  it("leaves the volume to be processed when another page is to be cropped anew", async () => {
    await marked(keys[1], "recapture", { reason: "blur" });
    await marked(keys[0], "full_image");
    await send();
    expect(await withdraw()).toEqual({ ok: true });
    expect(await stateOf(one)).toBe("received");
    expect(await decision(12)).toMatchObject({ decision: "approved" });
    expect(await wholeIn(await run())).toEqual([keys[0]]);
  });

  it("only closes the request once the unit has read it", async () => {
    await marked(keys[1], "recapture", { reason: "blur" });
    await send();
    expect((await decisionsAnswer(world, REF)).status).toBe(200);
    expect(await withdraw()).toEqual({ ok: true });
    expect(await stateOf(one)).toBe("received");
    expect(await decision(12)).toMatchObject({ decision: "rejected" });
  });
});

describe("a page flag on an opening asked for here", () => {
  /** Asks for page 2 here, and for page 3, of the same opening, from cataloguing. */
  async function both() {
    const vol = await catalogue(world, one, 4);
    await marked(keys[1], "recapture", { reason: "blur", note: "Soft" });
    await send();
    world.clock.now += 1000;
    await insertRow("retake_requests", {
      id: "flag", tenant_id: T, volume_id: vol, page_id: `${vol}-p3`, problem: "glare", note: "A reflection", requested_by: world.admin.id, requested_at: world.clock.now,
      stage: "queued", kind: "replace", sent_by: world.admin.id,
    });
    expect(await sendDueRequests(deps(world), { limit: 5, budget: 500 })).toEqual({ sent: 1, returned: 0 });
  }
  const withdrawFlag = () => {
    world.clock.now += 1000;
    return withdrawRetakeRequest(deps(world), world.tenant, world.admin, { requestId: "flag" });
  };

  it("makes one rejection, with both named", async () => {
    await both();
    expect(await decision(12)).toEqual({ decision: "rejected", reason: "other", side: "both", note: "blur, glare\nSoft\nA reflection" });
    expect(await rows("SELECT rejected_count FROM capture_qc_sets WHERE delivery_id = ?", await currentDelivery(one))).toEqual([{ rejected_count: 1 }]);
  });

  it("is not left alone with notes too long together: the withdrawal is refused, and nothing is written", async () => {
    await both();
    const vol = (await rows("SELECT id FROM volumes"))[0].id;
    await insertRow("retake_requests", {
      id: "flag-2", tenant_id: T, volume_id: vol, page_id: `${vol}-p3`, problem: "shadow", note: "c", requested_by: world.admin.id, requested_at: world.clock.now,
      stage: "queued", kind: "replace", sent_by: world.admin.id,
    });
    expect(await sendDueRequests(deps(world), { limit: 5, budget: 500 })).toEqual({ sent: 1, returned: 0 });
    // Notes accepted when the reasons were not counted in their length.
    await env.DB.prepare("UPDATE retake_requests SET note = CASE id WHEN 'flag' THEN ? ELSE ? END").bind("a".repeat(999), "b".repeat(998)).run();
    const before = await standing(12);
    expect(await withdraw()).toEqual({ ok: false, reason: "opening_notes_too_long" });
    expect(await standing(12)).toEqual(before);
    expect(await requests()).toMatchObject([{ state: "open", closed_at: null }]);
  });

  it("names the reason of the one without a note", async () => {
    const vol = await catalogue(world, one, 4);
    await marked(keys[1], "recapture", { reason: "blur" });
    await send();
    await insertRow("retake_requests", {
      id: "flag", tenant_id: T, volume_id: vol, page_id: `${vol}-p3`, problem: "glare", note: "Upper corner", requested_by: world.admin.id, requested_at: world.clock.now,
      stage: "queued", kind: "replace", sent_by: world.admin.id,
    });
    expect(await sendDueRequests(deps(world), { limit: 5, budget: 500 })).toEqual({ sent: 1, returned: 0 });
    expect(await decision(12)).toEqual({ decision: "rejected", reason: "other", side: "both", note: "blur, glare\nUpper corner" });
  });

  it("keeps the flag's when the one asked here is withdrawn, and the volume goes back with the last", async () => {
    await both();
    expect(await withdraw()).toEqual({ ok: true });
    expect(await decision(12)).toEqual({ decision: "rejected", reason: "glare", side: "right", note: "A reflection" });
    expect(await stateOf(one)).toBe("received");
    expect(await withdrawFlag()).toEqual({ ok: true });
    expect(await decision(12)).toMatchObject({ decision: "approved" });
    expect(await stateOf(one)).toBe("published");
  });

  it("keeps the one asked here when the flag's is withdrawn", async () => {
    await both();
    expect(await withdrawFlag()).toEqual({ ok: true });
    expect(await decision(12)).toEqual({ decision: "rejected", reason: "blur", side: "left", note: "Soft" });
    expect(await stateOf(one)).toBe("received");
    expect(await withdraw()).toEqual({ ok: true });
    expect(await stateOf(one)).toBe("published");
  });
});

describe("the opening's earlier decision, with a page flag on it", () => {
  /** A page flag on `position`, sent from cataloguing. */
  async function flagged(id: string, vol: string, position: number) {
    world.clock.now += 1000;
    await insertRow("retake_requests", {
      id, tenant_id: T, volume_id: vol, page_id: `${vol}-p${position}`, problem: "glare", note: null, requested_by: world.admin.id, requested_at: world.clock.now,
      stage: "queued", kind: "replace", sent_by: world.admin.id,
    });
    expect(await sendDueRequests(deps(world), { limit: 5, budget: 500 })).toEqual({ sent: 1, returned: 0 });
  }
  const unflag = (requestId: string) => {
    world.clock.now += 1000;
    return withdrawRetakeRequest(deps(world), world.tenant, world.admin, { requestId });
  };

  it.each(["flag", "change"])("is put back with the last of the two withdrawn, the %s", async (last) => {
    const vol = await catalogue(world, one, 4);
    const before = await reviewed(12);
    await marked(keys[1], "recapture", { reason: "blur" });
    await send();
    await flagged("flag", vol, 3);
    if (last === "flag") {
      await withdraw();
      expect(await unflag("flag")).toEqual({ ok: true });
    } else {
      await unflag("flag");
      expect(await withdraw()).toEqual({ ok: true });
    }
    expect(await standing(12)).toEqual(before);
    expect(await stateOf(one)).toBe("published");
  });

  it("is the last one saved by a person, not an earlier one", async () => {
    const vol = await catalogue(world, one, 4);
    await reviewed(12);
    await marked(keys[1], "recapture", { reason: "blur" });
    await send();
    await writeSet(world, one, [{ captuaRecordId: 12, decision: "approved" }]);
    const since = await reviewed(12, "Seen again");
    await flagged("flag", vol, 3);
    await withdraw();
    await unflag("flag");
    expect(await standing(12)).toEqual(since);
  });

  it("is put back when only a page flag asked", async () => {
    const vol = await catalogue(world, one, 4);
    const before = await reviewed(12);
    await flagged("flag", vol, 3);
    expect(await decision(12)).toMatchObject({ decision: "rejected" });
    expect(await unflag("flag")).toEqual({ ok: true });
    expect(await standing(12)).toEqual(before);
    expect(await stateOf(one)).toBe("published");
  });
});

describe("what readers see, and the check that follows", () => {
  it("is the version published until the next publication, and the check asks for the pages that changed", async () => {
    const before = await shown();
    await marked(keys[0], "full_image");
    await send();
    expect(await shown()).toEqual(before);
    const second = await lastRun();
    await reported(second, { [keys[0]]: digestOf(keys[0], "b") });
    expect({ ...(await shown()), images: before.images }).toEqual(before);
    const check = await lastCheck();
    expect(check).toMatchObject({ run_id: second, pages: JSON.stringify([keys[0]]) });
    // The answers of the check before the change are carried; the mark itself is not.
    expect(await rows("SELECT page_key, answer, note FROM pipeline_page_answers WHERE check_id = ?", check.id)).toEqual([{ page_key: keys[3], answer: "defect", note: "A stain" }]);
    await checked();
    expect(await stateOf(one)).toBe("ready");
  });

  it("asks for every page when the last run reported no digests", async () => {
    await env.DB.prepare("UPDATE pipeline_run_volumes SET page_digests = NULL").run();
    await marked(keys[0], "full_image");
    await send();
    await reported(await lastRun());
    expect((await lastCheck()).pages).toBeNull();
  });
});

describe("the route's action", () => {
  const post = async (body: unknown, volumeId = one) => {
    const res = await volumeChangesAction(deps(world), new Request("https://fisqua.test/x", { method: "POST", body: JSON.stringify(body) }), volumeId, world.tenant, world.steward);
    return { status: res.status, body: (await res.json()) as any };
  };

  it("marks, sends and discards", async () => {
    const out = await post({ action: "mark", runId: first, listId: null, revision: 0, pageKey: keys[1], change: "recapture", reason: "blur", note: null });
    expect(out).toMatchObject({ status: 200, body: { ok: true, revision: 1 } });
    const at = { runId: first, listId: out.body.listId, revision: 1 };
    expect(await post({ action: "discard", ...at, revision: 7 })).toEqual({ status: 409, body: { ok: false, reason: "changed" } });
    expect(await post({ action: "send", ...at })).toEqual({ status: 200, body: { ok: true, outcome: "recapture", notStarted: null } });
    expect(await post({ action: "send", runId: first, listId: null })).toMatchObject({ status: 400 });
    expect(await post({ action: "send", listId: null, revision: 0 })).toMatchObject({ status: 400 });
    expect(await post({ action: "mark", ...at, pageKey: keys[1], change: "defect" })).toMatchObject({ status: 400 });
    const get = await volumeChangesAction(deps(world), new Request("https://fisqua.test/x"), one, world.tenant, world.steward);
    expect(get.status).toBe(405);
  });
});

// @version v0.12.0
