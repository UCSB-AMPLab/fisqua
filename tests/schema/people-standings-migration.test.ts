/**
 * Tests — migration 0148 under D1
 *
 * This suite runs migration 0148, which gives each person one standing
 * per workspace, a pronouns choice, and leaves Lead as the only project
 * role, under workerd's D1. It rebuilds `users`, `project_members` and
 * `audit_log` as the test mirror had them before 0148 (no `pronouns`, no
 * unique index on (project, user), no `set_standing` in the action
 * CHECK) and drops `workspace_standings`, puts people, projects,
 * memberships and an audit row in place, runs the file, and pins that:
 *
 *   - a reviewer in any project of a workspace becomes a Reviewer there,
 *     and everyone else with a project row or the cataloguer flag a
 *     Cataloguer, per workspace; nobody else, and nobody of the platform
 *     workspace, gets a row;
 *   - Fisqua writes one `set_standing` row per standing, with Fisqua as
 *     the actor;
 *   - project rows become `lead` or `member`, one per (project, user),
 *     the lead row kept over the others;
 *   - `audit_log` keeps every row, its indexes and its triggers;
 *   - `users.pronouns` is NULL for everyone and takes only she, he or
 *     they; `users.is_cataloguer` is left as it was;
 *   - every table the file touches ends word for word as the mirror in
 *     `tests/helpers/db.ts` creates it, once 0156 has added its column to
 *     `users` after it.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import {
  applyMigrations,
  cleanDatabase,
  DEFAULT_TEST_TENANT_ID,
  SECOND_TEST_TENANT_ID,
} from "../helpers/db";
import { PLATFORM_TENANT_ID } from "../../app/lib/tenant";
import { runMigrationFile } from "../helpers/migration-file";

const T1 = DEFAULT_TEST_TENANT_ID;
const T2 = SECOND_TEST_TENANT_ID;
const COMPARED = ["users", "project_members", "audit_log", "workspace_standings"] as const;

const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
/** SQL text as compared: whitespace collapsed, none beside punctuation, identifiers unquoted, no IF NOT EXISTS. */
const norm = (s: string) =>
  s
    .replace(/\s+/g, " ")
    .replace(/\s*([(),;])\s*/g, "$1")
    .replace(/"(\w+)"/g, "$1")
    .replace(/IF NOT EXISTS /g, "")
    .trim();
