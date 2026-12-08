/**
 * Tests — checking the fixity of OCFL objects' copies from the command line
 *
 * This suite pins `scripts/lib/preservation-cli/check.ts`, the command
 * behind `scripts/fisqua.ts preservation check plan|apply`. The registry
 * is an in-memory SQLite with stand-in `federations`, `tenants`,
 * `users`, `federation_memberships`, `descriptions` and
 * `capture_deliveries` tables, to which the real migrations 0130, 0132,
 * 0133 and 0141 are applied. The OCFL objects are written into a
 * temporary storage root by the OCFL core's own builder
 * (`./preservation-check-fixtures.ts`), registered with rows written
 * here, and read through the local store, which stands for B2 and for
 * Dropbox, or through the rclone store over a fake rclone. Each copy's
 * SQL file is applied as one unit, as `wrangler d1 execute --file`
 * applies it. Nothing here reaches D1, B2, Dropbox or the Keychain.
 *
 *   - plan lists the copies it would check with their ledger status and
 *     head version, reads no object bytes and writes nothing;
 *   - an intact object passes, one event per copy, and the copy's
 *     `head_version_seen` becomes the head;
 *   - one changed byte fails and names the path; a missing content file
 *     and an extra one fail; none of them moves `head_version_seen`;
 *   - a root inventory whose digest is not the registry's is refused:
 *     `stale` when it is an earlier version's, `diverged` otherwise, and
 *     the content is not hashed; a root inventory that the hashsum finds
 *     changed since it was read is `diverged` too, never a pass; a
 *     version's sidecar that is not its inventory's digest fails, and so
 *     does one named for another algorithm, or none; an object
 *     declaration whose text is not `ocfl_object_1.1` and a newline
 *     fails; an
 *     inventory or a listing that cannot
 *     be read, a sidecar that does not match, and a version's inventory
 *     that is not the registered one, fail; a registered root inventory
 *     that is not valid, or not sha256, fails incomplete, so
 *     `--not-checked-since` checks it again; a file of the structure whose
 *     first read failed and that the hashsum read is `partial`, never
 *     `UNREAD`;
 *   - a sha256 digest of the fixity block of the root inventory, or of an
 *     earlier version's inventory, that does not match the file fails
 *     (E093), one that matches passes, a digest of another algorithm the
 *     parser recognises leaves the check `partial`, and a block of one it
 *     does not recognise, null included, is ignored;
 *   - a file of the structure whose first read failed, and whose hash the
 *     pass finds unlike its known digest, fails;
 *   - an interrupted hashsum records `partial`, never a pass; a file
 *     hashed again on its own whose attempt times out, is refused or is
 *     stopped, or a run interrupted between attempts, ends the retries
 *     with that failure's class recorded; a path holding `403` does not
 *     make a failed read a refusal;
 *   - the object changing between the first reads and the hash pass is
 *     `diverged`, never a pass: a declaration changed before the pass, a
 *     sidecar added or a file removed after the listing, an inventory
 *     changed after it was read, a file overwritten at the same size
 *     after its hash was taken (its modification time, or the backend's
 *     id, differs between the two listings);
 *   - a read that fails is recorded by its class (`unreadable`,
 *     `interrupted`, `timeout`, `refused`) and counted; rclone's own text,
 *     paths outside the object and the bucket reach the terminal and the
 *     local report, never the registry;
 *   - `--due` selects only the copies that are due, overdue, never
 *     checked, stale or failing (a partial check among them), so a run
 *     resumed after an interrupted one finishes it;
 *   - a Dropbox copy and a B2 copy are each checked at their own location;
 *     Dropbox is read in the root namespace the federation records, only
 *     the Dropbox copies registered in that namespace are checked, and a
 *     namespace changed before the apply aborts the file;
 *   - a run stopped part way keeps what it wrote, and the next run with
 *     `--not-checked-since` checks only the rest, and again any copy
 *     whose check stopped part way;
 *   - only a platform admin, an admin of the lead workspace or a steward
 *     may check;
 *   - each write is guarded by the rows the plan read: a copy or object
 *     that changes between the plan and its write refuses that write;
 *   - the version rows the plan read are guarded too, and the event and
 *     the copy's update each carry the actor rule, so neither is written
 *     for a user who has lost their standing, guards or not;
 *   - `--due` and `--not-checked-since` read each copy's latest check
 *     from the copy's row, and reach an event only by its id;
 *   - after every apply, each copy's stored latest check is what
 *     `latestCheckOf` gives over the events;
 *   - an apply to production needs `--confirm-production` and a bookmark;
 *   - through the rclone store, `--workers` is rclone's `--transfers` and
 *     `--checkers`, and no key reaches an argument, a file or the output;
 *   - the arguments.
 *
 * Every value here is a test value.
 *
 * @version v0.11.1
 */
import { describe, it, expect } from "vitest";
import { appendFileSync, readFileSync, mkdtempSync, rmSync, writeFileSync, readdirSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { localBagStore, rcloneBagStore, type BagStore, type RcloneExec } from "../../scripts/lib/preservation-cli/rclone";
import { CHECK_METHOD, RETRY_DELAYS_MS, RETRY_LIMIT, parseCheckArgs, runPreservationCheck, exitCodeOf, type CheckReport } from "../../scripts/lib/preservation-cli/check";
import { d1Read } from "./d1-limits";
import { storedAndLedgerChecks } from "../helpers/preservation-latest-check";
import { recordLatestCheckSql } from "../../app/lib/preservation/copy-status-sql";
import { rewriteRootInventory, sha256, writeObject, writeStorageRoot, type WrittenObject } from "./preservation-check-fixtures";

const migrationFile = (name: string) => readFileSync(fileURLToPath(new URL(`../../drizzle/${name}`, import.meta.url)), "utf8");
const migrations = [
  "0130_preservation_registry.sql",
  "0132_preservation_dump_indexes.sql",
  "0133_preservation_unit_per_workspace.sql",
  "0141_preservation_ocfl_registry.sql",
  "0144_federation_dropbox_root_namespace.sql",
  "0146_preservation_copy_namespace.sql",
].map(migrationFile);
const NOW = 1_795_824_000_000; // 2026-11-28
const DAY = 86_400_000;
const BUCKET = "neogranadina-preservation-staging";
const DROPBOX_ROOT = "Preservación";
const T1 = "co-test/co-test-t001";
const T2 = "co-test/co-test-t002";
const T3 = "co-test/co-test-t003";
const CAP = (code: string, n: string) => `captures/${code}/${n}.tif`;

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
    CREATE TABLE capture_deliveries (id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL, UNIQUE (tenant_id, id));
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

interface Fixture {
  root: string;
  objects: Map<string, WrittenObject>;
}

/** A storage root holding T1 (two versions), T2 and T3 (one each), or only those named. */
async function storageRoot(only: string[] = [T1, T2, T3]): Promise<Fixture> {
  const root = mkdtempSync(path.join(tmpdir(), "preservation-check-"));
  writeStorageRoot(root);
  const objects = new Map<string, WrittenObject>();
  const all: Record<string, Array<Record<string, string>>> = {
    [T1]: [
      { [CAP("co-test-t001", "0001")]: "one", [CAP("co-test-t001", "0002")]: "two", "metadata/original-paths.tsv": "a\tb\n" },
      { [CAP("co-test-t001", "0001")]: "one", [CAP("co-test-t001", "0002")]: "two, rescanned", [CAP("co-test-t001", "0003")]: "three",
        "metadata/original-paths.tsv": "a\tb\nc\td\n" },
    ],
    [T2]: [{ [CAP("co-test-t002", "0001")]: "t2 one", [CAP("co-test-t002", "0002")]: "t2 two" }],
    [T3]: [{ [CAP("co-test-t003", "0001")]: "t3 one" }],
  };
  for (const id of only) objects.set(id, await writeObject(root, id, all[id]));
  return { root, objects };
}

const objectRowId = (ocflId: string) => `obj-${ocflId.split("/")[1]}`;
const b2CopyId = (ocflId: string) => `copy-b2-${ocflId.split("/")[1]}`;
const dbxCopyId = (ocflId: string) => `copy-dbx-${ocflId.split("/")[1]}`;

/** Registers each object of the fixture, its versions and a B2 copy (and a Dropbox copy when asked), as registration would. */
function register(db: DatabaseSync, fx: Fixture, opts: { dropbox?: boolean } = {}): void {
  for (const [ocflId, o] of fx.objects) {
    const objectId = objectRowId(ocflId);
    db.prepare(
      "INSERT INTO preservation_objects (id, federation_id, tenant_id, ocfl_id, reference_code, unit_kind, head_version, inventory_sha256, created_at, updated_at) " +
        "VALUES (?, 'fed-1', 't-lead', ?, ?, 'tomo', ?, ?, 1, 1)",
    ).run(objectId, ocflId, ocflId.split("/")[1], o.head, o.inventorySha256.get(o.head)!);
    for (let n = 1; n <= o.head; n++) {
      db.prepare(
        "INSERT INTO preservation_versions (tenant_id, object_id, number, created, message, file_count, byte_count, inventory_sha256, recorded_at) " +
          "VALUES ('t-lead', ?, ?, '2026-11-10T12:00:00Z', 'Capture round', 3, 100, ?, 1)",
      ).run(objectId, n, o.inventorySha256.get(n)!);
    }
    db.prepare(
      "INSERT INTO preservation_copies (id, tenant_id, object_id, location_type, locator, role, state, created_at, updated_at) " +
        "VALUES (?, 't-lead', ?, 'b2', ?, 'canonical', 'present', 1, 1)",
    ).run(b2CopyId(ocflId), objectId, `${BUCKET}/${o.objectPath}/`);
    if (opts.dropbox) {
      db.prepare(
        "INSERT INTO preservation_copies (id, tenant_id, object_id, location_type, locator, role, state, created_at, updated_at) " +
          "VALUES (?, 't-lead', ?, 'dropbox', ?, 'offsite', 'present', 1, 1)",
      ).run(dbxCopyId(ocflId), objectId, `${DROPBOX_ROOT}/${o.objectPath}/`);
    }
  }
}

/** Gives the registry a v2 of `ocflId` that no copy holds. */
function addRegistryVersion(db: DatabaseSync, ocflId: string): void {
  db.exec(`
    INSERT INTO preservation_versions (tenant_id, object_id, number, created, message, file_count, byte_count, inventory_sha256, recorded_at)
      VALUES ('t-lead', '${objectRowId(ocflId)}', 2, '2026-11-20T12:00:00Z', 'Rescan', 1, 10, '${"e".repeat(64)}', 1);
    UPDATE preservation_objects SET head_version = 2, inventory_sha256 = '${"e".repeat(64)}' WHERE id = '${objectRowId(ocflId)}';
  `);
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
    apply?: boolean; root?: string; store?: BagStore; args?: string[]; location?: string; actor?: string;
    target?: "staging" | "production"; confirmProduction?: boolean; now?: number;
    interrupted?: () => boolean; bookmark?: () => string | null;
    /** Records each wait before a file is hashed again; no time passes. */
    waits?: number[];
    /** Sees every statement the run reads with. */
    onRead?: (sql: string) => void;
    /** Replaces the statements applied, as a file altered between its write and its apply would. */
    applyOnly?: (statements: string[]) => string[];
  } = {},
): Promise<CheckRun> {
  const written = new Map<string, string>();
  const applied: string[][] = [];
  const log: string[] = [];
  const location = opts.location ?? `b2:${BUCKET}`;
  const argv = [
    "preservation", "check", opts.apply ? "apply" : "plan",
    "--target", opts.target ?? "staging", "--federation", "testfed", "--actor-email", opts.actor ?? "steward@example.org",
    "--location", location,
    ...(opts.args ?? []),
    ...(opts.confirmProduction ? ["--confirm-production"] : []),
  ];
  let report: CheckReport | null = null;
  let error: Error | null = null;
  try {
    report = await runPreservationCheck(
      parseCheckArgs(argv),
      {
        store: opts.store ?? localBagStore(opts.root!, location),
        rows: async (sql) => {
          opts.onRead?.(sql);
          return d1Read(db, sql);
        },
        writeFile: (p, t) => written.set(p, t),
        createFile: (p, t) => {
          if (written.has(p)) throw new Error(`EEXIST: ${p}`);
          written.set(p, t);
        },
        readFile: (p) => written.get(p) ?? "",
        newId,
        applyFile: (_p, statements) => {
          applied.push(statements);
          applyAsOneUnit(db, opts.applyOnly ? opts.applyOnly(statements) : statements);
        },
        bookmark: opts.bookmark ?? (() => "bookmark-test"),
        interrupted: opts.interrupted,
        sleep: async (ms) => {
          opts.waits?.push(ms);
        },
        now: () => opts.now ?? NOW,
      },
      (line) => log.push(line),
    );
  } catch (err) {
    error = err as Error;
  }
  // Every write keeps each copy's latest full check on its row, as the ledger reads it from the events.
  if (applied.length > 0) {
    const { stored, ledger } = await storedAndLedgerChecks((q) => db.prepare(q).all() as Record<string, unknown>[]);
    expect(stored).toEqual(ledger);
  }
  return { report: report!, written, applied, log, error };
}

