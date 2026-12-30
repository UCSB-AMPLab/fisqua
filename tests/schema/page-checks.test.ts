/**
 * Tests — migration 0164 under D1
 *
 * This suite runs migration 0164, which adds page checks, samples,
 * requests for a new capture and clean-up runs, under workerd's D1 on a
 * database built from the real files before it, with a published volume
 * and a reopened one already written. It pins that:
 *
 *   - the file sent with a failing statement after its last rolls back
 *     whole;
 *   - applied, the published volume keeps its values and the reopened
 *     one is recorded as reopened from publication;
 *   - the tables and indexes are created word for word as the test
 *     mirror (`tests/helpers/db.ts`) has them;
 *   - a run and volume have at most one open check, and a new one can be
 *     opened once the first is finished or superseded;
 *   - each CHECK refuses a value outside its list, and the lists are the
 *     app's own constants.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, afterEach, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { migrationBatch, migrationNames } from "../helpers/migration-file";
import { PAGE_CHECK_ORIGIN_COLUMN, PAGE_CHECKS_DDL } from "../helpers/db";
import { seedPipelineRun } from "../helpers/media-pipeline";
import {
  CAPTURE_QC_REASONS,
  CAPTURE_REQUEST_STATES,
  PAGE_ANSWERS,
  PAGE_CHECK_OUTCOMES,
  PIPELINE_REOPENED_FROM,
  PREVIEW_CLEANUP_STATUSES,
} from "../../app/lib/validation/enums";

type Row = Record<string, unknown>;

const M = "0164_page_checks.sql";
const HEX = "a".repeat(64);
const rows = async (sql: string) => (await env.DB.prepare(sql).all<Row>()).results;
const objectSql = async (name: string) =>
  (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE name = ?").bind(name).first<{ sql: string }>())?.sql ?? null;
const norm = (s: string) => s.replace(/"/g, "").replace(/\s+/g, " ").replace(/ IF NOT EXISTS/g, "").trim();

function insert(table: string, row: Row) {
  const keys = Object.keys(row);
  return env.DB.prepare(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`)
    .bind(...keys.map((k) => row[k]))
    .run();
}

const SEED = [
  "INSERT INTO tenants (id, slug, name, descriptive_standard, created_at, updated_at) VALUES ('t-1', 'alpha', 'Alpha', 'isadg', 1, 1)",
  "INSERT INTO users (id, tenant_id, email, created_at, updated_at) VALUES ('u-1', 't-1', 'u-1@example.test', 1, 1)",
];

describe("migration 0164 under D1", () => {
  let volumes: string[];
  let runId: string;
  let declarationId: string;
  let before: Row[];

  beforeAll(async () => {
    const files = migrationNames();
    expect(files).toContain(M);
    for (const f of files.filter((f) => f < "0164")) await env.DB.batch(migrationBatch(f));
    await env.DB.batch(SEED.map((s) => env.DB.prepare(s)));
    const run = await seedPipelineRun({ tenantId: "t-1", pageCount: 1, volumeCount: 2 });
    runId = run.runId;
    volumes = (await rows("SELECT id FROM pipeline_volumes ORDER BY id")).map((r) => r.id as string);
    declarationId = (await rows("SELECT id FROM pipeline_recipe_declarations"))[0].id as string;
    await env.DB.prepare("UPDATE pipeline_volumes SET state = 'published' WHERE id = ?").bind(volumes[0]).run();
    await env.DB.prepare("UPDATE pipeline_volumes SET state = 'received', reopened_at = 50 WHERE id = ?").bind(volumes[1]).run();
    await env.DB.prepare(
      "INSERT INTO capture_deliveries (tenant_id, id, route, body_sha256, state, answer_status, answer_body, openings, received_at, seq) VALUES ('t-1', 'd-1', 'file', ?, 'received', 200, '{}', 3, 1, 1)",
    )
      .bind(HEX)
      .run();
    before = await rows("SELECT * FROM pipeline_volumes ORDER BY id");
    await expect(env.DB.batch(migrationBatch(M, ["INSERT INTO no_such_table_0164 VALUES (1)"]))).rejects.toThrow(/no_such_table_0164/);
    expect(await objectSql("pipeline_page_checks")).toBeNull();
    await env.DB.batch(migrationBatch(M));
  });

  beforeEach(async () => {
    for (const t of ["pipeline_capture_requests", "pipeline_page_settings", "pipeline_page_answers", "pipeline_page_checks", "pipeline_sample_volumes", "capture_preview_cleanups"]) {
      await env.DB.prepare(`DELETE FROM ${t}`).run();
    }
  });

  // With the rows of the test that has just run still in place.
  afterEach(async () => {
    expect(await rows("PRAGMA foreign_key_check")).toEqual([]);
  });

  const check = (over: Row = {}) =>
    insert("pipeline_page_checks", { id: "c-1", tenant_id: "t-1", pipeline_volume_id: volumes[0], run_id: runId, created_at: 1, ...over });
  const answer = (over: Row = {}) =>
    insert("pipeline_page_answers", { check_id: "c-1", page_key: "p-1", answer: "fine", reason: null, note: null, answered_by: "u-1", answered_at: 1, ...over });
  const request = (over: Row = {}) =>
    insert("pipeline_capture_requests", {
      id: "q-1", tenant_id: "t-1", pipeline_volume_id: volumes[0], check_id: "c-1", page_key: "p-1", captua_record_id: 1, role: "left",
      image_sha256: HEX, delivery_id: "d-1", reason: "blur", note: null, state: "open", requested_by: "u-1", requested_at: 1, closed_by: null, closed_at: null, ...over,
    });

  it("records the reopened volume as reopened from publication and leaves the published one alone", async () => {
    expect(await rows("SELECT * FROM pipeline_volumes ORDER BY id")).toEqual([
      { ...before[0], reopened_from: null, reopened_before: null, reopened_pages: null },
      { ...before[1], reopened_from: "published", reopened_before: null, reopened_pages: null },
    ]);
    expect((await rows("SELECT DISTINCT page_digests FROM pipeline_run_volumes"))[0].page_digests).toBeNull();
  });

  it("creates the tables and indexes as the test mirror has them", async () => {
    for (const ddl of PAGE_CHECKS_DDL) {
      const name = /^CREATE (?:TABLE|UNIQUE INDEX|INDEX) IF NOT EXISTS (\w+)/.exec(ddl)![1];
      expect(norm((await objectSql(name))!), name).toBe(norm(ddl.replace(`, ${PAGE_CHECK_ORIGIN_COLUMN}`, "")));
    }
  });

  it("finds a delivery's image by its page through the index", async () => {
    const plan = await rows(
      "EXPLAIN QUERY PLAN SELECT p.page_key, i.role FROM pipeline_volume_pages p CROSS JOIN capture_images i ON i.tenant_id = 't-1' AND i.delivery_id = 'd-1' AND i.page_key = p.page_key WHERE p.tenant_id = 't-1' AND p.pipeline_volume_id = 'v'",
    );
    expect(plan.map((r) => r.detail).join("\n")).toContain("capture_images_page_idx (tenant_id=? AND delivery_id=? AND page_key=?)");
  });

  it("keeps one open check per run and volume", async () => {
    await check();
    await expect(check({ id: "c-2" })).rejects.toThrow(/UNIQUE/);
    await check({ id: "c-other", pipeline_volume_id: volumes[1] });
    await env.DB.prepare("UPDATE pipeline_page_checks SET superseded_at = 2 WHERE id = 'c-1'").run();
    await check({ id: "c-2" });
    await env.DB.prepare("UPDATE pipeline_page_checks SET outcome = 'accepted', finished_at = 3 WHERE id = 'c-2'").run();
    await check({ id: "c-3" });
  });

  it("takes only the outcomes, answers, reasons and states of the app's lists", async () => {
    for (const [i, outcome] of PAGE_CHECK_OUTCOMES.entries()) await check({ id: `o-${i}`, outcome, finished_at: 2 });
    await expect(check({ outcome: "ready", finished_at: 2 })).rejects.toThrow(/CHECK/);
    await expect(check({ outcome: "accepted" })).rejects.toThrow(/CHECK/);
    await expect(check({ confirmed_by: "u-1", confirmed_at: 2 })).rejects.toThrow(/CHECK/);
    await expect(check({ pages: "{not json" })).rejects.toThrow(/CHECK/);
    await check();
    for (const a of PAGE_ANSWERS) await answer({ page_key: a, answer: a, reason: a === "recapture" ? "blur" : null, note: a === "defect" ? "Torn" : null });
    for (const r of CAPTURE_QC_REASONS) await answer({ page_key: r, answer: "recapture", reason: r, note: "Why" });
    await expect(answer({ answer: "amend" })).rejects.toThrow(/CHECK/);
    await expect(answer({ answer: "defect" })).rejects.toThrow(/CHECK/);
    await expect(answer({ answer: "recapture" })).rejects.toThrow(/CHECK/);
    await expect(answer({ reason: "blur" })).rejects.toThrow(/CHECK/);
    await expect(answer({ answer: "recapture", reason: "other" })).rejects.toThrow(/CHECK/);
    for (const state of CAPTURE_REQUEST_STATES) await request({ id: state, page_key: state, state, closed_at: state === "open" ? null : 2 });
    await expect(request({ state: "sent" })).rejects.toThrow(/CHECK/);
    await expect(request({ role: "both" })).rejects.toThrow(/CHECK/);
    await expect(request({ reason: "torn" })).rejects.toThrow(/CHECK/);
    await expect(request({ state: "met" })).rejects.toThrow(/CHECK/);
    await expect(request({ taken_back: 1 })).rejects.toThrow(/CHECK/);
    await request({ id: "back", page_key: "back", state: "withdrawn", closed_at: 2, taken_back: 1 });
    await expect(request({ delivery_id: "d-none" })).rejects.toThrow(/FOREIGN KEY/);
  });

  it("takes only a full-image setting on a SHA-256, one per page", async () => {
    await check();
    const setting = (over: Row = {}) =>
      insert("pipeline_page_settings", { tenant_id: "t-1", pipeline_volume_id: volumes[0], page_key: "p-1", image_sha256: HEX, setting: "full_image", check_id: "c-1", set_by: "u-1", set_at: 1, ...over });
    await setting();
    await expect(setting()).rejects.toThrow(/UNIQUE|PRIMARY/);
    await expect(setting({ page_key: "p-2", setting: "crop" })).rejects.toThrow(/CHECK/);
    await expect(setting({ page_key: "p-2", image_sha256: "x" })).rejects.toThrow(/CHECK/);
  });

  it("keeps a volume once in a sample, and pairs who took it out with when", async () => {
    const sample = (over: Row = {}) =>
      insert("pipeline_sample_volumes", { tenant_id: "t-1", declaration_id: declarationId, script_version: "v1", pipeline_volume_id: volumes[0], added_by: "u-1", added_at: 1, ...over });
    await sample();
    await expect(sample()).rejects.toThrow(/UNIQUE|PRIMARY/);
    await sample({ script_version: "v2" });
    await expect(sample({ script_version: "v3", removed_at: 2 })).rejects.toThrow(/CHECK/);
  });

  it("takes only the clean-up statuses, a closed one with its token revoked", async () => {
    const cleanup = (over: Row = {}) =>
      insert("capture_preview_cleanups", { id: "k-1", tenant_id: "t-1", status: "pending", callback_token_hash: HEX, token_expires_at: 9, token_revoked_at: null, spec_sha256: HEX, volumes: "[]", created_at: 1, ...over });
    for (const status of PREVIEW_CLEANUP_STATUSES) await cleanup({ id: status, status, token_revoked_at: 2 });
    await expect(cleanup({ status: "running" })).rejects.toThrow(/CHECK/);
    await expect(cleanup({ status: "completed" })).rejects.toThrow(/CHECK/);
  });

  it("takes only the states a volume can be reopened from", async () => {
    for (const from of PIPELINE_REOPENED_FROM) await env.DB.prepare("UPDATE pipeline_volumes SET reopened_from = ? WHERE id = ?").bind(from, volumes[1]).run();
    await expect(env.DB.prepare("UPDATE pipeline_volumes SET reopened_from = 'ready' WHERE id = ?").bind(volumes[1]).run()).rejects.toThrow(/CHECK/);
    await env.DB.prepare("UPDATE pipeline_volumes SET reopened_from = 'published' WHERE id = ?").bind(volumes[1]).run();
  });
});

// @version v0.12.0
