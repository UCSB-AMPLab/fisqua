/**
 * Tests — migration 0133 under D1
 *
 * This suite runs migration 0133, which makes a preservation unit's
 * identity its federation, workspace and reference code, under
 * workerd's D1. It builds the test mirror (`tests/helpers/db.ts`),
 * replaces the mirror's registry (the OCFL-shaped tables of migration
 * 0141) with the one migrations 0130 and 0132 create, records the
 * indexes on `preservation_units`, writes a unit, runs the real file,
 * and pins that:
 *
 *   - the file replaces the unique index on reference codes with one
 *     keyed on federation, workspace and reference code, and leaves the
 *     other indexes on `preservation_units` as they were;
 *   - the unit written before the file is kept;
 *   - a reference code may recur in another workspace of the federation,
 *     and a second unit with the same code in the same workspace is
 *     refused.
 *
 * Every value here is a test value.
 *
 * @version v0.11.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, SECOND_TEST_TENANT_ID } from "../helpers/db";
import { migrationStatements, runMigrationFile } from "../helpers/migration-file";

const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
const indexes = async () =>
  (
    await env.DB.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'preservation_units' ORDER BY name").all<{
      name: string;
      sql: string | null;
    }>()
  ).results.map((o) => ({ name: o.name, sql: (o.sql ?? "").replace(/IF NOT EXISTS /g, "").replace(/\s+/g, " ").trim() }));
const unit = (id: string, tenant: string, code: string) =>
  run(
    "INSERT INTO preservation_units (id, federation_id, tenant_id, reference_code, unit_kind, created_at, updated_at) VALUES (?, ?, ?, ?, 'tomo', 1, 1)",
    id, DEFAULT_TEST_FEDERATION_ID, tenant, code,
  );

describe("migration 0133 under D1", () => {
  let before: Awaited<ReturnType<typeof indexes>>;

  beforeAll(async () => {
    await applyMigrations();
    await cleanDatabase();
    // The registry as migrations 0130 and 0132 left it, and a unit written under it.
    for (const t of ["preservation_events_no_update", "preservation_events_no_delete", "preservation_events_no_replace"]) {
      await run(`DROP TRIGGER IF EXISTS ${t}`);
    }
    for (const t of ["preservation_events", "preservation_copies", "preservation_versions", "preservation_objects"]) {
      await run(`DROP TABLE IF EXISTS ${t}`);
    }
    for (const statement of migrationStatements("0130_preservation_registry.sql")) {
      if (!/^(ALTER TABLE federations|CREATE UNIQUE INDEX federations_)/.test(statement)) await env.DB.prepare(statement).run();
    }
    await runMigrationFile("0132_preservation_dump_indexes.sql");
    before = await indexes();
    await unit("u-before", DEFAULT_TEST_TENANT_ID, "MS 49");
    await runMigrationFile("0133_preservation_unit_per_workspace.sql");
  });

  it("rekeys the reference code index and leaves the other indexes as they were", async () => {
    const after = await indexes();
    expect(after.map((i) => i.name)).toEqual(before.map((i) => i.name));
    for (const i of after) {
      if (i.name === "preservation_units_reference_idx") {
        expect(i.sql).toMatch(/ON preservation_units\s*\(federation_id, tenant_id, reference_code\)/);
      } else {
        expect(i).toEqual(before.find((b) => b.name === i.name));
      }
    }
  });

  it("keeps the units written before it", async () => {
    expect(await env.DB.prepare("SELECT id FROM preservation_units WHERE id = 'u-before'").first()).toEqual({ id: "u-before" });
  });

  it("takes a reference code in another workspace and refuses it twice in one", async () => {
    await unit("u-other-workspace", SECOND_TEST_TENANT_ID, "MS 49");
    await expect(unit("u-same-workspace", DEFAULT_TEST_TENANT_ID, "MS 49")).rejects.toThrow(/UNIQUE constraint failed/);
  });
});

// @version v0.11.0
