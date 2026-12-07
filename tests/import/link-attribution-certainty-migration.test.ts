/**
 * Tests — migration 0143, attribution certainty on description links
 *
 * This suite applies migration 0143 to an in-memory SQLite holding
 * stand-in `description_places` and `description_entities` tables, each
 * with an existing row, and pins what the migration must do:
 *
 *   - both tables gain `attribution_certainty`, a nullable TEXT column
 *     with no default;
 *   - every existing row reads NULL in it, and nothing else changes;
 *   - the column takes NULL, `probable` and `possible`, and refuses any
 *     other value, including the empty string and the values of
 *     `relation_certainty`.
 *
 * Every value here is a test value.
 *
 * @version v0.11.0
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const migration = readFileSync(
  fileURLToPath(new URL("../../drizzle/0143_link_attribution_certainty.sql", import.meta.url)),
  "utf8",
);

const TABLES = ["description_places", "description_entities"] as const;

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(
    `CREATE TABLE description_places (
      id TEXT PRIMARY KEY NOT NULL, description_id TEXT NOT NULL, place_id TEXT NOT NULL,
      role TEXT NOT NULL, role_note TEXT, role_raw TEXT, created_at INTEGER NOT NULL
    )`,
  );
  db.exec(
    `CREATE TABLE description_entities (
      id TEXT PRIMARY KEY NOT NULL, description_id TEXT NOT NULL, entity_id TEXT NOT NULL,
      role TEXT NOT NULL, role_note TEXT, created_at INTEGER NOT NULL,
      relation_certainty TEXT CHECK (relation_certainty IS NULL OR relation_certainty IN ('doubtful','inferred','derived'))
    )`,
  );
  db.exec("INSERT INTO description_places VALUES ('dp-1', 'd-1', 'p-1', 'mentioned', 'Test note', NULL, 1000)");
  db.exec("INSERT INTO description_entities VALUES ('de-1', 'd-1', 'e-1', 'sender', NULL, 1000, 'doubtful')");
  return db;
}

describe("migration 0143: attribution certainty on links", () => {
  it("adds a nullable TEXT column with no default to both link tables", () => {
    const db = database();
    db.exec(migration);
    for (const table of TABLES) {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>;
      expect(cols.find((c) => c.name === "attribution_certainty")).toMatchObject({
        type: "TEXT",
        notnull: 0,
        dflt_value: null,
      });
    }
  });

  it("leaves existing rows NULL in the new column and unchanged otherwise", () => {
    const db = database();
    db.exec(migration);
    expect(db.prepare("SELECT * FROM description_places").all()).toEqual([
      { id: "dp-1", description_id: "d-1", place_id: "p-1", role: "mentioned", role_note: "Test note", role_raw: null, created_at: 1000, attribution_certainty: null },
    ]);
    expect(db.prepare("SELECT * FROM description_entities").all()).toEqual([
      { id: "de-1", description_id: "d-1", entity_id: "e-1", role: "sender", role_note: null, created_at: 1000, relation_certainty: "doubtful", attribution_certainty: null },
    ]);
  });

  it("takes probable and possible, and refuses any other value", () => {
    const db = database();
    db.exec(migration);
    for (const table of TABLES) {
      for (const value of ["probable", "possible"]) {
        db.prepare(`UPDATE ${table} SET attribution_certainty = ?`).run(value);
        expect((db.prepare(`SELECT attribution_certainty AS v FROM ${table}`).get() as { v: string }).v).toBe(value);
      }
      for (const value of ["", "certain", "doubtful", "Probable"]) {
        expect(() => db.prepare(`UPDATE ${table} SET attribution_certainty = ?`).run(value)).toThrow(/CHECK/);
      }
      db.prepare(`UPDATE ${table} SET attribution_certainty = NULL`).run();
      expect((db.prepare(`SELECT attribution_certainty AS v FROM ${table}`).get() as { v: unknown }).v).toBeNull();
    }
  });
});
