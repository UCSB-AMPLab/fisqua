/**
 * Tests — migration 0152 under D1
 *
 * This suite runs migration 0152, which adds the unique index that keeps
 * one standing project for authority work per workspace, under workerd's
 * D1 on a database built from the real files. Every file before 0152 is
 * applied, each as one `env.DB.batch`, and the database is seeded with a
 * workspace, a person and two projects, one of whose settings are not
 * JSON. The suite pins that:
 *
 *   - the index is created word for word as the file has it (migration
 *     0158 later replaces it; the test mirror holds that one);
 *   - a second project marked as the workspace's standing project is
 *     refused, while another workspace may have its own;
 *   - a project whose settings are not JSON is still written.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { migrationBatch, migrationNames } from "../helpers/migration-file";

/** The index as 0152 writes it; 0158 replaces it with one per mark. */
const INDEX_0152 = `CREATE UNIQUE INDEX projects_standing_idx ON projects(tenant_id)
  WHERE CASE WHEN json_valid(settings) THEN json_extract(settings, '$.standing') END = 'authorities'`;

const M = "0152_standing_project.sql";
const norm = (s: string) => s.replace(/"/g, "").replace(/\s+/g, " ").replace(/ IF NOT EXISTS/g, "").replace(/;\s*$/, "").trim();
const project = (id: string, tenant: string, settings: string | null) =>
  env.DB.prepare("INSERT INTO projects (id, tenant_id, name, settings, created_by, created_at, updated_at) VALUES (?, ?, 'P', ?, 'u-1', 1, 1)").bind(id, tenant, settings).run();
const STANDING = '{"standing":"authorities"}';

describe("migration 0152 under D1", () => {
  beforeAll(async () => {
    const files = migrationNames();
    expect(files).toContain(M);
    for (const f of files.filter((f) => f < "0152")) await env.DB.batch(migrationBatch(f));
    await env.DB.batch([
      env.DB.prepare("INSERT INTO tenants (id, slug, name, descriptive_standard, created_at, updated_at) VALUES ('t-1', 'alpha', 'Alpha', 'isadg', 1, 1), ('t-2', 'beta', 'Beta', 'isadg', 1, 1)"),
      env.DB.prepare("INSERT INTO users (id, tenant_id, email, created_at, updated_at) VALUES ('u-1', 't-1', 'u-1@example.test', 1, 1)"),
    ]);
    await project("p-plain", "t-1", "{not json");
    await env.DB.batch(migrationBatch(M));
  });

  it("creates the index as the file has it", async () => {
    const row = await env.DB.prepare("SELECT sql FROM sqlite_master WHERE name = 'projects_standing_idx'").first<{ sql: string }>();
    expect(norm(row!.sql)).toBe(norm(INDEX_0152));
  });

  it("keeps one standing project per workspace, and writes a project whose settings are not JSON", async () => {
    await project("p-standing", "t-1", STANDING);
    await expect(project("p-standing-2", "t-1", STANDING)).rejects.toThrow(/UNIQUE/);
    await project("p-standing-beta", "t-2", STANDING);
    await project("p-broken", "t-1", "[standing]");
    await env.DB.prepare("UPDATE projects SET settings = 'still not json' WHERE id = 'p-plain'").run();
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM projects").first<{ n: number }>())!.n).toBe(4);
  });
});

// @version v0.12.0
