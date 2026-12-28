/**
 * Tests — migration 0139 under D1
 *
 * This suite runs migration 0139, which anchors each cataloguing volume
 * to its own description record and adds `project_volumes`, the table
 * of which projects hold which volume, under workerd's D1. It records
 * the test mirror's shape of `volumes` and `project_volumes`
 * (`tests/helpers/db.ts`), rebuilds `volumes` as the mirror had it
 * before 0139 and drops `project_volumes`, writes a handful of volumes,
 * pages and entries, runs the real file, and pins that:
 *
 *   - each volume whose reference code matches a description of its own
 *     workspace is anchored to it, and only the earliest of two volumes
 *     with one code is; the rest stay NULL;
 *   - each volume gets one `project_volumes` row for its project, at its
 *     creation time, with no one recorded as having added it;
 *   - no other column of `volumes`, and no page or entry, changes;
 *   - the file leaves the columns, indexes and trigger as the mirror
 *     creates them, so the mirror the other suites use cannot drift from
 *     it;
 *   - a volume inserted as the code before 0139 inserted one (a bare row
 *     with its project, no anchor and no join row) is held by its project
 *     and anchored by the backfill's rule, and the trigger writes no
 *     journal row; an anchored insert, as the new code makes, is left to
 *     its writer, which then writes the one join row;
 *   - a second volume anchored to one description in a workspace is
 *     refused, a description a volume is anchored to cannot be deleted,
 *     and deleting a volume removes its join rows.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID, SECOND_TEST_TENANT_ID } from "../helpers/db";
import { runMigrationFile } from "../helpers/migration-file";

type Column = { name: string; type: string; notnull: number; dflt_value: unknown; pk: number };
const ANCHOR_COLUMN = ", description_id TEXT REFERENCES descriptions(id) ON DELETE RESTRICT";

const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
const rows = async (t: string) => (await env.DB.prepare(`SELECT * FROM ${t} ORDER BY ${t === "project_volumes" ? "volume_id" : "id"}`).all()).results;
const count = async (t: string, where = "1") => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${where}`).first<{ n: number }>())!.n;
const columns = async (t: string) => (await env.DB.prepare(`PRAGMA table_info(${t})`).all<Column>()).results;
const anchor = async (id: string) =>
  (await env.DB.prepare("SELECT description_id FROM volumes WHERE id = ?").bind(id).first<{ description_id: string | null }>())!.description_id;
const indexes = async (t: string) =>
  (
    await env.DB.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? ORDER BY name").bind(t).all<{
      name: string;
      sql: string | null;
    }>()
  ).results.map((o) => ({ name: o.name, sql: (o.sql ?? "").replace(/IF NOT EXISTS /g, "").replace(/\s+/g, " ").trim() }));
const triggers = async (t: string) =>
  (
    await env.DB.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? ORDER BY name").bind(t).all<{
      name: string;
      sql: string;
    }>()
  ).results.map((o) => ({ name: o.name, sql: o.sql.replace(/IF NOT EXISTS /g, "").replace(/\s+/g, " ").trim() }));
const tableSql = async (t: string) =>
  (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").bind(t).first<{ sql: string }>())!.sql;

const descCo1 = "d-co-1";
const descCo2 = "d-co-2";

describe("migration 0139 under D1", () => {
  const mirror = {} as { volumeColumns: Column[]; joinColumns: Column[]; volumeIndexes: unknown; joinIndexes: unknown; volumeTriggers: unknown };
  const before = {} as { volumes: Record<string, unknown>[]; pages: unknown[]; entries: unknown[] };

  beforeAll(async () => {
    await applyMigrations();
    await cleanDatabase();
    // Added after this file, by 0163.
    await run("ALTER TABLE volumes DROP COLUMN pages_revision");
    mirror.volumeColumns = await columns("volumes");
    mirror.joinColumns = await columns("project_volumes");
    mirror.volumeIndexes = await indexes("volumes");
    mirror.joinIndexes = await indexes("project_volumes");
    mirror.volumeTriggers = await triggers("volumes");

    // volumes and project_volumes as the mirror had them before 0139.
    const sql = (await tableSql("volumes")).replace(/\s+/g, " ").trim();
    if (!sql.includes(ANCHOR_COLUMN)) throw new Error("The volumes mirror does not end with description_id");
    const { results: dependents } = await env.DB.prepare(
      "SELECT sql FROM sqlite_master WHERE tbl_name = 'volumes' AND type = 'index' AND sql IS NOT NULL AND name != 'volumes_description_idx'",
    ).all<{ sql: string }>();
    await run("DROP TABLE project_volumes");
    await run("DROP TABLE volumes");
    await run(sql.replace(ANCHOR_COLUMN, ""));
    for (const d of dependents) await run(d.sql);

    const now = 1_000;
    await run("INSERT INTO users (id, tenant_id, email, name, created_at, updated_at) VALUES ('u1', ?, 'u1@example.test', 'U1', 1, 1)", DEFAULT_TEST_TENANT_ID);
    await run("INSERT INTO users (id, tenant_id, email, name, created_at, updated_at) VALUES ('u2', ?, 'u2@example.test', 'U2', 1, 1)", SECOND_TEST_TENANT_ID);
    for (const [t, r] of [[DEFAULT_TEST_TENANT_ID, "r1"], [SECOND_TEST_TENANT_ID, "r2"]]) {
      await run("INSERT INTO repositories (id, tenant_id, code, name, country_code, created_at, updated_at) VALUES (?, ?, ?, 'R', 'COL', 1, 1)", r, t, `REPO-${r}`);
    }
    for (const [id, code] of [[descCo1, "CO-1"], [descCo2, "CO-2"]]) {
      await run(
        "INSERT INTO descriptions (id, tenant_id, repository_id, description_level, reference_code, title, created_at, updated_at) VALUES (?, ?, 'r1', 'file', ?, 'T', 1, 1)",
        id, DEFAULT_TEST_TENANT_ID, code,
      );
    }
    await run("INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES ('p1', ?, 'P1', 'u1', 1, 1)", DEFAULT_TEST_TENANT_ID);
    await run("INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES ('p2', ?, 'P2', 'u2', 1, 1)", SECOND_TEST_TENANT_ID);
    const vol = (id: string, tenant: string, project: string, code: string, createdAt: number) =>
      run(
        "INSERT INTO volumes (id, tenant_id, project_id, name, reference_code, manifest_url, page_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 5)",
        id, tenant, project, `Vol ${id}`, code, `https://example.test/${id}/manifest.json`, createdAt,
      );
    await vol("v1", DEFAULT_TEST_TENANT_ID, "p1", "CO-1", now);
    await vol("v2", DEFAULT_TEST_TENANT_ID, "p1", "CO-2", now + 1);
    await vol("v3", DEFAULT_TEST_TENANT_ID, "p1", "CO-9", now + 2);
    await vol("v4", DEFAULT_TEST_TENANT_ID, "p1", "CO-1", now + 3);
    await vol("v5", SECOND_TEST_TENANT_ID, "p2", "CO-1", now + 4);
    await run("INSERT INTO volume_pages (id, tenant_id, volume_id, position, image_url, width, height, created_at) VALUES ('pg1', ?, 'v1', 1, 'https://example.test/i', 10, 10, 1)", DEFAULT_TEST_TENANT_ID);
    await run("INSERT INTO entries (id, tenant_id, volume_id, position, start_page, created_at, updated_at) VALUES ('e1', ?, 'v1', 0, 1, 1, 1)", DEFAULT_TEST_TENANT_ID);
    before.volumes = await rows("volumes");
    before.pages = await rows("volume_pages");
    before.entries = await rows("entries");

    await runMigrationFile("0139_volume_anchoring.sql");
  });

  it("anchors each volume whose code matches a description in its workspace", async () => {
    expect(await anchor("v1")).toBe(descCo1);
    expect(await anchor("v2")).toBe(descCo2);
  });

  it("leaves a volume with no matching description unanchored", async () => {
    expect(await anchor("v3")).toBeNull();
    expect(await anchor("v5")).toBeNull();
  });

  it("anchors only the earliest of two volumes with one code", async () => {
    expect(await anchor("v4")).toBeNull();
  });

  it("writes one project_volumes row per volume, for its project, at its creation time", async () => {
    expect(await rows("project_volumes")).toEqual(
      before.volumes.map((v) =>
        expect.objectContaining({ tenant_id: v.tenant_id, project_id: v.project_id, volume_id: v.id, added_by: null, added_at: v.created_at }),
      ),
    );
    const ids = (await rows("project_volumes")).map((r) => r.id as string);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("changes no other column of volumes and no page or entry", async () => {
    expect((await rows("volumes")).map(({ description_id: _d, ...r }) => r)).toEqual(before.volumes);
    expect(await rows("volume_pages")).toEqual(before.pages);
    expect(await rows("entries")).toEqual(before.entries);
  });

  it("leaves the columns and indexes as the test mirror creates them", async () => {
    expect(await columns("volumes")).toEqual(mirror.volumeColumns);
    expect(await columns("project_volumes")).toEqual(mirror.joinColumns);
    expect(await indexes("volumes")).toEqual(mirror.volumeIndexes);
    expect(await indexes("project_volumes")).toEqual(mirror.joinIndexes);
    expect(await triggers("volumes")).toEqual(mirror.volumeTriggers);
    expect(mirror.volumeTriggers).toEqual([expect.objectContaining({ name: "volumes_hold_on_insert" })]);
  });

  it("holds and anchors a volume inserted as the code before 0139 inserts one", async () => {
    await run(
      "INSERT INTO descriptions (id, tenant_id, repository_id, description_level, reference_code, title, created_at, updated_at) VALUES ('d-co-3', ?, 'r1', 'file', 'CO-3', 'T', 1, 1)",
      DEFAULT_TEST_TENANT_ID,
    );
    const journal = await count("changelog");
    // A bare row with its project and no join row, as `createVolume` wrote it.
    await run(
      "INSERT INTO volumes (id, tenant_id, project_id, name, reference_code, manifest_url, page_count, created_at, updated_at) VALUES ('v-old', ?, 'p1', 'Old', 'CO-3', 'https://example.test/old.json', 1, 7, 7)",
      DEFAULT_TEST_TENANT_ID,
    );
    expect(await anchor("v-old")).toBe("d-co-3");
    expect(await rows("project_volumes").then((r) => r.filter((x) => x.volume_id === "v-old"))).toEqual([
      expect.objectContaining({ tenant_id: DEFAULT_TEST_TENANT_ID, project_id: "p1", added_by: null, added_at: 7 }),
    ]);
    expect(await count("changelog")).toBe(journal);
  });

  it("holds but does not anchor an old-shaped volume whose description another volume holds", async () => {
    await run(
      "INSERT INTO volumes (id, tenant_id, project_id, name, reference_code, manifest_url, page_count, created_at, updated_at) VALUES ('v-dup', ?, 'p1', 'Dup', 'CO-1', 'https://example.test/dup.json', 1, 8, 8)",
      DEFAULT_TEST_TENANT_ID,
    );
    expect(await anchor("v-dup")).toBeNull();
    expect(await count("project_volumes", "volume_id = 'v-dup'")).toBe(1);
  });

  it("leaves an anchored insert to its writer, so the new path writes one join row", async () => {
    await run(
      "INSERT INTO descriptions (id, tenant_id, repository_id, description_level, reference_code, title, created_at, updated_at) VALUES ('d-co-4', ?, 'r1', 'file', 'CO-4', 'T', 1, 1)",
      DEFAULT_TEST_TENANT_ID,
    );
    await run(
      "INSERT INTO volumes (id, tenant_id, project_id, name, reference_code, manifest_url, page_count, description_id, created_at, updated_at) VALUES ('v-new', ?, 'p1', 'New', 'CO-4', 'https://example.test/new.json', 1, 'd-co-4', 9, 9)",
      DEFAULT_TEST_TENANT_ID,
    );
    expect(await count("project_volumes", "volume_id = 'v-new'")).toBe(0);
    await run(
      "INSERT INTO project_volumes (id, tenant_id, project_id, volume_id, added_by, added_at) VALUES ('pv-new', ?, 'p1', 'v-new', 'u1', 9) ON CONFLICT (project_id, volume_id) DO NOTHING",
      DEFAULT_TEST_TENANT_ID,
    );
    expect(await rows("project_volumes").then((r) => r.filter((x) => x.volume_id === "v-new"))).toEqual([expect.objectContaining({ added_by: "u1" })]);
  });

  it("refuses a second volume anchored to the same description in a workspace", async () => {
    await expect(run("UPDATE volumes SET description_id = ? WHERE id = 'v4'", descCo1)).rejects.toThrow(/UNIQUE/);
  });

  it("refuses to delete a description a volume is anchored to", async () => {
    await expect(run("DELETE FROM descriptions WHERE id = ?", descCo2)).rejects.toThrow(/FOREIGN KEY/);
  });

  it("removes the join rows of a deleted volume", async () => {
    await run("DELETE FROM volumes WHERE id = 'v3'");
    expect(await count("project_volumes", "volume_id = 'v3'")).toBe(0);
  });
});

// @version v0.12.0
