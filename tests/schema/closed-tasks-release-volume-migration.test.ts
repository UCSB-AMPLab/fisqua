/**
 * Tests — migration 0166 under D1
 *
 * This suite runs migration 0166, which lets a closed task let go of its
 * volume and of nothing else, on a database built from the real files.
 * It pins that before it a done or a withdrawn task holds back the
 * deletion of the description that was its volume; that after it the
 * description is deleted by hand and by the reversal of the import that
 * made it, and the task keeps every other value; that every other change
 * of a closed task is still refused, column by column, alone and
 * together with the release; and that the rule names every column the
 * table has. The command line's deletion is pinned in its own suite
 * (`tests/import/descriptions-cli-images.test.ts`), against the same
 * file.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { insertRow } from "../helpers/media-pipeline";
import { migrationBatch, migrationNames } from "../helpers/migration-file";
import { seedDescription, seedProject, seedRepository } from "../helpers/project-volumes";
import { seedTaskRow } from "../helpers/task-envelope";
import { deleteDescription } from "../../app/lib/description-delete.server";
import { loadRevertConfig, mintRevertRun, processDeleteBatch } from "../../app/lib/import/revert.server";

const M = "0166_closed_tasks_release_volume.sql";
const db = drizzle(env.DB);
const rows = async (sql: string, ...binds: unknown[]) => (await env.DB.prepare(sql).bind(...binds).all<Record<string, unknown>>()).results;
const USER = "u-1";

describe("migration 0166 under D1", () => {
  let repositoryId: string, projectId: string;
  let codes = 0;

  /** A description that is the volume of a done and of a withdrawn task, made by an import. */
  async function volumeOfClosedTasks() {
    const id = await seedDescription({ repositoryId, referenceCode: `co-test-${++codes}` });
    const runId = crypto.randomUUID();
    await insertRow("stewardship_runs", { id: runId, tenant_id: T, kind: "import", message: "A test import", user_id: USER, status: "complete", created_at: 1 });
    await insertRow("changelog", { id: crypto.randomUUID(), record_id: id, record_type: "description", user_id: USER, diff: "{}", run_id: runId, kind: "create", created_at: 1 });
    const task = { projectId, originUserId: USER, kind: "records.reading", subjectId: id, volumeDescriptionId: id, closedAt: 5 };
    const done = await seedTaskRow({ ...task, state: "done", assigneeId: USER, reviewRequired: false, result: "{}" });
    const withdrawn = await seedTaskRow({ ...task, state: "withdrawn" });
    return { id, runId, tasks: [done, withdrawn] };
  }
  const tasksOf = (ids: string[]) => rows("SELECT * FROM tasks WHERE id IN (?, ?) ORDER BY id", ...ids);
  const gone = async (id: string) => (await rows("SELECT id FROM descriptions WHERE id = ?", id)).length === 0;
  const deleteByHand = (id: string) => deleteDescription(db, { tenantId: T, descriptionId: id, userId: USER, now: 10 });
  const revert = async (runId: string) => {
    const minted = await mintRevertRun(db, { tenantId: T, userId: USER, message: "Undo the test import", targetRunId: runId });
    const config = await loadRevertConfig(db, { runId: minted!.runId });
    return processDeleteBatch(db, config, config.deletes);
  };

  beforeAll(async () => {
    const files = migrationNames();
    expect(files).toContain(M);
    // The later ones too, which today's deletions read; none depends on this one.
    for (const f of files.filter((f) => f !== M)) await env.DB.batch(migrationBatch(f));
    if ((await rows("SELECT id FROM tenants WHERE id = ?", T)).length === 0) {
      await insertRow("tenants", { id: T, slug: "alpha", name: "Alpha", descriptive_standard: "isadg", created_at: 1, updated_at: 1 });
    }
    await insertRow("users", { id: USER, tenant_id: T, email: "u-1@example.test", created_at: 1, updated_at: 1 });
    repositoryId = await seedRepository();
    projectId = await seedProject(USER);
    const held = await volumeOfClosedTasks();
    await expect(deleteByHand(held.id)).rejects.toThrow();
    await expect(revert(held.runId)).rejects.toThrow();
    expect(await gone(held.id)).toBe(false);
    const before = await rows("SELECT * FROM tasks ORDER BY id");
    await expect(env.DB.batch(migrationBatch(M, ["INSERT INTO no_such_table_0166 VALUES (1)"]))).rejects.toThrow(/no_such_table_0166/);
    expect(await rows("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'tasks_closed_final'")).toHaveLength(1);
    await env.DB.batch(migrationBatch(M));
    expect(await rows("SELECT * FROM tasks ORDER BY id")).toEqual(before);
  });

  for (const [how, remove] of [
    ["by hand", (v: { id: string; runId: string }) => deleteByHand(v.id)],
    ["by reverting its import", (v: { id: string; runId: string }) => revert(v.runId)],
  ] as const) {
    it(`deletes ${how} the description that was the volume of closed tasks, which keep the rest`, async () => {
      const volume = await volumeOfClosedTasks();
      const before = await tasksOf(volume.tasks);
      await remove(volume);
      expect(await gone(volume.id)).toBe(true);
      expect(await tasksOf(volume.tasks)).toEqual(before.map((t) => ({ ...t, volume_description_id: null })));
    });
  }

  it("refuses every other change of a closed task, alone and together with the release", async () => {
    const volume = await volumeOfClosedTasks();
    const other = await seedDescription({ repositoryId, referenceCode: `co-test-${++codes}` });
    const columns = (await rows("PRAGMA table_info(tasks)")).map((c) => String(c.name));
    const before = await tasksOf(volume.tasks);
    const refused = async (set: string, id: string) => expect(env.DB.prepare(`UPDATE tasks SET ${set} WHERE id = ?`).bind(id).run(), set).rejects.toThrow(/a closed task is final/);
    for (const task of before) {
      const id = String(task.id);
      for (const c of columns.filter((c) => c !== "volume_description_id")) {
        // A value unlike the one held, whatever its type: the rule is read before the table's checks.
        const value = typeof task[c] === "number" ? `${c} + 1` : `COALESCE(${c}, '') || 'x'`;
        await refused(`${c} = ${value}`, id);
        await refused(`${c} = ${value}, volume_description_id = NULL`, id);
      }
      await refused(`volume_description_id = '${other}'`, id);
    }
    expect(await tasksOf(volume.tasks)).toEqual(before);
    // Nor is a volume given to a closed task that has none, nor one written again without a change.
    await env.DB.prepare("UPDATE tasks SET volume_description_id = NULL WHERE id = ?").bind(volume.tasks[0]).run();
    await refused(`volume_description_id = '${other}'`, volume.tasks[0]);
    await refused("volume_description_id = NULL", volume.tasks[0]);
  });
});

// @version v0.12.0
