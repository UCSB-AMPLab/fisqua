/**
 * Tests — migration 0138 under D1
 *
 * This suite runs migration 0138, which adds `created_by` and
 * `updated_by` to `repositories`, under workerd's D1, the engine
 * production uses. It rebuilds the table as the test mirror built it
 * before 0138 (the mirror's own definition without the two columns,
 * with the mirror's indexes and triggers), puts one row in it, runs the
 * file, and pins that:
 *
 *   - the file runs, writes no row, and leaves the table, column for
 *     column and word for word, as the mirror in `tests/helpers/db.ts`
 *     creates it, so the mirror the other suites use cannot drift from
 *     the file;
 *   - no trigger fires: the journal is as it was;
 *   - deleting a user sets that user's stamps to NULL, as on
 *     `descriptions`, `entities` and `places`.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase, seedTenants, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { runMigrationFile } from "../helpers/migration-file";

type Column = { name: string; type: string; notnull: number; dflt_value: unknown; pk: number };

const AUTHOR_COLUMNS = ", created_by TEXT REFERENCES users(id) ON DELETE SET NULL, updated_by TEXT REFERENCES users(id) ON DELETE SET NULL";

const run = (sql: string) => env.DB.prepare(sql).run();
const columns = async () => (await env.DB.prepare("PRAGMA table_info(repositories)").all<Column>()).results;
const tableSql = async () =>
  (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'repositories'").first<{ sql: string }>())!.sql
    .replace(/\s+/g, " ")
    .trim();
const rows = async () => (await env.DB.prepare("SELECT * FROM repositories ORDER BY id").all()).results;
const count = async (t: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>())!.n;

/** Drops `repositories` and builds it again as the mirror had it before 0138, with the mirror's indexes and triggers. */
async function rebuildBefore(): Promise<void> {
  const sql = await tableSql();
  if (!sql.includes(AUTHOR_COLUMNS)) throw new Error("The repositories mirror does not end with the author columns");
  const { results: dependents } = await env.DB.prepare(
    "SELECT sql FROM sqlite_master WHERE tbl_name = 'repositories' AND type IN ('index', 'trigger') AND sql IS NOT NULL",
  ).all<{ sql: string }>();
  await run("DROP TABLE repositories");
  await run(sql.replace(AUTHOR_COLUMNS, ""));
  for (const d of dependents) await run(d.sql);
}

describe("migration 0138 under D1", () => {
  let mirror: { columns: Column[]; sql: string };
  let before: Record<string, unknown>[];
  let journalBefore: number;

  beforeAll(async () => {
    await applyMigrations();
    await cleanDatabase();
    await seedTenants();
    mirror = { columns: await columns(), sql: await tableSql() };
    await rebuildBefore();
    await run(
      `INSERT INTO repositories (id, tenant_id, code, name, created_at, updated_at) VALUES ('r-0138', '${DEFAULT_TEST_TENANT_ID}', 'AHR', 'Archivo Histórico Regional', 1, 1)`,
    );
    before = await rows();
    journalBefore = await count("changelog");
    await runMigrationFile("0138_repository_authors.sql");
  });

  it("adds the two columns and writes no row", async () => {
    expect(await rows()).toEqual(before.map((r) => ({ ...r, created_by: null, updated_by: null })));
    expect(await columns()).toEqual(mirror.columns);
    expect(await tableSql()).toBe(mirror.sql);
  });

  it("fires no trigger", async () => {
    expect(await count("changelog")).toBe(journalBefore);
  });

  it("sets a deleted user's stamps to NULL", async () => {
    const user = await createTestUser({ email: "authors-0138@example.test" });
    await env.DB.prepare("UPDATE repositories SET created_by = ?, updated_by = ? WHERE id = 'r-0138'").bind(user.id, user.id).run();
    await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(user.id).run();
    expect(await env.DB.prepare("SELECT created_by, updated_by FROM repositories WHERE id = 'r-0138'").first()).toEqual({
      created_by: null,
      updated_by: null,
    });
  });
});

// @version v0.10.0
