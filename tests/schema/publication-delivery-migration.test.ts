/**
 * Tests — migration 0165 under D1
 *
 * This suite runs migration 0165, which records on each publication the
 * capture delivery it was made from, on a database built from the real
 * files before it, with a published volume already written. It pins that
 * the file rolls back whole when a statement after it fails, that the
 * earlier publication keeps its values with no delivery named, and that
 * a later one can name its delivery.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { migrationBatch, migrationNames } from "../helpers/migration-file";
import { insertRow, seedPipelineRun } from "../helpers/media-pipeline";

const M = "0165_publication_delivery.sql";
const rows = async (sql: string) => (await env.DB.prepare(sql).all<Record<string, unknown>>()).results;

describe("migration 0165 under D1", () => {
  let before: Record<string, unknown>[];

  beforeAll(async () => {
    const files = migrationNames();
    expect(files).toContain(M);
    for (const f of files.filter((f) => f < "0165")) await env.DB.batch(migrationBatch(f));
    await env.DB.batch([
      env.DB.prepare("INSERT INTO tenants (id, slug, name, descriptive_standard, created_at, updated_at) VALUES ('t-1', 'alpha', 'Alpha', 'isadg', 1, 1)"),
      env.DB.prepare("INSERT INTO users (id, tenant_id, email, created_at, updated_at) VALUES ('u-1', 't-1', 'u-1@example.test', 1, 1)"),
    ]);
    const { runId } = await seedPipelineRun({ tenantId: "t-1", pageCount: 1, volumeCount: 1 });
    const [v] = await rows("SELECT id, pipeline_volume_id FROM pipeline_run_volumes");
    await insertRow("pipeline_publications", {
      id: "b-1", tenant_id: "t-1", pipeline_volume_id: v.pipeline_volume_id, run_id: runId, run_volume_id: v.id, user_id: "u-1", status: "published",
      claim_id: "c-1", canonical_url: "https://m.example.test/1", canonical_key: "1", manifest_sha256: "0".repeat(64), canonical_expect: "{}",
      claimed_at: 1, published_at: 1, finished_at: 1,
    });
    before = await rows("SELECT * FROM pipeline_publications");
    await expect(env.DB.batch(migrationBatch(M, ["INSERT INTO no_such_table_0165 VALUES (1)"]))).rejects.toThrow(/no_such_table_0165/);
    expect(await rows("SELECT * FROM pipeline_publications")).toEqual(before);
    await env.DB.batch(migrationBatch(M));
  });

  it("leaves an earlier publication as it was, with no delivery", async () => {
    expect(await rows("SELECT * FROM pipeline_publications")).toEqual([{ ...before[0], delivery_id: null }]);
    expect(await rows("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("takes the delivery of a later one", async () => {
    await env.DB.prepare("UPDATE pipeline_publications SET delivery_id = 'd-1'").run();
    expect(await rows("SELECT delivery_id FROM pipeline_publications")).toEqual([{ delivery_id: "d-1" }]);
  });
});

// @version v0.12.0
