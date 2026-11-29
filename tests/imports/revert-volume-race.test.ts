/**
 * Tests — a revert and a volume added to its descriptions at once
 *
 * This suite pins the fence between import reverts and cataloguing
 * volumes, in the two orders a review found:
 *
 *   - a volume is anchored to a description after the revert action's
 *     check but before the revert is minted: the revert's first step
 *     refuses, and the refused revert releases its target, so that a
 *     later revert, once the volume has left its projects, can run;
 *   - a volume would be anchored to a description while a revert holds
 *     the run that created it: the add is refused (`changed`) and
 *     anchors nothing, so the revert's check, made before any write,
 *     stays true for every batch after it.
 *
 * A revert refused before it has written anything lets its target go; one
 * that fails after some writes keeps it, so nothing acts on a
 * half-reverted run. A restarted revert retakes its target before it
 * checks for volumes again, and refuses when another revert holds the
 * target. A revert launched after another let the target go gets a
 * workflow instance of its own run's id.
 *
 * The foreign key on `volumes.description_id` stays the backstop.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { seedRepository, seedDescription, seedProject, count } from "../helpers/project-volumes";
import {
  ImportRevertConfigError,
  anchoredDescriptionsOfRun,
  failRevertRun,
  loadRevertConfig,
  mintRevertRun,
} from "../../app/lib/import/revert.server";
import { addVolumeToProject, removeVolumeFromProject } from "../../app/lib/volumes.server";
import { RouterContextProvider } from "react-router";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { tenantContext, userContext } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import type { ParsedManifest } from "../../app/lib/iiif.server";

const db = drizzle(env.DB);
const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
const CODE = "CO-VA-RACE-1";
const manifest: ParsedManifest = {
  name: "Test volume",
  referenceCode: CODE,
  manifestUrl: `https://manifests.zasqua.org/${CODE}/manifest.json`,
  pageCount: 1,
  pages: [{ position: 1, width: 10, height: 10, imageUrl: `https://iiif.zasqua.org/tiles/${CODE}/1`, label: "img 1" }],
};
const lockOf = async (runId: string) =>
  (await env.DB.prepare("SELECT reverted_by_run_id AS lock FROM stewardship_runs WHERE id = ?").bind(runId).first<{ lock: string | null }>())?.lock;

describe("a revert and a volume at once", () => {
  let userId: string, importRun: string, desc: string, project: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    userId = (await createTestUser({ isAdmin: true })).id;
    desc = await seedDescription({ repositoryId: await seedRepository(), referenceCode: CODE });
    importRun = crypto.randomUUID();
    await run(
      "INSERT INTO stewardship_runs (id, tenant_id, kind, message, user_id, status, created_at) VALUES (?, ?, 'import', 'A test import', ?, 'complete', 1)",
      importRun, T, userId,
    );
    await run(
      "INSERT INTO changelog (id, record_id, record_type, user_id, diff, run_id, kind, created_at) VALUES (?, ?, 'description', ?, '{}', ?, 'create', 1)",
      crypto.randomUUID(), desc, userId, importRun,
    );
    project = await seedProject(userId);
  });

  const mint = () => mintRevertRun(db, { tenantId: T, userId, message: "Undo the test import", targetRunId: importRun });

  it("a volume added after the action's check: the revert refuses, releases its target, and a later revert runs", async () => {
    // The action's check passes: no volume yet.
    expect(await anchoredDescriptionsOfRun(db, T, importRun)).toEqual([]);
    // Then a volume is anchored, before the mint.
    const added = await addVolumeToProject(db, { projectId: project, manifest, userId, now: 2 });
    expect(added).toMatchObject({ ok: true, shared: false });
    const first = await mint();
    expect(first).not.toBeNull();
    expect(await lockOf(importRun)).toBe(first!.runId);

    // The revert's first step refuses before any write, and the refusal releases the target.
    await expect(loadRevertConfig(db, { runId: first!.runId })).rejects.toThrow(ImportRevertConfigError);
    await failRevertRun(db, first!.runId, "refused");
    expect(await lockOf(importRun)).toBeNull();
    expect(await count("stewardship_runs", `id = '${first!.runId}' AND status = 'error'`)).toBe(1);
    expect(await count("descriptions", `id = '${desc}'`)).toBe(1);

    // Once the volume leaves its project, a later revert can be minted and loaded.
    if (!added.ok) return;
    expect(await removeVolumeFromProject(db, { tenantId: T, projectId: project, volumeId: added.volumeId })).toEqual({ ok: true, volumeDeleted: true });
    const second = await mint();
    expect(second).not.toBeNull();
    await expect(loadRevertConfig(db, { runId: second!.runId })).resolves.toMatchObject({ runId: second!.runId });
  });

  it("a volume added while a revert holds the run: the add is refused and anchors nothing", async () => {
    const reverting = await mint();
    expect(reverting).not.toBeNull();
    expect(await addVolumeToProject(db, { projectId: project, manifest, userId, now: 3 })).toEqual({ ok: false, reason: "changed" });
    expect(await count("volumes")).toBe(0);
    // The revert's check, made before any write, still holds.
    await expect(loadRevertConfig(db, { runId: reverting!.runId })).resolves.toMatchObject({ runId: reverting!.runId });
    expect(await anchoredDescriptionsOfRun(db, T, importRun)).toEqual([]);
  });

  it("an old worker's bare insert while a revert holds the run is held but not anchored", async () => {
    await mint();
    await run(
      "INSERT INTO volumes (id, tenant_id, project_id, name, reference_code, manifest_url, page_count, created_at, updated_at) VALUES ('v-old', ?, ?, 'Old', ?, 'https://example.test/old.json', 1, 4, 4)",
      T, project, CODE,
    );
    expect((await env.DB.prepare("SELECT description_id FROM volumes WHERE id = 'v-old'").first<{ description_id: string | null }>())?.description_id).toBeNull();
    expect(await count("project_volumes", "volume_id = 'v-old'")).toBe(1);
  });

  it("a revert that fails after some writes keeps its target", async () => {
    const r = await mint();
    await run(
      "INSERT INTO changelog (id, record_id, record_type, user_id, diff, run_id, kind, created_at) VALUES (?, ?, 'description', ?, '{}', ?, 'update', 5)",
      crypto.randomUUID(), desc, userId, r!.runId,
    );
    await failRevertRun(db, r!.runId, "a batch failed");
    expect(await lockOf(importRun)).toBe(r!.runId);
  });

  it("a restarted revert retakes its target before it checks for volumes, so the fence holds again", async () => {
    const r = await mint();
    await failRevertRun(db, r!.runId, "refused before any write");
    expect(await lockOf(importRun)).toBeNull();
    // The workflow is restarted: its first step runs again.
    await loadRevertConfig(db, { runId: r!.runId });
    expect(await lockOf(importRun)).toBe(r!.runId);
    expect(await count("stewardship_runs", `id = '${r!.runId}' AND status = 'running'`)).toBe(1);
    expect(await addVolumeToProject(db, { projectId: project, manifest, userId, now: 6 })).toEqual({ ok: false, reason: "changed" });
  });

  it("a restarted revert refuses when another revert holds its target", async () => {
    const first = await mint();
    await failRevertRun(db, first!.runId, "refused before any write");
    const second = await mint();
    expect(second).not.toBeNull();
    await expect(loadRevertConfig(db, { runId: first!.runId })).rejects.toThrow(/held by another revert/);
    expect(await lockOf(importRun)).toBe(second!.runId);
  });

  it("a revert asked for after another let the target go launches a workflow of its own run's id", async () => {
    const first = await mint();
    await failRevertRun(db, first!.runId, "refused before any write");
    const created: Array<{ id: string; params: { runId: string } }> = [];
    const pending: Promise<unknown>[] = [];
    const ctx = new RouterContextProvider();
    ctx.set(userContext, makeUserContext({ id: userId, isAdmin: true }));
    ctx.set(tenantContext, makeTenantContext({ id: T, importsEnabled: true, workSystemEnabled: true }));
    (ctx as any).cloudflare = {
      env: { ...env, IMPORT_REVERT: { create: async (args: { id: string; params: { runId: string } }) => { created.push(args); } } },
      ctx: { waitUntil: (p: Promise<unknown>) => pending.push(p) },
    };
    await i18nextMiddleware(
      { request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any,
      async () => new Response(null),
    );
    const { action } = await import("../../app/routes/_auth.admin.imports.runs.$runId");
    const res = await action({
      request: new Request("http://neogranadina.fisqua.test/", {
        method: "POST",
        body: new URLSearchParams({ intent: "revert", message: "Undo the test import again" }),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      }),
      context: ctx,
      params: { runId: importRun },
    } as any).catch((r) => r);
    await Promise.all(pending);
    const second = await lockOf(importRun);
    expect(res instanceof Response ? res.status : res).toBe(302);
    expect(second).not.toBe(first!.runId);
    expect(created).toEqual([{ id: `revert-${second}`, params: { runId: second } }]);
  });

  it("a finished revert no longer fences its descriptions", async () => {
    const done = await mint();
    await run("UPDATE stewardship_runs SET status = 'complete' WHERE id = ?", done!.runId);
    expect(await addVolumeToProject(db, { projectId: project, manifest, userId, now: 5 })).toMatchObject({ ok: true });
  });
});

// @version v0.10.0
