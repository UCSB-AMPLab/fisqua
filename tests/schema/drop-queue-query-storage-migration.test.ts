/**
 * Tests — migration 0135 under D1
 *
 * This suite runs migration 0135 under workerd's D1, the engine
 * production uses, with D1's foreign keys on, on a database built from
 * the real files rather than from the test mirror. Every file in
 * `drizzle/` before 0131 is applied, each as one `env.DB.batch` (one
 * transaction, as `wrangler d1 migrations apply` applies a file). The
 * queue is then seeded as it stood before 0131: an authority proposal
 * with a comment, a notification row and an outside authority link that
 * name it, a duplicate pair, and an open proposal. 0131, 0132 and 0133
 * follow, then 0135. The suite pins that:
 *
 *   - 0135 sent as one batch with a failing statement after its last
 *     rolls back whole: `decision_assignments`, the seven columns and
 *     their indexes are all still there;
 *   - applied, it leaves `pending_decisions` with the columns it had
 *     before 0131, in order, its queue index, its pair key and the two
 *     duplicate-recheck triggers of 0129, and no `decision_assignments`;
 *   - every decision reads as before, the dropped columns aside, and the
 *     comment, the notification row and the link still name theirs;
 *     `PRAGMA foreign_key_check` finds nothing;
 *   - `changelog.decision_id` and its index remain.
 *
 * `tests/import/drop-queue-query-storage-migration.test.ts` pins the same
 * file under Node's SQLite.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { migrationBatch, migrationNames } from "../helpers/migration-file";

type Row = Record<string, unknown>;

const M0135 = "0135_drop_queue_query_storage.sql";
const DROPPED = ["filed_by_label", "filed_via_user_id", "ruling_payload", "superseded_by", "ruling_group_id", "group_key", "answered_by"];
const BEFORE_0131 = [
  "id", "federation_id", "tenant_id", "kind", "payload", "source_module", "source_ref", "status", "ruling", "ruling_note",
  "result_id", "ruled_by", "ruled_at", "created_at", "filed_by_user_id",
];

const rows = async (sql: string) => (await env.DB.prepare(sql).all<Row>()).results;
const names = async (sql: string) => (await rows(sql)).map((r) => r.name as string);
const columns = () => names("SELECT name FROM pragma_table_info('pending_decisions') ORDER BY cid");
const queueObjects = () =>
  names("SELECT name FROM sqlite_master WHERE (tbl_name IN ('pending_decisions', 'decision_assignments') OR name = 'decision_assignments') AND sql IS NOT NULL ORDER BY name");
const applyFile = async (name: string, extra: string[] = []) => {
  await env.DB.batch(migrationBatch(name, extra));
};

const SEED = [
  "INSERT INTO tenants (id, slug, name, descriptive_standard, created_at, updated_at) VALUES ('t-1', 'alpha', 'Alpha', 'isadg', 1, 1)",
  "INSERT INTO federations (id, slug, name, lead_tenant_id, created_at) VALUES ('f-1', 'fed', 'Fed', 't-1', 1)",
  "INSERT INTO users (id, tenant_id, email, created_at, updated_at) VALUES ('u-1', 't-1', 'u-1@example.test', 1, 1), ('u-2', 't-1', 'u-2@example.test', 1, 1)",
  "INSERT INTO pending_decisions (id, federation_id, tenant_id, kind, payload, source_module, source_ref, status, ruling, ruling_note, " +
    "result_id, ruled_by, ruled_at, created_at, filed_by_user_id) VALUES " +
    "('p-1', 'f-1', 't-1', 'authority-proposal', '{\"heading\":\"X\"}', 'import', 'run-1', 'ruled', 'accepted', 'Fine', 'e-1', 'u-2', 3, 1, 'u-1'), " +
    "('p-2', 'f-1', NULL, 'duplicate-pair', '{\"pair\":[\"e-1\",\"e-2\"]}', 'duplicates', 'e-1|e-2', 'ruled', 'kept_both', NULL, NULL, 'u-2', 4, 2, NULL), " +
    "('p-3', 'f-1', 't-1', 'authority-proposal', '{}', 'import', NULL, 'open', NULL, NULL, NULL, NULL, NULL, 5, NULL)",
  "INSERT INTO comments (id, tenant_id, decision_id, author_id, author_role, text, created_at, updated_at) " +
    "VALUES ('c-1', 't-1', 'p-1', 'u-1', 'admin', 'See the image', 6, 6)",
  "INSERT INTO notification_outbox (id, user_id, kind, decision_id, actor_user_id, created_at) VALUES ('o-1', 'u-1', 'decision_ruled', 'p-1', 'u-2', 7)",
  "INSERT INTO external_authority_links (id, federation_id, record_type, record_id, scheme, external_id, matched_label, matched_by, " +
    "decision_id, created_at, updated_at) VALUES ('l-1', 'f-1', 'entity', 'e-1', 'wikidata', 'Q1', 'X', 'hand-picked', 'p-1', 8, 8)",
];

describe("migration 0135 under D1", () => {
  let before: Row[];
  let objectsBefore: string[];
  let rolledBack: { error: string; columns: string[]; objects: string[] };

  beforeAll(async () => {
    const files = migrationNames();
    expect(files).toContain(M0135);
    for (const f of files.filter((f) => f < "0131")) await applyFile(f);
    await env.DB.batch(SEED.map((s) => env.DB.prepare(s)));
    for (const f of files.filter((f) => f >= "0131" && f < "0135")) await applyFile(f);
    before = await rows("SELECT * FROM pending_decisions ORDER BY id");
    objectsBefore = await queueObjects();
    // The whole file, then a statement that fails: nothing of the file may stay.
    let error = "";
    try {
      await applyFile(M0135, ["INSERT INTO no_such_table_0135 VALUES (1)"]);
    } catch (e) {
      error = String(e);
    }
    rolledBack = { error, columns: await columns(), objects: await queueObjects() };
    await applyFile(M0135);
  });

  it("rolls back whole when a statement after its last fails", () => {
    expect(rolledBack.error).toMatch(/no_such_table_0135/);
    expect(rolledBack.columns).toEqual([...BEFORE_0131, ...DROPPED]);
    expect(rolledBack.objects).toEqual(objectsBefore);
    expect(objectsBefore).toEqual(expect.arrayContaining([
      "decision_assignments", "idx_decision_assignments_one_active", "idx_pending_decisions_group_key", "idx_pending_decisions_ruling_group",
    ]));
  });

  it("leaves pending_decisions with the columns, indexes and triggers it had before 0131, and no decision_assignments", async () => {
    expect(await columns()).toEqual(BEFORE_0131);
    expect(await queueObjects()).toEqual([
      "idx_pending_decisions_pair_key",
      "idx_pending_decisions_queue",
      "pending_decisions",
      "pending_decisions_duplicate_recheck_insert",
      "pending_decisions_duplicate_recheck_update",
    ]);
  });

  it("keeps every decision and every row that names one, with the references whole", async () => {
    const kept = before.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !DROPPED.includes(k))));
    expect(await rows("SELECT * FROM pending_decisions ORDER BY id")).toEqual(kept);
    expect(await rows("SELECT id, decision_id FROM comments")).toEqual([{ id: "c-1", decision_id: "p-1" }]);
    expect(await rows("SELECT id, decision_id FROM notification_outbox")).toEqual([{ id: "o-1", decision_id: "p-1" }]);
    expect(await rows("SELECT id, decision_id FROM external_authority_links")).toEqual([{ id: "l-1", decision_id: "p-1" }]);
    expect(await rows("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("keeps changelog.decision_id and its index", async () => {
    expect(await names("SELECT name FROM pragma_table_info('changelog')")).toContain("decision_id");
    expect(await names("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'changelog_decision_idx'")).toEqual(["changelog_decision_idx"]);
  });
});

// @version v0.10.0
