/**
 * Tests — the test harness wipes the preservation registry
 *
 * This suite pins that `cleanDatabase()` in `tests/helpers/db.ts` can
 * empty the preservation registry. The helper wipes the preservation
 * tables before the tables they RESTRICT, and a bag that supersedes
 * another holds a RESTRICT reference to it (`supersedes_bag_id`), which
 * SQLite checks row by row. The suite builds one bag superseding
 * another, with a copy and an event on each, and checks that the wipe
 * goes through and leaves the four tables empty.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID } from "../helpers/db";

const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
const count = async (table: string) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS c FROM ${table}`).first<{ c: number }>())!.c;

describe("cleanDatabase and the preservation registry", () => {
  beforeAll(async () => {
    await applyMigrations();
    await cleanDatabase();
  });

  it("wipes a bag that another bag supersedes", async () => {
    await run(
      "INSERT INTO preservation_units (id, federation_id, tenant_id, reference_code, unit_kind, created_at, updated_at) VALUES ('u-1', ?, ?, 'co-test-t001', 'tomo', 1, 1)",
      DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID,
    );
    // Inserted superseding bag first, so the old bag has the later rowid.
    await run(
      "INSERT INTO preservation_bags (id, federation_id, unit_id, bag_identifier, stage, payload_layout, state, created_at, updated_at) VALUES ('b-old', ?, 'u-1', 'co-test-t001-captures', 'captures', 'captures', 'superseded', 1, 1)",
      DEFAULT_TEST_FEDERATION_ID,
    );
    await run(
      "INSERT INTO preservation_bags (id, federation_id, unit_id, bag_identifier, stage, payload_layout, supersedes_bag_id, state, created_at, updated_at) VALUES ('b-new', ?, 'u-1', 'co-test-t001-captures-2', 'captures', 'captures', 'b-old', 'current', 1, 1)",
      DEFAULT_TEST_FEDERATION_ID,
    );
    for (const bag of ["b-old", "b-new"]) {
      await run(
        "INSERT INTO preservation_copies (id, bag_id, location_type, locator, role, created_at, updated_at) VALUES (?, ?, 'b2', ?, 'canonical', 1, 1)",
        `c-${bag}`, bag, `test-preservation/${bag}/`,
      );
      await run(
        "INSERT INTO preservation_events (id, federation_id, bag_id, kind, origin, occurred_at, recorded_at) VALUES (?, ?, ?, 'registered', 'run', 1, 1)",
        `e-${bag}`, DEFAULT_TEST_FEDERATION_ID, bag,
      );
    }
    await cleanDatabase();
    for (const t of ["preservation_events", "preservation_copies", "preservation_bags", "preservation_units"]) {
      expect(await count(t), t).toBe(0);
    }
    // The append-only triggers are back after the wipe.
    await run(
      "INSERT INTO preservation_events (id, federation_id, bag_id, kind, origin, occurred_at, recorded_at) VALUES ('e-after', ?, 'b-x', 'registered', 'run', 1, 1)",
      DEFAULT_TEST_FEDERATION_ID,
    );
    await expect(run("DELETE FROM preservation_events WHERE id = 'e-after'")).rejects.toThrow(/immutable/);
  });
});

// @version v0.10.0
