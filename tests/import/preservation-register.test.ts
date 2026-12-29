/**
 * Tests — registering OCFL objects in the preservation registry
 *
 * This suite pins `scripts/lib/preservation-cli/register.ts` and
 * `register-read.ts`, the command behind `scripts/fisqua.ts preservation
 * register plan|apply`. Each test builds a storage root in a temporary
 * folder with the OCFL core's builder (`buildInventory`,
 * `serialiseInventory`, the layout's files and the sidecar), read
 * through the local store. The database is an in-memory SQLite with
 * stand-in `federations`, `tenants`, `users`, `federation_memberships`,
 * `descriptions` and `capture_deliveries` tables, to which the real
 * migrations 0130, 0133 and 0141 are applied with foreign keys on; the
 * SQL file the run writes is applied as one unit, as `wrangler d1 execute
 * --file` applies it. Nothing here reaches D1, B2 or the Keychain.
 *
 *   - a valid root and objects register in plan and in apply, with the
 *     exact rows of objects, versions, copies and events; a second apply
 *     writes nothing;
 *   - an object links to the description of its exact code in its
 *     workspace, which the collection prefix's archive segment gives, or
 *     registers unlinked; one described only in another workspace is
 *     refused;
 *   - the storage root and the location are refused unless they are as
 *     Fisqua's are;
 *   - an object is refused for each fault of its inventory, its sidecar,
 *     its listing, its versions' inventories (a manifest that leaves out
 *     a file of the version's content directory among them), its id and
 *     its path;
 *   - a registered object keeps its code and its link once the code of
 *     its description changes, and is read back by the link;
 *   - a registered object whose head grew records the new versions; one
 *     whose earlier version changed, or whose head went backwards, is
 *     refused;
 *   - with a `dropbox:` location, an object already registered gains its
 *     Dropbox copy (offsite, present, having seen the version its root
 *     inventory is) with a `copy-added` event and no check, when that
 *     root inventory is byte for byte the registry's inventory of a
 *     version it holds and the listing is complete; a present copy's head
 *     seen only moves forward; an object whose copy does not verify, or
 *     whose copy there is missing, is refused and nothing is written; the
 *     root must be the federation's second copy root, read in the root
 *     namespace the federation records, and a namespace changed before
 *     the apply aborts the file;
 *   - a checks file row becomes one imported `fixity-check` event against
 *     the copy, and the latest of them is kept on the copy's row whatever
 *     order the file lists them in; after every apply, each copy's stored
 *     latest check is what `latestCheckOf` gives over the events;
 *   - who acts, the actor rule each write carries, and the read-set guard;
 *   - the apply split into SQL files within a budget, each read back, and
 *     a failed file stopping the run;
 *   - production and the arguments.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { storedAndLedgerChecks } from "../helpers/preservation-latest-check";
import { DatabaseSync } from "node:sqlite";
import { buildInventory, serialiseInventory, type BuildVersion } from "../../app/lib/preservation/ocfl/build";
import { OBJECT_DECLARATION, STORAGE_ROOT_DECLARATION } from "../../app/lib/preservation/ocfl/declarations";
import { LAYOUT_CONFIG_PATH, OCFL_LAYOUT_FILE, PRESERVATION_LAYOUT, layoutConfigJson, objectPathFor, ocflLayoutJson } from "../../app/lib/preservation/ocfl/layout";
import { sidecarText } from "../../app/lib/preservation/ocfl/sidecar";
import { localBagStore } from "../../scripts/lib/preservation-cli/rclone";
import {
  ACTOR_RULE_MESSAGE,
  parseChecksFile,
  parseRegisterArgs,
  registryId,
  runPreservationRegister,
  workspaceMatches,
  type RegisterReport,
} from "../../scripts/lib/preservation-cli/register";
import { d1Read } from "./d1-limits";

const migrationFile = (name: string) => readFileSync(fileURLToPath(new URL(`../../drizzle/${name}`, import.meta.url)), "utf8");
const migrations = [
  "0130_preservation_registry.sql", "0133_preservation_unit_per_workspace.sql", "0141_preservation_ocfl_registry.sql",
  "0144_federation_dropbox_root_namespace.sql", "0146_preservation_copy_namespace.sql",
].map(migrationFile);
const NOW = 1_795_824_000_000; // 2026-11-28
const BUCKET = "neogranadina-preservation-staging";
const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

// ---------------------------------------------------------------------------
// The database
// ---------------------------------------------------------------------------

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    PRAGMA foreign_keys = ON;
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
    INSERT INTO tenants (id, slug, federation_id) VALUES ('t-lead', 'neogranadina', 'fed-1'), ('t-member', 'member', 'fed-1'),
      ('t-sbmal', 'sbmal', 'fed-1'), ('t-other', 'other', 'fed-2');
    INSERT INTO federations (id, slug, name, lead_tenant_id) VALUES ('fed-1', 'testfed', 'Test federation', 't-lead'),
      ('fed-2', 'otherfed', 'Other federation', 't-other');
    UPDATE federations SET preservation_enabled = 1, preservation_bucket = '${BUCKET}' WHERE id = 'fed-1';
    INSERT INTO descriptions (id, tenant_id, reference_code) VALUES
      ('d-n1', 't-member', 'co-ahrb-not-n1-001'),
      ('d-near', 't-member', 'co-ahrb-not-n1-02'),
      ('d-ms49', 't-sbmal', 'MS 49'),
      ('d-ms50', 't-member', 'MS 50'),
      ('d-n3-other', 't-other', 'co-ahrb-not-n1-003');
    INSERT INTO users (id, email, name, tenant_id, is_admin, is_platform_admin) VALUES
      ('user-steward', 'steward@example.org', 'Lead admin', 't-lead', 1, 0),
      ('user-member-admin', 'member-admin@example.org', 'Member admin', 't-member', 1, 0),
      ('user-lead-staff', 'staff@example.org', 'Lead staff', 't-lead', 0, 0),
      ('user-platform', 'platform@example.org', 'Platform', 't-other', 0, 1),
      ('user-fed-steward', 'fed-steward@example.org', 'Federation steward', 't-member', 0, 0),
      ('user-fed-staff', 'fed-staff@example.org', 'Federation staff', 't-member', 0, 0);
    INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES
      ('m-1', 'user-fed-steward', 'fed-1', 'steward', 1), ('m-2', 'user-fed-staff', 'fed-1', 'staff', 1);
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

const TABLES = ["preservation_objects", "preservation_versions", "preservation_copies", "preservation_events"];
const EMPTY = { preservation_objects: 0, preservation_versions: 0, preservation_copies: 0, preservation_events: 0 };
const count = (db: DatabaseSync, table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const counts = (db: DatabaseSync) => Object.fromEntries(TABLES.map((t) => [t, count(db, t)]));
const rowsOf = (db: DatabaseSync, sql: string, ...binds: Array<string | number>) => db.prepare(sql).all(...binds) as Record<string, unknown>[];

// ---------------------------------------------------------------------------
// The storage root, built with the OCFL core
// ---------------------------------------------------------------------------

interface FixtureFile {
  logical: string;
  content: string;
}
interface FixtureVersion {
  files: FixtureFile[];
  created?: string;
  message?: string;
  user?: { name: string; address?: string };
}

const USER = { name: "Intake", address: "mailto:intake@example.org" };

function storageRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "ocfl-root-"));
  writeFileSync(path.join(root, STORAGE_ROOT_DECLARATION.name), STORAGE_ROOT_DECLARATION.content);
  writeFileSync(path.join(root, OCFL_LAYOUT_FILE), ocflLayoutJson());
  mkdirSync(path.join(root, path.dirname(LAYOUT_CONFIG_PATH)), { recursive: true });
  writeFileSync(path.join(root, LAYOUT_CONFIG_PATH), layoutConfigJson());
  return root;
}

const buildVersions = (versions: FixtureVersion[]): BuildVersion[] =>
  versions.map((v, i) => ({
    created: v.created ?? `2026-0${i + 1}-01T00:00:00Z`,
    message: v.message ?? `Capture round ${i + 1}`,
    user: v.user ?? USER,
    files: v.files.map((f) => ({ logicalPath: f.logical, contentPath: f.logical, sha256: sha256(f.content) })),
  }));

/**
 * Writes an OCFL object under the root: its declaration, every version's
 * content, inventory and sidecar, and the root inventory and sidecar.
 * `at` places it at another path than the layout gives.
 */
async function writeObject(root: string, id: string, versions: FixtureVersion[], at?: string): Promise<string> {
  const objectPath = at ?? (await objectPathFor(id, PRESERVATION_LAYOUT));
  const dir = path.join(root, objectPath);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, OBJECT_DECLARATION.name), OBJECT_DECLARATION.content);
  const built = buildVersions(versions);
  const contentOf = new Map(versions.flatMap((v) => v.files).map((f) => [sha256(f.content), f.content]));
  let text = "";
  for (let n = 1; n <= built.length; n++) {
    const inventory = buildInventory({ id, versions: built.slice(0, n) });
    text = serialiseInventory(inventory);
    for (const [digest, paths] of Object.entries(inventory.manifest)) {
      for (const p of paths.filter((x) => x.startsWith(`v${n}/`))) {
        mkdirSync(path.join(dir, path.dirname(p)), { recursive: true });
        writeFileSync(path.join(dir, p), contentOf.get(digest)!);
      }
    }
    writeFileSync(path.join(dir, `v${n}`, "inventory.json"), text);
    writeFileSync(path.join(dir, `v${n}`, "inventory.json.sha256"), sidecarText(sha256(text)));
  }
  writeFileSync(path.join(dir, "inventory.json"), text);
  writeFileSync(path.join(dir, "inventory.json.sha256"), sidecarText(sha256(text)));
  return objectPath;
}

