/**
 * Tests — checking the fixity of registered copies from the command line
 *
 * This suite pins `scripts/lib/preservation-cli/check.ts`, the command
 * behind `scripts/fisqua.ts preservation check plan|apply`. The registry
 * is an in-memory SQLite with stand-in `federations`, `tenants`, `users`,
 * `federation_memberships` and `descriptions` tables, to which the real
 * migrations 0130 and 0133 are applied; the fixture bags under
 * `./fixtures/preservation-bags/` are registered into it by the
 * registration command itself, then checked through the local store, or
 * through a copy of them in a temporary folder that a test alters. Each
 * bag's SQL file is applied as one unit, as `wrangler d1 execute --file`
 * applies it. Nothing here reaches D1, B2, Dropbox or the Keychain.
 *
 *   - plan lists the copies it would check with their ledger status and
 *     size, reads no bag bytes and writes nothing to the database;
 *   - an intact bag passes, by `bagit-full` and by `manifest-compare`;
 *   - one changed byte fails and names the path; a missing payload file
 *     and an extra one fail; a changed tag file fails `bagit-full` and not
 *     `manifest-compare`;
 *   - an interrupted hashsum records `partial` with what was checked, and
 *     never a pass; a file the hashsum read that the listing did not show
 *     is observed, and extra; a listing or a manifest that cannot be read
 *     still records `partial`, with the reason; a payload path with a line
 *     break is `partial`, never a pass, since rclone's line output cannot
 *     carry it, and so is any listed path with a line break that no
 *     manifest names (`fail` where it is also extra); a listed object the hashsum did not hash (a second tag
 *     manifest, `bagit.txt`) is `partial` by either method, never a pass;
 *     rclone output that cannot be parsed is a read failure, `partial`;
 *   - an interrupted check that already found a difference is `fail`
 *     with `complete: false` in its detail, and a resumed run checks it
 *     again;
 *   - each bag's event is written as soon as that bag is checked: a run
 *     over three bags stopped after the second keeps two events, and the
 *     next run, with `--not-checked-since` or `--due`, checks only the
 *     third;
 *   - each write is guarded by the rows the plan read: a copy that changes
 *     between the plan and its write refuses that bag's write;
 *   - a Dropbox copy is checked at its own location, with
 *     `manifest-compare`;
 *   - through the rclone store, no key reaches an argument, a file or the
 *     output;
 *   - the arguments.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect } from "vitest";
import { readFileSync, cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { localBagStore, rcloneBagStore, type BagStore, type RcloneExec } from "../../scripts/lib/preservation-cli/rclone";
import { parseCollectionBags, parseRegisterArgs, runPreservationRegister } from "../../scripts/lib/preservation-cli/register";
import { parseCheckArgs, runPreservationCheck, exitCodeOf, type CheckReport } from "../../scripts/lib/preservation-cli/check";
import { d1Read } from "./d1-limits";

const FIXTURES = fileURLToPath(new URL("./fixtures/preservation-bags", import.meta.url));
const migrationFile = (name: string) => readFileSync(fileURLToPath(new URL(`../../drizzle/${name}`, import.meta.url)), "utf8");
const migrations = ["0130_preservation_registry.sql", "0133_preservation_unit_per_workspace.sql"].map(migrationFile);
const NOW = 1_795_737_600_000; // 2026-11-27
const DAY = 86_400_000;
const BUCKET = "zasqua-preservation";
const COLLECTION = "co-ahr-transition-fondo-notarial\n";
const T003 = "co-ahr-not-t003-captures";
const T003G = "co-ahr-not-t003-captures-2022-24";
const T004 = "co-ahr-not-t004-captures";

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE federations (id TEXT PRIMARY KEY NOT NULL, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, lead_tenant_id TEXT);
    CREATE TABLE tenants (id TEXT PRIMARY KEY NOT NULL, slug TEXT NOT NULL, federation_id TEXT, disabled_at INTEGER);
    CREATE TABLE users (id TEXT PRIMARY KEY NOT NULL, email TEXT NOT NULL, name TEXT, tenant_id TEXT NOT NULL,
      is_admin INTEGER DEFAULT 0, is_platform_admin INTEGER DEFAULT 0);
    CREATE TABLE federation_memberships (id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, federation_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('steward','staff')), created_at INTEGER NOT NULL);
    CREATE TABLE descriptions (id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL, reference_code TEXT NOT NULL);
  `);
  for (const m of migrations) db.exec(m.split("--> statement-breakpoint").join("\n"));
  db.exec(`
    INSERT INTO federations (id, slug, name, lead_tenant_id) VALUES ('fed-1', 'testfed', 'Test federation', 't-lead');
    UPDATE federations SET preservation_enabled = 1, preservation_bucket = '${BUCKET}' WHERE id = 'fed-1';
    INSERT INTO tenants (id, slug, federation_id) VALUES ('t-lead', 'lead', 'fed-1'), ('t-other', 'other', NULL);
    INSERT INTO users (id, email, name, tenant_id, is_admin, is_platform_admin) VALUES
      ('user-steward', 'steward@example.org', 'Steward', 't-lead', 1, 0),
      ('user-nobody', 'nobody@example.org', 'Nobody', 't-other', 0, 0);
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

/** A copy of the fixture bags that a test may alter; `only` keeps just those bags. */
function copyOfFixtures(only?: string[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), "preservation-check-"));
  cpSync(FIXTURES, dir, { recursive: true });
  if (only) {
    for (const name of readdirSync(path.join(dir, "co-ahr"))) {
      if (!only.includes(name)) rmSync(path.join(dir, "co-ahr", name), { recursive: true, force: true });
    }
  }
  return dir;
}

