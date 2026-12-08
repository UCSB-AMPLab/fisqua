/**
 * Tests — migration 0146, the Dropbox root namespace of each copy
 *
 * This suite applies migration 0146 to an in-memory SQLite holding
 * stand-ins for `federations` (with the second copy's type, root and
 * namespace of migrations 0130 and 0144), `preservation_objects` and
 * `preservation_copies` (with the location index of migration 0141), and
 * pins what the migration must do:
 *
 *   - `preservation_copies` gains `root_namespace`, a nullable TEXT
 *     column with no default;
 *   - each existing Dropbox copy takes its federation's recorded
 *     namespace (NULL for the personal space), and every other copy, and
 *     a Dropbox copy of a federation whose second copy is no longer on
 *     Dropbox, reads NULL;
 *   - the location index is unique on the object, the location type,
 *     the locator and the namespace, so one path in two namespaces is
 *     two copies and one path twice in one namespace, the personal space
 *     included, is refused;
 *   - a namespace is refused on a copy that is not on Dropbox, and one
 *     that is not 1 to 20 digits.
 *
 * Every value here is a test value.
 *
 * @version v0.11.1
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const migration = readFileSync(
  fileURLToPath(new URL("../../drizzle/0146_preservation_copy_namespace.sql", import.meta.url)),
  "utf8",
);

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE federations (
    id TEXT PRIMARY KEY NOT NULL, preservation_second_copy_type TEXT, preservation_second_copy_root TEXT,
    preservation_second_copy_root_namespace TEXT)`);
  db.exec("CREATE TABLE preservation_objects (id TEXT PRIMARY KEY NOT NULL, federation_id TEXT NOT NULL)");
  db.exec(`CREATE TABLE preservation_copies (
    id TEXT PRIMARY KEY NOT NULL, object_id TEXT NOT NULL, location_type TEXT NOT NULL, locator TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'present')`);
  db.exec("CREATE UNIQUE INDEX preservation_copies_location_idx ON preservation_copies(object_id, location_type, locator)");
  db.exec(`INSERT INTO federations VALUES ('fed-team', 'dropbox', 'Team Root', '1234567890'), ('fed-personal', 'dropbox', 'Root', NULL),
    ('fed-nas', 'nas', 'Shelf', NULL)`);
  db.exec("INSERT INTO preservation_objects VALUES ('obj-team', 'fed-team'), ('obj-personal', 'fed-personal'), ('obj-nas', 'fed-nas')");
  db.exec(`INSERT INTO preservation_copies (id, object_id, location_type, locator) VALUES
    ('c-team-b2', 'obj-team', 'b2', 'bucket/co-ahr/a/'), ('c-team-dbx', 'obj-team', 'dropbox', 'Team Root/co-ahr/a/'),
    ('c-personal-dbx', 'obj-personal', 'dropbox', 'Root/co-ahr/b/'), ('c-nas-dbx', 'obj-nas', 'dropbox', 'Old/co-ahr/c/')`);
  return db;
}

describe("migration 0146: the Dropbox root namespace of each copy", () => {
  it("adds a nullable TEXT column with no default", () => {
    const db = database();
    db.exec(migration);
    const cols = db.prepare("PRAGMA table_info(preservation_copies)").all() as Array<Record<string, unknown>>;
    expect(cols.find((c) => c.name === "root_namespace")).toMatchObject({ type: "TEXT", notnull: 0, dflt_value: null });
  });

  it("gives each Dropbox copy its federation's recorded namespace, and every other copy none", () => {
    const db = database();
    db.exec(migration);
    expect(db.prepare("SELECT id, root_namespace FROM preservation_copies ORDER BY id").all()).toEqual([
      { id: "c-nas-dbx", root_namespace: null },
      { id: "c-personal-dbx", root_namespace: null },
      { id: "c-team-b2", root_namespace: null },
      { id: "c-team-dbx", root_namespace: "1234567890" },
    ]);
  });

  it("keeps one path in two namespaces apart, and refuses one path twice in one namespace", () => {
    const db = database();
    db.exec(migration);
    db.exec("INSERT INTO preservation_copies (id, object_id, location_type, locator, root_namespace) VALUES ('c-2', 'obj-team', 'dropbox', 'Team Root/co-ahr/a/', '42')");
    db.exec("INSERT INTO preservation_copies (id, object_id, location_type, locator, root_namespace) VALUES ('c-3', 'obj-team', 'dropbox', 'Team Root/co-ahr/a/', NULL)");
    expect(() => db.exec("INSERT INTO preservation_copies (id, object_id, location_type, locator, root_namespace) VALUES ('c-4', 'obj-team', 'dropbox', 'Team Root/co-ahr/a/', NULL)"))
      .toThrow(/UNIQUE/);
    expect(() => db.exec("INSERT INTO preservation_copies (id, object_id, location_type, locator, root_namespace) VALUES ('c-5', 'obj-team', 'dropbox', 'Team Root/co-ahr/a/', '42')"))
      .toThrow(/UNIQUE/);
  });

  it("refuses a namespace on a copy that is not on Dropbox, and one that is not 1 to 20 digits", () => {
    const db = database();
    db.exec(migration);
    expect(() => db.exec("UPDATE preservation_copies SET root_namespace = '42' WHERE id = 'c-team-b2'")).toThrow(/CHECK/);
    for (const bad of ["", "4x2", "123456789012345678901"]) {
      expect(() => db.prepare("UPDATE preservation_copies SET root_namespace = ? WHERE id = 'c-team-dbx'").run(bad)).toThrow(/CHECK/);
    }
  });
});

// @version v0.11.1
