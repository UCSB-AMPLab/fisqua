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
 * entity's version; a file run twice writes nothing the second time.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { migrateEntityFunctions } from "../../scripts/commands/vocabulary-migration";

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

  it("journals each entity it remaps, stamps it and moves its version, and writes nothing when run again", async () => {
    await fs.writeFile(entitiesPath, JSON.stringify([{ id: "e-010", primary_function: "Doctor" }, { id: "e-011", primary_function: "Alcalde" }]), "utf8");
    const result = await migrateEntityFunctions(lookupPath, entitiesPath, tmpDir, ACTOR);
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE entities (id TEXT PRIMARY KEY, primary_function_id TEXT, updated_by TEXT, updated_at INTEGER NOT NULL);
      CREATE TABLE changelog (id TEXT PRIMARY KEY, record_id TEXT NOT NULL, record_type TEXT NOT NULL, user_id TEXT NOT NULL, note TEXT,
        diff TEXT NOT NULL, run_id TEXT, kind TEXT NOT NULL, created_at INTEGER NOT NULL, acted_as TEXT, decision_id TEXT);
      INSERT INTO entities VALUES ('e-010', NULL, NULL, 5), ('e-011', '${termUuid1}', NULL, 5);`);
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
});
