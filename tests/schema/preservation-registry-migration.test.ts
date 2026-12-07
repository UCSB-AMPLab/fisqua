/**
 * Tests — migration 0130 under D1
 *
 * This suite runs migration 0130, the bag-shaped preservation registry,
 * under workerd's D1, the engine production uses. It builds the test
 * mirror (`tests/helpers/db.ts`), records the mirror's `federations`
 * columns, removes the mirror's registry (the OCFL-shaped tables of
 * migration 0141, which replaces 0130's) and those columns, runs the real
 * file and then migration 0133, which replaces the units' unique index,
 * and migration 0144, whose `federations` column follows 0130's in the
 * mirror, and pins that:
 *
 *   - the file runs and creates the four tables, their indexes and
 *     triggers, and the `federations` columns as the mirror creates them
 *     (the mirror's tables are 0141's, which
 *     `preservation-ocfl-registry-migration.test.ts` checks);
 *   - `preservation_events` refuses every UPDATE and DELETE with the
 *     trigger's message, and an INSERT OR REPLACE on an existing id,
 *     which would otherwise replace the row without firing either
 *     trigger; an upsert stays refused; the table has no rowid, so an
 *     INSERT OR REPLACE naming an existing event's rowid cannot replace it;
 *   - each CHECK refuses a value outside its list;
 *   - a unit takes a second current captures bag, a federation refuses a
 *     second bag with the same identifier, a unit's reference code is
 *     unique within its workspace of the federation (and may recur in
 *     another workspace), and a copy's location is unique;
 *   - deleting a description clears the unit's link to it.
 *
 * Every value here is a test value.
 *
 * Migration 0132 adds the three indexes the registry dump pages through;
 * the suite runs it after 0130, as production runs the files.
 *
 * @version v0.11.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import {
  applyMigrations,
  cleanDatabase,
  DEFAULT_TEST_TENANT_ID,
  DEFAULT_TEST_FEDERATION_ID,
  SECOND_TEST_TENANT_ID,
} from "../helpers/db";
import { runMigrationFile } from "../helpers/migration-file";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";

type Column = { name: string; type: string; notnull: number; dflt_value: unknown; pk: number };

const TABLES = ["preservation_units", "preservation_bags", "preservation_copies", "preservation_events"] as const;
const FEDERATION_COLUMNS = [
  "preservation_enabled",
  "preservation_bucket",
  "preservation_endpoint",
  "preservation_second_copy_type",
  "preservation_second_copy_root",
  "preservation_secret_prefix",
  "preservation_policy",
] as const;
const FEDERATION_INDEXES = ["federations_preservation_bucket_idx", "federations_preservation_secret_prefix_idx"];

const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
const columns = async (table: string) =>
  (await env.DB.prepare(`PRAGMA table_info(${table})`).all<Column>()).results;
const objects = async () =>
  (
    await env.DB.prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE (tbl_name LIKE 'preservation_%' OR name LIKE 'federations_preservation_%') ORDER BY type, name",
    ).all<{ type: string; name: string; tbl_name: string; sql: string | null }>()
  ).results.map((o) => ({
    ...o,
    sql: (o.sql ?? "").replace(/IF NOT EXISTS /g, "").replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")").trim(),
  }));
const federationColumns = async () =>
  (await columns("federations")).filter((c) => (FEDERATION_COLUMNS as readonly string[]).includes(c.name));

const NOW = 1_800_000_000_000;
let n = 0;
const id = (p: string) => `${p}-${++n}`;

async function unit(overrides: Record<string, unknown> = {}) {
  const row = {
    id: id("unit"),
    federation_id: DEFAULT_TEST_FEDERATION_ID,
    tenant_id: DEFAULT_TEST_TENANT_ID,
    reference_code: id("co-test-ref"),
    unit_kind: "volume",
    description_id: null,
    ...overrides,
  };
  await run(
    "INSERT INTO preservation_units (id, federation_id, tenant_id, reference_code, unit_kind, description_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    row.id, row.federation_id, row.tenant_id, row.reference_code, row.unit_kind, row.description_id, NOW, NOW,
  );
  return row.id as string;
}

async function bag(overrides: Record<string, unknown> = {}) {
  const row = {
    id: id("bag"),
    federation_id: DEFAULT_TEST_FEDERATION_ID,
    unit_id: null,
    bag_identifier: id("co-test-bag"),
    stage: "captures",
    payload_layout: "captures",
    generation: null,
    state: "current",
    bag_info: null,
    ...overrides,
  };
  await run(
    "INSERT INTO preservation_bags (id, federation_id, unit_id, bag_identifier, stage, payload_layout, generation, state, bag_info, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    row.id, row.federation_id, row.unit_id, row.bag_identifier, row.stage, row.payload_layout, row.generation, row.state, row.bag_info, NOW, NOW,
  );
  return row.id as string;
}

async function copy(bagId: string, overrides: Record<string, unknown> = {}) {
  const row = {
    id: id("copy"),
    location_type: "b2",
    locator: id("zasqua-preservation/co-test/"),
    role: "canonical",
    object_lock: "none",
    state: "present",
    ...overrides,
  };
  await run(
    "INSERT INTO preservation_copies (id, bag_id, location_type, locator, role, object_lock, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    row.id, bagId, row.location_type, row.locator, row.role, row.object_lock, row.state, NOW, NOW,
  );
  return row.id as string;
}

async function event(overrides: Record<string, unknown> = {}) {
  const row = {
    id: id("event"),
    federation_id: DEFAULT_TEST_FEDERATION_ID,
    bag_id: "bag-gone",
    copy_id: null,
    kind: "fixity-check",
    result: "pass",
    method: "rclone-check",
    origin: "run",
    detail: null,
    ...overrides,
  };
  await run(
    "INSERT INTO preservation_events (id, federation_id, bag_id, copy_id, kind, result, method, origin, detail, actor, occurred_at, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'operator@example.test', ?, ?)",
    row.id, row.federation_id, row.bag_id, row.copy_id, row.kind, row.result, row.method, row.origin, row.detail, NOW, NOW,
  );
  return row.id as string;
}

describe("migration 0130 under D1", () => {
  let mirror: { federations: Column[] };

  beforeAll(async () => {
    await applyMigrations();
    await cleanDatabase();
    mirror = { federations: await federationColumns() };

    // Take the registry back out of the mirror, then run the real file.
    await run("DROP TRIGGER IF EXISTS preservation_events_no_update");
    await run("DROP TRIGGER IF EXISTS preservation_events_no_delete");
    await run("DROP TRIGGER IF EXISTS preservation_events_no_replace");
    for (const t of ["preservation_events", "preservation_copies", "preservation_versions", "preservation_objects", ...TABLES]) {
      await run(`DROP TABLE IF EXISTS ${t}`);
    }
    for (const i of FEDERATION_INDEXES) await run(`DROP INDEX IF EXISTS ${i}`);
    // 0144's namespace column follows 0130's in the mirror, so it is taken
    // out with them and added again by 0144's file.
    for (const c of [...FEDERATION_COLUMNS, "preservation_second_copy_root_namespace"]) {
      if ((await columns("federations")).some((col) => col.name === c)) {
        await run(`ALTER TABLE federations DROP COLUMN ${c}`);
      }
    }
    await runMigrationFile("0130_preservation_registry.sql");
    await runMigrationFile("0132_preservation_dump_indexes.sql");
    await runMigrationFile("0133_preservation_unit_per_workspace.sql");
    await runMigrationFile("0144_federation_dropbox_root_namespace.sql");
  });

  it("creates the four tables, and the federation columns as the test mirror does", async () => {
    for (const t of TABLES) {
      const cols = await columns(t);
      expect(cols.length, t).toBeGreaterThan(0);
    }
    const fed = await federationColumns();
    expect(fed.map((c) => c.name)).toEqual([...FEDERATION_COLUMNS]);
    expect(fed).toEqual(mirror.federations);
    const after = await objects();
    expect(after.map((o) => o.name)).toEqual(
      expect.arrayContaining([
        ...TABLES,
        ...FEDERATION_INDEXES,
        "preservation_units_reference_idx",
        "preservation_bags_identifier_idx",
        "preservation_copies_location_idx",
        "preservation_events_bag_idx",
        "preservation_events_copy_idx",
        "preservation_events_no_update",
        "preservation_events_no_delete",
        "preservation_events_no_replace",
      ]),
    );
  });

  it("turns preservation off on every existing federation", async () => {
    const rows = (await env.DB.prepare("SELECT preservation_enabled, preservation_policy FROM federations").all<{
      preservation_enabled: number;
      preservation_policy: string | null;
    }>()).results;
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r).toEqual({ preservation_enabled: 0, preservation_policy: null });
  });

  it("refuses an UPDATE or a DELETE on an event with the trigger's message", async () => {
    const e = await event();
    await expect(run("UPDATE preservation_events SET result = 'fail' WHERE id = ?", e)).rejects.toThrow(
      /preservation_events is append-only/,
    );
    await expect(run("DELETE FROM preservation_events WHERE id = ?", e)).rejects.toThrow(
      /preservation_events is immutable/,
    );
  });

  it("refuses INSERT OR REPLACE and an upsert on an existing event, leaving the row as it was", async () => {
    const e = await event();
    const before = await env.DB.prepare("SELECT * FROM preservation_events WHERE id = ?").bind(e).first();
    await expect(
      run(
        "INSERT OR REPLACE INTO preservation_events (id, federation_id, bag_id, kind, result, origin, occurred_at, recorded_at) VALUES (?, ?, 'bag-other', 'fixity-check', 'fail', 'run', 1, 1)",
        e, DEFAULT_TEST_FEDERATION_ID,
      ),
    ).rejects.toThrow(/preservation_events is append-only/);
    // Regression only: the UPDATE trigger already refuses an upsert's DO
    // UPDATE; the INSERT trigger stops it earlier with the same message.
    await expect(
      run(
        "INSERT INTO preservation_events (id, federation_id, bag_id, kind, result, origin, occurred_at, recorded_at) VALUES (?, ?, 'bag-other', 'fixity-check', 'fail', 'run', 1, 1) ON CONFLICT (id) DO UPDATE SET result = excluded.result",
        e, DEFAULT_TEST_FEDERATION_ID,
      ),
    ).rejects.toThrow(/preservation_events is append-only/);
    expect(await env.DB.prepare("SELECT * FROM preservation_events WHERE id = ?").bind(e).first()).toEqual(before);
  });

  it("refuses INSERT OR REPLACE that names an existing event's rowid with a new id", async () => {
    const e = await event();
    const before = await env.DB.prepare("SELECT * FROM preservation_events WHERE id = ?").bind(e).first();
    await expect(
      run(
        "INSERT OR REPLACE INTO preservation_events (rowid, id, federation_id, bag_id, kind, result, origin, occurred_at, recorded_at) VALUES ((SELECT rowid FROM preservation_events WHERE id = ?), 'event-by-rowid', ?, 'bag-other', 'fixity-check', 'fail', 'run', 1, 1)",
        e, DEFAULT_TEST_FEDERATION_ID,
      ),
    ).rejects.toThrow();
    expect(await env.DB.prepare("SELECT * FROM preservation_events WHERE id = ?").bind(e).first()).toEqual(before);
    expect(await env.DB.prepare("SELECT id FROM preservation_events WHERE id = 'event-by-rowid'").first()).toBeNull();
  });

  it("keeps preservation_events a WITHOUT ROWID table", async () => {
    const row = await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'preservation_events'").first<{ sql: string }>();
    expect(row!.sql).toMatch(/\)\s*WITHOUT ROWID\s*$/);
  });

  it("keeps an event whose bag is gone", async () => {
    const e = await event({ bag_id: "no-such-bag", copy_id: "no-such-copy" });
    const row = await env.DB.prepare("SELECT bag_id, copy_id FROM preservation_events WHERE id = ?").bind(e).first();
    expect(row).toEqual({ bag_id: "no-such-bag", copy_id: "no-such-copy" });
  });

  describe("CHECKs", () => {
    const CHECK = /CHECK constraint failed/;

    it.each([
      ["stage", { stage: "processed" }],
      ["payload_layout", { payload_layout: "flat" }],
      ["state", { state: "deleted" }],
      ["bag_info", { bag_info: "not json" }],
    ])("preservation_bags.%s", async (_column, overrides) => {
      await expect(bag(overrides)).rejects.toThrow(CHECK);
    });

    it.each([
      ["location_type", { location_type: "s3" }],
      ["role", { role: "working" }],
      ["object_lock", { object_lock: "governance" }],
      ["state", { state: "lost" }],
    ])("preservation_copies.%s", async (_column, overrides) => {
      const b = await bag();
      await expect(copy(b, overrides)).rejects.toThrow(CHECK);
    });

    it.each([
      ["kind", { kind: "ingest" }],
      ["result", { result: "ok" }],
      ["method", { method: "sha1" }],
      ["origin", { origin: "guessed" }],
      ["detail", { detail: "{not json" }],
    ])("preservation_events.%s", async (_column, overrides) => {
      await expect(event(overrides)).rejects.toThrow(CHECK);
    });

    it.each([
      ["preservation_scope", "UPDATE preservation_units SET preservation_scope = 2 WHERE id = ?"],
      ["publication_scope", "UPDATE preservation_units SET publication_scope = 2 WHERE id = ?"],
    ])("preservation_units.%s", async (_column, sql) => {
      const u = await unit();
      await expect(run(sql, u)).rejects.toThrow(CHECK);
    });

    it.each([
      ["preservation_enabled", "UPDATE federations SET preservation_enabled = 2 WHERE id = ?"],
      ["preservation_second_copy_type", "UPDATE federations SET preservation_second_copy_type = 'gdrive' WHERE id = ?"],
      ["preservation_policy", "UPDATE federations SET preservation_policy = '[1]' WHERE id = ?"],
    ])("federations.%s", async (_column, sql) => {
      await expect(run(sql, DEFAULT_TEST_FEDERATION_ID)).rejects.toThrow(CHECK);
    });

    it("takes every listed value, and NULL where a column is nullable", async () => {
      const u = await unit();
      for (const stage of ["captures", "publications", "document", "issues", "ocr"]) await bag({ unit_id: u, stage });
      for (const payload_layout of ["captures", "captures-by-pass", "base-corrections"]) await bag({ payload_layout });
      await bag({ state: "superseded", bag_info: '{"Source-Organization":"Test"}' });
      const b = await bag();
      for (const location_type of ["b2", "dropbox", "nas", "glacier", "ucsb-storage", "physical-media", "other"]) {
        await copy(b, { location_type });
      }
      for (const role of ["canonical", "offsite", "local", "offline"]) await copy(b, { role });
      await copy(b, { object_lock: "compliance" });
      for (const state of ["present", "missing", "decommissioned"]) await copy(b, { state });
      for (const kind of ["registered", "bag-created", "copy-added", "fixity-check", "transfer", "superseded", "decommissioned"]) {
        await event({ kind, result: null, method: null });
      }
      for (const result of ["pass", "fail", "partial"]) await event({ result });
      for (const method of ["bagit-full", "manifest-compare", "payload-oxum", "rclone-check", "md5-crosscheck"]) await event({ method });
      await event({ origin: "imported", detail: '{"note":"x"}' });
      for (const t of ["dropbox", "b2", "nas", "other"]) {
        await run("UPDATE federations SET preservation_second_copy_type = ? WHERE id = ?", t, DEFAULT_TEST_FEDERATION_ID);
      }
      await run("UPDATE federations SET preservation_second_copy_type = NULL, preservation_policy = '{}' WHERE id = ?", DEFAULT_TEST_FEDERATION_ID);
      await run("UPDATE federations SET preservation_policy = NULL WHERE id = ?", DEFAULT_TEST_FEDERATION_ID);
    });
  });

  describe("uniqueness", () => {
    it("takes a second current captures bag for the same unit", async () => {
      const u = await unit();
      await bag({ unit_id: u, bag_identifier: "co-test-t001-captures" });
      await bag({ unit_id: u, bag_identifier: "co-test-t001-captures-2022-24", generation: "2022-24" });
      const rows = await env.DB.prepare(
        "SELECT COUNT(*) AS c FROM preservation_bags WHERE unit_id = ? AND stage = 'captures' AND state = 'current'",
      ).bind(u).first<{ c: number }>();
      expect(rows?.c).toBe(2);
    });

    it("refuses a second bag with the same identifier in one federation", async () => {
      await bag({ bag_identifier: "co-test-dup-captures" });
      await expect(bag({ bag_identifier: "co-test-dup-captures" })).rejects.toThrow(/UNIQUE constraint failed/);
    });

    it("refuses a second unit with the same reference code in one workspace, and takes it in another", async () => {
      await unit({ reference_code: "co-test-same" });
      await expect(unit({ reference_code: "co-test-same" })).rejects.toThrow(/UNIQUE constraint failed/);
      await unit({ reference_code: "co-test-same", tenant_id: SECOND_TEST_TENANT_ID });
    });

    it("refuses a second copy of a bag at the same location", async () => {
      const b = await bag();
      await copy(b, { locator: "zasqua-preservation/co-test/x/" });
      await expect(copy(b, { locator: "zasqua-preservation/co-test/x/" })).rejects.toThrow(/UNIQUE constraint failed/);
      await copy(b, { location_type: "dropbox", locator: "zasqua-preservation/co-test/x/" });
    });

    it("refuses a preservation bucket another federation records", async () => {
      await run("UPDATE federations SET preservation_bucket = 'test-preservation' WHERE id = ?", DEFAULT_TEST_FEDERATION_ID);
      const other = await env.DB.prepare("SELECT id FROM federations WHERE id <> ? LIMIT 1").bind(DEFAULT_TEST_FEDERATION_ID).first<{ id: string }>();
      await expect(
        run("UPDATE federations SET preservation_bucket = 'test-preservation' WHERE id = ?", other!.id),
      ).rejects.toThrow(/UNIQUE constraint failed/);
      await run("UPDATE federations SET preservation_bucket = NULL WHERE id = ?", DEFAULT_TEST_FEDERATION_ID);
    });
  });

  it("clears a unit's description when the description is deleted", async () => {
    const repo = await createTestRepository({ tenantId: DEFAULT_TEST_TENANT_ID, code: "repo-0130" });
    const d = await createTestDescription({ tenantId: DEFAULT_TEST_TENANT_ID, repositoryId: repo.id });
    const u = await unit({ description_id: d.id });
    await run("DELETE FROM descriptions WHERE id = ?", d.id);
    const row = await env.DB.prepare("SELECT description_id FROM preservation_units WHERE id = ?").bind(u).first();
    expect(row).toEqual({ description_id: null });
  });
});

// @version v0.11.0
