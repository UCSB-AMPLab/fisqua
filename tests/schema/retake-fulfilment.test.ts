/**
 * Tests — migration 0163 under D1
 *
 * This suite runs migration 0163, which adds what meeting a retake
 * request on a published volume needs, under workerd's D1 on a database
 * built from the real files: every file in `drizzle/` before it is
 * applied, each as one batch, and the database is seeded with a volume,
 * a page, a retake request and a published publication. The suite pins
 * that:
 *
 *   - the file sent with a failing statement after its last rolls back
 *     whole;
 *   - applied, a request filed before it stays open, at stage `waiting`,
 *     with every other new column NULL, and the volume and its standing
 *     publication keep their values, neither superseded nor reopened;
 *   - the new tables, their indexes and the three replaced indexes of
 *     publications are created word for word as the test mirror
 *     (`tests/helpers/db.ts`) has them;
 *   - the tile roots of volumes and runs are indexed;
 *   - a second publication of a volume can be published once the first is
 *     superseded, and not before;
 *   - a request's entry goes to NULL when the entry is deleted;
 *   - `PRAGMA foreign_key_check` finds nothing.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { migrationBatch, migrationNames } from "../helpers/migration-file";
import { PIPELINE_PUBLICATIONS_DDL } from "../helpers/db";
import { seedPipelineRun } from "../helpers/media-pipeline";

type Row = Record<string, unknown>;

const M = "0163_retake_fulfilment.sql";
const HEX = "0".repeat(64);

const rows = async (sql: string) => (await env.DB.prepare(sql).all<Row>()).results;
const objectSql = async (name: string) =>
  (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE name = ?").bind(name).first<{ sql: string }>())?.sql ?? null;
const norm = (s: string) => s.replace(/"/g, "").replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")").replace(/ IF NOT EXISTS/g, "").trim();

const publication = (id: string, over: Partial<Record<string, string | number | null>> = {}) => {
  const row: Record<string, string | number | null> = {
    id, tenant_id: "t-1", pipeline_volume_id: "pv-1", run_id: "r-1", run_volume_id: "rv-1", user_id: "u-1", status: "published",
    claim_id: `c-${id}`, canonical_url: "https://m.example/x", canonical_key: "x", manifest_sha256: HEX, canonical_expect: "{}",
    claimed_at: 1, published_at: 2, ...over,
  };
  const keys = Object.keys(row);
  return env.DB.prepare(`INSERT INTO pipeline_publications (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).bind(...keys.map((k) => row[k]));
};

const SEED = [
  "INSERT INTO tenants (id, slug, name, descriptive_standard, created_at, updated_at) VALUES ('t-1', 'alpha', 'Alpha', 'isadg', 1, 1)",
  "INSERT INTO users (id, tenant_id, email, created_at, updated_at) VALUES ('u-1', 't-1', 'u-1@example.test', 1, 1)",
  "INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES ('pr-1', 't-1', 'Project', 'u-1', 1, 1)",
  "INSERT INTO volumes (id, tenant_id, project_id, name, reference_code, manifest_url, page_count, created_at, updated_at) VALUES ('v-1', 't-1', 'pr-1', 'V', 'v-1', 'https://m.example/x', 1, 1, 1)",
  "INSERT INTO volume_pages (id, tenant_id, volume_id, position, image_url, width, height, created_at) VALUES ('p-1', 't-1', 'v-1', 1, 'https://i.example/1', 10, 10, 1)",
  "INSERT INTO entries (id, tenant_id, volume_id, position, start_page, created_at, updated_at) VALUES ('e-1', 't-1', 'v-1', 0, 1, 1, 1)",
  "INSERT INTO retake_requests (id, tenant_id, volume_id, page_id, problem, requested_by, requested_at) VALUES ('q-1', 't-1', 'v-1', 'p-1', 'blur', 'u-1', 5)",
];

describe("migration 0163 under D1", () => {
  let before: Row[];
  let published: { volume: Row; publication: Row };
  let rolledBack: { error: string; table: string | null };

  beforeAll(async () => {
    const files = migrationNames();
    expect(files).toContain(M);
    for (const f of files.filter((f) => f < "0163")) await env.DB.batch(migrationBatch(f));
    await env.DB.batch(SEED.map((s) => env.DB.prepare(s)));
    before = await rows("SELECT * FROM retake_requests");
    // The run's own records are the publication's parents.
    const run = await seedPipelineRun({ tenantId: "t-1", pageCount: 1 });
    const [runVolume] = await rows("SELECT id, pipeline_volume_id FROM pipeline_run_volumes");
    await env.DB.prepare("UPDATE pipeline_volumes SET state = 'published'").run();
    await publication("b-old", { canonical_key: "old", canonical_url: "https://m.example/old", pipeline_volume_id: runVolume.pipeline_volume_id as string, run_id: run.runId, run_volume_id: runVolume.id as string }).run();
    const standing = async () => ({ volume: (await rows("SELECT * FROM pipeline_volumes"))[0], publication: (await rows("SELECT * FROM pipeline_publications"))[0] });
    published = await standing();
    let error = "";
    try {
      await env.DB.batch(migrationBatch(M, ["INSERT INTO no_such_table_0163 VALUES (1)"]));
    } catch (e) {
      error = String(e);
    }
    rolledBack = { error, table: await objectSql("pipeline_published_pages") };
    await env.DB.batch(migrationBatch(M));
  });

  it("sent with a failing statement after its last, the file rolls back whole", () => {
    expect(rolledBack.error).toMatch(/no_such_table_0163/);
    expect(rolledBack.table).toBeNull();
  });

  it("leaves a request filed before it open and waiting", async () => {
    const [after] = await rows("SELECT * FROM retake_requests");
    expect(after).toEqual({
      ...before[0], stage: "waiting", kind: null, gap_after: null, entry_id: null, entry_seen: null, sent_at: null, sent_by: null,
      sent_delivery_id: null, sent_record_id: null, sent_request_id: null, inserted_page_ids: null, closed_by: null,
    });
    expect(after.state).toBe("open");
    expect((await rows("SELECT pages_revision FROM volumes"))[0].pages_revision).toBe(0);
  });

  it("leaves a volume published before it published, neither superseded nor reopened, and with no page list", async () => {
    expect(await rows("SELECT * FROM pipeline_publications")).toEqual([{ ...published.publication, superseded_at: null }]);
    expect(published.publication).toMatchObject({ id: "b-old", status: "published" });
    expect(await rows("SELECT * FROM pipeline_volumes")).toEqual([{ ...published.volume, reopened_at: null }]);
    expect(await rows("SELECT * FROM pipeline_published_pages")).toEqual([]);
  });

  it("creates the tables and indexes as the test mirror has them", async () => {
    const mirror = new Map(
      PIPELINE_PUBLICATIONS_DDL.map((ddl) => [/^CREATE (?:TABLE|UNIQUE INDEX|INDEX)(?: IF NOT EXISTS)? (\w+)/.exec(ddl.trim())?.[1], ddl]),
    );
    for (const name of [
      "pipeline_published_pages",
      "pipeline_published_pages_volume_idx",
      "volume_page_changes",
      "volume_page_changes_state_idx",
      "volume_page_changes_volume_idx",
      "pipeline_publications_published",
      "pipeline_publications_canonical_key",
      "pipeline_publications_canonical_published",
    ]) {
      expect(norm((await objectSql(name))!), name).toBe(norm(mirror.get(name)!));
    }
  });

  it("indexes the tile roots of volumes and runs", async () => {
    expect(norm((await objectSql("pipeline_volumes_tile_root_idx"))!)).toBe("CREATE INDEX pipeline_volumes_tile_root_idx ON pipeline_volumes (tenant_id, current_tile_root)");
    expect(norm((await objectSql("pipeline_run_volumes_tile_root_idx"))!)).toBe("CREATE INDEX pipeline_run_volumes_tile_root_idx ON pipeline_run_volumes (tenant_id, tile_root)");
  });

  it("lets a volume be published again once its publication is superseded, and not before", async () => {
    // Parents of a publication are checked elsewhere; only its own indexes matter here.
    const insert = (...statements: D1PreparedStatement[]) =>
      env.DB.batch([env.DB.prepare("PRAGMA defer_foreign_keys = ON"), ...statements, env.DB.prepare("DELETE FROM pipeline_publications WHERE id <> 'b-old'")]);
    await expect(insert(publication("b-1"), publication("b-2"))).rejects.toThrow(/UNIQUE/);
    await insert(publication("b-1", { superseded_at: 3 }), publication("b-2"));
    await insert(publication("b-1"), publication("b-2", { status: "claimed", published_at: null }));
    await expect(
      insert(publication("b-1", { status: "claimed", published_at: null }), publication("b-2", { status: "claimed", published_at: null, pipeline_volume_id: "pv-2" })),
    ).rejects.toThrow(/UNIQUE/);
  });

  it("takes only known kinds and stages, and lets go of a deleted entry", async () => {
    await expect(env.DB.prepare("UPDATE retake_requests SET kind = 'swap'").run()).rejects.toThrow(/CHECK/);
    await expect(env.DB.prepare("UPDATE retake_requests SET stage = 'met'").run()).rejects.toThrow(/CHECK/);
    await env.DB.prepare("UPDATE retake_requests SET kind = 'insert', gap_after = 0, entry_id = 'e-1'").run();
    await env.DB.prepare("DELETE FROM entries WHERE id = 'e-1'").run();
    expect((await rows("SELECT entry_id FROM retake_requests"))[0].entry_id).toBeNull();
  });

  it("leaves no broken reference", async () => {
    expect(await rows("PRAGMA foreign_key_check")).toEqual([]);
  });
});

// @version v0.12.0
