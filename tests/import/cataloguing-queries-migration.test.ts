/**
 * Tests — migration 0131, cataloguing queries
 *
 * This suite builds `pending_decisions`, `changelog` (with its
 * append-only triggers) and `users` in the shape 0130 leaves them, with
 * a few rows, applies migration 0131 under Node's SQLite and pins what
 * it must do:
 *
 *   - it writes no row: every existing decision and journal row reads
 *     as before, with the new columns NULL;
 *   - a decision is filed by a person or by a label, never both;
 *   - `ruling_payload` takes JSON only;
 *   - `decision_assignments` allows one active assignment per decision,
 *     takes the five states only, and needs a note to decline and a
 *     time to answer;
 *   - `changelog.decision_id` takes any id, has an index, and the
 *     journal stays append-only.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const m0131 = readFileSync(fileURLToPath(new URL("../../drizzle/0131_cataloguing_queries.sql", import.meta.url)), "utf8");

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`PRAGMA foreign_keys = ON;
    CREATE TABLE users (id TEXT PRIMARY KEY);
    CREATE TABLE federations (id TEXT PRIMARY KEY);
    CREATE TABLE tenants (id TEXT PRIMARY KEY);
    CREATE TABLE pending_decisions (id TEXT PRIMARY KEY, federation_id TEXT NOT NULL REFERENCES federations(id) ON DELETE restrict,
      tenant_id TEXT REFERENCES tenants(id) ON DELETE restrict, kind TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}',
      source_module TEXT NOT NULL, source_ref TEXT, status TEXT NOT NULL DEFAULT 'open', ruling TEXT, ruling_note TEXT, result_id TEXT,
      ruled_by TEXT REFERENCES users(id) ON DELETE restrict, ruled_at INTEGER, created_at INTEGER NOT NULL,
      filed_by_user_id TEXT REFERENCES users(id));
    CREATE TABLE changelog (id TEXT PRIMARY KEY NOT NULL, record_id TEXT NOT NULL, record_type TEXT NOT NULL, user_id TEXT NOT NULL,
      note TEXT, diff TEXT NOT NULL, run_id TEXT, kind TEXT NOT NULL DEFAULT 'update', created_at INTEGER NOT NULL,
      acted_as TEXT CHECK (acted_as IS NULL OR acted_as IN ('platform-admin', 'lead-admin')));
    CREATE TRIGGER changelog_no_update BEFORE UPDATE ON changelog BEGIN SELECT RAISE(ABORT, 'changelog is append-only'); END;
    CREATE TRIGGER changelog_no_delete BEFORE DELETE ON changelog BEGIN SELECT RAISE(ABORT, 'changelog is immutable'); END;
    INSERT INTO users VALUES ('u-1'), ('u-2');
    INSERT INTO federations VALUES ('f-1');
    INSERT INTO tenants VALUES ('t-1');
    INSERT INTO pending_decisions (id, federation_id, tenant_id, kind, payload, source_module, status, created_at, filed_by_user_id) VALUES
      ('p-1', 'f-1', 't-1', 'authority-proposal', '{"heading":"X"}', 'import', 'open', 1, 'u-1'),
      ('p-2', 'f-1', NULL, 'duplicate-pair', '{}', 'duplicates', 'ruled', 2, NULL);
    INSERT INTO changelog (id, record_id, record_type, user_id, diff, created_at) VALUES ('c-1', 'd-1', 'description', 'u-1', '{}', 1);`);
  return db;
}

const all = (db: DatabaseSync, sql: string) => db.prepare(sql).all() as Array<Record<string, unknown>>;
const NEW_DECISION_COLUMNS = ["filed_by_label", "filed_via_user_id", "ruling_payload", "superseded_by", "ruling_group_id", "group_key", "answered_by"];

const insertDecision = (db: DatabaseSync, id: string, cols: Record<string, string | null>) => {
  const names = ["id", "federation_id", "kind", "source_module", "created_at", ...Object.keys(cols)];
  const values = [`'${id}'`, "'f-1'", "'reading'", "'cli'", "3", ...Object.values(cols).map((v) => (v === null ? "NULL" : `'${v}'`))];
  db.exec(`INSERT INTO pending_decisions (${names.join(", ")}) VALUES (${values.join(", ")})`);
};

const assign = (db: DatabaseSync, id: string, cols: Record<string, string | number | null> = {}) => {
  const base: Record<string, string | number | null> = { decision_id: "p-1", assigned_to: "u-2", assigned_by: "u-1", assigned_at: 5, ...cols };
  const values = Object.values(base).map((v) => (v === null ? "NULL" : typeof v === "number" ? String(v) : `'${v}'`));
  db.exec(`INSERT INTO decision_assignments (id, ${Object.keys(base).join(", ")}) VALUES ('${id}', ${values.join(", ")})`);
};

describe("migration 0131", () => {
  it("writes no row; existing decisions read the new columns NULL", () => {
    const db = database();
    const before = all(db, "SELECT * FROM pending_decisions ORDER BY id");
    const journal = all(db, "SELECT * FROM changelog ORDER BY id");
    db.exec(m0131);
    const after = all(db, "SELECT * FROM pending_decisions ORDER BY id");
    expect(after).toEqual(before.map((r) => ({ ...r, ...Object.fromEntries(NEW_DECISION_COLUMNS.map((c) => [c, null])) })));
    expect(all(db, "SELECT * FROM changelog ORDER BY id")).toEqual(journal.map((r) => ({ ...r, decision_id: null })));
    expect(all(db, "SELECT count(*) AS n FROM decision_assignments")).toEqual([{ n: 0 }]);
  });

  it("files a decision by a person or a label, never both", () => {
    const db = database();
    db.exec(m0131);
    insertDecision(db, "q-1", { filed_by_label: "Fisqua (bot)", filed_via_user_id: "u-1" });
    insertDecision(db, "q-2", { filed_by_user_id: "u-1" });
    insertDecision(db, "q-3", {});
    expect(() => insertDecision(db, "q-4", { filed_by_user_id: "u-1", filed_by_label: "Fisqua (bot)" })).toThrow(/CHECK constraint failed/);
    expect(() => db.exec("UPDATE pending_decisions SET filed_by_label = 'Fisqua (bot)' WHERE id = 'q-2'")).toThrow(/CHECK constraint failed/);
    expect(() => insertDecision(db, "q-5", { filed_via_user_id: "nobody" })).toThrow(/FOREIGN KEY/);
  });

  it("takes JSON only in ruling_payload", () => {
    const db = database();
    db.exec(m0131);
    insertDecision(db, "q-1", { ruling_payload: '{"text":"Porhábita [?]"}' });
    expect(() => insertDecision(db, "q-2", { ruling_payload: "not json" })).toThrow(/CHECK constraint failed/);
  });

  it("indexes group keys and ruling groups", () => {
    const db = database();
    db.exec(m0131);
    const indexes = all(db, "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'pending_decisions'").map((r) => r.name);
    expect(indexes).toEqual(expect.arrayContaining(["idx_pending_decisions_group_key", "idx_pending_decisions_ruling_group"]));
  });

  it("allows one active assignment per decision, and any number that have ended", () => {
    const db = database();
    db.exec(m0131);
    assign(db, "a-1");
    expect(() => assign(db, "a-2")).toThrow(/UNIQUE constraint failed/);
    db.exec("UPDATE decision_assignments SET state = 'withdrawn', ended_at = 6 WHERE id = 'a-1'");
    assign(db, "a-2");
    assign(db, "a-3", { state: "closed", ended_at: 7 });
    expect(all(db, "SELECT id, state, assignee_may_rule FROM decision_assignments ORDER BY id")).toEqual([
      { id: "a-1", state: "withdrawn", assignee_may_rule: 0 },
      { id: "a-2", state: "active", assignee_may_rule: 0 },
      { id: "a-3", state: "closed", assignee_may_rule: 0 },
    ]);
  });

  it("takes the five states only, a note to decline and a time to answer", () => {
    const db = database();
    db.exec(m0131);
    expect(() => assign(db, "a-1", { state: "pending" })).toThrow(/CHECK constraint failed/);
    expect(() => assign(db, "a-2", { state: "declined", ended_at: 6 })).toThrow(/CHECK constraint failed/);
    expect(() => assign(db, "a-3", { state: "answered", answer_payload: "{}" })).toThrow(/CHECK constraint failed/);
    expect(() => assign(db, "a-4", { assignee_may_rule: 2 })).toThrow(/CHECK constraint failed/);
    expect(() => assign(db, "a-5", { answer_payload: "not json" })).toThrow(/CHECK constraint failed/);
    assign(db, "a-6", { state: "declined", decline_note: "Not my area", ended_at: 6 });
    assign(db, "a-7", { state: "answered", answer_payload: "{}", answered_at: 6, assignee_may_rule: 1 });
  });

  it("keeps a decision with assignments from being deleted", () => {
    const db = database();
    db.exec(m0131);
    assign(db, "a-1");
    expect(() => db.exec("DELETE FROM pending_decisions WHERE id = 'p-1'")).toThrow(/FOREIGN KEY/);
  });

  it("gives the journal an indexed decision_id and leaves it append-only", () => {
    const db = database();
    db.exec(m0131);
    db.exec("INSERT INTO changelog (id, record_id, record_type, user_id, diff, created_at, decision_id) VALUES ('c-2', 'd-1', 'description', 'u-1', '{}', 2, 'no-such-decision')");
    expect(all(db, "SELECT decision_id FROM changelog WHERE id = 'c-2'")).toEqual([{ decision_id: "no-such-decision" }]);
    expect(all(db, "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'changelog_decision_idx'")).toHaveLength(1);
    expect(() => db.exec("UPDATE changelog SET decision_id = 'p-1' WHERE id = 'c-1'")).toThrow(/append-only/);
    expect(() => db.exec("DELETE FROM changelog WHERE id = 'c-1'")).toThrow(/immutable/);
  });
});

// @version v0.10.0
