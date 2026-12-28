/**
 * Tests — who opens the records of a workspace
 *
 * This suite pins `loadRecordReaders` against the rules the pages apply:
 * at home, the admins of the workspace and of the area; from another
 * workspace, whoever holds a grant, while the workspace is not suspended
 * and the federation is active; a platform admin everywhere; nobody in a
 * disabled workspace or one without the work system, nor on authorities
 * where the workspace has none. It pins too that every person and every
 * workspace is read at once, by their keys.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as OTHER } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { insertRow } from "../helpers/media-pipeline";
import { recordingD1 } from "../helpers/recording-d1";
import { loadRecordReaders } from "../../app/lib/record-readers.server";
import { PLATFORM_TENANT_ID } from "../../app/lib/tenant";

const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
const ids: Record<string, string> = {};

beforeAll(applyMigrations);
beforeEach(async () => {
  await cleanDatabase();
  const person = async (name: string, flag: string | null, tenantId = T) => {
    ids[name] = (await createTestUser({ name, tenantId })).id;
    if (flag) await run(`UPDATE users SET ${flag} = 1 WHERE id = ?`, ids[name]);
  };
  await person("admin", "is_admin");
  await person("super", "is_super_admin");
  await person("records", "is_records_admin");
  await person("authorities", "is_authorities_admin");
  await person("cataloguing", "is_collab_admin");
  await person("their admin", "is_admin", OTHER);
  await person("granted", null, OTHER);
  await person("platform admin", "is_platform_admin", OTHER);
  await person("operator", null, PLATFORM_TENANT_ID);
  for (const who of ["granted", "operator"]) await insertRow("federation_memberships", { id: `fm-${who}`, federation_id: DEFAULT_TEST_FEDERATION_ID, user_id: ids[who], role: "staff", created_at: 1 });
});

/** The names of those who open the area here. */
async function open(area: "records" | "authorities") {
  const opens = await loadRecordReaders(drizzle(env.DB), Object.values(ids), [T, OTHER]);
  return Object.keys(ids).filter((name) => opens(ids[name], T, area));
}

/** Changes a row for one reading and puts it back. */
async function during(set: string, back: string, table: string, id: string) {
  await run(`UPDATE ${table} SET ${set} WHERE id = ?`, id);
  try {
    return { records: await open("records"), authorities: await open("authorities") };
  } finally {
    await run(`UPDATE ${table} SET ${back} WHERE id = ?`, id);
  }
}

it("is decided as the pages decide it", async () => {
  const records = ["admin", "super", "records", "granted", "platform admin"];
  const authorities = ["admin", "super", "authorities", "granted", "platform admin"];
  expect(await open("records")).toEqual(records);
  expect(await open("authorities")).toEqual(authorities);
  const homeOnly = { records: ["admin", "super", "records", "platform admin"], authorities: ["admin", "super", "authorities", "platform admin"] };
  expect(await during("status = 'suspended'", "status = 'active'", "federations", DEFAULT_TEST_FEDERATION_ID)).toEqual(homeOnly);
  expect(await during("status = 'suspended'", "status = 'active'", "tenants", T)).toEqual(homeOnly);
  expect(await during("disabled_at = 5", "disabled_at = NULL", "tenants", T)).toEqual({ records: [], authorities: [] });
  expect(await during("crowdsourcing_enabled = 0", "crowdsourcing_enabled = 1", "tenants", T)).toEqual({ records: [], authorities: [] });
  expect(await during("authorities_enabled = 0", "authorities_enabled = 1", "tenants", T)).toEqual({ records, authorities: [] });
  const opens = await loadRecordReaders(drizzle(env.DB), [ids.admin], [T]);
  expect([opens(ids.records, T, "records"), opens(ids.admin, OTHER, "records")]).toEqual([false, false]);
});

it("reads the people and the workspaces by their keys, in two statements however many are asked about", async () => {
  const { db, statements } = recordingD1();
  await loadRecordReaders(drizzle(db), [...Object.values(ids), ...Array.from({ length: 300 }, () => crypto.randomUUID())], [T, OTHER]);
  expect(statements).toHaveLength(2);
  for (const s of statements) {
    expect(s.binds).toBeLessThan(5);
    const plan = (await env.DB.prepare(`EXPLAIN QUERY PLAN ${s.sql}`).bind(...Array(s.binds).fill("[]")).all<{ detail: string }>()).results.map((r) => r.detail);
    expect(plan.filter((d) => /SCAN (?!json_each)/.test(d))).toEqual([]);
  }
});

// @version v0.12.0
