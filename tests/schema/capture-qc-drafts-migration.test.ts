/**
 * Tests — migration 0158 under D1
 *
 * This suite runs migration 0158, which adds capture QC's drafts and
 * replaces the standing-project index with one per mark, and migration
 * 0162, which adds the drafts' version, under workerd's
 * D1 on a database built from the real files. Every file before 0158 is
 * applied, each as one `env.DB.batch`, with a workspace, a person, a
 * delivery and the workspace's authorities project already written. It
 * pins that:
 *
 *   - the table and the index are created word for word as the test
 *     mirror (`tests/helpers/db.ts`) has them;
 *   - the authorities project written before the migration is kept;
 *   - a workspace may hold one standing project of each supported mark
 *     (another mark is outside the index), and a
 *     second of the same mark is refused;
 *   - a draft's rules: a reason exactly on a rejection, a note for
 *     `other`, a side only on a rejection or a missing page (and always
 *     on a missing page, `left` or `right`), a problem of the shared
 *     vocabulary, and a delivery of the workspace;
 *   - the drafts' version table, as the mirror has it: one row per
 *     delivery of the workspace, its version at least 1.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { migrationBatch, migrationNames } from "../helpers/migration-file";
import { CAPTURE_QC_DRAFTS_DDL, STANDING_PROJECT_DDL } from "../helpers/db";

const M = "0158_capture_qc_drafts.sql";
const norm = (s: string) => s.replace(/"/g, "").replace(/\s+/g, " ").replace(/ IF NOT EXISTS/g, "").replace(/;\s*$/, "").trim();
const objectSql = async (name: string) => (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE name = ?").bind(name).first<{ sql: string }>())?.sql ?? null;
const project = (id: string, tenant: string, settings: string | null) =>
  env.DB.prepare("INSERT INTO projects (id, tenant_id, name, settings, created_by, created_at, updated_at) VALUES (?, ?, 'P', ?, 'u-1', 1, 1)").bind(id, tenant, settings).run();

function draft(over: Record<string, unknown> = {}) {
  const row = { tenant_id: "t-1", delivery_id: "d-1", captua_record_id: 1, decision: "approved", reason: null, side: null, note: null, problem: null, ...over };
  return env.DB.prepare(
    "INSERT INTO capture_qc_drafts (tenant_id, delivery_id, captua_record_id, decision, reason, side, note, problem, decided_by, decided_by_name, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'u-1', 'Person', 1)",
  )
    .bind(row.tenant_id, row.delivery_id, row.captua_record_id, row.decision, row.reason, row.side, row.note, row.problem)
    .run();
}

describe("migration 0158 under D1", () => {
  beforeAll(async () => {
    const files = migrationNames();
    expect(files).toContain(M);
    for (const f of files.filter((f) => f < "0158")) await env.DB.batch(migrationBatch(f));
    await env.DB.batch([
      env.DB.prepare("INSERT INTO tenants (id, slug, name, descriptive_standard, created_at, updated_at) VALUES ('t-1', 'alpha', 'Alpha', 'isadg', 1, 1), ('t-2', 'beta', 'Beta', 'isadg', 1, 1)"),
      env.DB.prepare("INSERT INTO users (id, tenant_id, email, created_at, updated_at) VALUES ('u-1', 't-1', 'u-1@example.test', 1, 1)"),
      env.DB.prepare(
        "INSERT INTO capture_deliveries (tenant_id, id, route, body_sha256, state, answer_status, answer_body, openings, received_at, seq) VALUES ('t-1', 'd-1', 'file', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'received', 200, '{}', 3, 1, 1)",
      ),
    ]);
    await project("p-auth", "t-1", '{"standing":"authorities"}');
    await env.DB.batch(migrationBatch(M));
  });

  it("creates the table and the index as the test mirror has them", async () => {
    expect(norm((await objectSql("capture_qc_drafts"))!)).toBe(norm(CAPTURE_QC_DRAFTS_DDL[0]));
    expect(norm((await objectSql("projects_standing_idx"))!)).toBe(norm(STANDING_PROJECT_DDL));
  });

  it("keeps one standing project of each mark per workspace", async () => {
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM projects WHERE id = 'p-auth'").first<{ n: number }>())!.n).toBe(1);
    await project("p-capture", "t-1", '{"standing":"capture"}');
    await expect(project("p-capture-2", "t-1", '{"standing":"capture"}')).rejects.toThrow(/UNIQUE/);
    await expect(project("p-auth-2", "t-1", '{"standing":"authorities"}')).rejects.toThrow(/UNIQUE/);
    await project("p-capture-beta", "t-2", '{"standing":"capture"}');
    await project("p-plain", "t-1", "{not json");
    await project("p-plain-2", "t-1", '{"other":1}');
    // A mark the app does not support is outside the index: duplicates of it do not abort the migration.
    await project("p-legacy", "t-1", '{"standing":"legacy"}');
    await project("p-legacy-2", "t-1", '{"standing":"legacy"}');
  });

  it("adds the drafts' version as the test mirror has it (0162), one row per delivery", async () => {
    await env.DB.batch(migrationBatch("0162_capture_qc_draft_versions.sql"));
    expect(norm((await objectSql("capture_qc_draft_versions"))!)).toBe(norm(CAPTURE_QC_DRAFTS_DDL[1]));
    await env.DB.prepare("INSERT INTO capture_qc_draft_versions (tenant_id, delivery_id, version) VALUES ('t-1', 'd-1', 1)").run();
    await expect(env.DB.prepare("INSERT INTO capture_qc_draft_versions (tenant_id, delivery_id, version) VALUES ('t-1', 'd-1', 2)").run()).rejects.toThrow(/UNIQUE|PRIMARY/);
    await expect(env.DB.prepare("INSERT INTO capture_qc_draft_versions (tenant_id, delivery_id, version) VALUES ('t-1', 'd-none', 1)").run()).rejects.toThrow(/FOREIGN KEY/);
    await expect(env.DB.prepare("UPDATE capture_qc_draft_versions SET version = 0").run()).rejects.toThrow(/CHECK/);
  });

  it("holds a draft to the decision rules", async () => {
    await draft({ captua_record_id: 1 });
    await draft({ captua_record_id: 2, decision: "rejected", reason: "blur", side: "left", problem: "blur" });
    await draft({ captua_record_id: 3, decision: "missing_page", side: "right", problem: "missing" });
    await draft({ captua_record_id: 4, decision: "approved", problem: "damaged", note: "torn corner" });
    await expect(draft({ captua_record_id: 5, decision: "rejected" })).rejects.toThrow(/CHECK/);
    await expect(draft({ captua_record_id: 5, decision: "approved", reason: "blur" })).rejects.toThrow(/CHECK/);
    await expect(draft({ captua_record_id: 5, decision: "rejected", reason: "other" })).rejects.toThrow(/CHECK/);
    await expect(draft({ captua_record_id: 5, decision: "approved", side: "left" })).rejects.toThrow(/CHECK/);
    await expect(draft({ captua_record_id: 5, decision: "missing_page" })).rejects.toThrow(/CHECK/);
    await expect(draft({ captua_record_id: 5, decision: "missing_page", side: "both" })).rejects.toThrow(/CHECK/);
    await expect(draft({ captua_record_id: 5, problem: "smudge" })).rejects.toThrow(/CHECK/);
    await expect(draft({ captua_record_id: 5, delivery_id: "d-none" })).rejects.toThrow(/FOREIGN KEY/);
    await expect(draft({ captua_record_id: 1 })).rejects.toThrow(/UNIQUE|PRIMARY/);
  });
});

// @version v0.12.0
