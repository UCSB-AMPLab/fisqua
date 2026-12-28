/**
 * Tests — migration 0172 under D1
 *
 * This suite runs migration 0172, which gives each person their own
 * draft of a record, under workerd's D1 on a database built from the
 * real files. It pins that the drafts there are kept, that the index
 * takes the person as its last column, and that a second
 * person's draft of a record is taken while a second one of the same
 * person is refused.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { migrationBatch, migrationNames } from "../helpers/migration-file";

const M = "0172_drafts_per_person.sql";
const draft = (id: string, user: string) =>
  env.DB.prepare("INSERT INTO drafts (id, tenant_id, record_id, record_type, user_id, snapshot, updated_at) VALUES (?, 't-1', 'd-1', 'description', ?, '{}', 1)").bind(id, user).run();

beforeAll(async () => {
  expect(migrationNames()).toContain(M);
  for (const f of migrationNames().filter((f) => f < M)) await env.DB.batch(migrationBatch(f));
  await env.DB.prepare("INSERT INTO tenants (id, slug, name, descriptive_standard, created_at, updated_at) VALUES ('t-1', 'alpha', 'Alpha', 'isadg', 1, 1)").run();
  for (const u of ["u-1", "u-2"]) await env.DB.prepare("INSERT INTO users (id, tenant_id, email, created_at, updated_at) VALUES (?, 't-1', ?, 1, 1)").bind(u, `${u}@example.test`).run();
}, 120_000);

it("keeps the drafts there are and gives each person one of their own", async () => {
  await draft("a", "u-1");
  await expect(draft("b", "u-2")).rejects.toThrow(/UNIQUE/);
  await env.DB.batch(migrationBatch(M));
  await draft("b", "u-2");
  await expect(draft("c", "u-1")).rejects.toThrow(/UNIQUE/);
  expect((await env.DB.prepare("SELECT id FROM drafts ORDER BY id").all()).results).toEqual([{ id: "a" }, { id: "b" }]);
  const index = (await env.DB.prepare("SELECT name FROM pragma_index_info('drafts_record_idx') ORDER BY seqno").all<{ name: string }>()).results.map((r) => r.name);
  expect(index).toEqual(["tenant_id", "record_id", "record_type", "user_id"]);
});

// @version v0.12.0
