/**
 * Tests — migration 0155 under D1
 *
 * This suite runs migration 0155, which adds the tables of people and
 * places linked to entries and a proposal's cited entry, under workerd's
 * D1 with its foreign keys on, on a database built from the real files.
 * Every file before 0155 is applied, each as one `env.DB.batch`, and one
 * proposal citing a description is written before the migration. It
 * pins that:
 *
 *   - the file sent as one batch with a failing statement after its last
 *     rolls back whole;
 *   - the tables, indexes and triggers are created word for word as the
 *     test mirror (`tests/helpers/db.ts`) has them, and the proposal
 *     written before keeps its row, with no cited entry;
 *   - a new proposal must cite exactly one description or one entry;
 *   - neither citation may change except to NULL;
 *   - deleting an entry deletes its links and sets the proposal's cited
 *     entry to NULL;
 *   - one link per entry, record and role; a record linked from an entry
 *     cannot be deleted;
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
import { ENTRY_LINKS_DDL } from "../helpers/db";

type Row = Record<string, unknown>;
const M = "0155_entry_links.sql";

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

const proposal = (taskId: string, cited: { d?: string | null; e?: string | null }) =>
  env.DB.prepare(
    "INSERT INTO proposal_tasks (task_id, tenant_id, proposer_tenant_id, kind, record_type, record_id, payload, cited_description_id, cited_entry_id, created_at) VALUES (?, 't-1', 't-1', 'new', 'entity', NULL, '{}', ?, ?, 1)",
  )
    .bind(taskId, cited.d ?? null, cited.e ?? null)
    .run();

const task = (id: string) =>
  "INSERT INTO tasks (id, tenant_id, project_id, kind, subject_type, subject_id, origin_kind, origin_user_id, state, write_id, created_at, updated_at) " +
  `VALUES ('${id}', 't-1', 'pr-1', 'authorities.proposal', 'proposal', '${id}', 'person', 'u-1', 'backlog', 'w-${id}', 3, 3)`;

const SEED = [
  "INSERT INTO tenants (id, slug, name, descriptive_standard, created_at, updated_at) VALUES ('t-1', 'alpha', 'Alpha', 'isadg', 1, 1)",
  "INSERT INTO users (id, tenant_id, email, created_at, updated_at) VALUES ('u-1', 't-1', 'u-1@example.test', 1, 1)",
  "INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES ('pr-1', 't-1', 'Project', 'u-1', 1, 1)",
  "INSERT INTO repositories (id, tenant_id, code, name, created_at, updated_at) VALUES ('r-1', 't-1', 'co-a', 'A', 1, 1)",
  "INSERT INTO descriptions (id, tenant_id, repository_id, description_level, reference_code, local_identifier, title, created_at, updated_at) VALUES ('d-1', 't-1', 'r-1', 'item', 'co-a-1', '1', 'Libro', 1, 1)",
  "INSERT INTO volumes (id, tenant_id, project_id, name, reference_code, manifest_url, page_count, created_at, updated_at) VALUES ('v-1', 't-1', 'pr-1', 'Vol', 'co-a-1', 'https://example.test/m.json', 4, 1, 1)",
  "INSERT INTO entries (id, tenant_id, volume_id, position, start_page, created_at, updated_at) VALUES ('en-1', 't-1', 'v-1', 0, 1, 1, 1), ('en-2', 't-1', 'v-1', 1, 2, 1, 1)",
  task("tk-0"),
  task("tk-1"),
  task("tk-2"),
  task("tk-3"),
  task("tk-4"),
];

describe("migration 0155 under D1", () => {
  let rolledBack: { error: string; table: string | null; column: boolean };
  let before: Row[];

  beforeAll(async () => {
    const files = migrationNames();
    expect(files).toContain(M);
    for (const f of files.filter((f) => f < "0155")) await env.DB.batch(migrationBatch(f));
    await env.DB.batch(SEED.map((s) => env.DB.prepare(s)));
    await env.DB.prepare("INSERT INTO entities (id, federation_id, display_name, sort_name, entity_type, created_at, updated_at) SELECT 'e-1', federation_id, 'Ana', 'Ana', 'person', 1, 1 FROM tenants WHERE id = 't-1'").run();
    await env.DB.prepare("INSERT INTO places (id, federation_id, label, display_name, created_at, updated_at) SELECT 'p-1', federation_id, 'Honda', 'Honda', 1, 1 FROM tenants WHERE id = 't-1'").run();
    await env.DB.prepare("INSERT INTO proposal_tasks (task_id, tenant_id, proposer_tenant_id, kind, record_type, payload, cited_description_id, created_at) VALUES ('tk-0', 't-1', 't-1', 'new', 'entity', '{}', 'd-1', 1)").run();
    before = await rows("SELECT * FROM proposal_tasks");
    let error = "";
    try {
      await env.DB.batch(migrationBatch(M, ["INSERT INTO no_such_table_0155 VALUES (1)"]));
    } catch (e) {
      error = String(e);
    }
    const cols = await rows("SELECT name FROM pragma_table_info('proposal_tasks')");
    rolledBack = { error, table: await objectSql("entry_entities"), column: cols.some((c) => c.name === "cited_entry_id") };
    await env.DB.batch(migrationBatch(M));
  });

  it("sent with a failing statement after its last, the file rolls back whole", () => {
    expect(rolledBack.error).toMatch(/no_such_table_0155/);
    expect(rolledBack.table).toBeNull();
    expect(rolledBack.column).toBe(false);
  });

  it("creates the tables, indexes and triggers word for word as the test mirror has them", async () => {
    const created = ENTRY_LINKS_DDL.filter((s) => !s.startsWith("DROP"));
    const names = created.map((s) => /(?:TABLE|INDEX|TRIGGER) IF NOT EXISTS (\w+)/.exec(s)![1]);
    for (let i = 0; i < created.length; i += 1) {
      expect(norm((await objectSql(names[i]))!)).toBe(norm(created[i]));
    }
  });

  it("keeps the proposal written before, with no cited entry", async () => {
    expect(await rows("SELECT * FROM proposal_tasks")).toEqual(before.map((r) => ({ ...r, cited_entry_id: null })));
  });

  it("takes a new proposal citing exactly one description or one entry", async () => {
    await expect(proposal("tk-1", {})).rejects.toThrow(/cites one description or one entry/);
    await expect(proposal("tk-1", { d: "d-1", e: "en-1" })).rejects.toThrow(/cites one description or one entry/);
    await expect(proposal("tk-1", { e: "no-such-entry" })).rejects.toThrow(/FOREIGN KEY/);
    await proposal("tk-1", { e: "en-1" });
    await proposal("tk-2", { d: "d-1" });
  });

  it("lets neither citation change except to NULL", async () => {
    await proposal("tk-1", { e: "en-1" });
    await proposal("tk-2", { d: "d-1" });
    const update = (id: string, set: string) => env.DB.prepare(`UPDATE proposal_tasks SET ${set} WHERE task_id = '${id}'`).run();
    await expect(update("tk-1", "cited_entry_id = 'en-2'")).rejects.toThrow(/keeps its task/);
    await expect(update("tk-1", "cited_description_id = 'd-1'")).rejects.toThrow(/keeps its task/);
    await expect(update("tk-2", "cited_entry_id = 'en-1'")).rejects.toThrow(/keeps its task/);
    await update("tk-1", `payload = '{"v":2}'`);
  });

  it("keeps one link per entry, record and role, and keeps a linked record from deletion", async () => {
    const link = (id: string, entry: string, role: string) =>
      env.DB.prepare("INSERT INTO entry_entities (id, tenant_id, entry_id, entity_id, role, created_at) VALUES (?, 't-1', ?, 'e-1', ?, 1)").bind(id, entry, role).run();
    await link("ee-1", "en-1", "creator");
    await expect(link("ee-2", "en-1", "creator")).rejects.toThrow(/UNIQUE/);
    await link("ee-3", "en-1", "subject");
    await env.DB.prepare("INSERT INTO entry_places (id, tenant_id, entry_id, place_id, role, proposal_task_id, created_at) VALUES ('ep-1', 't-1', 'en-1', 'p-1', 'created', 'tk-3', 1)").run();
    await expect(env.DB.prepare("INSERT INTO entry_entities (id, tenant_id, entry_id, entity_id, role, attributes, created_at) VALUES ('ee-4', 't-1', 'en-2', 'e-1', 'creator', '[]', 1)").run()).rejects.toThrow(/CHECK/);
    await expect(env.DB.prepare("DELETE FROM entities WHERE id = 'e-1'").run()).rejects.toThrow(/FOREIGN KEY/);
    await expect(env.DB.prepare("DELETE FROM places WHERE id = 'p-1'").run()).rejects.toThrow(/FOREIGN KEY/);
  });

  it("deletes an entry's links with it and sets a proposal's cited entry to NULL", async () => {
    await proposal("tk-1", { e: "en-1" });
    await env.DB.prepare("INSERT INTO entry_entities (id, tenant_id, entry_id, entity_id, role, created_at) VALUES ('ee-1', 't-1', 'en-1', 'e-1', 'creator', 1)").run();
    await env.DB.prepare("INSERT INTO entry_places (id, tenant_id, entry_id, place_id, role, created_at) VALUES ('ep-1', 't-1', 'en-1', 'p-1', 'created', 1)").run();
    await env.DB.prepare("DELETE FROM entries WHERE id = 'en-1'").run();
    expect(await rows("SELECT id FROM entry_entities UNION ALL SELECT id FROM entry_places")).toEqual([]);
    expect(await rows("SELECT cited_entry_id, cited_description_id FROM proposal_tasks WHERE task_id = 'tk-1'")).toEqual([{ cited_entry_id: null, cited_description_id: null }]);
  });

  it("PRAGMA foreign_key_check finds nothing", async () => {
    expect(await rows("PRAGMA foreign_key_check")).toEqual([]);
  });
});

// @version v0.12.0
