/**
 * Tests — migration 0145 under D1
 *
 * This suite runs migration 0145 under workerd's D1, the engine
 * production uses. The migration adds a BEFORE INSERT trigger to each
 * table whose rows Fisqua keeps for good: `audit_log`,
 * `authority_operations`, `changelog`, `tasks`, `task_records` and
 * `task_events`. Their UPDATE and DELETE triggers do not stop
 * `INSERT OR REPLACE`: SQLite removes the conflicting row without
 * running a DELETE trigger while recursive triggers are off, so a row
 * could be overwritten under its own key. `preservation_events` has
 * carried the same trigger since its own migration.
 *
 * The suite builds the test mirror (`tests/helpers/db.ts`), records the
 * six triggers as the mirror creates them, drops them, runs the real
 * file, and pins that, for each table:
 *
 *   - the file leaves the trigger word for word as the mirror has it;
 *   - a plain insert of a new key is taken;
 *   - an INSERT OR REPLACE on an existing key is refused with the
 *     table's message, and the row stays as it was;
 *   - an upsert (`ON CONFLICT DO UPDATE`) on an existing key is refused;
 *   - a row that holds rowid -1 does not block an ordinary append: the
 *     trigger checks the primary key alone, as `preservation_events`'s
 *     does;
 *   - an INSERT OR IGNORE on an existing key is refused too, not skipped:
 *     a trigger cannot tell the two conflict clauses apart.
 *
 * Every value here is a test value.
 *
 * @version v0.11.1
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import {
  applyMigrations,
  cleanDatabase,
  DEFAULT_TEST_TENANT_ID,
  DEFAULT_TEST_FEDERATION_ID,
} from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { runMigrationFile } from "../helpers/migration-file";

type Values = Record<string, string | number | null>;
type Case = {
  table: string;
  trigger: string;
  message: RegExp;
  /** The columns that make up the primary key. */
  key: string[];
  /** A full row; `n` makes its key unique. */
  row: (n: number) => Values;
  /** A column to change in a replacing write, and the value to write. */
  change: [string, string | number];
};

