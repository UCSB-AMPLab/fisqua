/**
 * Tests — migrations 0173 and 0174 under D1
 *
 * This suite runs the two migrations under workerd's D1 on a database
 * built from the real files. It pins that 0173 creates the table of
 * removed missing-opening requests as the test mirror
 * (`tests/helpers/db.ts`) has it, and that 0174 adds the description of
 * a covered link, null on the rows already there, with its index.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { migrationBatch, migrationNames } from "../helpers/migration-file";
import { CAPTURE_QC_DRAFTS_DDL } from "../helpers/db";

const [CLEARED, DESCRIPTION] = ["0173_capture_qc_cleared_requests.sql", "0174_task_record_description.sql"];
const norm = (s: string) => s.replace(/"/g, "").replace(/\s+/g, " ").replace(/ IF NOT EXISTS/g, "").replace(/;\s*$/, "").trim();
const objectSql = async (name: string) => (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE name = ?").bind(name).first<{ sql: string }>())?.sql ?? null;

beforeAll(async () => {
  expect(migrationNames()).toEqual(expect.arrayContaining([CLEARED, DESCRIPTION]));
  for (const f of migrationNames().filter((f) => f < CLEARED)) await env.DB.batch(migrationBatch(f));
}, 120_000);

it("creates the table of removed requests as the mirror has it", async () => {
  await env.DB.batch(migrationBatch(CLEARED));
  const mirror = CAPTURE_QC_DRAFTS_DDL.find((s: string) => s.includes("capture_qc_cleared_requests"))!;
  expect(norm((await objectSql("capture_qc_cleared_requests"))!)).toBe(norm(mirror));
});

it("adds a covered link's description, null on the rows there are", async () => {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO tenants (id, slug, name, descriptive_standard, created_at, updated_at) VALUES ('t-1', 'alpha', 'Alpha', 'isadg', 1, 1)"),
    env.DB.prepare("INSERT INTO users (id, tenant_id, email, created_at, updated_at) VALUES ('u-1', 't-1', 'u-1@example.test', 1, 1)"),
    env.DB.prepare("INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES ('p-1', 't-1', 'P', 'u-1', 1, 1)"),
    env.DB.prepare(
      "INSERT INTO tasks (id, tenant_id, project_id, kind, subject_type, subject_id, origin_kind, origin_user_id, state, write_id, created_at, updated_at) VALUES ('k-1', 't-1', 'p-1', 'authorities.name-form', 'entity-link', 'l-1', 'person', 'u-1', 'backlog', 'w', 1, 1)",
    ),
    env.DB.prepare("INSERT INTO task_records (task_id, record_type, record_id, access) VALUES ('k-1', 'entity-link', 'l-1', 'work')"),
  ]);
  await env.DB.batch(migrationBatch(DESCRIPTION));
  // The code before the migration names its columns, and still writes.
  await env.DB.prepare("INSERT INTO task_records (task_id, record_type, record_id, access) VALUES ('k-1', 'entity-link', 'l-2', 'work')").run();
  expect((await env.DB.prepare("SELECT record_id, description_id FROM task_records ORDER BY record_id").all()).results).toEqual([
    { record_id: "l-1", description_id: null },
    { record_id: "l-2", description_id: null },
  ]);
  expect(await objectSql("task_records_description_idx")).toContain("WHERE description_id IS NOT NULL");
});

// @version v0.12.0
