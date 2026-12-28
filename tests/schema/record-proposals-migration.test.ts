/**
 * Tests — migration 0153 under D1
 *
 * This suite runs migration 0153, which adds the record proposal table,
 * a place's radius of uncertainty and written location, and the
 * program's own user, under workerd's D1 with its foreign keys on, on a
 * database built from the real files rather than from the test mirror.
 * Every file in `drizzle/` before 0153 is applied, each as one
 * `env.DB.batch`, as `wrangler d1 migrations apply` applies a file. It
 * pins that:
 *
 *   - the file sent as one batch with a failing statement after its last
 *     rolls back whole: no `proposal_tasks`, no new place column, no
 *     program user;
 *   - applied, it keeps every place row, with the two new columns NULL;
 *     a radius must be positive;
 *   - `proposal_tasks`, its indexes and trigger are created word for
 *     word as the test mirror (`tests/helpers/db.ts`) has them;
 *   - a row takes only a known kind and record type, a valid JSON
 *     payload, a change with its record, and a task and description that
 *     exist; it keeps its task, workspaces, kind, record type and cited
 *     description, and its record once set, while its payload can change
 *     and a new record's id can be set once;
 *   - the program's user is written once, homed in the platform
 *     workspace, named "Fisqua", with its digest off;
 *   - `PRAGMA foreign_key_check` finds nothing.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { migrationBatch, migrationNames } from "../helpers/migration-file";
import { PROPOSAL_TASKS_DDL } from "../helpers/db";
import { PROGRAM_USER_ID } from "../../app/lib/program-user";

type Row = Record<string, unknown>;
const M = "0153_record_proposals.sql";

const rows = async (sql: string) => (await env.DB.prepare(sql).all<Row>()).results;
const columns = async (table: string) => (await rows(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`)).map((r) => r.name as string);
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

let seq = 0;
const insert = (r: Partial<{ task_id: string; kind: string; record_type: string; record_id: string | null; payload: string; cited: string }>) =>
  env.DB.prepare("INSERT INTO proposal_tasks (task_id, tenant_id, proposer_tenant_id, kind, record_type, record_id, payload, cited_description_id, created_at) VALUES (?, 't-1', 't-1', ?, ?, ?, ?, ?, ?)")
    .bind(r.task_id ?? "t-task", r.kind ?? "new", r.record_type ?? "entity", r.record_id ?? null, r.payload ?? '{"action":"new"}', r.cited ?? "d-1", ++seq)
    .run();

const SEED = [
  "INSERT INTO tenants (id, slug, name, descriptive_standard, created_at, updated_at) VALUES ('t-1', 'alpha', 'Alpha', 'isadg', 1, 1)",
  "INSERT INTO users (id, tenant_id, email, created_at, updated_at) VALUES ('u-1', 't-1', 'u-1@example.test', 1, 1)",
  "INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES ('pr-1', 't-1', 'Project', 'u-1', 1, 1)",
  "INSERT INTO repositories (id, tenant_id, code, name, created_at, updated_at) VALUES ('r-1', 't-1', 'co-a', 'A', 1, 1)",
  "INSERT INTO descriptions (id, tenant_id, repository_id, description_level, reference_code, local_identifier, title, created_at, updated_at) VALUES ('d-1', 't-1', 'r-1', 'item', 'co-a-1', '1', 'Libro', 1, 1)",
  "INSERT INTO tasks (id, tenant_id, project_id, kind, subject_type, subject_id, origin_kind, origin_user_id, state, write_id, created_at, updated_at) " +
    "VALUES ('t-task', 't-1', 'pr-1', 'authorities.proposal', 'proposal', 't-task', 'person', 'u-1', 'backlog', 'w-1', 3, 3), " +
    "('t-task-2', 't-1', 'pr-1', 'authorities.proposal', 'proposal', 't-task-2', 'person', 'u-1', 'backlog', 'w-2', 3, 3)",
];

describe("migration 0153 under D1", () => {
  let placesBefore: Row[];
  let rolledBack: { error: string; places: string[]; table: string | null; user: number };

  beforeAll(async () => {
    const files = migrationNames();
    expect(files).toContain(M);
    for (const f of files.filter((f) => f < "0153")) await env.DB.batch(migrationBatch(f));
    await env.DB.batch(SEED.map((s) => env.DB.prepare(s)));
    await env.DB.prepare("INSERT INTO places (id, federation_id, label, display_name, created_at, updated_at) SELECT 'p-1', federation_id, 'Honda', 'Honda', 1, 1 FROM tenants WHERE id = 't-1'").run();
    placesBefore = await rows("SELECT * FROM places ORDER BY id");
    let error = "";
    try {
      await env.DB.batch(migrationBatch(M, ["INSERT INTO no_such_table_0153 VALUES (1)"]));
    } catch (e) {
      error = String(e);
    }
    const user = (await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE id = ?").bind(PROGRAM_USER_ID).first<{ n: number }>())!.n;
    rolledBack = { error, places: await columns("places"), table: await objectSql("proposal_tasks"), user };
    await env.DB.batch(migrationBatch(M));
  });

  it("sent with a failing statement after its last, the file rolls back whole", () => {
    expect(rolledBack.error).toMatch(/no_such_table_0153/);
    expect(rolledBack.places).not.toContain("uncertainty_m");
    expect(rolledBack.table).toBeNull();
    expect(rolledBack.user).toBe(0);
  });

  it("keeps every place, with the new columns NULL, and takes only a positive radius", async () => {
    const after = await rows("SELECT * FROM places ORDER BY id");
    expect(after.map(({ uncertainty_m: _u, location_text: _l, ...r }) => r)).toEqual(placesBefore);
    expect(after.map((r) => [r.uncertainty_m, r.location_text])).toEqual([[null, null]]);
    await expect(env.DB.prepare("UPDATE places SET uncertainty_m = 0 WHERE id = 'p-1'").run()).rejects.toThrow(/CHECK/);
    await env.DB.prepare("UPDATE places SET uncertainty_m = 2500, location_text = 'Near the river' WHERE id = 'p-1'").run();
  });

  it("creates proposal_tasks, its indexes and trigger word for word as the test mirror has them", async () => {
    expect(norm((await objectSql("proposal_tasks"))!)).toBe(norm(PROPOSAL_TASKS_DDL[0]));
    expect(norm((await objectSql("proposal_tasks_cited_idx"))!)).toBe(norm(PROPOSAL_TASKS_DDL[1]));
    expect(norm((await objectSql("proposal_tasks_record_idx"))!)).toBe(norm(PROPOSAL_TASKS_DDL[2]));
    expect(norm((await objectSql("proposal_tasks_identity_fixed"))!)).toBe(norm(PROPOSAL_TASKS_DDL[3]));
  });

  it("takes only known values, a change with its record, and rows that exist", async () => {
    await expect(insert({ kind: "merge" })).rejects.toThrow(/CHECK/);
    await expect(insert({ record_type: "topic" })).rejects.toThrow(/CHECK/);
    await expect(insert({ payload: "{not json" })).rejects.toThrow(/CHECK/);
    await expect(insert({ kind: "change", record_id: null })).rejects.toThrow(/CHECK/);
    await expect(insert({ task_id: "no-such-task" })).rejects.toThrow(/FOREIGN KEY/);
    await expect(insert({ cited: "no-such-description" })).rejects.toThrow(/FOREIGN KEY/);
    await insert({});
  });

  it("keeps a row's identity, lets its payload change and a new record's id be set once", async () => {
    await insert({ task_id: "t-task-2" });
    const update = (set: string) => env.DB.prepare(`UPDATE proposal_tasks SET ${set} WHERE task_id = 't-task-2'`).run();
    await expect(update("kind = 'change'")).rejects.toThrow(/keeps its task/);
    await expect(update("record_type = 'place'")).rejects.toThrow(/keeps its task/);
    await expect(update("proposer_tenant_id = 't-2'")).rejects.toThrow(/keeps its task|FOREIGN/);
    await update(`payload = '{"action":"new","v":2}'`);
    await update("record_id = 'e-1'");
    await expect(update("record_id = 'e-2'")).rejects.toThrow(/keeps its task/);
  });

  it("writes the program's user once, in the platform workspace, with its digest off", async () => {
    expect(await rows(`SELECT u.name, u.email, u.digest_frequency, t.kind FROM users u JOIN tenants t ON t.id = u.tenant_id WHERE u.id = '${PROGRAM_USER_ID}'`)).toEqual([
      { name: "Fisqua", email: "fisqua@system.invalid", digest_frequency: "off", kind: "platform" },
    ]);
  });

  it("PRAGMA foreign_key_check finds nothing", async () => {
    expect(await rows("PRAGMA foreign_key_check")).toEqual([]);
  });
});

// @version v0.12.0