const tableSql = async (t: string) =>
  norm((await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").bind(t).first<{ sql: string }>())!.sql);
const dependents = async (t: string) =>
  (
    await env.DB.prepare(
      "SELECT type, name, sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY type, name",
    )
      .bind(t)
      .all<{ type: string; name: string; sql: string }>()
  ).results.map((d) => ({ ...d, sql: norm(d.sql) }));
const rows = async (t: string) => (await env.DB.prepare(`SELECT * FROM ${t} ORDER BY id`).all()).results;
const count = async (t: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>())!.n;
const standing = async (tenantId: string, userId: string) =>
  (await env.DB.prepare("SELECT standing FROM workspace_standings WHERE tenant_id = ? AND user_id = ?").bind(tenantId, userId).first<{ standing: string | null }>())?.standing;
const rowCount = async (tenantId: string, userId: string) =>
  (await env.DB.prepare("SELECT COUNT(*) AS n FROM workspace_standings WHERE tenant_id = ? AND user_id = ?").bind(tenantId, userId).first<{ n: number }>())!.n;
const roles = async (projectId: string, userId: string) =>
  (await env.DB.prepare("SELECT role FROM project_members WHERE project_id = ? AND user_id = ? ORDER BY role").bind(projectId, userId).all<{ role: string }>()).results.map((r) => r.role);
const audit = async (action: string) =>
  (await env.DB.prepare("SELECT * FROM audit_log WHERE action = ?").bind(action).all<Record<string, string | null>>()).results;
const flags = async () =>
  (await env.DB.prepare("SELECT id, is_cataloguer FROM users ORDER BY id").all()).results;

describe("migration 0148 under D1", () => {
  const mirror = {} as Record<string, { sql: string; dependents: Awaited<ReturnType<typeof dependents>> }>;
  const before = {} as { audit: Record<string, unknown>[]; flags: Record<string, unknown>[] };
  const ids = {
    A: "u-a", B: "u-b", C: "u-c", D: "u-d", LEAD: "u-lead", CAT: "u-cat", FLAG_ONLY: "u-flag",
    READER_ONLY: "u-reader", OPERATOR: "u-operator",
  };
  const P1 = "p-1", P2 = "p-2", P3 = "p-3";

  beforeAll(async () => {
    await applyMigrations();
    await cleanDatabase();
    for (const t of COMPARED) mirror[t] = { sql: await tableSql(t), dependents: await dependents(t) };

    // The tables as before 0148.
    const rawSql = async (t: string) =>
      (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").bind(t).first<{ sql: string }>())!.sql;
    const rawDependents = async (t: string) =>
      (await env.DB.prepare("SELECT name, sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL").bind(t).all<{ name: string; sql: string }>()).results;
    await run("DROP TABLE workspace_standings");
    await run("ALTER TABLE users DROP COLUMN pronouns");
    // 0156 adds its column after the one 0148 adds; it is taken off here and added back after 0148, as the files run.
    await run("ALTER TABLE users DROP COLUMN digest_attempted_at");
    await run("DROP INDEX pm_project_user_unique");
    const auditSql = await rawSql("audit_log");
    const auditDependents = await rawDependents("audit_log");
    if (!auditSql.includes(",'set_standing'")) throw new Error("The audit_log mirror does not list set_standing");
    await run("DROP TABLE audit_log");
    await run(auditSql.replace(",'set_standing'", ""));
    for (const d of auditDependents) await run(d.sql);

    const user = (id: string, tenantId: string, isCataloguer = 0, isArchiveUser = 0) =>
      run(
        "INSERT INTO users (id, tenant_id, email, name, is_cataloguer, is_archive_user, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 1)",
        id, tenantId, `${id}@example.test`, id, isCataloguer, isArchiveUser,
      );
    for (const id of [ids.A, ids.C, ids.D, ids.LEAD, ids.CAT]) await user(id, T1);
    await user(ids.FLAG_ONLY, T1, 1);
    await user(ids.READER_ONLY, T1, 0, 1);
    await user(ids.B, T2);
    await user(ids.OPERATOR, PLATFORM_TENANT_ID, 1);
    const project = (id: string, tenantId: string) =>
      run("INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)", id, tenantId, id, ids.LEAD);
    await project(P1, T1);
    await project(P2, T1);
    await project(P3, T2);
    let n = 0;
    const member = (projectId: string, userId: string, role: string, at = 1) =>
      run("INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)", `pm-${++n}`, projectId, userId, role, at);
    await member(P1, ids.A, "reviewer");
    await member(P2, ids.A, "cataloguer");
    await member(P1, ids.LEAD, "lead");
    await member(P2, ids.CAT, "cataloguer");
    await member(P1, ids.B, "reviewer");
    await member(P3, ids.B, "cataloguer");
    await member(P1, ids.C, "cataloguer", 1);
    await member(P1, ids.C, "lead", 2);
    await member(P1, ids.D, "cataloguer", 1);
    await member(P1, ids.D, "reviewer", 2);
    await run(
      "INSERT INTO audit_log (id, created_at, actor_user_id, actor_user_id_text, actor_tenant_id, action, target_tenant_id, target_object_kind, target_object_id, details) VALUES ('audit-old', 5, ?, 'u-lead', ?, 'set_user_role', ?, 'user', ?, ?)",
      ids.LEAD, T1, T1, ids.FLAG_ONLY, JSON.stringify({ flag: "isCataloguer", step: "granted" }),
    );
    before.audit = await rows("audit_log");
    before.flags = await flags();

    await runMigrationFile("0148_people_standings.sql");
    await runMigrationFile("0156_digest_attempted_at.sql");
  });

  it("a reviewer in any project of the workspace becomes a Reviewer", async () => {
    expect(await standing(T1, ids.A)).toBe("reviewer");
    expect(await standing(T1, ids.D)).toBe("reviewer");
  });

  it("a lead, a cataloguer and a cataloguer-flag holder without projects become Cataloguers", async () => {
    expect([await standing(T1, ids.LEAD), await standing(T1, ids.CAT), await standing(T1, ids.FLAG_ONLY)]).toEqual([
      "cataloguer", "cataloguer", "cataloguer",
    ]);
    expect(await standing(T1, ids.C)).toBe("cataloguer");
  });

  it("the standing is per workspace: reviewer in T1 does not make a Reviewer in T2", async () => {
    expect(await standing(T1, ids.B)).toBe("reviewer");
    expect(await standing(T2, ids.B)).toBe("cataloguer");
  });

  it("a person with neither a project row nor the flag gets no row; platform-tenant users get none", async () => {
    expect(await rowCount(T1, ids.READER_ONLY)).toBe(0);
    expect(await rowCount(PLATFORM_TENANT_ID, ids.OPERATOR)).toBe(0);
    expect(await count("workspace_standings")).toBe(8);
  });

  it("writes one set_standing audit row per person and workspace, actor Fisqua", async () => {
    const auditRows = await audit("set_standing");
    expect(auditRows).toHaveLength(await count("workspace_standings"));
    const forA = auditRows.find((r) => r.target_object_id === ids.A)!;
    expect(forA).toMatchObject({
      actor_user_id: null,
      actor_user_id_text: "Fisqua",
      actor_tenant_id: PLATFORM_TENANT_ID,
      target_tenant_id: T1,
      target_object_kind: "user",
    });
    expect(JSON.parse(forA.details!)).toEqual({ from: "unset", to: "reviewer", migrated: true });
    expect(auditRows.filter((r) => r.target_object_id === ids.B).map((r) => r.target_tenant_id).sort()).toEqual([T1, T2].sort());
  });

  it("project roles become lead or member, one row per (project, user), lead kept over others", async () => {
    expect(await roles(P1, ids.C)).toEqual(["lead"]);
    expect(await roles(P1, ids.D)).toEqual(["member"]);
    expect(await roles(P1, ids.A)).toEqual(["member"]);
    expect(await roles(P1, ids.LEAD)).toEqual(["lead"]);
    expect(await count("project_members")).toBe(8);
    await expect(
      run("INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES ('x', ?, ?, 'member', 1)", P1, ids.C),
    ).rejects.toThrow(/UNIQUE/);
  });

  it("audit_log keeps every row, its three indexes and its three triggers, and accepts set_standing", async () => {
    expect(await rows("audit_log")).toEqual(expect.arrayContaining(before.audit));
    expect(await dependents("audit_log")).toEqual(mirror.audit_log.dependents);
    expect((await dependents("audit_log")).map((d) => d.name)).toEqual([
      "audit_log_actor_user_idx", "audit_log_created_idx", "audit_log_target_tenant_idx",
      "audit_log_no_delete", "audit_log_no_replace", "audit_log_no_update",
    ]);
    await expect(run("UPDATE audit_log SET details = 'x' WHERE id = 'audit-old'")).rejects.toThrow(/append-only/);
    await expect(run("DELETE FROM audit_log WHERE id = 'audit-old'")).rejects.toThrow(/immutable/);
    await expect(
      run("INSERT OR REPLACE INTO audit_log (id, created_at, actor_user_id_text, actor_tenant_id, action) VALUES ('audit-old', 1, 'x', ?, 'set_standing')", T1),
    ).rejects.toThrow(/append-only/);
  });

  it("users.pronouns is NULL for everyone and refuses a value outside she/he/they", async () => {
    const distinct = (await env.DB.prepare("SELECT DISTINCT pronouns FROM users").all<{ pronouns: string | null }>()).results.map((r) => r.pronouns);
    expect(distinct).toEqual([null]);
    await expect(run("UPDATE users SET pronouns = 'xe' WHERE id = ?", ids.A)).rejects.toThrow(/CHECK/);
    await run("UPDATE users SET pronouns = 'they' WHERE id = ?", ids.A);
    await run("UPDATE users SET pronouns = NULL WHERE id = ?", ids.A);
  });

  it("leaves users.is_cataloguer as it was", async () => {
    expect(await flags()).toEqual(before.flags);
  });

  it("the standings table refuses a value outside the three and keeps NULL for no standing", async () => {
    await expect(
      run("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, 'lead', 1)", T2, ids.A),
    ).rejects.toThrow(/CHECK/);
    await run("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, NULL, 1)", T2, ids.A);
    expect(await standing(T2, ids.A)).toBeNull();
  });

  it("the mirror in tests/helpers/db.ts matches the migrated tables", async () => {
    for (const t of COMPARED) {
      expect(await tableSql(t)).toEqual(mirror[t].sql);
      expect(await dependents(t)).toEqual(mirror[t].dependents);
    }
  });
});

// @version v0.12.0
