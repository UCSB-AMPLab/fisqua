/**
 * Tests — checking the pages of a processed volume
 *
 * This suite takes captured volumes through a run and the runner's
 * report, and checks their pages (`app/lib/pipeline/page-check.server.ts`).
 * It pins:
 *
 *   - when a check is opened: by the report, after a truncated list of
 *     flags is stored, by the sweep for what neither opened, once per
 *     run; not for a volume without a capture delivery;
 *   - the sweep makes a checked volume ready that nothing holds back any
 *     more;
 *   - answers: kept as drafts that move nothing, refused from an old
 *     revision, with the reason or the note each needs, on any page;
 *   - finishing: refused with a flag unanswered, unconfirmed, with flags
 *     still to store, or after a newer run; the verdicts, the page
 *     settings and where each outcome leaves the volume;
 *   - who may: the person the task is given to, or a steward;
 *   - a volume processed again: what carries over, the task given to the
 *     same person, and a check with nothing to look at;
 *   - a volume of 1,200 pages and 700 flags within D1's limits.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { image, person, rows } from "../helpers/capture-world";
import { countingD1 } from "../helpers/counting-d1";
import { insertRow, wrapD1 } from "../helpers/media-pipeline";
import { capture, deps, digestOf, finishRun, preparedRun, OTHER_SECTION, processingWorld, publication, report, RUNNER, SECTION, stateOf, type ProcessingWorld, type ReportOptions } from "../helpers/processing-world";
import { pageAnswersAction, answerPage, finishCheck, NEWER_RUN_NOTE, openPageCheck, STEWARD_FINISHED_NOTE, sweepPageChecks } from "../../app/lib/pipeline/page-check.server";
import { processVolumes } from "../../app/lib/pipeline/process.server";
import { saveLevelSettings } from "../../app/lib/pipeline/settings.server";
import { loadPageCheck } from "../../app/lib/capture/viewer.server";
import type { User } from "../../app/context";
import type { PageAnswer } from "../../app/lib/validation/enums";

let world: ProcessingWorld;
let one: string;
let declaration: string;
beforeAll(applyMigrations);
beforeEach(async () => {
  world = await processingWorld(["co-test-001"]);
  one = world.volumes["co-test-001"];
  const saved = await saveLevelSettings(deps(world), world.tenant, world.steward, { descriptionId: SECTION, bound: true, background: "dark", material: "tonal" });
  if (!saved.ok) throw new Error(saved.reason);
  declaration = saved.declarationId;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

/** A list as long as a report can carry, on one page. */
const FULL = (pageKey: string) => Array.from({ length: 500 }, (_, i): [string, string] => [pageKey, `code_${i}`]);
const pageKeys = async () => (await rows("SELECT page_key FROM pipeline_volume_pages WHERE pipeline_volume_id = ? ORDER BY seq", one)).map((r) => r.page_key as string);
const pass = () =>
  insertRow("pipeline_gate_passes", { id: crypto.randomUUID(), tenant_id: T, declaration_id: declaration, script_version: RUNNER, passed_by: world.steward.id, passed_at: 1 });
async function run(opts: ReportOptions = {}): Promise<string> {
  const [r] = await processVolumes(deps(world), world.tenant, world.steward, { volumeIds: [one] });
  if (!r.ok) throw new Error(r.reason);
  const res = await report(world, r.runId, one, opts);
  if (res.status !== 200) throw new Error(await res.text());
  return r.runId;
}
const checkOf = async (runId: string) => (await rows("SELECT * FROM pipeline_page_checks WHERE run_id = ? ORDER BY created_at, rowid", runId)).at(-1)!;
const taskOf = async (checkId: string) => (await rows("SELECT * FROM tasks WHERE kind = 'capture.page-check' AND subject_id = ?", checkId))[0];
/** Answers from the check's present revision. */
async function answer(checkId: string, pageKey: string, a: PageAnswer | null, extra: { note?: string; reason?: any; user?: User; revision?: number } = {}) {
  const [{ revision }] = await rows("SELECT revision FROM pipeline_page_checks WHERE id = ?", checkId);
  return answerPage(deps(world), world.tenant, extra.user ?? world.steward, { checkId, pageKey, revision: extra.revision ?? revision, answer: a, note: extra.note, reason: extra.reason });
}
async function finish(checkId: string, extra: { user?: User; revision?: number; confirmed?: boolean } = {}) {
  const [{ revision }] = await rows("SELECT revision FROM pipeline_page_checks WHERE id = ?", checkId);
  return finishCheck(deps(world), world.tenant, extra.user ?? world.steward, { checkId, revision: extra.revision ?? revision, confirmed: extra.confirmed ?? true });
}
const give = (taskId: string, user: User, state = "assigned") =>
  env.DB.prepare("UPDATE tasks SET state = ?, assignee_id = ?, assigned_by = ?, assigned_at = 1 WHERE id = ?").bind(state, user.id, world.steward.id, taskId).run();
