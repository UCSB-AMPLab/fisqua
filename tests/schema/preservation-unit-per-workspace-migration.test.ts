/**
 * Tests — migration 0133 under D1
 *
 * This suite runs migration 0133, which makes a preservation unit's
 * identity its federation, workspace and reference code, under
 * workerd's D1. It builds the test mirror (`tests/helpers/db.ts`),
 * records the mirror's indexes on `preservation_units`, puts back the
 * unique index migration 0130 created, writes a unit, runs the real
 * file, and pins that:
 *
 *   - the file leaves the indexes on `preservation_units` as the mirror
 *     creates them, so the mirror cannot drift from the file;
 *   - the unit written before the file is kept;
 *   - a reference code may recur in another workspace of the federation,
 *     and a second unit with the same code in the same workspace is
 *     refused.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, SECOND_TEST_TENANT_ID } from "../helpers/db";
import { runMigrationFile } from "../helpers/migration-file";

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
  let mirror: Awaited<ReturnType<typeof indexes>>;

  beforeAll(async () => {
    await applyMigrations();
    await cleanDatabase();
    mirror = await indexes();
    // The index as migration 0130 left it, and a unit written under it.
    await run("DROP INDEX IF EXISTS preservation_units_reference_idx");
    await run("CREATE UNIQUE INDEX preservation_units_reference_idx ON preservation_units(federation_id, reference_code)");
    await unit("u-before", DEFAULT_TEST_TENANT_ID, "MS 49");
    await runMigrationFile("0133_preservation_unit_per_workspace.sql");
  });

  it("leaves the indexes on preservation_units as the test mirror creates them", async () => {
    expect(await indexes()).toEqual(mirror);
    expect(mirror.find((i) => i.name === "preservation_units_reference_idx")?.sql).toMatch(
      /ON preservation_units\s*\(federation_id, tenant_id, reference_code\)/,
    );
  });

  it("keeps the units written before it", async () => {
    expect(await env.DB.prepare("SELECT id FROM preservation_units WHERE id = 'u-before'").first()).toEqual({ id: "u-before" });
  });

  it("takes a reference code in another workspace and refuses it twice in one", async () => {
    await unit("u-other-workspace", SECOND_TEST_TENANT_ID, "MS 49");
    await expect(unit("u-same-workspace", DEFAULT_TEST_TENANT_ID, "MS 49")).rejects.toThrow(/UNIQUE constraint failed/);
  });
});

// @version v0.10.0
