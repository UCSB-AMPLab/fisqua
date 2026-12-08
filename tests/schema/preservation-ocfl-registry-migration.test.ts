/**
 * Tests — migration 0141 under D1
 *
 * This suite runs migration 0141, which replaces the bag-shaped
 * preservation registry of migrations 0130 and 0133 with one shaped by
 * OCFL objects and versions, under workerd's D1. It builds the test
 * mirror (`tests/helpers/db.ts`), records the mirror's shape of the
 * registry, takes the registry out, runs 0130 (its registry statements;
 * the `federations` columns are already in the mirror), 0132 and 0133,
 * writes throwaway rows into the old tables as staging holds them (one
 * unit, twelve bags, one superseding another, with copies and events),
 * sets the federation's preservation columns, runs 0141 as one batch, as
 * `wrangler d1 migrations apply` applies a file, and pins that:
 *
 *   - the old four tables are gone and the new four are empty, with their
 *     columns, indexes and triggers as the mirror creates them, so the
 *     mirror the other suites use cannot drift from the file;
 *   - the federation's preservation columns, their values and their
 *     indexes survive;
 *   - `preservation_events` refuses every UPDATE and DELETE, and an
 *     INSERT, INSERT OR REPLACE or upsert that reuses an id, and is
 *     WITHOUT ROWID;
 *   - every key within the registry carries the workspace: a version, a
 *     copy or an event of another workspace's object is refused, as is
 *     an event of another federation, an event naming another object's
 *     copy or a version the object does not have, a copy that saw a
 *     version the object does not have, and a version from another
 *     workspace's delivery;
 *   - an OCFL id is unique in its federation, a reference code and a
 *     description in their workspace, a version number in its object and
 *     a copy's location in its object;
 *   - each copy keeps its latest full fixity check in four nullable
 *     columns, all set or all NULL, with the index the preservation
 *     pages read copies by;
 *   - each CHECK refuses a value outside its list.
 *
 * Migration 0146, which adds each copy's Dropbox namespace and counts it
 * in the location index, runs after 0141, since the mirror holds it.
 *
 * Every value here is a test value.
 *
 * @version v0.11.1
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import {
  applyMigrations,
  cleanDatabase,
  DEFAULT_TEST_FEDERATION_ID,
  DEFAULT_TEST_TENANT_ID,
  SECOND_TEST_FEDERATION_ID,
  SECOND_TEST_TENANT_ID,
} from "../helpers/db";
import { migrationBatch, migrationStatements, runMigrationFile } from "../helpers/migration-file";
import { insertRow } from "../helpers/media-pipeline";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";

type Column = { name: string; type: string; notnull: number; dflt_value: unknown; pk: number };

const MIGRATION = "0141_preservation_ocfl_registry.sql";
const OLD_TABLES = ["preservation_units", "preservation_bags", "preservation_copies", "preservation_events"];
const NEW_TABLES = ["preservation_objects", "preservation_versions", "preservation_copies", "preservation_events"];
const TRIGGERS = ["preservation_events_no_update", "preservation_events_no_delete", "preservation_events_no_replace"];
const FEDERATION_COLUMNS = [
  "preservation_enabled",
  "preservation_bucket",
  "preservation_endpoint",
  "preservation_second_copy_type",
  "preservation_second_copy_root",
  "preservation_secret_prefix",
  "preservation_policy",
];
const FEDERATION_INDEXES = ["federations_preservation_bucket_idx", "federations_preservation_secret_prefix_idx"];
const HEX = "ab".repeat(32);
const NOW = 1_800_000_000_000;

const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
const columns = async (table: string) => (await env.DB.prepare(`PRAGMA table_info(${table})`).all<Column>()).results;
const foreignKeys = async (table: string) =>
  (await env.DB.prepare(`PRAGMA foreign_key_list(${table})`).all<Record<string, unknown>>()).results;
const objects = async () =>
  (
    await env.DB.prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE (tbl_name LIKE 'preservation_%' OR name LIKE 'federations_preservation_%') ORDER BY type, name",
    ).all<{ type: string; name: string; tbl_name: string; sql: string | null }>()
  ).results.map((o) => ({
    ...o,
    sql: (o.sql ?? "").replace(/IF NOT EXISTS /g, "").replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")").trim(),
  }));
const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS c FROM ${table}`).first<{ c: number }>())!.c;
const federationRow = () =>
  env.DB.prepare(`SELECT ${FEDERATION_COLUMNS.join(", ")} FROM federations WHERE id = ?`).bind(DEFAULT_TEST_FEDERATION_ID).first();

let n = 0;
const id = (p: string) => `${p}-${++n}`;

async function object(overrides: Record<string, unknown> = {}) {
  const code = id("co-test-t");
  const row = {
    id: id("object"),
    federation_id: DEFAULT_TEST_FEDERATION_ID,
    tenant_id: DEFAULT_TEST_TENANT_ID,
    ocfl_id: `co-test/${code}`,
    reference_code: code,
    description_id: null,
    unit_kind: "tomo",
    head_version: 1,
    digest_algorithm: "sha256",
    inventory_sha256: HEX,
    state: "active",
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
  await insertRow("preservation_objects", row);
  return row;
}

async function version(o: { id: string; tenant_id: string }, overrides: Record<string, unknown> = {}) {
  const row = {
    tenant_id: o.tenant_id,
    object_id: o.id,
    number: 1,
    created: "2026-11-28T12:00:00Z",
    message: "Capture delivery",
    user_name: null,
    user_address: null,
    file_count: 2,
    byte_count: 2048,
    delivery_id: null,
    inventory_sha256: HEX,
    recorded_at: NOW,
    ...overrides,
  };
  await insertRow("preservation_versions", row);
  return row;
}

async function copy(o: { id: string; tenant_id: string }, overrides: Record<string, unknown> = {}) {
  const row = {
    id: id("copy"),
    tenant_id: o.tenant_id,
    object_id: o.id,
    location_type: "b2",
    locator: id("neogranadina-preservation-staging/co-test/"),
    role: "canonical",
    object_lock: "none",
    state: "present",
    head_version_seen: null,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
  await insertRow("preservation_copies", row);
  return row;
}

async function event(o: { id: string; tenant_id: string; federation_id: string }, overrides: Record<string, unknown> = {}) {
  const row = {
    id: id("event"),
    federation_id: o.federation_id,
    tenant_id: o.tenant_id,
    object_id: o.id,
    version: null,
    copy_id: null,
    kind: "version-added",
    result: null,
    method: null,
    origin: "run",
    source: null,
    detail: null,
    actor: "operator@example.test",
    occurred_at: NOW,
    recorded_at: NOW,
    ...overrides,
  };
  await insertRow("preservation_events", row);
  return row;
}

async function delivery(tenantId: string) {
  const deliveryId = crypto.randomUUID();
  const seq = Number(
    (await env.DB.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM capture_deliveries WHERE tenant_id = ?").bind(tenantId).first<{ n: number }>())?.n ?? 1,
  );
  await insertRow("capture_deliveries", {
    tenant_id: tenantId,
    id: deliveryId,
    route: "file",
    scanner_id: null,
    reference_code: "co-test-delivery",
    pipeline_volume_id: null,
    body_sha256: HEX,
    state: "received",
    answer_status: 200,
    answer_body: "{}",
    records: "[]",
    openings: 2,
    received_at: NOW,
    seq,
  });
  return deliveryId;
}

/** Rows like staging's: one unit, twelve bags (the last superseding the first), a copy and an event on each. */
async function oldRows() {
  await run(
    "INSERT INTO preservation_units (id, federation_id, tenant_id, reference_code, unit_kind, created_at, updated_at) VALUES ('u-old', ?, ?, 'co-test-t001', 'tomo', 1, 1)",
    DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID,
  );
  for (let i = 1; i <= 12; i++) {
    const supersedes = i === 12 ? "b-old-1" : null;
    await run(
      "INSERT INTO preservation_bags (id, federation_id, unit_id, bag_identifier, stage, payload_layout, supersedes_bag_id, state, created_at, updated_at) VALUES (?, ?, 'u-old', ?, 'captures', 'captures', ?, ?, 1, 1)",
      `b-old-${i}`, DEFAULT_TEST_FEDERATION_ID, `co-test-t001-captures-${i}`, supersedes, i === 1 ? "superseded" : "current",
    );
    await run(
      "INSERT INTO preservation_copies (id, bag_id, location_type, locator, role, created_at, updated_at) VALUES (?, ?, 'b2', ?, 'canonical', 1, 1)",
      `c-old-${i}`, `b-old-${i}`, `zasqua-preservation/co-test/co-test-t001-captures-${i}/`,
    );
    await run(
      "INSERT INTO preservation_events (id, federation_id, bag_id, copy_id, kind, result, method, origin, source, occurred_at, recorded_at) VALUES (?, ?, ?, ?, 'fixity-check', 'pass', 'rclone-check', 'imported', 'test record', 1, 1)",
      `e-old-${i}`, DEFAULT_TEST_FEDERATION_ID, `b-old-${i}`, `c-old-${i}`,
    );
  }
}