const openCount = async () => (await rows("SELECT open_review_count AS n FROM pipeline_volumes WHERE id = ?", one))[0].n;

describe("opening", () => {
  it("opens one check for a run when its report is answered, and files its task", async () => {
    const [p1] = await pageKeys();
    const runId = await run({ flags: [[p1, "undersized_input"]] });
    const check = await checkOf(runId);
    expect(check).toMatchObject({ pages: null, revision: 0, outcome: null, finished_at: null, superseded_at: null });
    expect(await taskOf(check.id)).toMatchObject({ state: "backlog", origin_label: "Fisqua (bot)", subject_type: "page_check" });
    expect(await openPageCheck(deps(world), { tenantId: T, runId, volumeId: one })).toEqual({ checkId: check.id, finished: false });
    expect(await rows("SELECT id FROM pipeline_page_checks")).toHaveLength(1);
    expect(await rows("SELECT id FROM tasks WHERE kind = 'capture.page-check'")).toHaveLength(1);
  });

  it("waits until a truncated list of flags is stored, and the sweep opens it after", async () => {
    const [p1] = await pageKeys();
    const runId = await run({ flags: FULL(p1), truncated: true, reader: { getText: async () => null } });
    expect(await rows("SELECT id FROM pipeline_page_checks")).toEqual([]);
    expect(await openPageCheck(deps(world), { tenantId: T, runId, volumeId: one })).toBeNull();
    expect(await sweepPageChecks(deps(world))).toEqual({ opened: 0 });
    await env.DB.prepare("UPDATE pipeline_run_volumes SET flags_ingested_at = 1").run();
    expect(await sweepPageChecks(deps(world))).toEqual({ opened: 1 });
    expect((await checkOf(runId)).finished_at).toBeNull();
    expect(await sweepPageChecks(deps(world))).toEqual({ opened: 0 });
  });

  it("opens it as soon as the rest of a truncated list is stored", async () => {
    const [p1, p2] = await pageKeys();
    const flags = [...FULL(p1), [p2, "undersized_input"]].map(([page_key, code]) => ({ page_key, stage: "render", code, summary: "x", corroboration: null }));
    await run({ flags: FULL(p1), truncated: true, reader: { getText: async () => JSON.stringify({ flags }) } });
    expect(await rows("SELECT id FROM pipeline_page_checks")).toHaveLength(1);
    expect(await openCount()).toBe(501);
  });

  it("opens the check of a captured volume left ready without one, unless it is being published", async () => {
    await pass();
    const runId = await preparedRun(world, one, declaration);
    await env.DB.prepare("UPDATE pipeline_volumes SET state = 'ready', held_by_run_id = NULL WHERE id = ?").bind(one).run();
    for (const status of ["claimed", "copying"] as const) {
      const id = await publication(world, one, status);
      expect(await sweepPageChecks(deps(world))).toEqual({ opened: 0 });
      expect(await stateOf(one)).toBe("ready");
      await env.DB.prepare("DELETE FROM pipeline_publications WHERE id = ?").bind(id).run();
    }
    expect(await sweepPageChecks(deps(world))).toEqual({ opened: 1 });
    expect(await stateOf(one)).toBe("prepared");
    const check = await checkOf(runId);
    expect(check).toMatchObject({ pages: null, finished_at: null });
    expect(await taskOf(check.id)).toMatchObject({ state: "backlog" });
    expect(await finish(check.id)).toEqual({ ok: true, outcome: "accepted" });
    expect(await stateOf(one)).toBe("ready");
    expect(await sweepPageChecks(deps(world))).toEqual({ opened: 0 });
    expect(await stateOf(one)).toBe("ready");
  });

  it("opens none for a volume that has no capture delivery", async () => {
    await env.DB.prepare("UPDATE capture_deliveries SET state = 'superseded', superseded_by = id, superseded_at = 1").run();
    const runId = await preparedRun(world, one, declaration);
    for (const state of ["prepared", "ready"]) {
      await env.DB.prepare("UPDATE pipeline_volumes SET state = ? WHERE id = ?").bind(state, one).run();
      expect(await openPageCheck(deps(world), { tenantId: T, runId, volumeId: one })).toBeNull();
      expect(await sweepPageChecks(deps(world))).toEqual({ opened: 0 });
      expect(await stateOf(one)).toBe(state);
    }
  });
});

