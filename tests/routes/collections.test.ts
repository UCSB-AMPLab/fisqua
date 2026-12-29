/**
 * Tests — the Collections screen's rows and action
 *
 * This suite pins what Collections reads (`loadCollections`) and what its
 * action does: a level's counts leave out the volumes with settings at a
 * nearer level; the levels offered for the volumes without settings, and
 * below a level that has them, with the volumes a change would reach and
 * those to process again; the sample and its pass, and a new version of
 * the runner; a steward's view and another staff member's; and the 403
 * the action answers to anyone but a steward.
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
import { createGrantUser } from "../helpers/auth";
import { person } from "../helpers/capture-world";
import { insertRow } from "../helpers/media-pipeline";
import { capture, deps, finishRun, FONDS, OTHER_SECTION, processingWorld, report, RUNNER, SECTION, type ProcessingWorld } from "../helpers/processing-world";
import { tenantContext, userContext, type User } from "../../app/context";
import { loadCollections } from "../../app/lib/pipeline/collections.server";
import { processVolumes } from "../../app/lib/pipeline/process.server";
import { saveLevelSettings } from "../../app/lib/pipeline/settings.server";
import { action, loader } from "../../app/routes/_auth.admin.capture.collections";

let world: ProcessingWorld;
beforeAll(applyMigrations);
beforeEach(async () => {
  world = await processingWorld(["co-test-001", "co-test-002"]);
  await capture(world, "co-test-003", OTHER_SECTION);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

const db = () => drizzle(env.DB);
const read = (version = RUNNER) => loadCollections(db(), T, version);
async function settings(descriptionId: string, background: "dark" | "light" = "dark"): Promise<void> {
  const saved = await saveLevelSettings(deps(world), world.tenant, world.steward, { descriptionId, bound: true, background, material: "tonal" });
  if (!saved.ok) throw new Error(saved.reason);
}
async function processed(volumeId: string): Promise<string> {
  const [r] = await processVolumes(deps(world), world.tenant, world.steward, { volumeIds: [volumeId] });
  if (!r.ok) throw new Error(r.reason);
  await report(world, r.runId, volumeId);
  await finishRun(world, r.runId);
  return r.runId;
}
function context(user: User): any {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, { ...world.tenant, digitizationEnabled: true });
  (ctx as any).cloudflare = { env: { ...env, PIPELINE_SCRIPT_VERSION: RUNNER, PUBLIC_HOST_SUFFIX: ".fisqua.test" }, ctx: { waitUntil: () => undefined } };
  return ctx;
}
const load = async (user: User) => (await loader({ request: new Request("https://x.test/"), params: {}, context: context(user) } as any)) as any;
async function post(user: User, body: Record<string, string>): Promise<unknown> {
  const request = new Request("https://neogranadina.fisqua.test/admin/capture/collections", {
    method: "POST",
    headers: { Origin: "https://neogranadina.fisqua.test" },
    body: new URLSearchParams(body),
  });
  try {
    return await action({ request, params: {}, context: context(user) } as any);
  } catch (thrown) {
    if (thrown instanceof Response) return thrown.status;
    throw thrown;
  }
}

describe("the levels", () => {
  it("lists the volumes without settings, with every level above them", async () => {
    const c = await read();
    expect(c.cards).toEqual([]);
    expect(c.unset).toEqual({ volumes: 3, pages: 12 });
    expect(c.levels.filter((l) => !l.id.startsWith("unit-")).map((l) => [l.id, l.under, l.volumes, l.again])).toEqual([[FONDS, null, 3, 0], [SECTION, null, 2, 0], [OTHER_SECTION, null, 1, 0]]);
  });

  it("counts a level without the volumes that have settings nearer", async () => {
    await settings(FONDS);
    expect((await read()).cards).toMatchObject([{ descriptionId: FONDS, title: "Test fonds", volumes: 3, pages: 12, bound: true, background: "dark", material: "tonal" }]);
    await settings(SECTION, "light");
    const c = await read();
    expect(c.cards.map((x) => [x.descriptionId, x.volumes, x.pages, x.background])).toEqual([[FONDS, 1, 4, "dark"], [SECTION, 2, 8, "light"]]);
    expect(c.unset.volumes).toBe(0);
    // Below each level, only what takes its settings now.
    expect(c.levels.find((l) => l.id === OTHER_SECTION)).toMatchObject({ under: FONDS, volumes: 1 });
    expect(c.levels.find((l) => l.id === "unit-co-test-001")).toMatchObject({ under: SECTION, volumes: 1 });
  });

  it("leaves out a level with settings that has no captured volume below it", async () => {
    const elsewhere = "test-elsewhere";
    await env.DB.prepare(
      "INSERT INTO descriptions (id, tenant_id, repository_id, parent_id, description_level, reference_code, local_identifier, title, created_at, updated_at) SELECT ?, tenant_id, repository_id, parent_id, description_level, 'co-test-elsewhere', local_identifier, 'Test elsewhere', 1, 1 FROM descriptions WHERE id = ?",
    ).bind(elsewhere, SECTION).run();
    await insertRow("pipeline_recipe_declarations", {
      id: "decl-elsewhere", tenant_id: T, scope_description_id: elsewhere, version: 1, platen: "v", background: "dark", output_class: "tonal", tone_preset: "default", created_by: world.steward.id, created_at: 1,
    });
    await settings(SECTION);
    expect((await read()).cards.map((c) => c.descriptionId)).toEqual([SECTION]);
  });

  it("says how many volumes a change reaches and how many are processed again, published ones apart", async () => {
    await settings(SECTION);
    await processed(world.volumes["co-test-001"]);
    expect((await read()).cards[0].affected).toEqual({ volumes: 2, again: 1 });
    expect((await read()).levels.find((l) => l.id === "unit-co-test-001")).toMatchObject({ volumes: 1, again: 1 });
    await env.DB.prepare("UPDATE pipeline_volumes SET state = 'published' WHERE id = ?").bind(world.volumes["co-test-001"]).run();
    const c = await read();
    expect(c.cards[0]).toMatchObject({ volumes: 2, affected: { volumes: 1, again: 0 } });
    expect(c.levels.some((l) => l.id === "unit-co-test-001")).toBe(false);
  });
});

describe("the sample", () => {
  it("has its volumes and their checks, is passed, and is needed again after a new runner", async () => {
    await settings(SECTION);
    expect((await read()).cards[0]).toMatchObject({ sample: [], passedAt: null, newRunner: false });
    const id = world.volumes["co-test-001"];
    const runId = await processed(id);
    const [card] = (await read()).cards;
    expect(card.sample).toEqual([{ id, code: "co-test-001", checked: false }]);
    expect(await post(world.steward, { _action: "pass", declarationId: card.declarationId })).toEqual({ ok: false, intent: "pass", reason: "not_checked" });
    expect(await post(world.steward, { _action: "remove", declarationId: card.declarationId, volumeId: id })).toEqual({ ok: false, intent: "remove", reason: "last_volume" });
    await env.DB.prepare("UPDATE pipeline_page_checks SET outcome = 'accepted', finished_at = 1 WHERE run_id = ?").bind(runId).run();
    expect((await read()).cards[0].sample[0].checked).toBe(true);
    expect(await post(world.steward, { _action: "pass", declarationId: card.declarationId })).toEqual({ ok: true, intent: "pass" });
    expect((await read()).cards[0].passedAt).not.toBeNull();
    expect((await read("v1.10.0")).cards[0]).toMatchObject({ passedAt: null, newRunner: true, sample: [] });
  });
});

describe("who may", () => {
  it("gives staff who work in capture the page without the actions, and others a 403", async () => {
    const staff = await createGrantUser("staff", { name: "Test Staff" });
    expect((await load(world.steward)).steward).toBe(true);
    expect((await load(staff)).steward).toBe(false);
    await expect(load(await person())).rejects.toMatchObject({ status: 403 });
    const body = { _action: "save", descriptionId: SECTION, bound: "yes", background: "dark", material: "tonal" };
    expect(await post(staff, body)).toBe(403);
    expect((await read()).cards).toEqual([]);
    expect(await post(world.steward, body)).toEqual({ ok: true, intent: "save" });
    expect(await post(world.steward, body)).toEqual({ ok: false, intent: "save", reason: "unchanged" });
    expect(await post(world.steward, { ...body, material: "print" })).toEqual({ ok: false, intent: "save", reason: "print_unavailable" });
    expect(await post(world.steward, { ...body, background: "green" })).toEqual({ ok: false, intent: "save", reason: "invalid" });
  });
});

// @version v0.12.0
