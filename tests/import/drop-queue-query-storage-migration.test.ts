/**
 * Tests — migration 0135, the decisions queue without query storage
 *
 * This suite applies every file in `drizzle/` in order under Node's
 * SQLite, up to and including 0133, with foreign keys enforced. It then
 * seeds the decisions queue as it stands before 0135: an authority
 * proposal with a comment on it, a notification row and an outside
 * authority link that name it, and a duplicate pair. It applies
 * migration 0135 and pins what the migration must do:
 *
 *   - `decision_assignments` and its indexes are gone;
 *   - the seven columns 0131 added to `pending_decisions` are gone,
 *     with their two indexes, and the table reads column for column as
 *     it did before 0131: the columns of 0069 and `filed_by_user_id`
 *     of 0071;
 *   - every decision reads as before, the columns dropped aside, and
 *     the comment, the notification row and the link that name a
 *     decision still name it; `PRAGMA foreign_key_check` finds nothing;
 *   - the queue's other indexes and the two duplicate-recheck triggers
 *     of 0129 remain and still fire;
 *   - `changelog.decision_id` and its index remain;
 *   - a decision with a comment still cannot be deleted (RESTRICT).
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const DIR = fileURLToPath(new URL("../../drizzle/", import.meta.url));
const FILES = readdirSync(DIR).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
const M0135 = "0135_drop_queue_query_storage.sql";
const read = (f: string) => readFileSync(`${DIR}${f}`, "utf8");

const DROPPED = ["filed_by_label", "filed_via_user_id", "ruling_payload", "superseded_by", "ruling_group_id", "group_key", "answered_by"];
const BEFORE_0131 = [
  "id", "federation_id", "tenant_id", "kind", "payload", "source_module", "source_ref", "status", "ruling", "ruling_note",
  "result_id", "ruled_by", "ruled_at", "created_at", "filed_by_user_id",
];

type Row = Record<string, unknown>;
const all = (db: DatabaseSync, sql: string) => db.prepare(sql).all() as Row[];
const names = (db: DatabaseSync, sql: string) => all(db, sql).map((r) => r.name as string);

function beforeMigration(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const f of FILES.filter((f) => f < "0135")) db.exec(read(f));
  db.exec(`
    INSERT INTO tenants (id, slug, name, descriptive_standard, created_at, updated_at) VALUES ('t-1', 'alpha', 'Alpha', 'isadg', 1, 1);
    INSERT INTO federations (id, slug, name, lead_tenant_id, created_at) VALUES ('f-1', 'fed', 'Fed', 't-1', 1);
    INSERT INTO users (id, tenant_id, email, created_at, updated_at) VALUES ('u-1', 't-1', 'u-1@example.test', 1, 1),
      ('u-2', 't-1', 'u-2@example.test', 1, 1);
    INSERT INTO pending_decisions (id, federation_id, tenant_id, kind, payload, source_module, source_ref, status, ruling,
        ruling_note, result_id, ruled_by, ruled_at, created_at, filed_by_user_id)
      VALUES ('p-1', 'f-1', 't-1', 'authority-proposal', '{"heading":"X"}', 'import', 'run-1', 'ruled', 'accepted', 'Fine', 'e-1',
        'u-2', 3, 1, 'u-1'),
      ('p-2', 'f-1', NULL, 'duplicate-pair', '{"pair":["e-1","e-2"]}', 'duplicates', 'e-1|e-2', 'ruled', 'kept_both', NULL, NULL,
        'u-2', 4, 2, NULL),
      ('p-3', 'f-1', 't-1', 'authority-proposal', '{}', 'import', NULL, 'open', NULL, NULL, NULL, NULL, NULL, 5, NULL);
    INSERT INTO comments (id, tenant_id, decision_id, author_id, author_role, text, created_at, updated_at)
      VALUES ('c-1', 't-1', 'p-1', 'u-1', 'admin', 'See the image', 6, 6);
    INSERT INTO notification_outbox (id, user_id, kind, decision_id, actor_user_id, created_at)
      VALUES ('o-1', 'u-1', 'decision_ruled', 'p-1', 'u-2', 7);
    INSERT INTO external_authority_links (id, federation_id, record_type, record_id, scheme, external_id, matched_label, matched_by,
        decision_id, created_at, updated_at)
      VALUES ('l-1', 'f-1', 'entity', 'e-1', 'wikidata', 'Q1', 'X', 'hand-picked', 'p-1', 8, 8);
  `);
  return db;
}

function migrated(): { db: DatabaseSync; before: Row[]; recheck: Row[] } {
  const db = beforeMigration();
  const before = all(db, "SELECT * FROM pending_decisions ORDER BY id");
  const recheck = all(db, "SELECT entity_id, description_id FROM duplicate_recheck ORDER BY entity_id");
  db.exec(read(M0135));
  return { db, before, recheck };
}

describe("migration 0135", () => {
  it("is the next file after the ones it follows", () => {
    expect(FILES).toContain(M0135);
  });

  it("drops decision_assignments and its indexes", () => {
    const { db } = migrated();
    expect(names(db, "SELECT name FROM sqlite_master WHERE name = 'decision_assignments' OR tbl_name = 'decision_assignments'")).toEqual([]);
  });

  it("leaves pending_decisions with the columns it had before 0131, and only its own indexes and triggers", () => {
    const { db } = migrated();
    expect(names(db, "SELECT name FROM pragma_table_info('pending_decisions') ORDER BY cid")).toEqual(BEFORE_0131);
    expect(names(db, "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'pending_decisions' AND sql IS NOT NULL ORDER BY name"))
      .toEqual(["idx_pending_decisions_pair_key", "idx_pending_decisions_queue"]);
    expect(names(db, "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'pending_decisions' ORDER BY name"))
      .toEqual(["pending_decisions_duplicate_recheck_insert", "pending_decisions_duplicate_recheck_update"]);
    const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'pending_decisions'").get() as Row).sql as string;
    for (const c of DROPPED) expect(sql).not.toContain(c);
  });

  it("keeps every decision, and every row that names one, with the references whole", () => {
    const { db, before } = migrated();
    const kept = before.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !DROPPED.includes(k))));
    expect(all(db, "SELECT * FROM pending_decisions ORDER BY id")).toEqual(kept);
    expect(all(db, "SELECT id, decision_id FROM comments")).toEqual([{ id: "c-1", decision_id: "p-1" }]);
    expect(all(db, "SELECT id, decision_id FROM notification_outbox")).toEqual([{ id: "o-1", decision_id: "p-1" }]);
    expect(all(db, "SELECT id, decision_id FROM external_authority_links")).toEqual([{ id: "l-1", decision_id: "p-1" }]);
    expect(all(db, "PRAGMA foreign_key_check")).toEqual([]);
    expect(all(db, "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
  });

  it("still refuses to delete a decision that a comment names", () => {
    const { db } = migrated();
    expect(() => db.exec("DELETE FROM pending_decisions WHERE id = 'p-1'")).toThrow(/FOREIGN KEY/);
    db.exec("DELETE FROM pending_decisions WHERE id = 'p-3'");
  });

  it("keeps the duplicate-recheck triggers firing and the pair key unique", () => {
    const { db, recheck } = migrated();
    expect(recheck.length).toBeGreaterThan(0);
    db.exec("DELETE FROM duplicate_recheck");
    db.exec("UPDATE pending_decisions SET status = 'ruled' WHERE id = 'p-2'");
    expect(all(db, "SELECT entity_id FROM duplicate_recheck ORDER BY entity_id")).toEqual([{ entity_id: "e-1" }, { entity_id: "e-2" }]);
    expect(() => db.exec(`INSERT INTO pending_decisions (id, federation_id, kind, source_module, source_ref, created_at)
      VALUES ('p-4', 'f-1', 'duplicate-pair', 'duplicates', 'e-1|e-2', 9)`)).toThrow(/UNIQUE/);
  });

  it("keeps changelog.decision_id and its index", () => {
    const { db } = migrated();
    expect(names(db, "SELECT name FROM pragma_table_info('changelog')")).toContain("decision_id");
    expect(names(db, "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'changelog_decision_idx'")).toEqual(["changelog_decision_idx"]);
  });
});

// @version v0.10.0