describe("migration 0141 under D1", () => {
  let mirror: { tables: Record<string, Column[]>; objects: Awaited<ReturnType<typeof objects>> };
  let federationBefore: unknown;

  beforeAll(async () => {
    await applyMigrations();
    await cleanDatabase();
    const tables: Record<string, Column[]> = {};
    for (const t of NEW_TABLES) tables[t] = await columns(t);
    mirror = { tables, objects: await objects() };

    // Take the mirror's registry out and build the old one from its files.
    for (const t of TRIGGERS) await run(`DROP TRIGGER IF EXISTS ${t}`);
    for (const t of ["preservation_events", "preservation_copies", "preservation_versions", "preservation_objects", ...OLD_TABLES]) {
      await run(`DROP TABLE IF EXISTS ${t}`);
    }
    for (const statement of migrationStatements("0130_preservation_registry.sql")) {
      if (!/^(ALTER TABLE federations|CREATE UNIQUE INDEX federations_)/.test(statement)) await env.DB.prepare(statement).run();
    }
    await runMigrationFile("0132_preservation_dump_indexes.sql");
    await runMigrationFile("0133_preservation_unit_per_workspace.sql");
    await oldRows();
    await run(
      "UPDATE federations SET preservation_enabled = 1, preservation_bucket = 'test-preservation', preservation_endpoint = 'https://s3.example.test', preservation_second_copy_type = 'dropbox', preservation_second_copy_root = '/Test Preservación', preservation_secret_prefix = 'PRESERVATION_TEST', preservation_policy = '{\"minCopies\":2}' WHERE id = ?",
      DEFAULT_TEST_FEDERATION_ID,
    );
    federationBefore = await federationRow();

    await env.DB.batch(migrationBatch(MIGRATION));
    // 0146 adds each copy's Dropbox namespace, which the mirror holds.
    await env.DB.batch(migrationBatch("0146_preservation_copy_namespace.sql"));
  });

  it("removes the old tables, leaves the new ones empty, and matches the test mirror", async () => {
    const names = (await objects()).map((o) => o.name);
    expect(names).not.toContain("preservation_units");
    expect(names).not.toContain("preservation_bags");
    for (const t of NEW_TABLES) {
      const cols = await columns(t);
      expect(cols.length, t).toBeGreaterThan(0);
      expect(cols, t).toEqual(mirror.tables[t]);
      expect(await count(t), t).toBe(0);
    }
    expect(await objects()).toEqual(mirror.objects);
    expect(names).toEqual(expect.arrayContaining([...NEW_TABLES, ...TRIGGERS, ...FEDERATION_INDEXES]));
  });

  it("keeps each copy's latest full fixity check on its row, NULL until one is recorded, with the index the pages read it by", async () => {
    const cols = (await columns("preservation_copies")).filter((c) => c.name.startsWith("last_check_"));
    expect(cols.map((c) => [c.name, c.type, c.notnull])).toEqual([
      ["last_check_event_id", "TEXT", 0],
      ["last_check_result", "TEXT", 0],
      ["last_check_at", "INTEGER", 0],
      ["last_check_recorded_at", "INTEGER", 0],
    ]);
    const index = (await objects()).find((o) => o.name === "preservation_copies_status_idx");
    expect(index?.sql).toBe(
      "CREATE INDEX preservation_copies_status_idx ON preservation_copies(object_id, state, last_check_result, last_check_at, location_type, role, head_version_seen)",
    );
  });

  it("keeps the federation's preservation columns, their values and their indexes", async () => {
    expect((await columns("federations")).filter((c) => FEDERATION_COLUMNS.includes(c.name)).map((c) => c.name)).toEqual(FEDERATION_COLUMNS);
    expect(await federationRow()).toEqual(federationBefore);
    expect(federationBefore).toMatchObject({ preservation_enabled: 1, preservation_bucket: "test-preservation" });
    const names = (await objects()).map((o) => o.name);
    for (const i of FEDERATION_INDEXES) expect(names).toContain(i);
  });

  it("keys every table within the registry by the workspace", async () => {
    const targets = (fks: Record<string, unknown>[]) =>
      [...new Set(fks.map((f) => f.table as string))].sort();
    expect(targets(await foreignKeys("preservation_versions"))).toEqual(["capture_deliveries", "preservation_objects", "tenants"]);
    expect(targets(await foreignKeys("preservation_copies"))).toEqual(["preservation_objects", "preservation_versions", "tenants"]);
    expect(targets(await foreignKeys("preservation_events"))).toEqual([
      "federations", "preservation_copies", "preservation_objects", "preservation_versions", "tenants",
    ]);
  });

  describe("the append-only ledger", () => {
    it("refuses an UPDATE or a DELETE on an event with the trigger's message", async () => {
      const o = await object();
      const e = await event(o);
      await expect(run("UPDATE preservation_events SET result = 'fail' WHERE id = ?", e.id)).rejects.toThrow(/preservation_events is append-only/);
      await expect(run("DELETE FROM preservation_events WHERE id = ?", e.id)).rejects.toThrow(/preservation_events is immutable/);
    });

    it("refuses an insert, INSERT OR REPLACE or upsert that reuses an id, leaving the row as it was", async () => {
      const o = await object();
      const e = await event(o);
      const before = await env.DB.prepare("SELECT * FROM preservation_events WHERE id = ?").bind(e.id).first();
      await expect(event(o, { id: e.id, kind: "fixity-check", result: "fail" })).rejects.toThrow(/preservation_events is append-only/);
      await expect(
        run(
          "INSERT OR REPLACE INTO preservation_events (id, federation_id, tenant_id, object_id, kind, result, origin, occurred_at, recorded_at) VALUES (?, ?, ?, ?, 'fixity-check', 'fail', 'run', 1, 1)",
          e.id, o.federation_id, o.tenant_id, o.id,
        ),
      ).rejects.toThrow(/preservation_events is append-only/);
      await expect(
        run(
          "INSERT INTO preservation_events (id, federation_id, tenant_id, object_id, kind, result, origin, occurred_at, recorded_at) VALUES (?, ?, ?, ?, 'fixity-check', 'fail', 'run', 1, 1) ON CONFLICT (id) DO UPDATE SET result = excluded.result",
          e.id, o.federation_id, o.tenant_id, o.id,
        ),
      ).rejects.toThrow(/preservation_events is append-only/);
      expect(await env.DB.prepare("SELECT * FROM preservation_events WHERE id = ?").bind(e.id).first()).toEqual(before);
    });

    it("keeps preservation_events a WITHOUT ROWID table", async () => {
      const row = await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'preservation_events'").first<{ sql: string }>();
      expect(row!.sql).toMatch(/\)\s*WITHOUT ROWID\s*$/);
    });
  });

  describe("keys carry the workspace", () => {
    const FK = /FOREIGN KEY constraint failed/;

    it("refuses a version, a copy or an event of another workspace's object", async () => {
      const o = await object();
      await expect(version({ id: o.id, tenant_id: SECOND_TEST_TENANT_ID })).rejects.toThrow(FK);
      await expect(copy({ id: o.id, tenant_id: SECOND_TEST_TENANT_ID })).rejects.toThrow(FK);
      await expect(event({ id: o.id, tenant_id: SECOND_TEST_TENANT_ID, federation_id: o.federation_id })).rejects.toThrow(FK);
      await version(o);
      await copy(o);
      await event(o);
    });

    it("refuses an event of another federation", async () => {
      const o = await object();
      await expect(event({ ...o, federation_id: SECOND_TEST_FEDERATION_ID })).rejects.toThrow(FK);
    });

    it("refuses an event naming another object's copy or a version its object does not have", async () => {
      const a = await object();
      const b = await object();
      await version(a);
      const copyOfB = await copy(b);
      await expect(event(a, { copy_id: copyOfB.id })).rejects.toThrow(FK);
      await expect(event(a, { version: 2 })).rejects.toThrow(FK);
      const copyOfA = await copy(a);
      await event(a, { kind: "fixity-check", result: "pass", method: "manifest-compare", copy_id: copyOfA.id, version: 1 });
    });

    it("refuses a copy that saw a version its object does not have", async () => {
      const o = await object();
      await version(o);
      await expect(copy(o, { head_version_seen: 2 })).rejects.toThrow(FK);
      await copy(o, { head_version_seen: 1 });
    });

    it("refuses a version from another workspace's delivery", async () => {
      const o = await object();
      const other = await delivery(SECOND_TEST_TENANT_ID);
      await expect(version(o, { delivery_id: other })).rejects.toThrow(FK);
      const own = await delivery(DEFAULT_TEST_TENANT_ID);
      await version(o, { delivery_id: own });
    });
  });

  describe("uniqueness", () => {
    const UNIQUE = /UNIQUE constraint failed/;

    it("refuses an OCFL id twice in one federation and takes it in another", async () => {
      await object({ ocfl_id: "co-test/co-test-same" });
      await expect(object({ ocfl_id: "co-test/co-test-same" })).rejects.toThrow(UNIQUE);
      await object({ ocfl_id: "co-test/co-test-same", federation_id: SECOND_TEST_FEDERATION_ID, tenant_id: SECOND_TEST_TENANT_ID });
    });

    it("refuses a reference code twice in one workspace and takes it in another", async () => {
      await object({ reference_code: "MS 49" });
      await expect(object({ reference_code: "MS 49" })).rejects.toThrow(UNIQUE);
      await object({ reference_code: "MS 49", tenant_id: SECOND_TEST_TENANT_ID });
    });

    it("refuses a description twice in one workspace, takes objects with none, and clears the link when it is deleted", async () => {
      const repo = await createTestRepository({ tenantId: DEFAULT_TEST_TENANT_ID, code: "repo-0141" });
      const d = await createTestDescription({ tenantId: DEFAULT_TEST_TENANT_ID, repositoryId: repo.id });
      const o = await object({ description_id: d.id });
      await expect(object({ description_id: d.id })).rejects.toThrow(UNIQUE);
      await object();
      await object();
      await run("DELETE FROM descriptions WHERE id = ?", d.id);
      expect(await env.DB.prepare("SELECT description_id FROM preservation_objects WHERE id = ?").bind(o.id).first()).toEqual({ description_id: null });
    });

    it("refuses a version number twice in one object", async () => {
      const o = await object();
      await version(o);
      await expect(version(o)).rejects.toThrow(UNIQUE);
      await version(o, { number: 2 });
    });

    it("refuses a second copy of an object at the same location", async () => {
      const o = await object();
      await copy(o, { locator: "neogranadina-preservation/co-test/x" });
      await expect(copy(o, { locator: "neogranadina-preservation/co-test/x" })).rejects.toThrow(UNIQUE);
      await copy(o, { location_type: "dropbox", locator: "neogranadina-preservation/co-test/x" });
    });
  });

  describe("CHECKs", () => {
    const CHECK = /CHECK constraint failed/;

    it.each([
      ["head_version", { head_version: 0 }],
      ["digest_algorithm", { digest_algorithm: "md5" }],
      ["inventory_sha256", { inventory_sha256: "abc" }],
      ["state", { state: "deleted" }],
      ["ocfl_id", { ocfl_id: "no-prefix" }],
      ["preservation_scope", { preservation_scope: 2 }],
    ])("preservation_objects.%s", async (_column, overrides) => {
      await expect(object(overrides)).rejects.toThrow(CHECK);
    });

    it.each([
      ["number", { number: 0 }],
      ["file_count", { file_count: -1 }],
      ["byte_count", { byte_count: -1 }],
      ["inventory_sha256", { inventory_sha256: "ABC" }],
    ])("preservation_versions.%s", async (_column, overrides) => {
      const o = await object();
      await expect(version(o, overrides)).rejects.toThrow(CHECK);
    });

    it.each([
      ["location_type", { location_type: "s3" }],
      ["role", { role: "working" }],
      ["object_lock", { object_lock: "governance" }],
      ["state", { state: "decommissioned" }],
      ["last_check_result", { last_check_event_id: "event-x", last_check_result: "ok", last_check_at: NOW, last_check_recorded_at: NOW }],
      ["last_check_* (an id without a result)", { last_check_event_id: "event-x", last_check_at: NOW, last_check_recorded_at: NOW }],
      ["last_check_* (a result without a time)", { last_check_event_id: "event-x", last_check_result: "pass", last_check_recorded_at: NOW }],
      ["last_check_* (a time without an id)", { last_check_at: NOW, last_check_recorded_at: NOW, last_check_result: "pass" }],
    ])("preservation_copies.%s", async (_column, overrides) => {
      const o = await object();
      await expect(copy(o, overrides)).rejects.toThrow(CHECK);
    });

    it.each([
      ["kind", { kind: "bag-created" }],
      ["kind (superseded)", { kind: "superseded" }],
      ["kind (registered)", { kind: "registered" }],
      ["kind (decommissioned)", { kind: "decommissioned" }],
      ["kind (transfer)", { kind: "transfer" }],
      ["result", { result: "ok" }],
      ["method", { method: "sha1" }],
      ["origin", { origin: "guessed" }],
      ["source", { origin: "imported", source: null }],
      ["detail", { detail: "{not json" }],
    ])("preservation_events.%s", async (_column, overrides) => {
      const o = await object();
      await expect(event(o, overrides)).rejects.toThrow(CHECK);
    });

    it("takes every listed value", async () => {
      const o = await object({ state: "withdrawn", publication_scope: 1 });
      await version(o, { user_name: "Test Operator", user_address: "mailto:operator@example.test" });
      for (const location_type of ["b2", "dropbox", "nas", "glacier", "ucsb-storage", "physical-media", "other"]) await copy(o, { location_type });
      for (const role of ["canonical", "offsite", "local", "offline"]) await copy(o, { role });
      await copy(o, { object_lock: "compliance", retain_until: NOW });
      for (const state of ["present", "missing", "retired"]) await copy(o, { state });
      for (const result of ["pass", "fail", "partial"]) {
        await copy(o, { last_check_event_id: id("event"), last_check_result: result, last_check_at: NOW, last_check_recorded_at: NOW });
      }
      for (const kind of ["object-registered", "version-added", "copy-added", "copy-missing", "copy-retired", "fixity-check", "object-withdrawn"]) {
        await event(o, { kind });
      }
      for (const result of ["pass", "fail", "partial"]) await event(o, { kind: "fixity-check", result });
      for (const method of ["ocfl-validate", "bagit-full", "manifest-compare", "payload-oxum", "rclone-check", "md5-crosscheck"]) {
        await event(o, { kind: "fixity-check", method });
      }
      await event(o, { origin: "imported", source: "test record", detail: '{"note":"x"}' });
      await event(o, { origin: "operator", version: 1 });
    });
  });
});

// @version v0.11.1