describe("the sweep", () => {
  const move = (level: string) => env.DB.prepare("UPDATE descriptions SET parent_id = ? WHERE id = 'unit-co-test-001'").bind(level).run();

  it("makes a checked volume ready once its settings are those it was processed with again", async () => {
    await pass();
    await saveLevelSettings(deps(world), world.tenant, world.steward, { descriptionId: OTHER_SECTION, bound: true, background: "light", material: "tonal" });
    const check = await checkOf(await run());
    await move(OTHER_SECTION);
    expect(await finish(check.id)).toEqual({ ok: true, outcome: "accepted" });
    await sweepPageChecks(deps(world));
    expect(await stateOf(one)).toBe("prepared");
    await move(SECTION);
    expect(await sweepPageChecks(deps(world))).toEqual({ opened: 0 });
    expect(await stateOf(one)).toBe("ready");
  });

  it("makes one ready whose settings got their pass after its check, and no other", async () => {
    const check = await checkOf(await run());
    await finish(check.id);
    await sweepPageChecks(deps(world));
    expect(await stateOf(one)).toBe("prepared");
    await pass();
    for (const [change, back] of [
      ["UPDATE pipeline_volumes SET open_review_count = 1", "UPDATE pipeline_volumes SET open_review_count = 0"],
      ["UPDATE pipeline_page_checks SET outcome = 'process_again'", "UPDATE pipeline_page_checks SET outcome = 'accepted'"],
    ]) {
      await env.DB.prepare(change).run();
      await sweepPageChecks(deps(world));
      expect(await stateOf(one)).toBe("prepared");
      await env.DB.prepare(back).run();
    }
    await sweepPageChecks(deps(world), { budget: () => 1 });
    expect(await stateOf(one)).toBe("prepared");
    await sweepPageChecks(deps(world));
    expect(await stateOf(one)).toBe("ready");
  });
});

