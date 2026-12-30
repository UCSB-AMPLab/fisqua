/**
 * Tests — migration 0147 under D1
 *
 * This suite runs migration 0147, which adds the preservation hold
 * (`preservation_hold`), under workerd's D1, and runs the statements
 * `scripts/deploy.mjs` sends to set and lift the hold against it. It
 * pins that:
 *
 *   - the file creates the table word for word as the test mirror
 *     (`tests/helpers/db.ts`) has it, so the mirror cannot drift from
 *     the file;
 *   - the file runs again without error over a table that exists, as it
 *     does when `wrangler d1 migrations apply` follows the script's own
 *     run of it, and keeps the row;
 *   - the table holds one row at most (`id` 1), `held` is 0 or 1,
 *     `generation` is 0 or more, and `changed_by` is not empty;
 *   - with no row the hold is off at generation 0; the script's set
 *     statement takes it on only while it is off, one generation on, and
 *     returns that generation, and its lift statement lifts only the
 *     generation it names, each recording when and by whom, and
 *     `readHold` reads them;
 *   - a write fenced to a generation goes through only while the hold is
 *     off at that generation: a whole set and lift moves it on.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, PRESERVATION_HOLD_DDL } from "../helpers/db";
import { migrationStatements, runMigrationFile } from "../helpers/migration-file";
import { readHold } from "../../app/lib/preservation/hold.server";

const FILE = "0147_preservation_hold.sql";
const deploySource = Object.values(
  import.meta.glob("../../scripts/deploy.mjs", { query: "?raw", eager: true, import: "default" }) as Record<string, string>,
)[0];
const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const tableSql = async () =>
  (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'preservation_hold'").first<{ sql: string }>())?.sql;

/** One of the script's hold statements (`HOLD_SET_SQL`, `HOLD_LIFT_SQL`), with its placeholders filled as the script fills them. */
function deployStatement(name: "HOLD_SET_SQL" | "HOLD_LIFT_SQL", at: number, by: string, generation = 0): string {
  const m = deploySource.match(new RegExp(`const ${name} =\\s*("(?:[^"\\\\]|\\\\.)*");`));
  if (!m) throw new Error(`${name} not found in scripts/deploy.mjs`);
  const template = JSON.parse(m[1]) as string;
  return template.replace(":at", String(at)).replace(":by", by).replace(":generation", String(generation));
}
/** Runs a hold statement and returns the generations it gave back. */
const run = async (statement: string) =>
  ((await env.DB.prepare(statement).all<{ generation: number }>()).results ?? []).map((r) => r.generation);
const holdRow = () => env.DB.prepare("SELECT held, generation, changed_at, changed_by FROM preservation_hold").all();

beforeAll(async () => {
  await applyMigrations();
});

beforeEach(async () => {
  await cleanDatabase();
});

describe("migration 0147", () => {
  it("creates the table as the mirror has it", async () => {
    expect(migrationStatements(FILE)).toHaveLength(1);
    expect(norm(migrationStatements(FILE)[0]).replace(/;$/, "")).toBe(norm(PRESERVATION_HOLD_DDL));
    await env.DB.exec("DROP TABLE preservation_hold");
    await runMigrationFile(FILE);
    expect(norm((await tableSql())!)).toBe(norm(PRESERVATION_HOLD_DDL.replace("IF NOT EXISTS ", "")));
  });

  it("runs again over the table it made, and keeps the row", async () => {
    await run(deployStatement("HOLD_SET_SQL", 1000, "deploy:test"));
    await runMigrationFile(FILE);
    expect(await holdRow()).toMatchObject({ results: [{ held: 1, generation: 1, changed_at: 1000, changed_by: "deploy:test" }] });
  });

  it("holds one row at most, with a held of 0 or 1, a generation of 0 or more, and someone who changed it", async () => {
    const insert = (id: number, held: number, by: string, generation = 0) =>
      env.DB.prepare("INSERT INTO preservation_hold (id, held, generation, changed_at, changed_by) VALUES (?, ?, ?, 1, ?)")
        .bind(id, held, generation, by).run();
    await expect(insert(2, 1, "x")).rejects.toThrow(/CHECK/);
    await expect(insert(1, 2, "x")).rejects.toThrow(/CHECK/);
    await expect(insert(1, 1, "")).rejects.toThrow(/CHECK/);
    await expect(insert(1, 1, "x", -1)).rejects.toThrow(/CHECK/);
    await insert(1, 1, "x");
    await expect(insert(1, 0, "x")).rejects.toThrow(/UNIQUE|PRIMARY/);
  });
});

describe("the hold as scripts/deploy.mjs sets and lifts it", () => {
  it("sets it only while it is off, one generation on, and lifts only the generation given", async () => {
    const db = drizzle(env.DB);
    expect(await readHold(db)).toEqual({ held: false, generation: 0 });
    expect(await run(deployStatement("HOLD_SET_SQL", 1000, "deploy:alice"))).toEqual([1]);
    expect(await readHold(db)).toEqual({ held: true, generation: 1 });
    // Set again while on: refused, and the row is as it was.
    expect(await run(deployStatement("HOLD_SET_SQL", 1500, "deploy:bob"))).toEqual([]);
    expect(await holdRow()).toMatchObject({ results: [{ held: 1, generation: 1, changed_at: 1000, changed_by: "deploy:alice" }] });
    // A lift of another generation: refused.
    expect(await run(deployStatement("HOLD_LIFT_SQL", 2000, "deploy:bob", 2))).toEqual([]);
    expect(await readHold(db)).toEqual({ held: true, generation: 1 });
    expect(await run(deployStatement("HOLD_LIFT_SQL", 2000, "deploy:alice", 1))).toEqual([1]);
    expect(await holdRow()).toMatchObject({ results: [{ held: 0, generation: 1, changed_at: 2000, changed_by: "deploy:alice" }] });
    // Lifting again: refused, it is off.
    expect(await run(deployStatement("HOLD_LIFT_SQL", 2500, "deploy:alice", 1))).toEqual([]);
    expect(await run(deployStatement("HOLD_SET_SQL", 3000, "deploy:bob"))).toEqual([2]);
    expect(await readHold(db)).toEqual({ held: true, generation: 2 });
  });

  it("fences writes to a generation: off at it, held or moved on otherwise", async () => {
    const offAt = async (generation: number) =>
      Number((await env.DB.prepare("SELECT NOT EXISTS (SELECT 1 FROM preservation_hold WHERE id = 1 AND (held = 1 OR generation <> ?)) AS off")
        .bind(generation).first<{ off: number }>())!.off);
    expect(await offAt(0)).toBe(1);
    await run(deployStatement("HOLD_SET_SQL", 1000, "deploy:test"));
    expect(await offAt(1)).toBe(0);
    await run(deployStatement("HOLD_LIFT_SQL", 2000, "deploy:test", 1));
    expect([await offAt(0), await offAt(1)]).toEqual([0, 1]);
  });
});

// @version v0.12.0
