/**
 * Tests — migration 0142 under D1
 *
 * This suite runs migration 0142, which makes the preservation run a
 * kind of pipeline run and adds the intake tables beside the OCFL
 * registry of 0141, under workerd's D1. It builds the test mirror
 * (`tests/helpers/db.ts`), records the mirror's indexes on every table
 * the file rebuilds or creates, takes away what the file adds, writes a
 * run of each kind with its rows, runs the real file, and pins that:
 *
 *   - the file leaves the indexes of `pipeline_runs`, its four children,
 *     `capture_review_runs` and the three new tables as the mirror
 *     creates them, so the mirror cannot drift from the file;
 *   - every row written before it is kept;
 *   - `pipeline_runs` takes `preserve_volume`, with no purpose and no
 *     user, and still refuses a volume run without a user;
 *   - `preservation_intake_runs.status` takes each intake status,
 *     `dispatch_unknown` and `second_copy_waiting` among them, and refuses any other; its `version`
 *     is at least 1;
 *   - `preservation_volume_holders` keeps one holder per volume, an
 *     intake run of the same workspace;
 *   - a retry request names a version of an object of its own workspace
 *     and federation;
 *   - the delivery gains when, why and at which capture QC revision the
 *     tick considered it, and an intake run the revision it started from;
 *   - the file adds no column to the 0141 registry tables, nor to
 *     `federations`.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import {
  applyMigrations,
  cleanDatabase,
  seedFederations,
  DEFAULT_TEST_FEDERATION_ID,
  DEFAULT_TEST_TENANT_ID,
  SECOND_TEST_TENANT_ID,
} from "../helpers/db";
import { runMigrationFile } from "../helpers/migration-file";
import { seedPipelineRun, seedReviewRun, TEST_RUNNER_IMAGE } from "../helpers/media-pipeline";

const TABLES = [
  "pipeline_runs", "pipeline_run_chunks", "pipeline_run_volumes", "pipeline_review_items", "pipeline_publications",
  "capture_review_runs", "preservation_intake_runs", "preservation_volume_holders", "preservation_copy_retry_requests",
];
const REGISTRY = ["preservation_objects", "preservation_versions", "preservation_copies", "preservation_events", "federations"];
const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
const indexes = async () =>
  (
    await env.DB.prepare(
      `SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL AND tbl_name IN (${TABLES.map(() => "?").join(", ")}) ORDER BY name`,
    ).bind(...TABLES).all<{ name: string; tbl_name: string; sql: string }>()
  ).results.map((o) => ({ name: o.name, table: o.tbl_name, sql: o.sql.replace(/IF NOT EXISTS /g, "").replace(/\s+/g, " ").trim() }));
const columns = async (table: string) =>
  (await env.DB.prepare(`SELECT name FROM pragma_table_info('${table}')`).all<{ name: string }>()).results.map((c) => c.name);
const countOf = async (table: string) => Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? 0);

function runRow(id: string, kind: string, purpose: string | null, userId: string | null) {
  const now = Date.now();
  return run(
    "INSERT INTO pipeline_runs (id, tenant_id, user_id, kind, purpose, status, runner_image, script_version, arch, max_review_frac, " +
      "spec_key, spec_sha256, spec_url_expires_at, chunk_count, volume_count, callback_token_hash, token_expires_at, created_at) " +
      "VALUES (?, ?, ?, ?, ?, 'pending', ?, 'v1.5.0', 'x64', 1, 'k', ?, ?, 1, 1, ?, ?, ?)",
    id, DEFAULT_TEST_TENANT_ID, userId, kind, purpose, TEST_RUNNER_IMAGE, "a".repeat(64), now + 1, "b".repeat(64), now + 2, now,
  );
}

function intakeRow(runId: string, volumeId: string, deliveryId: string, status = "dispatched", version = 1) {
  return run(
    "INSERT INTO preservation_intake_runs (tenant_id, run_id, federation_id, pipeline_volume_id, delivery_id, ocfl_id, version, " +
      "spec_sha256, masters_set_sha256, expect, status, created_at) VALUES (?, ?, ?, ?, ?, 'co-test/co-test-001', ?, ?, ?, '{}', ?, 1)",
    DEFAULT_TEST_TENANT_ID, runId, DEFAULT_TEST_FEDERATION_ID, volumeId, deliveryId, version, "a".repeat(64), "b".repeat(64), status,
  );
}

describe("migration 0142 under D1", () => {
  let mirror: Awaited<ReturnType<typeof indexes>>;
  let registryColumns: Record<string, string[]> = {};
  const before: Record<string, number> = {};
  let processingUser = "";
  let review: { volumeId: string; deliveryId: string } = { volumeId: "", deliveryId: "" };

  beforeAll(async () => {
    await applyMigrations();
    await cleanDatabase();
    await seedFederations();
    mirror = await indexes();
    for (const t of REGISTRY) registryColumns[t] = await columns(t);
    // What the file adds, taken away; the rebuilt tables keep the mirror's form, which the file must reproduce.
    await run("DROP TABLE preservation_copy_retry_requests");
    await run("DROP TABLE preservation_volume_holders");
    await run("DROP TABLE preservation_intake_runs");
    await run("ALTER TABLE capture_deliveries DROP COLUMN preservation_considered_at");
    await run("ALTER TABLE capture_deliveries DROP COLUMN preservation_considered_reason");
    await run("ALTER TABLE capture_deliveries DROP COLUMN preservation_considered_revision");
    const seeded = await seedPipelineRun({ volumeCount: 2 });
    processingUser = seeded.userId;
    review = await seedReviewRun();
    for (const t of TABLES.slice(0, 6)) before[t] = await countOf(t);
    await runMigrationFile("0142_preservation_intake.sql");
  });

  it("leaves the indexes as the test mirror creates them", async () => {
    // 0163 replaced the first three after this file, and added the last.
    const later = [
      "pipeline_publications_published", "pipeline_publications_canonical_key", "pipeline_publications_canonical_published",
      "pipeline_run_volumes_tile_root_idx",
    ];
    const kept = (list: typeof mirror) => list.filter((i) => !later.includes(i.name));
    expect(kept(await indexes())).toEqual(kept(mirror));
  });

  it("keeps every row written before it", async () => {
    for (const t of TABLES.slice(0, 6)) expect([t, await countOf(t)]).toEqual([t, before[t]]);
    expect(before.pipeline_runs).toBe(2);
    expect(before.capture_review_runs).toBe(1);
  });

  it("adds the delivery's considered column back, and no column to the registry or to federations", async () => {
    expect(await columns("capture_deliveries")).toEqual(expect.arrayContaining([
      "preservation_considered_at", "preservation_considered_reason", "preservation_considered_revision",
    ]));
    expect(await columns("preservation_intake_runs")).toContain("qc_revision");
    for (const t of REGISTRY) expect([t, await columns(t)]).toEqual([t, registryColumns[t]]);
  });

  it("takes a preservation run with no purpose and no user, and still wants a user for a volume run", async () => {
    await runRow("run-preserve", "preserve_volume", null, null);
    await expect(runRow("run-preserve-purpose", "preserve_volume", "wave", null)).rejects.toThrow(/CHECK constraint failed/);
    await expect(runRow("run-volume-no-user", "volume_run", "wave", null)).rejects.toThrow(/CHECK constraint failed/);
    await runRow("run-volume", "volume_run", "wave", processingUser);
  });

  it("takes every intake status, dispatch_unknown and second_copy_waiting among them, and refuses any other, and a version below 1", async () => {
    await runRow("run-intake", "preserve_volume", null, null);
    for (const status of ["dispatched", "dispatch_unknown", "done", "second_copy_failed", "second_copy_waiting", "failed", "needs_review", "aborted"]) {
      await intakeRow("run-intake", review.volumeId, review.deliveryId, status);
      await run("DELETE FROM preservation_intake_runs WHERE run_id = 'run-intake'");
    }
    await expect(intakeRow("run-intake", review.volumeId, review.deliveryId, "lost")).rejects.toThrow(/CHECK constraint failed/);
    await expect(intakeRow("run-intake", review.volumeId, review.deliveryId, "dispatched", 0)).rejects.toThrow(/CHECK constraint failed/);
  });

  it("keeps one holder per volume, and only an intake run of the workspace", async () => {
    await runRow("run-holder", "preserve_volume", null, null);
    await intakeRow("run-holder", review.volumeId, review.deliveryId);
    const hold = (runId: string) =>
      run("INSERT INTO preservation_volume_holders (tenant_id, pipeline_volume_id, run_id, claimed_at) VALUES (?, ?, ?, 1)",
        DEFAULT_TEST_TENANT_ID, review.volumeId, runId);
    await expect(hold("run-none")).rejects.toThrow(/FOREIGN KEY constraint failed/);
    await hold("run-holder");
    await expect(hold("run-holder")).rejects.toThrow(/UNIQUE constraint failed/);
  });

  it("takes a retry request only for a version of an object of its own workspace", async () => {
    const now = Date.now();
    await run(
      "INSERT INTO preservation_objects (id, federation_id, tenant_id, ocfl_id, reference_code, unit_kind, head_version, inventory_sha256, created_at, updated_at) " +
        "VALUES ('obj-1', ?, ?, 'co-test/co-test-001', 'co-test-001', 'volume', 1, ?, ?, ?)",
      DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, "c".repeat(64), now, now,
    );
    await run(
      "INSERT INTO preservation_versions (tenant_id, object_id, number, created, message, file_count, byte_count, inventory_sha256, recorded_at) " +
        "VALUES (?, 'obj-1', 1, '2026-11-28T12:00:00Z', 'm', 1, 1, ?, ?)",
      DEFAULT_TEST_TENANT_ID, "c".repeat(64), now,
    );
    const request = (id: string, tenant: string, version: number) =>
      run(
        "INSERT INTO preservation_copy_retry_requests (id, federation_id, tenant_id, object_id, version, actor, requested_at) VALUES (?, ?, ?, 'obj-1', ?, 'user-1', ?)",
        id, DEFAULT_TEST_FEDERATION_ID, tenant, version, now,
      );
    await request("req-1", DEFAULT_TEST_TENANT_ID, 1);
    await expect(request("req-2", DEFAULT_TEST_TENANT_ID, 2)).rejects.toThrow(/FOREIGN KEY constraint failed/);
    await expect(request("req-3", SECOND_TEST_TENANT_ID, 1)).rejects.toThrow(/FOREIGN KEY constraint failed/);
  });
});

// @version v0.12.0
