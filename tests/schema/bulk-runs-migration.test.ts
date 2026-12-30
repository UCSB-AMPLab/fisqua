/**
 * Tests — migration 0169 under D1
 *
 * This suite runs migration 0169, which rebuilds `stewardship_runs` with
 * the kind `bulk` and the task a run applies, over populated tables on a
 * database built from the real files, sent as one batch as D1 applies a
 * file. It pins that every upload has its run again, that every run,
 * journal row and upload keeps every value, that a file that fails
 * leaves all of it as it was, that the foreign key of the uploads and
 * the trigger that names the table still work, and what the new CHECKs
 * accept.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { insertRow } from "../helpers/media-pipeline";
import { migrationBatch, migrationNames } from "../helpers/migration-file";
import { seedDescription, seedProject, seedRepository } from "../helpers/project-volumes";
import { seedTaskRow } from "../helpers/task-envelope";

const M = "0169_bulk_stewardship_runs.sql";
const USER = "u-1";
const rows = async (sql: string, ...binds: unknown[]) => (await env.DB.prepare(sql).bind(...binds).all<Record<string, unknown>>()).results;
const everything = async () => ({
  uploads: await rows("SELECT * FROM import_uploads ORDER BY id"),
  journal: await rows("SELECT * FROM changelog ORDER BY id"),
  runs: (await rows("SELECT * FROM stewardship_runs ORDER BY id")).map(({ task_id: _, ...run }) => run),
});
const run = (id: string, over: Record<string, unknown> = {}) =>
  insertRow("stewardship_runs", { id, tenant_id: T, kind: "import", message: `Run ${id}`, user_id: USER, status: "complete", created_at: 1, ...over });

describe("migration 0169 under D1", () => {
  let before: Awaited<ReturnType<typeof everything>>;
  let repositoryId: string, projectId: string, taskId: string;

  beforeAll(async () => {
    const files = migrationNames();
    expect(files).toContain(M);
    for (const f of files.filter((f) => f < M)) await env.DB.batch(migrationBatch(f));
    if ((await rows("SELECT id FROM tenants WHERE id = ?", T)).length === 0) {
      await insertRow("tenants", { id: T, slug: "alpha", name: "Alpha", descriptive_standard: "isadg", created_at: 1, updated_at: 1 });
    }
    await insertRow("users", { id: USER, tenant_id: T, email: "u-1@example.test", created_at: 1, updated_at: 1 });
    repositoryId = await seedRepository();
    projectId = await seedProject(USER);
    taskId = await seedTaskRow({ projectId, originUserId: USER, kind: "records.query.name_form" });
    // Every column of a run has a value in one row or another.
    await run("r-1", {
      justification: "Why", profile_id: "p", profile_version: 3, source_artifact: "s", report_artifact: "rep", record_counts: '{"created":2}',
      workflow_instance_id: "w", current_step: "finalize", steps_completed: 4, total_steps: 4, current_step_started_at: 2, current_step_completed_at: 3,
      last_heartbeat_at: 4, started_at: 2, completed_at: 5, accepted_findings: "[]", reverted_by_run_id: "r-2", federation_id: null,
    });
    await run("r-2", { kind: "revert", reverts_run_id: "r-1" });
    await run("r-3", { status: "error", error_message: "It failed" });
    for (const [id, runId, status] of [["up-1", "r-1", "committed"], ["up-2", "r-3", "committed"], ["up-3", null, "staged"], ["up-4", "r-3", "discarded"]] as const) {
      await insertRow("import_uploads", { id, tenant_id: T, user_id: USER, filename: `${id}.csv`, artifact_key: id, byte_size: 1, status, run_id: runId, check_findings: "{}", created_at: 1, updated_at: 7 });
    }
    for (const [i, runId] of ["r-1", "r-1", "r-2", "r-3", null].entries()) {
      await insertRow("changelog", { id: `c-${i}`, record_id: `d-${i}`, record_type: "description", user_id: USER, diff: "{}", run_id: runId, kind: "create", created_at: i });
    }
    before = await everything();
    await expect(env.DB.batch(migrationBatch(M, ["INSERT INTO no_such_table_0169 VALUES (1)"]))).rejects.toThrow(/no_such_table_0169/);
    expect(await everything()).toEqual(before);
    await env.DB.batch(migrationBatch(M));
  });

  it("gives every upload its run again and keeps every run and journal row", async () => {
    expect(before.uploads.filter((u) => u.run_id !== null)).toHaveLength(3);
    expect(before.runs).toHaveLength(3);
    expect(before.journal).toHaveLength(5);
    expect(await everything()).toEqual(before);
    expect(await rows("SELECT id FROM stewardship_runs WHERE task_id IS NOT NULL")).toEqual([]);
    expect(await rows("PRAGMA foreign_key_check")).toEqual([]);
    expect(await rows("SELECT name FROM sqlite_master WHERE name IN ('import_upload_runs_held', 'stewardship_runs_held')")).toEqual([]);
  });

  it("keeps the indexes, the uploads' foreign key and the trigger that names the table", async () => {
    const indexes = (await rows("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'stewardship_runs' AND sql IS NOT NULL ORDER BY name")).map((r) => r.name);
    expect(indexes).toEqual(["stewardship_runs_reverts_idx", "stewardship_runs_status_idx", "stewardship_runs_task_idx", "stewardship_runs_tenant_idx"]);
    await expect(env.DB.prepare("DELETE FROM stewardship_runs WHERE id = 'r-1'").run()).rejects.toThrow(/FOREIGN KEY/);
    await expect(env.DB.prepare("UPDATE import_uploads SET run_id = 'none' WHERE id = 'up-3'").run()).rejects.toThrow(/FOREIGN KEY/);
    // A volume inserted without an anchor makes D1 run the trigger that reads the runs.
    const descriptionId = await seedDescription({ repositoryId, referenceCode: "co-test-vol" });
    await insertRow("volumes", { id: "v-1", tenant_id: T, project_id: projectId, name: "V", reference_code: "co-test-vol", manifest_url: "https://example.test/m", page_count: 1, created_at: 1, updated_at: 1 });
    expect(await rows("SELECT description_id FROM volumes WHERE id = 'v-1'")).toEqual([{ description_id: descriptionId }]);
  });

  it("requires the task of a bulk run, refuses one to an import, and leaves a reversal either way", async () => {
    await expect(run("b-0", { kind: "bulk" })).rejects.toThrow(/CHECK/);
    await expect(run("i-0", { task_id: taskId })).rejects.toThrow(/CHECK/);
    await expect(run("x-0", { kind: "other" })).rejects.toThrow(/CHECK/);
    await run("b-1", { kind: "bulk", task_id: taskId });
    await run("b-2", { kind: "revert", task_id: taskId, reverts_run_id: "b-1" });
    await run("r-4", { kind: "revert", reverts_run_id: "r-3" });
    expect(await rows("SELECT id, task_id FROM stewardship_runs WHERE id IN ('b-1', 'b-2', 'r-4') ORDER BY id")).toEqual([
      { id: "b-1", task_id: taskId }, { id: "b-2", task_id: taskId }, { id: "r-4", task_id: null },
    ]);
  });
});

// @version v0.12.0
