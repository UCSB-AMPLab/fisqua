/**
 * Tests — migration 0180 under D1
 *
 * This suite runs migration 0180, which tells the changes marked on a
 * published volume from the check of a run's pages, on a database built
 * from the real files before it, with a check already written. It pins
 * that the file rolls back whole when a statement after it fails, that
 * the earlier check keeps its values with the origin `run`, that the
 * origins are the app's own list, that a volume has one list of changes
 * open at a time, and that the column, the index and the table of the
 * decisions that requests replaced are created word for word as the test
 * mirror (`tests/helpers/db.ts`) has them.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { migrationBatch, migrationNames } from "../helpers/migration-file";
import { PAGE_CHECK_CHANGE_INDEX, PAGE_CHECKS_DDL, PRIOR_DECISIONS_DDL } from "../helpers/db";
import { insertRow, seedPipelineRun } from "../helpers/media-pipeline";
import { PAGE_CHECK_ORIGINS } from "../../app/lib/validation/enums";

const M = "0180_page_check_origin.sql";
const rows = async (sql: string) => (await env.DB.prepare(sql).all<Record<string, unknown>>()).results;
const objectSql = async (name: string) =>
  (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE name = ?").bind(name).first<{ sql: string }>())?.sql ?? "";
const norm = (s: string) => s.replace(/"/g, "").replace(/\s+/g, " ").replace(/ IF NOT EXISTS/g, "").trim();

describe("migration 0180 under D1", () => {
  let before: Record<string, unknown>[];
  let volumes: string[];
  let runId: string;
  const check = (over: Record<string, unknown> = {}) =>
    insertRow("pipeline_page_checks", { id: "c-1", tenant_id: "t-1", pipeline_volume_id: volumes[0], run_id: runId, created_at: 1, ...over });

  beforeAll(async () => {
    const files = migrationNames();
    expect(files).toContain(M);
    for (const f of files.filter((f) => f < "0180")) await env.DB.batch(migrationBatch(f));
    await env.DB.batch([
      env.DB.prepare("INSERT INTO tenants (id, slug, name, descriptive_standard, created_at, updated_at) VALUES ('t-1', 'alpha', 'Alpha', 'isadg', 1, 1)"),
      env.DB.prepare("INSERT INTO users (id, tenant_id, email, created_at, updated_at) VALUES ('u-1', 't-1', 'u-1@example.test', 1, 1)"),
    ]);
    runId = (await seedPipelineRun({ tenantId: "t-1", pageCount: 1, volumeCount: 2 })).runId;
    volumes = (await rows("SELECT id FROM pipeline_volumes ORDER BY id")).map((r) => r.id as string);
    await check({ id: "c-0", outcome: "accepted", finished_at: 2 });
    before = await rows("SELECT * FROM pipeline_page_checks");
    await expect(env.DB.batch(migrationBatch(M, ["INSERT INTO no_such_table_0180 VALUES (1)"]))).rejects.toThrow(/no_such_table_0180/);
    expect(await rows("SELECT * FROM pipeline_page_checks")).toEqual(before);
    await env.DB.batch(migrationBatch(M));
  });
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM pipeline_page_checks WHERE id <> 'c-0'").run();
  });

  it("leaves an earlier check as it was, opened by its run", async () => {
    expect(await rows("SELECT * FROM pipeline_page_checks")).toEqual([{ ...before[0], origin: "run" }]);
    expect(await rows("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("creates the column, the index and the table as the test mirror has them", async () => {
    expect(norm(await objectSql("pipeline_page_checks"))).toBe(norm(PAGE_CHECKS_DDL[0]));
    expect(norm(await objectSql("pipeline_page_checks_change_idx"))).toBe(norm(PAGE_CHECK_CHANGE_INDEX));
    expect(norm(await objectSql("capture_qc_prior_decisions"))).toBe(norm(PRIOR_DECISIONS_DDL));
  });

  it("takes only the origins of the app's list", async () => {
    for (const origin of PAGE_CHECK_ORIGINS) await check({ id: origin, origin, outcome: "accepted", finished_at: 2 });
    await expect(check({ origin: "person" })).rejects.toThrow(/CHECK/);
  });

  it("keeps one open list of changes for each volume, whatever its run", async () => {
    const other = (await seedPipelineRun({ tenantId: "t-1", pageCount: 1, volumeCount: 1 })).runId;
    await check({ origin: "change" });
    await expect(check({ id: "c-2", origin: "change", run_id: other })).rejects.toThrow(/UNIQUE/);
    await check({ id: "c-3", origin: "change", pipeline_volume_id: volumes[1] });
    // The check of a later run is opened beside it.
    await check({ id: "c-4", run_id: other });
    await env.DB.prepare("UPDATE pipeline_page_checks SET outcome = 'recapture', finished_at = 2 WHERE id = 'c-1'").run();
    await check({ id: "c-2", origin: "change" });
  });
});

// @version v0.12.0
