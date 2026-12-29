/**
 * Tests — the changes marked on a published volume, beside its page checks
 *
 * This suite writes the changes marked on a volume and not sent, which
 * are kept as a page check of origin `change`, and pins that each reader
 * of page checks answers as it does without them:
 *
 *   - for a published volume: the Volumes screen's state, the last check
 *     of its run, the start of a run, the clean-up of its previews, the
 *     sweep, the page check's address and the check's own routes;
 *   - for a volume reopened and processed again: the check of the new
 *     run, which is opened, compared with the last check of a run and
 *     finished with the marks left where they are.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { sql } from "drizzle-orm";
import { applyMigrations, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { currentDelivery, rows } from "../helpers/capture-world";
import { insertRow, seedTenantDestination } from "../helpers/media-pipeline";
import { deps, digestOf, finishRun, passGate, processingWorld, publishProcessed, report, SECTION, stateOf, type ProcessingWorld, type WorldDeps } from "../helpers/processing-world";
import { loadVolumeScreenStates } from "../../app/lib/capture/screens.server";
import { loadPageCheck, openPageChecks } from "../../app/lib/capture/viewer.server";
import { reopenStatements } from "../../app/lib/capture/reopen.server";
import { answerPage, finishCheck, openPageCheck, readPageCheck, sweepPageChecks } from "../../app/lib/pipeline/page-check.server";
import { startPreviewCleanups } from "../../app/lib/pipeline/preview-cleanup.server";
import { processVolumes } from "../../app/lib/pipeline/process.server";
import { saveLevelSettings } from "../../app/lib/pipeline/settings.server";
import { checkEndedSql, latestCheckIdSql, nothingLeftSql } from "../../app/lib/pipeline/settings-sql";
import { pageCheckKind } from "../../app/lib/tasks/kinds/page-check.server";

const REF = "co-test-001";
let world: ProcessingWorld;
let one: string;
let first: string;
let keys: string[];
const db = () => drizzle(env.DB);
beforeAll(applyMigrations);
beforeEach(async () => {
  world = await processingWorld([REF]);
  one = world.volumes[REF];
  const saved = await saveLevelSettings(deps(world), world.tenant, world.steward, { descriptionId: SECTION, bound: true, background: "dark", material: "tonal" });
  if (!saved.ok) throw new Error(saved.reason);
  await passGate(world, saved.declarationId);
  keys = (await rows("SELECT page_key FROM pipeline_volume_pages WHERE pipeline_volume_id = ? ORDER BY seq", one)).map((r) => r.page_key);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  first = await run();
  await finishRun(world, first);
  await finishOf(first);
  await publishProcessed(world, one);
});

async function run(digests?: Record<string, string>): Promise<string> {
  world.clock.now += 1000;
  const [r] = await processVolumes(deps(world), world.tenant, world.steward, { volumeIds: [one] });
  if (!r.ok) throw new Error(r.reason);
  expect((await report(world, r.runId, one, { digests })).status).toBe(200);
  return r.runId;
}
const checkOf = async (runId: string) => (await rows("SELECT * FROM pipeline_page_checks WHERE run_id = ? AND origin = 'run' ORDER BY created_at DESC, rowid DESC", runId))[0];
async function finishOf(runId: string) {
  const check = await checkOf(runId);
  world.clock.now += 1000;
  const out = await finishCheck(deps(world), world.tenant, world.steward, { checkId: check.id, revision: check.revision, confirmed: true });
  expect(out).toEqual({ ok: true, outcome: "accepted" });
}
/** Marks the second page to be cropped again and the first to be captured again. */
async function mark(): Promise<string> {
  const id = crypto.randomUUID();
  await insertRow("pipeline_page_checks", { id, tenant_id: T, pipeline_volume_id: one, run_id: first, origin: "change", revision: 2, created_at: world.clock.now });
  await insertRow("pipeline_page_answers", { check_id: id, page_key: keys[0], answer: "recapture", reason: "blur", answered_by: world.steward.id, answered_at: 1 });
  await insertRow("pipeline_page_answers", { check_id: id, page_key: keys[1], answer: "crop_again", answered_by: world.steward.id, answered_at: 1 });
  world.clock.now += 1000;
  return id;
}
function production(): WorldDeps {
  const d = deps(world);
  return { ...d, env: { ...(d.env as object), PIPELINE_ENVIRONMENT: "production", PIPELINE_WORKING_S3_ENDPOINT: "https://s3.us-west-000.backblazeb2.com" } as any };
}
const draftStands = async (id: string) =>
  expect(await rows("SELECT revision, finished_at, superseded_at FROM pipeline_page_checks WHERE id = ?", id)).toEqual([{ revision: 2, finished_at: null, superseded_at: null }]);