const runEvents = (db: DatabaseSync) =>
  (db.prepare(
    "SELECT e.*, o.ocfl_id FROM preservation_events e JOIN preservation_objects o ON o.id = e.object_id " +
      "WHERE e.kind = 'fixity-check' AND e.origin = 'run' ORDER BY o.ocfl_id, e.copy_id",
  ).all() as Array<Record<string, unknown>>);
const eventOf = (db: DatabaseSync, ocflId: string, copyId = b2CopyId(ocflId)) =>
  runEvents(db).find((e) => e.ocfl_id === ocflId && e.copy_id === copyId);
const detailOf = (db: DatabaseSync, ocflId: string, copyId?: string) => JSON.parse(String(eventOf(db, ocflId, copyId)!.detail));
const codesOf = (detail: { problems: Array<{ code: string }> }) => detail.problems.map((p) => p.code);
const seenOf = (db: DatabaseSync, copyId: string) =>
  (db.prepare("SELECT head_version_seen FROM preservation_copies WHERE id = ?").get(copyId) as { head_version_seen: number | null }).head_version_seen;

/** A store that throws on every read, to prove the plan reads no object bytes. */
const noReads = (location: string): BagStore => ({
  location,
  listDirectories: () => { throw new Error("plan read the store"); },
  listObjects: () => { throw new Error("plan read the store"); },
  cat: () => { throw new Error("plan read the store"); },
  hashsum: () => { throw new Error("plan read the store"); },
  hashFile: () => { throw new Error("plan read the store"); },
});