describe("answering", () => {
  it("keeps answers as drafts that move nothing, the last flag's included", async () => {
    const [p1, p2] = await pageKeys();
    const check = await checkOf(await run({ flags: [[p1, "undersized_input"], [p1, "no_page_mask"]] }));
    expect(await answer(check.id, p1, "fine")).toEqual({ ok: true, revision: 1 });
    expect(await answer(check.id, p2, "defect", { note: "  A stain.  " })).toEqual({ ok: true, revision: 2 });
    expect(await stateOf(one)).toBe("prepared");
    expect(await openCount()).toBe(2);
    expect(await rows("SELECT page_key, answer, note, answered_by FROM pipeline_page_answers ORDER BY page_key")).toEqual([
      { page_key: p1, answer: "fine", note: null, answered_by: world.steward.id },
      { page_key: p2, answer: "defect", note: "A stain.", answered_by: world.steward.id },
    ]);
    expect(await answer(check.id, p2, null)).toEqual({ ok: true, revision: 3 });
    expect(await rows("SELECT page_key FROM pipeline_page_answers")).toEqual([{ page_key: p1 }]);
  });

  it("has no check for another workspace, whose steward can neither answer nor finish it", async () => {
    const [p1] = await pageKeys();
    const runId = await run({ flags: [[p1, "undersized_input"]] });
    const check = await checkOf(runId);
    await answer(check.id, p1, "defect", { note: "Torn" });
    const kept = await rows("SELECT * FROM pipeline_page_answers");
    const before = await rows("SELECT * FROM pipeline_page_checks");
    const d = { db: drizzle(env.DB), now: () => world.clock.now, newId: () => crypto.randomUUID() };
    const theirs = { ...world.tenant, id: "another-tenant" };
    const refused = (e: unknown) => (e instanceof Response ? e.status : Promise.reject(e));
    // The revision is the present one, so that only the workspace is wrong.
    for (const a of ["fine", null] as const) {
      expect(await answerPage(d, theirs, world.steward, { checkId: check.id, pageKey: p1, revision: 1, answer: a }).catch(refused)).toBe(404);
    }
    expect(await finishCheck(d, theirs, world.steward, { checkId: check.id, revision: 1, confirmed: true }).catch(refused)).toBe(404);
    expect(await openPageCheck(d, { tenantId: theirs.id, runId, volumeId: one })).toBeNull();
    expect(await loadPageCheck(d.db, theirs, world.steward, one, world.clock.now)).toBeNull();
    expect(await rows("SELECT * FROM pipeline_page_answers")).toEqual(kept);
    expect(await rows("SELECT * FROM pipeline_page_checks")).toEqual(before);
    expect(await rows("SELECT verdict FROM pipeline_review_items")).toEqual([{ verdict: null }]);
  });

  it("refuses the second of two answers sent from the same revision", async () => {
    const [p1, p2] = await pageKeys();
    const check = await checkOf(await run());
    const both = await Promise.all([answer(check.id, p1, "fine", { revision: 0 }), answer(check.id, p2, "fine", { revision: 0 })]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(both.filter((r) => !r.ok)).toEqual([{ ok: false, reason: "changed" }]);
    expect(await rows("SELECT page_key FROM pipeline_page_answers")).toHaveLength(1);
    expect(await finish(check.id, { revision: 0 })).toEqual({ ok: false, reason: "changed" });
  });

  it("asks for the note of a defect, and the reason of a new capture", async () => {
    const [p1] = await pageKeys();
    const check = await checkOf(await run());
    expect(await answer(check.id, p1, "defect")).toEqual({ ok: false, reason: "note_required" });
    expect(await answer(check.id, p1, "defect", { note: "   " })).toEqual({ ok: false, reason: "note_required" });
    expect(await answer(check.id, p1, "recapture")).toEqual({ ok: false, reason: "reason_required" });
    expect(await answer(check.id, p1, "recapture", { reason: "other" })).toEqual({ ok: false, reason: "note_required" });
    expect(await answer(check.id, "no-such-page", "fine")).toEqual({ ok: false, reason: "unknown_page" });
    expect(await rows("SELECT page_key FROM pipeline_page_answers")).toEqual([]);
  });

  it("takes every answer on a page without a flag", async () => {
    const [p1] = await pageKeys();
    const check = await checkOf(await run());
    for (const a of ["fine", "full_image", "crop_again"] as const) expect((await answer(check.id, p1, a)).ok).toBe(true);
    expect((await answer(check.id, p1, "defect", { note: "A stain." })).ok).toBe(true);
    expect((await answer(check.id, p1, "recapture", { reason: "blur" })).ok).toBe(true);
    expect(await rows("SELECT answer, reason, note FROM pipeline_page_answers")).toEqual([{ answer: "recapture", reason: "blur", note: null }]);
  });

  it("closes a flag whose page key is as long as the run sent it", async () => {
    const [p1] = await pageKeys();
    const runId = await run({ flags: [[p1, "undersized_input"]] });
    const check = await checkOf(runId);
    const [item] = await rows("SELECT * FROM pipeline_review_items WHERE run_id = ?", runId);
    const pageKey = "k".repeat(257);
    await insertRow("pipeline_review_items", { ...item, id: crypto.randomUUID(), page_key: pageKey });
    const body = JSON.stringify({ checkId: check.id, pageKey, revision: check.revision, answer: "fine" });
    const res = await pageAnswersAction(deps(world), new Request("https://fisqua.test/x", { method: "POST", body }), one, world.tenant, world.steward);
    expect(res.status).toBe(200);
  });

  it("closes a flag on a page that is not in the volume, which takes no other answer, and then finishes", async () => {
    const [p1] = await pageKeys();
    const runId = await run({ flags: [[p1, "undersized_input"]] });
    const check = await checkOf(runId);
    const [item] = await rows("SELECT * FROM pipeline_review_items WHERE run_id = ?", runId);
    await insertRow("pipeline_review_items", { ...item, id: crypto.randomUUID(), page_key: "img_gone" });
    const outside = async () => (await loadPageCheck(drizzle(env.DB), world.tenant, world.steward, one, world.clock.now))!.outside;
    expect(await outside()).toEqual([{ pageKey: "img_gone", flags: ["undersized_input"], closed: false }]);
    await answer(check.id, p1, "fine");
    expect(await finish(check.id)).toEqual({ ok: false, reason: "unanswered" });
    expect(await answer(check.id, "img_gone", "full_image")).toEqual({ ok: false, reason: "unknown_page" });
    expect(await answer(check.id, "img_gone", "recapture", { reason: "blur" })).toEqual({ ok: false, reason: "unknown_page" });
    expect(await answer(check.id, "img_never", "fine")).toEqual({ ok: false, reason: "unknown_page" });
    expect(await answer(check.id, "img_gone", "fine")).toMatchObject({ ok: true });
    expect(await outside()).toEqual([{ pageKey: "img_gone", flags: ["undersized_input"], closed: true }]);
    expect(await finish(check.id)).toEqual({ ok: true, outcome: "accepted" });
    expect(await rows("SELECT page_key, verdict FROM pipeline_review_items ORDER BY page_key = 'img_gone'")).toEqual([
      { page_key: p1, verdict: "accept" }, { page_key: "img_gone", verdict: "accept" },
    ]);
    expect(await openCount()).toBe(0);
  });

  it("lets the person the task is given to answer and finish, and nobody else but a steward", async () => {
    await pass();
    const [p1] = await pageKeys();
    const check = await checkOf(await run({ flags: [[p1, "undersized_input"]] }));
    const [holder, other] = [await person({ standing: "cataloguer" }), await person({ standing: "reviewer" })];
    const task = await taskOf(check.id);
    await give(task.id, holder);
    for (const user of [other, await person({ standing: "volunteer" })]) {
      expect(await answer(check.id, p1, "fine", { user })).toEqual({ ok: false, reason: "not_yours" });
      expect(await finish(check.id, { user })).toEqual({ ok: false, reason: "not_yours" });
    }
    expect((await answer(check.id, p1, "fine", { user: holder })).ok).toBe(true);
    expect((await taskOf(check.id)).state).toBe("in_progress");
    expect(await finish(check.id, { user: holder })).toEqual({ ok: true, outcome: "accepted" });
    // A cataloguer's work is reviewed after; the volume has moved on.
    expect((await taskOf(check.id)).state).toBe("in_review");
    expect(await stateOf(one)).toBe("ready");
    expect((await checkOf(check.run_id)).confirmed_by).toBe(holder.id);
    expect(await finish(check.id, { user: world.steward })).toEqual({ ok: false, reason: "finished" });
    expect(await rows("SELECT id FROM audit_log WHERE details LIKE '%page_check_finished%'")).toEqual([]);
  });

  it("refuses a check given to a volunteer", async () => {
    const check = await checkOf(await run());
    const volunteer = await person({ standing: "volunteer" });
    await give((await taskOf(check.id)).id, volunteer);
    const [p1] = await pageKeys();
    expect(await answer(check.id, p1, "fine", { user: volunteer })).toEqual({ ok: false, reason: "not_yours" });
  });

  it("keeps nothing from a person whose task was given to another while they answered", async () => {
    const [p1] = await pageKeys();
    const check = await checkOf(await run({ flags: [[p1, "undersized_input"]] }));
    const [first, second] = [await person({ standing: "cataloguer" }), await person({ standing: "cataloguer" })];
    const task = await taskOf(check.id);
    await give(task.id, first, "in_progress");
    let moved = false;
    const d1 = wrapD1(env.DB, {
      before: async (text) => {
        if (moved || !text.includes("AS listed")) return;
        moved = true;
        await give(task.id, second, "in_progress");
      },
    });
    const asked = { checkId: check.id, pageKey: p1, revision: 0, answer: "fine" as const };
    expect(await answerPage({ ...deps(world), db: drizzle(d1) }, world.tenant, first, asked)).toEqual({ ok: false, reason: "not_yours" });
    expect(moved).toBe(true);
    expect(await rows("SELECT page_key FROM pipeline_page_answers")).toEqual([]);
    expect(await answer(check.id, p1, "fine", { user: second, revision: 0 })).toEqual({ ok: true, revision: 1 });
  });

  it("lets a steward finish another person's check, and withdraws its task", async () => {
    const check = await checkOf(await run());
    const holder = await person({ standing: "cataloguer" });
    const task = await taskOf(check.id);
    await give(task.id, holder, "in_progress");
    expect(await finish(check.id)).toEqual({ ok: true, outcome: "accepted" });
    expect((await taskOf(check.id)).state).toBe("withdrawn");
    expect(await rows("SELECT note FROM task_events WHERE task_id = ? AND event = 'withdrawn'", task.id)).toEqual([{ note: STEWARD_FINISHED_NOTE }]);
    expect(await rows("SELECT target_object_id FROM audit_log WHERE details LIKE '%page_check_finished%'")).toEqual([{ target_object_id: one }]);
  });
});

describe("finishing", () => {
  it("refuses an unanswered flag, a check not confirmed, and flags still to store", async () => {
    const [p1, p2] = await pageKeys();
    const runId = await run({ flags: [[p1, "undersized_input"], [p2, "no_page_mask"]] });
    const check = await checkOf(runId);
    await answer(check.id, p1, "fine");
    expect(await finish(check.id)).toEqual({ ok: false, reason: "unanswered" });
    await answer(check.id, p2, "fine");
    expect(await finish(check.id, { confirmed: false })).toEqual({ ok: false, reason: "not_confirmed" });
    await env.DB.prepare("UPDATE pipeline_run_volumes SET flags_truncated = 1, flags_ingested_at = NULL").run();
    expect(await finish(check.id)).toEqual({ ok: false, reason: "flags_pending" });
    expect(await openCount()).toBe(2);
    expect(await stateOf(one)).toBe("prepared");
  });

  it("writes the verdicts, and makes the volume ready once its sample has passed", async () => {
    await pass();
    const [p1, p2] = await pageKeys();
    const check = await checkOf(await run({ flags: [[p1, "undersized_input"], [p1, "no_page_mask"], [p2, "undersized_input"]] }));
    await answer(check.id, p1, "fine");
    await answer(check.id, p2, "defect", { note: "A torn corner." });
    expect(await finish(check.id)).toEqual({ ok: true, outcome: "accepted" });
    expect(await rows("SELECT page_key, verdict, verdict_note, verdict_by FROM pipeline_review_items ORDER BY page_key, code")).toEqual([
      { page_key: p1, verdict: "accept", verdict_note: null, verdict_by: world.steward.id },
      { page_key: p1, verdict: "accept", verdict_note: null, verdict_by: world.steward.id },
      { page_key: p2, verdict: "accept_with_record", verdict_note: "A torn corner.", verdict_by: world.steward.id },
    ]);
    expect(await openCount()).toBe(0);
    expect(await stateOf(one)).toBe("ready");
    expect(await checkOf(check.run_id)).toMatchObject({ outcome: "accepted", confirmed_by: world.steward.id, confirmed_at: world.clock.now });
  });

  it("leaves an accepted volume prepared while its sample has not passed", async () => {
    const check = await checkOf(await run());
    expect(await finish(check.id)).toEqual({ ok: true, outcome: "accepted" });
    expect(await stateOf(one)).toBe("prepared");
  });

  it("keeps a page's full image for the next run, and lets it be cropped again", async () => {
    await pass();
    const [p1, p2] = await pageKeys();
    const first = await run({ flags: [[p1, "undersized_input"]] });
    const check = await checkOf(first);
    await answer(check.id, p1, "full_image");
    await answer(check.id, p2, "full_image");
    expect(await finish(check.id)).toEqual({ ok: true, outcome: "process_again" });
    expect(await stateOf(one)).toBe("prepared");
    expect(await rows("SELECT verdict FROM pipeline_review_items")).toEqual([{ verdict: "amend" }]);
    const [image] = await rows("SELECT sha256 FROM pipeline_volume_pages WHERE pipeline_volume_id = ? AND page_key = ?", one, p1);
    expect(await rows("SELECT image_sha256, setting, check_id FROM pipeline_page_settings WHERE page_key = ?", p1)).toEqual([
      { image_sha256: image.sha256, setting: "full_image", check_id: check.id },
    ]);
    await finishRun(world, first);
    const second = await checkOf(await run({ digests: { [p1]: digestOf(p1, "b"), [p2]: digestOf(p2, "b") } }));
    expect(JSON.parse(second.pages)).toEqual([p1, p2]);
    await answer(second.id, p1, "crop_again");
    expect(await finish(second.id)).toEqual({ ok: true, outcome: "process_again" });
    expect(await rows("SELECT page_key FROM pipeline_page_settings")).toEqual([{ page_key: p2 }]);
  });

  it("refuses to finish, or answer, once a newer run has taken its place", async () => {
    const [p1] = await pageKeys();
    const first = await run();
    const check = await checkOf(first);
    const holder = await person({ standing: "cataloguer" });
    await give((await taskOf(check.id)).id, holder);
    await finishRun(world, first);
    // New settings let the volume be processed while its check is open.
    const saved = await saveLevelSettings(deps(world), world.tenant, world.steward, { descriptionId: SECTION, bound: true, background: "light", material: "tonal" });
    expect(saved.ok).toBe(true);
    const [r] = await processVolumes(deps(world), world.tenant, world.steward, { volumeIds: [one] });
    expect(r.ok).toBe(true);
    expect(await finish(check.id)).toEqual({ ok: false, reason: "superseded" });
    const runId = (r as { runId: string }).runId;
    await report(world, runId, one, {});
    expect(await answer(check.id, p1, "fine")).toEqual({ ok: false, reason: "superseded" });
    expect(await finish(check.id, { user: holder })).toEqual({ ok: false, reason: "not_yours" });
    // The old task is withdrawn, and the new one given to the same person.
    expect((await taskOf(check.id)).state).toBe("withdrawn");
    expect(await rows("SELECT note FROM task_events WHERE event = 'withdrawn'")).toEqual([{ note: NEWER_RUN_NOTE }]);
    expect(await taskOf((await checkOf(runId)).id)).toMatchObject({ state: "assigned", assignee_id: holder.id });
  });
});

describe("a volume processed again", () => {
  it("carries the answers of identical pages, and accepts a run with nothing left to look at", async () => {
    await pass();
    const [p1, p2, p3] = await pageKeys();
    const first = await run({ flags: [[p1, "undersized_input"], [p2, "undersized_input"]] });
    const check = await checkOf(first);
    await answer(check.id, p1, "fine");
    await answer(check.id, p2, "defect", { note: "A stain." });
    await answer(check.id, p3, "full_image");
    await finish(check.id);
    await finishRun(world, first);

    const second = await run({ flags: [[p1, "undersized_input"], [p2, "undersized_input"]], digests: { [p3]: digestOf(p3, "b") } });
    const next = await checkOf(second);
    expect(JSON.parse(next.pages)).toEqual([p3]);
    expect(await openCount()).toBe(2);
    expect(await finish(next.id)).toEqual({ ok: true, outcome: "accepted" });
    expect(await rows("SELECT page_key, verdict, verdict_note FROM pipeline_review_items WHERE run_id = ? ORDER BY page_key", second)).toEqual([
      { page_key: p1, verdict: "accept", verdict_note: null },
      { page_key: p2, verdict: "accept_with_record", verdict_note: "A stain." },
    ]);
    expect(await stateOf(one)).toBe("ready");

    // New settings, the same images: nobody has anything to look at.
    await finishRun(world, second);
    const saved = await saveLevelSettings(deps(world), world.tenant, world.steward, { descriptionId: SECTION, bound: false, background: "dark", material: "tonal" });
    declaration = (saved as { declarationId: string }).declarationId;
    await pass();
    const third = await run({ flags: [[p1, "undersized_input"]], digests: { [p3]: digestOf(p3, "b") } });
    const last = await checkOf(third);
    expect(last).toMatchObject({ pages: "[]", outcome: "accepted", confirmed_by: null });
    expect(await taskOf(last.id)).toBeUndefined();
    expect(await openCount()).toBe(0);
    expect(await stateOf(one)).toBe("ready");
  });

  it("asks for every page, of this run and of the next, when the digests do not name each page of the run", async () => {
    const [p1, p2] = await pageKeys();
    const flags: Array<[string, string]> = [[p1, "undersized_input"], [p2, "undersized_input"]];
    // One page only, and one name that is not a page of the run.
    for (const edit of [
      (b: any) => (b.page_digests = b.page_digests.slice(0, 1)),
      (b: any) => (b.page_digests = [...b.page_digests.slice(0, -1), ["another-page", digestOf("x")]]),
    ]) {
      const first = await run({ flags, edit });
      const check = await checkOf(first);
      expect(check.pages).toBeNull();
      expect(await rows("SELECT page_digests FROM pipeline_run_volumes WHERE run_id = ?", first)).toEqual([{ page_digests: null }]);
      await answer(check.id, p1, "fine");
      await answer(check.id, p2, "full_image");
      expect(await finish(check.id)).toEqual({ ok: true, outcome: "process_again" });
      await finishRun(world, first);

      const second = await run({ flags });
      const next = await checkOf(second);
      expect([next.pages, next.finished_at]).toEqual([null, null]);
      expect(await rows("SELECT * FROM pipeline_page_answers WHERE check_id = ?", next.id)).toEqual([]);
      expect((await rows("SELECT page_digests FROM pipeline_run_volumes WHERE run_id = ?", second))[0].page_digests).not.toBeNull();
      await answer(next.id, p1, "fine");
      await answer(next.id, p2, "full_image");
      await finish(next.id);
      await finishRun(world, second);
    }
  });

  it("asks for every page of a run whose runner gave no digests", async () => {
    const [p1] = await pageKeys();
    const first = await run({ flags: [[p1, "undersized_input"]], digests: null });
    const check = await checkOf(first);
    await answer(check.id, p1, "full_image");
    await finish(check.id);
    await finishRun(world, first);
    expect((await checkOf(await run({ flags: [[p1, "undersized_input"]] }))).pages).toBeNull();
  });
});

describe("limits", () => {
  it("stores the flags of a volume of 1,200 pages, and answers, finishes and opens its checks within D1's limits", { timeout: 180_000 }, async () => {
    await pass();
    const code = "co-test-big";
    const records = Array.from({ length: 1200 }, (_, i) => ({
      captuaRecordId: 100 + i, sequence: i + 1, status: "approved", rejectionNote: null, images: [image(code, i + 1, 0, "single")],
    }));
    one = await capture(world, code, SECTION, {
      volume: { externalId: code, captuaCollectionId: 7, stem: code, title: "Test volume", records },
      decisions: records.map((r) => ({ captuaRecordId: r.captuaRecordId, decision: "approved" as const })),
    });
    const keys = await pageKeys();
    expect(keys).toHaveLength(1200);
    const flagged = keys.slice(0, 700).map((k): [string, string] => [k, "undersized_input"]);
    const all = flagged.map(([page_key, code]) => ({ page_key, stage: "render", code, summary: "x", corroboration: null }));
    const counted = countingD1(env.DB);
    const d = { ...deps(world), db: drizzle(counted.db) };
    /** The statements of the busiest invocation so far. */
    let most = 0;
    const counting = async <R,>(work: () => Promise<R>): Promise<R> => {
      const before = counted.statements();
      const out = await work();
      most = Math.max(most, counted.statements() - before);
      return out;
    };
    /** A run and its report, whose callback, flags and check are counted as one invocation. */
    const process = async (): Promise<string> => {
      const [r] = await processVolumes(deps(world), world.tenant, world.steward, { volumeIds: [one] });
      if (!r.ok) throw new Error(r.reason);
      const before = counted.statements();
      const res = await counting(() => report(world, r.runId, one, { flags: flagged.slice(0, 500), truncated: true, reader: { getText: async () => JSON.stringify({ flags: all }) }, db: d.db }));
      expect(res.status).toBe(200);
      expect(counted.statements() - before).toBeGreaterThan(10);
      return r.runId;
    };
    const say = async (checkId: string, from: number, pageKey: string, a: PageAnswer, extra: { reason?: any; note?: string } = {}) =>
      expect(await counting(() => answerPage(d, world.tenant, world.steward, { checkId, pageKey, revision: from, answer: a, ...extra }))).toEqual({ ok: true, revision: from + 1 });

    const first = await process();
    expect(await openCount()).toBe(700);
    const before = await checkOf(first);
    for (const [i, [k]] of flagged.entries()) await say(before.id, i, k, i === 699 ? "full_image" : "fine");
    expect(await counting(() => finishCheck(d, world.tenant, world.steward, { checkId: before.id, revision: 700, confirmed: true }))).toEqual({ ok: true, outcome: "process_again" });
    expect(await openCount()).toBe(0);

    // The next run, identical but for the page asked for.
    await finishRun(world, first);
    const second = await process();
    expect(JSON.parse((await checkOf(second)).pages)).toEqual([keys[699]]);
    // Opened again on its own, to count what it asks.
    await env.DB.prepare("UPDATE pipeline_page_checks SET superseded_at = 1 WHERE run_id = ?").bind(second).run();
    const [{ id }] = await rows("SELECT id FROM pipeline_page_checks WHERE run_id = ?", second);
    await env.DB.prepare("DELETE FROM pipeline_page_answers WHERE check_id = ?").bind(id).run();
    await env.DB.prepare("DELETE FROM pipeline_page_checks WHERE id = ?").bind(id).run();
    const opened = await counting(() => openPageCheck(d, { tenantId: T, runId: second, volumeId: one }));
    expect(await rows("SELECT COUNT(*) AS n FROM pipeline_page_answers WHERE check_id = ?", opened!.checkId)).toEqual([{ n: 699 }]);
    await finishRun(world, second);

    // A new capture of 500 openings, each with a note.
    await say(opened!.checkId, 0, keys[699], "fine");
    for (let i = 0; i < 500; i += 1) await say(opened!.checkId, i + 1, keys[i], "recapture", { reason: "blur", note: `Page ${i} ${"soft ".repeat(40)}` });
    const end = await rows("SELECT revision FROM pipeline_page_checks WHERE id = ?", opened!.checkId);
    expect(await counting(() => finishCheck(d, world.tenant, world.steward, { checkId: opened!.checkId, revision: end[0].revision, confirmed: true }))).toEqual({ ok: true, outcome: "recapture" });
    expect(await rows("SELECT COUNT(*) AS n, COUNT(DISTINCT requested_at) AS times FROM pipeline_capture_requests")).toEqual([{ n: 500, times: 1 }]);
    expect(most).toBeLessThan(100);
    expect(counted.maxParams()).toBeLessThanOrEqual(100);
    expect(counted.maxBytes()).toBeLessThanOrEqual(100_000);
    expect(counted.maxValueBytes()).toBeLessThanOrEqual(2_000_000);
  });
});

// @version v0.12.0