describe("a published volume with changes marked", () => {
  /** What the readers say of the volume. */
  async function readers() {
    const v = sql`v.id`;
    const last = sql`v.last_run_id`;
    const states = await loadVolumeScreenStates(db(), T, [one], world.clock.now);
    return {
      screen: states.get(one),
      sql: await db().get(sql`SELECT ${latestCheckIdSql(T, v, last)} AS id, ${checkEndedSql(T, v, last, "accepted")} AS accepted, ${nothingLeftSql(T, v, last)} AS nothing_left
        FROM pipeline_volumes v WHERE v.tenant_id = ${T} AND v.id = ${one}`),
      check: await loadPageCheck(db(), world.tenant, world.steward, one, world.clock.now),
      process: (await processVolumes(deps(world), world.tenant, world.steward, { volumeIds: [one] }))[0],
      opened: await openPageCheck(deps(world), { tenantId: T, runId: first, volumeId: one }),
      swept: await sweepPageChecks(deps(world)),
      tasks: (await rows("SELECT COUNT(*) AS n FROM tasks"))[0].n,
      state: await stateOf(one),
    };
  }

  it("is read as one without them", async () => {
    const before = await readers();
    expect(before.sql).toMatchObject({ id: (await checkOf(first)).id, accepted: 1, nothing_left: 1 });
    const id = await mark();
    expect(await readers()).toEqual(before);
    await draftStands(id);
  });

  it("has them opened by no page check's address, route or task", async () => {
    const id = await mark();
    expect(await readPageCheck(db(), T, id)).toBeNull();
    expect((await loadPageCheck(db(), world.tenant, world.steward, one, world.clock.now, id))?.check.id).toBe((await checkOf(first)).id);
    expect(await openPageChecks(db(), world.tenant, world.steward, [id])).toEqual(new Set());
    const at = { checkId: id, revision: 2 };
    await expect(answerPage(deps(world), world.tenant, world.steward, { ...at, pageKey: keys[2], answer: "fine" })).rejects.toMatchObject({ status: 404 });
    await expect(finishCheck(deps(world), world.tenant, world.steward, { ...at, confirmed: true })).rejects.toMatchObject({ status: 404 });
    expect(await db().get(sql`SELECT ${pageCheckKind.startableSql!(T, { type: "page_check", id } as any)} AS ok`)).toEqual({ ok: 0 });
    await draftStands(id);
  });

  it("does not have the clean-up of its earlier previews held back by them", async () => {
    await seedTenantDestination(T, { pipelineReviewTilesBucket: "test-review-tiles" });
    const [current] = await rows("SELECT * FROM capture_deliveries WHERE id = ?", await currentDelivery(one));
    const delivery = "earlier";
    await insertRow("capture_deliveries", { ...current, id: delivery, seq: 99, state: "superseded", superseded_by: current.id, superseded_at: 1, write_id: null });
    await insertRow("capture_review_runs", { tenant_id: T, run_id: first, delivery_id: delivery, pipeline_volume_id: one, review_prefix: `${world.tenant.slug}/${delivery}/`, status: "review_ready", created_at: 1 });
    await mark();
    expect(await startPreviewCleanups(production(), { max: 1 })).toEqual({ started: 1 });
  });
});

describe("a volume processed again while changes are marked", () => {
  it("has its new check opened beside them, compared with the last check of a run", async () => {
    const id = await mark();
    world.clock.now += 1000;
    await db().batch(reopenStatements(db(), { tenantId: T, volumeId: one, now: world.clock.now }) as any);
    const second = await run({ [keys[3]]: digestOf(keys[3], "b") });
    const check = await checkOf(second);
    // Only the page whose image changed is asked for, not those marked.
    expect(check).toMatchObject({ pages: JSON.stringify([keys[3]]), finished_at: null, superseded_at: null });
    expect(await rows("SELECT page_key FROM pipeline_page_answers WHERE check_id = ?", check.id)).toEqual([]);
    expect(await sweepPageChecks(deps(world))).toEqual({ opened: 0 });
    expect(await rows("SELECT subject_id FROM tasks WHERE kind = 'capture.page-check' AND state = 'backlog'")).toEqual([{ subject_id: check.id }]);
    await finishRun(world, second);
    await finishOf(second);
    expect(await stateOf(one)).toBe("ready");
    await draftStands(id);
  });
});

// @version v0.12.0
