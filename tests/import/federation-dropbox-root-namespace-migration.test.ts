/**
 * Tests — migration 0144, the Dropbox root namespace of a federation
 *
 * This suite applies migration 0144 to an in-memory SQLite holding a
 * stand-in `federations` table with an existing row, and pins what the
 * migration must do: `federations` gains
 * `preservation_second_copy_root_namespace`, a nullable TEXT column with
 * no default; the existing row reads NULL in it and nothing else
 * changes; and the column takes a namespace id.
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
  fileURLToPath(new URL("../../drizzle/0144_federation_dropbox_root_namespace.sql", import.meta.url)),
  "utf8",
);

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(
    `CREATE TABLE federations (
      id TEXT PRIMARY KEY NOT NULL, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      preservation_second_copy_type TEXT, preservation_second_copy_root TEXT
    )`,
  );
  db.exec("INSERT INTO federations VALUES ('fed-1', 'testfed', 'Test federation', 'dropbox', 'Test Root')");
  return db;
}

describe("migration 0144: the Dropbox root namespace", () => {
  it("adds a nullable TEXT column with no default, NULL on every existing row", () => {
    const db = database();
    db.exec(migration);
    const cols = db.prepare("PRAGMA table_info(federations)").all() as Array<Record<string, unknown>>;
    expect(cols.find((c) => c.name === "preservation_second_copy_root_namespace")).toMatchObject({
      type: "TEXT",
      notnull: 0,
      dflt_value: null,
    });
    expect(db.prepare("SELECT * FROM federations").all()).toEqual([
      {
        id: "fed-1", slug: "testfed", name: "Test federation",
        preservation_second_copy_type: "dropbox", preservation_second_copy_root: "Test Root",
        preservation_second_copy_root_namespace: null,
      },
    ]);
  });

  it("takes a namespace id", () => {
    const db = database();
    db.exec(migration);
    db.exec("UPDATE federations SET preservation_second_copy_root_namespace = '1234567890' WHERE id = 'fed-1'");
    expect(db.prepare("SELECT preservation_second_copy_root_namespace AS ns FROM federations").get()).toEqual({ ns: "1234567890" });
  });
});

// @version v0.11.0