/** Registers the bags under `root` with the registration command, as an operator would. */
async function register(db: DatabaseSync, root: string): Promise<void> {
  const written = new Map<string, string>();
  const args = parseRegisterArgs([
    "preservation", "register", "apply", "--target", "staging", "--federation", "testfed", "--location", `b2:${BUCKET}`,
    "--prefix", "co-ahr/", "--actor-email", "steward@example.org", "--unit-kind", "tomo", "--collection-bags", "c.txt",
  ]);
  const report = await runPreservationRegister(
    args,
    { collectionBags: parseCollectionBags(COLLECTION, "c.txt"), checks: null },
    {
      store: localBagStore(root, `b2:${BUCKET}`),
      rows: async (sql) => d1Read(db, sql),
      writeFile: (p, t) => written.set(p, t),
      createFile: (p, t) => written.set(p, t),
      readFile: (p) => written.get(p) ?? "",
      newId,
      applyFile: (_p, statements) => applyAsOneUnit(db, statements),
      bookmark: () => "bookmark-test",
      now: () => NOW - 400 * DAY,
    },
    () => {},
  );
  expect(report.outcome).toBe("verified");
}

interface CheckRun {
  report: CheckReport;
  written: Map<string, string>;
  applied: string[][];
  log: string[];
  error: Error | null;
}

async function check(
  db: DatabaseSync,
  opts: {
    apply?: boolean; root?: string; store?: BagStore; args?: string[]; method?: string; location?: string;
    target?: "staging" | "production"; confirmProduction?: boolean; now?: number;
    interrupted?: () => boolean; beforeApply?: (statements: string[]) => void; bookmark?: () => string | null;
  } = {},
): Promise<CheckRun> {
  const written = new Map<string, string>();
  const applied: string[][] = [];
  const log: string[] = [];
  const location = opts.location ?? `b2:${BUCKET}`;
  const argv = [
    "preservation", "check", opts.apply ? "apply" : "plan",
    "--target", opts.target ?? "staging", "--federation", "testfed", "--actor-email", "steward@example.org",
    "--location", location, "--method", opts.method ?? "bagit-full",
    ...(opts.args ?? ["--prefix", "co-ahr/"]),
    ...(opts.confirmProduction ? ["--confirm-production"] : []),
  ];
  let report: CheckReport | null = null;
  let error: Error | null = null;
  try {
    report = await runPreservationCheck(
      parseCheckArgs(argv),
      {
        store: opts.store ?? localBagStore(opts.root ?? FIXTURES, location),
        rows: async (sql) => d1Read(db, sql),
        writeFile: (p, t) => written.set(p, t),
        createFile: (p, t) => {
          if (written.has(p)) throw new Error(`EEXIST: ${p}`);
          written.set(p, t);
        },
        readFile: (p) => written.get(p) ?? "",
        newId,
        applyFile: (_p, statements) => {
          opts.beforeApply?.(statements);
          applied.push(statements);
          applyAsOneUnit(db, statements);
        },
        bookmark: opts.bookmark ?? (() => "bookmark-test"),
        interrupted: opts.interrupted,
        now: () => opts.now ?? NOW,
      },
      (line) => log.push(line),
    );
  } catch (err) {
    error = err as Error;
  }
  return { report: report!, written, applied, log, error };
}

