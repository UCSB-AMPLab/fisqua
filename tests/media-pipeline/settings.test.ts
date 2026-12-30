/**
 * Tests — a collection's settings and its sample
 *
 * This suite pins which settings a captured volume takes and how a
 * sample is passed: settings saved on a level apply to the captured
 * volumes below it, except those with nearer settings; a volume
 * registered later takes the nearest; a new version leaves published
 * volumes as they are and makes a ready volume's settings out of date;
 * print is refused; a description is not moved while a volume in it is
 * being published, if the move would change them; and a sample passes only once every volume left in
 * it was checked with the present settings and runner.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq, sql } from "drizzle-orm";
import * as schema from "../../app/db/schema";
import { moveDescription } from "../../app/lib/description-tree.server";
import { applyMigrations, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { rows, person } from "../helpers/capture-world";
import {
  capture, deps, finishedCheck, FONDS, OTHER_SECTION, preparedRun, processingWorld, publication, RUNNER, scopeOf, SECTION, stateOf, type ProcessingWorld,
} from "../helpers/processing-world";
import {
  becomeReadyStatement, passSample, removeFromSample, reserveSample, SAMPLE_LIMIT, saveLevelSettings, settingsCurrentSql,
} from "../../app/lib/pipeline/settings.server";

const T = DEFAULT_TEST_TENANT_ID;
let world: ProcessingWorld;
beforeAll(applyMigrations);
beforeEach(async () => {
  world = await processingWorld(["co-test-001", "co-test-002"]);
});

const save = async (descriptionId: string, background: "dark" | "light" = "dark") => {
  const res = await saveLevelSettings(deps(world), world.tenant, world.steward, { descriptionId, bound: true, background, material: "tonal" });
  if (!res.ok) throw new Error(res.reason);
  return res;
};
const current = async (volumeId: string) =>
  Number((await drizzle(env.DB).get<{ c: number }>(sql`SELECT ${settingsCurrentSql(T, sql`v.id`, sql`v.last_run_id`)} AS c FROM pipeline_volumes v WHERE v.id = ${volumeId}`))?.c) === 1;
const key = (declarationId: string) => ({ tenantId: T, declarationId, scriptVersion: RUNNER });

describe("settings by level", () => {
  it("apply to the captured volumes below the level, and not to one whose own level has settings", async () => {
    const [one, two] = [world.volumes["co-test-001"], world.volumes["co-test-002"]];
    const third = await capture(world, "co-test-003", OTHER_SECTION);
    expect(await save("unit-co-test-002", "light")).toMatchObject({ volumes: 1 });
    expect(await save(SECTION)).toMatchObject({ volumes: 1 });
    expect(await scopeOf(one)).toBe(SECTION);
    expect(await scopeOf(two)).toBe("unit-co-test-002");
    expect(await scopeOf(third)).toBe("unit-co-test-003");
    expect(await save(FONDS)).toMatchObject({ volumes: 1 });
    expect(await scopeOf(third)).toBe(FONDS);
    expect(await scopeOf(one)).toBe(SECTION);
  });

  it("apply to a volume registered later, from the nearest level that has them", async () => {
    await save(FONDS);
    await save(SECTION);
    expect(await scopeOf(await capture(world, "co-test-010", SECTION))).toBe(SECTION);
    expect(await scopeOf(await capture(world, "co-test-011", OTHER_SECTION))).toBe(FONDS);
  });

  it("make a new version, leave a published volume alone and put a ready one's settings out of date", async () => {
    const [one, two] = [world.volumes["co-test-001"], world.volumes["co-test-002"]];
    const first = await save(SECTION);
    await preparedRun(world, one, first.declarationId);
    await preparedRun(world, two, first.declarationId);
    await env.DB.prepare("UPDATE pipeline_volumes SET state = 'ready' WHERE id = ?").bind(one).run();
    await env.DB.prepare("UPDATE pipeline_volumes SET state = 'published' WHERE id = ?").bind(two).run();
    expect(await current(one)).toBe(true);
    const second = await save(SECTION, "light");
    expect(await rows("SELECT id, version, background, platen, output_class FROM pipeline_recipe_declarations ORDER BY version")).toEqual([
      { id: first.declarationId, version: 1, background: "dark", platen: "v", output_class: "tonal" },
      { id: second.declarationId, version: 2, background: "light", platen: "v", output_class: "tonal" },
    ]);
    expect([await stateOf(one), await stateOf(two)]).toEqual(["ready", "published"]);
    expect(await current(one)).toBe(false);
  });

  it("are recorded with the person who saved them, once for each version", async () => {
    const { declarationId } = await save(SECTION);
    const again = await saveLevelSettings(deps(world), world.tenant, world.steward, { descriptionId: SECTION, bound: true, background: "dark", material: "tonal" });
    expect(again).toEqual({ ok: false, reason: "unchanged" });
    const audit = await rows("SELECT * FROM audit_log WHERE target_object_kind = 'pipeline_settings'");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_user_id: world.steward.id, target_tenant_id: T, target_object_id: declarationId });
  });

  it("refuse a move that would change them for a volume being published, and no other move", async () => {
    const one = world.volumes["co-test-001"];
    const { declarationId } = await save(SECTION);
    await preparedRun(world, one, declarationId);
    const d = drizzle(env.DB, { schema });
    const read = async (id: string) => (await d.select().from(schema.descriptions).where(eq(schema.descriptions.id, id)).get())!;
    const move = async (id: string, parentId: string) =>
      moveDescription(d, { tenantId: T, desc: await read(id), newParent: await read(parentId), userId: world.steward.id, now: Date.now() });
    const id = await publication(world, one, "copying");
    expect(await move("unit-co-test-001", OTHER_SECTION)).toEqual({ ok: false, reason: "publishing" });
    expect((await read("unit-co-test-001")).parentId).toBe(SECTION);
    expect(await current(one)).toBe(true);
    // Another volume, and the level that has the settings itself.
    expect(await move("unit-co-test-002", OTHER_SECTION)).toEqual({ ok: true });
    await env.DB.prepare("UPDATE descriptions SET description_level = 'subseries' WHERE id = ?").bind(SECTION).run();
    expect(await move(SECTION, OTHER_SECTION)).toEqual({ ok: true });
    await env.DB.prepare("DELETE FROM pipeline_publications WHERE id = ?").bind(id).run();
    expect(await move("unit-co-test-001", OTHER_SECTION)).toEqual({ ok: true });
  });

  it("are refused while a volume they would change is being published, and only then", async () => {
    const one = world.volumes["co-test-001"];
    const input = { bound: true, background: "light" as const, material: "tonal" as const };
    const attempt = (descriptionId: string) => saveLevelSettings(deps(world), world.tenant, world.steward, { ...input, descriptionId });
    const first = await save(SECTION);
    await preparedRun(world, one, first.declarationId);
    for (const status of ["claimed", "copying"] as const) {
      const id = await publication(world, one, status);
      expect(await attempt(SECTION)).toEqual({ ok: false, reason: "publishing" });
      // A level nearer the volume would take it over.
      expect(await attempt("unit-co-test-001")).toEqual({ ok: false, reason: "publishing" });
      expect(await saveLevelSettings(deps(world), world.tenant, world.steward, { ...input, background: "dark", descriptionId: SECTION })).toEqual({ ok: false, reason: "unchanged" });
      await env.DB.prepare("DELETE FROM pipeline_publications WHERE id = ?").bind(id).run();
    }
    expect(await rows("SELECT version FROM pipeline_recipe_declarations")).toEqual([{ version: 1 }]);
    expect(await rows("SELECT id FROM audit_log WHERE target_object_kind = 'pipeline_settings'")).toHaveLength(1);
    // Levels whose settings the volume does not take.
    await publication(world, one, "claimed");
    expect(await attempt(FONDS)).toMatchObject({ ok: true });
    expect(await attempt(OTHER_SECTION)).toMatchObject({ ok: true });
    expect(await attempt("unit-co-test-002")).toMatchObject({ ok: true });
    await env.DB.prepare("UPDATE pipeline_publications SET status = 'published', published_at = 1, finished_at = 1").run();
    expect(await attempt(SECTION)).toMatchObject({ ok: true });
  });

  it("are out of date for a volume whose description was moved under other settings, and in date once it is back", async () => {
    const one = world.volumes["co-test-001"];
    const first = await save(SECTION);
    await save(OTHER_SECTION, "light");
    await preparedRun(world, one, first.declarationId);
    const move = (id: string, parent: string) => env.DB.prepare("UPDATE descriptions SET parent_id = ? WHERE id = ?").bind(parent, id).run();
    expect(await current(one)).toBe(true);
    await move("unit-co-test-001", OTHER_SECTION);
    expect(await current(one)).toBe(false);
    await move("unit-co-test-001", SECTION);
    expect(await current(one)).toBe(true);
    // The level above it moves, and nothing nearer has settings.
    await env.DB.prepare("DELETE FROM pipeline_run_volumes").run();
    await env.DB.prepare("DELETE FROM pipeline_recipe_declarations WHERE scope_description_id = ?").bind(SECTION).run();
    const other = (await rows("SELECT id FROM pipeline_recipe_declarations"))[0].id;
    await preparedRun(world, one, other);
    expect(await current(one)).toBe(false);
    await move(SECTION, OTHER_SECTION);
    expect(await current(one)).toBe(true);
  });

  it("refuse print, a level of no workspace, and a person who is not a steward", async () => {
    const input = { descriptionId: SECTION, bound: true, background: "dark" as const, material: "tonal" as const };
    expect(await saveLevelSettings(deps(world), world.tenant, world.steward, { ...input, material: "print" })).toEqual({ ok: false, reason: "print_unavailable" });
    expect(await saveLevelSettings(deps(world), world.tenant, world.steward, { ...input, descriptionId: "nowhere" })).toEqual({ ok: false, reason: "not_found" });
    const staff = await person({ standing: "reviewer" });
    await expect(saveLevelSettings(deps(world), world.tenant, staff, input)).rejects.toMatchObject({ status: 403 });
    expect(await rows("SELECT id FROM pipeline_recipe_declarations")).toEqual([]);
  });
});

describe("the sample", () => {
  it("passes once the volume nobody checked is taken out, and makes the checked one ready", async () => {
    const [one, two] = [world.volumes["co-test-001"], world.volumes["co-test-002"]];
    const { declarationId } = await save(SECTION);
    const d = deps(world);
    expect(await passSample(d, world.tenant, world.steward, { declarationId })).toEqual({ ok: false, reason: "empty" });
    await reserveSample(d.db, key(declarationId), [one, two], world.steward.id, world.clock.now);
    await preparedRun(world, one, declarationId);
    await preparedRun(world, two, declarationId);
    await finishedCheck(world, one, "accepted");
    expect(await passSample(d, world.tenant, world.steward, { declarationId })).toEqual({ ok: false, reason: "not_checked" });
    await finishedCheck(world, two, "process_again");
    expect(await passSample(d, world.tenant, world.steward, { declarationId })).toEqual({ ok: false, reason: "not_checked" });
    expect(await stateOf(one)).toBe("prepared");
    expect(await removeFromSample(d, world.tenant, world.steward, { declarationId, volumeId: two })).toEqual({ ok: true });
    expect(await removeFromSample(d, world.tenant, world.steward, { declarationId, volumeId: one })).toEqual({ ok: false, reason: "last_volume" });
    expect(await passSample(d, world.tenant, world.steward, { declarationId, note: "Checked" })).toEqual({ ok: true });
    expect([await stateOf(one), await stateOf(two)]).toEqual(["ready", "prepared"]);
    expect(await rows("SELECT script_version, passed_by, note FROM pipeline_gate_passes")).toEqual([{ script_version: RUNNER, passed_by: world.steward.id, note: "Checked" }]);
    expect((await rows("SELECT details FROM audit_log WHERE target_object_kind = 'pipeline_sample' ORDER BY created_at, rowid")).map((r) => JSON.parse(r.details).step)).toEqual(["volume_removed", "passed"]);
  });

  it("does not count a check made with another runner, nor pass settings that were replaced", async () => {
    const one = world.volumes["co-test-001"];
    const { declarationId } = await save(SECTION);
    const d = deps(world);
    await reserveSample(d.db, key(declarationId), [one], world.steward.id, world.clock.now);
    await preparedRun(world, one, declarationId, "v1.7.0");
    await finishedCheck(world, one, "accepted");
    expect(await passSample(d, world.tenant, world.steward, { declarationId })).toEqual({ ok: false, reason: "not_checked" });
    await save(SECTION, "light");
    expect(await passSample(d, world.tenant, world.steward, { declarationId })).toEqual({ ok: false, reason: "changed" });
  });

  it("takes no volume past the limit", async () => {
    const { declarationId } = await save(SECTION);
    const db = deps(world).db;
    const [one, two] = [world.volumes["co-test-001"], world.volumes["co-test-002"]];
    const seeded = Array.from({ length: SAMPLE_LIMIT - 1 }, (_, i) => `co-test-1${String(i).padStart(2, "0")}`);
    const ids: string[] = [];
    for (const code of seeded) ids.push(await capture(world, code, SECTION, { approve: false }));
    expect(await reserveSample(db, key(declarationId), ids, world.steward.id, 1)).toEqual(ids);
    expect(await reserveSample(db, key(declarationId), [one, two], world.steward.id, 2)).toBeNull();
    expect(await reserveSample(db, key(declarationId), [one], world.steward.id, 3)).toEqual([one]);
    expect(await reserveSample(db, key(declarationId), [one], world.steward.id, 4)).toEqual([]);
  });
});

describe("becoming ready", () => {
  it("needs an accepted check, a pass and the present settings", async () => {
    const one = world.volumes["co-test-001"];
    const db = drizzle(env.DB);
    const move = () => db.batch([becomeReadyStatement(db, { tenantId: T, volumeId: one, now: world.clock.now })]);
    const { declarationId } = await save(SECTION);
    const runId = await preparedRun(world, one, declarationId);
    await env.DB.prepare("INSERT INTO pipeline_gate_passes (id, tenant_id, declaration_id, script_version, sample_run_id, passed_by, passed_at) VALUES ('g', ?, ?, ?, ?, ?, 1)").bind(T, declarationId, RUNNER, runId, world.steward.id).run();
    await move();
    expect(await stateOf(one)).toBe("prepared");
    await finishedCheck(world, one, "process_again");
    await move();
    expect(await stateOf(one)).toBe("prepared");
    await finishedCheck(world, one, "accepted");
    await save(SECTION, "light");
    await move();
    expect(await stateOf(one)).toBe("prepared");
    await env.DB.prepare("DELETE FROM pipeline_recipe_declarations WHERE version = 2").run();
    await move();
    expect(await stateOf(one)).toBe("ready");
  });
});

// @version v0.12.0
