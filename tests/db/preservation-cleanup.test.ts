/**
 * Tests — the test harness wipes the preservation registry
 *
 * This suite pins that `cleanDatabase()` in `tests/helpers/db.ts` can
 * empty the preservation registry. The helper wipes the preservation
 * tables before the tables they RESTRICT, and every key within the
 * registry is a RESTRICT foreign key: an event holds its object,
 * version and copy, a copy its object and the version it last saw, a
 * version its object and its capture delivery. The suite builds an
 * object of two versions, one from a delivery, a copy that saw the
 * second and an event on each, and checks that the wipe goes through,
 * leaves the four tables empty and puts the append-only triggers back.
 *
 * Every value here is a test value.
 *
 * @version v0.11.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { insertRow } from "../helpers/media-pipeline";

const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
const count = async (table: string) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS c FROM ${table}`).first<{ c: number }>())!.c;

describe("cleanDatabase and the preservation registry", () => {
  beforeAll(async () => {
    await applyMigrations();
    await cleanDatabase();
  });

  it("wipes an object with versions, a copy and events", async () => {
    const hex = "ab".repeat(32);
    await insertRow("capture_deliveries", {
      tenant_id: DEFAULT_TEST_TENANT_ID, id: "d-1", route: "file", scanner_id: null, reference_code: "co-test-t001",
      pipeline_volume_id: null, body_sha256: hex, state: "received", answer_status: 200, answer_body: "{}",
      records: "[]", openings: 2, received_at: 1, seq: 1,
    });
    await run(
      "INSERT INTO preservation_objects (id, federation_id, tenant_id, ocfl_id, reference_code, unit_kind, head_version, inventory_sha256, created_at, updated_at) VALUES ('o-1', ?, ?, 'co-test/co-test-t001', 'co-test-t001', 'tomo', 2, ?, 1, 1)",
      DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, hex,
    );
    for (const [number, delivery] of [[1, null], [2, "d-1"]] as const) {
      await run(
        "INSERT INTO preservation_versions (tenant_id, object_id, number, created, message, file_count, byte_count, delivery_id, inventory_sha256, recorded_at) VALUES (?, 'o-1', ?, '2026-11-28T12:00:00Z', 'Test', 1, 1, ?, ?, 1)",
        DEFAULT_TEST_TENANT_ID, number, delivery, hex,
      );
    }
    await run(
      "INSERT INTO preservation_copies (id, tenant_id, object_id, location_type, locator, role, head_version_seen, created_at, updated_at) VALUES ('c-1', ?, 'o-1', 'b2', 'test-preservation/co-test/co-test-t001', 'canonical', 2, 1, 1)",
      DEFAULT_TEST_TENANT_ID,
    );
    for (const [eventId, version, copyId] of [["e-1", 1, null], ["e-2", 2, "c-1"]] as const) {
      await run(
        "INSERT INTO preservation_events (id, federation_id, tenant_id, object_id, version, copy_id, kind, origin, occurred_at, recorded_at) VALUES (?, ?, ?, 'o-1', ?, ?, 'version-added', 'run', 1, 1)",
        eventId, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, version, copyId,
      );
    }
    await cleanDatabase();
    for (const t of ["preservation_events", "preservation_copies", "preservation_versions", "preservation_objects"]) {
      expect(await count(t), t).toBe(0);
    }
    // The append-only triggers are back after the wipe.
    await run(
      "INSERT INTO preservation_objects (id, federation_id, tenant_id, ocfl_id, reference_code, unit_kind, head_version, inventory_sha256, created_at, updated_at) VALUES ('o-2', ?, ?, 'co-test/co-test-t002', 'co-test-t002', 'tomo', 1, ?, 1, 1)",
      DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, hex,
    );
    await run(
      "INSERT INTO preservation_events (id, federation_id, tenant_id, object_id, kind, origin, occurred_at, recorded_at) VALUES ('e-after', ?, ?, 'o-2', 'object-registered', 'run', 1, 1)",
      DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID,
    );
    await expect(run("DELETE FROM preservation_events WHERE id = 'e-after'")).rejects.toThrow(/immutable/);
  });
});

// @version v0.11.0
