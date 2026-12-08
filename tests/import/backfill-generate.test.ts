/**
 * Tests — backfill SQL generator (Module 4)
 *
 * Pins the two required properties of the emitted SQL: it is idempotent
 * (rows whose deterministic PK is already in the ledger are skipped by a
 * `WHERE NOT EXISTS`, with no conflict clause, so the ledger's
 * append-only trigger from migration 0145 is never raised: the suite
 * applies the statements twice to a database carrying that trigger)
 * and a no-op when the acting user is absent (`CROSS JOIN (SELECT id
 * FROM users WHERE email = …)`), with `user_id` never hard-coded. Also checks JSON detail is
 * single-quote-escaped and NULL targets render as SQL NULL.
 *
 * @version v0.11.1
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, expect } from "vitest";
import { generateStatements, partitionRows } from "../../scripts/backfill/generate";
import { BACKFILL_USER_EMAIL, PHASE_13_CREATED_AT_MS } from "../../scripts/backfill/ids";
import type { AuthorityOperationRow } from "../../scripts/backfill/types";

const row = (o: Partial<AuthorityOperationRow>): AuthorityOperationRow => ({
  id: "id-1",
  federation_id: "fed",
  record_type: "entity",
  operation: "resolve",
  source_id: "uuid-1",
  target_id: null,
  detail: { origin: "pipeline-backfill" },
  created_at: PHASE_13_CREATED_AT_MS,
  ...o,
});

/** The text of a migration file in `drizzle/`. */
const migration = (name: string) => readFileSync(path.resolve("drizzle", name), "utf8");

/** A database with 0057's ledger and 0145's trigger on it, an acting user and a federation. */
function ledger(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE federations (id TEXT PRIMARY KEY NOT NULL); CREATE TABLE users (id TEXT PRIMARY KEY NOT NULL, email TEXT NOT NULL UNIQUE);");
  db.exec("INSERT INTO federations VALUES ('fed'); INSERT INTO users VALUES ('u-1', " + `'${BACKFILL_USER_EMAIL}'` + ");");
  db.exec(migration("0057_authority_operations.sql"));
  const trigger = migration("0145_append_only_no_replace.sql")
    .split("--> statement-breakpoint")
    .find((chunk) => chunk.includes("CREATE TRIGGER IF NOT EXISTS authority_operations_no_replace"));
  if (!trigger) throw new Error("0145 has no authority_operations trigger");
  db.exec(trigger);
  return db;
}
const count = (db: DatabaseSync) => (db.prepare("SELECT count(*) AS n FROM authority_operations").get() as { n: number }).n;

describe("backfill/generate generateStatements", () => {
  it("skips ids already in the ledger without a conflict clause, which the append-only trigger would refuse", () => {
    const [sql] = generateStatements([row({})]);
    expect(sql).toMatch(/^INSERT INTO authority_operations/);
    expect(sql).not.toMatch(/OR IGNORE|OR REPLACE|ON CONFLICT/i);
    expect(sql).toContain("WHERE NOT EXISTS (SELECT 1 FROM authority_operations");
  });

  it("applies twice under the append-only trigger: the second apply inserts nothing", () => {
    const db = ledger();
    const rows = [row({ id: "a" }), row({ id: "b", operation: "merge", target_id: "uuid-2" }), row({ id: "c" })];
    for (const s of generateStatements(rows)) db.exec(s);
    expect(count(db)).toBe(3);
    for (const s of generateStatements(rows)) db.exec(s);
    expect(count(db)).toBe(3);
  });

  it("lands only the missing rows of a partial replay, and leaves the rows already there as they were", () => {
    const db = ledger();
    for (const s of generateStatements([row({ id: "a", detail: { origin: "first" } })])) db.exec(s);
    const before = db.prepare("SELECT * FROM authority_operations WHERE id = 'a'").get();
    for (const s of generateStatements([row({ id: "a", detail: { origin: "second" } }), row({ id: "b" })])) db.exec(s);
    expect(count(db)).toBe(2);
    expect(db.prepare("SELECT * FROM authority_operations WHERE id = 'a'").get()).toEqual(before);
  });

  it("keeps the first of two rows with the same id, as a skip on conflict did", () => {
    const db = ledger();
    const stmts = generateStatements([row({ id: "a", source_id: "first" }), row({ id: "a", source_id: "second" })]);
    for (const s of stmts) db.exec(s);
    expect(db.prepare("SELECT source_id FROM authority_operations").all()).toEqual([{ source_id: "first" }]);
  });

  it("inserts nothing when the acting user is absent", () => {
    const db = ledger();
    db.exec("DELETE FROM users");
    for (const s of generateStatements([row({})])) db.exec(s);
    expect(count(db)).toBe(0);
  });

  it("resolves user_id by email at apply time (no hard-coded id)", () => {
    const [sql] = generateStatements([row({})]);
    expect(sql).toContain("CROSS JOIN (SELECT id FROM users WHERE email = 'juan@neogranadina.org')");
    expect(sql).toContain("u.id");
    // user_id must not appear as a literal value in the VALUES tuple.
    expect(sql).not.toMatch(/VALUES[\s\S]*'backfill-rehearsal-user'/);
  });

  it("renders a NULL target as SQL NULL and escapes JSON detail", () => {
    const [sql] = generateStatements([
      row({ detail: { note: "d'Anconia" }, target_id: null }),
    ]);
    expect(sql).toContain("NULL");
    expect(sql).toContain("d''Anconia"); // single quote doubled
  });

  it("carries the import-date constant, not a run date", () => {
    const [sql] = generateStatements([row({})]);
    expect(sql).toContain(String(PHASE_13_CREATED_AT_MS));
  });

  it("splits on the 64 KB headroom budget (D1 cap is ~100 KB)", () => {
    const many: AuthorityOperationRow[] = [];
    for (let i = 0; i < 5000; i++) {
      many.push(row({ id: `id-${i}`, source_id: `uuid-${i}`, detail: { origin: "pipeline-backfill", reasoning: "x".repeat(80) } }));
    }
    const stmts = generateStatements(many);
    expect(stmts.length).toBeGreaterThan(1);
    for (const s of stmts) expect(Buffer.byteLength(s, "utf8")).toBeLessThanOrEqual(65_000);
  });
});

describe("backfill/generate partitionRows", () => {
  const contested = new Set(["uuid-contested"]);

  it("quarantines rows whose source touches a contested production UUID", () => {
    const rows = [
      row({ id: "a", source_id: "uuid-contested" }),
      row({ id: "b", source_id: "uuid-clean" }),
    ];
    const { clean, deferred } = partitionRows(rows, contested);
    expect(clean.map((r) => r.id)).toEqual(["b"]);
    expect(deferred.map((r) => r.id)).toEqual(["a"]);
  });

  it("quarantines rows whose target touches a contested production UUID", () => {
    const rows = [
      row({ id: "m", operation: "merge", source_id: "acc-08032", target_id: "uuid-contested" }),
      row({ id: "n", operation: "merge", source_id: "acc-00001", target_id: "uuid-clean" }),
    ];
    const { clean, deferred } = partitionRows(rows, contested);
    expect(deferred.map((r) => r.id)).toEqual(["m"]);
    expect(clean.map((r) => r.id)).toEqual(["n"]);
  });

  it("keeps everything when nothing is contested", () => {
    const rows = [row({ id: "a" }), row({ id: "b", target_id: "uuid-x" })];
    const { clean, deferred } = partitionRows(rows, new Set());
    expect(clean).toHaveLength(2);
    expect(deferred).toHaveLength(0);
  });
});

// Version: v0.11.1