const runEvents = (db: DatabaseSync) =>
  (db.prepare(
    "SELECT e.*, b.bag_identifier FROM preservation_events e JOIN preservation_bags b ON b.id = e.bag_id " +
      "WHERE e.kind = 'fixity-check' AND e.origin = 'run' ORDER BY b.bag_identifier",
  ).all() as Array<Record<string, unknown>>);
const eventOf = (db: DatabaseSync, bag: string) => runEvents(db).find((e) => e.bag_identifier === bag);
const detailOf = (db: DatabaseSync, bag: string) => JSON.parse(String(eventOf(db, bag)!.detail));

/** A store that throws on every bag read, to prove the plan reads no bag bytes. */
const noReads = (location: string): BagStore => ({
  location,
  listDirectories: () => { throw new Error("plan read the store"); },
  listObjects: () => { throw new Error("plan read the store"); },
  cat: () => { throw new Error("plan read the store"); },
  hashsum: () => { throw new Error("plan read the store"); },
});

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

describe("check plan", () => {
  it("lists the copies with their status and size, reads no bag bytes and writes nothing", async () => {
    const db = database();
    await register(db, FIXTURES);
    const plan = await check(db, { store: noReads(`b2:${BUCKET}`) });
    expect(plan.error).toBeNull();
    expect(plan.report.outcome).toBe("dry run");
    expect(plan.applied).toHaveLength(0);
    expect(runEvents(db)).toHaveLength(0);
    expect(plan.report.copies.map((c) => [c.identifier, c.status, c.files])).toEqual([
      [T003, "never-checked", 2],
      [T003G, "never-checked", 2],
      [T004, "never-checked", 2],
      ["co-ahr-transition-fondo-notarial", "never-checked", 1],
    ]);
    expect(plan.report.copies.every((c) => typeof c.bytes === "number" && c.bytes > 0)).toBe(true);
    expect(plan.report.totals.selected).toBe(4);
    expect([...plan.written.keys()].some((k) => k.endsWith(".md"))).toBe(true);
    expect([...plan.written.keys()].some((k) => k.endsWith(".sql"))).toBe(false);
    expect(plan.log.join("\n")).toContain(T003);
  });

  it("selects bags by identifier, and refuses one that is not registered", async () => {
    const db = database();
    await register(db, FIXTURES);
    const one = await check(db, { args: ["--bag", T004, "--bag", T003] });
    expect(one.report.copies.map((c) => c.identifier)).toEqual([T003, T004]);
    const missing = await check(db, { args: ["--bag", "co-ahr-not-t999-captures"] });
    expect(missing.report.outcome).toBe("refused");
    expect(missing.report.refusals[0].reason).toMatch(/not registered/);
  });

  it("refuses an actor who may not check the federation's copies", async () => {
    const db = database();
    await register(db, FIXTURES);
    const argv = ["preservation", "check", "plan", "--target", "staging", "--federation", "testfed", "--actor-email", "nobody@example.org",
      "--location", `b2:${BUCKET}`, "--method", "bagit-full", "--due"];
    await expect(runPreservationCheck(parseCheckArgs(argv), {
      store: noReads(`b2:${BUCKET}`), rows: async (sql) => d1Read(db, sql), writeFile: () => {}, createFile: () => {}, readFile: () => "",
      newId, applyFile: () => {}, now: () => NOW,
    }, () => {})).rejects.toThrow(/may not check copies in testfed/);
  });
});

// ---------------------------------------------------------------------------
// Apply: the check itself
// ---------------------------------------------------------------------------