const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const triggerSql = async (name: string) =>
  (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").bind(name).first<{ sql: string }>())?.sql;

const insertSql = (verb: string, table: string, values: Values, tail = "") => {
  const keys = Object.keys(values);
  return {
    sql: `${verb} INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})${tail}`,
    binds: keys.map((k) => values[k]),
  };
};
const write = (verb: string, table: string, values: Values, tail = "") => {
  const { sql, binds } = insertSql(verb, table, values, tail);
  return run(sql, ...binds);
};

describe("migration 0145 under D1", () => {
  const mirror = {} as Record<string, string | undefined>;
  let userId: string;
  let taskId: string;
  let projectId: string;

  const task = (n: number): Values => ({
    id: `task-0145-${n}`,
    tenant_id: DEFAULT_TEST_TENANT_ID,
    project_id: projectId,
    kind: "records.fixture-note",
    subject_type: "description",
    subject_id: `d-${n}`,
    origin_kind: "person",
    origin_user_id: userId,
    state: "backlog",
    write_id: `w-${n}`,
    created_at: 1,
    updated_at: 1,
  });

  const CASES: Case[] = [
    {
      table: "audit_log",
      trigger: "audit_log_no_replace",
      message: /audit_log is append-only/,
      key: ["id"],
      row: (n) => ({
        id: `audit-0145-${n}`,
        created_at: 1,
        actor_user_id: userId,
        actor_user_id_text: userId,
        actor_tenant_id: DEFAULT_TEST_TENANT_ID,
        action: "create_tenant",
        details: "{}",
      }),
      change: ["details", '{"replaced":true}'],
    },
    {
      table: "authority_operations",
      trigger: "authority_operations_no_replace",
      message: /authority_operations is append-only/,
      key: ["id"],
      row: (n) => ({
        id: `op-0145-${n}`,
        federation_id: DEFAULT_TEST_FEDERATION_ID,
        record_type: "entity",
        operation: "merge",
        source_id: `e-${n}`,
        target_id: "e-target",
        user_id: userId,
        created_at: 1,
      }),
      change: ["target_id", "e-other"],
    },
    {
      table: "changelog",
      trigger: "changelog_no_replace",
      message: /changelog is append-only/,
      key: ["id"],
      row: (n) => ({
        id: `c-0145-${n}`,
        record_id: `d-${n}`,
        record_type: "description",
        user_id: userId,
        note: "A note",
        diff: "{}",
        kind: "update",
        created_at: 1,
      }),
      change: ["diff", '{"replaced":true}'],
    },
    {
      table: "tasks",
      trigger: "tasks_no_replace",
      message: /tasks are kept/,
      key: ["id"],
      row: task,
      change: ["subject_id", "d-replaced"],
    },
    {
      table: "task_records",
      trigger: "task_records_no_replace",
      message: /task_records is append-only/,
      key: ["task_id", "record_type", "record_id"],
      row: (n) => ({ task_id: taskId, record_type: "description", record_id: `d-${n}`, access: "read" }),
      change: ["access", "work"],
    },
    {
      table: "task_events",
      trigger: "task_events_no_replace",
      message: /task_events is append-only/,
      key: ["id"],
      row: (n) => ({
        id: `te-0145-${n}`,
        task_id: taskId,
        event: "filed",
        actor_user_id: userId,
        to_state: "backlog",
        created_at: 1,
      }),
      change: ["to_state", "assigned"],
    },
  ];

  const where = (c: Case, values: Values) => ({
    clause: c.key.map((k) => `${k} = ?`).join(" AND "),
    binds: c.key.map((k) => values[k]),
  });
  const read = async (c: Case, values: Values) => {
    const w = where(c, values);
    return env.DB.prepare(`SELECT rowid AS _rowid, * FROM ${c.table} WHERE ${w.clause}`).bind(...w.binds).first();
  };
  const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

  beforeAll(async () => {
    await applyMigrations();
    await cleanDatabase();
    userId = (await createTestUser({ email: "user-0145@example.test" })).id;
    projectId = crypto.randomUUID();
    await run(
      "INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES (?, ?, 'Project', ?, 1, 1)",
      projectId, DEFAULT_TEST_TENANT_ID, userId,
    );
    const anchor = task(0);
    taskId = anchor.id as string;
    await write("INSERT", "tasks", anchor);

    // Take the six triggers back out of the mirror, then run the real file.
    for (const c of CASES) {
      mirror[c.trigger] = await triggerSql(c.trigger);
      await run(`DROP TRIGGER IF EXISTS ${c.trigger}`);
    }
    await runMigrationFile("0145_append_only_no_replace.sql");
  });

  it("creates each trigger word for word as the test mirror does", async () => {
    for (const c of CASES) {
      expect(mirror[c.trigger], c.trigger).toBeDefined();
      expect(norm((await triggerSql(c.trigger)) ?? ""), c.trigger).toBe(norm(mirror[c.trigger]!));
    }
  });

  describe.each(CASES)("$table", (c) => {
    let n = 100;
    const fresh = async () => {
      const values = c.row(++n);
      await write("INSERT", c.table, values);
      return values;
    };

    it("takes a plain insert of a new key", async () => {
      const values = await fresh();
      expect(await read(c, values)).not.toBeNull();
    });

    it("refuses INSERT OR REPLACE on an existing key and leaves the row as it was", async () => {
      const values = await fresh();
      const before = await read(c, values);
      const rows = await count(c.table);
      await expect(write("INSERT OR REPLACE", c.table, { ...values, [c.change[0]]: c.change[1] })).rejects.toThrow(c.message);
      expect(await read(c, values)).toEqual(before);
      expect(await count(c.table)).toBe(rows);
    });

    it("refuses an upsert on an existing key", async () => {
      const values = await fresh();
      const before = await read(c, values);
      const [column] = c.change;
      await expect(
        write("INSERT", c.table, { ...values, [column]: c.change[1] }, ` ON CONFLICT (${c.key.join(", ")}) DO UPDATE SET ${column} = excluded.${column}`),
      ).rejects.toThrow();
      expect(await read(c, values)).toEqual(before);
    });

    it("takes a plain append while a row holds rowid -1", async () => {
      // SQLite leaves NEW.rowid undefined in a BEFORE INSERT when the
      // insert omits it; a check on the rowid could then match a row that
      // holds -1 and refuse every ordinary append.
      const values = c.row(++n);
      await write("INSERT", c.table, { rowid: -1, ...values });
      expect((await read(c, values))!._rowid).toBe(-1);
      const next = await fresh();
      expect(await read(c, next)).not.toBeNull();
    });

    it("refuses INSERT OR IGNORE on an existing key rather than skipping it", async () => {
      const values = await fresh();
      const before = await read(c, values);
      await expect(write("INSERT OR IGNORE", c.table, values)).rejects.toThrow(c.message);
      expect(await read(c, values)).toEqual(before);
    });
  });
});

// @version v0.11.1
