/**
 * Tests — migration 0154 under D1
 *
 * This suite runs migration 0154, which adds `manifest_pending` to
 * descriptions, under workerd's D1 on a database built from the real
 * files. Every file before 0154 is applied, each as one `env.DB.batch`,
 * and one description is written before the migration. The suite pins
 * that the description written before reads 0, that a description
 * written after without the column reads 0, and that 1 can be written;
 * and that `pending_manifests` is created word for word as the test
 * mirror has it, keeps one row per description, refuses a body that is
 * not JSON, and loses its row when the description is deleted.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { migrationBatch, migrationNames } from "../helpers/migration-file";
import { PENDING_MANIFESTS_DDL } from "../helpers/db";

const M = "0154_description_manifest_pending.sql";
const norm = (x: string) => x.replace(/"/g, "").replace(/\s+/g, " ").replace(/ IF NOT EXISTS/g, "").replace(/;\s*$/, "").trim();
const description = (id: string, code: string) =>
  env.DB.prepare("INSERT INTO descriptions (id, tenant_id, repository_id, description_level, reference_code, title, created_at, updated_at) VALUES (?, 't-1', 'r-1', 'item', ?, 'D', 1, 1)").bind(id, code);

describe("migration 0154 under D1", () => {
  beforeAll(async () => {
    const files = migrationNames();
    expect(files).toContain(M);
    for (const f of files.filter((f) => f < "0154")) await env.DB.batch(migrationBatch(f));
    await env.DB.batch([
      env.DB.prepare("INSERT INTO tenants (id, slug, name, descriptive_standard, created_at, updated_at) VALUES ('t-1', 'alpha', 'Alpha', 'isadg', 1, 1)"),
      env.DB.prepare("INSERT INTO repositories (id, tenant_id, code, name, country_code, created_at, updated_at) VALUES ('r-1', 't-1', 'R1', 'R', 'COL', 1, 1)"),
    ]);
    await description("before", "c-before").run();
    await env.DB.batch(migrationBatch(M));
  });

  it("reads 0 for every description unless 1 is written", async () => {
    await description("after", "c-after").run();
    await env.DB.prepare("UPDATE descriptions SET manifest_pending = 1 WHERE id = 'after'").run();
    const rows = (await env.DB.prepare("SELECT id, manifest_pending AS p FROM descriptions ORDER BY id").all()).results;
    expect(rows).toEqual([
      { id: "after", p: 1 },
      { id: "before", p: 0 },
    ]);
  });

  it("creates pending_manifests as the test mirror has it, one row per description, with a JSON body", async () => {
    for (const ddl of PENDING_MANIFESTS_DDL) {
      const name = /(?:TABLE|INDEX)(?: IF NOT EXISTS)? (\w+)/.exec(ddl)![1];
      const row = await env.DB.prepare("SELECT sql FROM sqlite_master WHERE name = ?").bind(name).first<{ sql: string }>();
      expect(norm(row!.sql)).toBe(norm(ddl));
    }
    await description("held", "c-held").run();
    const add = (body: string) =>
      env.DB.prepare(
        "INSERT INTO pending_manifests (tenant_id, description_id, task_id, endpoint, bucket, key_prefix, base_url, object_key, body, created_at) VALUES ('t-1', 'held', NULL, 'https://e.example.test', 'b', 'alpha/', 'https://m.example.test/alpha', 'iiif/c-held/manifest.json', ?, 1)",
      ).bind(body).run();
    await expect(add("not json")).rejects.toThrow();
    await add("{}");
    await expect(add("{}")).rejects.toThrow(/UNIQUE|PRIMARY/);
    // The row goes with its description.
    await env.DB.prepare("DELETE FROM descriptions WHERE id = 'held'").run();
    expect((await env.DB.prepare("SELECT count(*) AS n FROM pending_manifests").first<{ n: number }>())!.n).toBe(0);
  });
});

// @version v0.12.0
