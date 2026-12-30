/**
 * Tests — reading a page check for the viewer
 *
 * This suite takes a captured volume through a run and its report and
 * reads its page check as the viewer does (`loadPageCheck`). It pins what
 * each page carries: its place, flags, answer, the turn the capture
 * review gave the original, whether its full image was kept and whether
 * it must be looked at; the address of the processed pages; previews
 * present and absent; whether the volume was registered from a file, so
 * that no new capture is offered; the check after a later run, which asks only for
 * the pages that changed; who may read it and who may answer it; that
 * the person it is given to may read the capture previews; and that a
 * check a Cataloguer finished is opened, with its images, and approved by
 * whoever may review it, which changes nothing in the volume, also once a
 * newer check or a newer handover of the volume has come in, when it has
 * its own pages and answers and no images; that its people read no other
 * check of the volume; and that a person who is only a volunteer reviews
 * none.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { person, rows, writeSet } from "../helpers/capture-world";
import { seedMember } from "../helpers/project-volumes";
import { deps, digestOf, finishRun, processingWorld, report, SECTION, type ProcessingWorld, type ReportOptions } from "../helpers/processing-world";
import { loadCaptureVolumes } from "../../app/lib/capture/screens.server";
import { loadPageCheck, openPageChecks } from "../../app/lib/capture/viewer.server";
import { reviewAccessLoader } from "../../app/lib/capture/review-access.server";
import { answerPage, finishCheck, finishCheckAction } from "../../app/lib/pipeline/page-check.server";
import { assignPageCheckAction } from "../../app/lib/pipeline/page-check-person.server";
import { pageCheckKind } from "../../app/lib/tasks/kinds/page-check.server";
import { processVolumes } from "../../app/lib/pipeline/process.server";
import { saveLevelSettings } from "../../app/lib/pipeline/settings.server";
import type { User } from "../../app/context";
import type { PageAnswer } from "../../app/lib/validation/enums";

let world: ProcessingWorld;
let one: string;
let keys: string[];
beforeAll(applyMigrations);
beforeEach(async () => {
  world = await processingWorld(["co-test-001"]);
  one = world.volumes["co-test-001"];
  await saveLevelSettings(deps(world), world.tenant, world.steward, { descriptionId: SECTION, bound: true, background: "dark", material: "tonal" });
  keys = (await rows("SELECT page_key FROM pipeline_volume_pages WHERE pipeline_volume_id = ? ORDER BY seq", one)).map((r) => r.page_key as string);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

const db = () => drizzle(env.DB);
const read = (user: User = world.steward, checkId?: string) => loadPageCheck(db(), world.tenant, user, one, world.clock.now, checkId);
async function run(opts: ReportOptions = {}): Promise<string> {
  const [r] = await processVolumes(deps(world), world.tenant, world.steward, { volumeIds: [one] });
  if (!r.ok) throw new Error(r.reason);
  await report(world, r.runId, one, opts);
  await finishRun(world, r.runId);
  return r.runId;
}
/** Whether a list of tasks links the check for the person. */
const linked = async (user: User = world.steward, checkId?: string) => {
  const id = checkId ?? ((await rows("SELECT id FROM pipeline_page_checks ORDER BY rowid DESC LIMIT 1"))[0].id as string);
  return (await openPageChecks(db(), world.tenant, user, [id])).has(id);
};
/** The status, and the error, the previews' address answers with. Without a review bucket there are none to give. */
const previews = async (user: User) => {
  const answer = reviewAccessLoader({ db: db(), env: {} } as any, one, world.tenant, user);
  return answer.then(async (res) => [res.status, ((await res.json()) as any).error], (e) => (e instanceof Response ? [e.status] : Promise.reject(e)));
};
const give = (user: User) =>
  assignPageCheckAction(db(), new Request("https://x.test/", { method: "POST", body: JSON.stringify({ reviewerId: user.id }) }), one, world.tenant, world.steward, world.clock.now);
