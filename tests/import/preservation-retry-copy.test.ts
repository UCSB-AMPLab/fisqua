/**
 * Tests — `fisqua preservation retry-copy plan|apply`
 *
 * This suite runs the retry-copy command over an in-memory SQLite
 * database holding the preservation registry (migrations 0130, 0133 and
 * 0141, and the retry-requests table of 0142) and the columns of the
 * intake runs it reads. It pins that:
 *
 *   - `plan` names the object, its head, its present copies and the copy
 *     attempts of its head since the last request, and writes no SQL file
 *     and nothing to the database;
 *   - `apply` writes one retry request for the object's head version,
 *     guarded on every row the plan read, and reads it back: the outcome
 *     is "verified";
 *   - a row read by the plan that changes before the apply refuses the
 *     whole file, and nothing is written;
 *   - the version asked for is the one the federation's current Dropbox
 *     destination (its root and namespace) needs next: only present
 *     Dropbox copies at that root, in that namespace, count, so after the
 *     root moves a v1 whose full run finished done is asked for, and a
 *     copy in another namespace at the same path does not count;
 *   - it refuses an object not registered in the federation, a withdrawn
 *     object, an object with a present Dropbox copy at its head, an
 *     object whose head no intake full run reported, a federation with no
 *     Dropbox second copy, and
 *     an actor who may not write the federation's registry;
 *   - an apply to production needs `--confirm-production`.
 *
 * Every value here is a test value.
 *
 * @version v0.11.1
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  parseRetryCopyArgs,
  runPreservationRetryCopy,
  type RetryCopyReport,
} from "../../scripts/lib/preservation-cli/retry-copy";
import { d1Read } from "./d1-limits";

const migrationFile = (name: string) => readFileSync(fileURLToPath(new URL(`../../drizzle/${name}`, import.meta.url)), "utf8");
const statementsOf = (text: string) => text.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean);
const uncommented = (x: string) => x.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n").trim();
const NOW = 1_795_824_000_000;
const OBJECT = "co-ahr/co-ahr-not-t009";
const INV = "c".repeat(64);

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE federations (id TEXT PRIMARY KEY NOT NULL, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, lead_tenant_id TEXT);
    CREATE TABLE tenants (id TEXT PRIMARY KEY NOT NULL, slug TEXT NOT NULL, federation_id TEXT, disabled_at INTEGER);
    CREATE TABLE users (id TEXT PRIMARY KEY NOT NULL, email TEXT NOT NULL, name TEXT, tenant_id TEXT NOT NULL,
      is_admin INTEGER DEFAULT 0, is_platform_admin INTEGER DEFAULT 0);
    CREATE TABLE federation_memberships (id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, federation_id TEXT NOT NULL,
      role TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE descriptions (id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL, reference_code TEXT NOT NULL);
    CREATE TABLE capture_deliveries (id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL, UNIQUE (tenant_id, id));
    CREATE TABLE preservation_intake_runs (tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, federation_id TEXT NOT NULL,
      ocfl_id TEXT NOT NULL, version INTEGER NOT NULL, copy_only INTEGER NOT NULL, status TEXT NOT NULL,
      reported_at INTEGER, created_at INTEGER NOT NULL, expect TEXT NOT NULL DEFAULT '{}', PRIMARY KEY (tenant_id, run_id));
  `);
  for (const m of [
    "0130_preservation_registry.sql", "0133_preservation_unit_per_workspace.sql", "0141_preservation_ocfl_registry.sql",
    "0144_federation_dropbox_root_namespace.sql", "0146_preservation_copy_namespace.sql",
  ]) {
    db.exec(statementsOf(migrationFile(m)).join("\n"));
  }
  for (const s of statementsOf(migrationFile("0142_preservation_intake.sql")).map(uncommented)
    .filter((x) => /^CREATE (TABLE|INDEX) preservation_copy_retry_requests/.test(x))) {
    db.exec(s);
  }
  db.exec(`
    INSERT INTO tenants (id, slug, federation_id) VALUES ('t-lead', 'lead', 'fed-1'), ('t-other', 'other', NULL);
    INSERT INTO federations (id, slug, name, lead_tenant_id) VALUES ('fed-1', 'testfed', 'Test federation', 't-lead');
    UPDATE federations SET preservation_enabled = 1, preservation_bucket = 'test-preservation',
      preservation_second_copy_type = 'dropbox', preservation_second_copy_root = 'Root' WHERE id = 'fed-1';
    INSERT INTO users (id, email, name, tenant_id, is_admin, is_platform_admin) VALUES
      ('user-steward', 'steward@example.org', 'Steward', 't-lead', 1, 0),
      ('user-nobody', 'nobody@example.org', 'Nobody', 't-other', 0, 0);
    INSERT INTO preservation_objects (id, federation_id, tenant_id, ocfl_id, reference_code, unit_kind, head_version, inventory_sha256, created_at, updated_at)
      VALUES ('obj-1', 'fed-1', 't-lead', '${OBJECT}', 'co-ahr-not-t009', 'volume', 2, '${INV}', 1, 1);
    INSERT INTO preservation_versions (tenant_id, object_id, number, created, message, file_count, byte_count, inventory_sha256, recorded_at) VALUES
      ('t-lead', 'obj-1', 1, '2026-11-01T00:00:00Z', 'm', 1, 1, '${INV}', 1),
      ('t-lead', 'obj-1', 2, '2026-11-28T00:00:00Z', 'm', 2, 2, '${INV}', 2);
    INSERT INTO preservation_copies (id, tenant_id, object_id, location_type, locator, role, state, head_version_seen, created_at, updated_at) VALUES
      ('copy-1', 't-lead', 'obj-1', 'b2', 'test-preservation/${OBJECT}/', 'canonical', 'present', 2, 1, 1),
      ('copy-2', 't-lead', 'obj-1', 'dropbox', 'Root/${OBJECT}/', 'offsite', 'present', 1, 1, 1);
    INSERT INTO preservation_intake_runs (tenant_id, run_id, federation_id, ocfl_id, version, copy_only, status, reported_at, created_at) VALUES
      ('t-lead', 'run-0', 'fed-1', '${OBJECT}', 1, 0, 'done', 5, 4),
      ('t-lead', 'run-1', 'fed-1', '${OBJECT}', 2, 0, 'second_copy_failed', 10, 9),
      ('t-lead', 'run-2', 'fed-1', '${OBJECT}', 2, 1, 'second_copy_failed', 20, 20),
      ('t-lead', 'run-3', 'fed-1', '${OBJECT}', 2, 1, 'second_copy_failed', 30, 30);
    UPDATE preservation_intake_runs SET expect = json_object('second_copy_path', 'Root/${OBJECT}/') WHERE copy_only = 1;
  `);
  return db;
}

function applyAsOneUnit(db: DatabaseSync, statements: string[]): void {
  db.exec("BEGIN");
  try {
    db.exec(statements.join("\n"));
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

let ids = 0;
const newId = () => `0f1e2d3c-0000-4000-8000-${String(++ids).padStart(12, "0")}`;

async function retry(
  db: DatabaseSync,
  opts: { apply?: boolean; object?: string; email?: string; target?: string; confirm?: boolean; beforeApply?: () => void } = {},
): Promise<{ report: RetryCopyReport | null; written: Map<string, string>; error: Error | null }> {
  const written = new Map<string, string>();
  const argv = [
    "preservation", "retry-copy", opts.apply ? "apply" : "plan", "--target", opts.target ?? "staging",
    "--federation", "testfed", "--object", opts.object ?? OBJECT, "--actor-email", opts.email ?? "steward@example.org",
    ...(opts.confirm ? ["--confirm-production"] : []),
  ];
  try {
    const report = await runPreservationRetryCopy(parseRetryCopyArgs(argv), {
      rows: async (sql) => d1Read(db, sql),
      writeFile: (p, t) => written.set(p, t),
      createFile: (p, t) => written.set(p, t),
      readFile: (p) => written.get(p) ?? "",
      newId,
      applyFile: (_p, statements) => {
        opts.beforeApply?.();
        applyAsOneUnit(db, statements);
      },
      bookmark: () => "bookmark-test",
      now: () => NOW,
    }, () => {});
    return { report, written, error: null };
  } catch (error) {
    return { report: null, written, error: error as Error };
  }
}

const requests = (db: DatabaseSync) =>
  db.prepare("SELECT federation_id, tenant_id, object_id, version, actor, requested_at FROM preservation_copy_retry_requests").all();

describe("retry-copy", () => {
  it("plans without writing, naming the object, its head, its copies and its attempts", async () => {
    const db = database();
    const { report, written } = await retry(db);
    expect(report).toMatchObject({ outcome: "dry run", object: { ocflId: OBJECT, head: 2, version: 2, copies: 2, attempts: 2 }, refusals: [] });
    expect([...written.keys()].some((k) => k.endsWith(".sql"))).toBe(false);
    expect(requests(db)).toEqual([]);
  });

  it("applies one request for the head, guarded, and reads it back", async () => {
    const db = database();
    const { report } = await retry(db, { apply: true });
    expect(report?.outcome).toBe("verified");
    expect(requests(db)).toEqual([{ federation_id: "fed-1", tenant_id: "t-lead", object_id: "obj-1", version: 2, actor: "user-steward", requested_at: NOW }]);
  });

  it("refuses the whole file when a row it read changes before the apply", async () => {
    const db = database();
    const { error } = await retry(db, { apply: true, beforeApply: () => db.exec("UPDATE preservation_copies SET head_version_seen = 2 WHERE id = 'copy-2'") });
    expect(error).not.toBeNull();
    expect(requests(db)).toEqual([]);
  });

  it("takes a head whose full run's second copy is waiting for the version before it", async () => {
    const db = database();
    db.exec("UPDATE preservation_intake_runs SET status = 'second_copy_waiting' WHERE run_id = 'run-1'");
    const { report } = await retry(db, { apply: true });
    expect(report?.outcome).toBe("verified");
  });

  it("asks for the earliest version the Dropbox copy lacks, v1 when no Dropbox copy is registered", async () => {
    const db = database();
    db.exec(`
      DELETE FROM preservation_copies WHERE id = 'copy-2';
      INSERT INTO preservation_intake_runs (tenant_id, run_id, federation_id, ocfl_id, version, copy_only, status, reported_at, created_at)
        VALUES ('t-lead', 'run-v1', 'fed-1', '${OBJECT}', 1, 0, 'second_copy_failed', 3, 2);
    `);
    const { report } = await retry(db, { apply: true });
    expect(report?.outcome).toBe("verified");
    expect(report?.object).toMatchObject({ head: 2, version: 1 });
    expect(requests(db)).toEqual([{ federation_id: "fed-1", tenant_id: "t-lead", object_id: "obj-1", version: 1, actor: "user-steward", requested_at: NOW }]);
  });

  it("refuses an object it cannot retry, and an actor who may not", async () => {
    expect((await retry(database(), { object: "co-ahr/co-ahr-not-t010" })).report?.refusals[0]?.reason).toMatch(/not registered/);
    const withdrawn = database();
    withdrawn.exec("UPDATE preservation_objects SET state = 'withdrawn'");
    expect((await retry(withdrawn)).report?.refusals[0]?.reason).toMatch(/withdrawn/);
    const copied = database();
    copied.exec("UPDATE preservation_copies SET head_version_seen = 2 WHERE id = 'copy-2'");
    expect((await retry(copied)).report?.refusals[0]?.reason).toMatch(/Dropbox copy/);
    const unbuilt = database();
    unbuilt.exec("DELETE FROM preservation_intake_runs WHERE version = 2");
    expect((await retry(unbuilt)).report?.refusals[0]?.reason).toMatch(/no intake run/);
    expect((await retry(database(), { email: "nobody@example.org" })).error?.message).toMatch(/may not/);
  });

  it("asks for the version the federation's current destination needs: v1, finished done at the old root, after the root moves", async () => {
    const db = database();
    db.exec("UPDATE federations SET preservation_second_copy_root = 'New Root' WHERE id = 'fed-1'");
    const { report } = await retry(db, { apply: true });
    expect(report?.outcome).toBe("verified");
    expect(report?.object).toMatchObject({ version: 1, copies: 2 });
    expect(requests(db)).toEqual([{ federation_id: "fed-1", tenant_id: "t-lead", object_id: "obj-1", version: 1, actor: "user-steward", requested_at: NOW }]);
  });

  it("counts a Dropbox copy only in its own namespace", async () => {
    const db = database();
    db.exec("UPDATE federations SET preservation_second_copy_root_namespace = '42' WHERE id = 'fed-1'");
    expect((await retry(db)).report?.object).toMatchObject({ version: 1 });
    db.exec("UPDATE preservation_copies SET root_namespace = '42' WHERE id = 'copy-2'");
    expect((await retry(db)).report?.object).toMatchObject({ version: 2 });
  });

  it("counts the copy attempts at the current destination only", async () => {
    const db = database();
    db.exec("UPDATE preservation_intake_runs SET expect = json_object('second_copy_path', 'Old Root/${OBJECT}/') WHERE run_id = 'run-3'");
    expect((await retry(db)).report?.object).toMatchObject({ version: 2, attempts: 1 });
    db.exec("UPDATE preservation_intake_runs SET expect = json_object('second_copy_path', 'Root/${OBJECT}/', 'second_copy_root_namespace', '42') WHERE run_id = 'run-2'");
    expect((await retry(db)).report?.object).toMatchObject({ version: 2, attempts: 0 });
  });

  it("refuses an object whose Dropbox copy at the current destination was retired", async () => {
    const db = database();
    db.exec("UPDATE preservation_copies SET state = 'retired' WHERE id = 'copy-2'");
    expect((await retry(db)).report?.refusals[0]?.reason).toMatch(/retired/);
  });

  it("refuses a federation with no Dropbox second copy", async () => {
    const db = database();
    db.exec("UPDATE federations SET preservation_second_copy_type = NULL, preservation_second_copy_root = NULL WHERE id = 'fed-1'");
    expect((await retry(db)).report?.refusals[0]?.reason).toMatch(/no Dropbox second copy/);
  });

  it("needs --confirm-production to apply to production", async () => {
    expect((await retry(database(), { apply: true, target: "production" })).error?.message).toMatch(/--confirm-production/);
  });
});

// @version v0.11.1