/** The local store, recording each folder it hashes. */
function counting(root: string, location: string): { store: BagStore; hashsums: string[] } {
  const local = localBagStore(root, location);
  const hashsums: string[] = [];
  return { hashsums, store: { ...local, hashsum: (d, o) => { hashsums.push(d); return local.hashsum(d, o); } } };
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

describe("check plan", () => {
  it("lists the copies with their status and head, reads no object bytes and writes nothing", async () => {
    const db = database();
    const fx = await storageRoot();
    register(db, fx);
    const plan = await check(db, { store: noReads(`b2:${BUCKET}`) });
    expect(plan.error).toBeNull();
    expect(plan.report.outcome).toBe("dry run");
    expect(plan.applied).toHaveLength(0);
    expect(runEvents(db)).toHaveLength(0);
    expect(plan.report.copies.map((c) => [c.object, c.status, c.headVersion])).toEqual([
      [T1, "never-checked", 2],
      [T2, "never-checked", 1],
      [T3, "never-checked", 1],
    ]);
    expect(plan.report.method).toBe(CHECK_METHOD);
    expect([...plan.written.keys()].some((k) => k.endsWith(".md"))).toBe(true);
    expect([...plan.written.keys()].some((k) => k.endsWith(".sql"))).toBe(false);
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("selects by --object and by --prefix, and refuses an object that is not registered", async () => {
    const db = database();
    const fx = await storageRoot();
    register(db, fx);
    const two = await check(db, { root: fx.root, args: ["--object", T3, "--object", T1] });
    expect(two.report.copies.map((c) => c.object)).toEqual([T1, T3]);
    const prefixed = await check(db, { root: fx.root, args: ["--prefix", "co-test/co-test-t002"] });
    expect(prefixed.report.copies.map((c) => c.object)).toEqual([T2]);
    const missing = await check(db, { root: fx.root, args: ["--object", "co-test/co-test-t999"] });
    expect(missing.report.outcome).toBe("refused");
    expect(missing.report.refusals[0].reason).toMatch(/not registered/);
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("shows a stale copy and a failing one as such", async () => {
    const db = database();
    const fx = await storageRoot([T2, T3]);
    register(db, fx);
    db.exec(`UPDATE preservation_copies SET head_version_seen = 1 WHERE id = '${b2CopyId(T3)}'`);
    addRegistryVersion(db, T3);
    const local = localBagStore(fx.root, `b2:${BUCKET}`);
    const store: BagStore = { ...local, hashsum: async () => ({ hashes: new Map(), complete: false, error: "interrupted" }) };
    await check(db, { apply: true, store, args: ["--object", T2] });
    const plan = await check(db, { root: fx.root, now: NOW + DAY });
    expect(plan.report.copies.map((c) => [c.object, c.status])).toEqual([[T2, "failing"], [T3, "stale"]]);
    rmSync(fx.root, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// Who may check
// ---------------------------------------------------------------------------

describe("the actor rule", () => {
  it("refuses an actor who may not check the federation's copies", async () => {
    const db = database();
    const fx = await storageRoot([T3]);
    register(db, fx);
    const run = await check(db, { apply: true, root: fx.root, actor: "nobody@example.org" });
    expect(run.error?.message).toMatch(/may not check copies in testfed/);
    expect(runEvents(db)).toHaveLength(0);
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("takes a steward of the federation who is no admin, and records them", async () => {
    const db = database();
    const fx = await storageRoot([T3]);
    register(db, fx);
    db.exec(`
      INSERT INTO users (id, email, name, tenant_id) VALUES ('user-member', 'member@example.org', 'Member', 't-other');
      INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES ('fm-1', 'user-member', 'fed-1', 'steward', 1);
    `);
    const run = await check(db, { apply: true, root: fx.root, actor: "member@example.org" });
    expect(run.error).toBeNull();
    expect(eventOf(db, T3)).toMatchObject({ result: "pass", actor: "user-member" });
    expect(detailOf(db, T3).actorEmail).toBe("member@example.org");
    rmSync(fx.root, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// Apply: the check itself
// ---------------------------------------------------------------------------

describe("check apply", () => {
  it("an intact object passes, one event per copy, and the copy has seen the head", async () => {
    const db = database();
    const fx = await storageRoot();
    register(db, fx);
    const run = await check(db, { apply: true, root: fx.root });
    expect(run.error).toBeNull();
    expect(run.report.outcome).toBe("verified");
    expect(run.applied).toHaveLength(3); // one write per copy
    const events = runEvents(db);
    expect(events).toHaveLength(3);
    for (const e of events) {
      expect(e).toMatchObject({ result: "pass", method: CHECK_METHOD, origin: "run", actor: "user-steward", occurred_at: NOW, source: null });
    }
    expect(eventOf(db, T1)).toMatchObject({ version: 2 });
    const detail = detailOf(db, T1);
    // v1 stores three files; v2 stores three more (0002 rescanned, 0003, the new original-paths.tsv) and reuses 0001.
    expect(detail.files).toMatchObject({ expected: 6, matched: 6, missing: 0, extra: 0, differing: 0, unchecked: 0 });
    expect(detail.inventory).toBe("matches the registry");
    expect(detail.complete).toBe(true);
    expect(detail.bytesRead).toBeGreaterThan(0);
    expect(seenOf(db, b2CopyId(T1))).toBe(2);
    expect(seenOf(db, b2CopyId(T2))).toBe(1);
    expect(run.report.bytesRead).toBe(events.reduce((n, e) => n + JSON.parse(String(e.detail)).bytesRead, 0));
    expect(run.log.some((l) => /bytes read so far/.test(l))).toBe(true);
    expect(exitCodeOf(run.report)).toBe(0);
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("one changed byte fails, names the path, and leaves head_version_seen alone", async () => {
    const db = database();
    const fx = await storageRoot([T1]);
    register(db, fx);
    const changed = `v1/content/${CAP("co-test-t001", "0001")}`;
    const file = path.join(fx.root, fx.objects.get(T1)!.objectPath, changed);
    const bytes = readFileSync(file);
    bytes[0] = bytes[0] ^ 0xff;
    writeFileSync(file, bytes);
    const run = await check(db, { apply: true, root: fx.root });
    expect(eventOf(db, T1)).toMatchObject({ result: "fail" });
    const detail = detailOf(db, T1);
    expect(detail.files).toMatchObject({ differing: 1, matched: 5 });
    expect(detail.first.differing).toEqual([changed]);
    expect(run.log.join("\n")).toContain(changed);
    expect(seenOf(db, b2CopyId(T1))).toBeNull();
    expect(exitCodeOf(run.report)).toBe(1);
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("a missing content file fails", async () => {
    const db = database();
    const fx = await storageRoot([T2]);
    register(db, fx);
    rmSync(path.join(fx.root, fx.objects.get(T2)!.objectPath, "v1/content", CAP("co-test-t002", "0002")));
    await check(db, { apply: true, root: fx.root });
    expect(eventOf(db, T2)).toMatchObject({ result: "fail" });
    const detail = detailOf(db, T2);
    expect(detail.first.missing).toEqual([`v1/content/${CAP("co-test-t002", "0002")}`]);
    expect(detail.files).toMatchObject({ missing: 1, matched: 1 });
    expect(codesOf(detail)).toContain("E092");
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("an extra file fails, in a content directory or at the object root", async () => {
    const db = database();
    const fx = await storageRoot([T2, T3]);
    register(db, fx);
    writeFileSync(path.join(fx.root, fx.objects.get(T2)!.objectPath, "v1/content/captures/co-test-t002/0099.tif"), "extra");
    writeFileSync(path.join(fx.root, fx.objects.get(T3)!.objectPath, "notes.txt"), "extra");
    await check(db, { apply: true, root: fx.root });
    expect(eventOf(db, T2)).toMatchObject({ result: "fail" });
    expect(detailOf(db, T2).first.extra).toEqual(["v1/content/captures/co-test-t002/0099.tif"]);
    expect(codesOf(detailOf(db, T2))).toContain("E023");
    expect(eventOf(db, T3)).toMatchObject({ result: "fail" });
    expect(detailOf(db, T3).first.extra).toEqual(["notes.txt"]);
    expect(codesOf(detailOf(db, T3))).toContain("E001");
    rmSync(fx.root, { recursive: true, force: true });
  });

  describe("an object that changes between the first reads and the hash pass is diverged", () => {
    const cases: Array<[string, string, (dir: string, o: WrittenObject) => void]> = [
      ["a declaration changed before the pass", T3, (dir) => writeFileSync(path.join(dir, "0=ocfl_object_1.1"), "ocfl_object_9.9\n")],
      ["a sidecar added after the listing", T1, (dir) => writeFileSync(path.join(dir, "v1/inventory.json.sha512"), "garbage\n")],
      ["a file removed after the listing", T2, (dir) => rmSync(path.join(dir, "v1/content", CAP("co-test-t002", "0002")))],
      ["an inventory changed after it was read", T1, (dir) => {
        const file = path.join(dir, "v1/inventory.json");
        writeFileSync(file, readFileSync(file, "utf8").replace("Capture round 1", "Capture round X"));
      }],
    ];
    for (const [label, ocflId, change] of cases) {
      it(label, async () => {
        const db = database();
        const fx = await storageRoot([ocflId]);
        register(db, fx);
        const o = fx.objects.get(ocflId)!;
        const local = localBagStore(fx.root, `b2:${BUCKET}`);
        const store: BagStore = {
          ...local,
          async hashsum(dir, opts) {
            change(path.join(fx.root, o.objectPath), o);
            return local.hashsum(dir, opts);
          },
        };
        await check(db, { apply: true, store });
        expect(eventOf(db, ocflId)).toMatchObject({ result: "fail" });
        const detail = detailOf(db, ocflId);
        expect(detail.error).toBe("diverged");
        expect(codesOf(detail)).toContain("DIVERGED");
        expect(seenOf(db, b2CopyId(ocflId))).toBeNull();
        rmSync(fx.root, { recursive: true, force: true });
      });
    }
  });

  it("a file overwritten at the same size after its hash was taken is diverged", async () => {
    const db = database();
    const fx = await storageRoot([T2]);
    register(db, fx);
    const file = path.join(fx.root, fx.objects.get(T2)!.objectPath, "v1/content", CAP("co-test-t002", "0001"));
    const local = localBagStore(fx.root, `b2:${BUCKET}`);
    const store: BagStore = {
      ...local,
      async hashsum(dir, opts) {
        const hashed = await local.hashsum(dir, opts);
        // Overwritten once hashed, while the rest would still be hashing: same size, other bytes, a later time.
        writeFileSync(file, "t2 ONE");
        const later = new Date(Date.now() + 60_000);
        utimesSync(file, later, later);
        return hashed;
      },
    };
    await check(db, { apply: true, store });
    expect(eventOf(db, T2)).toMatchObject({ result: "fail" });
    const detail = detailOf(db, T2);
    expect(detail.error).toBe("diverged");
    expect(detail.first.differing).toEqual([`v1/content/${CAP("co-test-t002", "0001")}`]);
    expect(seenOf(db, b2CopyId(T2))).toBeNull();
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("an interrupted hashsum records partial with what was checked, never a pass", async () => {
    const db = database();
    const fx = await storageRoot([T2]);
    register(db, fx);
    const local = localBagStore(fx.root, `b2:${BUCKET}`);
    const store: BagStore = {
      ...local,
      async hashsum(dir, o) {
        const full = await local.hashsum(dir, o);
        const first = [...full.hashes].find(([p]) => p.includes("/content/"))!;
        return { hashes: new Map([first]), complete: false, error: "rclone hashsum failed (exit 1): interrupted" };
      },
    };
    const run = await check(db, { apply: true, store });
    expect(eventOf(db, T2)).toMatchObject({ result: "partial" });
    const detail = detailOf(db, T2);
    expect(detail.files).toMatchObject({ expected: 2, matched: 1, unchecked: 1, differing: 0 });
    expect(detail.complete).toBe(false);
    expect(detail.error).toBe("interrupted");
    expect(detail.errors).toEqual({ interrupted: 1 });
    expect(JSON.stringify(detail)).not.toContain("rclone hashsum failed");
    expect(seenOf(db, b2CopyId(T2))).toBeNull();
    expect(exitCodeOf(run.report)).toBe(1);
    rmSync(fx.root, { recursive: true, force: true });
  });
});

describe("files the hashsum could not read", () => {
  const DROPBOX_ERROR = "rclone hashsum co-test/co-test-t002/ failed (exit 1): ERROR : v1/content/x.jpg: failed to open file: unexpected error occurred";
  /** The local store, whose hashsum leaves out the first content file, and whose hashFile fails the first `refusals` times. */
  function refusing(root: string, refusals: number, error = DROPBOX_ERROR, fileError = "rclone hashsum failed (exit 1): unexpected error occurred") {
    const local = localBagStore(root, `b2:${BUCKET}`);
    const attempts: string[] = [];
    const store: BagStore = {
      ...local,
      async hashsum(dir, o) {
        const full = await local.hashsum(dir, o);
        const [left] = [...full.hashes.keys()].filter((p) => p.includes("/content/"));
        full.hashes.delete(left);
        return { hashes: full.hashes, complete: false, error };
      },
      async hashFile(key) {
        attempts.push(key);
        if (attempts.length <= refusals) throw new Error(fileError);
        return local.hashFile(key);
      },
    };
    return { store, attempts };
  }

  it("hashes a refused file again on its own, and passes when it matches", async () => {
    const db = database();
    const fx = await storageRoot([T2]);
    register(db, fx);
    const { store, attempts } = refusing(fx.root, 1);
    const waits: number[] = [];
    const run = await check(db, { apply: true, store, waits });
    expect(eventOf(db, T2)).toMatchObject({ result: "pass" });
    const detail = detailOf(db, T2);
    expect(detail.files).toMatchObject({ expected: 2, matched: 2, unchecked: 0 });
    expect(detail).toMatchObject({ complete: true, retried: 1, error: null });
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatch(/^co-test\/co-test-t002\/v1\/content\//);
    expect(waits).toEqual([RETRY_DELAYS_MS[0]]);
    expect(seenOf(db, b2CopyId(T2))).toBe(1);
    expect(run.log.some((l) => l.includes("hashed again on its own: 1"))).toBe(true);
    expect(exitCodeOf(run.report)).toBe(0);
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("records partial when the file is refused on every attempt", async () => {
    const db = database();
    const fx = await storageRoot([T2]);
    register(db, fx);
    const { store, attempts } = refusing(fx.root, 99);
    const waits: number[] = [];
    await check(db, { apply: true, store, waits });
    expect(eventOf(db, T2)).toMatchObject({ result: "partial" });
    expect(detailOf(db, T2)).toMatchObject({ complete: false, retried: 0, error: "unreadable", files: { matched: 1, unchecked: 1 } });
    expect(attempts).toHaveLength(RETRY_DELAYS_MS.length + 1);
    expect(waits).toEqual(RETRY_DELAYS_MS);
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("does not hash again after a stop, a timeout or a refusal", async () => {
    for (const error of ["rclone hashsum failed (exit 130): interrupted", "rclone hashsum failed: i/o timeout", "rclone hashsum failed: 403 Forbidden"]) {
      const db = database();
      const fx = await storageRoot([T2]);
      register(db, fx);
      const { store, attempts } = refusing(fx.root, 0, error);
      await check(db, { apply: true, store });
      expect(eventOf(db, T2)).toMatchObject({ result: "partial" });
      expect(attempts).toEqual([]);
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  for (const [label, fileError, cls] of [
    ["a timeout", "rclone hashsum failed: i/o timeout", "timeout"],
    ["a refusal", "rclone hashsum failed: 403 Forbidden", "refused"],
    ["a stop", "rclone hashsum failed (exit 130): interrupted", "interrupted"],
  ] as const) {
    it(`stops hashing again at ${label} of a file, and records it as ${cls}`, async () => {
      const db = database();
      const fx = await storageRoot([T2]);
      register(db, fx);
      const { store, attempts } = refusing(fx.root, 99, DROPBOX_ERROR, fileError);
      const waits: number[] = [];
      await check(db, { apply: true, store, waits });
      expect(attempts).toHaveLength(1);
      expect(waits).toEqual([]);
      expect(eventOf(db, T2)).toMatchObject({ result: "partial" });
      expect(detailOf(db, T2)).toMatchObject({ complete: false, retried: 0, error: cls, errors: { [cls]: 1 } });
      rmSync(fx.root, { recursive: true, force: true });
    });
  }

  it("stops hashing again when the run is interrupted during a wait, and records it as interrupted", async () => {
    const db = database();
    const fx = await storageRoot([T2]);
    register(db, fx);
    const { store, attempts } = refusing(fx.root, 99);
    const waits: number[] = [];
    await check(db, { apply: true, store, waits, interrupted: () => waits.length > 0 });
    expect(attempts).toHaveLength(1);
    expect(waits).toEqual([RETRY_DELAYS_MS[0]]);
    expect(eventOf(db, T2)).toMatchObject({ result: "partial" });
    expect(detailOf(db, T2)).toMatchObject({ complete: false, retried: 0, error: "interrupted", errors: { interrupted: 1 } });
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("classifies a failed read by rclone's error, not by a path that holds 403", async () => {
    const db = database();
    const fx = await storageRoot([]);
    const id = "co-test/co-test-403";
    fx.objects.set(id, await writeObject(fx.root, id, [{ "captures/403.tif": "four oh three", "captures/timeout.tif": "other" }]));
    register(db, fx);
    const local = localBagStore(fx.root, `b2:${BUCKET}`);
    const attempts: string[] = [];
    const store: BagStore = {
      ...local,
      async hashsum(dir, o) {
        const full = await local.hashsum(dir, o);
        full.hashes.delete("v1/content/captures/403.tif");
        return { hashes: full.hashes, complete: false, error: `rclone hashsum ${dir} failed (exit 1): ERROR : v1/content/captures/403.tif: unexpected error occurred` };
      },
      async hashFile(key) {
        attempts.push(key);
        if (attempts.length === 1) throw new Error(`rclone hashsum ${key} failed (exit 1): ERROR : ${key}: unexpected error occurred`);
        return local.hashFile(key);
      },
    };
    await check(db, { apply: true, store });
    expect(attempts).toHaveLength(2);
    expect(eventOf(db, id)).toMatchObject({ result: "pass" });
    expect(detailOf(db, id)).toMatchObject({ complete: true, retried: 1, error: null });
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("does not hash again when more than RETRY_LIMIT files are left", async () => {
    const db = database();
    const fx = await storageRoot([T2]);
    register(db, fx);
    for (let i = 0; i < RETRY_LIMIT; i++) writeFileSync(path.join(fx.root, "co-test", "co-test-t002", `extra-${i}.txt`), "x");
    const local = localBagStore(fx.root, `b2:${BUCKET}`);
    const attempts: string[] = [];
    const store: BagStore = {
      ...local,
      async hashsum(dir, o) {
        const full = await local.hashsum(dir, o);
        return { hashes: new Map([...full.hashes].filter(([p]) => p === "inventory.json")), complete: false, error: DROPBOX_ERROR };
      },
      async hashFile(key) {
        attempts.push(key);
        return local.hashFile(key);
      },
    };
    await check(db, { apply: true, store });
    expect(attempts).toEqual([]);
    expect(detailOf(db, T2)).toMatchObject({ complete: false, retried: 0 });
    rmSync(fx.root, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// The root inventory against the registry
// ---------------------------------------------------------------------------

describe("the root inventory", () => {
  it("a diverged inventory is refused, as diverged, without hashing the content", async () => {
    const db = database();
    const fx = await storageRoot([T2]);
    register(db, fx);
    const o = fx.objects.get(T2)!;
    rewriteRootInventory(fx.root, o.objectPath, o.inventoryText.replace("Capture round 1", "Capture round 1, edited"));
    const { store, hashsums } = counting(fx.root, `b2:${BUCKET}`);
    await check(db, { apply: true, store });
    expect(eventOf(db, T2)).toMatchObject({ result: "fail" });
    const detail = detailOf(db, T2);
    expect(detail.inventory).toBe("diverged");
    expect(detail.problems[0].message).toMatch(/not the registry's/);
    expect(hashsums).toEqual([]);
    expect(seenOf(db, b2CopyId(T2))).toBeNull();
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("a copy that holds an earlier version's inventory is refused as stale", async () => {
    const db = database();
    const fx = await storageRoot([T1]);
    register(db, fx);
    const o = fx.objects.get(T1)!;
    // The copy still has v1 as its head: its root inventory is v1's, and it has no v2.
    rewriteRootInventory(fx.root, o.objectPath, readFileSync(path.join(fx.root, o.objectPath, "v1/inventory.json"), "utf8"));
    rmSync(path.join(fx.root, o.objectPath, "v2"), { recursive: true, force: true });
    const { store, hashsums } = counting(fx.root, `b2:${BUCKET}`);
    await check(db, { apply: true, store });
    expect(eventOf(db, T1)).toMatchObject({ result: "fail", version: 2 });
    const detail = detailOf(db, T1);
    expect(detail.inventory).toBe("stale");
    expect(detail.inventoryHead).toBe(1);
    expect(hashsums).toEqual([]);
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("a root inventory that cannot be read records fail", async () => {
    const db = database();
    const fx = await storageRoot([T2, T3]);
    register(db, fx);
    rmSync(path.join(fx.root, fx.objects.get(T2)!.objectPath, "inventory.json"));
    const local = localBagStore(fx.root, `b2:${BUCKET}`);
    const store: BagStore = {
      ...local,
      async cat(key) {
        if (key.includes("co-test-t003") && key.endsWith("/inventory.json")) throw new Error("rclone cat failed (exit 1): interrupted");
        return local.cat(key);
      },
    };
    const run = await check(db, { apply: true, store });
    expect(eventOf(db, T2)).toMatchObject({ result: "fail" });
    expect(detailOf(db, T2)).toMatchObject({ inventory: "missing", complete: false });
    expect(eventOf(db, T3)).toMatchObject({ result: "fail" });
    expect(detailOf(db, T3)).toMatchObject({ inventory: "not read", complete: false });
    expect(detailOf(db, T3).error).toBe("interrupted");
    expect(run.report.outcome).toBe("verified");
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("a listing that cannot be read records fail", async () => {
    const db = database();
    const fx = await storageRoot([T3]);
    register(db, fx);
    const local = localBagStore(fx.root, `b2:${BUCKET}`);
    const store: BagStore = { ...local, listObjects: async () => { throw new Error("rclone lsjson failed (exit 3): directory not found"); } };
    const run = await check(db, { apply: true, store });
    expect(eventOf(db, T3)).toMatchObject({ result: "fail" });
    expect(detailOf(db, T3).error).toBe("unreadable");
    expect(String(eventOf(db, T3)!.detail)).not.toContain("directory not found");
    expect(run.log.join("\n")).toContain("directory not found");
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("a sidecar that does not match its inventory fails", async () => {
    const db = database();
    const fx = await storageRoot([T3]);
    register(db, fx);
    writeFileSync(path.join(fx.root, fx.objects.get(T3)!.objectPath, "inventory.json.sha256"), `${"0".repeat(64)} inventory.json\n`);
    await check(db, { apply: true, root: fx.root });
    expect(eventOf(db, T3)).toMatchObject({ result: "fail" });
    expect(codesOf(detailOf(db, T3))).toContain("E060");
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("a root inventory the hashsum finds changed since it was read is diverged, never a pass", async () => {
    const db = database();
    const fx = await storageRoot([T2]);
    register(db, fx);
    const o = fx.objects.get(T2)!;
    const local = localBagStore(fx.root, `b2:${BUCKET}`);
    const store: BagStore = {
      ...local,
      async hashsum(dir, opts) {
        rewriteRootInventory(fx.root, o.objectPath, o.inventoryText.replace("Capture round 1", "Capture round 1, replaced"));
        return local.hashsum(dir, opts);
      },
    };
    await check(db, { apply: true, store });
    expect(eventOf(db, T2)).toMatchObject({ result: "fail" });
    const detail = detailOf(db, T2);
    expect(detail.inventory).toBe("diverged");
    expect(detail.error).toBe("diverged");
    expect(seenOf(db, b2CopyId(T2))).toBeNull();
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("a version's sidecar that is not its inventory's digest fails", async () => {
    const db = database();
    const fx = await storageRoot([T1]);
    register(db, fx);
    writeFileSync(path.join(fx.root, fx.objects.get(T1)!.objectPath, "v1/inventory.json.sha256"), `${"0".repeat(64)} inventory.json\n`);
    await check(db, { apply: true, root: fx.root });
    expect(eventOf(db, T1)).toMatchObject({ result: "fail" });
    const detail = detailOf(db, T1);
    expect(codesOf(detail)).toContain("E060");
    expect(detail.first.differing).toEqual(["v1/inventory.json.sha256"]);
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("an object declaration whose text is not ocfl_object_1.1 fails, even at the same length", async () => {
    const db = database();
    const fx = await storageRoot([T3]);
    register(db, fx);
    writeFileSync(path.join(fx.root, fx.objects.get(T3)!.objectPath, "0=ocfl_object_1.1"), "ocfl_object_9.9\n");
    await check(db, { apply: true, root: fx.root });
    expect(eventOf(db, T3)).toMatchObject({ result: "fail" });
    expect(codesOf(detailOf(db, T3))).toContain("E007");
    expect(seenOf(db, b2CopyId(T3))).toBeNull();
    rmSync(fx.root, { recursive: true, force: true });
  });

  for (const [label, change] of [
    ["named for sha512, holding garbage", (dir: string) => {
      rmSync(path.join(dir, "v1/inventory.json.sha256"));
      writeFileSync(path.join(dir, "v1/inventory.json.sha512"), "garbage\n");
    }],
    ["missing", (dir: string) => rmSync(path.join(dir, "v1/inventory.json.sha256"))],
  ] as const) {
    it(`a version's sidecar ${label} fails`, async () => {
      const db = database();
      const fx = await storageRoot([T1]);
      register(db, fx);
      change(path.join(fx.root, fx.objects.get(T1)!.objectPath));
      await check(db, { apply: true, root: fx.root });
      expect(eventOf(db, T1)).toMatchObject({ result: "fail" });
      expect(codesOf(detailOf(db, T1))).toContain("E058");
      expect(seenOf(db, b2CopyId(T1))).toBeNull();
      rmSync(fx.root, { recursive: true, force: true });
    });
  }

  it("a version's inventory that is not the registered one fails", async () => {
    const db = database();
    const fx = await storageRoot([T1]);
    register(db, fx);
    const v1 = path.join(fx.root, fx.objects.get(T1)!.objectPath, "v1/inventory.json");
    const text = readFileSync(v1, "utf8").replace("Capture round 1", "Capture round one");
    writeFileSync(v1, text);
    writeFileSync(`${v1}.sha256`, `${sha256(text)} inventory.json\n`);
    await check(db, { apply: true, root: fx.root });
    expect(eventOf(db, T1)).toMatchObject({ result: "fail" });
    expect(detailOf(db, T1).first.differing).toEqual(["v1/inventory.json"]);
    rmSync(fx.root, { recursive: true, force: true });
  });

  for (const [label, text] of [
    ["that does not parse", "{ not an inventory\n"],
    ["whose digest algorithm is not sha256", null],
  ] as const) {
    it(`a registered root inventory ${label} fails incomplete, and --not-checked-since checks it again`, async () => {
      const db = database();
      const fx = await storageRoot([T3]);
      const o = fx.objects.get(T3)!;
      const body = text ?? `${JSON.stringify({ ...JSON.parse(o.inventoryText), digestAlgorithm: "sha512" }, null, 2)}\n`;
      o.inventorySha256.set(1, rewriteRootInventory(fx.root, o.objectPath, body));
      register(db, fx);
      await check(db, { apply: true, root: fx.root });
      expect(eventOf(db, T3)).toMatchObject({ result: "fail" });
      expect(detailOf(db, T3)).toMatchObject({ inventory: "matches the registry", complete: false });
      expect(detailOf(db, T3).incomplete.some((r: string) => /the content was not hashed/.test(r))).toBe(true);
      const resumed = await check(db, { root: fx.root, args: ["--not-checked-since", new Date(NOW).toISOString()], now: NOW + 60_000 });
      expect(resumed.report.copies.map((c) => c.object)).toEqual([T3]);
      rmSync(fx.root, { recursive: true, force: true });
    });
  }

  for (const [label, file] of [
    ["the root sidecar", "/inventory.json.sha256"],
    ["a version's inventory", "/v1/inventory.json"],
    ["a version's sidecar", "/v1/inventory.json.sha256"],
    ["the object declaration", "/0=ocfl_object_1.1"],
  ] as const) {
    it(`${label} that cannot be read at first, and that the hashsum reads, is partial, not a fail`, async () => {
      const db = database();
      const fx = await storageRoot([T3]);
      register(db, fx);
      const local = localBagStore(fx.root, `b2:${BUCKET}`);
      let refused = 0;
      const store: BagStore = {
        ...local,
        async cat(key) {
          if (key.endsWith(file) && refused++ === 0) throw new Error("rclone cat failed (exit 1): unexpected error occurred");
          return local.cat(key);
        },
      };
      await check(db, { apply: true, store });
      expect(refused).toBeGreaterThan(0);
      expect(eventOf(db, T3)).toMatchObject({ result: "partial" });
      const detail = detailOf(db, T3);
      expect(codesOf(detail)).not.toContain("UNREAD");
      expect(detail).toMatchObject({ complete: false, error: "unreadable", problemCount: 0 });
      rmSync(fx.root, { recursive: true, force: true });
    });
  }

  for (const [label, file, change, code] of [
    ["a version's inventory", "/v1/inventory.json", (dir: string) => appendFileSync(path.join(dir, "v1/inventory.json"), " "), "REGISTRY-VERSION"],
    ["the object declaration", "/0=ocfl_object_1.1", (dir: string) => writeFileSync(path.join(dir, "0=ocfl_object_1.1"), "ocfl_object_9.9\n"), "E007"],
  ] as const) {
    it(`${label} that cannot be read at first, and that the hashsum finds unlike its known digest, fails`, async () => {
      const db = database();
      const fx = await storageRoot([T1]);
      register(db, fx);
      change(path.join(fx.root, fx.objects.get(T1)!.objectPath));
      const local = localBagStore(fx.root, `b2:${BUCKET}`);
      const store: BagStore = {
        ...local,
        async cat(key) {
          if (key.endsWith(file)) throw new Error("rclone cat failed (exit 1): unexpected error occurred");
          return local.cat(key);
        },
      };
      await check(db, { apply: true, store });
      expect(eventOf(db, T1)).toMatchObject({ result: "fail" });
      const detail = detailOf(db, T1);
      expect(codesOf(detail)).toContain(code);
      expect(codesOf(detail)).not.toContain("UNREAD");
      expect(detail.first.differing).toContain(file.slice(1));
      rmSync(fx.root, { recursive: true, force: true });
    });
  }
});

// ---------------------------------------------------------------------------
// The inventory's fixity block
// ---------------------------------------------------------------------------

describe("the inventory's fixity block", () => {
  /** T3 with `fixity` (built from the content path and its true SHA-256) in its root and v1 inventories, registered so. */
  async function withFixity(fixity: (contentPath: string, digest: string) => Record<string, Record<string, string[]>>) {
    const db = database();
    const fx = await storageRoot([T3]);
    const o = fx.objects.get(T3)!;
    const inv = JSON.parse(o.inventoryText);
    const [[digest, [contentPath]]] = Object.entries(inv.manifest) as Array<[string, string[]]>;
    const text = `${JSON.stringify({ ...inv, fixity: fixity(contentPath, digest) }, null, 2)}\n`;
    rewriteRootInventory(fx.root, `${o.objectPath}/v1`, text);
    o.inventorySha256.set(1, rewriteRootInventory(fx.root, o.objectPath, text));
    register(db, fx);
    return { db, fx, contentPath };
  }

  it("a sha256 fixity digest that does not match the file fails, as a manifest digest would", async () => {
    const { db, fx, contentPath } = await withFixity((p) => ({ sha256: { ["a".repeat(64)]: [p] } }));
    await check(db, { apply: true, root: fx.root });
    expect(eventOf(db, T3)).toMatchObject({ result: "fail" });
    const detail = detailOf(db, T3);
    expect(codesOf(detail)).toContain("E093");
    expect(detail.first.differing).toEqual([contentPath]);
    expect(seenOf(db, b2CopyId(T3))).toBeNull();
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("a sha256 fixity digest that matches passes", async () => {
    const { db, fx } = await withFixity((p, d) => ({ sha256: { [d]: [p] } }));
    await check(db, { apply: true, root: fx.root });
    expect(eventOf(db, T3)).toMatchObject({ result: "pass" });
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("a sha256 fixity digest of an earlier version's inventory that does not match the file fails, though the head's has none", async () => {
    const db = database();
    const fx = await storageRoot([T1]);
    const o = fx.objects.get(T1)!;
    const v1 = path.join(fx.root, o.objectPath, "v1");
    const inv = JSON.parse(readFileSync(path.join(v1, "inventory.json"), "utf8"));
    const [contentPath] = Object.values(inv.manifest as Record<string, string[]>)[0];
    const text = `${JSON.stringify({ ...inv, fixity: { sha256: { ["a".repeat(64)]: [contentPath] } } }, null, 2)}\n`;
    o.inventorySha256.set(1, rewriteRootInventory(fx.root, `${o.objectPath}/v1`, text));
    register(db, fx);
    await check(db, { apply: true, root: fx.root });
    expect(eventOf(db, T1)).toMatchObject({ result: "fail" });
    const detail = detailOf(db, T1);
    expect(codesOf(detail)).toContain("E093");
    expect(detail.first.differing).toEqual([contentPath]);
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("a fixity block of an algorithm the parser does not recognise is ignored, null included", async () => {
    for (const extra of [null, { abc: ["v1/content/x"] }]) {
      const { db, fx } = await withFixity((p, d) => ({ sha256: { [d]: [p] }, crc99: extra as unknown as Record<string, string[]> }));
      const run = await check(db, { apply: true, root: fx.root });
      expect(run.error).toBeNull();
      expect(eventOf(db, T3)).toMatchObject({ result: "pass" });
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  it("a fixity digest of an algorithm the check does not compute is partial, never a pass", async () => {
    const { db, fx } = await withFixity((p, d) => ({ sha256: { [d]: [p] }, md5: { ["b".repeat(32)]: [p] } }));
    await check(db, { apply: true, root: fx.root });
    expect(eventOf(db, T3)).toMatchObject({ result: "partial" });
    const detail = detailOf(db, T3);
    expect(detail.complete).toBe(false);
    expect(detail.incomplete.some((r: string) => /md5/.test(r))).toBe(true);
    expect(seenOf(db, b2CopyId(T3))).toBeNull();
    rmSync(fx.root, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// Dropbox and B2
// ---------------------------------------------------------------------------

describe("locations", () => {
  it("a Dropbox copy and a B2 copy are each checked at their own location", async () => {
    const db = database();
    const fx = await storageRoot([T2]);
    register(db, fx, { dropbox: true });
    const location = `dropbox:${DROPBOX_ROOT}`;
    const plan = await check(db, { location, root: fx.root });
    expect(plan.report.copies.map((c) => [c.object, c.copyId, c.locator])).toEqual([
      [T2, dbxCopyId(T2), `${DROPBOX_ROOT}/${fx.objects.get(T2)!.objectPath}/`],
    ]);
    await check(db, { apply: true, location, root: fx.root });
    expect(runEvents(db).map((e) => [e.copy_id, e.result])).toEqual([[dbxCopyId(T2), "pass"]]);
    expect(detailOf(db, T2, dbxCopyId(T2)).locationType).toBe("dropbox");
    expect(seenOf(db, dbxCopyId(T2))).toBe(1);
    expect(seenOf(db, b2CopyId(T2))).toBeNull();
    await check(db, { apply: true, root: fx.root });
    expect(runEvents(db).map((e) => [e.copy_id, e.result])).toEqual([[b2CopyId(T2), "pass"], [dbxCopyId(T2), "pass"]]);
    expect(seenOf(db, b2CopyId(T2))).toBe(1);
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("reads Dropbox in the federation's root namespace, and a namespace changed before the apply aborts the file", async () => {
    const db = database();
    const fx = await storageRoot([T2]);
    register(db, fx, { dropbox: true });
    db.exec(`UPDATE federations SET preservation_second_copy_type = 'dropbox', preservation_second_copy_root = '${DROPBOX_ROOT}', ` +
      "preservation_second_copy_root_namespace = '42' WHERE id = 'fed-1'");
    const location = `dropbox:${DROPBOX_ROOT}`;
    const store = (rootNamespace: string | null): BagStore => ({ ...localBagStore(fx.root, location), rootNamespace });
    const personal = await check(db, { location, store: store(null) });
    expect(personal.error?.message).toMatch(/root namespace 42, but the store reads in \(none\)/);
    // The copy was registered in the personal space: a check in namespace 42 does not read it there.
    await check(db, { apply: true, location, store: store("42") });
    expect(runEvents(db)).toHaveLength(0);
    db.exec(`UPDATE preservation_copies SET root_namespace = '42' WHERE id = '${dbxCopyId(T2)}'`);
    const changed = await check(db, {
      apply: true, location, store: store("42"),
      applyOnly: (statements) => {
        db.exec("UPDATE federations SET preservation_second_copy_root_namespace = '43' WHERE id = 'fed-1'");
        return statements;
      },
    });
    expect(changed.applied).toHaveLength(1);
    expect(runEvents(db)).toHaveLength(0);
    expect(seenOf(db, dbxCopyId(T2))).toBeNull();
    db.exec("UPDATE federations SET preservation_second_copy_root_namespace = '42' WHERE id = 'fed-1'");
    await check(db, { apply: true, location, store: store("42") });
    expect(runEvents(db).map((e) => [e.copy_id, e.result])).toEqual([[dbxCopyId(T2), "pass"]]);
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("refuses a bucket that is not the federation's", async () => {
    const db = database();
    const fx = await storageRoot([T3]);
    register(db, fx);
    const run = await check(db, { location: "b2:another-bucket", store: noReads("b2:another-bucket") });
    expect(run.error?.message).toMatch(/records neogranadina-preservation-staging/);
    rmSync(fx.root, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// Resuming, and the guard on each write
// ---------------------------------------------------------------------------

describe("a run over many copies", () => {
  it("stopped after the second of three keeps two events, and --not-checked-since checks only the third", async () => {
    const db = database();
    const fx = await storageRoot();
    register(db, fx);
    const { store, hashsums } = counting(fx.root, `b2:${BUCKET}`);
    const first = await check(db, { apply: true, store, interrupted: () => hashsums.length >= 2 });
    expect(first.report.outcome).toBe("stopped during the write");
    expect(runEvents(db).map((e) => e.ocfl_id)).toEqual([T1, T2]);
    expect(first.report.resume).toBe(`--not-checked-since ${new Date(NOW).toISOString()}`);

    hashsums.length = 0;
    const second = await check(db, { apply: true, store, args: ["--not-checked-since", new Date(NOW).toISOString()], now: NOW + 60_000 });
    expect(second.report.copies.map((c) => c.object)).toEqual([T3]);
    expect(second.report.skipped.map((s) => s.object)).toEqual([T1, T2]);
    expect(hashsums).toHaveLength(1);
    expect(runEvents(db).map((e) => e.ocfl_id)).toEqual([T1, T2, T3]);
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("--not-checked-since checks again a copy whose check stopped part way", async () => {
    const db = database();
    const fx = await storageRoot([T2, T3]);
    register(db, fx);
    const local = localBagStore(fx.root, `b2:${BUCKET}`);
    const store: BagStore = {
      ...local,
      async hashsum(dir, o) {
        const full = await local.hashsum(dir, o);
        return dir.includes("co-test-t002") ? { hashes: new Map(), complete: false, error: "interrupted" } : full;
      },
    };
    await check(db, { apply: true, store });
    expect(eventOf(db, T2)).toMatchObject({ result: "partial" });
    const resumed = await check(db, { root: fx.root, args: ["--not-checked-since", new Date(NOW).toISOString()], now: NOW + 60_000 });
    expect(resumed.report.copies.map((c) => c.object)).toEqual([T2]);
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("--due selects the copies that are due, overdue or never checked, and leaves out the ok ones", async () => {
    const db = database();
    const fx = await storageRoot();
    register(db, fx);
    await check(db, { apply: true, root: fx.root, args: ["--object", T1], now: NOW - 400 * DAY }); // due by now
    await check(db, { apply: true, root: fx.root, args: ["--object", T2], now: NOW - 10 * DAY }); // ok
    const due = await check(db, { root: fx.root, args: ["--due"] });
    expect(due.report.copies.map((c) => [c.object, c.status])).toEqual([[T1, "due"], [T3, "never-checked"]]);
    expect(due.report.selection).toContain("--due");
    const prefixed = await check(db, { root: fx.root, args: ["--due", "--prefix", "co-test/co-test-t003"] });
    expect(prefixed.report.copies.map((c) => c.object)).toEqual([T3]);
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("--due and --not-checked-since take a head-version check of v1 as a full pass, and of v2 as none", async () => {
    const db = database();
    const fx = await storageRoot([T3]);
    register(db, fx);
    // Inserted as intake writes them: the event, then the copy's latest check in the same batch.
    const scoped = (id: string, version: number) => db.exec(`
      INSERT INTO preservation_events (id, federation_id, tenant_id, object_id, version, copy_id, kind, result, method, origin, detail,
        occurred_at, recorded_at)
      VALUES ('${id}', 'fed-1', 't-lead', '${objectRowId(T3)}', ${version}, '${b2CopyId(T3)}', 'fixity-check', 'pass', 'ocfl-validate', 'run',
        '{"head":"v${version}","hashed_scope":"head_version","earlier_versions_checked":"presence_and_size"}', ${NOW - DAY}, ${NOW - DAY});
      ${recordLatestCheckSql(id)}
    `);
    scoped("intake-check-v1", 1);
    expect((await check(db, { root: fx.root, args: ["--due"] })).report.copies).toEqual([]);
    const since = new Date(NOW - 2 * DAY).toISOString();
    expect((await check(db, { root: fx.root, args: ["--not-checked-since", since] })).report.copies).toEqual([]);

    const db2 = database();
    register(db2, fx);
    addRegistryVersion(db2, T3);
    db2.exec(`UPDATE preservation_copies SET head_version_seen = 2 WHERE id = '${b2CopyId(T3)}'`);
    db2.exec(`
      INSERT INTO preservation_events (id, federation_id, tenant_id, object_id, version, copy_id, kind, result, method, origin, detail,
        occurred_at, recorded_at)
      VALUES ('intake-check-v2', 'fed-1', 't-lead', '${objectRowId(T3)}', 2, '${b2CopyId(T3)}', 'fixity-check', 'pass', 'ocfl-validate', 'run',
        '{"head":"v2","hashed_scope":"head_version","earlier_versions_checked":"presence_and_size"}', ${NOW - DAY}, ${NOW - DAY});
      ${recordLatestCheckSql("intake-check-v2")}
    `);
    expect((await check(db2, { root: fx.root, args: ["--due"] })).report.copies.map((c) => [c.object, c.status])).toEqual([[T3, "never-checked"]]);
    expect((await check(db2, { root: fx.root, args: ["--not-checked-since", since] })).report.copies.map((c) => c.object)).toEqual([T3]);
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("--due takes a stale copy and a failing one, a partial check included, so a resumed run finishes it", async () => {
    const db = database();
    const fx = await storageRoot([T2, T3]);
    register(db, fx);
    const local = localBagStore(fx.root, `b2:${BUCKET}`);
    const store: BagStore = { ...local, hashsum: async () => ({ hashes: new Map(), complete: false, error: "interrupted" }) };
    await check(db, { apply: true, store, args: ["--object", T2] });
    db.exec(`UPDATE preservation_copies SET head_version_seen = 1 WHERE id = '${b2CopyId(T3)}'`);
    addRegistryVersion(db, T3);
    const due = await check(db, { root: fx.root, args: ["--due"], now: NOW + DAY });
    expect(due.report.copies.map((c) => [c.object, c.status])).toEqual([[T2, "failing"], [T3, "stale"]]);
    const resumed = await check(db, { root: fx.root, args: ["--due", "--not-checked-since", new Date(NOW).toISOString()], now: NOW + DAY });
    expect(resumed.report.copies.map((c) => c.object)).toEqual([T2, T3]);
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("--due and --not-checked-since read each copy's latest check from its row, reaching an event only by its id", async () => {
    const db = database();
    const fx = await storageRoot();
    register(db, fx);
    await check(db, { apply: true, root: fx.root, args: ["--object", T1], now: NOW - 400 * DAY });
    const reads: string[] = [];
    const due = await check(db, { root: fx.root, args: ["--due", "--not-checked-since", new Date(NOW - DAY).toISOString()], onRead: (q) => reads.push(q) });
    expect(due.report.copies.map((c) => [c.object, c.status])).toEqual([[T1, "due"], [T2, "never-checked"], [T3, "never-checked"]]);
    const touching = reads.filter((q) => /preservation_events/.test(q));
    expect(touching.length).toBeGreaterThan(0);
    for (const q of touching) {
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${q}`).all() as Array<{ detail: string }>).map((r) => r.detail);
      const events = plan.filter((d) => /preservation_events| e /.test(d) || /^(SEARCH|SCAN) e\b/.test(d));
      expect({ q, events }).toEqual({ q, events: events.filter((d) => /^SEARCH e USING PRIMARY KEY \(id=\?\)/.test(d)) });
      expect(plan.filter((d) => /^SCAN (preservation_events|e)\b/.test(d))).toEqual([]);
    }
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("a copy that changes between the plan and its write refuses that write", async () => {
    const db = database();
    const fx = await storageRoot();
    register(db, fx);
    const local = localBagStore(fx.root, `b2:${BUCKET}`);
    const store: BagStore = {
      ...local,
      async hashsum(dir, o) {
        if (dir.includes("co-test-t002")) db.exec(`UPDATE preservation_copies SET state = 'missing' WHERE id = '${b2CopyId(T2)}'`);
        return local.hashsum(dir, o);
      },
    };
    const run = await check(db, { apply: true, store });
    expect(runEvents(db).map((e) => e.ocfl_id)).toEqual([T1]);
    expect(run.report.outcome).toBe("not verified");
    expect(run.report.problems.join(" ")).toContain(T2);
    expect(exitCodeOf(run.report)).toBe(1);
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("an object that gains a version between the plan and the write refuses that write", async () => {
    const db = database();
    const fx = await storageRoot([T3]);
    register(db, fx);
    const local = localBagStore(fx.root, `b2:${BUCKET}`);
    const store: BagStore = {
      ...local,
      async hashsum(dir, o) {
        addRegistryVersion(db, T3);
        return local.hashsum(dir, o);
      },
    };
    const run = await check(db, { apply: true, store });
    expect(runEvents(db)).toHaveLength(0);
    expect(seenOf(db, b2CopyId(T3))).toBeNull();
    expect(run.report.outcome).toBe("not verified");
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("a version row that changes between the plan and the write refuses that write", async () => {
    const db = database();
    const fx = await storageRoot([T1]);
    register(db, fx);
    const local = localBagStore(fx.root, `b2:${BUCKET}`);
    const store: BagStore = {
      ...local,
      async hashsum(dir, o) {
        db.exec(`UPDATE preservation_versions SET inventory_sha256 = '${"d".repeat(64)}' WHERE object_id = '${objectRowId(T1)}' AND number = 1`);
        return local.hashsum(dir, o);
      },
    };
    const run = await check(db, { apply: true, store });
    expect(runEvents(db)).toHaveLength(0);
    expect(seenOf(db, b2CopyId(T1))).toBeNull();
    expect(run.report.outcome).toBe("not verified");
    expect(run.report.problems.join(" ")).toContain(T1);
    // The file opens with a guard on each version row the plan read.
    expect(run.applied[0].filter((st) => st.includes("FROM preservation_versions WHERE"))).toHaveLength(2);
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("the event and the copy's update each carry the actor rule, guards or not", async () => {
    const db = database();
    const fx = await storageRoot([T3]);
    register(db, fx);
    const writes = (statements: string[]) =>
      statements.filter((st) => st.startsWith("INSERT INTO preservation_events") || st.startsWith("UPDATE preservation_copies"));
    // The user loses their standing once the file is written, and the file is applied without its guards.
    const run = await check(db, {
      apply: true, root: fx.root,
      applyOnly: (statements) => {
        db.exec("UPDATE users SET is_admin = 0 WHERE id = 'user-steward'");
        return writes(statements);
      },
    });
    // The event, the copy's latest check and its head seen.
    expect(writes(run.applied[0])).toHaveLength(3);
    for (const st of writes(run.applied[0])) expect(st).toContain("ABORT: the acting user may not write this federation");
    expect(runEvents(db)).toHaveLength(0);
    expect(seenOf(db, b2CopyId(T3))).toBeNull();
    expect(run.report.outcome).toBe("not verified");
    expect(run.report.problems.join(" ")).toContain(T3);
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("an apply to production needs --confirm-production and a bookmark before it reads an object", async () => {
    const db = database();
    const fx = await storageRoot([T3]);
    register(db, fx);
    const unconfirmed = await check(db, { apply: true, target: "production", root: fx.root });
    expect(unconfirmed.error?.message).toMatch(/--confirm-production/);
    const noBookmark = await check(db, {
      apply: true, target: "production", confirmProduction: true, bookmark: () => null, store: noReads(`b2:${BUCKET}`),
    });
    expect(noBookmark.error?.message).toMatch(/bookmark/);
    expect(runEvents(db)).toHaveLength(0);
    rmSync(fx.root, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// Through the rclone store
// ---------------------------------------------------------------------------

describe("through the rclone store", () => {
  it("--workers is rclone's --transfers and --checkers, and no key reaches an argument, a file or the output", async () => {
    const KEY_ID = "test-key-id-0001";
    const KEY = "test-application-key-secret";
    const db = database();
    const fx = await storageRoot([T2]);
    register(db, fx);
    const calls: Array<{ args: string[]; env: Record<string, string | undefined> }> = [];
    // A fake rclone over the fixture folder: `fisquaops:<bucket>/<key>` is <root>/<key>.
    const local = localBagStore(fx.root, `b2:${BUCKET}`);
    const objectKey = `${fx.objects.get(T2)!.objectPath}/`;
    const hashes = await local.hashsum(objectKey, { transfers: 1 });
    const hashText = [...hashes.hashes].map(([p, h]) => `${h}  ${p}`).join("\n") + "\n";
    const exec: RcloneExec = (args, env) => {
      calls.push({ args, env });
      const target = args[args.length - 1];
      const dir = path.join(fx.root, target.slice(`fisquaops:${BUCKET}/`.length));
      if (args[2] === "lsjson") {
        const out: Array<{ Path: string; Size: number }> = [];
        const walk = (d: string, rel: string) => {
          for (const name of readdirSync(d)) {
            const f = path.join(d, name);
            const r = rel ? `${rel}/${name}` : name;
            if (statSync(f).isDirectory()) walk(f, r);
            else out.push({ Path: r, Size: statSync(f).size });
          }
        };
        walk(dir, "");
        return Buffer.from(JSON.stringify(out));
      }
      if (args[2] === "cat") return readFileSync(dir);
      if (args[2] === "hashsum") return Buffer.from(hashText);
      throw new Error(`unexpected rclone ${args[2]}`);
    };
    const store = rcloneBagStore(BUCKET, {
      exec,
      keychain: { read: (_s: string, account: string) => (account === "B2_APPLICATION_KEY_ID" ? KEY_ID : KEY) },
      baseEnv: { PATH: "/usr/bin", RCLONE_VERBOSE: "2" },
    });
    const run = await check(db, { apply: true, store, args: ["--object", T2, "--workers", "3"] });
    expect(eventOf(db, T2)).toMatchObject({ result: "pass" });
    const hashsum = calls.find((c) => c.args[2] === "hashsum")!;
    expect(hashsum.args).toEqual([
      "--config", "/dev/null", "hashsum", "sha256", "--download", "--transfers", "3", "--checkers", "3", `fisquaops:${BUCKET}/${objectKey}`,
    ]);
    for (const c of calls) {
      expect(c.args.join(" ")).not.toContain(KEY);
      expect(c.args.join(" ")).not.toContain(KEY_ID);
      expect(c.env.RCLONE_VERBOSE).toBeUndefined();
    }
    const everything = [...run.written.values(), ...run.log, JSON.stringify(runEvents(db))].join("\n");
    expect(everything).not.toContain(KEY);
    expect(everything).not.toContain(KEY_ID);
    rmSync(fx.root, { recursive: true, force: true });
  });

  for (const [stderr, errorClass] of [
    ["ERROR : co-test/co-test-t003/inventory.json: context deadline exceeded (Client.Timeout exceeded)", "timeout"],
    ["ERROR : Failed to lsjson: 403 Forbidden: access denied", "refused"],
    ["ERROR : directory not found", "unreadable"],
  ] as const) {
    it(`a failed rclone read is recorded as ${errorClass}, with no stderr, path or bucket in the registry`, async () => {
      const db = database();
      const fx = await storageRoot([T3]);
      register(db, fx);
      const exec: RcloneExec = (args) => {
        const err = Object.assign(new Error(`Command failed: rclone ${args.join(" ")}`), {
          status: 1, stdout: Buffer.from(""), stderr: Buffer.from(`${stderr} at fisquaops:${BUCKET}/co-other/co-other-x/v1/content/a.tif\n`),
        });
        throw err;
      };
      const store = rcloneBagStore(BUCKET, { exec, keychain: { read: () => "test-value" }, baseEnv: { PATH: "/usr/bin" } });
      const run = await check(db, { apply: true, store });
      expect(eventOf(db, T3)).toMatchObject({ result: "fail" });
      const raw = String(eventOf(db, T3)!.detail);
      const detail = JSON.parse(raw);
      expect(detail.error).toBe(errorClass);
      expect(detail.errors).toEqual({ [errorClass]: 1 });
      for (const leak of [stderr, "fisquaops", BUCKET, "co-other", "rclone", "exit 1"]) expect(raw).not.toContain(leak);
      // The full text reaches the operator's terminal and the local report.
      expect(run.log.join("\n")).toContain(stderr);
      expect([...run.written.entries()].find(([k]) => k.endsWith(".json"))![1]).toContain("co-other-x");
      rmSync(fx.root, { recursive: true, force: true });
    });
  }

  it("rclone output that cannot be parsed is a failed read, recorded fail", async () => {
    const db = database();
    const fx = await storageRoot([T3]);
    register(db, fx);
    const store = rcloneBagStore(BUCKET, { exec: () => Buffer.from("[{not json"), keychain: { read: () => "test-value" }, baseEnv: { PATH: "/usr/bin" } });
    const run = await check(db, { apply: true, store });
    expect(run.error).toBeNull();
    expect(eventOf(db, T3)).toMatchObject({ result: "fail" });
    expect(detailOf(db, T3).error).toBe("unreadable");
    expect(run.log.join("\n")).toMatch(/returned output that could not be read/);
    rmSync(fx.root, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

describe("check arguments", () => {
  const base = ["preservation", "check", "plan", "--target", "staging", "--federation", "f", "--actor-email", "a@example.org",
    "--location", `b2:${BUCKET}`];

  it("take every copy at the location, or --object, or --prefix, not both", () => {
    expect(parseCheckArgs(base).selection).toEqual({ kind: "prefix", prefix: "" });
    expect(parseCheckArgs([...base, "--object", T1, "--object", T2]).selection).toEqual({ kind: "objects", ids: [T1, T2] });
    expect(parseCheckArgs([...base, "--prefix", "co-test"]).selection).toEqual({ kind: "prefix", prefix: "co-test/" });
    expect(() => parseCheckArgs([...base, "--object", T1, "--prefix", "co-test/"])).toThrow(/only one of/);
    expect(parseCheckArgs(base).due).toBe(false);
    expect(parseCheckArgs([...base, "--due", "--prefix", "co-test"]).due).toBe(true);
    expect(() => parseCheckArgs([...base, "--due", "--object", T1])).toThrow(/--due/);
  });

  it("take up to four workers, one by default, and no --method", () => {
    expect(parseCheckArgs(base).workers).toBe(1);
    expect(parseCheckArgs([...base, "--workers", "4"]).workers).toBe(4);
    expect(() => parseCheckArgs([...base, "--workers", "5"])).toThrow(/--workers/);
    expect(() => parseCheckArgs([...base, "--method", "bagit-full"])).toThrow(/Unknown argument: --method/);
  });

  it("take b2:<bucket> or dropbox:<root>, and the Dropbox remote only with Dropbox", () => {
    const at = (loc: string, ...more: string[]) => parseCheckArgs([...base.slice(0, 9), "--location", loc, ...more]);
    expect(at(`dropbox:${DROPBOX_ROOT}`).location).toEqual({ type: "dropbox", root: DROPBOX_ROOT, remote: "dropbox" });
    expect(at(`dropbox:${DROPBOX_ROOT}/`, "--dropbox-remote", "neogranadina").location).toEqual({
      type: "dropbox", root: DROPBOX_ROOT, remote: "neogranadina",
    });
    expect(() => at(`b2:${BUCKET}`, "--dropbox-remote", "x")).toThrow(/--dropbox-remote/);
    expect(() => at("nas:/volume1")).toThrow(/--location/);
    expect(() => at("dropbox:")).toThrow(/--location/);
  });

  it("need the actor, and a --not-checked-since that parses", () => {
    expect(() => parseCheckArgs(base.filter((_a, i) => i !== 7 && i !== 8))).toThrow(/--actor-email/);
    expect(() => parseCheckArgs([...base, "--not-checked-since", "yesterday"])).toThrow(/--not-checked-since/);
    expect(parseCheckArgs([...base, "--not-checked-since", "2026-11-28"]).notCheckedSince).toBe(Date.UTC(2026, 10, 28));
  });
});

// @version v0.11.1