const checkTask = async (checkId: string) => (await rows("SELECT * FROM tasks WHERE kind = 'capture.page-check' AND subject_id = ?", checkId))[0];
async function approve(user: User, checkId: string, writeId: string) {
  const res = await finishCheckAction(d(), new Request("https://x.test/", { method: "POST", body: JSON.stringify({ checkId, approve: writeId }) }), one, world.tenant, user);
  return [res.status, await res.json()];
}
const d = () => ({ db: db(), now: () => world.clock.now, newId: () => crypto.randomUUID() });
async function answer(pageKey: string, given: PageAnswer, note: string | null = null): Promise<void> {
  const { check } = (await read())!;
  const out = await answerPage(d(), world.tenant, world.steward, { checkId: check.id, pageKey, revision: check.revision, answer: given, note });
  if (!out.ok) throw new Error(out.reason);
}
async function finish(by: User = world.steward): Promise<void> {
  const { check } = (await read())!;
  const out = await finishCheck(d(), world.tenant, by, { checkId: check.id, revision: check.revision, confirmed: true });
  if (!out.ok) throw new Error(out.reason);
}
const status = (p: Promise<unknown>) => p.then(() => 200, (e) => (e instanceof Response ? e.status : Promise.reject(e)));

describe("the check of a volume's pages", () => {
  it("says whether the fold was looked for and not found", async () => {
    const stage = (value?: boolean) => (body: any) => {
      body.stages.preprocess = { ...body.stages.preprocess, detail: { ...body.stages.preprocess?.detail, ...(value === undefined ? {} : { fold_parity_learned: value }) } };
    };
    for (const [value, told] of [[false, true], [true, false], [undefined, false]] as const) {
      await run({ flags: [[keys[1], "cuts_vetoed"]], edit: stage(value) });
      expect((await read())!.check.foldNotFound).toBe(told);
      await env.DB.prepare("UPDATE pipeline_volumes SET state = 'received' WHERE id = ?").bind(one).run();
    }
  });

  it("has every page with its flags, its answer and the original's turn", async () => {
    await env.DB.prepare(
      "INSERT INTO capture_qc_rotations (tenant_id, delivery_id, captua_record_id, capture_id, role, quarter_turns) SELECT tenant_id, delivery_id, captua_record_id, capture_id, role, 1 FROM capture_images WHERE page_key = ?",
    ).bind(keys[1]).run();
    expect(await read()).toBeNull();
    const runId = await run({ flags: [[keys[1], "seam_lines_vetoed"], [keys[1], "cuts_vetoed"], [keys[3], "a_new_code"]] });
    await answer(keys[1], "defect", "Test note");
    const view = (await read())!;
    const [{ tile_root: root }] = await rows("SELECT tile_root FROM pipeline_run_volumes WHERE run_id = ?", runId);
    const [{ base }] = await rows("SELECT pipeline_image_base_url AS base FROM federations WHERE id = ?", world.tenant.federationId);
    expect(view.imageBase).toBe(`${String(base).replace(/\/+$/, "")}/${world.tenant.slug}/${root}/`);
    expect(view).toMatchObject({ volume: { id: one, referenceCode: "co-test-001" }, previews: false, unchanged: 0, check: { revision: 1, finished: false, superseded: false, flagsPending: false, mayAnswer: true } });
    expect(view.pages.map((p) => [p.pageKey, p.position, p.role, p.quarterTurns, p.mustLook])).toEqual([
      [keys[0], 1, "single", 0, true], [keys[1], 2, "left", 1, true], [keys[2], 3, "right", 0, true], [keys[3], 4, "single", 0, true],
    ]);
    expect(view.pages[1].flags).toEqual(["cuts_vetoed", "seam_lines_vetoed"]);
    expect(view.pages[1].answer).toEqual({ answer: "defect", reason: null, note: "Test note" });
    expect(view.pages[3].flags).toEqual(["a_new_code"]);
  });

  it("says whether the volume was registered from a file", async () => {
    await run();
    expect((await read())!.fromFile).toBe(false);
    await env.DB.prepare("UPDATE capture_deliveries SET route = 'file', scanner_id = NULL WHERE pipeline_volume_id = ?").bind(one).run();
    expect((await read())!.fromFile).toBe(true);
  });

  it("lets an admin change who reviews the check's task, once it waits for review", async () => {
    await run();
    expect((await read(world.admin))!.reviewerChange).toBeNull();
    const checker = await person();
    await give(checker);
    await finish(checker);
    expect((await read(world.admin))!.reviewerChange).toMatchObject({ kind: "capture.page-check", name: null, cannot: false });
    const digitization = await person();
    await env.DB.prepare("UPDATE users SET is_digitization_admin = 1 WHERE id = ?").bind(digitization.id).run();
    expect((await read({ ...digitization, isDigitizationAdmin: true }))!.reviewerChange).toMatchObject({ kind: "capture.page-check", name: null });
  });

  it("is not reviewed by a person who is only a volunteer, though they lead its project", async () => {
    await env.DB.prepare("UPDATE tenants SET volunteers_enabled = 1 WHERE id = ?").bind(T).run();
    world.tenant = { ...world.tenant, volunteersEnabled: true };
    await run();
    const checker = await person();
    await give(checker);
    await finish(checker);
    const { check } = (await read())!;
    const { id, project_id, write_id } = await checkTask(check.id);
    const volunteer = await person({ standing: "volunteer" });
    await seedMember(project_id, volunteer.id, "lead");
    expect([await status(read(volunteer)), (await previews(volunteer))[0], await linked(volunteer)]).toEqual([403, 403, false]);
    expect(await approve(volunteer, check.id, write_id)).toEqual([403, { ok: false, reason: "not_allowed" }]);
    await env.DB.prepare("UPDATE tasks SET reviewer_id = ? WHERE id = ?").bind(volunteer.id, id).run();
    expect((await read(world.admin))!.reviewerChange).toMatchObject({ cannot: true });
    expect((await read(volunteer))!.approve).toBeNull();
    expect((await approve(volunteer, check.id, write_id))[0]).toBe(403);
    // A Lead who is not a volunteer reviews it.
    const lead = await person();
    await seedMember(project_id, lead.id, "lead");
    await env.DB.prepare("UPDATE tasks SET reviewer_id = NULL WHERE id = ?").bind(id).run();
    expect((await read(lead))!.approve).toBe(write_id);
  });

  it("once a Cataloguer finished it, is opened and approved by the person named to review it", async () => {
    await run();
    const [checker, reviewer, other] = [await person(), await person({ standing: "reviewer" }), await person({ standing: "reviewer" })];
    await give(checker);
    await finish(checker);
    const { check } = (await read())!;
    const reads = async (user: User) => [await status(read(user)), (await previews(user))[0], await linked(user)];
    // With nobody named, any Reviewer may review it, and so opens it; a Cataloguer does not.
    expect(await reads(other)).toEqual([200, 409, true]);
    expect(await reads(await person())).toEqual([403, 403, false]);
    await env.DB.prepare("UPDATE tasks SET reviewer_id = ? WHERE subject_id = ?").bind(reviewer.id, check.id).run();
    expect(await reads(reviewer)).toEqual([200, 409, true]);
    expect(await reads(other)).toEqual([403, 403, false]);

    const { write_id } = await checkTask(check.id);
    expect((await read(reviewer))!).toMatchObject({ approve: write_id, check: { finished: true, mayAnswer: false } });
    expect((await read(checker))!.approve).toBeNull();
    const before = await rows("SELECT * FROM pipeline_volumes WHERE id = ?", one);
    expect(await approve(checker, check.id, write_id)).toEqual([403, { ok: false, reason: "not_allowed" }]);
    expect(await approve(reviewer, check.id, "stale")).toEqual([409, { ok: false, reason: "changed" }]);
    expect(await approve(reviewer, check.id, write_id)).toEqual([200, { ok: true }]);
    expect(await checkTask(check.id)).toMatchObject({ state: "done", review_outcome: "approved", reviewer_id: reviewer.id });
    expect(await rows("SELECT * FROM pipeline_volumes WHERE id = ?", one)).toEqual(before);
    // The page they approved it on still opens, with nothing left to approve.
    expect((await read(reviewer))!.approve).toBeNull();
    expect((await approve(reviewer, check.id, write_id))[0]).toBe(409);
  });

  it("is opened by its own address to be approved, although the volume has a newer check or a newer handover", async () => {
    await run();
    const [checker, reviewer] = [await person(), await person({ standing: "reviewer" })];
    await give(checker);
    await answer(keys[0], "full_image");
    await finish(checker);
    const first = (await read())!.check.id;
    await run({ digests: { [keys[0]]: digestOf("another") } });
    const newer = (await read())!.check;
    expect(newer.id).not.toBe(first);
    expect((await pageCheckKind.labelSubjects!(db(), T, [first])).get(first)!.href).toBe(`/admin/capture/qc/${one}?view=check&check=${first}`);
    const { write_id } = await checkTask(first);
    const earlier = (await read(reviewer, first))!;
    expect(earlier).toMatchObject({ approve: write_id, check: { id: first, finished: true, outcome: "process_again" } });
    // Its pages and answers are the ones of its own run; the images shown would be of another.
    expect(earlier).toMatchObject({ imageBase: null, previews: false, check: { earlier: true } });
    expect(earlier.pages.map((p) => [p.pageKey, p.position, p.answer?.answer ?? null])).toEqual([[keys[0], 1, "full_image"], [keys[1], 2, null], [keys[2], 3, null], [keys[3], 4, null]]);
    expect((await read())!).toMatchObject({ imageBase: expect.any(String), check: { earlier: false } });
    // A check not finished is always the volume's last one.
    expect((await read(world.steward, newer.id))!.check.id).toBe(newer.id);
    await env.DB.prepare("UPDATE capture_deliveries SET received_at = ? WHERE pipeline_volume_id = ?").bind(world.clock.now + 60_000, one).run();
    const moved = (await read(reviewer, first))!;
    expect(moved).toMatchObject({ approve: write_id, previews: false, imageBase: null, check: { earlier: true } });
    expect(moved.pages).toEqual(earlier.pages);
    expect([await linked(reviewer, first), await linked(reviewer, newer.id)]).toEqual([true, false]);
    expect(await approve(reviewer, first, write_id)).toEqual([200, { ok: true }]);
  });

  it("of an earlier run keeps its pages and answers, whatever was changed on the same handover since", async () => {
    await run({ flags: [[keys[1], "cuts_vetoed"]] });
    await answer(keys[0], "full_image");
    await answer(keys[1], "defect", "Test note");
    await finish();
    const first = (await read())!.check.id;
    await env.DB.prepare("UPDATE capture_qc_decisions SET decision = 'excluded' WHERE captua_record_id = 11").run();
    await run();
    expect((await read())!.pages.map((p) => p.pageKey)).toEqual([keys[1], keys[2], keys[3]]);
    const earlier = (await read(world.steward, first))!;
    expect(earlier.imageBase).toBeNull();
    expect(earlier.pages.map((p) => [p.pageKey, p.position, p.flags, p.answer])).toEqual([
      [keys[0], 1, [], { answer: "full_image", reason: null, note: null }],
      [keys[1], 2, ["cuts_vetoed"], { answer: "defect", reason: null, note: "Test note" }],
      [keys[2], 3, [], null],
      [keys[3], 4, [], null],
    ]);
  });

  it("once finished keeps the pages it was made on when one is excluded before the volume is processed again", async () => {
    await run();
    await answer(keys[0], "full_image");
    await finish();
    expect((await read())!).toMatchObject({ imageBase: expect.any(String), check: { finished: true, earlier: false } });
    await env.DB.prepare("UPDATE capture_qc_decisions SET decision = 'excluded' WHERE captua_record_id = 11").run();
    const view = (await read())!;
    expect(view).toMatchObject({ imageBase: null, check: { earlier: true } });
    expect(view.pages.map((p) => [p.pageKey, p.answer?.answer ?? null])).toEqual([[keys[0], "full_image"], [keys[1], null], [keys[2], null], [keys[3], null]]);
  });

  it("admits those who did or review an earlier check to that one only", async () => {
    await run();
    const [checker, other] = [await person(), await person({ standing: "reviewer" })];
    await give(checker);
    await answer(keys[0], "full_image");
    await finish(checker);
    const first = (await read())!.check.id;
    await run({ digests: { [keys[0]]: digestOf("another") } });
    const newer = (await read())!.check.id;
    const reads = async (user: User) => [await status(read(user, first)), await linked(user, first), await status(read(user, newer)), await status(read(user)), await linked(user, newer)];
    const only = [200, true, 403, 403, false];
    // The one who did it, and a Reviewer who may review it while nobody is named.
    expect([await reads(checker), await reads(other)]).toEqual([only, only]);
    // A steward finishes the newer one, whose task is withdrawn: its answers are nobody else's to read.
    await finish();
    expect([await reads(checker), await reads(other)]).toEqual([only, only]);
    const { write_id } = await checkTask(first);
    expect(await approve(other, first, write_id)).toEqual([200, { ok: true }]);
    expect(await reads(other)).toEqual(only);
  });

  it("has the pages that were processed, numbered as they were, without an excluded opening", async () => {
    await writeSet(world, one, [{ captuaRecordId: 11, decision: "excluded" }]);
    await run();
    const view = (await read())!;
    expect(view.pages.map((p) => [p.pageKey, p.position, p.role])).toEqual([[keys[1], 1, "left"], [keys[2], 2, "right"], [keys[3], 3, "single"]]);
    const { check } = view;
    expect(await answerPage(d(), world.tenant, world.steward, { checkId: check.id, pageKey: keys[0], revision: check.revision, answer: "fine" })).toEqual({ ok: false, reason: "unknown_page" });
    const [row] = await loadCaptureVolumes(db(), T, world.clock.now);
    expect(row).toMatchObject({ state: "pages_to_check", pages: 3 });
  });

  it("asks after a later run only for the pages that changed, and knows a kept full image", async () => {
    await run();
    await answer(keys[0], "full_image");
    await finish();
    expect((await read())!.check).toMatchObject({ finished: true, outcome: "process_again" });
    await run({ digests: { [keys[0]]: digestOf("another") } });
    const view = (await read())!;
    expect(view.pages.filter((p) => p.mustLook).map((p) => p.pageKey)).toEqual([keys[0]]);
    expect(view.unchanged).toBe(3);
    expect(view.pages.map((p) => p.fullImage)).toEqual([true, false, false, false]);
  });

  it("is read by its person and those who work in capture, answered by its person or a steward, and refused to others", async () => {
    await run();
    const checker = await person();
    const other = await person();
    expect(await status(read(checker))).toBe(403);
    await give(checker);
    expect(await read(checker)).toMatchObject({ worker: false, check: { mayAnswer: true } });
    expect(await status(read(other))).toBe(403);
    expect([await linked(checker), await linked(other), await linked()]).toEqual([true, false, true]);
    // The previews are read by the same people.
    expect(await previews(checker)).toEqual([409, "no_review_bucket"]);
    expect(await previews(other)).toEqual([403]);
    await finish();
    expect((await read())!.check).toMatchObject({ finished: true, outcome: "accepted" });
  });

  it("is not shown once another handover has come in", async () => {
    await run();
    await env.DB.prepare("UPDATE capture_deliveries SET received_at = ? WHERE pipeline_volume_id = ?").bind(world.clock.now + 60_000, one).run();
    expect(await read()).toBeNull();
    expect(await linked()).toBe(false);
  });
});

// @version v0.12.0
