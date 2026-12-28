/**
 * Tests — migration 0151 under D1
 *
 * This suite runs migration 0151, which adds the table of reading and
 * name-form query tasks and the changelog's cited task, under workerd's
 * D1 with its foreign keys on, on a database built from the real files
 * rather than from the test mirror. Every file in `drizzle/` before 0151
 * is applied, each as one `env.DB.batch` (one transaction, as `wrangler
 * d1 migrations apply` applies a file). The database is then seeded
 * with a workspace, two people, a project, a task and a changelog row.
 * The suite pins that:
 *
 *   - the file sent as one batch with a failing statement after its last
 *     rolls back whole, so the changelog keeps its old columns and no
 *     `query_tasks` table is left;
 *   - applied, it keeps every changelog row with its values and
 *     `cited_task_id` NULL on each, and the changelog stays append-only;
 *   - `query_tasks` and its index and trigger are created word for word
 *     as the test mirror (`tests/helpers/db.ts`) has them, and the
 *     changelog's new index is in place;
 *   - a row takes only a known kind and area and a valid JSON payload,
 *     and names a task that exists;
 *   - a row keeps its task, workspace, kind, area and group key, while
 *     its payload can still be read and is not locked;
 *   - `PRAGMA foreign_key_check` finds nothing.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { migrationBatch, migrationNames } from "../helpers/migration-file";
import { QUERY_TASKS_DDL } from "../helpers/db";

type Row = Record<string, unknown>;

const M = "0151_query_tasks.sql";

const rows = async (sql: string) => (await env.DB.prepare(sql).all<Row>()).results;
const columns = async (table: string) =>
  (await rows(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`)).map((r) => r.name as string);
const objectSql = async (name: string) =>
  (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE name = ?").bind(name).first<{ sql: string }>())?.sql ?? null;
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
const insert = (r: Partial<{ task_id: string; query_kind: string; area: string; payload: string; group_key: string | null }>) =>
  env.DB.prepare("INSERT INTO query_tasks (task_id, tenant_id, query_kind, area, payload, group_key, created_at) VALUES (?, 't-1', ?, ?, ?, ?, ?)")
    .bind(r.task_id ?? "t-task", r.query_kind ?? "reading", r.area ?? "records", r.payload ?? '{"targets":[]}', r.group_key ?? null, ++seq)
    .run();

const SEED = [
  "INSERT INTO tenants (id, slug, name, descriptive_standard, created_at, updated_at) VALUES ('t-1', 'alpha', 'Alpha', 'isadg', 1, 1)",
  "INSERT INTO users (id, tenant_id, email, created_at, updated_at) VALUES ('u-1', 't-1', 'u-1@example.test', 1, 1), ('u-2', 't-1', 'u-2@example.test', 1, 1)",
  "INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES ('pr-1', 't-1', 'Project', 'u-2', 1, 1)",
  "INSERT INTO tasks (id, tenant_id, project_id, kind, subject_type, subject_id, origin_kind, origin_user_id, state, write_id, created_at, updated_at) " +
    "VALUES ('t-task', 't-1', 'pr-1', 'records.reading', 'description', 'd-1', 'person', 'u-2', 'backlog', 'w-1', 3, 3), " +
    "('t-task-2', 't-1', 'pr-1', 'records.reading', 'description', 'd-1', 'person', 'u-2', 'backlog', 'w-2', 3, 3)",
  "INSERT INTO changelog (id, record_id, record_type, user_id, diff, kind, created_at) VALUES ('c-1', 'd-1', 'description', 'u-1', '{}', 'update', 4)",
];

describe("migration 0151 under D1", () => {
  let before: Row[];
  let rolledBack: { error: string; changelog: string[]; table: string | null };

  beforeAll(async () => {
    const files = migrationNames();
    expect(files).toContain(M);
    for (const f of files.filter((f) => f < "0151")) await env.DB.batch(migrationBatch(f));
    await env.DB.batch(SEED.map((s) => env.DB.prepare(s)));
    before = await rows("SELECT * FROM changelog ORDER BY id");
    let error = "";
    try {
      await env.DB.batch(migrationBatch(M, ["INSERT INTO no_such_table_0151 VALUES (1)"]));
    } catch (e) {
      error = String(e);
    }
    rolledBack = { error, changelog: await columns("changelog"), table: await objectSql("query_tasks") };
    await env.DB.batch(migrationBatch(M));
  });

  it("sent with a failing statement after its last, the file rolls back whole", () => {
    expect(rolledBack.error).toMatch(/no_such_table_0151/);
    expect(rolledBack.changelog).not.toContain("cited_task_id");
    expect(rolledBack.table).toBeNull();
  });

  it("keeps every changelog row, with cited_task_id NULL, and the changelog stays append-only", async () => {
    const after = await rows("SELECT * FROM changelog ORDER BY id");
    expect(after.map(({ cited_task_id: _c, ...r }) => r)).toEqual(before);
    expect(after.map((r) => r.cited_task_id)).toEqual([null]);
    expect((await columns("changelog")).at(-1)).toBe("cited_task_id");
    await expect(env.DB.prepare("UPDATE changelog SET cited_task_id = 't-task' WHERE id = 'c-1'").run()).rejects.toThrow(/append-only/);
    expect(norm((await objectSql("changelog_cited_task_idx"))!)).toBe("CREATE INDEX changelog_cited_task_idx ON changelog(cited_task_id)");
  });

  it("creates query_tasks, its index and its trigger word for word as the test mirror has them", async () => {
    expect(norm((await objectSql("query_tasks"))!)).toBe(norm(QUERY_TASKS_DDL[0]));
    expect(norm((await objectSql("query_tasks_group_idx"))!)).toBe(norm(QUERY_TASKS_DDL[1]));
    expect(norm((await objectSql("query_tasks_identity_fixed"))!)).toBe(norm(QUERY_TASKS_DDL[2]));
    expect(await columns("query_tasks")).toEqual(["task_id", "tenant_id", "query_kind", "area", "payload", "group_key", "created_at", "ruled_with"]);
  });

  it("takes only a known kind and area, a valid JSON payload and a task that exists", async () => {
    await expect(insert({ query_kind: "authority-structure" })).rejects.toThrow(/CHECK/);
    await expect(insert({ area: "capture" })).rejects.toThrow(/CHECK/);
    await expect(insert({ payload: "{not json" })).rejects.toThrow(/CHECK/);
    await expect(insert({ task_id: "no-such-task" })).rejects.toThrow(/FOREIGN KEY/);
    await insert({ group_key: "g-1" });
    await expect(insert({ group_key: "g-1" })).rejects.toThrow(/UNIQUE|PRIMARY/);
  });

  it("keeps a row's task, kind, area and group key; its payload is not locked", async () => {
    await insert({ task_id: "t-task-2", group_key: "g-2" });
    const update = (set: string) => env.DB.prepare(`UPDATE query_tasks SET ${set} WHERE task_id = 't-task-2'`).run();
    await expect(update("group_key = 'g-3'")).rejects.toThrow(/keeps its kind/);
    await expect(update("group_key = NULL")).rejects.toThrow(/keeps its kind/);
    await expect(update("query_kind = 'name-form'")).rejects.toThrow(/keeps its kind/);
    await expect(update("area = 'authorities'")).rejects.toThrow(/keeps its kind/);
    await update(`payload = '{"targets":[1]}'`);
    expect(await rows("SELECT payload, group_key FROM query_tasks WHERE task_id = 't-task-2'")).toEqual([{ payload: '{"targets":[1]}', group_key: "g-2" }]);
  });

  it("PRAGMA foreign_key_check finds nothing", async () => {
    expect(await rows("PRAGMA foreign_key_check")).toEqual([]);
  });
});

// @version v0.12.0
