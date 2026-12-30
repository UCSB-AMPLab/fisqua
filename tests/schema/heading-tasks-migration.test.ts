/**
 * Tests — migration 0170 under D1
 *
 * This suite runs migration 0170, which adds the table of the headings
 * of a subject index, under workerd's D1 with its foreign keys on, on a
 * database built from the real files. It pins that:
 *
 *   - the file sent as one batch with a failing statement after its last
 *     leaves nothing behind;
 *   - the table, its index and its trigger are created word for word as
 *     the test mirror (`tests/helpers/db.ts`) has them;
 *   - a row takes only a known type, a heading that is not blank, a JSON
 *     list of matches, a record with its type, and a task and a
 *     description that exist, and a task may have the id of a decision;
 *   - a row keeps what it was filed with, and its record once set; a
 *     cited description that is deleted leaves its code;
 *   - `PRAGMA foreign_key_check` finds nothing.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { migrationBatch, migrationNames } from "../helpers/migration-file";
import { HEADING_TASKS_DDL } from "../helpers/db";

type Row = Record<string, unknown>;
const M = "0170_heading_tasks.sql";

const rows = async (sql: string) => (await env.DB.prepare(sql).all<Row>()).results;
const objectSql = async (name: string) => (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE name = ?").bind(name).first<{ sql: string }>())?.sql ?? null;
const norm = (s: string) => s.replace(/\s+/g, " ").replace(/ IF NOT EXISTS/g, "").replace(/;\s*$/, "").trim();

const insert = (over: Row = {}) => {
  const row: Row = { task_id: "t-1", tenant_id: "t-1", heading: "Fasting", proposed_type: "topic", proposed_name: "Fasting", cited_ref: "co-a-1", cited_description_id: "d-1", created_at: 1, ...over };
  const keys = Object.keys(row);
  return env.DB.prepare(`INSERT INTO heading_tasks (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).bind(...Object.values(row)).run();
};

const SEED = [
  "INSERT INTO tenants (id, slug, name, descriptive_standard, created_at, updated_at) VALUES ('t-1', 'alpha', 'Alpha', 'isadg', 1, 1)",
  "INSERT INTO users (id, tenant_id, email, created_at, updated_at) VALUES ('u-1', 't-1', 'u-1@example.test', 1, 1)",
  "INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES ('pr-1', 't-1', 'Project', 'u-1', 1, 1)",
  "INSERT INTO repositories (id, tenant_id, code, name, created_at, updated_at) VALUES ('r-1', 't-1', 'co-a', 'A', 1, 1)",
  "INSERT INTO descriptions (id, tenant_id, repository_id, description_level, reference_code, local_identifier, title, created_at, updated_at) VALUES ('d-1', 't-1', 'r-1', 'item', 'co-a-1', '1', 'Libro', 1, 1)",
  ...["t-1", "t-2"].map(
    (id) =>
      "INSERT INTO tasks (id, tenant_id, project_id, kind, subject_type, subject_id, origin_kind, origin_label, state, write_id, created_at, updated_at) " +
      `VALUES ('${id}', 't-1', 'pr-1', 'authorities.heading', 'heading', '${id}', 'program', 'A load', 'backlog', 'w-${id}', 3, 3)`,
  ),
];

describe("migration 0170 under D1", () => {
  let rolledBack: { error: string; table: string | null };

  beforeAll(async () => {
    const files = migrationNames();
    expect(files).toContain(M);
    for (const f of files.filter((f) => f < "0170")) await env.DB.batch(migrationBatch(f));
    await env.DB.batch(SEED.map((s) => env.DB.prepare(s)));
    let error = "";
    try {
      await env.DB.batch(migrationBatch(M, ["INSERT INTO no_such_table_0170 VALUES (1)"]));
    } catch (e) {
      error = String(e);
    }
    rolledBack = { error, table: await objectSql("heading_tasks") };
    await env.DB.batch(migrationBatch(M));
  });

  it("sent with a failing statement after its last, leaves nothing behind", () => {
    expect(rolledBack.error).toMatch(/no_such_table_0170/);
    expect(rolledBack.table).toBeNull();
  });

  it("creates the table, its index and its trigger word for word as the test mirror has them", async () => {
    for (const [i, name] of ["heading_tasks", "heading_tasks_cited_idx", "heading_tasks_identity_fixed", "projects_headings_idx"].entries()) {
      expect(norm((await objectSql(name))!)).toBe(norm(HEADING_TASKS_DDL[i]));
    }
  });

  it("takes only known values and rows that exist", async () => {
    await expect(insert({ proposed_type: "event" })).rejects.toThrow(/CHECK/);
    await expect(insert({ heading: "  " })).rejects.toThrow(/CHECK/);
    await expect(insert({ external_candidates: "[" })).rejects.toThrow(/CHECK/);
    await expect(insert({ uncertain: 2 })).rejects.toThrow(/CHECK/);
    await expect(insert({ record_id: "e-1" })).rejects.toThrow(/CHECK/);
    await expect(insert({ task_id: "no-such-task" })).rejects.toThrow(/FOREIGN KEY/);
    await expect(insert({ cited_description_id: "no-such-description" })).rejects.toThrow(/FOREIGN KEY/);
    await insert();
    expect(await rows("SELECT external_candidates, uncertain, record_id FROM heading_tasks")).toEqual([{ external_candidates: "[]", uncertain: 0, record_id: null }]);
  });

  it("keeps what was filed, lets the record be set once, and keeps the code of a description that is deleted", async () => {
    await insert({ task_id: "t-2" });
    const update = (set: string) => env.DB.prepare(`UPDATE heading_tasks SET ${set} WHERE task_id = 't-2'`).run();
    for (const set of ["heading = 'Other'", "proposed_type = 'person'", "cited_ref = 'x'", "uncertain = 1", "external_candidates = '[1]'"]) {
      await expect(update(set), set).rejects.toThrow(/a heading keeps/);
    }
    await update("record_type = 'entity', record_id = 'e-1'");
    await expect(update("record_id = 'e-2'")).rejects.toThrow(/a heading keeps/);
    await env.DB.prepare("DELETE FROM descriptions WHERE id = 'd-1'").run();
    expect(await rows("SELECT cited_ref, cited_description_id FROM heading_tasks WHERE task_id = 't-2'")).toEqual([{ cited_ref: "co-a-1", cited_description_id: null }]);
    await expect(update("cited_description_id = 'd-1'")).rejects.toThrow(/a heading keeps/);
  });

  it("keeps one project for headings in a workspace", async () => {
    const project = (id: string, settings: string) => env.DB.prepare("INSERT INTO projects (id, tenant_id, name, settings, created_by, created_at, updated_at) VALUES (?, 't-1', 'P', ?, 'u-1', 1, 1)").bind(id, settings).run();
    await project("pr-2", '{"standing":"headings"}');
    await expect(project("pr-3", '{"standing":"headings"}')).rejects.toThrow(/UNIQUE/);
    await project("pr-4", "not json");
    await project("pr-5", "not json");
  });

  it("PRAGMA foreign_key_check finds nothing", async () => {
    expect(await rows("PRAGMA foreign_key_check")).toEqual([]);
  });
});

// @version v0.12.0
