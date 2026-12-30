/**
 * Tests — migration 0149 under D1
 *
 * This suite runs migration 0149, which lets a notification outbox row
 * name a task instead of a decision, under workerd's D1 with its
 * foreign keys on, on a database built from the real files rather than
 * from the test mirror. Every file in `drizzle/` before 0149 is
 * applied, each as one `env.DB.batch` (one transaction, as
 * `wrangler d1 migrations apply` applies a file). The database is then
 * seeded with a workspace, two people, a decision, a task and two
 * outbox rows on the decision, one pending and one sent. The suite pins
 * that:
 *
 *   - the file sent as one batch with a failing statement after its
 *     last rolls back whole, so the outbox keeps its old shape;
 *   - applied, it keeps every row with its values, with `task_id` NULL
 *     on each;
 *   - the table has its columns in order, the pending index and no
 *     trigger;
 *   - a row names exactly one of a decision or a task;
 *   - the insert the Worker before 0149 sends, which names no
 *     `task_id`, still goes through;
 *   - a `task_id` that names no task is refused, and
 *     `PRAGMA foreign_key_check` finds nothing.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { migrationBatch, migrationNames } from "../helpers/migration-file";

type Row = Record<string, unknown>;

const M = "0149_notification_outbox_tasks.sql";
const OLD_COLUMNS = ["id", "user_id", "kind", "decision_id", "actor_user_id", "created_at", "sent_at"];

const rows = async (sql: string) => (await env.DB.prepare(sql).all<Row>()).results;
const columns = async (table: string) =>
  (await rows(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`)).map((r) => r.name as string);
const dependents = async (table: string) =>
  (await rows(`SELECT name FROM sqlite_master WHERE tbl_name = '${table}' AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY name`)).map(
    (r) => r.name as string,
  );

let seq = 0;
const insert = (r: { decision_id: string | null; task_id: string | null }) =>
  env.DB.prepare(
    "INSERT INTO notification_outbox (id, user_id, kind, decision_id, task_id, actor_user_id, created_at, sent_at) VALUES (?, 'u-1', 'task_assigned', ?, ?, 'u-2', 9, NULL)",
  )
    .bind(`n-${++seq}`, r.decision_id, r.task_id)
    .run();

const SEED = [
  "INSERT INTO tenants (id, slug, name, descriptive_standard, created_at, updated_at) VALUES ('t-1', 'alpha', 'Alpha', 'isadg', 1, 1)",
  "INSERT INTO federations (id, slug, name, lead_tenant_id, created_at) VALUES ('f-1', 'fed', 'Fed', 't-1', 1)",
  "INSERT INTO users (id, tenant_id, email, created_at, updated_at) VALUES ('u-1', 't-1', 'u-1@example.test', 1, 1), ('u-2', 't-1', 'u-2@example.test', 1, 1)",
  "INSERT INTO pending_decisions (id, federation_id, tenant_id, kind, payload, source_module, status, created_at, filed_by_user_id) " +
    "VALUES ('p-1', 'f-1', 't-1', 'authority-proposal', '{}', 'import', 'open', 2, 'u-1')",
  "INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES ('pr-1', 't-1', 'Project', 'u-2', 1, 1)",
  "INSERT INTO tasks (id, tenant_id, project_id, kind, subject_type, subject_id, origin_kind, origin_user_id, assignee_id, assigned_by, assigned_at, " +
    "state, write_id, created_at, updated_at) VALUES ('t-task', 't-1', 'pr-1', 'records.note', 'description', 'd-1', 'person', 'u-2', 'u-1', 'u-2', 3, " +
    "'assigned', 'w-1', 3, 3)",
  "INSERT INTO notification_outbox (id, user_id, kind, decision_id, actor_user_id, created_at, sent_at) VALUES " +
    "('o-1', 'u-1', 'decision_ruled', 'p-1', 'u-2', 4, NULL), ('o-2', 'u-1', 'decision_comment', 'p-1', NULL, 5, 6)",
];

describe("migration 0149 under D1", () => {
  let before: Row[];
  let rolledBack: { error: string; columns: string[] };

  beforeAll(async () => {
    const files = migrationNames();
    expect(files).toContain(M);
    for (const f of files.filter((f) => f < "0149")) await env.DB.batch(migrationBatch(f));
    await env.DB.batch(SEED.map((s) => env.DB.prepare(s)));
    before = await rows(`SELECT ${OLD_COLUMNS.join(", ")} FROM notification_outbox ORDER BY id`);
    let error = "";
    try {
      await env.DB.batch(migrationBatch(M, ["INSERT INTO no_such_table_0149 VALUES (1)"]));
    } catch (e) {
      error = String(e);
    }
    rolledBack = { error, columns: await columns("notification_outbox") };
    await env.DB.batch(migrationBatch(M));
  });

  it("sent with a failing statement after its last, the file rolls back whole", () => {
    expect(rolledBack.error).toMatch(/no_such_table_0149/);
    expect(rolledBack.columns).toEqual(OLD_COLUMNS);
  });

  it("keeps every row with its values and adds task_id, NULL on each", async () => {
    expect(before).toHaveLength(2);
    expect(await rows(`SELECT ${OLD_COLUMNS.join(", ")} FROM notification_outbox ORDER BY id`)).toEqual(before);
    expect(await rows("SELECT task_id FROM notification_outbox ORDER BY id")).toEqual([{ task_id: null }, { task_id: null }]);
  });

  it("has the columns in order, the pending index and no trigger", async () => {
    expect(await columns("notification_outbox")).toEqual([
      "id", "user_id", "kind", "decision_id", "task_id", "actor_user_id", "created_at", "sent_at",
    ]);
    expect(await dependents("notification_outbox")).toEqual(["idx_notification_outbox_pending"]);
    expect(await rows("SELECT name FROM sqlite_master WHERE name = 'notification_outbox_next'")).toEqual([]);
  });

  it("takes a row naming exactly one of a decision or a task", async () => {
    await insert({ decision_id: "p-1", task_id: null });
    await insert({ decision_id: null, task_id: "t-task" });
    await expect(insert({ decision_id: "p-1", task_id: "t-task" })).rejects.toThrow(/CHECK/);
    await expect(insert({ decision_id: null, task_id: null })).rejects.toThrow(/CHECK/);
  });

  it("takes the old worker's insert, which names no task_id", async () => {
    await env.DB.prepare(
      "INSERT INTO notification_outbox (id, user_id, kind, decision_id, actor_user_id, created_at, sent_at) VALUES ('o-9', 'u-1', 'decision_ruled', 'p-1', NULL, 5, NULL)",
    ).run();
    expect(await rows("SELECT decision_id, task_id FROM notification_outbox WHERE id = 'o-9'")).toEqual([{ decision_id: "p-1", task_id: null }]);
  });

  it("refuses a task_id that names no task; PRAGMA foreign_key_check finds nothing", async () => {
    await expect(insert({ decision_id: null, task_id: "no-such-task" })).rejects.toThrow(/FOREIGN KEY/);
    expect(await rows("PRAGMA foreign_key_check")).toEqual([]);
  });
});

// @version v0.12.0
