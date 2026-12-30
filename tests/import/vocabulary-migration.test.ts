/**
 * Tests — vocabulary migration command
 *
 * This suite pins `migrateEntityFunctions` — the
 * one-off migration command that walks the entities JSON dump and
 * rewrites each entity's free-text `primaryFunction` field into a
 * controlled-vocabulary `vocabularyTermId` foreign key. The
 * mapping is driven by a `vocabulary-term-lookup.json` file the
 * migration consumes (built upstream by a Python clustering pass
 * on the Neogranadina entities dataset).
 *
 * The lookup supports three outcomes per source term:
 * direct mapping (`doctor` → term UUID), alias mapping
 * (`dr.` → same UUID — abbreviations and variant spellings
 * collapse to one canonical term), and explicit pass-through
 * (`gobernador y capitán general` → null, meaning "compound
 * function, leave as free text"). The cases here pin all three
 * outcomes plus the missing-key failure surfacing.
 *
 * Each remap writes an `update` changelog row of `primaryFunctionId`
 * from the term held to the new one, stamps `updated_by` and moves the
 * entity's version; a file run twice journals nothing the second time.
 * The file ends by recounting every function term of the federation
 * over all its entities, whichever workspace owns them. Only entities of
 * the migration's federation are remapped, and only to its terms; a
 * function only another federation's entities hold proposes no term;
 * the same file runs again, a newly proposed term included, and changes
 * nothing the second time; a proposed term takes the first spelling an
 * entity of the federation holds; and each proposed term's statement
 * stays within 500 entities and the statement byte budget, and a remap
 * statement past that budget stops the migration before any file is
 * written.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { migrateEntityFunctions, proposedTermInserts } from "../../scripts/commands/vocabulary-migration";
import { NEOGRANADINA_FEDERATION_ID as FED } from "../../app/lib/tenant";

const ACTOR = { userId: "u-migrator", actedAs: "platform-admin" as const };

describe("migrateEntityFunctions", () => {
  let tmpDir: string;
  let lookupPath: string;
  let entitiesPath: string;

  const termUuid1 = "aaaaaaaa-1111-4000-8000-000000000001";
  const termUuid2 = "aaaaaaaa-1111-4000-8000-000000000002";

  const lookupMap: Record<string, string | null> = {
    doctor: termUuid1,
    "dr.": termUuid1,
    alcalde: termUuid2,
    "gobernador y capitán general": null, // compound function
  };

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "vocab-mig-test-"));
    lookupPath = path.join(tmpDir, "vocabulary-term-lookup.json");
    entitiesPath = path.join(tmpDir, "entities.json");
    await fs.writeFile(lookupPath, JSON.stringify(lookupMap), "utf8");
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("matches entity primaryFunction to vocabulary term via lookup", async () => {
    const entities = [
      { id: "e-001", primary_function: "Doctor" },
      { id: "e-002", primary_function: "Alcalde" },
    ];
    await fs.writeFile(entitiesPath, JSON.stringify(entities), "utf8");

    const result = await migrateEntityFunctions(lookupPath, entitiesPath, tmpDir, ACTOR);

    expect(result.imported).toBe(2);
    expect(result.skipped).toBe(0);

    // Check SQL contains UPDATE statements with correct UUIDs
    const sqlFiles = result.sqlFiles.filter((f) => f.endsWith(".sql"));
    const sql = await fs.readFile(sqlFiles[0], "utf8");
    expect(sql).toContain(termUuid1); // Doctor
    expect(sql).toContain(termUuid2); // Alcalde
    expect(sql).toContain("UPDATE entities SET primary_function_id");
  });

  it("creates proposed vocabulary term for unmatched values", async () => {
    const entities = [
      { id: "e-003", primary_function: "Obispo" }, // not in lookup
    ];
    await fs.writeFile(entitiesPath, JSON.stringify(entities), "utf8");

    const result = await migrateEntityFunctions(lookupPath, entitiesPath, tmpDir, ACTOR);

    expect(result.imported).toBe(1); // 1 unmatched = still "imported" (linked)

    const sqlFiles = result.sqlFiles.filter((f) => f.endsWith(".sql"));
    const sql = await fs.readFile(sqlFiles[0], "utf8");
    expect(sql).toContain("INSERT INTO vocabulary_terms");
    expect(sql).toContain("'proposed'");
    expect(sql).toContain("Obispo");
    expect(sql).toContain("UPDATE entities SET primary_function_id");
  });

  it("skips entities with null primaryFunction", async () => {
    const entities = [
      { id: "e-004", primary_function: null },
      { id: "e-005", primary_function: "Doctor" },
    ];
    await fs.writeFile(entitiesPath, JSON.stringify(entities), "utf8");

    const result = await migrateEntityFunctions(lookupPath, entitiesPath, tmpDir, ACTOR);

    expect(result.total).toBe(2);
    expect(result.imported).toBe(1); // only Doctor
    expect(result.skipped).toBe(1); // null skipped
  });

  it("performs case-insensitive matching", async () => {
    const entities = [
      { id: "e-006", primary_function: "DOCTOR" },
      { id: "e-007", primary_function: "doctor" },
      { id: "e-008", primary_function: "Doctor" },
    ];
    await fs.writeFile(entitiesPath, JSON.stringify(entities), "utf8");

    const result = await migrateEntityFunctions(lookupPath, entitiesPath, tmpDir, ACTOR);

    expect(result.imported).toBe(3);

    const sqlFiles = result.sqlFiles.filter((f) => f.endsWith(".sql"));
    const sql = await fs.readFile(sqlFiles[0], "utf8");
    // All three should be pointed at the same term UUID
    const matches = sql.match(new RegExp(`UPDATE entities SET primary_function_id = '${termUuid1}'`, "g"));
    expect(matches).toHaveLength(3);
  });

  it("skips null-canonical compound entries from lookup", async () => {
    const entities = [
      { id: "e-009", primary_function: "Gobernador y Capitán General" },
    ];
    await fs.writeFile(entitiesPath, JSON.stringify(entities), "utf8");

    const result = await migrateEntityFunctions(lookupPath, entitiesPath, tmpDir, ACTOR);

    // Null-canonical entries are skipped, not linked
    expect(result.skipped).toBe(1);
    expect(result.imported).toBe(0);
  });

  it("deduplicates proposed terms for repeated unmatched values", async () => {
    const entities = [
      { id: "e-010", primary_function: "Virrey" },
      { id: "e-011", primary_function: "Virrey" },
      { id: "e-012", primary_function: "virrey" }, // same, different case
    ];
    await fs.writeFile(entitiesPath, JSON.stringify(entities), "utf8");

    const result = await migrateEntityFunctions(lookupPath, entitiesPath, tmpDir, ACTOR);

    expect(result.imported).toBe(3);

    const sqlFiles = result.sqlFiles.filter((f) => f.endsWith(".sql"));
    const sql = await fs.readFile(sqlFiles[0], "utf8");
    // Only one INSERT for the proposed term "Virrey"
    const insertMatches = sql.match(/INSERT INTO vocabulary_terms/g);
    expect(insertMatches).toHaveLength(1);
    // But three UPDATE statements
    const updateMatches = sql.match(/UPDATE entities SET primary_function_id/g);
    expect(updateMatches).toHaveLength(3);
  });

  it("journals each entity it remaps, stamps it and moves its version, and journals nothing more when run again", async () => {
    await fs.writeFile(entitiesPath, JSON.stringify([{ id: "e-010", primary_function: "Doctor" }, { id: "e-011", primary_function: "Alcalde" }]), "utf8");
    const result = await migrateEntityFunctions(lookupPath, entitiesPath, tmpDir, ACTOR);
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE entities (id TEXT PRIMARY KEY, federation_id TEXT, primary_function_id TEXT, updated_by TEXT, updated_at INTEGER NOT NULL);
      CREATE TABLE vocabulary_terms (id TEXT PRIMARY KEY, federation_id TEXT, canonical TEXT, category TEXT, status TEXT, entity_count INTEGER, notes TEXT, created_at INTEGER, updated_at INTEGER);
      CREATE TABLE changelog (id TEXT PRIMARY KEY, record_id TEXT NOT NULL, record_type TEXT NOT NULL, user_id TEXT NOT NULL, note TEXT,
        diff TEXT NOT NULL, run_id TEXT, kind TEXT NOT NULL, created_at INTEGER NOT NULL, acted_as TEXT, decision_id TEXT);
      INSERT INTO vocabulary_terms VALUES ('${termUuid1}', '${FED}', 'doctor', NULL, 'approved', 0, NULL, 1, 1), ('${termUuid2}', '${FED}', 'alcalde', NULL, 'approved', 0, NULL, 1, 1);
      INSERT INTO entities VALUES ('e-010', '${FED}', NULL, NULL, 5), ('e-011', '${FED}', '${termUuid1}', NULL, 5);`);
    const sql = (await Promise.all(result.sqlFiles.filter((f) => f.endsWith(".sql")).map((f) => fs.readFile(f, "utf8")))).join("\n");
    db.exec(sql);
    const rows = db.prepare("SELECT record_id, record_type, user_id, kind, acted_as, diff FROM changelog ORDER BY record_id").all() as Array<Record<string, unknown>>;
    expect(rows.map((r) => ({ ...r, diff: JSON.parse(String(r.diff)) }))).toEqual([
      { record_id: "e-010", record_type: "entity", user_id: "u-migrator", kind: "update", acted_as: "platform-admin", diff: { primaryFunctionId: { old: null, new: termUuid1 } } },
      { record_id: "e-011", record_type: "entity", user_id: "u-migrator", kind: "update", acted_as: "platform-admin", diff: { primaryFunctionId: { old: termUuid1, new: termUuid2 } } },
    ]);
    const stored = db.prepare("SELECT id, primary_function_id, updated_by, updated_at > 5 AS moved FROM entities ORDER BY id").all();
    expect(stored).toEqual([
      { id: "e-010", primary_function_id: termUuid1, updated_by: "u-migrator", moved: 1 },
      { id: "e-011", primary_function_id: termUuid2, updated_by: "u-migrator", moved: 1 },
    ]);
    db.exec(sql);
    expect((db.prepare("SELECT count(*) AS n FROM changelog").get() as { n: number }).n).toBe(2);
  });

  it("remaps no entity of another federation, and to no term of another federation", async () => {
    await fs.writeFile(entitiesPath, JSON.stringify([{ id: "e-030", primary_function: "Doctor" }, { id: "e-031", primary_function: "Alcalde" }]), "utf8");
    const result = await migrateEntityFunctions(lookupPath, entitiesPath, tmpDir, ACTOR);
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE entities (id TEXT PRIMARY KEY, federation_id TEXT, primary_function_id TEXT, updated_by TEXT, updated_at INTEGER NOT NULL);
      CREATE TABLE vocabulary_terms (id TEXT PRIMARY KEY, federation_id TEXT, canonical TEXT, category TEXT, status TEXT, entity_count INTEGER, notes TEXT, created_at INTEGER, updated_at INTEGER);
      CREATE TABLE changelog (id TEXT PRIMARY KEY, record_id TEXT NOT NULL, record_type TEXT NOT NULL, user_id TEXT NOT NULL, note TEXT,
        diff TEXT NOT NULL, run_id TEXT, kind TEXT NOT NULL, created_at INTEGER NOT NULL, acted_as TEXT, decision_id TEXT);
      INSERT INTO vocabulary_terms VALUES ('${termUuid1}', '${FED}', 'doctor', NULL, 'approved', 0, NULL, 1, 1), ('${termUuid2}', 'f-far', 'alcalde', NULL, 'approved', 0, NULL, 1, 1);
      INSERT INTO entities VALUES ('e-030', 'f-far', NULL, NULL, 5), ('e-031', '${FED}', NULL, NULL, 5);`);
    db.exec((await Promise.all(result.sqlFiles.filter((f) => f.endsWith(".sql")).map((f) => fs.readFile(f, "utf8")))).join("\n"));
    expect(db.prepare("SELECT id, primary_function_id AS t, updated_at AS u FROM entities ORDER BY id").all()).toEqual([
      { id: "e-030", t: null, u: 5 },
      { id: "e-031", t: null, u: 5 },
    ]);
    expect((db.prepare("SELECT count(*) AS n FROM changelog").get() as { n: number }).n).toBe(0);
  });

  const migrationDb = () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE entities (id TEXT PRIMARY KEY, federation_id TEXT, primary_function_id TEXT, updated_by TEXT, updated_at INTEGER NOT NULL);
      CREATE TABLE vocabulary_terms (id TEXT PRIMARY KEY, federation_id TEXT, canonical TEXT, category TEXT, status TEXT, entity_count INTEGER, notes TEXT, created_at INTEGER, updated_at INTEGER);
      CREATE TABLE changelog (id TEXT PRIMARY KEY, record_id TEXT NOT NULL, record_type TEXT NOT NULL, user_id TEXT NOT NULL, note TEXT,
        diff TEXT NOT NULL, run_id TEXT, kind TEXT NOT NULL, created_at INTEGER NOT NULL, acted_as TEXT, decision_id TEXT);
      INSERT INTO vocabulary_terms VALUES ('${termUuid1}', '${FED}', 'doctor', NULL, 'approved', 0, NULL, 1, 1);`);
    return db;
  };
  const fileOf = async (result: { sqlFiles: string[] }) => (await Promise.all(result.sqlFiles.filter((f) => f.endsWith(".sql")).map((f) => fs.readFile(f, "utf8")))).join("\n");
  const everything = (db: DatabaseSync) => JSON.stringify([
    db.prepare("SELECT id, canonical, status, entity_count FROM vocabulary_terms ORDER BY id").all(),
    db.prepare("SELECT id, primary_function_id, updated_at FROM entities ORDER BY id").all(),
    db.prepare("SELECT record_id, diff FROM changelog ORDER BY record_id").all(),
  ]);

  it("runs again, a newly proposed term included, and changes nothing the second time", async () => {
    await fs.writeFile(entitiesPath, JSON.stringify([{ id: "e-040", primary_function: "Obispo" }, { id: "e-041", primary_function: "Doctor" }]), "utf8");
    const sql = await fileOf(await migrateEntityFunctions(lookupPath, entitiesPath, tmpDir, ACTOR));
    const db = migrationDb();
    db.exec(`INSERT INTO entities VALUES ('e-040', '${FED}', NULL, NULL, 5), ('e-041', '${FED}', NULL, NULL, 5);`);
    db.exec(sql);
    const once = everything(db);
    expect((db.prepare("SELECT entity_count AS n FROM vocabulary_terms WHERE canonical = 'Obispo'").get() as { n: number }).n).toBe(1);
    db.exec(sql);
    expect(everything(db)).toBe(once);
  });

  it("proposes no term for a function only an entity of another federation holds", async () => {
    await fs.writeFile(entitiesPath, JSON.stringify([{ id: "e-050", primary_function: "Obispo" }, { id: "e-051", primary_function: "Cura párroco" }]), "utf8");
    const sql = await fileOf(await migrateEntityFunctions(lookupPath, entitiesPath, tmpDir, ACTOR));
    const db = migrationDb();
    db.exec(`INSERT INTO entities VALUES ('e-050', 'f-far', NULL, NULL, 5), ('e-051', '${FED}', NULL, NULL, 5);`);
    db.exec(sql);
    expect(db.prepare("SELECT canonical FROM vocabulary_terms ORDER BY canonical").all()).toEqual([{ canonical: "Cura párroco" }, { canonical: "doctor" }]);
  });

  it("names a proposed term with the first spelling an entity of the federation holds, not a foreign one", async () => {
    await fs.writeFile(entitiesPath, JSON.stringify([{ id: "e-060", primary_function: "D'OR" }, { id: "e-061", primary_function: "D'or" }]), "utf8");
    const sql = await fileOf(await migrateEntityFunctions(lookupPath, entitiesPath, tmpDir, ACTOR));
    const db = migrationDb();
    db.exec(`INSERT INTO entities VALUES ('e-060', 'f-far', NULL, NULL, 5), ('e-061', '${FED}', NULL, NULL, 5);`);
    db.exec(sql);
    expect(db.prepare("SELECT canonical, entity_count AS n FROM vocabulary_terms WHERE status = 'proposed'").all()).toEqual([{ canonical: "D'or", n: 1 }]);
  });

  it("keeps each proposed term's statement within the byte budget when entity ids are long", () => {
    const longId = (i: number) => `e-${String(i).padStart(4, "0")}-${"x".repeat(200)}`;
    const holders = Array.from({ length: 500 }, (_, i) => ({ entityId: longId(i), spelling: "Obispo" }));
    const statements = proposedTermInserts({ id: "t-long", holders }, FED, 1);
    expect(statements.length).toBeGreaterThan(1);
    for (const statement of statements) expect(Buffer.byteLength(statement, "utf8")).toBeLessThanOrEqual(95_000);
    const db = migrationDb();
    db.exec(`INSERT INTO entities VALUES ('${longId(0)}', 'f-far', NULL, NULL, 5), ('${longId(499)}', '${FED}', NULL, NULL, 5);`);
    db.exec(statements.join("\n"));
    db.exec(statements.join("\n"));
    expect(db.prepare("SELECT id, canonical FROM vocabulary_terms WHERE status = 'proposed'").all()).toEqual([{ id: "t-long", canonical: "Obispo" }]);
  });

  it("refuses, before writing any file, a remap of an entity whose id passes the byte budget", async () => {
    const out = path.join(tmpDir, "out");
    await fs.mkdir(out);
    await fs.writeFile(entitiesPath, JSON.stringify([{ id: "e-".padEnd(100_001, "x"), primary_function: "Doctor" }]), "utf8");
    await expect(migrateEntityFunctions(lookupPath, entitiesPath, out, ACTOR)).rejects.toThrow(/95000 bytes/);
    expect(await fs.readdir(out)).toEqual([]);
  });

  it("names no more than 500 entities in one proposed term's statement", () => {
    const holders = Array.from({ length: 1001 }, (_, i) => ({ entityId: `e-${i}`, spelling: "Obispo" }));
    expect(proposedTermInserts({ id: "t-many", holders }, FED, 1)).toHaveLength(3);
  });

  it("ends by recounting every function term of the federation over all its entities", async () => {
    await fs.writeFile(entitiesPath, JSON.stringify([{ id: "e-020", primary_function: "Doctor" }, { id: "e-021", primary_function: "Escribano real" }]), "utf8");
    const result = await migrateEntityFunctions(lookupPath, entitiesPath, tmpDir, ACTOR);
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE entities (id TEXT PRIMARY KEY, federation_id TEXT, tenant_id TEXT, primary_function_id TEXT, updated_by TEXT, updated_at INTEGER NOT NULL);
      CREATE TABLE changelog (id TEXT PRIMARY KEY, record_id TEXT NOT NULL, record_type TEXT NOT NULL, user_id TEXT NOT NULL, note TEXT,
        diff TEXT NOT NULL, run_id TEXT, kind TEXT NOT NULL, created_at INTEGER NOT NULL, acted_as TEXT, decision_id TEXT);
      CREATE TABLE vocabulary_terms (id TEXT PRIMARY KEY, federation_id TEXT, canonical TEXT, category TEXT, status TEXT, entity_count INTEGER, notes TEXT, created_at INTEGER, updated_at INTEGER);
      INSERT INTO vocabulary_terms VALUES ('${termUuid1}', '${FED}', 'doctor', NULL, 'approved', 7, NULL, 1, 1), ('${termUuid2}', '${FED}', 'alcalde', NULL, 'approved', 7, NULL, 1, 1);
      INSERT INTO entities VALUES ('e-020', '${FED}', 't-1', NULL, NULL, 5), ('e-021', '${FED}', 't-2', NULL, NULL, 5), ('e-022', '${FED}', 't-2', '${termUuid1}', NULL, 5);`);
    db.exec((await Promise.all(result.sqlFiles.filter((f) => f.endsWith(".sql")).map((f) => fs.readFile(f, "utf8")))).join("\n"));
    const counts = db.prepare("SELECT canonical, entity_count AS n FROM vocabulary_terms ORDER BY lower(canonical)").all();
    expect(counts).toEqual([
      { canonical: "alcalde", n: 0 },
      { canonical: "doctor", n: 2 },
      { canonical: "Escribano real", n: 1 },
    ]);
  });
});

// @version v0.12.0
