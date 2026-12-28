/**
 * Tests — migration 0157 under D1
 *
 * This suite runs migration 0157, which adds the table of links between
 * related descriptions, under workerd's D1 with its foreign keys on, on
 * a database built from the real files. Every file before 0157 is
 * applied, each as one `env.DB.batch`. It pins that:
 *
 *   - the file sent as one batch with a failing statement after its last
 *     rolls back whole;
 *   - the table and indexes are created word for word as the test mirror
 *     (`tests/helpers/db.ts`) has them;
 *   - a pair is stored once, with the lower id first: a row whose first
 *     description is not lower than the second (a link from a
 *     description to itself included) is refused, and so is a second
 *     row for the same pair;
 *   - deleting either description deletes the row;
 *   - deleting the user who made the link keeps the row, with no
 *     creator;
 *   - `PRAGMA foreign_key_check` finds nothing.
 *
 * Storage is undone after each test, so each test writes the rows it
 * needs. Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { migrationBatch, migrationNames } from "../helpers/migration-file";
import { DESCRIPTION_LINKS_DDL } from "../helpers/db";

type Row = Record<string, unknown>;
const M = "0157_description_links.sql";

const rows = async (sql: string) => (await env.DB.prepare(sql).all<Row>()).results;
const objectSql = async (name: string) => (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE name = ?").bind(name).first<{ sql: string }>())?.sql ?? null;
const norm = (s: string) =>
  s
    .replace(/"/g, "")
    .replace(/\s+/g, " ")
    .replace(/\( /g, "(")
    .replace(/ \)/g, ")")
    .replace(/ IF NOT EXISTS/g, "")
    .replace(/;\s*$/, "")
    .trim();

const SEED = [
  "INSERT INTO tenants (id, slug, name, descriptive_standard, created_at, updated_at) VALUES ('t-1', 'alpha', 'Alpha', 'isadg', 1, 1)",
  "INSERT INTO users (id, tenant_id, email, created_at, updated_at) VALUES ('u-1', 't-1', 'u-1@example.test', 1, 1), ('u-2', 't-1', 'u-2@example.test', 1, 1)",
  "INSERT INTO repositories (id, tenant_id, code, name, created_at, updated_at) VALUES ('r-1', 't-1', 'co-a', 'A', 1, 1)",
  "INSERT INTO descriptions (id, tenant_id, repository_id, description_level, reference_code, local_identifier, title, created_at, updated_at) VALUES " +
    "('d-1', 't-1', 'r-1', 'item', 'co-a-1', '1', 'Uno', 1, 1), ('d-2', 't-1', 'r-1', 'item', 'co-a-2', '2', 'Dos', 1, 1), ('d-3', 't-1', 'r-1', 'item', 'co-a-3', '3', 'Tres', 1, 1)",
];

const link = (id: string, a: string, b: string, by: string | null = "u-1") =>
  env.DB.prepare("INSERT INTO description_links (id, tenant_id, description_a_id, description_b_id, created_by, created_at) VALUES (?, 't-1', ?, ?, ?, 1)").bind(id, a, b, by).run();

describe("migration 0157 under D1", () => {
  let rolledBack: { error: string; table: string | null };

  beforeAll(async () => {
    const files = migrationNames();
    expect(files).toContain(M);
    for (const f of files.filter((f) => f < "0157")) await env.DB.batch(migrationBatch(f));
    await env.DB.batch(SEED.map((s) => env.DB.prepare(s)));
    let error = "";
    try {
      await env.DB.batch(migrationBatch(M, ["INSERT INTO no_such_table_0157 VALUES (1)"]));
    } catch (e) {
      error = String(e);
    }
    rolledBack = { error, table: await objectSql("description_links") };
    await env.DB.batch(migrationBatch(M));
  });

  it("sent with a failing statement after its last, the file rolls back whole", () => {
    expect(rolledBack.error).toMatch(/no_such_table_0157/);
    expect(rolledBack.table).toBeNull();
  });

  it("creates the table and indexes word for word as the test mirror has them", async () => {
    const names = DESCRIPTION_LINKS_DDL.map((s) => /(?:TABLE|INDEX) IF NOT EXISTS (\w+)/.exec(s)![1]);
    expect(names).toEqual(["description_links", "description_links_pair_idx", "description_links_b_idx"]);
    for (let i = 0; i < DESCRIPTION_LINKS_DDL.length; i += 1) {
      expect(norm((await objectSql(names[i]))!)).toBe(norm(DESCRIPTION_LINKS_DDL[i]));
    }
  });

  it("stores a pair once, lower id first", async () => {
    await link("l-1", "d-1", "d-2");
    await expect(link("l-2", "d-2", "d-1")).rejects.toThrow(/CHECK/);
    await expect(link("l-3", "d-3", "d-3")).rejects.toThrow(/CHECK/);
    await expect(link("l-4", "d-1", "d-2")).rejects.toThrow(/UNIQUE/);
    await expect(link("l-5", "d-1", "no-such")).rejects.toThrow(/FOREIGN KEY/);
    expect(await rows("SELECT id FROM description_links")).toEqual([{ id: "l-1" }]);
  });

  it("deletes the row with either description", async () => {
    await link("l-1", "d-1", "d-2");
    await link("l-2", "d-2", "d-3");
    await env.DB.prepare("DELETE FROM descriptions WHERE id = 'd-1'").run();
    expect(await rows("SELECT id FROM description_links")).toEqual([{ id: "l-2" }]);
    await env.DB.prepare("DELETE FROM descriptions WHERE id = 'd-3'").run();
    expect(await rows("SELECT id FROM description_links")).toEqual([]);
  });

  it("keeps the row with no creator when the user who made it is deleted", async () => {
    await link("l-1", "d-1", "d-2", "u-2");
    await env.DB.prepare("DELETE FROM users WHERE id = 'u-2'").run();
    expect(await rows("SELECT id, created_by FROM description_links")).toEqual([{ id: "l-1", created_by: null }]);
  });

  it("PRAGMA foreign_key_check finds nothing", async () => {
    expect(await rows("PRAGMA foreign_key_check")).toEqual([]);
  });
});

// @version v0.12.0
