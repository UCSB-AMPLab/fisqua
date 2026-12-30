/**
 * Tests — migration 0137 under D1
 *
 * This suite runs migration 0137, which adds `created_by` and
 * `updated_by` to `entities` and `places`, under workerd's D1, the
 * engine production uses. It rebuilds the two tables as the test mirror
 * built them before 0137 (the mirror's own definition without the two
 * columns, with the mirror's indexes and triggers), puts one row in
 * each, runs the file, and pins that:
 *
 *   - the file runs, writes no row, and leaves each table, column for
 *     column and word for word, as the mirror in `tests/helpers/db.ts`
 *     creates it, so the mirror the other suites use cannot drift from
 *     the file;
 *   - no trigger fires: the journal and the duplicate-recheck marks are
 *     as they were;
 *   - deleting a user sets that user's stamps to NULL, as on
 *     `descriptions`.
 *
 * Every value here is a test value.
 *
 *
 * The place columns migration 0153 adds after the author columns are left
 * out of the tables this suite rebuilds and of what it compares.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase, seedTenants, DEFAULT_TEST_FEDERATION_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { runMigrationFile } from "../helpers/migration-file";

type Column = { name: string; type: string; notnull: number; dflt_value: unknown; pk: number };
type Table = "entities" | "places";

const AUTHOR_COLUMNS = ", created_by TEXT REFERENCES users(id) ON DELETE SET NULL, updated_by TEXT REFERENCES users(id) ON DELETE SET NULL";
/** The place columns migration 0153 added after the author columns, left out of this suite's tables. */
const LATER_COLUMNS = ", uncertainty_m REAL CHECK (uncertainty_m IS NULL OR uncertainty_m > 0), location_text TEXT";

const run = (sql: string) => env.DB.prepare(sql).run();
const columns = async (t: Table) => (await env.DB.prepare(`PRAGMA table_info(${t})`).all<Column>()).results;
const tableSql = async (t: Table) =>
  (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").bind(t).first<{ sql: string }>())!.sql
    .replace(/\s+/g, " ")
    .trim();
const rows = async (t: Table) => (await env.DB.prepare(`SELECT * FROM ${t} ORDER BY id`).all()).results;
const count = async (t: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>())!.n;

/** Drops `t` and builds it again as the mirror had it before 0137, with the mirror's indexes and triggers. */
async function rebuildBefore(t: Table): Promise<void> {
  const sql = (await tableSql(t)).replace(LATER_COLUMNS, "");
  if (!sql.includes(AUTHOR_COLUMNS)) throw new Error(`The ${t} mirror does not end with the author columns`);
  const { results: dependents } = await env.DB.prepare(
    "SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL",
  )
    .bind(t)
    .all<{ sql: string }>();
  await run(`DROP TABLE ${t}`);
  await run(sql.replace(AUTHOR_COLUMNS, ""));
  for (const d of dependents) await run(d.sql);
}

describe("migration 0137 under D1", () => {
  const mirror = {} as Record<Table, { columns: Column[]; sql: string }>;
  const before = {} as Record<Table, Record<string, unknown>[]>;
  let journalBefore: number;
  let dupBefore: number;

  beforeAll(async () => {
    await applyMigrations();
    await cleanDatabase();
    await seedTenants();
    for (const t of ["entities", "places"] as const) {
      mirror[t] = { columns: await columns(t), sql: await tableSql(t) };
      // The table as it stood after 0137: without the columns 0153 adds.
      if (mirror[t].sql.includes(LATER_COLUMNS)) {
        mirror[t] = { columns: mirror[t].columns.filter((c) => c.name !== "uncertainty_m" && c.name !== "location_text"), sql: mirror[t].sql.replace(LATER_COLUMNS, "") };
      }
      await rebuildBefore(t);
    }
    await run(
      `INSERT INTO entities (id, federation_id, entity_code, display_name, sort_name, entity_type, created_at, updated_at) VALUES ('e-0137', '${DEFAULT_TEST_FEDERATION_ID}', 'ne-0137aa', 'Pedro Díaz', 'Díaz, Pedro', 'person', 1, 1)`,
    );
    await run(
      `INSERT INTO places (id, federation_id, place_code, label, display_name, created_at, updated_at) VALUES ('p-0137', '${DEFAULT_TEST_FEDERATION_ID}', 'nl-0137aa', 'Honda', 'Honda', 1, 1)`,
    );
    before.entities = await rows("entities");
    before.places = await rows("places");
    journalBefore = await count("changelog");
    dupBefore = await count("duplicate_recheck");
    await runMigrationFile("0137_authority_authors.sql");
  });

  it("adds the two columns to each table and writes no row", async () => {
    expect(await rows("entities")).toEqual(before.entities.map((r) => ({ ...r, created_by: null, updated_by: null })));
    expect(await rows("places")).toEqual(before.places.map((r) => ({ ...r, created_by: null, updated_by: null })));
    for (const t of ["entities", "places"] as const) {
      expect(await columns(t)).toEqual(mirror[t].columns);
      expect(await tableSql(t)).toBe(mirror[t].sql);
    }
  });

  it("fires no trigger", async () => {
    expect(await count("duplicate_recheck")).toBe(dupBefore);
    expect(await count("changelog")).toBe(journalBefore);
  });

  it("sets a deleted user's stamps to NULL", async () => {
    const user = await createTestUser({ email: "authors-0137@example.test" });
    await env.DB.prepare("UPDATE entities SET created_by = ?, updated_by = ? WHERE id = 'e-0137'").bind(user.id, user.id).run();
    await env.DB.prepare("UPDATE places SET created_by = ?, updated_by = ? WHERE id = 'p-0137'").bind(user.id, user.id).run();
    await env.DB.prepare("DELETE FROM users WHERE id = ?").bind(user.id).run();
    expect(await env.DB.prepare("SELECT created_by, updated_by FROM entities WHERE id = 'e-0137'").first()).toEqual({ created_by: null, updated_by: null });
    expect(await env.DB.prepare("SELECT created_by, updated_by FROM places WHERE id = 'p-0137'").first()).toEqual({ created_by: null, updated_by: null });
  });
});

// @version v0.12.0
