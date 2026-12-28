/**
 * Tests — migration 0156 under D1
 *
 * This suite runs migration 0156, which adds `digest_attempted_at` to
 * users, under workerd's D1 on a database built from the real files.
 * Every file before 0156 is applied, each as one `env.DB.batch`, and one
 * user is written before the migration. The suite pins that the user
 * written before reads NULL, that a value can be written, and that the
 * column is declared as the test mirror (`tests/helpers/db.ts`) has it.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { migrationBatch, migrationNames } from "../helpers/migration-file";

const M = "0156_digest_attempted_at.sql";

describe("migration 0156 under D1", () => {
  beforeAll(async () => {
    const files = migrationNames();
    expect(files).toContain(M);
    for (const f of files.filter((f) => f < "0156")) await env.DB.batch(migrationBatch(f));
    await env.DB.batch([
      env.DB.prepare("INSERT INTO tenants (id, slug, name, descriptive_standard, created_at, updated_at) VALUES ('t-1', 'alpha', 'Alpha', 'isadg', 1, 1)"),
      env.DB.prepare("INSERT INTO users (id, tenant_id, email, created_at, updated_at) VALUES ('u-before', 't-1', 'before@example.test', 1, 1)"),
    ]);
    await env.DB.batch(migrationBatch(M));
  });

  it("reads NULL for a user written before, and keeps a value written after", async () => {
    expect(await env.DB.prepare("SELECT digest_attempted_at AS v FROM users WHERE id = 'u-before'").first()).toEqual({ v: null });
    await env.DB.prepare("UPDATE users SET digest_attempted_at = 5 WHERE id = 'u-before'").run();
    expect(await env.DB.prepare("SELECT digest_attempted_at AS v FROM users WHERE id = 'u-before'").first()).toEqual({ v: 5 });
  });

  it("declares the column as the test mirror does, a nullable integer", async () => {
    const column = await env.DB.prepare("SELECT type, \"notnull\" AS required, dflt_value AS fallback FROM pragma_table_info('users') WHERE name = 'digest_attempted_at'").first();
    expect(column).toEqual({ type: "INTEGER", required: 0, fallback: null });
  });
});