/** Rewrites an inventory file through `edit`, and its sidecar to match. */
function editInventory(file: string, edit: (inv: Record<string, any>) => void): void {
  const inv = JSON.parse(readFileSync(file, "utf8"));
  edit(inv);
  const text = `${JSON.stringify(inv, null, 2)}\n`;
  writeFileSync(file, text);
  writeFileSync(`${file}.sha256`, sidecarText(sha256(text)));
}

const N1 = "co-ahrb/co-ahrb-not-n1-001";
const N2 = "co-ahrb/co-ahrb-not-n1-002";
const MS49 = "us-sbmal/MS 49";
const V1: FixtureVersion = {
  files: [
    { logical: "captures/img-0001.tif", content: "image one" },
    { logical: "captures/img-0002.tif", content: "image two!" },
    { logical: "metadata/original-paths.tsv", content: "a\tb\n" },
  ],
  message: "Delivery dl-001",
};
const V2: FixtureVersion = {
  files: [...V1.files, { logical: "captures/img-0003.tif", content: "image three" }],
  message: "Delivery dl-002 (rescan)",
};

async function standardRoot(): Promise<string> {
  const root = storageRoot();
  await writeObject(root, N1, [V1]);
  await writeObject(root, N2, [V1]);
  return root;
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

interface Run {
  report: RegisterReport;
  written: Map<string, string>;
  applied: string[][];
  log: string[];
}

let ids = 0;

async function run(
  db: DatabaseSync,
  root: string,
  opts: {
    apply?: boolean; target?: "staging" | "production"; confirmProduction?: boolean; prefix?: string | null; object?: string;
    checks?: string; unitKind?: string | null; federation?: string; location?: string; storeLocation?: string;
    bookmark?: () => string | null; actorEmail?: string; beforeApply?: (db: DatabaseSync, file: number) => void;
    fileBudget?: { statements: number; bytes: number };
    onRead?: (sql: string) => void;
    /** The Dropbox root namespace the store reads in. */
    rootNamespace?: string | null;
  } = {},
): Promise<Run> {
  const written = new Map<string, string>();
  const applied: string[][] = [];
  const log: string[] = [];
  const argv = [
    "preservation", "register", opts.apply ? "apply" : "plan",
    "--target", opts.target ?? "staging",
    "--federation", opts.federation ?? "testfed",
    "--location", opts.location ?? `b2:${BUCKET}`,
    ...(opts.prefix === null ? [] : ["--prefix", opts.prefix ?? "co-ahrb/"]),
    ...(opts.object !== undefined ? ["--object", opts.object] : []),
    "--actor-email", opts.actorEmail ?? "steward@example.org",
    ...(opts.unitKind === null ? [] : ["--unit-kind", opts.unitKind ?? "tomo"]),
    ...(opts.checks !== undefined ? ["--checks", "checks.csv"] : []),
    ...(opts.confirmProduction ? ["--confirm-production"] : []),
  ];
  const args = parseRegisterArgs(argv);
  const report = await runPreservationRegister(
    args,
    { checks: opts.checks !== undefined ? parseChecksFile(opts.checks, "checks.csv") : null },
    {
      store: {
        ...localBagStore(root, opts.storeLocation ?? `b2:${BUCKET}`),
        ...(opts.rootNamespace !== undefined ? { rootNamespace: opts.rootNamespace } : {}),
      },
      rows: async (sql) => {
        opts.onRead?.(sql);
        return d1Read(db, sql);
      },
      writeFile: (p, text) => written.set(p, text),
      createFile: (p, text) => {
        if (written.has(p)) throw new Error(`EEXIST: ${p} already exists`);
        written.set(p, text);
      },
      readFile: (p) => written.get(p) ?? "",
      newId: () => `0f1e2d3c-0000-4000-8000-${String(++ids).padStart(12, "0")}`,
      applyFile: (_p, statements) => {
        applied.push(statements);
        opts.beforeApply?.(db, applied.length);
        applyAsOneUnit(db, statements);
      },
      bookmark: opts.bookmark ?? (() => "00000001-00000002-00004e2f-test"),
      now: () => NOW,
      ...(opts.fileBudget ? { fileBudget: opts.fileBudget } : {}),
    },
    (line) => log.push(line),
  );
  // Every write keeps each copy's latest full check on its row, as the ledger reads it from the events.
  if (applied.length > 0) {
    const { stored, ledger } = await storedAndLedgerChecks((q) => db.prepare(q).all() as Record<string, unknown>[]);
    expect(stored).toEqual(ledger);
  }
  return { report, written, applied, log };
}

const refusalOf = (report: RegisterReport, ref: string) => report.refusals.find((r) => r.ref === ref)?.reason ?? "";

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

describe("register plan and apply", () => {
  it("plans without writing, applies the exact rows once, and a second apply writes nothing", async () => {
    const db = database();
    const root = await standardRoot();
    const plan = await run(db, root);
    expect(plan.report.outcome).toBe("dry run");
    expect(plan.report.refusals).toEqual([]);
    expect(plan.applied).toHaveLength(0);
    expect(counts(db)).toEqual(EMPTY);
    expect(plan.report.totals).toMatchObject({ objects: 2, register: 2, addVersions: 0, alreadyRegistered: 0, refused: 0, linked: 1, unlinked: 1, versions: 2 });
    expect(plan.report.unlinked).toEqual([N2]);
    expect(plan.report.objects.find((o) => o.ocflId === N1)!.warnings).toEqual(["W004", "W005"]);
    expect([...plan.written.keys()].some((k) => k.endsWith(".md"))).toBe(true);
    expect([...plan.written.keys()].some((k) => k.endsWith(".sql"))).toBe(false);

    const apply = await run(db, root, { apply: true });
    expect(apply.report.outcome).toBe("verified");
    expect(apply.report.problems).toEqual([]);
    expect(apply.applied).toHaveLength(1);
    expect(apply.log.some((l) => l.includes("Bookmark before the apply: 00000001-00000002-00004e2f-test"))).toBe(true);
    expect(counts(db)).toEqual({ preservation_objects: 2, preservation_versions: 2, preservation_copies: 2, preservation_events: 4 });

    const rootText = readFileSync(path.join(root, N1, "inventory.json"));
    const object = rowsOf(db, "SELECT * FROM preservation_objects WHERE ocfl_id = ?", N1)[0];
    expect(object).toEqual({
      id: registryId("object", "fed-1", N1), federation_id: "fed-1", tenant_id: "t-member", ocfl_id: N1,
      reference_code: "co-ahrb-not-n1-001", description_id: "d-n1", unit_kind: "tomo", preservation_scope: 1, publication_scope: 0,
      head_version: 1, digest_algorithm: "sha256", inventory_sha256: sha256(rootText), state: "active", created_at: NOW, updated_at: NOW,
    });
    const oid = String(object.id);
    expect(rowsOf(db, "SELECT * FROM preservation_versions WHERE object_id = ?", oid)).toEqual([{
      tenant_id: "t-member", object_id: oid, number: 1, created: "2026-01-01T00:00:00Z", message: "Delivery dl-001",
      user_name: "Intake", user_address: "mailto:intake@example.org", file_count: 3, byte_count: 9 + 10 + 4, delivery_id: null,
      inventory_sha256: sha256(readFileSync(path.join(root, N1, "v1/inventory.json"))), recorded_at: NOW,
    }]);
    const copy = rowsOf(db, "SELECT * FROM preservation_copies WHERE object_id = ?", oid)[0];
    expect(copy).toEqual({
      id: registryId("copy", oid, "b2", `${BUCKET}/${N1}/`), tenant_id: "t-member", object_id: oid, location_type: "b2",
      locator: `${BUCKET}/${N1}/`, role: "canonical", object_lock: "none", retain_until: null, state: "present",
      head_version_seen: 1, created_at: NOW, updated_at: NOW,
      last_check_event_id: null, last_check_result: null, last_check_at: null, last_check_recorded_at: null, root_namespace: null,
    });
    const events = rowsOf(db, "SELECT * FROM preservation_events WHERE object_id = ? ORDER BY kind", oid);
    expect(events.map(({ detail: _detail, ...rest }) => rest)).toEqual([
      { id: registryId("event", oid, "copy-added", String(copy.id)), federation_id: "fed-1", tenant_id: "t-member", object_id: oid,
        version: 1, copy_id: copy.id, kind: "copy-added", result: null, method: null, origin: "run", source: null, actor: "user-steward",
        occurred_at: NOW, recorded_at: NOW },
      { id: registryId("event", oid, "object-registered", 1), federation_id: "fed-1", tenant_id: "t-member", object_id: oid,
        version: 1, copy_id: null, kind: "object-registered", result: null, method: null, origin: "run", source: null, actor: "user-steward",
        occurred_at: NOW, recorded_at: NOW },
    ]);
    expect(JSON.parse(String(events[1].detail))).toMatchObject({
      actorEmail: "steward@example.org", ocflId: N1, locationType: "b2", head: "v1", listing: { files: 8 },
    });
    // The locator, bucket included, is the copy's; no event records it.
    for (const e of rowsOf(db, "SELECT detail FROM preservation_events")) {
      expect(String(e.detail)).not.toContain(BUCKET);
      expect(JSON.parse(String(e.detail))).not.toHaveProperty("locator");
    }
    // The unlinked object goes to the lead workspace.
    expect(rowsOf(db, "SELECT tenant_id, description_id FROM preservation_objects WHERE ocfl_id = ?", N2)).toEqual([
      { tenant_id: "t-lead", description_id: null },
    ]);

    const again = await run(db, root, { apply: true });
    expect(again.report.outcome).toBe("nothing to write");
    expect(again.applied).toHaveLength(0);
    expect(again.report.totals).toMatchObject({ register: 0, alreadyRegistered: 2 });
    expect(counts(db)).toEqual({ preservation_objects: 2, preservation_versions: 2, preservation_copies: 2, preservation_events: 4 });
  });

  it("reads every collection folder without --prefix, and one object with --object", async () => {
    const db = database();
    const root = await standardRoot();
    await writeObject(root, MS49, [V1]);
    const all = await run(db, root, { prefix: null });
    expect(all.report.objects.map((o) => o.ocflId).sort()).toEqual([N1, N2, MS49].sort());
    const one = await run(db, root, { prefix: null, object: MS49 });
    expect(one.report.objects.map((o) => [o.ocflId, o.path])).toEqual([[MS49, "us-sbmal/MS=u002049"]]);
    await expect(run(db, root, { prefix: null, object: "co-ahrb/co-ahrb-not-n1-404" })).rejects.toThrow(/no object root at co-ahrb\/co-ahrb-not-n1-404\//);
  });

  it("needs a unit kind when it registers an object", async () => {
    await expect(run(database(), await standardRoot(), { unitKind: null })).rejects.toThrow(/--unit-kind is required/);
  });

  it("registers an object that carries W004, W005 and W008, its user a name only", async () => {
    const db = database();
    const root = storageRoot();
    await writeObject(root, N1, [{ ...V1, user: { name: "Intake" } }]);
    const { report } = await run(db, root, { apply: true });
    expect(report.outcome).toBe("verified");
    expect(report.objects[0].warnings).toEqual(["W004", "W005", "W008"]);
    expect(rowsOf(db, "SELECT user_name, user_address FROM preservation_versions")).toEqual([{ user_name: "Intake", user_address: null }]);
  });

  it("lists files under the prefix that lie in no object, and registers the objects beside them", async () => {
    const db = database();
    const root = await standardRoot();
    writeFileSync(path.join(root, "co-ahrb", "README.txt"), "stray");
    const { report } = await run(db, root);
    expect(report.strays).toEqual(["co-ahrb/README.txt"]);
    expect(report.totals).toMatchObject({ register: 2, refused: 0 });
  });
});

describe("workspaces and descriptions", () => {
  it("takes the workspace the archive segment names, and links the description of the exact code there", async () => {
    const db = database();
    const root = storageRoot();
    await writeObject(root, MS49, [V1]);
    const { report } = await run(db, root, { apply: true, prefix: "us-sbmal/" });
    expect(report.outcome).toBe("verified");
    expect(rowsOf(db, "SELECT tenant_id, reference_code, description_id FROM preservation_objects")).toEqual([
      { tenant_id: "t-sbmal", reference_code: "MS 49", description_id: "d-ms49" },
    ]);
    expect(rowsOf(db, "SELECT locator FROM preservation_copies")).toEqual([{ locator: `${BUCKET}/us-sbmal/MS=u002049/` }]);
  });

  it("reads an exact code from the description whose normalised code is the id's segment, not from the segment", async () => {
    const db = database();
    const root = storageRoot();
    await writeObject(root, "us-sbmal/us-sbmal-ms-49", [V1]);
    const { report } = await run(db, root, { apply: true, prefix: "us-sbmal/" });
    expect(report.outcome).toBe("verified");
    expect(rowsOf(db, "SELECT ocfl_id, tenant_id, reference_code, description_id FROM preservation_objects")).toEqual([
      { ocfl_id: "us-sbmal/us-sbmal-ms-49", tenant_id: "t-sbmal", reference_code: "MS 49", description_id: "d-ms49" },
    ]);
    const again = await run(db, root, { prefix: "us-sbmal/" });
    expect(again.report.objects.map((o) => [o.ocflId, o.status])).toEqual([["us-sbmal/us-sbmal-ms-49", "already registered"]]);
  });

  it("reads an exact code from an intake version message when no description has it", async () => {
    const db = database();
    db.exec("DELETE FROM descriptions WHERE id = 'd-ms49'");
    const root = storageRoot();
    await writeObject(root, "us-sbmal/us-sbmal-ms-49", [{ ...V1, message: "Captures of MS 49 from delivery dl-001" }]);
    const { report } = await run(db, root, { apply: true, prefix: "us-sbmal/" });
    expect(report.outcome).toBe("verified");
    expect(rowsOf(db, "SELECT reference_code, description_id FROM preservation_objects")).toEqual([
      { reference_code: "MS 49", description_id: null },
    ]);
  });

  it("keeps the segment as the code when nothing gives an exact one", async () => {
    const db = database();
    db.exec("DELETE FROM descriptions WHERE id = 'd-ms49'");
    const root = storageRoot();
    await writeObject(root, "us-sbmal/us-sbmal-ms-49", [V1]);
    const { report } = await run(db, root, { apply: true, prefix: "us-sbmal/" });
    expect(report.outcome).toBe("verified");
    expect(rowsOf(db, "SELECT reference_code, description_id FROM preservation_objects")).toEqual([
      { reference_code: "us-sbmal-ms-49", description_id: null },
    ]);
  });

  it("refuses an id whose segment two descriptions' codes normalise to", async () => {
    const db = database();
    db.exec("INSERT INTO descriptions (id, tenant_id, reference_code) VALUES ('d-ms49b', 't-sbmal', 'ms  49')");
    const root = storageRoot();
    await writeObject(root, "us-sbmal/us-sbmal-ms-49", [V1]);
    const { report } = await run(db, root, { apply: true, prefix: "us-sbmal/" });
    expect(report.outcome).toBe("refused");
    expect(refusalOf(report, "us-sbmal/us-sbmal-ms-49")).toMatch(/MS 49, ms {2}49/);
    expect(counts(db)).toEqual(EMPTY);
  });

  it("reads an exact co-* code from the normalised segment intake wrote (COL, ahr, Tomo 1)", async () => {
    const db = database();
    db.exec(`
      INSERT INTO tenants (id, slug, federation_id) VALUES ('t-ahr', 'ahr', 'fed-1');
      INSERT INTO descriptions (id, tenant_id, reference_code) VALUES ('d-tomo1', 't-ahr', 'Tomo 1');
    `);
    const root = storageRoot();
    await writeObject(root, "co-ahr/co-ahr-tomo-1", [V1]);
    const { report } = await run(db, root, { apply: true, prefix: "co-ahr/" });
    expect(report.outcome).toBe("verified");
    expect(rowsOf(db, "SELECT ocfl_id, tenant_id, reference_code, description_id FROM preservation_objects")).toEqual([
      { ocfl_id: "co-ahr/co-ahr-tomo-1", tenant_id: "t-ahr", reference_code: "Tomo 1", description_id: "d-tomo1" },
    ]);
  });

  it("matches a description whose code has accents or surrounding whitespace, by the normalisation intake uses", async () => {
    const db = database();
    db.exec(`
      UPDATE descriptions SET reference_code = ' MS 49 ' WHERE id = 'd-ms49';
      INSERT INTO descriptions (id, tenant_id, reference_code) VALUES ('d-ed1', 't-sbmal', 'E\u0301dition 1');
    `);
    const root = storageRoot();
    await writeObject(root, "us-sbmal/us-sbmal-ms-49", [V1]);
    await writeObject(root, "us-sbmal/us-sbmal-edition-1", [V1]);
    const { report } = await run(db, root, { apply: true, prefix: "us-sbmal/" });
    expect(report.outcome).toBe("verified");
    expect(rowsOf(db, "SELECT ocfl_id, reference_code, description_id FROM preservation_objects ORDER BY description_id")).toEqual([
      { ocfl_id: "us-sbmal/us-sbmal-edition-1", reference_code: "E\u0301dition 1", description_id: "d-ed1" },
      { ocfl_id: "us-sbmal/us-sbmal-ms-49", reference_code: " MS 49 ", description_id: "d-ms49" },
    ]);
  });

  it("matches a code with an \u00f1 to the id whose segment strips it", async () => {
    const db = database();
    db.exec("INSERT INTO descriptions (id, tenant_id, reference_code) VALUES ('d-ano', 't-sbmal', 'A\u00f1o 1810')");
    const root = storageRoot();
    await writeObject(root, "us-sbmal/us-sbmal-ano-1810", [V1]);
    const { report } = await run(db, root, { apply: true, prefix: "us-sbmal/" });
    expect(report.outcome).toBe("verified");
    expect(rowsOf(db, "SELECT reference_code, description_id FROM preservation_objects")).toEqual([
      { reference_code: "A\u00f1o 1810", description_id: "d-ano" },
    ]);
  });

  it("matches compatibility characters by NFKD: a KELVIN SIGN code and fullwidth digits", async () => {
    const db = database();
    db.exec("INSERT INTO descriptions (id, tenant_id, reference_code) VALUES ('d-k1', 't-sbmal', '\u212a 1'), ('d-fw', 't-sbmal', 'MS \uff15\uff10')");
    const root = storageRoot();
    await writeObject(root, "us-sbmal/us-sbmal-k-1", [V1]);
    await writeObject(root, "us-sbmal/us-sbmal-ms-50", [V1]);
    const { report } = await run(db, root, { apply: true, prefix: "us-sbmal/" });
    expect(report.outcome).toBe("verified");
    expect(rowsOf(db, "SELECT ocfl_id, reference_code, description_id FROM preservation_objects ORDER BY ocfl_id")).toEqual([
      { ocfl_id: "us-sbmal/us-sbmal-k-1", reference_code: "\u212a 1", description_id: "d-k1" },
      { ocfl_id: "us-sbmal/us-sbmal-ms-50", reference_code: "MS \uff15\uff10", description_id: "d-fw" },
    ]);
  });

  it("refuses an id whose segment a KELVIN SIGN code and a plain K code both normalise to", async () => {
    const db = database();
    db.exec("INSERT INTO descriptions (id, tenant_id, reference_code) VALUES ('d-k1', 't-sbmal', '\u212a 1'), ('d-k1b', 't-sbmal', 'K 1')");
    const root = storageRoot();
    await writeObject(root, "us-sbmal/us-sbmal-k-1", [V1]);
    const { report } = await run(db, root, { apply: true, prefix: "us-sbmal/" });
    expect(report.outcome).toBe("refused");
    expect(refusalOf(report, "us-sbmal/us-sbmal-k-1")).toMatch(/more than one reference code/);
  });

  it("refuses an id whose segment two codes differing only by diacritics strip to", async () => {
    const db = database();
    db.exec("INSERT INTO descriptions (id, tenant_id, reference_code) VALUES ('d-ano', 't-sbmal', 'A\u00f1o 1810'), ('d-ano2', 't-sbmal', 'Ano 1810')");
    const root = storageRoot();
    await writeObject(root, "us-sbmal/us-sbmal-ano-1810", [V1]);
    const { report } = await run(db, root, { apply: true, prefix: "us-sbmal/" });
    expect(report.outcome).toBe("refused");
    expect(refusalOf(report, "us-sbmal/us-sbmal-ano-1810")).toMatch(/more than one reference code/);
  });

  it("keeps only the matching codes of each page of the workspace, paging by id", async () => {
    const all = ["a", "MS 49", "b", "c", "\u00c9dition 1", "d", "e"].map((code, k) => ({ id: `d-${k}`, tenant_id: "t-sbmal", reference_code: code }));
    const asked: string[] = [];
    const readPage = async (after: string, limit: number) => {
      asked.push(after);
      return all.filter((r: { id: string }) => r.id > after).slice(0, limit);
    };
    const kept = await workspaceMatches(readPage, new Set(["ms-49", "edition-1"]), 3);
    expect(kept.map((r) => r.id)).toEqual(["d-1", "d-4"]);
    expect(asked).toEqual(["", "d-2", "d-5"]);
  });

  it("reads the workspace once for every object of a plan that needs its exact code", async () => {
    const db = database();
    db.exec("INSERT INTO descriptions (id, tenant_id, reference_code) VALUES ('d-ano', 't-sbmal', 'A\u00f1o 1810')");
    const root = storageRoot();
    await writeObject(root, "us-sbmal/us-sbmal-ms-49", [V1]);
    await writeObject(root, "us-sbmal/us-sbmal-ano-1810", [V1]);
    let passes = 0;
    const { report } = await run(db, root, {
      prefix: "us-sbmal/",
      onRead: (sql) => { if (/FROM descriptions .*AND id > '' ORDER BY id LIMIT/s.test(sql)) passes++; },
    });
    expect(report.refusals).toEqual([]);
    expect(report.objects.map((o) => o.referenceCode).sort()).toEqual(["A\u00f1o 1810", "MS 49"]);
    expect(passes).toBe(1);
  });

  it("refuses an object whose code is a description of another workspace only", async () => {
    const db = database();
    const root = storageRoot();
    await writeObject(root, "us-sbmal/MS 50", [V1]);
    const { report } = await run(db, root, { apply: true, prefix: "us-sbmal/" });
    expect(report.outcome).toBe("refused");
    expect(refusalOf(report, "us-sbmal/MS 50")).toMatch(/MS 50 is a description of member, not of sbmal, the object's workspace/);
    expect(counts(db)).toEqual(EMPTY);
  });

  it("registers unlinked on no exact match: a near code, or a code described in another federation only", async () => {
    const db = database();
    const root = storageRoot();
    await writeObject(root, "co-ahrb/co-ahrb-not-n1-002", [V1]);
    await writeObject(root, "co-ahrb/co-ahrb-not-n1-003", [V1]);
    const { report } = await run(db, root, { apply: true });
    expect(report.unlinked).toEqual(["co-ahrb/co-ahrb-not-n1-002", "co-ahrb/co-ahrb-not-n1-003"]);
    expect(rowsOf(db, "SELECT tenant_id, description_id FROM preservation_objects ORDER BY ocfl_id")).toEqual([
      { tenant_id: "t-lead", description_id: null }, { tenant_id: "t-lead", description_id: null },
    ]);
  });

  it("refuses a collection prefix that names no workspace when the code does not carry it", async () => {
    const db = database();
    const root = storageRoot();
    await writeObject(root, "us-xyz/MS 1", [V1]);
    const { report } = await run(db, root, { prefix: "us-xyz/" });
    expect(refusalOf(report, "us-xyz/MS 1")).toMatch(/no workspace of testfed has the slug xyz/);
  });

  it("keeps a registered object with its description, and grows it, once the description's code has changed", async () => {
    // To a code nobody had, and in an exchange that leaves the object's code with another description.
    for (const change of [
      "UPDATE descriptions SET reference_code = 'co-ahrb-not-n1-001-bis' WHERE id = 'd-n1'",
      `UPDATE descriptions SET reference_code = 'co-ahrb-not-n1-009' WHERE id = 'd-n1';
       INSERT INTO descriptions (id, tenant_id, reference_code) SELECT 'd-other', tenant_id, 'co-ahrb-not-n1-001' FROM descriptions WHERE id = 'd-n1'`,
    ]) {
      const db = database();
      await run(db, await standardRoot(), { apply: true });
      const object = () => rowsOf(db, `SELECT tenant_id, reference_code, description_id, head_version FROM preservation_objects WHERE ocfl_id = '${N1}'`)[0];
      const before = object();
      expect(before).toMatchObject({ reference_code: "co-ahrb-not-n1-001", description_id: "d-n1", head_version: 1 });
      db.exec(change);
      const same = await run(db, await standardRoot());
      expect(refusalOf(same.report, N1)).toBe("");
      expect(same.report.objects.find((o) => o.ocflId === N1)!.status).toBe("already registered");
      const grown = storageRoot();
      await writeObject(grown, N1, [V1, V2]);
      await writeObject(grown, N2, [V1]);
      const { report } = await run(db, grown, { apply: true });
      expect(report.problems).toEqual([]);
      expect(report.outcome).toBe("verified");
      expect(object()).toEqual({ ...before, head_version: 2 });
    }
  });

  it("refuses an object whose description another object already holds", async () => {
    const db = database();
    const root = storageRoot();
    await writeObject(root, N1, [V1]);
    db.exec(
      "INSERT INTO preservation_objects (id, federation_id, tenant_id, ocfl_id, reference_code, description_id, unit_kind, head_version, inventory_sha256, created_at, updated_at) " +
        `VALUES ('o-x', 'fed-1', 't-member', 'co-ahrb/other', 'other', 'd-n1', 'tomo', 1, '${"a".repeat(64)}', 1, 1)`,
    );
    const { report } = await run(db, root);
    expect(refusalOf(report, N1)).toMatch(/the object co-ahrb\/other already holds/);
  });
});

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

describe("the storage root and the location", () => {
  it("refuses a root without 0=ocfl_1.1, with another layout, without the config, or without encodeUTF", async () => {
    const db = database();
    const a = await standardRoot();
    rmSync(path.join(a, STORAGE_ROOT_DECLARATION.name));
    await expect(run(db, a)).rejects.toThrow(/it has no 0=ocfl_1\.1/);

    const a2 = await standardRoot();
    writeFileSync(path.join(a2, STORAGE_ROOT_DECLARATION.name), "ocfl_9.9\n");
    await expect(run(db, a2)).rejects.toThrow(/0=ocfl_1\.1 does not hold "ocfl_1\.1\\n"/);

    const b = await standardRoot();
    writeFileSync(path.join(b, OCFL_LAYOUT_FILE), JSON.stringify({ extension: "0004-hashed-n-tuple-storage-layout", description: "x" }));
    await expect(run(db, b)).rejects.toThrow(/names the extension "0004-hashed-n-tuple-storage-layout", not 0011-direct-clean-path-layout/);

    const c = await standardRoot();
    writeFileSync(path.join(c, LAYOUT_CONFIG_PATH), layoutConfigJson({ ...PRESERVATION_LAYOUT, encodeUTF: false }));
    await expect(run(db, c)).rejects.toThrow(/does not give encodeUTF: true/);

    const d = await standardRoot();
    rmSync(path.join(d, LAYOUT_CONFIG_PATH));
    await expect(run(db, d)).rejects.toThrow(/it has no extensions\/0011-direct-clean-path-layout\/config\.json/);
  });

  it("refuses a location that is not the federation's preservation bucket, and a federation that records none", async () => {
    const db = database();
    const root = await standardRoot();
    await expect(run(db, root, { location: "b2:some-other-bucket", storeLocation: "b2:some-other-bucket" })).rejects.toThrow(
      /records neogranadina-preservation-staging as its preservation bucket, not some-other-bucket/,
    );
    db.exec("UPDATE federations SET preservation_bucket = NULL WHERE id = 'fed-1'");
    await expect(run(db, root)).rejects.toThrow(/records no preservation bucket/);
  });
});

describe("refused objects", () => {
  async function refusedWith(alter: (root: string, dir: string) => void | Promise<void>, ref = N1): Promise<string> {
    const db = database();
    const root = await standardRoot();
    await alter(root, path.join(root, N1));
    const { report } = await run(db, root, { apply: true });
    expect(report.outcome).toBe("refused");
    expect(counts(db)).toEqual(EMPTY);
    // The other object is not refused, but nothing of the run is written.
    expect(report.objects.find((o) => o.ocflId === N2)!.status).toBe("register");
    return refusalOf(report, ref);
  }

  it("an inventory that fails validateInventory", async () => {
    expect(await refusedWith((_r, dir) => {
      editInventory(path.join(dir, "inventory.json"), (inv) => { delete inv.head; });
    }, "co-ahrb/co-ahrb-not-n1-001")).toMatch(/E036 inventory has no head/);
  });

  it("a sidecar that does not hold the inventory's digest, and a missing sidecar", async () => {
    expect(await refusedWith((_r, dir) => writeFileSync(path.join(dir, "inventory.json.sha256"), sidecarText("0".repeat(64)))))
      .toMatch(/E060/);
    expect(await refusedWith((_r, dir) => rmSync(path.join(dir, "inventory.json.sha256")))).toMatch(/it has no inventory\.json\.sha256/);
  });

  it("a listing that fails validateObjectListing: a stray file, a missing content file, a version without its inventory", async () => {
    expect(await refusedWith((_r, dir) => writeFileSync(path.join(dir, "notes.txt"), "x"))).toMatch(/E001 unexpected file notes\.txt/);
    expect(await refusedWith((_r, dir) => rmSync(path.join(dir, "v1/content/captures/img-0002.tif")))).toMatch(/E092/);
    expect(await refusedWith((_r, dir) => {
      rmSync(path.join(dir, "v1/inventory.json"));
      rmSync(path.join(dir, "v1/inventory.json.sha256"));
    })).toMatch(/POLICY-VERSION-INVENTORY/);
  });

  it("an id that does not map to its path under 0011", async () => {
    const db = database();
    const root = await standardRoot();
    await writeObject(root, "co-ahrb/co-ahrb-not-n1-009", [V1], "co-ahrb/co-ahrb-not-n1-001");
    const { report } = await run(db, root, { apply: true });
    expect(report.outcome).toBe("refused");
    expect(refusalOf(report, "co-ahrb/co-ahrb-not-n1-009"))
      .toMatch(/maps to co-ahrb\/co-ahrb-not-n1-009\/ under extension 0011, not to co-ahrb\/co-ahrb-not-n1-001\//);
  });

  it("an id whose prefix is not the object's first path segment", async () => {
    const db = database();
    const root = storageRoot();
    await writeObject(root, "co-ahrb/sub/co-ahrb-not-n1-001", [V1]);
    const { report } = await run(db, root);
    expect(refusalOf(report, "co-ahrb/sub/co-ahrb-not-n1-001")).toMatch(/collection prefix co-ahrb\/sub is not the object's first path segment, co-ahrb/);
  });

  it("a digestAlgorithm other than sha256", async () => {
    const reason = await refusedWith((_r, dir) => {
      const file = path.join(dir, "inventory.json");
      const inv = JSON.parse(readFileSync(file, "utf8"));
      const toSha512 = (d: string) => createHash("sha512").update(d).digest("hex");
      inv.digestAlgorithm = "sha512";
      inv.manifest = Object.fromEntries(Object.entries(inv.manifest).map(([d, p]) => [toSha512(d), p]));
      for (const v of Object.values(inv.versions) as Array<{ state: Record<string, string[]> }>) {
        v.state = Object.fromEntries(Object.entries(v.state).map(([d, p]) => [toSha512(d), p]));
      }
      writeFileSync(file, `${JSON.stringify(inv, null, 2)}\n`);
    });
    expect(reason).toMatch(/its digestAlgorithm is sha512; the registry takes sha256 only/);
  });

  it("a warning other than W004, W005 and W008", async () => {
    const db = database();
    const root = storageRoot();
    await writeObject(root, N1, [{ ...V1, user: { name: "Intake", address: "the intake desk" } }]);
    const { report } = await run(db, root);
    expect(refusalOf(report, N1)).toMatch(/W009 version v1 user address the intake desk is neither a mailto: URI nor a URL/);
  });

  it("a version inventory unlike the root's, and a head copy that is not the root inventory", async () => {
    const reason = await refusedWith(async (root, dir) => {
      await writeObject(root, N1, [V1, V2]);
      editInventory(path.join(dir, "v1/inventory.json"), (inv) => { inv.versions.v1.message = "Another message"; });
    });
    expect(reason).toMatch(/E066 v1\/inventory\.json records v1 unlike the root inventory/);
    const head = await refusedWith(async (root, dir) => {
      await writeObject(root, N1, [V1, V2]);
      appendFileSync(path.join(dir, "v2/inventory.json"), " ");
      const text = readFileSync(path.join(dir, "v2/inventory.json"));
      writeFileSync(path.join(dir, "v2/inventory.json.sha256"), sidecarText(sha256(text)));
    });
    expect(head).toMatch(/v2\/inventory\.json is not the root inventory's bytes/);
  });

  it("an object declaration of the right size and the wrong text", async () => {
    expect(await refusedWith((_r, dir) => writeFileSync(path.join(dir, OBJECT_DECLARATION.name), "ocfl_object_9.9\n")))
      .toMatch(/0=ocfl_object_1\.1 does not hold "ocfl_object_1\.1\\n"/);
  });

  it("an earlier inventory whose manifest names a file the object lacks, or another digest's file", async () => {
    const ghost = await refusedWith(async (root, dir) => {
      await writeObject(root, N1, [V1, V2]);
      editInventory(path.join(dir, "v1/inventory.json"), (inv) => {
        for (const [d, paths] of Object.entries(inv.manifest) as Array<[string, string[]]>) {
          if (paths[0] === "v1/content/captures/img-0001.tif") inv.manifest[d] = ["v1/content/captures/img-0001-ghost.tif"];
        }
      });
    });
    expect(ghost).toMatch(/v1\/inventory\.json names v1\/content\/captures\/img-0001-ghost\.tif, which the object does not hold/);
    const swapped = await refusedWith(async (root, dir) => {
      await writeObject(root, N1, [V1, V2]);
      editInventory(path.join(dir, "v1/inventory.json"), (inv) => {
        const [a, b] = Object.keys(inv.manifest);
        [inv.manifest[a], inv.manifest[b]] = [inv.manifest[b], inv.manifest[a]];
      });
    });
    expect(swapped).toMatch(/v1\/inventory\.json gives .* to a digest the root inventory does not/);
  });

  it("an earlier inventory whose manifest leaves out a file of that version's content directory", async () => {
    // A second file of v1 with the same bytes as the first: the root and head inventories list both under one
    // digest, and v1's own lists only the first.
    const reason = await refusedWith(async (root, dir) => {
      await writeObject(root, N1, [V1, V2]);
      const twin = "v1/content/captures/img-0001-twin.tif";
      writeFileSync(path.join(dir, twin), "image one");
      for (const file of ["inventory.json", "v2/inventory.json"]) {
        editInventory(path.join(dir, file), (inv) => { inv.manifest[sha256("image one")].push(twin); });
      }
    });
    expect(reason).toMatch(/v1\/inventory\.json does not list v1\/content\/captures\/img-0001-twin\.tif/);
  });

  it("an object root inside another", async () => {
    const db = database();
    const root = await standardRoot();
    mkdirSync(path.join(root, N1, "extensions", "nested"), { recursive: true });
    writeFileSync(path.join(root, N1, "extensions", "nested", OBJECT_DECLARATION.name), OBJECT_DECLARATION.content);
    const { report } = await run(db, root);
    expect(refusalOf(report, N1)).toMatch(/it holds the object root/);
  });
});

// ---------------------------------------------------------------------------
// Re-registration
// ---------------------------------------------------------------------------

describe("an object registered before", () => {
  it("records the versions a grown head adds, moves the head, leaves the copy's verified head, and writes nothing more on a third run", async () => {
    const db = database();
    const root = await standardRoot();
    expect((await run(db, root, { apply: true })).report.outcome).toBe("verified");
    const before = rowsOf(db, "SELECT * FROM preservation_versions ORDER BY object_id, number");
    await writeObject(root, N1, [V1, V2]);

    const grown = await run(db, root, { apply: true });
    expect(grown.report.outcome).toBe("verified");
    expect(grown.report.problems).toEqual([]);
    expect(grown.report.totals).toMatchObject({ register: 0, addVersions: 1, alreadyRegistered: 1, versions: 1 });
    const object = rowsOf(db, "SELECT id, head_version, inventory_sha256, updated_at FROM preservation_objects WHERE ocfl_id = ?", N1)[0];
    expect(object).toMatchObject({ head_version: 2, inventory_sha256: sha256(readFileSync(path.join(root, N1, "inventory.json"))), updated_at: NOW });
    const oid = String(object.id);
    const versions = rowsOf(db, "SELECT * FROM preservation_versions WHERE object_id = ? ORDER BY number", oid);
    expect(versions[0]).toEqual(before.find((v) => v.object_id === oid));
    expect(versions[1]).toEqual({
      tenant_id: "t-member", object_id: oid, number: 2, created: "2026-02-01T00:00:00Z", message: "Delivery dl-002 (rescan)",
      user_name: "Intake", user_address: "mailto:intake@example.org", file_count: 4, byte_count: 9 + 10 + 4 + 11, delivery_id: null,
      inventory_sha256: sha256(readFileSync(path.join(root, N1, "v2/inventory.json"))), recorded_at: NOW,
    });
    // No check has passed at v2, so the copy still reads as having seen v1 only.
    expect(rowsOf(db, "SELECT head_version_seen FROM preservation_copies WHERE object_id = ?", oid)).toEqual([{ head_version_seen: 1 }]);
    expect(rowsOf(db, "SELECT kind, version, origin FROM preservation_events WHERE object_id = ? ORDER BY kind, version", oid)).toEqual([
      { kind: "copy-added", version: 1, origin: "run" },
      { kind: "object-registered", version: 1, origin: "run" },
      { kind: "version-added", version: 2, origin: "run" },
    ]);

    const third = await run(db, root, { apply: true });
    expect(third.report.outcome).toBe("nothing to write");
    expect(counts(db)).toEqual({ preservation_objects: 2, preservation_versions: 3, preservation_copies: 2, preservation_events: 5 });
  });

  it("refuses for review an object whose earlier version changed", async () => {
    const db = database();
    const root = await standardRoot();
    await run(db, root, { apply: true });
    await writeObject(root, N1, [{ ...V1, message: "Delivery dl-001, rewritten" }, V2]);
    const { report } = await run(db, root, { apply: true });
    expect(report.outcome).toBe("refused");
    expect(refusalOf(report, N1)).toMatch(/v1 of co-ahrb\/co-ahrb-not-n1-001 differs from the version registered: message, inventory_sha256/);
    expect(counts(db).preservation_versions).toBe(2);
  });

  it("refuses an object whose inventory went backwards, or changed at the same head", async () => {
    const db = database();
    const root = storageRoot();
    await writeObject(root, N1, [V1, V2]);
    await run(db, root, { apply: true });
    await writeObject(root, N1, [V1]);
    expect(refusalOf((await run(db, root)).report, N1)).toMatch(/registered at v2, and its inventory now has head v1: it went backwards/);
    await writeObject(root, N1, [V1, { ...V2, message: "Another rescan" }]);
    const same = refusalOf((await run(db, root)).report, N1);
    expect(same).toMatch(/v2 of .* differs from the version registered: message/);
    expect(same).toMatch(/root inventory now has SHA-256 .* at the same head v2/);
  });
});

// ---------------------------------------------------------------------------
// The checks file
// ---------------------------------------------------------------------------

describe("the checks file", () => {
  const HEADER = "ocfl_id,location,occurred_at,method,result,source,note\n";

  it("writes one imported fixity-check event per row against the copy, once", async () => {
    const db = database();
    const root = await standardRoot();
    const checks = HEADER + `${N1},b2:${BUCKET},2026-07-23,rclone-check,pass,inventory/ahrb-checks.md,"rclone check on upload, 0 differences"\n`;
    const first = await run(db, root, { apply: true, checks });
    expect(first.report.outcome).toBe("verified");
    const copy = rowsOf(db, "SELECT c.id FROM preservation_copies c JOIN preservation_objects o ON o.id = c.object_id WHERE o.ocfl_id = ?", N1)[0];
    const events = rowsOf(db, "SELECT * FROM preservation_events WHERE kind = 'fixity-check'");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      copy_id: copy.id, version: null, origin: "imported", method: "rclone-check", result: "pass", source: `checks.csv (sha256 ${sha256(checks)})`,
      occurred_at: Date.UTC(2026, 6, 23), recorded_at: NOW, actor: "user-steward", tenant_id: "t-member",
    });
    const detail = JSON.parse(String(events[0].detail));
    expect(detail).toMatchObject({ note: "rclone check on upload, 0 differences", line: 2, record: "inventory/ahrb-checks.md", locationType: "b2" });
    expect(String(events[0].detail)).not.toContain(BUCKET);
    const again = await run(db, root, { apply: true, checks });
    expect(again.report.outcome).toBe("nothing to write");
    expect(again.report.checks[0].status).toBe("already imported");
  });

  it("keeps the latest of the imported checks on the copy's row, whatever order the file lists them in", async () => {
    const db = database();
    const root = await standardRoot();
    const older = `${N1},b2:${BUCKET},2026-07-23,rclone-check,pass,inventory/ahrb-checks.md,first\n`;
    const newer = `${N1},b2:${BUCKET},2026-08-01,rclone-check,fail,inventory/ahrb-checks.md,second\n`;
    await run(db, root, { apply: true, checks: HEADER + newer + older });
    const copy = rowsOf(db, "SELECT c.last_check_result, c.last_check_at FROM preservation_copies c JOIN preservation_objects o ON o.id = c.object_id WHERE o.ocfl_id = ?", N1)[0];
    expect(copy).toEqual({ last_check_result: "fail", last_check_at: Date.UTC(2026, 7, 1) });
  });

  it("refuses a row for an object not registered, a later date, a method outside the registry's, and a duplicate row", async () => {
    const db = database();
    const root = await standardRoot();
    const row = `${N1},b2:${BUCKET},2026-07-23,rclone-check,pass,inventory/a.md,\n`;
    const checks = HEADER + "co-ahrb/none,b2:x-bucket,2026-07-23,rclone-check,pass,a.md,\n" +
      `${N1},b2:${BUCKET},2027-01-01,rclone-check,pass,a.md,\n` + `${N1},b2:${BUCKET},2026-07-23,guess,pass,a.md,\n` + row + row;
    const { report } = await run(db, root, { apply: true, checks });
    expect(report.outcome).toBe("refused");
    expect(report.refusals.map((r) => r.reason)).toEqual([
      "the object co-ahrb/none is not registered, in this run or before",
      "occurred_at 2027-01-01 is later than this run",
      expect.stringMatching(/^method "guess" is not one of/),
      "it records the same check as line 5",
    ]);
    expect(counts(db)).toEqual(EMPTY);
  });

  it("records the checks file by its base name and SHA-256, never its path", () => {
    const text = `${HEADER}${N1},b2:${BUCKET},2026-07-23,rclone-check,pass,a.md,\n`;
    const parsed = parseChecksFile(text, "records/2026/checks-2026.csv");
    expect(parsed.file).toBe("checks-2026.csv");
    expect(parsed.sha256).toBe(sha256(text));
  });

  it("takes the reviewed columns only", () => {
    expect(() => parseChecksFile("bag_identifier,location\n", "c.csv")).toThrow(/takes exactly the columns ocfl_id/);
  });
});

// ---------------------------------------------------------------------------
// Who acts, the actor rule and the read set
// ---------------------------------------------------------------------------

describe("who acts", () => {
  it("lets a platform admin and a steward of the federation apply, recording each as the actor", async () => {
    for (const [email, id] of [["platform@example.org", "user-platform"], ["fed-steward@example.org", "user-fed-steward"]]) {
      const db = database();
      const { report } = await run(db, await standardRoot(), { apply: true, actorEmail: email });
      expect(report.outcome).toBe("verified");
      expect(rowsOf(db, "SELECT DISTINCT actor FROM preservation_events")).toEqual([{ actor: id }]);
    }
  });

  it("refuses an admin of another workspace, staff of the lead workspace, and a federation's staff", async () => {
    for (const email of ["member-admin@example.org", "staff@example.org", "fed-staff@example.org"]) {
      await expect(run(database(), await standardRoot(), { actorEmail: email })).rejects.toThrow(/may not register objects in testfed/);
    }
  });

  it("puts the actor rule on every write, which aborts the write when the rule fails", async () => {
    const db = database();
    const { applied } = await run(db, await standardRoot(), { apply: true });
    const writes = applied[0].filter((s) => !s.startsWith("SELECT CASE"));
    // Two objects: the object, its version, its copy and two events each.
    expect(writes).toHaveLength(10);
    for (const s of writes) expect(s).toContain(`ABORT: ${ACTOR_RULE_MESSAGE.replace(/'/g, "''")}`);
    // A write alone, without the guards that open the file, still refuses an actor who lost the standing.
    const fresh = database();
    fresh.exec("UPDATE users SET is_admin = 0 WHERE id = 'user-steward'");
    expect(() => fresh.exec(writes[0])).toThrow(/malformed JSON/);
    expect(counts(fresh)).toEqual(EMPTY);
  });
});

describe("the read set, guarded before anything is written", () => {
  it("aborts the whole file when a row the plan read changes before the apply", async () => {
    for (const change of [
      "UPDATE descriptions SET tenant_id = 't-lead' WHERE id = 'd-n1'",
      "UPDATE users SET is_admin = 0 WHERE id = 'user-steward'",
      "UPDATE tenants SET disabled_at = 1 WHERE id = 't-member'",
      "UPDATE federations SET lead_tenant_id = 't-member' WHERE id = 'fed-1'",
    ]) {
      const db = database();
      await expect(run(db, await standardRoot(), { apply: true, beforeApply: (d) => d.exec(change) })).rejects.toThrow(/malformed JSON/);
      expect(counts(db), change).toEqual(EMPTY);
    }
  });

  it("guards a registered object's versions and copy, so a grown head aborts when they change first", async () => {
    const db = database();
    const root = await standardRoot();
    await run(db, root, { apply: true });
    await writeObject(root, N1, [V1, V2]);
    const plan = await run(db, root);
    expect(plan.report.readSet.some((e) => e.table === "preservation_versions" && e.values.number === 1)).toBe(true);
    for (const change of ["UPDATE preservation_copies SET state = 'missing'", "UPDATE preservation_versions SET byte_count = 0"]) {
      await expect(run(db, root, { apply: true, beforeApply: (d) => d.exec(change) })).rejects.toThrow(/malformed JSON/);
      expect(rowsOf(db, "SELECT head_version FROM preservation_objects WHERE ocfl_id = ?", N1)).toEqual([{ head_version: 1 }]);
    }
  });

  it("aborts on the ledger's trigger when an event the plan writes is recorded by someone else first", async () => {
    const db = database();
    const oid = registryId("object", "fed-1", N1);
    await expect(run(db, await standardRoot(), {
      apply: true,
      beforeApply: (d) => {
        d.exec("PRAGMA foreign_keys = OFF");
        d.exec(
          "INSERT INTO preservation_events (id, federation_id, tenant_id, object_id, kind, origin, occurred_at, recorded_at) " +
            `VALUES ('${registryId("event", oid, "object-registered", 1)}', 'fed-1', 't-member', '${oid}', 'object-registered', 'run', 1, 1)`,
        );
        d.exec("PRAGMA foreign_keys = ON");
      },
    })).rejects.toThrow(/preservation_events is append-only/);
    expect(counts(db)).toEqual({ ...EMPTY, preservation_events: 1 });
  });
});

// ---------------------------------------------------------------------------
// The SQL files of an apply
// ---------------------------------------------------------------------------

describe("the SQL files of an apply", () => {
  const BUDGET = { statements: 15, bytes: 1_000_000 };

  async function threeObjects(): Promise<string> {
    const root = storageRoot();
    for (const n of ["001", "002", "004"]) await writeObject(root, `co-ahrb/co-ahrb-not-n1-${n}`, [V1]);
    return root;
  }

  it("splits the writes into files within the budget, never one object across two, each guarded and read back", async () => {
    const db = database();
    const { report, applied, written } = await run(db, await threeObjects(), { apply: true, fileBudget: BUDGET });
    expect(report.outcome).toBe("verified");
    expect(report.files.length).toBeGreaterThan(1);
    expect(report.files.every((f) => f.status === "verified" && f.statements <= BUDGET.statements)).toBe(true);
    expect(report.files.flatMap((f) => f.objects).sort()).toEqual(["001", "002", "004"].map((n) => `co-ahrb/co-ahrb-not-n1-${n}`));
    expect(applied).toHaveLength(report.files.length);
    for (const [i, statements] of applied.entries()) {
      // Guards first, then whole objects: one object row, one version, one copy and two events each.
      const writes = statements.filter((s) => !s.startsWith("SELECT CASE"));
      expect(statements.slice(0, statements.length - writes.length).every((s) => s.startsWith("SELECT CASE"))).toBe(true);
      expect(writes.length % 5).toBe(0);
      expect(writes.filter((s) => s.startsWith("INSERT INTO preservation_objects"))).toHaveLength(report.files[i].objects.length);
      expect(written.get(report.files[i].path)).toBe(statements.join("\n") + "\n");
    }
    expect(counts(db)).toEqual({ preservation_objects: 3, preservation_versions: 3, preservation_copies: 3, preservation_events: 6 });
  });

  it("stops at a file that fails, with the files before it written and verified", async () => {
    const db = database();
    const root = await threeObjects();
    await expect(run(db, root, {
      apply: true,
      fileBudget: BUDGET,
      beforeApply: (d, file) => { if (file === 2) d.exec("UPDATE users SET is_admin = 0 WHERE id = 'user-steward'"); },
    })).rejects.toThrow(/-0002\.sql was not applied, and nothing of it was written: .*malformed JSON.*; the 1 file before it is written and verified/);
    const registered = rowsOf(db, "SELECT ocfl_id FROM preservation_objects").map((r) => r.ocfl_id);
    expect(registered.length).toBeGreaterThan(0);
    expect(registered.length).toBeLessThan(3);
    expect(count(db, "preservation_versions")).toBe(registered.length);
  });

  it("refuses an object too large for one file alone", async () => {
    const db = database();
    const { report } = await run(db, await threeObjects(), { apply: true, fileBudget: { statements: 5, bytes: 1_000_000 } });
    expect(report.outcome).toBe("refused");
    expect(refusalOf(report, N1)).toMatch(/over one file's budget \(5 statements, 1000000 bytes\)/);
    expect(counts(db)).toEqual(EMPTY);
  });

  it("keeps a full co-ahr run of 78 objects of 436 files each within the default budget", async () => {
    const db = database();
    const root = storageRoot();
    for (let n = 1; n <= 78; n++) {
      const code = `co-ahr-not-t${String(n).padStart(3, "0")}`;
      const files = Array.from({ length: 434 }, (_, i) => ({ logical: `captures/${code}/img-${String(i + 1).padStart(4, "0")}.tif`, content: `${code} ${i}` }));
      files.push({ logical: "metadata/original-paths.tsv", content: `${code}\n` }, { logical: "metadata/capture-manifest.json", content: "{}" });
      await writeObject(root, `co-ahr/${code}`, [{ files, message: `Delivery of ${code}` }]);
    }
    const { report } = await run(db, root, { apply: true, prefix: "co-ahr/" });
    expect(report.outcome).toBe("verified");
    expect(report.totals.register).toBe(78);
    expect(report.totals.largestFileStatements).toBeLessThanOrEqual(1000);
    expect(report.totals.largestFileBytes).toBeLessThanOrEqual(1_000_000);
    console.log(
      `co-ahr, 78 objects of 436 files: ${report.totals.files} files, ${report.totals.statements} statements, ${report.totals.sqlBytes} bytes; ` +
        `largest file ${report.totals.largestFileStatements} statements, ${report.totals.largestFileBytes} bytes; ` +
        `largest statement ${report.totals.largestStatement} bytes`,
    );
  }, 120_000);
});

// ---------------------------------------------------------------------------
// A Dropbox copy of an object already registered
// ---------------------------------------------------------------------------

describe("a Dropbox copy of a registered object", () => {
  const DBX = "Archivos Comunes/Imagenes/Preservación";
  const dropboxLocator = (id: string) => `${DBX}/${id}/`;
  /** The federation's second copy is on Dropbox, and N1 and N2 are registered from B2 at v1. */
  async function registered(): Promise<{ db: DatabaseSync; b2: string }> {
    const db = database();
    db.exec(`UPDATE federations SET preservation_second_copy_type = 'dropbox', preservation_second_copy_root = '${DBX}' WHERE id = 'fed-1'`);
    const b2 = await standardRoot();
    expect((await run(db, b2, { apply: true })).report.outcome).toBe("verified");
    return { db, b2 };
  }
  /** A Dropbox storage root holding the objects, as the conversion tool writes them; without its declaration when asked. */
  async function dropbox(objects: Array<[string, FixtureVersion[]]>, declared = true): Promise<string> {
    const dir = declared ? storageRoot() : mkdtempSync(path.join(tmpdir(), "dropbox-root-"));
    for (const [id, versions] of objects) await writeObject(dir, id, versions);
    return dir;
  }
  const runDropbox = (db: DatabaseSync, dir: string, opts: Parameters<typeof run>[2] = {}) =>
    run(db, dir, { location: `dropbox:${DBX}`, storeLocation: `dropbox:${DBX}`, unitKind: null, ...opts });
  const dropboxCopies = (db: DatabaseSync) => rowsOf(db,
    "SELECT o.ocfl_id, c.location_type, c.locator, c.role, c.state, c.head_version_seen, c.last_check_event_id FROM preservation_copies c " +
      "JOIN preservation_objects o ON o.id = c.object_id WHERE c.location_type = 'dropbox' ORDER BY o.ocfl_id");

  it("adds an offsite copy for each object whose Dropbox root inventory is the registry's, with a copy-added event and no check", async () => {
    const { db } = await registered();
    const dir = await dropbox([[N1, [V1]], [N2, [V1]]]);
    const before = counts(db);
    const plan = await runDropbox(db, dir);
    expect(plan.report.outcome).toBe("dry run");
    expect(plan.report.objects.map((o) => [o.ocflId, o.status, o.locator])).toEqual([
      [N1, "add copy", dropboxLocator(N1)], [N2, "add copy", dropboxLocator(N2)],
    ]);
    expect(plan.report.location).toBe(`dropbox:${DBX}`);
    expect(counts(db)).toEqual(before);

    const apply = await runDropbox(db, dir, { apply: true });
    expect(apply.report.outcome).toBe("verified");
    expect(dropboxCopies(db)).toEqual([N1, N2].map((id) => ({
      ocfl_id: id, location_type: "dropbox", locator: dropboxLocator(id), role: "offsite", state: "present", head_version_seen: 1,
      last_check_event_id: null,
    })));
    const added = rowsOf(db, "SELECT e.kind, e.version, e.origin, e.actor, e.detail FROM preservation_events e JOIN preservation_copies c " +
      "ON c.id = e.copy_id WHERE c.location_type = 'dropbox' ORDER BY e.id");
    expect(added.map((e) => [e.kind, e.version, e.origin, e.actor])).toEqual([
      ["copy-added", 1, "run", "user-steward"], ["copy-added", 1, "run", "user-steward"],
    ]);
    expect(String(added[0].detail)).not.toContain(DBX);
    expect(counts(db)).toEqual({ ...before, preservation_copies: before.preservation_copies + 2, preservation_events: before.preservation_events + 2 });
    expect(rowsOf(db, "SELECT COUNT(*) AS n FROM preservation_events WHERE kind = 'fixity-check'")[0].n).toBe(0);
    expect((await runDropbox(db, dir, { apply: true })).report.outcome).toBe("nothing to write");
  });

  it("takes --object, and refuses a Dropbox root that does not declare itself an OCFL storage root", async () => {
    const { db } = await registered();
    const bare = await dropbox([[N1, [V1]]], false);
    // The local store fails on the missing layout folder before the declaration is reported; either way the run stops.
    const before = counts(db);
    await expect(runDropbox(db, bare)).rejects.toThrow(/no 0=ocfl_1\.1|no such file or directory/);
    expect(counts(db)).toEqual(before);
    const dir = await dropbox([[N1, [V1]], [N2, [V1]]]);
    const one = await runDropbox(db, dir, { apply: true, object: N1 });
    expect(one.report.outcome).toBe("verified");
    expect(dropboxCopies(db).map((c) => c.ocfl_id)).toEqual([N1]);
  });

  it("moves a present Dropbox copy's head seen forward to the version its root inventory is, and never back", async () => {
    const { db, b2 } = await registered();
    const dir = await dropbox([[N1, [V1]]]);
    await runDropbox(db, dir, { apply: true, object: N1 });
    await writeObject(b2, N1, [V1, V2]);
    expect((await run(db, b2, { apply: true, object: N1 })).report.outcome).toBe("verified");
    // The registry's head is v2; the Dropbox copy still holds v1 and has seen it.
    expect((await runDropbox(db, dir, { object: N1 })).report.objects[0].status).toBe("already registered");
    await writeObject(dir, N1, [V1, V2]);
    const events = count(db, "preservation_events");
    const advance = await runDropbox(db, dir, { apply: true, object: N1 });
    expect(advance.report.objects[0].status).toBe("advance copy");
    expect(advance.report.outcome).toBe("verified");
    expect(dropboxCopies(db)[0]).toMatchObject({ head_version_seen: 2, state: "present" });
    expect(count(db, "preservation_events")).toBe(events);
    // Back at v1, the copy is not moved back.
    await writeObject(dir, N1, [V1]);
    const back = await runDropbox(db, dir, { apply: true, object: N1 });
    expect(back.report.outcome).toBe("nothing to write");
    expect(dropboxCopies(db)[0]).toMatchObject({ head_version_seen: 2 });
  }, 120_000);

  it("refuses an object whose Dropbox copy does not verify, with its reason, and writes nothing", async () => {
    const cases: Array<[string, (dir: string, db: DatabaseSync) => Promise<void> | void, RegExp]> = [
      ["not registered", async (dir) => { await writeObject(dir, "co-ahrb/co-ahrb-not-n1-003", [V1]); }, /not registered in testfed/],
      ["a head the registry does not hold", async (dir) => { await writeObject(dir, N1, [V1, V2]); }, /v2, a version the registry does not hold/],
      ["another root inventory", async (dir) => {
        await writeObject(dir, N1, [{ ...V1, message: "Another message" }]);
      }, /root inventory .* is not the registry's v1/],
      ["an incomplete listing", (dir) => rmSync(path.join(dir, N1, "v1/content/captures/img-0002.tif")), /E0|content|listing|missing|does not hold/],
      ["a missing copy at the location", (_dir, db) => {
        const id = String(rowsOf(db, "SELECT id FROM preservation_objects WHERE ocfl_id = ?", N1)[0].id);
        db.exec(`INSERT INTO preservation_copies (id, tenant_id, object_id, location_type, locator, role, state, created_at, updated_at)
          VALUES ('copy-dbx-gone', 't-member', '${id}', 'dropbox', '${dropboxLocator(N1)}', 'offsite', 'missing', 1, 1)`);
      }, /is missing; registering does not revive it/],
    ];
    for (const [name, damage, reason] of cases) {
      const { db } = await registered();
      const dir = await dropbox([[N1, [V1]]]);
      await damage(dir, db);
      const before = counts(db);
      const r = await runDropbox(db, dir, { apply: true });
      expect(r.report.outcome, name).toBe("refused");
      expect(r.report.refusals.map((f) => f.reason).join(" "), name).toMatch(reason);
      expect(counts(db), name).toEqual(before);
    }
  }, 120_000);

  it("refuses a Dropbox root that is not the federation's second copy root, and a federation without one", async () => {
    const { db } = await registered();
    const dir = await dropbox([[N1, [V1]]]);
    await expect(run(db, dir, { location: "dropbox:Elsewhere", storeLocation: "dropbox:Elsewhere", unitKind: null }))
      .rejects.toThrow(/second copy root/);
    db.exec("UPDATE federations SET preservation_second_copy_type = NULL, preservation_second_copy_root = NULL WHERE id = 'fed-1'");
    await expect(runDropbox(db, dir)).rejects.toThrow(/records no Dropbox second copy/);
  });

  it("guards the object and its copies, so a copy that changes before the apply aborts the file", async () => {
    const { db } = await registered();
    const dir = await dropbox([[N1, [V1]]]);
    const before = counts(db);
    await expect(runDropbox(db, dir, { apply: true, beforeApply: (d) => d.exec("UPDATE preservation_copies SET state = 'missing'") }))
      .rejects.toThrow(/malformed JSON|not applied/);
    expect(counts(db)).toEqual(before);
  });

  it("needs --confirm-production for an apply to production", async () => {
    const { db } = await registered();
    await expect(runDropbox(db, await dropbox([[N1, [V1]]]), { apply: true, target: "production" })).rejects.toThrow(/--confirm-production/);
  });

  it("reads in the federation's root namespace, and a namespace changed before the apply aborts the file", async () => {
    const { db } = await registered();
    db.exec("UPDATE federations SET preservation_second_copy_root_namespace = '42' WHERE id = 'fed-1'");
    const dir = await dropbox([[N1, [V1]]]);
    const before = counts(db);
    await expect(runDropbox(db, dir, { rootNamespace: null })).rejects.toThrow(/root namespace 42, but the store reads in \(none\)/);
    await expect(runDropbox(db, dir, { apply: true, rootNamespace: "42",
      beforeApply: (d) => d.exec("UPDATE federations SET preservation_second_copy_root_namespace = '43' WHERE id = 'fed-1'") }))
      .rejects.toThrow(/malformed JSON|not applied/);
    expect(counts(db)).toEqual(before);
    db.exec("UPDATE federations SET preservation_second_copy_root_namespace = '42' WHERE id = 'fed-1'");
    expect((await runDropbox(db, dir, { apply: true, rootNamespace: "42" })).report.outcome).toBe("verified");
    expect(dropboxCopies(db).map((c) => c.ocfl_id)).toEqual([N1]);
  });

  it("registers a personal-space copy at the path of a team copy whose id was derived without its namespace", async () => {
    const { db } = await registered();
    const dir = await dropbox([[N1, [V1]]]);
    // A team copy registered before copies recorded their namespace: migration 0146 gave it the namespace and kept the
    // id, derived from the object, the location type and the locator alone.
    const object = rowsOf(db, "SELECT id, tenant_id FROM preservation_objects WHERE ocfl_id = ?", N1)[0] as Record<string, string>;
    const locator = `${DBX}/${N1}/`;
    const oldId = registryId("copy", object.id, "dropbox", locator);
    db.prepare(
      "INSERT INTO preservation_copies (id, tenant_id, object_id, location_type, locator, role, state, head_version_seen, created_at, updated_at, root_namespace) " +
        "VALUES (?, ?, ?, 'dropbox', ?, 'offsite', 'present', 1, 1, 1, '42')",
    ).run(oldId, object.tenant_id, object.id, locator);
    // The federation's second copy is now the same path in the personal space.
    db.exec("UPDATE federations SET preservation_second_copy_root_namespace = NULL WHERE id = 'fed-1'");
    expect((await runDropbox(db, dir, { apply: true })).report.outcome).toBe("verified");
    expect(rowsOf(db, "SELECT id = ? AS old, root_namespace FROM preservation_copies WHERE location_type = 'dropbox' ORDER BY root_namespace", oldId))
      .toEqual([{ old: 0, root_namespace: null }, { old: 1, root_namespace: "42" }]);
  });

  it("records the namespace a Dropbox copy is read in, and takes the same path in another namespace as another copy", async () => {
    const { db } = await registered();
    const dir = await dropbox([[N1, [V1]]]);
    expect((await runDropbox(db, dir, { apply: true })).report.outcome).toBe("verified");
    db.exec("UPDATE federations SET preservation_second_copy_root_namespace = '42' WHERE id = 'fed-1'");
    const r = await runDropbox(db, dir, { apply: true, rootNamespace: "42" });
    expect(r.report.outcome).toBe("verified");
    expect(rowsOf(db, "SELECT locator, root_namespace, head_version_seen FROM preservation_copies WHERE location_type = 'dropbox' ORDER BY root_namespace"))
      .toEqual([
        { locator: `${DBX}/${N1}/`, root_namespace: null, head_version_seen: 1 },
        { locator: `${DBX}/${N1}/`, root_namespace: "42", head_version_seen: 1 },
      ]);
  });
});

// ---------------------------------------------------------------------------
// Production and the arguments
// ---------------------------------------------------------------------------

describe("production", () => {
  it("refuses an apply without --confirm-production before reading anything", async () => {
    await expect(run(database(), await standardRoot(), { apply: true, target: "production" })).rejects.toThrow(/--confirm-production/);
  });

  it("stops before the apply when the bookmark cannot be read", async () => {
    const db = database();
    await expect(run(db, await standardRoot(), { apply: true, target: "production", confirmProduction: true, bookmark: () => null }))
      .rejects.toThrow(/bookmark could not be read; nothing was applied/);
    expect(counts(db)).toEqual(EMPTY);
  });
});

describe("arguments", () => {
  const base = ["preservation", "register", "plan", "--target", "staging", "--federation", "f", "--location", `b2:${BUCKET}`, "--actor-email", "a@b.c"];

  it("take one collection folder as the prefix, an OCFL id as the object, and b2: or dropbox:", () => {
    expect(parseRegisterArgs([...base, "--prefix", "/co-ahrb"]).prefix).toBe("co-ahrb/");
    expect(parseRegisterArgs(base).prefix).toBeNull();
    expect(() => parseRegisterArgs([...base, "--prefix", "co-ahrb/sub/"])).toThrow(/one collection folder/);
    expect(parseRegisterArgs([...base, "--object", N1]).object).toBe(N1);
    expect(() => parseRegisterArgs([...base, "--object", "co-ahrb-not-n1-001"])).toThrow(/takes an OCFL id/);
    const dbx = (...more: string[]) => parseRegisterArgs([...base.slice(0, 7), "--location", "dropbox:/Archivos Comunes/Preservación/", "--actor-email", "a@b.c", ...more]);
    expect(dbx().location).toEqual({ type: "dropbox", root: "Archivos Comunes/Preservación" });
    expect(() => dbx("--checks", "checks.csv")).toThrow(/--checks/);
    expect(() => parseRegisterArgs([...base.slice(0, 7), "--location", "nas:/x", "--actor-email", "a@b.c"])).toThrow(/not yet supported/);
  });

  it("need the target, the federation, the location and the actor", () => {
    expect(() => parseRegisterArgs(base.slice(0, 3))).toThrow(/--target/);
    expect(() => parseRegisterArgs(base.slice(0, 9))).toThrow(/--actor-email/);
  });
});

// @version v0.12.0