describe("check apply", () => {
  it("an intact bag passes, one event per copy, origin run, by the acting user", async () => {
    const db = database();
    await register(db, FIXTURES);
    const run = await check(db, { apply: true });
    expect(run.error).toBeNull();
    expect(run.report.outcome).toBe("verified");
    expect(run.applied).toHaveLength(4); // one write per bag
    const events = runEvents(db);
    expect(events).toHaveLength(4);
    for (const e of events) {
      expect(e).toMatchObject({ result: "pass", method: "bagit-full", origin: "run", actor: "user-steward", occurred_at: NOW, source: null });
    }
    const detail = detailOf(db, T003);
    expect(detail.files).toMatchObject({ expected: 2, matched: 2, missing: 0, extra: 0, differing: 0, unchecked: 0 });
    expect(detail.actorEmail).toBe("steward@example.org");
    expect(run.report.bytesRead).toBeGreaterThan(0);
    expect(run.log.some((l) => /bytes read so far/.test(l))).toBe(true);
    expect(exitCodeOf(run.report)).toBe(0);
  });

  it("one changed byte fails and names the path", async () => {
    const db = database();
    const root = copyOfFixtures();
    await register(db, root);
    const file = path.join(root, "co-ahr", T003, "data/captures/000002.tif");
    const bytes = readFileSync(file);
    bytes[0] = bytes[0] ^ 0xff;
    writeFileSync(file, bytes);
    const run = await check(db, { apply: true, root, args: ["--bag", T003] });
    expect(eventOf(db, T003)).toMatchObject({ result: "fail" });
    const detail = detailOf(db, T003);
    expect(detail.files).toMatchObject({ differing: 1, matched: 1 });
    expect(detail.first.differing).toEqual(["data/captures/000002.tif"]);
    expect(run.log.join("\n")).toContain("data/captures/000002.tif");
    expect(exitCodeOf(run.report)).toBe(1);
    rmSync(root, { recursive: true, force: true });
  });

  it("a missing file and an extra file fail", async () => {
    const db = database();
    const root = copyOfFixtures();
    await register(db, root);
    rmSync(path.join(root, "co-ahr", T003, "data/captures/000001.tif"));
    writeFileSync(path.join(root, "co-ahr", T004, "data/base/000099.jpg"), "extra");
    await check(db, { apply: true, root, args: ["--bag", T003, "--bag", T004], method: "manifest-compare" });
    expect(eventOf(db, T003)).toMatchObject({ result: "fail", method: "manifest-compare" });
    expect(detailOf(db, T003).first.missing).toEqual(["data/captures/000001.tif"]);
    expect(eventOf(db, T004)).toMatchObject({ result: "fail" });
    expect(detailOf(db, T004).first.extra).toEqual(["data/base/000099.jpg"]);
    rmSync(root, { recursive: true, force: true });
  });

  it("a changed tag file fails bagit-full and not manifest-compare", async () => {
    const db = database();
    const root = copyOfFixtures();
    await register(db, root);
    appendFileSync(path.join(root, "co-ahr", T003, "bag-info.txt"), "Contact-Name: Someone\n");
    await check(db, { apply: true, root, args: ["--bag", T003], method: "manifest-compare" });
    expect(eventOf(db, T003)).toMatchObject({ result: "pass", method: "manifest-compare" });
    await check(db, { apply: true, root, args: ["--bag", T003], method: "bagit-full" });
    const full = runEvents(db).filter((e) => e.method === "bagit-full");
    expect(full).toHaveLength(1);
    expect(full[0].result).toBe("fail");
    expect(JSON.parse(String(full[0].detail)).first.differing).toContain("bag-info.txt");
    rmSync(root, { recursive: true, force: true });
  });

  it("an interrupted hashsum records partial with what was checked, never a pass", async () => {
    const db = database();
    await register(db, FIXTURES);
    const local = localBagStore(FIXTURES, `b2:${BUCKET}`);
    const store: BagStore = {
      ...local,
      async hashsum(dir, o) {
        const full = await local.hashsum(dir, o);
        const [first] = [...full.hashes].filter(([p]) => p.startsWith("data/"));
        return { hashes: new Map([first]), complete: false, error: "rclone hashsum failed (exit 1): interrupted" };
      },
    };
    const run = await check(db, { apply: true, store, args: ["--bag", T003] });
    expect(eventOf(db, T003)).toMatchObject({ result: "partial" });
    const detail = detailOf(db, T003);
    expect(detail.files).toMatchObject({ expected: 2, matched: 1, unchecked: 1, differing: 0 });
    expect(detail.interrupted).toMatch(/interrupted/);
    expect(runEvents(db).some((e) => e.result === "pass")).toBe(false);
    expect(exitCodeOf(run.report)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// What the hashsum observed, read failures, and paths rclone cannot carry
// ---------------------------------------------------------------------------

describe("what the check observes", () => {
  it("a file the hashsum read that the listing did not show is extra, and fails", async () => {
    const db = database();
    await register(db, FIXTURES);
    const local = localBagStore(FIXTURES, `b2:${BUCKET}`);
    const store: BagStore = {
      ...local,
      async hashsum(dir, o) {
        const full = await local.hashsum(dir, o);
        full.hashes.set("data/captures/000003.tif", "c".repeat(64));
        full.hashes.set("metadata/notes.txt", "d".repeat(64));
        return full;
      },
    };
    await check(db, { apply: true, store, args: ["--bag", T003], method: "bagit-full" });
    expect(eventOf(db, T003)).toMatchObject({ result: "fail" });
    expect(detailOf(db, T003).first.extra).toEqual(["data/captures/000003.tif", "metadata/notes.txt"]);
  });

  it("a manifest that cannot be read still records partial, with the reason", async () => {
    const db = database();
    await register(db, FIXTURES);
    const local = localBagStore(FIXTURES, `b2:${BUCKET}`);
    const store: BagStore = {
      ...local,
      async cat(key) {
        if (key.endsWith("manifest-sha256.txt") && !key.endsWith("tagmanifest-sha256.txt")) throw new Error("rclone cat failed (exit 1): interrupted");
        return local.cat(key);
      },
    };
    const run = await check(db, { apply: true, store, args: ["--bag", T003] });
    expect(eventOf(db, T003)).toMatchObject({ result: "partial" });
    const detail = detailOf(db, T003);
    expect(detail.complete).toBe(false);
    expect(detail.interrupted).toMatch(/interrupted/);
    expect(exitCodeOf(run.report)).toBe(1);
  });

  it("a listing that cannot be read still records partial, with the reason", async () => {
    const db = database();
    await register(db, FIXTURES);
    const local = localBagStore(FIXTURES, `b2:${BUCKET}`);
    const store: BagStore = { ...local, listObjects: async () => { throw new Error("rclone lsjson failed (exit 3): directory not found"); } };
    await check(db, { apply: true, store, args: ["--bag", T003] });
    expect(eventOf(db, T003)).toMatchObject({ result: "partial" });
    expect(detailOf(db, T003).interrupted).toMatch(/directory not found/);
  });

  it("an interrupted check that found a difference is fail, incomplete, and a resumed run checks it again", async () => {
    const db = database();
    const root = copyOfFixtures([T003, T004]);
    await register(db, root);
    const file = path.join(root, "co-ahr", T003, "data/captures/000001.tif");
    const bytes = readFileSync(file);
    bytes[0] = bytes[0] ^ 0xff;
    writeFileSync(file, bytes);
    const local = localBagStore(root, `b2:${BUCKET}`);
    const store: BagStore = {
      ...local,
      async hashsum(dir, o) {
        const full = await local.hashsum(dir, o);
        if (!dir.includes(T003)) return full;
        return { hashes: new Map([["data/captures/000001.tif", full.hashes.get("data/captures/000001.tif")!]]), complete: false, error: "interrupted" };
      },
    };
    const first = await check(db, { apply: true, store, args: ["--prefix", "co-ahr/"] });
    expect(eventOf(db, T003)).toMatchObject({ result: "fail" });
    expect(detailOf(db, T003)).toMatchObject({ complete: false, files: { differing: 1, unchecked: 1 } });
    expect(eventOf(db, T004)).toMatchObject({ result: "pass" });
    const since = new Date(NOW).toISOString();
    const resumed = await check(db, { args: ["--prefix", "co-ahr/", "--not-checked-since", since], root, now: NOW + 60_000 });
    expect(first.report.outcome).toBe("verified");
    expect(resumed.report.copies.map((c) => c.identifier)).toEqual([T003]);
    rmSync(root, { recursive: true, force: true });
  });

  it("a payload path with a line break is partial, never a pass", async () => {
    const db = database();
    const root = copyOfFixtures([T003]);
    const bag = path.join(root, "co-ahr", T003);
    await register(db, root);
    // A payload file whose name holds a line break, named in the manifest as BagIt encodes it.
    const odd = "data/captures/0000\n03.tif";
    writeFileSync(path.join(bag, odd), "odd");
    const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
    appendFileSync(path.join(bag, "manifest-sha256.txt"), `${sha("odd")}  data/captures/0000%0A03.tif\n`);
    db.exec(`UPDATE preservation_bags SET manifest_sha256 = '${sha(readFileSync(path.join(bag, "manifest-sha256.txt")))}' WHERE bag_identifier = '${T003}'`);
    await check(db, { apply: true, root, args: ["--bag", T003], method: "manifest-compare" });
    expect(eventOf(db, T003)).toMatchObject({ result: "partial" });
    const detail = detailOf(db, T003);
    expect(detail.complete).toBe(false);
    expect(detail.incomplete).toContain("a path in the bag contains a line break; this command cannot verify it");
    rmSync(root, { recursive: true, force: true });
  });
  for (const method of ["bagit-full", "manifest-compare"]) {
    it(`a listed tagmanifest-sha512.txt the hashsum did not hash is partial by ${method}, never a pass`, async () => {
      const db = database();
      const root = copyOfFixtures([T003]);
      await register(db, root);
      writeFileSync(path.join(root, "co-ahr", T003, "tagmanifest-sha512.txt"), `${"e".repeat(128)}  bagit.txt\n`);
      const local = localBagStore(root, `b2:${BUCKET}`);
      const store: BagStore = {
        ...local,
        async hashsum(dir, o) {
          const full = await local.hashsum(dir, o);
          full.hashes.delete("tagmanifest-sha512.txt");
          return full;
        },
      };
      await check(db, { apply: true, store, args: ["--bag", T003], method });
      expect(eventOf(db, T003)).toMatchObject({ result: "partial" });
      expect(detailOf(db, T003).incomplete.join(" ")).toContain("tagmanifest-sha512.txt");
      rmSync(root, { recursive: true, force: true });
    });

    it(`a bagit.txt the hashsum did not hash is partial by ${method}, never a pass`, async () => {
      const db = database();
      await register(db, FIXTURES);
      const local = localBagStore(FIXTURES, `b2:${BUCKET}`);
      const store: BagStore = {
        ...local,
        async hashsum(dir, o) {
          const full = await local.hashsum(dir, o);
          full.hashes.delete("bagit.txt");
          return full;
        },
      };
      await check(db, { apply: true, store, args: ["--bag", T003], method });
      expect(eventOf(db, T003)).toMatchObject({ result: "partial" });
      expect(detailOf(db, T003)).toMatchObject({ complete: false });
      expect(detailOf(db, T003).incomplete.join(" ")).toContain("bagit.txt");
    });
  }

  for (const method of ["manifest-compare", "bagit-full"]) {
    it(`a listed path with a line break that no manifest names is never a pass, by ${method}`, async () => {
      const db = database();
      const root = copyOfFixtures([T003]);
      await register(db, root);
      mkdirSync(path.join(root, "co-ahr", T003, "metadata"), { recursive: true });
      writeFileSync(path.join(root, "co-ahr", T003, "metadata", "notes\n.txt"), "notes");
      const local = localBagStore(root, `b2:${BUCKET}`);
      const store: BagStore = {
        ...local,
        async hashsum(dir, o) {
          const full = await local.hashsum(dir, o);
          full.hashes.delete("metadata/notes\n.txt");
          return full;
        },
      };
      await check(db, { apply: true, store, args: ["--bag", T003], method });
      // bagit-full also finds the file extra to the tag manifest, so it fails; manifest-compare cannot verify it.
      expect(eventOf(db, T003)).toMatchObject({ result: method === "bagit-full" ? "fail" : "partial" });
      const detail = detailOf(db, T003);
      expect(detail.complete).toBe(false);
      expect(detail.incomplete).toContain("a path in the bag contains a line break; this command cannot verify it");
      rmSync(root, { recursive: true, force: true });
    });
  }

  it("rclone output that cannot be parsed is a read failure, recorded partial", async () => {
    const db = database();
    await register(db, FIXTURES);
    const store = rcloneBagStore(BUCKET, {
      exec: () => Buffer.from("[{not json"),
      keychain: { read: () => "test-value" },
      baseEnv: { PATH: "/usr/bin" },
    });
    const run = await check(db, { apply: true, store, args: ["--bag", T003] });
    expect(run.error).toBeNull();
    expect(eventOf(db, T003)).toMatchObject({ result: "partial" });
    expect(detailOf(db, T003).interrupted).toMatch(/returned output that could not be read/);
  });
});

// ---------------------------------------------------------------------------
// Resuming, and the guard on each write
// ---------------------------------------------------------------------------

describe("a run over many bags", () => {
  it("stopped after the second of three bags keeps two events, and the next run checks only the third", async () => {
    const db = database();
    const root = copyOfFixtures([T003, T003G, T004]);
    await register(db, root);
    let checked = 0;
    const local = localBagStore(root, `b2:${BUCKET}`);
    const store: BagStore = { ...local, hashsum: (d, o) => { checked++; return local.hashsum(d, o); } };
    const first = await check(db, { apply: true, store, interrupted: () => checked >= 2 });
    expect(first.report.outcome).toBe("stopped during the write");
    expect(runEvents(db).map((e) => e.bag_identifier)).toEqual([T003, T003G]);
    expect(first.report.resume).toContain("--not-checked-since");

    checked = 0;
    const since = new Date(NOW).toISOString();
    const second = await check(db, { apply: true, store, args: ["--prefix", "co-ahr/", "--not-checked-since", since], now: NOW + 60_000 });
    expect(second.report.copies.map((c) => c.identifier)).toEqual([T004]);
    expect(checked).toBe(1);
    expect(runEvents(db).map((e) => e.bag_identifier)).toEqual([T003, T003G, T004]);

    // --due finds nothing left: every copy has just passed.
    const due = await check(db, { args: ["--due"], now: NOW + 120_000 });
    expect(due.report.copies).toEqual([]);
    expect(due.report.outcome).toBe("nothing to write");
    rmSync(root, { recursive: true, force: true });
  });

  it("--due selects the copies that are due, overdue or never checked", async () => {
    const db = database();
    const root = copyOfFixtures([T003, T004]);
    await register(db, root);
    await check(db, { apply: true, root, args: ["--bag", T003], now: NOW - 400 * DAY }); // due by now
    await check(db, { apply: true, root, args: ["--bag", T004], now: NOW - 10 * DAY }); // ok
    const due = await check(db, { args: ["--due"], root });
    expect(due.report.copies.map((c) => [c.identifier, c.status])).toEqual([[T003, "due"]]);
    rmSync(root, { recursive: true, force: true });
  });

  it("a copy that changes between the plan and its write refuses that bag's write", async () => {
    const db = database();
    const root = copyOfFixtures([T003, T003G, T004]);
    await register(db, root);
    const local = localBagStore(root, `b2:${BUCKET}`);
    const store: BagStore = {
      ...local,
      async hashsum(dir, o) {
        if (dir.includes(T003G)) {
          db.exec(`UPDATE preservation_copies SET state = 'missing' WHERE locator = '${BUCKET}/co-ahr/${T003G}/'`);
        }
        return local.hashsum(dir, o);
      },
    };
    const run = await check(db, { apply: true, store });
    expect(runEvents(db).map((e) => e.bag_identifier)).toEqual([T003]);
    expect(run.report.outcome).toBe("not verified");
    expect(run.report.problems.join(" ")).toContain(T003G);
    expect(exitCodeOf(run.report)).toBe(1);
    rmSync(root, { recursive: true, force: true });
  });

  it("an apply to production needs --confirm-production and a bookmark before it reads a bag", async () => {
    const db = database();
    await register(db, FIXTURES);
    const unconfirmed = await check(db, { apply: true, target: "production" });
    expect(unconfirmed.error?.message).toMatch(/--confirm-production/);
    const noBookmark = await check(db, {
      apply: true, target: "production", confirmProduction: true, bookmark: () => null, store: noReads(`b2:${BUCKET}`),
    });
    expect(noBookmark.error?.message).toMatch(/bookmark/);
    expect(runEvents(db)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Dropbox
// ---------------------------------------------------------------------------

describe("a Dropbox copy", () => {
  it("is checked at its own location, by manifest-compare", async () => {
    const db = database();
    await register(db, FIXTURES);
    const bag = db.prepare("SELECT id FROM preservation_bags WHERE bag_identifier = ?").get(T003) as { id: string };
    db.exec(
      "INSERT INTO preservation_copies (id, bag_id, location_type, locator, role, object_lock, state, created_at, updated_at) VALUES " +
        `('copy-dbx', '${bag.id}', 'dropbox', 'Copia seguridad AHR/co-ahr/${T003}/', 'offsite', 'none', 'present', 1, 1)`,
    );
    const location = "dropbox:Copia seguridad AHR";
    const plan = await check(db, { location, method: "manifest-compare", args: ["--due"] });
    expect(plan.report.copies.map((c) => [c.identifier, c.locator])).toEqual([[T003, `Copia seguridad AHR/co-ahr/${T003}/`]]);
    await check(db, { apply: true, location, method: "manifest-compare", args: ["--bag", T003] });
    const e = runEvents(db);
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({ copy_id: "copy-dbx", result: "pass", method: "manifest-compare" });
  });
});

// ---------------------------------------------------------------------------
// No key in arguments, files or output
// ---------------------------------------------------------------------------

describe("through the rclone store", () => {
  it("no key reaches an argument, a file or the output", async () => {
    const KEY_ID = "test-key-id-0001";
    const KEY = "test-application-key-secret";
    const db = database();
    await register(db, FIXTURES);
    const calls: Array<{ args: string[]; env: Record<string, string | undefined> }> = [];
    // A fake rclone over the fixture folder: `fisquaops:<bucket>/<key>` is FIXTURES/<key>.
    const local = localBagStore(FIXTURES, `b2:${BUCKET}`);
    const exec: RcloneExec = (args, env) => {
      calls.push({ args, env });
      const target = args[args.length - 1];
      const key = target.slice(`fisquaops:${BUCKET}/`.length);
      const dir = path.join(FIXTURES, key);
      if (args[2] === "lsjson") {
        const out: Array<{ Path: string; Size: number }> = [];
        const walk = (d: string, rel: string) => {
          for (const n of readdirSync(d)) {
            const f = path.join(d, n);
            const r = rel ? `${rel}/${n}` : n;
            if (statSync(f).isDirectory()) walk(f, r);
            else out.push({ Path: r, Size: statSync(f).size });
          }
        };
        walk(dir, "");
        return Buffer.from(JSON.stringify(out));
      }
      if (args[2] === "cat") return readFileSync(dir);
      if (args[2] === "hashsum") {
        const text = (globalThis as { __hashes?: string }).__hashes ?? "";
        return Buffer.from(text);
      }
      throw new Error(`unexpected rclone ${args[2]}`);
    };
    const hashes = await local.hashsum(`co-ahr/${T003}/`, { transfers: 1 });
    (globalThis as { __hashes?: string }).__hashes = [...hashes.hashes].map(([p, h]) => `${h}  ${p}`).join("\n") + "\n";
    const store = rcloneBagStore(BUCKET, {
      exec,
      keychain: { read: (_s: string, account: string) => (account === "B2_APPLICATION_KEY_ID" ? KEY_ID : KEY) },
      baseEnv: { PATH: "/usr/bin", RCLONE_VERBOSE: "2" },
    });
    const run = await check(db, { apply: true, store, args: ["--bag", T003, "--workers", "3"] });
    delete (globalThis as { __hashes?: string }).__hashes;
    expect(eventOf(db, T003)).toMatchObject({ result: "pass" });
    const hashsum = calls.find((c) => c.args[2] === "hashsum")!;
    expect(hashsum.args).toEqual([
      "--config", "/dev/null", "hashsum", "sha256", "--download", "--transfers", "3", "--checkers", "3", `fisquaops:${BUCKET}/co-ahr/${T003}/`,
    ]);
    for (const c of calls) {
      expect(c.args.join(" ")).not.toContain(KEY);
      expect(c.args.join(" ")).not.toContain(KEY_ID);
      expect(c.env.RCLONE_VERBOSE).toBeUndefined();
    }
    const everything = [...run.written.values(), ...run.log, JSON.stringify(runEvents(db))].join("\n");
    expect(everything).not.toContain(KEY);
    expect(everything).not.toContain(KEY_ID);
  });
});

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

describe("check arguments", () => {
  const base = ["preservation", "check", "plan", "--target", "staging", "--federation", "f", "--actor-email", "a@example.org",
    "--location", `b2:${BUCKET}`, "--method", "bagit-full"];

  it("take exactly one selection", () => {
    expect(() => parseCheckArgs(base)).toThrow(/--bag, --prefix or --due/);
    expect(() => parseCheckArgs([...base, "--due", "--prefix", "co-ahr/"])).toThrow(/only one of/);
    expect(parseCheckArgs([...base, "--bag", "a", "--bag", "b"]).selection).toEqual({ kind: "bags", identifiers: ["a", "b"] });
    expect(parseCheckArgs([...base, "--prefix", "co-ahr"]).selection).toEqual({ kind: "prefix", prefix: "co-ahr/" });
  });

  it("take a method and up to four workers, one by default", () => {
    expect(parseCheckArgs([...base, "--due"]).workers).toBe(1);
    expect(parseCheckArgs([...base, "--due", "--workers", "4"]).workers).toBe(4);
    expect(() => parseCheckArgs([...base, "--due", "--workers", "5"])).toThrow(/--workers/);
    expect(() => parseCheckArgs([...base.slice(0, -2), "--method", "rclone-check", "--due"])).toThrow(/--method/);
  });

  it("take b2:<bucket> or dropbox:<root>, and the Dropbox remote only with Dropbox", () => {
    const at = (loc: string, ...more: string[]) => parseCheckArgs([...base.slice(0, 9), "--location", loc, "--method", "manifest-compare", "--due", ...more]);
    expect(at("dropbox:Copia seguridad AHR").location).toEqual({ type: "dropbox", root: "Copia seguridad AHR", remote: "dropbox" });
    expect(at("dropbox:Copia seguridad AHR/", "--dropbox-remote", "neogranadina").location).toEqual({
      type: "dropbox", root: "Copia seguridad AHR", remote: "neogranadina",
    });
    expect(() => at(`b2:${BUCKET}`, "--dropbox-remote", "x")).toThrow(/--dropbox-remote/);
    expect(() => at("nas:/volume1")).toThrow(/--location/);
    expect(() => at("dropbox:")).toThrow(/--location/);
  });
});

// @version v0.10.0
