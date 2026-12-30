/**
 * Tests — what the page of a volume reads
 *
 * This suite takes a captured volume through a run, its check and its
 * publication, and reads its page, the page of one of its pages, and
 * their histories (`app/lib/capture/volume-page.server.ts`). It pins:
 *
 *   - who may read them, and that a volume of another workspace is not
 *     found;
 *   - the volume's images, description and strip of facts, as published
 *     and once the volume is reopened, with the last check of its run
 *     finished or not;
 *   - which photographs are shown beside the pages of a publication that
 *     did not keep its delivery;
 *   - what can be asked of it, with a list of changes open, with an older
 *     run than the list's, without a delivery, registered from a file and
 *     with newer settings or another runner;
 *   - what the check of its pages waits for;
 *   - one page, its neighbors and its history, where an answer carried
 *     from one check to the next is one answer, on the day it was given;
 *   - the entries of the volume's history;
 *   - that a volume of 600 pages takes no more queries than one of four.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { createTestUser, storeAccess } from "../helpers/auth";
import { makeUserContext } from "../helpers/context";
import { applyMigrations, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { deliver, manifest, rows, volume } from "../helpers/capture-world";
import { countingD1 } from "../helpers/counting-d1";
import { deps, finishRun, passGate, processingWorld, publishProcessed, report, SECTION, type ProcessingWorld } from "../helpers/processing-world";
import { loadVolumeHistory, loadVolumePageView, loadVolumeView, volumeOfDescription } from "../../app/lib/capture/volume-page.server";
import { reopenStatements } from "../../app/lib/capture/reopen.server";
import { loadCaptureQcVolume } from "../../app/lib/capture/viewer.server";
import { loadCaptureRequests, withdrawCaptureRequest } from "../../app/lib/capture/capture-requests.server";
import { answerPage, finishCheck } from "../../app/lib/pipeline/page-check.server";
import { processVolumes } from "../../app/lib/pipeline/process.server";
import { saveLevelSettings } from "../../app/lib/pipeline/settings.server";
import { markPage, readChangeList, sendChanges } from "../../app/lib/pipeline/volume-changes.server";
import type { User } from "../../app/context";

const REF = "co-test-001";
let world: ProcessingWorld;
let one: string;
let keys: string[];
const db = () => drizzle(env.DB);
beforeAll(applyMigrations);

async function settings(background: "dark" | "light") {
  const saved = await saveLevelSettings(deps(world), world.tenant, world.steward, { descriptionId: SECTION, bound: true, background, material: "tonal" });
  if (!saved.ok) throw new Error(saved.reason);
  await passGate(world, saved.declarationId);
}
async function run(flags: Array<[string, string]> = []): Promise<string> {
  world.clock.now += 1000;
  const [r] = await processVolumes(deps(world), world.tenant, world.steward, { volumeIds: [one] });
  if (!r.ok) throw new Error(r.reason);
  expect((await report(world, r.runId, one, { flags })).status).toBe(200);
  await finishRun(world, r.runId);
  return r.runId;
}
async function checked(answers: Record<string, any>) {
  const [check] = await rows("SELECT * FROM pipeline_page_checks WHERE pipeline_volume_id = ? AND origin = 'run' ORDER BY created_at DESC, rowid DESC LIMIT 1", one);
  let { revision } = check;
  for (const [pageKey, a] of Object.entries(answers)) {
    const out = await answerPage(deps(world), world.tenant, world.steward, { checkId: check.id, pageKey, revision, ...a });
    if (!out.ok) throw new Error(out.reason);
    revision = out.revision;
  }
  expect(await finishCheck(deps(world), world.tenant, world.steward, { checkId: check.id, revision, confirmed: true })).toMatchObject({ ok: true });
}
const seen = async () => {
  const list = await readChangeList(db(), T, one);
  const [{ last_run_id }] = await rows("SELECT last_run_id FROM pipeline_volumes WHERE id = ?", one);
  return { runId: last_run_id as string, listId: list?.id ?? null, revision: list?.revision ?? 0 };
};
async function marked(pageKey: string, change: "recapture" | "full_image", extra: object = {}) {
  world.clock.now += 1000;
  expect(await markPage(deps(world), world.tenant, world.steward, { volumeId: one, ...(await seen()), pageKey, change, ...extra })).toMatchObject({ ok: true });
}
async function sent() {
  world.clock.now += 1000;
  const out = await sendChanges(deps(world), world.tenant, world.steward, { volumeId: one, ...(await seen()) });
  expect(out).toMatchObject({ ok: true });
}
const view = (user: User = world.steward, id = one, d = db()) => loadVolumeView(d, world.tenant, user, id, world.clock.now, world.scriptVersion);
const page = (key: string, user: User = world.steward) => loadVolumePageView(db(), world.tenant, user, one, key, world.clock.now, world.scriptVersion);
const refusal = async (p: Promise<unknown>) => p.then(() => null, (e: unknown) => (e as Response).status);
async function member(over: object = {}): Promise<User> {
  const row = await createTestUser({});
  return storeAccess({ ...makeUserContext({ id: row.id, tenantId: row.tenantId, email: row.email, name: row.name, standing: "cataloguer" }), ...over } as User);
}

beforeEach(async () => {
  world = await processingWorld([REF]);
  one = world.volumes[REF];
  await settings("dark");
  keys = (await rows("SELECT page_key FROM pipeline_volume_pages WHERE pipeline_volume_id = ? ORDER BY seq", one)).map((r) => r.page_key);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await run([[keys[3], "no_page_mask"]]);
  await checked({ [keys[3]]: { answer: "defect", note: "A stain" } });
  await publishProcessed(world, one);
});

describe("who may read it", () => {
  it("admits the people of the Volumes screen, and offers changes to those who process volumes", async () => {
    expect((await view()).changes.may).toBe(true);
    expect(await refusal(view(await member()))).toBe(403);
    expect(await refusal(page(keys[0], await member()))).toBe(403);
    expect(await refusal(loadVolumeView(db(), { ...world.tenant, digitizationEnabled: false }, world.steward, one, world.clock.now, ""))).toBe(404);
    const withoutPipeline = await loadVolumeView(db(), { ...world.tenant, mediaPipelineEnabled: false }, world.steward, one, world.clock.now, world.scriptVersion);
    expect(withoutPipeline.changes.may).toBe(false);
  });

  it("does not find a volume of another workspace, nor a page that is not in the volume", async () => {
    expect(await refusal(loadVolumeView(db(), { ...world.tenant, id: "another" }, world.steward, one, world.clock.now, ""))).not.toBeNull();
    expect(await refusal(view(world.steward, "no-such-volume"))).toBe(404);
    expect(await refusal(page("no-such-page"))).toBe(404);
  });
});

describe("the volume", () => {
  it("shows the published images, the description and where each step stands", async () => {
    const v = await view();
    expect(v).toMatchObject({
      id: one, referenceCode: REF, title: `Test unit ${REF}`, state: "published",
      description: { id: `unit-${REF}`, mayOpen: true },
      facts: {
        captured: { photographs: 4 },
        captureQc: { done: true, approved: 3, rejected: 0, excluded: 0, openings: 3 },
        processed: { pages: 4 },
        checked: { answered: 1 },
      },
      changes: { listId: null, revision: 0, marks: [], refusal: null, outdated: false },
    });
    expect(v.imagesPublishedAt).toBeGreaterThan(0);
    expect(v.pages.map((p) => [p.pageKey, p.position])).toEqual(keys.map((k, i) => [k, i + 1]));
    expect(v.pages[3].flags).toEqual(["no_page_mask"]);
    expect(v.previews).toBe(false);
  });

  it("links to the public page only of a published description", async () => {
    world.tenant = { ...world.tenant, publicSiteUrl: "https://site.example.test/" };
    await env.DB.prepare("UPDATE descriptions SET is_published = 0 WHERE id = ?").bind(`unit-${REF}`).run();
    expect((await view()).description).toMatchObject({ published: false, publicPage: null });
    await env.DB.prepare("UPDATE descriptions SET is_published = 1 WHERE id = ?").bind(`unit-${REF}`).run();
    expect((await view()).description).toMatchObject({ published: true, publicPage: { url: `https://site.example.test/${REF}/`, site: "site.example.test" } });
  });

  it("keeps showing what readers see once the volume is reopened, and leaves the earlier run out of the strip", async () => {
    const before = await view();
    await marked(keys[1], "recapture", { reason: "blur" });
    await sent();
    const after = await view();
    expect(after).toMatchObject({ state: "retakes_requested", imagesPublishedAt: before.imagesPublishedAt, imageBase: before.imageBase, pages: before.pages });
    expect(after.facts).toMatchObject({ captureQc: { done: false, rejected: 1 }, processed: null, checked: null });
    expect(after.changes.refusal).toBe("not_published");
  });

  it("shows the changes marked, and why they cannot be sent", async () => {
    await marked(keys[0], "full_image");
    expect((await view()).changes).toMatchObject({ revision: 1, marks: [{ pageKey: keys[0], change: "full_image" }], refusal: null });
    await env.DB.prepare("UPDATE pipeline_volumes SET state = 'received' WHERE id = ?").bind(one).run();
    expect((await view()).changes).toMatchObject({ marks: [{ pageKey: keys[0] }], refusal: "not_published" });
  });

  it("says when the settings are newer than those it was published with", async () => {
    world.clock.now += 1000;
    await settings("light");
    expect((await view()).changes.outdated).toBe(true);
  });

  it("says when the runner is a later one, and not when it is an earlier one", async () => {
    const on = async (version: string) => (await loadVolumeView(db(), world.tenant, world.steward, one, world.clock.now, version)).changes.outdated;
    expect(await on("v1.10.0")).toBe(true);
    for (const version of ["v1.8.0", "v1.9.0", "", "main"]) expect(await on(version), version).toBe(false);
  });

  it("names the run its pages are of, and whether it was registered from a file", async () => {
    const [{ last_run_id }] = await rows("SELECT last_run_id FROM pipeline_volumes WHERE id = ?", one);
    expect((await view()).changes).toMatchObject({ runId: last_run_id, fromFile: false });
    await env.DB.prepare("UPDATE capture_deliveries SET route = 'file', scanner_id = NULL").run();
    expect((await view()).changes).toMatchObject({ fromFile: true, refusal: null });
  });

  it("shows the photographs of the present delivery only when it came before the publication that kept none", async () => {
    const [{ id }] = await rows("SELECT id FROM capture_deliveries WHERE state = 'registered'");
    await env.DB.prepare("UPDATE pipeline_publications SET delivery_id = NULL").run();
    expect((await view()).deliveryId).toBe(id);
    await marked(keys[1], "recapture", { reason: "blur" });
    await sent();
    world.clock.now += 1000;
    await deliver(world, manifest([volume(REF, { noRejected: true, retaken: true })]));
    expect(await view()).toMatchObject({ deliveryId: null, previews: false });
    await env.DB.prepare("UPDATE pipeline_publications SET delivery_id = ?").bind(id).run();
    expect((await view()).deliveryId).toBe(id);
  });

  it("does not say the pages were checked while the last check of the run is open", async () => {
    world.clock.now += 1000;
    await db().batch(reopenStatements(db(), { tenantId: T, volumeId: one, now: world.clock.now }) as any);
    await env.DB.prepare("UPDATE pipeline_run_volumes SET page_digests = NULL").run();
    await run();
    expect((await view()).facts).toMatchObject({ processed: { pages: 4 }, checked: null });
    await checked({ [keys[1]]: { answer: "recapture", reason: "blur" } });
    world.clock.now += 1000;
    const [{ id }] = await rows("SELECT id FROM pipeline_capture_requests WHERE state = 'open'");
    expect(await withdrawCaptureRequest(deps(world), world.tenant, world.steward, { requestId: id })).toEqual({ ok: true });
    expect(await view()).toMatchObject({ state: "pages_to_check", checkWait: null, facts: { processed: { pages: 4 }, checked: null } });
    await checked({});
    expect((await view()).facts.checked).not.toBeNull();
  });

  it("says what the check waits for while there is none", async () => {
    world.clock.now += 1000;
    await db().batch(reopenStatements(db(), { tenantId: T, volumeId: one, now: world.clock.now }) as any);
    await env.DB.prepare("UPDATE pipeline_run_volumes SET page_digests = NULL").run();
    const second = await run();
    expect(await view()).toMatchObject({ state: "pages_to_check", checkWait: null });
    await env.DB.prepare("DELETE FROM pipeline_page_answers WHERE check_id IN (SELECT id FROM pipeline_page_checks WHERE run_id = ?)").bind(second).run();
    await env.DB.prepare("DELETE FROM pipeline_page_checks WHERE run_id = ?").bind(second).run();
    expect(await view()).toMatchObject({ state: "pages_to_check", checkWait: "check" });
    await env.DB.prepare("UPDATE pipeline_run_volumes SET flags_truncated = 1, flags_ingested_at = NULL WHERE run_id = ?").bind(second).run();
    expect(await view()).toMatchObject({ state: "pages_to_check", checkWait: "flags" });
  });

  it("shows a volume without a delivery, of which nothing can be asked", async () => {
    await env.DB.prepare("UPDATE capture_deliveries SET state = 'superseded', superseded_by = id, superseded_at = 1, reference_code = 'co-other'").run();
    await env.DB.prepare("DELETE FROM pipeline_published_pages").run();
    await env.DB.prepare("UPDATE pipeline_publications SET delivery_id = NULL").run();
    const v = await view();
    expect(v).toMatchObject({ state: "published", deliveryId: null, facts: { captured: null, captureQc: null }, changes: { refusal: "no_delivery" } });
    expect(v.pages.map((p) => p.pageKey)).toEqual(keys);
  });
});

describe("one page", () => {
  it("has its neighbors, and what happened to it, newest first", async () => {
    const p = await page(keys[3]);
    expect(p).toMatchObject({ page: { position: 4, flags: ["no_page_mask"] }, previous: keys[2], next: null, volume: { id: one, changes: { may: true } } });
    expect(p.history).toMatchObject([
      { kind: "answered", answer: "defect", asked: false, note: "A stain" },
      { kind: "processed", status: "done", settings: ["crop_black", "brighten"], whole: 0 },
      { kind: "delivered" },
    ]);
    expect((await page(keys[0])).previous).toBeNull();
  });

  it("tells an answer once, on the day it was given, however many checks it was carried to", async () => {
    const [{ answered_at }] = await rows("SELECT answered_at FROM pipeline_page_answers WHERE page_key = ?", keys[3]);
    for (let i = 0; i < 2; i += 1) {
      world.clock.now += 86_400_000;
      await db().batch(reopenStatements(db(), { tenantId: T, volumeId: one, now: world.clock.now }) as any);
      await run();
      const [open] = await rows("SELECT id FROM pipeline_page_checks WHERE pipeline_volume_id = ? AND finished_at IS NULL", one);
      if (open) await checked({});
      await publishProcessed(world, one);
    }
    expect((await rows("SELECT check_id FROM pipeline_page_answers WHERE page_key = ?", keys[3])).length).toBeGreaterThan(1);
    expect((await page(keys[3])).history.filter((e) => e.kind === "answered")).toMatchObject([{ at: answered_at, answer: "defect", note: "A stain" }]);
  });

  it("tells of the new capture asked for, and of its withdrawal", async () => {
    await marked(keys[1], "recapture", { reason: "blur", note: "Soft" });
    await sent();
    world.clock.now += 1000;
    const [{ id }] = await rows("SELECT id FROM pipeline_capture_requests");
    expect(await withdrawCaptureRequest(deps(world), world.tenant, world.steward, { requestId: id })).toMatchObject({ ok: true });
    // The requests are dated by the database, whose clock is not the world's.
    expect((await page(keys[1])).history.filter((e) => e.kind.startsWith("capture_"))).toMatchObject([
      { kind: "capture_withdrawn", position: 2, person: expect.any(String) },
      { kind: "capture_asked", position: 2, reason: "blur", note: "Soft" },
    ]);
    expect((await page(keys[0])).history.some((e) => e.kind === "capture_asked")).toBe(false);
  });
});

describe("the history", () => {
  it("tells every step with its person, newest first", async () => {
    await marked(keys[0], "full_image");
    await sent();
    const history = await loadVolumeHistory(db(), T, one);
    expect(history.map((e) => e.kind)).toEqual(["processed", "changes_sent", "published", "checked", "processed", "capture_qc", "delivered"]);
    expect(history[0]).toMatchObject({ status: "running", whole: 1 });
    expect(history[1]).toMatchObject({ outcome: "process_again", pages: 1 });
    expect(history[1].person).toBeTruthy();
    expect(history[3]).toMatchObject({ outcome: "accepted", answered: 1 });
    expect(history[4]).toMatchObject({ status: "done", pages: 4, settings: ["crop_black", "brighten"], whole: 0 });
    expect(history[5]).toMatchObject({ approved: 3, openings: 3, people: [expect.any(String)] });
    expect(history[6]).toMatchObject({ again: false, openings: 3 });
  });

  it("tells a second delivery apart from the first", async () => {
    await marked(keys[1], "recapture", { reason: "blur" });
    await sent();
    await deliver(world, manifest([volume(REF, { noRejected: true, retaken: true })]));
    const history = await loadVolumeHistory(db(), T, one);
    expect(history.filter((e) => e.kind === "delivered")).toMatchObject([{ again: true }, { again: false }]);
  });
});

describe("the ways to it", () => {
  it("are given by the description, the capture QC viewer and the retake requests", async () => {
    expect(await volumeOfDescription(db(), T, `unit-${REF}`)).toBe(one);
    expect(await volumeOfDescription(db(), T, "no-such-description")).toBeNull();
    expect(await volumeOfDescription(db(), "another", `unit-${REF}`)).toBeNull();
    const qc = () => loadCaptureQcVolume(db(), world.tenant, world.steward, one, world.clock.now);
    expect(await qc()).toMatchObject({ worker: true, published: true });
    await marked(keys[0], "recapture", { reason: "blur" });
    await sent();
    expect(await qc()).toMatchObject({ worker: true, published: false });
    expect(await loadCaptureRequests(db(), T, true, world.clock.now)).toMatchObject([{ pipelineVolumeId: one }]);
  });
});

describe("a volume of 600 pages", () => {
  it("takes as many queries as one of four", async () => {
    const count = async () => {
      const c = countingD1(env.DB);
      const v = await view(world.steward, one, drizzle(c.db));
      await loadVolumeHistory(drizzle(c.db), T, one);
      await loadVolumePageView(drizzle(c.db), world.tenant, world.steward, one, keys[0], world.clock.now, world.scriptVersion);
      expect(c.maxParams()).toBeLessThanOrEqual(100);
      expect(c.maxBytes()).toBeLessThan(100_000);
      return { pages: v.pages.length, statements: c.statements() };
    };
    const few = await count();
    const [{ id, run_id }] = await rows("SELECT id, run_id FROM pipeline_publications");
    await env.DB.prepare(`WITH RECURSIVE n(i) AS (SELECT 5 UNION ALL SELECT i + 1 FROM n WHERE i < 600)
      INSERT INTO pipeline_published_pages (tenant_id, pipeline_volume_id, publication_id, seq, page_key, captua_record_id, role, image_sha256)
      SELECT ?1, ?2, ?3, i, 'extra-' || i, i, 'single', '' FROM n`).bind(T, one, id).run();
    await env.DB.prepare(`INSERT INTO pipeline_review_items (id, tenant_id, pipeline_volume_id, run_id, page_key, stage, code, summary, declaration_id, declaration_version, script_version, created_at)
      SELECT 'item-' || seq, ?1, ?2, ?3, page_key, 'render', 'mask_lost', 'Test', 'd', 1, 'v', 1 FROM pipeline_published_pages WHERE seq > 4`).bind(T, one, run_id).run();
    const many = await count();
    expect(few.pages).toBe(4);
    expect(many.pages).toBe(600);
    expect(many.statements).toBe(few.statements);
    expect(many.statements).toBeLessThanOrEqual(80);
  });
});

// @version v0.12.0
