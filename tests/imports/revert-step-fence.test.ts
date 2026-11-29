/**
 * Tests — the fence in every step of a revert
 *
 * This suite pins the fence that each mutating step of a revert puts up
 * before it writes. A Cloudflare Workflow restarted from a later step
 * reuses the cached results of the steps before it, so a revert's later
 * steps run with the plan `loadRevertConfig` made and without running it
 * again. The suite calls the step functions directly, in that order,
 * with a cached plan, and checks that each mutating step first reasserts
 * the revert (it holds its target, it is running again, no description
 * it deletes is a volume) and that each batch opens with the same guard:
 *
 *   - a volume anchored to a description between the plan and the step
 *     makes the step refuse, writing nothing, and the app's add is
 *     refused anyway;
 *   - after the first revert let its target go and a second took it, the
 *     first's resumed step writes nothing;
 *   - a revert that errored after some writes, and so still holds its
 *     target, blocks anchoring; resumed, its step runs;
 *   - such a revert restarted at its last step, finalize, completes.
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
  failRevertRun,
  loadRevertConfig,
  mintRevertRun,
  finalizeRevertRun,
  processDeleteBatch,
} from "../../app/lib/import/revert.server";
import { addVolumeToProject } from "../../app/lib/volumes.server";
import type { ParsedManifest } from "../../app/lib/iiif.server";

const db = drizzle(env.DB);
const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
const CODE = "CO-VA-STEP-1";
const manifest: ParsedManifest = {
  name: "Test volume",
  referenceCode: CODE,
  manifestUrl: `https://manifests.zasqua.org/${CODE}/manifest.json`,
  pageCount: 1,
  pages: [{ position: 1, width: 10, height: 10, imageUrl: `https://iiif.zasqua.org/tiles/${CODE}/1`, label: "img 1" }],
};

describe("the fence in every step of a revert", () => {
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

  const mintAndLoad = async () => {
    const minted = await mintRevertRun(db, { tenantId: T, userId, message: "Undo the test import", targetRunId: importRun });
    if (!minted) throw new Error("mint");
    return loadRevertConfig(db, { runId: minted.runId });
  };
  const journalOf = (runId: string) => count("changelog", `run_id = '${runId}'`);

  it("a volume anchored between the plan and the step: the add is refused, and the step refuses a volume made another way", async () => {
    const config = await mintAndLoad();
    expect(await addVolumeToProject(db, { projectId: project, manifest, userId, now: 2 })).toEqual({ ok: false, reason: "changed" });
    // A volume anchored past the app, as data already there would be.
    await run(
      "INSERT INTO volumes (id, tenant_id, project_id, name, reference_code, manifest_url, page_count, description_id, created_at, updated_at) VALUES ('v-past', ?, ?, 'Past', ?, 'https://example.test/past.json', 1, ?, 3, 3)",
      T, project, CODE, desc,
    );
    await expect(processDeleteBatch(db, config, config.deletes)).rejects.toThrow(ImportRevertConfigError);
    expect(await count("descriptions", `id = '${desc}'`)).toBe(1);
    expect(await journalOf(config.runId)).toBe(0);
  });

  it("after the first revert let its target go and a second took it, the first's resumed step writes nothing", async () => {
    const first = await mintAndLoad();
    await failRevertRun(db, first.runId, "refused before any write");
    const second = await mintAndLoad();
    expect(second.runId).not.toBe(first.runId);
    await expect(processDeleteBatch(db, first, first.deletes)).rejects.toThrow(/no longer holds its target/);
    expect(await count("descriptions", `id = '${desc}'`)).toBe(1);
    expect(await journalOf(first.runId)).toBe(0);
    expect(await count("stewardship_runs", `id = '${first.runId}' AND status = 'error'`)).toBe(1);
  });

  it("an errored revert that still holds its target blocks anchoring, and its resumed step runs", async () => {
    const config = await mintAndLoad();
    // It wrote something before it failed, so it keeps its target.
    await run(
      "INSERT INTO changelog (id, record_id, record_type, user_id, diff, run_id, kind, created_at) VALUES (?, 'other-record', 'description', ?, '{}', ?, 'update', 2)",
      crypto.randomUUID(), userId, config.runId,
    );
    await failRevertRun(db, config.runId, "a batch failed");
    expect(await count("stewardship_runs", `id = '${importRun}' AND reverted_by_run_id = '${config.runId}'`)).toBe(1);
    expect(await addVolumeToProject(db, { projectId: project, manifest, userId, now: 4 })).toEqual({ ok: false, reason: "changed" });
    await run(
      "INSERT INTO volumes (id, tenant_id, project_id, name, reference_code, manifest_url, page_count, created_at, updated_at) VALUES ('v-old', ?, ?, 'Old', ?, 'https://example.test/old.json', 1, 5, 5)",
      T, project, CODE,
    );
    expect((await env.DB.prepare("SELECT description_id FROM volumes WHERE id = 'v-old'").first<{ description_id: string | null }>())?.description_id).toBeNull();
    await run("DELETE FROM volumes WHERE id = 'v-old'");

    // Resumed from the delete step, with the cached plan.
    await expect(processDeleteBatch(db, config, config.deletes)).resolves.toMatchObject({ deleted: 1 });
    expect(await count("stewardship_runs", `id = '${config.runId}' AND status = 'running'`)).toBe(1);
    expect(await count("descriptions", `id = '${desc}'`)).toBe(0);
  });

  it("an errored revert that still holds its target, restarted at finalize, completes", async () => {
    const config = await mintAndLoad();
    await run(
      "INSERT INTO changelog (id, record_id, record_type, user_id, diff, run_id, kind, created_at) VALUES (?, 'other-record', 'description', ?, '{}', ?, 'update', 2)",
      crypto.randomUUID(), userId, config.runId,
    );
    await failRevertRun(db, config.runId, "finalize ran out of retries");
    const store = { put: async () => undefined } as any;
    await finalizeRevertRun(db, store, config, { deleted: 0, restored: 0, reinserted: 0, skippedEdited: 0, skippedForeignChildren: 0, skippedConflict: 0 });
    expect(await count("stewardship_runs", `id = '${config.runId}' AND status = 'complete'`)).toBe(1);
  });
});

// @version v0.10.0
