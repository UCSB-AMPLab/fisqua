/**
 * Tests — processing and restricting volumes from the screens
 *
 * This suite pins what a steward's request to process volumes starts:
 * one run for each group of volumes with the same settings, a wave where
 * the settings have a pass and a sample where they do not; no sample past
 * its limit; an accepted volume in no sample joins it; a volume processed before writes to a folder of its own; two
 * stewards at once start one run; pages kept whole reach the spec until
 * their capture is replaced; no spec asks for the previews to be deleted;
 * and a refused volume gets its reason while the others go on. It also
 * pins the number of statements one large request runs, and the
 * restricted flag.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { person, rows } from "../helpers/capture-world";
import { insertRow, wrapD1 } from "../helpers/media-pipeline";
import {
  capture, deps, finishedCheck, finishRun, OTHER_SECTION, passGate, preparedRun, processingWorld, report, RUNNER, SECTION, specOf, stateOf, type ProcessingWorld,
} from "../helpers/processing-world";
import { MAX_GROUPS, processVolumes, processVolumesAction, setRestricted, startSampledRunAction, type ProcessResult } from "../../app/lib/pipeline/process.server";
import { passSample, releaseSample, reserveSample, SAMPLE_LIMIT, saveLevelSettings } from "../../app/lib/pipeline/settings.server";
import { countingD1 } from "../helpers/counting-d1";

const T = DEFAULT_TEST_TENANT_ID;
let world: ProcessingWorld;
beforeAll(applyMigrations);
beforeEach(async () => {
  world = await processingWorld(["co-test-001", "co-test-002"]);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

const save = async (descriptionId: string, background: "dark" | "light" = "dark") => {
  const res = await saveLevelSettings(deps(world), world.tenant, world.steward, { descriptionId, bound: true, background, material: "tonal" });
  if (!res.ok) throw new Error(res.reason);
  return res.declarationId;
};
const pass = (declarationId: string) =>
  insertRow("pipeline_gate_passes", { id: crypto.randomUUID(), tenant_id: T, declaration_id: declarationId, script_version: RUNNER, passed_by: world.steward.id, passed_at: 1 });
const process = (volumeIds: string[], overrides: Parameters<typeof deps>[1] = {}) =>
  processVolumes(deps(world, overrides), world.tenant, world.steward, { volumeIds });
const runOf = (r: ProcessResult) => (r.ok ? r.runId : `refused: ${r.reason}`);
const reasons = (list: ProcessResult[]) => list.map((r) => (r.ok ? "started" : r.reason));
const keepWhole = async (volumeId: string, pageKey: string, checkId: string) => {
  const [page] = await rows("SELECT sha256 FROM pipeline_volume_pages WHERE pipeline_volume_id = ? AND page_key = ?", volumeId, pageKey);
  await insertRow("pipeline_page_settings", {
    tenant_id: T, pipeline_volume_id: volumeId, page_key: pageKey, image_sha256: page.sha256, setting: "full_image", check_id: checkId, set_by: world.steward.id, set_at: 1,
  });
};

describe("processVolumes", () => {
  it("starts a wave for settings with a pass and a sample for settings without one", async () => {
    const third = await capture(world, "co-test-003", OTHER_SECTION);
    const [one, two] = [world.volumes["co-test-001"], world.volumes["co-test-002"]];
    await pass(await save(SECTION));
    const other = await save(OTHER_SECTION, "light");
    const results = await process([one, third, two]);
    expect(results.map((r) => [r.volumeId, r.ok])).toEqual([[one, true], [third, true], [two, true]]);
    expect(runOf(results[0])).toBe(runOf(results[2]));
    expect(runOf(results[0])).not.toBe(runOf(results[1]));
    expect(await rows("SELECT purpose, volume_count, max_review_frac FROM pipeline_runs ORDER BY purpose")).toEqual([
      { purpose: "sample", volume_count: 1, max_review_frac: 1 },
      { purpose: "wave", volume_count: 2, max_review_frac: 1 },
    ]);
    expect(await rows("SELECT declaration_id, script_version, pipeline_volume_id FROM pipeline_sample_volumes")).toEqual([
      { declaration_id: other, script_version: RUNNER, pipeline_volume_id: third },
    ]);
    expect((await rows("SELECT details FROM audit_log WHERE target_object_kind = 'pipeline_volume'")).map((r) => JSON.parse(r.details).step)).toEqual(["processed", "processed"]);
  });

  it("refuses the volumes a sample has no room for, and starts the rest", async () => {
    await save(SECTION);
    const ids = [world.volumes["co-test-001"], world.volumes["co-test-002"]];
    for (let i = 3; i <= SAMPLE_LIMIT + 1; i += 1) ids.push(await capture(world, `co-test-${String(i).padStart(3, "0")}`, SECTION));
    const results = await process(ids);
    expect(reasons(results)).toEqual([...Array(SAMPLE_LIMIT).fill("started"), "sample_full"]);
    expect(await rows("SELECT volume_count FROM pipeline_runs")).toEqual([{ volume_count: SAMPLE_LIMIT }]);
  });

  it("processes a volume again into a folder of its own, though it was never published", async () => {
    await save(SECTION);
    const one = world.volumes["co-test-001"];
    const first = runOf((await process([one]))[0]);
    expect((await specOf(first)).volumes[0].tile_root).toBe("co-test-001");
    expect((await report(world, first, one)).status).toBe(200);
    await finishRun(world, first);
    expect(await stateOf(one)).toBe("prepared");
    await env.DB.prepare("DELETE FROM pipeline_page_checks").run();
    expect(reasons(await process([one]))).toEqual(["nothing_to_do"]);
    await finishedCheck(world, one, "accepted");
    expect(reasons(await process([one]))).toEqual(["nothing_to_do"]);
    await finishedCheck(world, one, "process_again");
    const second = runOf((await process([one]))[0]);
    const spec = await specOf(second);
    expect(spec.volumes[0].tile_root).toBe("co-test-001--r2");
    expect(spec.volumes[0].reference_code).toBe("co-test-001");
    expect(await rows("SELECT state, reopened_at FROM pipeline_volumes WHERE id = ?", one)).toEqual([{ state: "received", reopened_at: null }]);
    // The sample holds it once.
    expect(await rows("SELECT COUNT(*) AS n FROM pipeline_sample_volumes")).toEqual([{ n: 1 }]);
  });

  it("processes a ready volume again once its settings changed", async () => {
    const one = world.volumes["co-test-001"];
    const first = await save(SECTION);
    await preparedRun(world, one, first);
    await env.DB.prepare("UPDATE pipeline_volumes SET state = 'ready', held_by_run_id = NULL WHERE id = ?").bind(one).run();
    expect(reasons(await process([one]))).toEqual(["nothing_to_do"]);
    const second = await save(SECTION, "light");
    const runId = runOf((await process([one]))[0]);
    expect((await specOf(runId)).volumes[0].recipe).toMatchObject({ declaration_id: second, declaration_version: 2 });
  });

  it("starts one run when two stewards process the same volume", async () => {
    await save(SECTION);
    const one = world.volumes["co-test-001"];
    const second = await person({ isAdmin: true });
    expect(second.id).not.toBe(world.steward.id);
    const both = await Promise.all([process([one]), processVolumes(deps(world), world.tenant, second, { volumeIds: [one] })]);
    expect(both.map((r) => reasons(r)[0]).sort()).toEqual(["running", "started"]);
    // The run and its audit row are the steward's whose request started it.
    const starter = both[0][0].ok ? world.steward.id : second.id;
    expect(await rows("SELECT user_id FROM pipeline_runs WHERE token_revoked_at IS NULL")).toEqual([{ user_id: starter }]);
    expect(await rows("SELECT actor_user_id FROM audit_log WHERE target_object_kind = 'pipeline_volume'")).toEqual([{ actor_user_id: starter }]);
    expect(await rows("SELECT COUNT(*) AS n FROM pipeline_run_volumes")).toEqual([{ n: 1 }]);
    expect(reasons(await process([one]))).toEqual(["running"]);
    expect(await rows("SELECT removed_at FROM pipeline_sample_volumes")).toEqual([{ removed_at: null }]);
  });

  it("takes the settings of the level the volume's description is under now, and runs a processed one again", async () => {
    const one = world.volumes["co-test-001"];
    const first = await save(SECTION);
    const other = await save(OTHER_SECTION, "light");
    await preparedRun(world, one, first);
    await reserveSample(drizzle(env.DB), { tenantId: T, declarationId: first, scriptVersion: RUNNER }, [one], world.steward.id, 1);
    await finishedCheck(world, one, "accepted");
    await env.DB.prepare("UPDATE pipeline_volumes SET state = 'ready', held_by_run_id = NULL WHERE id = ?").bind(one).run();
    expect(reasons(await process([one]))).toEqual(["nothing_to_do"]);
    await env.DB.prepare("UPDATE descriptions SET parent_id = ? WHERE id = 'unit-co-test-001'").bind(OTHER_SECTION).run();
    const runId = runOf((await process([one]))[0]);
    expect((await specOf(runId)).volumes[0].recipe).toMatchObject({ declaration_id: other });
    expect(await rows("SELECT declaration_id FROM pipeline_sample_volumes WHERE declaration_id <> ?", first)).toEqual([{ declaration_id: other }]);
  });

  it("processes a checked volume that is in no sample as part of it, while it has room and no pass", async () => {
    const one = world.volumes["co-test-001"];
    const declaration = await save(SECTION);
    await preparedRun(world, one, declaration);
    await env.DB.prepare("UPDATE pipeline_volumes SET held_by_run_id = NULL WHERE id = ?").bind(one).run();
    // Its own check comes first.
    expect(reasons(await process([one]))).toEqual(["nothing_to_do"]);
    await finishedCheck(world, one, "accepted");
    const key = { tenantId: T, declarationId: declaration, scriptVersion: RUNNER };
    const others: string[] = [];
    for (let i = 0; i < SAMPLE_LIMIT; i += 1) others.push(await capture(world, `co-test-1${String(i).padStart(2, "0")}`, SECTION));
    expect(await reserveSample(drizzle(env.DB), key, others, world.steward.id, 1)).toHaveLength(SAMPLE_LIMIT);
    expect(reasons(await process([one]))).toEqual(["sample_full"]);
    expect(await stateOf(one)).toBe("prepared");
    await env.DB.prepare("UPDATE pipeline_sample_volumes SET removed_at = 1, removed_by = ? WHERE pipeline_volume_id = ?").bind(world.steward.id, others[0]).run();
    // A pass given once it has joined is all it needs, so it is not processed again.
    let passed = false;
    const db = drizzle(wrapD1(env.DB, {
      before: async (text) => {
        if (passed || !/SET state = 'received'/.test(text)) return;
        passed = true;
        await pass(declaration);
      },
    }));
    expect(reasons(await process([one], { db }))).toEqual(["changed"]);
    expect([passed, await stateOf(one)]).toEqual([true, "prepared"]);
    expect(await rows("SELECT 1 FROM pipeline_sample_volumes WHERE pipeline_volume_id = ?", one)).toEqual([]);
    expect(reasons(await process([one]))).toEqual(["nothing_to_do"]);
    await env.DB.prepare("DELETE FROM pipeline_gate_passes").run();
    expect(reasons(await process([one]))).toEqual(["started"]);
    expect(await rows("SELECT removed_at FROM pipeline_sample_volumes WHERE pipeline_volume_id = ?", one)).toEqual([{ removed_at: null }]);
  });

  it("processes a checked sample again once the runner changed without a pass", async () => {
    const one = world.volumes["co-test-001"];
    const declaration = await save(SECTION);
    await preparedRun(world, one, declaration, "v1.7.0");
    await env.DB.prepare("UPDATE pipeline_volumes SET held_by_run_id = NULL WHERE id = ?").bind(one).run();
    // Its own check comes first, and a pass for its runner is enough.
    expect(reasons(await process([one]))).toEqual(["nothing_to_do"]);
    await finishedCheck(world, one, "accepted");
    await passGate(world, declaration, "v1.7.0");
    expect(reasons(await process([one]))).toEqual(["nothing_to_do"]);
    await env.DB.prepare("DELETE FROM pipeline_gate_passes").run();
    expect(reasons(await process([one]))).toEqual(["started"]);
    expect(await rows("SELECT script_version FROM pipeline_sample_volumes")).toEqual([{ script_version: RUNNER }]);
  });

  it("leaves a volume checked in its sample as it was when it is moved back before its new run", async () => {
    const one = world.volumes["co-test-001"];
    const first = await save(SECTION);
    await save(OTHER_SECTION, "light");
    await preparedRun(world, one, first);
    await env.DB.prepare("UPDATE pipeline_volumes SET held_by_run_id = NULL WHERE id = ?").bind(one).run();
    await reserveSample(drizzle(env.DB), { tenantId: T, declarationId: first, scriptVersion: RUNNER }, [one], world.steward.id, 1);
    await finishedCheck(world, one, "accepted");
    const move = (level: string) => env.DB.prepare("UPDATE descriptions SET parent_id = ? WHERE id = 'unit-co-test-001'").bind(level).run();
    await move(OTHER_SECTION);
    let back = false;
    const db = drizzle(wrapD1(env.DB, {
      before: async (text) => {
        if (back || !/SET state = 'received'/.test(text)) return;
        back = true;
        await move(SECTION);
      },
    }));
    expect(reasons(await process([one], { db }))).toEqual(["changed"]);
    expect([back, await stateOf(one)]).toEqual([true, "prepared"]);
    expect(await rows("SELECT declaration_id FROM pipeline_sample_volumes")).toEqual([{ declaration_id: first }]);
    expect(await passSample(deps(world), world.tenant, world.steward, { declarationId: first })).toEqual({ ok: true });
    expect(await stateOf(one)).toBe("ready");
  });

  it("leaves a volume as it was when another run of it was accepted after it joined the sample", async () => {
    const one = world.volumes["co-test-001"];
    const declaration = await save(SECTION);
    const accepted = async () => {
      await preparedRun(world, one, declaration);
      await env.DB.prepare("UPDATE pipeline_volumes SET held_by_run_id = NULL WHERE id = ?").bind(one).run();
      await finishedCheck(world, one, "accepted");
    };
    await accepted();
    let again = false;
    const db = drizzle(wrapD1(env.DB, {
      before: async (text) => {
        if (again || !/SET state = 'received'/.test(text)) return;
        again = true;
        await accepted();
      },
    }));
    expect(reasons(await process([one], { db }))).toEqual(["changed"]);
    expect([again, await stateOf(one)]).toEqual([true, "prepared"]);
  });

  it("starts no run with settings saved after the sample was reserved, and frees its place", async () => {
    const one = world.volumes["co-test-001"];
    await save(SECTION);
    let step: "start" | "reserved" | "saved" = "start";
    const db = drizzle(wrapD1(env.DB, {
      before: async (text) => {
        if (/INSERT INTO pipeline_sample_volumes/.test(text)) step = "reserved";
        else if (step === "reserved") {
          step = "saved";
          expect(await rows("SELECT pipeline_volume_id FROM pipeline_sample_volumes")).toEqual([{ pipeline_volume_id: one }]);
          await save(SECTION, "light");
        }
      },
    }));
    expect(reasons(await process([one], { db }))).toEqual(["changed"]);
    expect(step).toBe("saved");
    expect(await rows("SELECT id FROM pipeline_runs")).toEqual([]);
    expect(await rows("SELECT declaration_id FROM pipeline_sample_volumes")).toEqual([]);
    const runId = runOf((await process([one]))[0]);
    expect((await rows("SELECT declaration_id FROM pipeline_sample_volumes"))[0].declaration_id).toBe((await specOf(runId)).volumes[0].recipe.declaration_id);
  });

  it("starts no run for a volume another steward's refused start took out of the sample", async () => {
    const one = world.volumes["co-test-001"];
    const key = { tenantId: T, declarationId: await save(SECTION), scriptVersion: RUNNER };
    const first = await person({ isAdmin: true });
    // The first steward's start has reserved the volume, and is refused while the second one's is on its way.
    expect(await reserveSample(drizzle(env.DB), key, [one], first.id, 1)).toEqual([one]);
    let released = false;
    const db = drizzle(wrapD1(env.DB, {
      beforeBatch: async (texts) => {
        if (released || !texts.some((x) => /insert into "pipeline_runs"/.test(x))) return;
        released = true;
        await releaseSample(drizzle(env.DB), key, [one], first.id, 1);
      },
    }));
    expect(reasons(await process([one], { db }))).toEqual(["changed"]);
    expect(released).toBe(true);
    expect(await rows("SELECT held_by_run_id FROM pipeline_volumes WHERE id = ?", one)).toEqual([{ held_by_run_id: null }]);
    expect(await rows("SELECT id FROM pipeline_runs WHERE token_revoked_at IS NULL")).toEqual([]);
    expect(reasons(await process([one]))).toEqual(["started"]);
    expect(await rows("SELECT pipeline_volume_id, removed_at FROM pipeline_sample_volumes")).toEqual([{ pipeline_volume_id: one, removed_at: null }]);
  });

  it("asks the runner for a page's full image in both stages, until a new capture replaces the page", async () => {
    await save(SECTION);
    const one = world.volumes["co-test-001"];
    const declaration = (await rows("SELECT id FROM pipeline_recipe_declarations"))[0].id;
    await preparedRun(world, one, declaration);
    const checkId = await finishedCheck(world, one, "process_again");
    await env.DB.prepare("UPDATE pipeline_volumes SET held_by_run_id = NULL WHERE id = ?").bind(one).run();
    const [page, other] = (await rows("SELECT page_key FROM pipeline_volume_pages WHERE pipeline_volume_id = ? ORDER BY seq", one)).map((r) => r.page_key as string);
    await keepWhole(one, page, checkId);
    await keepWhole(one, other, checkId);
    await env.DB.prepare("UPDATE pipeline_volume_pages SET sha256 = ? WHERE pipeline_volume_id = ? AND page_key = ?").bind("0".repeat(64), one, other).run();
    const spec = await specOf(runOf((await process([one]))[0]));
    expect(spec.volumes[0].recipe.page_overrides).toEqual([
      { page_key: page, stage: "preprocess", params: { crop: "off" }, verdict_id: checkId },
      { page_key: page, stage: "render", params: { trim: "off", mask: "off", width_prior: "off" }, verdict_id: checkId },
    ]);
  });

  it("refuses a page kept whole with a runner that cannot keep it, and frees the sample's place", async () => {
    world = await processingWorld(["co-test-001", "co-test-002"], { scriptVersion: "v1.7.0" });
    await save(SECTION);
    const [one, two] = [world.volumes["co-test-001"], world.volumes["co-test-002"]];
    const declaration = (await rows("SELECT id FROM pipeline_recipe_declarations"))[0].id;
    await preparedRun(world, one, declaration);
    const checkId = await finishedCheck(world, one, "process_again");
    await env.DB.prepare("UPDATE pipeline_volumes SET held_by_run_id = NULL WHERE id = ?").bind(one).run();
    const [page] = await rows("SELECT page_key FROM pipeline_volume_pages WHERE pipeline_volume_id = ? ORDER BY seq", one);
    await keepWhole(one, page.page_key, checkId);
    expect(reasons(await process([one, two]))).toEqual(["full_image_unsupported", "started"]);
    expect(await rows("SELECT pipeline_volume_id FROM pipeline_sample_volumes")).toEqual([{ pipeline_volume_id: two }]);
  });

  it("asks for no previews to be deleted", async () => {
    await save(SECTION);
    await env.DB.prepare("UPDATE federations SET pipeline_review_tiles_bucket = 'test-review-tiles' WHERE id = (SELECT federation_id FROM tenants WHERE id = ?)").bind(T).run();
    const one = world.volumes["co-test-001"];
    const [{ id: deliveryId }] = await rows("SELECT id FROM capture_deliveries WHERE pipeline_volume_id = ?", one);
    await preparedRun(world, one, (await rows("SELECT id FROM pipeline_recipe_declarations"))[0].id);
    const [{ last_run_id: reviewRun }] = await rows("SELECT last_run_id FROM pipeline_volumes WHERE id = ?", one);
    await insertRow("capture_review_runs", { tenant_id: T, run_id: reviewRun, delivery_id: deliveryId, pipeline_volume_id: one, review_prefix: `neogranadina/${deliveryId}/`, status: "review_ready", created_at: 1 });
    await finishedCheck(world, one, "process_again");
    await env.DB.prepare("UPDATE pipeline_volumes SET held_by_run_id = NULL WHERE id = ?").bind(one).run();
    // The strict store rules want addresses of the real form.
    const host = "https://s3.us-west-001.backblazeb2.com";
    await env.DB.prepare("UPDATE pipeline_volumes SET masters_endpoint = ?").bind(host).run();
    const d = deps(world);
    const spec = await specOf(runOf((await process([one], { env: { ...(d.env as object), PIPELINE_WORKING_S3_ENDPOINT: host } as any }))[0]));
    expect(spec.review).toMatchObject({ bucket: "test-review-tiles" });
    expect("review_purge" in spec.volumes[0]).toBe(false);
  });

  it("gives each volume it leaves out its reason", async () => {
    await save(SECTION);
    const [one, two] = [world.volumes["co-test-001"], world.volumes["co-test-002"]];
    const unsettled = await capture(world, "co-test-003", OTHER_SECTION);
    const unapproved = await capture(world, "co-test-004", SECTION, { approve: false });
    const published = await capture(world, "co-test-005", SECTION);
    await env.DB.prepare("UPDATE pipeline_volumes SET state = 'published' WHERE id = ?").bind(published).run();
    expect(await setRestricted(deps(world), world.tenant, world.steward, { volumeId: one, restricted: true })).toEqual({ ok: true });
    expect(reasons(await process([one, unsettled, unapproved, published, "nowhere", two]))).toEqual([
      "restricted", "no_settings", "not_approved", "published", "changed", "started",
    ]);
  });

  it("answers later for settings past the number of runs one request starts, within the statement budget", async () => {
    const ids: string[] = [];
    for (let i = 0; i <= MAX_GROUPS; i += 1) {
      const code = `co-test-2${String(i).padStart(2, "0")}`;
      ids.push(await capture(world, code, SECTION));
      await save(`unit-${code}`);
    }
    const counted = countingD1(env.DB);
    const results = await process(ids, { db: drizzle(counted.db) });
    expect(reasons(results)).toEqual([...Array(MAX_GROUPS).fill("started"), "later"]);
    expect(counted.statements()).toBeLessThan(800);
  });

  it("refuses a person who is not a steward, whatever they send", async () => {
    const staff = await person({ standing: "reviewer" });
    const request = () => new Request("https://neogranadina.fisqua.test/admin/capture/volumes/process", { method: "POST", body: "not json" });
    await expect(processVolumesAction(deps(world), request(), world.tenant, staff)).rejects.toMatchObject({ status: 403 });
    expect((await processVolumesAction(deps(world), request(), world.tenant, world.steward)).status).toBe(400);
  });
});

describe("a run started from the media route", () => {
  const start = (volumeIds: string[], purpose: "sample" | "wave" = "sample", overrides: Parameters<typeof deps>[1] = {}) =>
    startSampledRunAction(
      deps(world, overrides),
      new Request("https://neogranadina.fisqua.test/admin/media/runs/start", { method: "POST", body: JSON.stringify({ pipelineVolumeIds: volumeIds, kind: "volume_run", purpose, maxReviewFrac: 1 }) }),
      world.tenant,
      world.steward,
    );

  it("puts the captured volumes of a sample in the sample, within its limit", async () => {
    const declaration = await save(SECTION);
    const ids: string[] = [];
    for (let i = 3; i <= SAMPLE_LIMIT + 1; i += 1) ids.push(await capture(world, `co-test-${String(i).padStart(3, "0")}`, SECTION));
    expect((await start(ids)).status).toBe(200);
    expect(await rows("SELECT DISTINCT declaration_id, script_version FROM pipeline_sample_volumes")).toEqual([{ declaration_id: declaration, script_version: RUNNER }]);
    expect(await rows("SELECT pipeline_volume_id FROM pipeline_sample_volumes")).toHaveLength(SAMPLE_LIMIT - 1);
    const both = [world.volumes["co-test-001"], world.volumes["co-test-002"]];
    const refused = await start(both);
    expect([refused.status, await refused.json()]).toEqual([400, { error: "run_too_large", limit: "sample_volumes", max: SAMPLE_LIMIT }]);
    expect((await start([both[0]])).status).toBe(200);
    expect(await rows("SELECT pipeline_volume_id FROM pipeline_sample_volumes")).toHaveLength(SAMPLE_LIMIT);
  });

  it("refuses a captured volume whose first settings were saved after its sample was worked out", async () => {
    const one = world.volumes["co-test-001"];
    let [read, saved] = [false, false];
    const db = drizzle(wrapD1(env.DB, {
      before: async (text) => {
        if (/SELECT v\.id, d\.id AS declaration_id/.test(text)) read = true;
        else if (read && !saved) saved = true;
        else return;
        if (!saved) return;
        await save(SECTION);
      },
    }));
    const refused = await start([one], "sample", { db });
    expect(saved).toBe(true);
    expect([refused.status, await refused.json()]).toEqual([400, { error: "settings_changed", volume_ids: [one] }]);
    expect(await rows("SELECT id FROM pipeline_runs")).toEqual([]);
    expect((await start([one])).status).toBe(200);
    expect(await rows("SELECT pipeline_volume_id FROM pipeline_sample_volumes")).toEqual([{ pipeline_volume_id: one }]);
  });

  it("frees the places of a run that was refused, and reserves none for a wave", async () => {
    const declaration = await save(SECTION);
    const one = world.volumes["co-test-001"];
    await env.DB.prepare("UPDATE pipeline_volumes SET restricted = 1 WHERE id = ?").bind(one).run();
    expect((await start([one])).status).toBe(400);
    expect(await rows("SELECT * FROM pipeline_sample_volumes")).toEqual([]);
    await env.DB.prepare("UPDATE pipeline_volumes SET restricted = 0 WHERE id = ?").bind(one).run();
    await passGate(world, declaration);
    expect((await start([one], "wave")).status).toBe(200);
    expect(await rows("SELECT * FROM pipeline_sample_volumes")).toEqual([]);
  });
});

describe("the report of a captured volume", () => {
  it("keeps the page digests, and leaves the volume prepared though its settings have a pass", async () => {
    await pass(await save(SECTION));
    const one = world.volumes["co-test-001"];
    const runId = runOf((await process([one]))[0]);
    expect((await report(world, runId, one)).status).toBe(200);
    expect(await stateOf(one)).toBe("prepared");
    const [row] = await rows("SELECT page_digests FROM pipeline_run_volumes WHERE run_id = ?", runId);
    expect(JSON.parse(row.page_digests)).toHaveLength(4);
  });

  it("is accepted without digests, and refused with a page named twice or on a failure", async () => {
    await save(SECTION);
    const [one, two] = [world.volumes["co-test-001"], world.volumes["co-test-002"]];
    const runId = runOf((await process([one, two]))[0]);
    expect((await report(world, runId, one, { digests: null })).status).toBe(200);
    expect(await rows("SELECT page_digests FROM pipeline_run_volumes WHERE run_id = ? AND pipeline_volume_id = ?", runId, one)).toEqual([{ page_digests: null }]);

    const refused = async (edit: (body: any) => void, outcome?: "aborted") => {
      const res = await report(world, runId, two, { outcome, edit });
      return { status: res.status, body: await res.json() };
    };
    expect(await refused((b) => b.page_digests.push(b.page_digests[0]))).toMatchObject({ status: 400, body: { error: "invalid_body" } });
    expect(await refused((b) => (b.page_digests = [["p", "a".repeat(64)]]), "aborted")).toMatchObject({ status: 400, body: { error: "invalid_body" } });
    expect(await rows("SELECT reported_at FROM pipeline_run_volumes WHERE run_id = ? AND pipeline_volume_id = ?", runId, two)).toEqual([{ reported_at: null }]);
    // The same report without the fault is taken.
    expect((await report(world, runId, two, { outcome: "aborted" })).status).toBe(200);
  });
});

describe("setRestricted", () => {
  it("flags a volume and clears it, but not one a run holds nor a published one", async () => {
    await save(SECTION);
    const [one, two] = [world.volumes["co-test-001"], world.volumes["co-test-002"]];
    const set = (volumeId: string, restricted: boolean) => setRestricted(deps(world), world.tenant, world.steward, { volumeId, restricted });
    expect(await set(one, true)).toEqual({ ok: true });
    expect(await set(one, true)).toEqual({ ok: true });
    expect(await set(one, false)).toEqual({ ok: true });
    expect((await rows("SELECT details FROM audit_log WHERE target_object_kind = 'pipeline_volume' ORDER BY rowid")).map((r) => JSON.parse(r.details).step)).toEqual(["restricted", "unrestricted"]);
    await process([one]);
    expect(await set(one, true)).toEqual({ ok: false, reason: "running" });
    await env.DB.prepare("UPDATE pipeline_volumes SET state = 'published' WHERE id = ?").bind(two).run();
    expect(await set(two, true)).toEqual({ ok: false, reason: "published" });
    expect(await set("nowhere", true)).toEqual({ ok: false, reason: "not_found" });
  });
});

// @version v0.12.0
