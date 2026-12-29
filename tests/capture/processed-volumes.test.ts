/**
 * Tests — captured volumes on Volumes, once their capture is approved
 *
 * This suite takes a captured volume through processing, its page check,
 * the sample and publication, and reads the Volumes screen at each step
 * (`app/lib/capture/screens.server.ts`). It pins:
 *
 *   - the state shown at each step, and that the Captua unit is told what
 *     it was told before (`review_pending`) for all of those between the
 *     run's report and publication;
 *   - what a row carries: the collection, the flagged pages, the person
 *     the check is given to, since when it is processed, and from when it
 *     can be published;
 *   - an accepted volume that is in no sample to pass, or that a refused
 *     start left received: it is offered again, and gets to ready;
 *   - settings changed after a volume is ready: it is to be processed
 *     again (the refusal to publish it is in publish.test.ts);
 *   - who is offered the actions, and that a member of staff who posts to
 *     them all the same is refused;
 *   - giving a page check to a person, and to whom it is not given;
 *   - the volume's stage elsewhere and the digitization queue's state.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { RouterContextProvider } from "react-router";
import { applyMigrations, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { person, rows, status } from "../helpers/capture-world";
import { createGrantUser } from "../helpers/auth";
import { wrapD1 } from "../helpers/media-pipeline";
import { capture, deps, finishRun, OTHER_SECTION, processingWorld, report, RUNNER, SECTION, type ProcessingWorld, type ReportOptions } from "../helpers/processing-world";
import { tenantContext, userContext, type User } from "../../app/context";
import { loadCaptureVolumes, loadReferenceScreenStates, loadVolumeScreenStates } from "../../app/lib/capture/screens.server";
import { readCaptureStages } from "../../app/lib/capture/volume-stage.server";
import { leftOutReason, mayProcess, mayPublish } from "../../app/lib/capture/screens";
import { withdrawCaptureRequest } from "../../app/lib/capture/capture-requests.server";
import { handoverQueueState } from "../../app/lib/capture/queue";
import { answerPage, finishCheck, readPageCheck, sweepPageChecks } from "../../app/lib/pipeline/page-check.server";
import { assignPageCheckAction } from "../../app/lib/pipeline/page-check-person.server";
import { processVolumes } from "../../app/lib/pipeline/process.server";
import { passSample, releaseSample, removeFromSample, reserveSample, saveLevelSettings } from "../../app/lib/pipeline/settings.server";
import { loader } from "../../app/routes/_auth.admin.capture.volumes";
import { action as processAction } from "../../app/routes/_auth.admin.capture.volumes.process";
import { action as restrictAction } from "../../app/routes/_auth.admin.capture.volumes.$volumeId.restricted";
import { action as publishAction } from "../../app/routes/_auth.admin.media.volumes.$volumeId.publish";

const CODE = "co-test-001";
let world: ProcessingWorld;
let one: string;
beforeAll(applyMigrations);
beforeEach(async () => {
  world = await processingWorld([CODE]);
  one = world.volumes[CODE];
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

const db = () => drizzle(env.DB);
const now = () => world.clock.now;
const row = async () => (await loadCaptureVolumes(db(), T, now(), RUNNER)).find((r) => r.volumeId === one)!;
/** The state on Volumes, which its two other readers give too, and what the unit is told. */
async function states(): Promise<[string, string]> {
  const { state } = await row();
  expect((await loadVolumeScreenStates(db(), T, [one], now())).get(one)).toBe(state);
  expect((await loadReferenceScreenStates(db(), T, [CODE], now())).get(CODE)?.state).toBe(state);
  return [state, (await status(world, CODE)).state];
}
async function settings(background: "dark" | "light" = "dark"): Promise<string> {
  const saved = await saveLevelSettings(deps(world), world.tenant, world.steward, { descriptionId: SECTION, bound: true, background, material: "tonal" });
  if (!saved.ok) throw new Error(saved.reason);
  return saved.declarationId;
}
async function start(): Promise<string> {
  const [r] = await processVolumes(deps(world), world.tenant, world.steward, { volumeIds: [one] });
  if (!r.ok) throw new Error(r.reason);
  return r.runId;
}
const checkOf = async () => (await rows("SELECT id FROM pipeline_page_checks WHERE pipeline_volume_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", one))[0].id as string;
async function finish(answers: Array<[string, "fine" | "full_image"]> = []): Promise<void> {
  const d = { db: db(), now, newId: () => crypto.randomUUID() };
  const checkId = await checkOf();
  for (const [pageKey, answer] of answers) {
    const { revision } = (await readPageCheck(d.db, T, checkId))!;
    const said = await answerPage(d, world.tenant, world.steward, { checkId, pageKey, revision, answer });
    if (!said.ok) throw new Error(said.reason);
  }
  const { revision } = (await readPageCheck(d.db, T, checkId))!;
  const done = await finishCheck(d, world.tenant, world.steward, { checkId, revision, confirmed: true });
  if (!done.ok) throw new Error(done.reason);
}
const firstPage = async () => (await rows("SELECT page_key FROM pipeline_volume_pages WHERE pipeline_volume_id = ? ORDER BY seq LIMIT 1", one))[0].page_key as string;
/** A run the runner has reported and closed. */
async function processed(opts: ReportOptions = {}): Promise<string> {
  const runId = await start();
  await report(world, runId, one, opts);
  await finishRun(world, runId);
  return runId;
}
async function ready(): Promise<{ declarationId: string; runId: string }> {
  const declarationId = await settings();
  const runId = await processed();
  await finish();
  const passed = await passSample(deps(world), world.tenant, world.steward, { declarationId });
  if (!passed.ok) throw new Error(passed.reason);
  return { declarationId, runId };
}
function context(user: User, over: Record<string, unknown> = {}, tenant: Record<string, unknown> = {}): any {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, { ...world.tenant, digitizationEnabled: true, ...tenant });
  (ctx as any).cloudflare = { env: { ...env, ...world.appEnv, PIPELINE_SCRIPT_VERSION: RUNNER, PUBLIC_HOST_SUFFIX: ".fisqua.test", ...over }, ctx: { waitUntil: () => undefined } };
  return ctx;
}
const posted = (body: unknown) => new Request("https://neogranadina.fisqua.test/x", { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://neogranadina.fisqua.test" }, body: JSON.stringify(body) });
async function answered(p: Promise<Response>): Promise<{ status: number; body: any }> {
  try {
    const res = await p;
    return { status: res.status, body: await res.json().catch(() => null) };
  } catch (thrown) {
    if (thrown instanceof Response) return { status: thrown.status, body: null };
    throw thrown;
  }
}

describe("the states", () => {
  it("follows a volume from approval to ready, telling the unit what it was told before", async () => {
    expect(await states()).toEqual(["approved", "approved"]);
    expect(await row()).toMatchObject({ collection: null, restricted: false, runId: null, publishFrom: null, startedAt: null });
    const declarationId = await settings();
    expect(await row()).toMatchObject({ collection: { id: SECTION, title: "Test section" }, sampleOnly: true });

    const runId = await start();
    expect((await states())[0]).toBe("processing");
    expect(await row()).toMatchObject({ startedAt: now(), checkId: null });

    const page = await firstPage();
    await report(world, runId, one, { flags: [[page, "seam_lines_vetoed"], [page, "cuts_vetoed"]] });
    expect(await states()).toEqual(["pages_to_check", "review_pending"]);
    expect(await row()).toMatchObject({ flagged: 1, pages: 4, checker: null, checkId: await checkOf(), startedAt: null });

    await finish([[page, "fine"]]);
    expect(await states()).toEqual(["waiting_sample", "review_pending"]);
    expect(await row()).toMatchObject({ flagged: 0, checkId: null });

    const passed = await passSample(deps(world), world.tenant, world.steward, { declarationId });
    expect(passed.ok).toBe(true);
    expect(await states()).toEqual(["ready", "review_pending"]);
    // Its run has not closed: the runner's last report is still to come.
    expect(await row()).toMatchObject({ publishFrom: "run_open", runId, sampleOnly: false });
    const before = now();
    await finishRun(world, runId);
    const [{ spec_url_expires_at: expires }] = await rows("SELECT spec_url_expires_at FROM pipeline_runs WHERE id = ?", runId);
    world.clock.now = before;
    expect((await row()).publishFrom).toBe(expires);
    world.clock.now = Number(expires);
    expect((await row()).publishFrom).toBeNull();

    await env.DB.prepare("UPDATE pipeline_volumes SET state = 'published' WHERE id = ?").bind(one).run();
    expect(await states()).toEqual(["published", "published"]);
  });

  it("is to be processed again after a full image was kept, or its settings changed", async () => {
    await settings();
    await processed();
    await finish([[await firstPage(), "full_image"]]);
    expect(await states()).toEqual(["process_again", "review_pending"]);
    await processed();
    expect((await states())[0]).toBe("pages_to_check");
    await settings("light");
    expect((await states())[0]).toBe("process_again");
  });

  it("is to be processed again when its sample waits for a pass of a runner no longer in use", async () => {
    await settings();
    await processed();
    await finish();
    expect((await states())[0]).toBe("waiting_sample");
    const [later] = await loadCaptureVolumes(db(), T, now(), "v1.10.0");
    expect(later.state).toBe("process_again");
  });

  it("shows a run that failed, the first and a later one, with the runner's words", async () => {
    await settings();
    await processed({ outcome: "aborted" });
    expect(await states()).toEqual(["failed", "failed"]);
    expect((await row()).problem).toEqual({ kind: "pipeline", message: "The stage failed." });
    await processed();
    await finish([[await firstPage(), "full_image"]]);
    await processed({ outcome: "aborted" });
    expect((await states())[0]).toBe("failed");
  });

  it("reads as past capture QC where a volume's stage and the queue are shown", async () => {
    await settings();
    await processed();
    const [{ description_id: id }] = await rows("SELECT description_id FROM pipeline_volumes WHERE id = ?", one);
    expect((await readCaptureStages(db(), T, [id], now())).get(id)).toMatchObject({ stage: "qc_passed", screenState: "pages_to_check", failing: false });
    for (const s of ["pages_to_check", "process_again", "waiting_sample", "ready"] as const) expect(handoverQueueState(s)).toBe("approved");
  });
});

describe("an accepted volume its settings can no longer be passed with", () => {
  /** Processes it, or says why not. */
  const ask = async (over: Parameters<typeof deps>[1] = {}) => (await processVolumes(deps(world, over), world.tenant, world.steward, { volumeIds: [one] }))[0];
  const offered = async () => {
    const r = await row();
    expect([(await states())[0], mayProcess(r)]).toEqual(["process_again", true]);
  };

  it("joins the sample again after a refused start of another steward took it out", async () => {
    const declarationId = await settings();
    const first = await person({ isAdmin: true });
    const key = { tenantId: T, declarationId, scriptVersion: RUNNER };
    // The first steward's start took the place; the second one's run used it and ended.
    expect(await reserveSample(db(), key, [one], first.id, 1)).toEqual([one]);
    await processed();
    await releaseSample(db(), key, [one], first.id, 1);
    expect(await rows("SELECT * FROM pipeline_sample_volumes")).toEqual([]);
    await finish();
    await offered();
    await processed();
    expect((await states())[0]).toBe("waiting_sample");
    expect(await ask()).toMatchObject({ ok: false, reason: "nothing_to_do" });
    expect(await passSample(deps(world), world.tenant, world.steward, { declarationId })).toEqual({ ok: true });
    expect((await states())[0]).toBe("ready");
  });

  it("joins it again after it was taken out and the one left took other settings", async () => {
    const declarationId = await settings();
    const two = await capture(world, "co-test-002", SECTION);
    await processed();
    await finish();
    expect(await reserveSample(db(), { tenantId: T, declarationId, scriptVersion: RUNNER }, [two], world.steward.id, now())).toEqual([two]);
    const take = (volumeId: string) => removeFromSample(deps(world), world.tenant, world.steward, { declarationId, volumeId });
    expect(await take(one)).toEqual({ ok: true });
    const own = await saveLevelSettings(deps(world), world.tenant, world.steward, { descriptionId: "unit-co-test-002", bound: true, background: "light", material: "tonal" });
    expect(own.ok).toBe(true);
    expect(await take(two)).toEqual({ ok: false, reason: "last_volume" });
    await offered();
    await processed();
    expect((await states())[0]).toBe("waiting_sample");
    expect(await take(two)).toEqual({ ok: true });
    expect(await passSample(deps(world), world.tenant, world.steward, { declarationId })).toEqual({ ok: true });
    expect((await states())[0]).toBe("ready");
  });

  it("is processed again when a refused start left it received, whatever its check says", async () => {
    const move = (level: string) => env.DB.prepare("UPDATE descriptions SET parent_id = ? WHERE id = 'unit-co-test-001'").bind(level).run();
    for (const checked of [true, false]) {
      world = await processingWorld([CODE]);
      one = world.volumes[CODE];
      const saved = await saveLevelSettings(deps(world), world.tenant, world.steward, { descriptionId: OTHER_SECTION, bound: true, background: "light", material: "tonal" });
      expect(saved.ok).toBe(true);
      if (checked) await ready();
      else {
        await settings();
        await processed();
      }
      await move(OTHER_SECTION);
      let step: "ready" | "received" | "moved" = "ready";
      const moving = drizzle(wrapD1(env.DB, {
        before: async (text) => {
          if (/SET state = 'received'/.test(text)) step = "received";
          else if (step === "received") {
            step = "moved";
            await move(SECTION);
          }
        },
      }));
      expect(await ask({ db: moving })).toMatchObject({ ok: false, reason: "changed" });
      expect([step, (await rows("SELECT state FROM pipeline_volumes WHERE id = ?", one))[0].state]).toEqual(["moved", "received"]);
      await offered();
      await processed();
      expect((await states())[0]).toBe(checked ? "ready" : "pages_to_check");
    }
  });
});

describe("publishing", () => {
  it("shows a ready volume as to process again once its settings have changed", async () => {
    await ready();
    expect((await row()).state).toBe("ready");
    await settings("light");
    expect((await row()).state).toBe("process_again");
  });

  it("does not offer or accept the actions from staff who are not stewards", async () => {
    const { runId } = await ready();
    const staff = await createGrantUser("staff", { name: "Test Staff" });
    const seen = async (user: User) => (await loader({ request: new Request("https://x.test/"), params: {}, context: context(user) } as any)) as any;
    expect((await seen(staff)).steward).toBe(false);
    expect((await seen(world.steward)).steward).toBe(true);
    const args = (body: unknown, user = staff) => ({ request: posted(body), params: { volumeId: one }, context: context(user) }) as any;
    expect((await answered(processAction(args({ volumeIds: [one] })))).status).toBe(403);
    expect((await answered(restrictAction(args({ restricted: true })))).status).toBe(403);
    expect((await answered(publishAction(args({ run_id: runId })))).status).toBe(403);
    // A steward passes where they were stopped.
    expect(await answered(processAction(args({ volumeIds: [one] }, world.steward)))).toMatchObject({ status: 200, body: { results: [{ ok: false, reason: "nothing_to_do" }] } });
    expect((await answered(publishAction(args({ run_id: runId }, world.steward)))).status).not.toBe(403);
    expect((await answered(restrictAction(args({ restricted: true }, world.steward)))).status).toBe(200);
  });
});

describe("what the page offers", () => {
  const seen = async (over: Record<string, unknown> = {}, tenant: Record<string, unknown> = {}) =>
    (await loader({ request: new Request("https://x.test/"), params: {}, context: context(world.steward, over, tenant) } as any)) as any;

  it("counts the flagged pages among those to look at, whatever an earlier check said of them", async () => {
    await settings();
    const keys = (await rows("SELECT page_key FROM pipeline_volume_pages WHERE pipeline_volume_id = ? ORDER BY seq", one)).map((r) => r.page_key as string);
    const flags = [[keys[0], "cuts_vetoed"], [keys[1], "cuts_vetoed"]] as Array<[string, string]>;
    await processed({ flags });
    await finish([[keys[0], "fine"], [keys[1], "fine"]]);
    // The two flagged pages come out as before, and another does not.
    await settings("light");
    await processed({ flags, digests: { [keys[3]]: "b".repeat(64) } });
    expect(await row()).toMatchObject({ state: "pages_to_check", flagged: 0, pages: 1 });
    // A page flagged in this run and asked for again has a verdict already.
    const d = { db: db(), now, newId: () => crypto.randomUUID() };
    await answerPage(d, world.tenant, world.steward, { checkId: await checkOf(), pageKey: keys[0], revision: 0, answer: "recapture", reason: "blur" });
    await finish();
    const [{ id }] = await rows("SELECT id FROM pipeline_capture_requests");
    world.clock.now += 1000;
    expect(await withdrawCaptureRequest(d, world.tenant, world.steward, { requestId: id })).toEqual({ ok: true });
    expect(await row()).toMatchObject({ state: "pages_to_check", flagged: 1, pages: 1 });
  });

  it("says why a volume to check has no check yet", async () => {
    await settings();
    const runId = await start();
    const page = await firstPage();
    await report(world, runId, one, {
      flags: Array.from({ length: 500 }, (_, i): [string, string] => [page, `code_${i}`]), truncated: true, reader: { getText: async () => null },
    });
    expect(await row()).toMatchObject({ state: "pages_to_check", checkId: null, checkWait: "flags" });
    await env.DB.prepare("UPDATE pipeline_run_volumes SET flags_ingested_at = 1").run();
    expect(await row()).toMatchObject({ checkId: null, checkWait: "check" });
    await sweepPageChecks({ db: db(), now, newId: () => crypto.randomUUID() } as any);
    expect(await row()).toMatchObject({ checkId: await checkOf(), checkWait: null });
  });

  it("does not offer to process a volume its run still holds", async () => {
    await settings();
    const runId = await start();
    await report(world, runId, one);
    await finish([[await firstPage(), "full_image"]]);
    const held = await row();
    expect(held).toMatchObject({ state: "process_again", held: true });
    expect([mayProcess(held), leftOutReason(held)]).toEqual([false, "run_open"]);
    await finishRun(world, runId);
    expect(mayProcess(await row())).toBe(true);
  });

  it("does not offer to process a volume that failed while its run holds it", async () => {
    await settings();
    const two = await capture(world, "co-test-002", SECTION);
    const [r] = await processVolumes(deps(world), world.tenant, world.steward, { volumeIds: [one, two] });
    if (!r.ok) throw new Error(r.reason);
    await report(world, r.runId, one, { outcome: "aborted" });
    const failed = await row();
    expect(failed).toMatchObject({ state: "failed", held: true });
    expect([mayProcess(failed), leftOutReason(failed)]).toEqual([false, "run_open"]);
    await report(world, r.runId, two);
    await finishRun(world, r.runId);
    expect(await row()).toMatchObject({ state: "failed", held: false });
    expect(mayProcess(await row())).toBe(true);
  });

  it("counts the flags of a check made again through the pages it asks for, one look-up each", async () => {
    let text = "";
    await loadCaptureVolumes(drizzle(wrapD1(env.DB, { before: async (q) => void (/ AS flagged/.test(q) && (text = q)) })), T, now(), RUNNER);
    expect(text).toBe("");
    await settings();
    await processed();
    await loadCaptureVolumes(drizzle(wrapD1(env.DB, { before: async (q) => void (/ AS flagged/.test(q) && (text = q)) })), T, now(), RUNNER);
    const plan = (await rows(`EXPLAIN QUERY PLAN ${text}`, ...Array(text.split("?").length - 1).fill(null))).map((p) => p.detail as string);
    // The items are found by run, volume and page: never read once for the list, nor the list once for each item.
    const byPage = plan.filter((d) => /^SEARCH fi .*\(run_id=\? AND pipeline_volume_id=\? AND page_key=\?/.test(d));
    expect(byPage, plan.join("\n")).toHaveLength(1);
    expect(plan.filter((d) => /LIST SUBQUERY/.test(d) && /CORRELATED/.test(d))).toEqual([]);
  });

  it("does not offer to publish where publishing is off, or to give a check where tasks are off", async () => {
    await settings();
    await processed();
    expect((await seen()).candidates).not.toBeNull();
    expect((await seen({}, { workSystemEnabled: false })).candidates).toBeNull();
    await finish();
    const [{ id }] = await rows("SELECT id FROM pipeline_recipe_declarations");
    await passSample(deps(world), world.tenant, world.steward, { declarationId: id });
    // The page reads the clock itself; by then the run's links have expired.
    vi.spyOn(Date, "now").mockReturnValue(world.clock.now + 30 * 86_400_000);
    const offered = async (value: string) => (await seen({ PIPELINE_PUBLISH_ENABLED: value })).volumes[0];
    expect(mayPublish(await offered("true"))).toBe(true);
    const off = await offered("false");
    expect(off).toMatchObject({ state: "ready", publishFrom: "off" });
    expect([mayPublish(off), leftOutReason(off)]).toEqual([false, "not_set_up"]);
    vi.restoreAllMocks();
  });
});

describe("giving the check to a person", () => {
  const give = (user: User, reviewerId: string | null) =>
    answered(assignPageCheckAction(db(), new Request("https://x.test/", { method: "POST", body: JSON.stringify({ reviewerId }) }), one, world.tenant, user, now()));

  it("gives, moves and releases it, and files it again when its task is gone", async () => {
    await settings();
    expect(await give(world.steward, null)).toMatchObject({ status: 409, body: { error: "no_check" } });
    await processed();
    const a = await person();
    const b = await person();
    expect(await give(world.steward, a.id)).toEqual({ status: 200, body: { reviewerId: a.id } });
    expect((await row()).checker?.id).toBe(a.id);
    await env.DB.prepare("UPDATE tasks SET state = 'in_progress' WHERE kind = 'capture.page-check'").run();
    expect((await give(world.steward, b.id)).status).toBe(200);
    expect((await row()).checker?.id).toBe(b.id);
    expect((await give(world.steward, null)).status).toBe(200);
    expect((await row()).checker).toBeNull();
    await env.DB.prepare("UPDATE tasks SET state = 'withdrawn', closed_at = ? WHERE kind = 'capture.page-check'").bind(now()).run();
    expect((await give(world.steward, a.id)).status).toBe(200);
    expect((await row()).checker?.id).toBe(a.id);
  });

  it("refuses a volunteer, a stranger, and an assigner without the right", async () => {
    await settings();
    await processed();
    const helper = await person({ standing: "volunteer" });
    const staff = await person();
    expect((await give(world.steward, helper.id)).status).toBe(422);
    expect((await give(world.steward, "nobody")).status).toBe(422);
    expect((await give(staff, staff.id)).status).toBe(403);
  });
});

// @version v0.12.0
