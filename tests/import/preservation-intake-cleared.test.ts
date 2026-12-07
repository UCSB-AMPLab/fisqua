/**
 * Tests — `fisqua preservation intake-cleared plan|apply`
 *
 * This suite runs the intake-cleared command over an in-memory SQLite
 * database with the tables it reads. It pins that:
 *
 *   - `plan` lists the volume's intake runs held for review, with the
 *     object root a partial version may sit in, and writes nothing;
 *   - `apply` marks each of them cleared, by the acting user, guarded on
 *     every row the plan read, and reads them back: "verified";
 *   - a held run that changes before the apply refuses the whole file;
 *   - a volume with no run held for review, a code no workspace of the
 *     federation holds, a code two workspaces hold (without
 *     `--workspace`), and an actor who may not are refused.
 *
 * Every value here is a test value.
 *
 * @version v0.11.0
 */
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  parseIntakeClearedArgs,
  runPreservationIntakeCleared,
  type IntakeClearedReport,
} from "../../scripts/lib/preservation-cli/intake-cleared";
import { d1Read } from "./d1-limits";

const NOW = 1_795_824_000_000;
const CODE = "co-ahr-not-t009";

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE federations (id TEXT PRIMARY KEY NOT NULL, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, lead_tenant_id TEXT,
      preservation_enabled INTEGER NOT NULL DEFAULT 1, preservation_bucket TEXT);
    CREATE TABLE tenants (id TEXT PRIMARY KEY NOT NULL, slug TEXT NOT NULL, federation_id TEXT, disabled_at INTEGER);
    CREATE TABLE users (id TEXT PRIMARY KEY NOT NULL, email TEXT NOT NULL, name TEXT, tenant_id TEXT NOT NULL,
      is_admin INTEGER DEFAULT 0, is_platform_admin INTEGER DEFAULT 0);
    CREATE TABLE federation_memberships (id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, federation_id TEXT NOT NULL,
      role TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE pipeline_volumes (id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL, reference_code TEXT NOT NULL);
    CREATE TABLE preservation_intake_runs (tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, federation_id TEXT NOT NULL,
      pipeline_volume_id TEXT NOT NULL, ocfl_id TEXT NOT NULL, version INTEGER NOT NULL, status TEXT NOT NULL, error TEXT,
      cleared_at INTEGER, cleared_by TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (tenant_id, run_id));
    INSERT INTO federations (id, slug, name, lead_tenant_id) VALUES ('fed-1', 'testfed', 'Test federation', 't-lead');
    INSERT INTO tenants (id, slug, federation_id) VALUES ('t-lead', 'lead', 'fed-1'), ('t-two', 'two', 'fed-1'), ('t-other', 'other', NULL);
    INSERT INTO users (id, email, name, tenant_id, is_admin, is_platform_admin) VALUES
      ('user-steward', 'steward@example.org', 'Steward', 't-lead', 1, 0),
      ('user-nobody', 'nobody@example.org', 'Nobody', 't-other', 0, 0);
    INSERT INTO pipeline_volumes (id, tenant_id, reference_code) VALUES ('vol-1', 't-lead', '${CODE}');
    INSERT INTO preservation_intake_runs (tenant_id, run_id, federation_id, pipeline_volume_id, ocfl_id, version, status, error, created_at) VALUES
      ('t-lead', 'run-1', 'fed-1', 'vol-1', 'co-ahr/${CODE}', 2, 'needs_review',
        '{"class":"destination","stage":"canonical","message":"partial","object_root":"test-preservation/co-ahr/${CODE}/"}', 10),
      ('t-lead', 'run-0', 'fed-1', 'vol-1', 'co-ahr/${CODE}', 1, 'failed', '{"class":"fixity"}', 5);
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

async function clear(
  db: DatabaseSync,
  opts: { apply?: boolean; volume?: string; email?: string; workspace?: string; beforeApply?: () => void } = {},
): Promise<{ report: IntakeClearedReport | null; written: Map<string, string>; error: Error | null }> {
  const written = new Map<string, string>();
  const argv = [
    "preservation", "intake-cleared", opts.apply ? "apply" : "plan", "--target", "staging", "--federation", "testfed",
    "--volume", opts.volume ?? CODE, "--actor-email", opts.email ?? "steward@example.org",
    ...(opts.workspace ? ["--workspace", opts.workspace] : []),
  ];
  try {
    const report = await runPreservationIntakeCleared(parseIntakeClearedArgs(argv), {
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

const held = (db: DatabaseSync) => db.prepare("SELECT run_id, status, cleared_at, cleared_by FROM preservation_intake_runs ORDER BY run_id").all();

describe("intake-cleared", () => {
  it("plans without writing, listing the runs held and their object roots", async () => {
    const db = database();
    const { report, written } = await clear(db);
    expect(report).toMatchObject({
      outcome: "dry run",
      runs: [{ runId: "run-1", object: `co-ahr/${CODE}`, version: 2, root: `test-preservation/co-ahr/${CODE}/` }],
      refusals: [],
    });
    expect([...written.keys()].some((k) => k.endsWith(".sql"))).toBe(false);
    expect(held(db).every((r: any) => r.cleared_at === null)).toBe(true);
  });

  it("clears the held runs, guarded, and reads them back", async () => {
    const db = database();
    expect((await clear(db, { apply: true })).report?.outcome).toBe("verified");
    expect(held(db)).toEqual([
      { run_id: "run-0", status: "failed", cleared_at: null, cleared_by: null },
      { run_id: "run-1", status: "needs_review", cleared_at: NOW, cleared_by: "user-steward" },
    ]);
  });

  it("refuses the whole file when a held run changes before the apply", async () => {
    const db = database();
    const { error } = await clear(db, { apply: true, beforeApply: () => db.exec("UPDATE preservation_intake_runs SET error = '{}' WHERE run_id = 'run-1'") });
    expect(error).not.toBeNull();
    expect(held(db).every((r: any) => r.cleared_at === null)).toBe(true);
  });

  it("refuses what it cannot clear, and an actor who may not", async () => {
    const none = database();
    none.exec("UPDATE preservation_intake_runs SET status = 'failed'");
    expect((await clear(none)).report?.refusals[0]?.reason).toMatch(/no intake run held for review/);
    expect((await clear(database(), { volume: "co-ahr-not-t010" })).report?.refusals[0]?.reason).toMatch(/no workspace/);
    const twice = database();
    twice.exec(`INSERT INTO pipeline_volumes (id, tenant_id, reference_code) VALUES ('vol-2', 't-two', '${CODE}')`);
    expect((await clear(twice)).report?.refusals[0]?.reason).toMatch(/--workspace/);
    expect((await clear(twice, { workspace: "lead" })).report?.refusals).toEqual([]);
    expect((await clear(database(), { email: "nobody@example.org" })).error?.message).toMatch(/may not/);
  });
});

// @version v0.11.0
