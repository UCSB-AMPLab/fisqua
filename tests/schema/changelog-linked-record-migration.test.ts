/**
 * Tests — migration 0177 under D1
 *
 * This suite runs migration 0177, which indexes the person or place a
 * link row of the journal names, under workerd's D1 on a database built
 * from the real files. It pins that the rows there are are kept and
 * found, that a row whose diff is not JSON does not stop the migration,
 * and that only link rows are in the index.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { migrationBatch, migrationNames } from "../helpers/migration-file";

const M = "0177_changelog_linked_record.sql";
const row = (id: string, kind: string, diff: string) =>
  env.DB.prepare("INSERT INTO changelog (id, record_id, record_type, user_id, diff, kind, created_at) VALUES (?, 'd-1', 'description', 'u-1', ?, ?, 1)").bind(id, diff, kind).run();

beforeAll(async () => {
  expect(migrationNames()).toContain(M);
  for (const f of migrationNames().filter((f) => f < M)) await env.DB.batch(migrationBatch(f));
  await env.DB.prepare("INSERT INTO tenants (id, slug, name, descriptive_standard, created_at, updated_at) VALUES ('t-1', 'alpha', 'Alpha', 'isadg', 1, 1)").run();
  await env.DB.prepare("INSERT INTO users (id, tenant_id, email, created_at, updated_at) VALUES ('u-1', 't-1', 'u-1@example.test', 1, 1)").run();
}, 120_000);

it("finds the links there are and those to come by the record they name", async () => {
  await row("before", "link", '{"entityId":"e-1"}');
  await row("place", "unlink", '{"placeId":"p-1"}');
  await row("broken", "link", "not JSON");
  await row("edit", "update", '{"entityId":"e-1"}');
  await env.DB.batch(migrationBatch(M));
  await row("after", "unlink", '{"entityId":"e-1"}');
  const find = (id: string) =>
    env.DB.prepare(
      "SELECT id FROM changelog INDEXED BY changelog_linked_record_idx WHERE CASE WHEN json_valid(diff) THEN COALESCE(json_extract(diff, '$.entityId'), json_extract(diff, '$.placeId')) END = ? AND kind IN ('link', 'unlink') ORDER BY id",
    ).bind(id).all<{ id: string }>();
  expect((await find("e-1")).results.map((r) => r.id)).toEqual(["after", "before"]);
  expect((await find("p-1")).results.map((r) => r.id)).toEqual(["place"]);
  expect((await env.DB.prepare("SELECT count(*) AS n FROM changelog").first<{ n: number }>())!.n).toBe(5);
});

// @version v0.12.0
