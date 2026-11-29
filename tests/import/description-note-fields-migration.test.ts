/**
 * Tests — migration 0136, three note fields on descriptions
 *
 * This suite applies migration 0136 to an in-memory SQLite holding a
 * stand-in `descriptions` table with two existing rows, and pins what
 * the migration must do:
 *
 *   - `processing_info`, `publication_note` and `related_materials` are
 *     added, each a nullable TEXT column with no default;
 *   - every existing row reads NULL in all three, and nothing else in
 *     those rows changes;
 *   - a row inserted afterwards can carry text in each of them.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const migration = readFileSync(
  fileURLToPath(new URL("../../drizzle/0136_description_note_fields.sql", import.meta.url)),
  "utf8",
);

const NEW_COLUMNS = ["processing_info", "publication_note", "related_materials"] as const;

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(
    `CREATE TABLE descriptions (
      id TEXT PRIMARY KEY NOT NULL,
      reference_code TEXT NOT NULL,
      title TEXT NOT NULL,
      location_of_copies TEXT,
      finding_aids TEXT
    )`,
  );
  db.exec(
    `INSERT INTO descriptions (id, reference_code, title, location_of_copies, finding_aids)
     VALUES ('d-1', 'TEST-1', 'Test one', 'Test copies', NULL),
            ('d-2', 'TEST-2', 'Test two', NULL, 'Test finding aid')`,
  );
  return db;
}

function columns(db: DatabaseSync): Array<Record<string, unknown>> {
  return db.prepare("PRAGMA table_info(descriptions)").all() as Array<Record<string, unknown>>;
}

describe("migration 0136: descriptions note fields", () => {
  it("adds three nullable TEXT columns with no default", () => {
    const db = database();
    db.exec(migration);
    for (const name of NEW_COLUMNS) {
      expect(columns(db).find((c) => c.name === name)).toMatchObject({
        type: "TEXT",
        notnull: 0,
        dflt_value: null,
      });
    }
  });

  it("leaves existing rows NULL in the new columns and unchanged otherwise", () => {
    const db = database();
    db.exec(migration);
    expect(db.prepare("SELECT * FROM descriptions ORDER BY id").all()).toEqual([
      {
        id: "d-1",
        reference_code: "TEST-1",
        title: "Test one",
        location_of_copies: "Test copies",
        finding_aids: null,
        processing_info: null,
        publication_note: null,
        related_materials: null,
      },
      {
        id: "d-2",
        reference_code: "TEST-2",
        title: "Test two",
        location_of_copies: null,
        finding_aids: "Test finding aid",
        processing_info: null,
        publication_note: null,
        related_materials: null,
      },
    ]);
  });

  it("stores text in each new column", () => {
    const db = database();
    db.exec(migration);
    db.prepare(
      `INSERT INTO descriptions (id, reference_code, title, processing_info, publication_note, related_materials)
       VALUES ('d-3', 'TEST-3', 'Test three', 'Test processing', 'Test publication', 'Test related')`,
    ).run();
    expect(
      db
        .prepare("SELECT processing_info, publication_note, related_materials FROM descriptions WHERE id = 'd-3'")
        .get(),
    ).toEqual({
      processing_info: "Test processing",
      publication_note: "Test publication",
      related_materials: "Test related",
    });
  });
});
