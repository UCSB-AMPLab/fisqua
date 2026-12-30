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
 *   - such a revert restarted at its last step, finalize, completes, and
 *     that step repeated afterwards changes nothing;
 *   - when the start of a Workflow is not confirmed, the import is let go
 *     only when no Workflow has taken the revert up; a revert left
 *     pending, or stopped before it wrote anything, is discarded, and
 *     not taken up later, nor when it is discarded while a Workflow takes
 *     it up; one stopped after it wrote is not discarded, and goes on.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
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
import { recordRunStepEnd } from "../../app/lib/import/commit.server";
import { discardRun, STALLED_MS, UNSTARTED_MS } from "../../app/lib/import/ruling-runs.server";
import { addVolumeToProject } from "../../app/lib/volumes.server";
import { racingDb } from "../helpers/racing-d1";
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

    // A task whose volume the description is does not hold it back.
    await run(
      "INSERT INTO tasks (id, tenant_id, project_id, kind, subject_type, subject_id, volume_description_id, state, origin_kind, origin_user_id, write_id, created_at, updated_at) VALUES ('t-query', ?, ?, 'records.reading', 'description', ?, ?, 'backlog', 'person', ?, 'w-1', 1, 1)",
      T, project, desc, desc, userId,
    );
    // Resumed from the delete step, with the cached plan.
    await expect(processDeleteBatch(db, config, config.deletes)).resolves.toMatchObject({ deleted: 1 });
    expect(await count("stewardship_runs", `id = '${config.runId}' AND status = 'running'`)).toBe(1);
    expect(await count("descriptions", `id = '${desc}'`)).toBe(0);
    expect(await count("tasks", "id = 't-query' AND volume_description_id IS NULL")).toBe(1);
  });

  it("an errored revert that still holds its target, restarted at finalize, completes", async () => {
    const config = await mintAndLoad();
    await run(
      "INSERT INTO changelog (id, record_id, record_type, user_id, diff, run_id, kind, created_at) VALUES (?, 'other-record', 'description', ?, '{}', ?, 'update', 2)",
      crypto.randomUUID(), userId, config.runId,
    );
    await failRevertRun(db, config.runId, "finalize ran out of retries");
    const store = { put: async () => undefined } as any;
    await finalizeRevertRun(db, store, config, { deleted: 0, restored: 0, reinserted: 0, skippedEdited: 0, skippedForeignChildren: 0, skippedOpenThread: 0, skippedConflict: 0 });
    expect(await count("stewardship_runs", `id = '${config.runId}' AND status = 'complete'`)).toBe(1);
    // Repeated after its write was committed, the step has nothing left to do, and the run stays complete.
    await expect(finalizeRevertRun(db, store, config, { deleted: 0, restored: 0, reinserted: 0, skippedEdited: 0, skippedForeignChildren: 0, skippedOpenThread: 0, skippedConflict: 0 })).resolves.toBeUndefined();
    await failRevertRun(db, config.runId, "the end of the last step was not confirmed");
    expect(await count("stewardship_runs", `id = '${config.runId}' AND status = 'complete'`)).toBe(1);
    expect(await count("stewardship_runs", `id = '${importRun}' AND reverted_by_run_id = '${config.runId}'`)).toBe(1);
  });

  it("when the start of a Workflow is not confirmed, leaves a revert it has taken up alone, and lets go of one it has not", async () => {
    const minted = await mintRevertRun(db, { tenantId: T, userId, message: "revert", targetRunId: importRun });
    const { runId } = minted!;
    await failRevertRun(db, runId, "not confirmed");
    expect(await count("stewardship_runs", `id = '${runId}' AND status = 'error'`)).toBe(1);
    expect(await count("stewardship_runs", `id = '${importRun}' AND reverted_by_run_id IS NULL`)).toBe(1);

    const second = await mintRevertRun(db, { tenantId: T, userId, message: "revert", targetRunId: importRun });
    const config = await loadRevertConfig(db, { runId: second!.runId, workflowInstanceId: "wf-2" });
    await failRevertRun(db, second!.runId, "not confirmed");
    expect(await count("stewardship_runs", `id = '${second!.runId}' AND status = 'running'`)).toBe(1);
    expect(await count("stewardship_runs", `id = '${importRun}' AND reverted_by_run_id = '${second!.runId}'`)).toBe(1);
    expect(await processDeleteBatch(db, config, config.deletes)).toMatchObject({ deleted: 1 });
    // Its own Workflow ends it, and the target, partly reverted, stays held.
    await failRevertRun(db, second!.runId, "a batch failed", "wf-2");
    expect(await count("stewardship_runs", `id = '${second!.runId}' AND status = 'error'`)).toBe(1);
    expect(await count("stewardship_runs", `id = '${importRun}' AND reverted_by_run_id = '${second!.runId}'`)).toBe(1);
  });

  it("says whether a revert was minted without a read after the write", async () => {
    let wrote = false;
    const noReads = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") return async (s: D1PreparedStatement[]) => ((wrote = true), target.batch(s));
        if (prop === "prepare") return (q: string) => {
          if (wrote) throw new Error("D1 is not answering");
          return target.prepare(q);
        };
        const v = (target as any)[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const minted = await mintRevertRun(drizzle(noReads), { tenantId: T, userId, message: "revert", targetRunId: importRun });
    expect(minted).not.toBeNull();
    expect(await count("stewardship_runs", `id = '${minted!.runId}' AND status = 'pending'`)).toBe(1);
    expect(await mintRevertRun(db, { tenantId: T, userId, message: "again", targetRunId: importRun })).toBeNull();
  });

  it("a revert of an import left pending is discarded after a while, lets the import go, and is not taken up later", async () => {
    const { runId } = (await mintRevertRun(db, { tenantId: T, userId, message: "revert", targetRunId: importRun }))!;
    expect(await discardRun(db, T, runId)).toBe(false);
    expect(await discardRun(db, T, runId, Date.now() + UNSTARTED_MS + 1000)).toBe(true);
    expect(await count("stewardship_runs", `id = '${importRun}' AND reverted_by_run_id IS NULL`)).toBe(1);
    await expect(loadRevertConfig(db, { runId, workflowInstanceId: "wf-late" })).rejects.toThrow(ImportRevertConfigError);
    expect(await count("stewardship_runs", `id = '${importRun}' AND reverted_by_run_id IS NULL`)).toBe(1);
  });

  it("a revert discarded while its Workflow is taking it up deletes nothing", async () => {
    const { runId } = (await mintRevertRun(db, { tenantId: T, userId, message: "revert", targetRunId: importRun }))!;
    const racing = racingDb(async () => void (await discardRun(db, T, runId, Date.now() + UNSTARTED_MS + 1000)));
    await expect(loadRevertConfig(drizzle(racing), { runId, workflowInstanceId: "wf-late" })).rejects.toThrow(ImportRevertConfigError);
    expect(await count("stewardship_runs", `id = '${runId}' AND status = 'error'`)).toBe(1);
    expect(await count("stewardship_runs", `id = '${importRun}' AND reverted_by_run_id IS NULL`)).toBe(1);
  });

  it("a revert of an import that stopped is discarded once it has had no step for a while, and its steps then write nothing", async () => {
    const wrote = (runId: string) =>
      run(
        "INSERT INTO changelog (id, record_id, record_type, user_id, diff, run_id, kind, created_at) VALUES (?, 'other-record', 'description', ?, '{}', ?, 'update', 2)",
        crypto.randomUUID(), userId, runId,
      );
    const later = () => Date.now() + STALLED_MS + 1000;
    const held = (runId: string) => count("stewardship_runs", `id = '${importRun}' AND reverted_by_run_id = '${runId}'`);
    const first = await mintAndLoad();
    expect(await discardRun(db, T, first.runId)).toBe(false);
    expect(await discardRun(db, T, first.runId, later())).toBe(true);
    expect(await held(first.runId)).toBe(0);
    await expect(processDeleteBatch(db, first, first.deletes)).rejects.toThrow(ImportRevertConfigError);
    await expect(loadRevertConfig(db, { runId: first.runId })).rejects.toThrow(ImportRevertConfigError);
    expect(await count("descriptions", `id = '${desc}'`)).toBe(1);
    // One that had changed a record is not discarded: it keeps the import, and goes on when its Workflow is restarted.
    const second = await mintAndLoad();
    await wrote(second.runId);
    expect(await discardRun(db, T, second.runId, later())).toBe(false);
    expect(await held(second.runId)).toBe(1);
    expect(await processDeleteBatch(db, second, second.deletes)).toMatchObject({ deleted: 1 });
  });

  it("a step's end recorded twice counts once", async () => {
    const config = await mintAndLoad();
    const none = { created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0 };
    const completed = async () => (await env.DB.prepare("SELECT steps_completed AS n FROM stewardship_runs WHERE id = ?").bind(config.runId).first<{ n: number }>())?.n;
    for (const step of [1, 1, 2, 2]) {
      await recordRunStepEnd(db, config.runId, `delete-batch:${step}/2`, none, step);
      expect(await completed()).toBe(step);
    }
  });
});

// @version v0.12.0
