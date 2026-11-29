/**
 * Tests — registering existing BagIt bags in the preservation registry
 *
 * This suite pins `scripts/lib/preservation-cli/`, the command behind
 * `scripts/fisqua.ts preservation register plan|apply`. The bags are the
 * fixture bags under `./fixtures/preservation-bags/` (one of each payload
 * layout, an earlier capture generation and a collection-level bag), read
 * through the local store, or a copy of them in a temporary folder that a
 * test alters. The database is an in-memory SQLite with stand-in
 * `federations`, `tenants` and `descriptions` tables, to which the real
 * migrations 0130 and 0133 are applied; the SQL file the run writes is applied as
 * one unit, as `wrangler d1 execute --file` applies it. Nothing here
 * reaches D1, B2 or the Keychain.
 *
 *   - a bag of each layout registers in plan and in apply, with one unit
 *     per reference code, one bag, one canonical copy and one
 *     `registered` event each; a second apply writes nothing and reports
 *     every bag already registered;
 *   - a refused bag (an Oxum that disagrees with the listing, a missing
 *     `bag-info.txt` field, a missing tag file, an identifier that does
 *     not parse) is listed with its reason, and apply writes nothing;
 *   - a collection-level bag is refused unless `--collection-bags` lists it;
 *   - an earlier capture generation registers beside the unit's main
 *     captures bag, both current;
 *   - a unit is linked to a description only on an exact reference code;
 *   - a checks file row becomes one imported `fixity-check` event against
 *     the copy it names, and a row for a bag never registered is refused;
 *   - a registered bag whose manifest changed is refused;
 *   - an apply to production needs `--confirm-production`, and prints the
 *     bookmark before it writes;
 *   - the arguments.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect } from "vitest";
import { readFileSync, cpSync, mkdtempSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { localBagStore } from "../../scripts/lib/preservation-cli/rclone";
import {
  parseChecksFile,
  parseCollectionBags,
  parseRegisterArgs,
  runPreservationRegister,
  type RegisterReport,
} from "../../scripts/lib/preservation-cli/register";
import { parseBagIdentifier } from "../../scripts/lib/preservation-cli/bag";
import { d1Read } from "./d1-limits";

const FIXTURES = fileURLToPath(new URL("./fixtures/preservation-bags", import.meta.url));
const LAYOUT_FIXTURE = fileURLToPath(new URL("./fixtures/preservation-bags-layout", import.meta.url));
const migrationFile = (name: string) => readFileSync(fileURLToPath(new URL(`../../drizzle/${name}`, import.meta.url)), "utf8");
const migrations = ["0130_preservation_registry.sql", "0133_preservation_unit_per_workspace.sql"].map(migrationFile);
const NOW = 1_795_737_600_000; // 2026-11-27
const BUCKET = "zasqua-preservation";

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE federations (id TEXT PRIMARY KEY NOT NULL, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, lead_tenant_id TEXT);
    CREATE TABLE tenants (id TEXT PRIMARY KEY NOT NULL, slug TEXT NOT NULL, federation_id TEXT, disabled_at INTEGER);
    CREATE TABLE users (id TEXT PRIMARY KEY NOT NULL, email TEXT NOT NULL, name TEXT, tenant_id TEXT NOT NULL,
      is_admin INTEGER DEFAULT 0, is_platform_admin INTEGER DEFAULT 0, is_records_admin INTEGER DEFAULT 0);
    CREATE TABLE federation_memberships (id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, federation_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('steward','staff')), created_at INTEGER NOT NULL);
    CREATE TABLE descriptions (id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL, reference_code TEXT NOT NULL);
  `);
  for (const m of migrations) db.exec(m.split("--> statement-breakpoint").join("\n"));
  db.exec(`
    INSERT INTO federations (id, slug, name, lead_tenant_id) VALUES ('fed-1', 'testfed', 'Test federation', 't-lead'),
      ('fed-2', 'otherfed', 'Other federation', 't-other');
    UPDATE federations SET preservation_enabled = 1, preservation_bucket = '${BUCKET}' WHERE id = 'fed-1';
    INSERT INTO tenants (id, slug, federation_id) VALUES ('t-lead', 'lead', 'fed-1'), ('t-member', 'member', 'fed-1'),
      ('t-sbmal', 'sbmal', 'fed-1'), ('t-other', 'other', 'fed-2');
    INSERT INTO descriptions (id, tenant_id, reference_code) VALUES
      ('d-t003', 't-member', 'co-ahr-not-t003'),
      ('d-t04', 't-member', 'co-ahr-not-t04'),
      ('d-t004-other', 't-other', 'co-ahr-not-t004');
    INSERT INTO users (id, email, name, tenant_id, is_admin, is_platform_admin) VALUES
      ('user-steward', 'steward@example.org', 'Steward', 't-lead', 1, 0),
      ('user-member-admin', 'member-admin@example.org', 'Member admin', 't-member', 1, 0),
      ('user-lead-staff', 'staff@example.org', 'Lead staff', 't-lead', 0, 0),
      ('user-platform', 'platform@example.org', 'Platform', 't-other', 0, 1),
      ('user-fed-steward', 'fed-steward@example.org', 'Federation steward', 't-member', 0, 0),
      ('user-fed-staff', 'fed-staff@example.org', 'Federation staff', 't-member', 0, 0),
      ('user-other-steward', 'other-steward@example.org', 'Other steward', 't-other', 0, 0);
    UPDATE users SET is_records_admin = 1 WHERE id IN ('user-member-admin', 'user-lead-staff');
    INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES
      ('m-1', 'user-fed-steward', 'fed-1', 'steward', 1), ('m-2', 'user-fed-staff', 'fed-1', 'staff', 1),
      ('m-3', 'user-other-steward', 'fed-2', 'steward', 1);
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

interface Run {
  report: RegisterReport;
  written: Map<string, string>;
  applied: string[][];
  log: string[];
}

let ids = 0;

async function run(
  db: DatabaseSync,
  opts: {
    apply?: boolean; target?: "staging" | "production"; confirmProduction?: boolean; root?: string; prefix?: string;
    collectionBags?: string; checks?: string; unitKind?: string | null; federation?: string; location?: string;
    bookmark?: () => string | null; actorEmail?: string | null; beforeApply?: (db: DatabaseSync) => void;
    onWritten?: (written: Map<string, string>) => void; afterApply?: (db: DatabaseSync) => void;
    onRows?: (sql: string, rows: Record<string, unknown>[]) => void;
  } = {},
): Promise<Run> {
  const written = new Map<string, string>();
  opts.onWritten?.(written);
  const applied: string[][] = [];
  const log: string[] = [];
  const argv = [
    "preservation", "register", opts.apply ? "apply" : "plan",
    "--target", opts.target ?? "staging",
    "--federation", opts.federation ?? "testfed",
    "--location", opts.location ?? `b2:${BUCKET}`,
    "--prefix", opts.prefix ?? "co-ahr/",
    ...(opts.actorEmail === null ? [] : ["--actor-email", opts.actorEmail ?? "steward@example.org"]),
    ...(opts.unitKind === null ? [] : ["--unit-kind", opts.unitKind ?? "tomo"]),
    ...(opts.collectionBags !== undefined ? ["--collection-bags", "collection-bags.txt"] : []),
    ...(opts.checks !== undefined ? ["--checks", "checks.csv"] : []),
    ...(opts.confirmProduction ? ["--confirm-production"] : []),
  ];
  const args = parseRegisterArgs(argv);
  const report = await runPreservationRegister(
    args,
    {
      collectionBags: opts.collectionBags !== undefined ? parseCollectionBags(opts.collectionBags, "collection-bags.txt") : [],
      checks: opts.checks !== undefined ? parseChecksFile(opts.checks, "checks.csv") : null,
    },
    {
      store: localBagStore(opts.root ?? FIXTURES, `b2:${BUCKET}`),
      rows: async (sql) => {
        const found = d1Read(db, sql);
        opts.onRows?.(sql, found);
        return found;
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
        opts.beforeApply?.(db);
        applyAsOneUnit(db, statements);
        opts.afterApply?.(db);
      },
      bookmark: opts.bookmark ?? (() => "00000001-00000002-00004e2f-test"),
      now: () => NOW,
    },
    (line) => log.push(line),
  );
  return { report, written, applied, log };
}

const COLLECTION = "co-ahr-transition-fondo-notarial\n";

/** A copy of the fixture bags that a test may alter. */
function copyOfFixtures(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "preservation-bags-"));
  cpSync(FIXTURES, dir, { recursive: true });
  return dir;
}

const count = (db: DatabaseSync, table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const tables = ["preservation_units", "preservation_bags", "preservation_copies", "preservation_events"];
const counts = (db: DatabaseSync) => Object.fromEntries(tables.map((t) => [t, count(db, t)]));

// ---------------------------------------------------------------------------
// Identifiers
// ---------------------------------------------------------------------------

describe("bag identifiers", () => {
  it("parse into reference code, stage and generation", () => {
    expect(parseBagIdentifier("co-ahr-not-t003-captures", new Map())).toEqual({
      kind: "unit", referenceCode: "co-ahr-not-t003", stage: "captures", generation: null,
    });
    expect(parseBagIdentifier("co-ahr-not-t003-captures-2022-24", new Map())).toEqual({
      kind: "unit", referenceCode: "co-ahr-not-t003", stage: "captures", generation: "2022-24",
    });
    for (const stage of ["publications", "issues", "ocr"]) {
      expect(parseBagIdentifier(`co-mh-voz-1990-${stage}`, new Map())).toMatchObject({ referenceCode: "co-mh-voz-1990", stage });
    }
    expect(parseBagIdentifier("co-ahrb-aht-003-d012", new Map())).toEqual({
      kind: "unit", referenceCode: "co-ahrb-aht-003", stage: "document", generation: null,
    });
    expect(parseBagIdentifier("us-sbmal-ms-49-captures", new Map())).toMatchObject({ referenceCode: "us-sbmal-ms-49", stage: "captures" });
  });

  it("refuse a name without a stage, and older names such as the AHR tomo bags", () => {
    for (const name of ["co-ahr-transition-fondo-notarial", "co-ahr-notarial-tomo-001", "captures", "Co-AHR-not-captures", "co ahr captures"]) {
      const parsed = parseBagIdentifier(name, new Map());
      expect(parsed.kind, name).toBe("refused");
    }
    expect(parseBagIdentifier("co-ahr-notarial-tomo-001", new Map())).toMatchObject({
      kind: "refused", reason: expect.stringMatching(/does not end in a stage.*renamed on B2 to co-ahr\/<reference code>-captures\//),
    });
  });

  it("accept a collection-level bag only when listed", () => {
    const listed = new Map(parseCollectionBags(COLLECTION, "c.txt").map((c) => [c.identifier, c]));
    expect(parseBagIdentifier("co-ahr-transition-fondo-notarial", listed)).toEqual({
      kind: "collection", referenceCode: null, stage: "captures", generation: null,
    });
  });
});

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

describe("register plan and apply", () => {
  it("plans every layout without writing, then applies once and a second apply writes nothing", async () => {
    const db = database();
    const plan = await run(db, { collectionBags: COLLECTION });
    expect(plan.report.outcome).toBe("dry run");
    expect(plan.applied).toHaveLength(0);
    expect(counts(db)).toEqual({ preservation_units: 0, preservation_bags: 0, preservation_copies: 0, preservation_events: 0 });
    expect(plan.report.refusals).toEqual([]);
    const byId = Object.fromEntries(plan.report.bags.map((b) => [b.identifier, b]));
    expect(byId["co-ahr-not-t003-captures"]).toMatchObject({ status: "register", stage: "captures", layout: "captures", referenceCode: "co-ahr-not-t003" });
    expect(byId["co-ahr-not-t003-captures-2022-24"]).toMatchObject({
      status: "register", stage: "captures", layout: "captures-by-pass", generation: "2022-24", referenceCode: "co-ahr-not-t003",
    });
    expect(byId["co-ahr-not-t004-captures"]).toMatchObject({ status: "register", layout: "base-corrections", referenceCode: "co-ahr-not-t004" });
    expect(byId["co-ahr-transition-fondo-notarial"]).toMatchObject({ status: "register", referenceCode: null, layout: "captures" });
    expect(plan.report.totals).toMatchObject({ bags: 4, register: 4, alreadyRegistered: 0, refused: 0, unitsCreated: 2, unitsReused: 0 });
    // Plan writes its report, as the other plans do, and no SQL file.
    expect([...plan.written.keys()].some((k) => k.endsWith(".md"))).toBe(true);
    expect([...plan.written.keys()].some((k) => k.endsWith(".sql"))).toBe(false);

    const apply = await run(db, { apply: true, collectionBags: COLLECTION });
    expect(apply.report.outcome).toBe("verified");
    expect(apply.applied).toHaveLength(1);
    expect(counts(db)).toEqual({ preservation_units: 2, preservation_bags: 4, preservation_copies: 4, preservation_events: 4 });

    const bag = db.prepare("SELECT * FROM preservation_bags WHERE bag_identifier = 'co-ahr-not-t004-captures'").get() as Record<string, unknown>;
    const manifest = readFileSync(path.join(FIXTURES, "co-ahr/co-ahr-not-t004-captures/manifest-sha256.txt"));
    const { createHash } = await import("node:crypto");
    expect(bag).toMatchObject({
      federation_id: "fed-1", stage: "captures", payload_layout: "base-corrections", generation: null, payload_oxum: "60.2",
      manifest_sha256: createHash("sha256").update(manifest).digest("hex"), bagging_date: "2026-07-20", state: "current",
      supersedes_bag_id: null,
    });
    expect(JSON.parse(String(bag.bag_info))).toMatchObject({
      "Source-Organization": "Test Organization", "Payload-Oxum": "60.2", "Bagging-Date": "2026-07-20",
      "External-Description": "Test bag co-ahr-not-t004-captures continued on a second line",
    });
    const copy = db.prepare("SELECT * FROM preservation_copies WHERE bag_id = ?").get(String(bag.id)) as Record<string, unknown>;
    expect(copy).toMatchObject({
      location_type: "b2", locator: `${BUCKET}/co-ahr/co-ahr-not-t004-captures/`, role: "canonical", state: "present", object_lock: "none",
    });
    const event = db.prepare("SELECT * FROM preservation_events WHERE bag_id = ?").get(String(bag.id)) as Record<string, unknown>;
    expect(event).toMatchObject({
      kind: "registered", origin: "run", copy_id: copy.id, federation_id: "fed-1", occurred_at: NOW, recorded_at: NOW, actor: "user-steward",
    });
    const collection = db.prepare("SELECT unit_id FROM preservation_bags WHERE bag_identifier = 'co-ahr-transition-fondo-notarial'").get() as { unit_id: unknown };
    expect(collection.unit_id).toBeNull();

    const again = await run(db, { apply: true, collectionBags: COLLECTION });
    expect(again.report.outcome).toBe("nothing to write");
    expect(again.applied).toHaveLength(0);
    expect(again.report.totals).toMatchObject({ register: 0, alreadyRegistered: 4 });
    expect(again.report.bags.every((b) => b.status === "already registered")).toBe(true);
    expect(counts(db)).toEqual({ preservation_units: 2, preservation_bags: 4, preservation_copies: 4, preservation_events: 4 });
  });

  it("keeps an earlier capture generation beside the unit's main captures bag, both current", async () => {
    const db = database();
    await run(db, { apply: true, collectionBags: COLLECTION });
    const rows = db.prepare(
      "SELECT b.bag_identifier, b.generation, b.state, u.reference_code FROM preservation_bags b JOIN preservation_units u ON u.id = b.unit_id " +
        "WHERE u.reference_code = 'co-ahr-not-t003' ORDER BY b.bag_identifier",
    ).all();
    expect(rows).toEqual([
      { bag_identifier: "co-ahr-not-t003-captures", generation: null, state: "current", reference_code: "co-ahr-not-t003" },
      { bag_identifier: "co-ahr-not-t003-captures-2022-24", generation: "2022-24", state: "current", reference_code: "co-ahr-not-t003" },
    ]);
  });

  it("links a unit to a description only on an exact reference code in the federation", async () => {
    const db = database();
    const { report } = await run(db, { apply: true, collectionBags: COLLECTION });
    const units = db.prepare("SELECT reference_code, description_id, tenant_id, unit_kind FROM preservation_units ORDER BY reference_code").all();
    expect(units).toEqual([
      // Exact: linked, and attributed to the description's workspace.
      { reference_code: "co-ahr-not-t003", description_id: "d-t003", tenant_id: "t-member", unit_kind: "tomo" },
      // `co-ahr-not-t04` is near, and `co-ahr-not-t004` is in another federation: unlinked, on the lead tenant.
      { reference_code: "co-ahr-not-t004", description_id: null, tenant_id: "t-lead", unit_kind: "tomo" },
    ]);
    expect(report.unlinked).toEqual(["co-ahr-not-t004"]);
  });

  it("reuses a unit the federation already holds", async () => {
    const db = database();
    db.exec(
      "INSERT INTO preservation_units (id, federation_id, tenant_id, reference_code, unit_kind, created_at, updated_at) " +
        "VALUES ('u-existing', 'fed-1', 't-lead', 'co-ahr-not-t004', 'volume', 1, 1)",
    );
    const { report } = await run(db, { apply: true, collectionBags: COLLECTION });
    expect(report.totals).toMatchObject({ unitsCreated: 1, unitsReused: 1 });
    const bag = db.prepare("SELECT unit_id FROM preservation_bags WHERE bag_identifier = 'co-ahr-not-t004-captures'").get() as { unit_id: string };
    expect(bag.unit_id).toBe("u-existing");
  });

  it("needs a unit kind when it creates a unit", async () => {
    const db = database();
    await expect(run(db, { collectionBags: COLLECTION, unitKind: null })).rejects.toThrow(/--unit-kind/);
  });
});

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

describe("refusals", () => {
  const refusedRun = async (alter: (root: string) => void, opts: { collectionBags?: string } = { collectionBags: COLLECTION }) => {
    const root = copyOfFixtures();
    try {
      alter(root);
      const db = database();
      const plan = await run(db, { root, ...opts });
      const apply = await run(db, { root, apply: true, ...opts });
      expect(apply.report.outcome).toBe("refused");
      expect(apply.applied).toHaveLength(0);
      expect(counts(db)).toEqual({ preservation_units: 0, preservation_bags: 0, preservation_copies: 0, preservation_events: 0 });
      expect([...apply.written.keys()].some((k) => k.endsWith(".sql"))).toBe(false);
      return plan.report;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const bagDir = (root: string, name: string) => path.join(root, "co-ahr", name);

  it("refuses a bag whose Payload-Oxum disagrees with the listing", async () => {
    const report = await refusedRun((root) => {
      writeFileSync(path.join(bagDir(root, "co-ahr-not-t003-captures"), "data/captures/000002.tif"), "a longer payload than the manifest said\n");
    });
    expect(report.refusals).toEqual([
      expect.objectContaining({ ref: "co-ahr-not-t003-captures", reason: expect.stringMatching(/Payload-Oxum 50\.2 .* listing .* 2 files/) }),
    ]);
    expect(report.bags.find((b) => b.identifier === "co-ahr-not-t004-captures")!.status).toBe("register");
  });

  it("refuses a bag whose bag-info.txt lacks a required field", async () => {
    const report = await refusedRun((root) => {
      const file = path.join(bagDir(root, "co-ahr-not-t004-captures"), "bag-info.txt");
      writeFileSync(file, readFileSync(file, "utf8").replace(/^Bagging-Date: .*\n/m, ""));
    });
    expect(report.refusals).toEqual([
      expect.objectContaining({ ref: "co-ahr-not-t004-captures", reason: expect.stringMatching(/bag-info\.txt has no Bagging-Date/) }),
    ]);
  });

  it("refuses a bag with a tag file missing", async () => {
    const report = await refusedRun((root) => rmSync(path.join(bagDir(root, "co-ahr-not-t004-captures"), "tagmanifest-sha256.txt")));
    expect(report.refusals).toEqual([
      expect.objectContaining({ ref: "co-ahr-not-t004-captures", reason: expect.stringMatching(/no tagmanifest-sha256\.txt/) }),
    ]);
  });

  it("refuses a bag whose identifier does not parse", async () => {
    const report = await refusedRun((root) => cpSync(bagDir(root, "co-ahr-not-t004-captures"), bagDir(root, "co-ahr-notarial-tomo-001"), { recursive: true }));
    expect(report.refusals).toEqual([
      expect.objectContaining({ ref: "co-ahr-notarial-tomo-001", reason: expect.stringMatching(/does not end in a stage/) }),
    ]);
  });

  it("refuses a collection-level bag that --collection-bags does not list", async () => {
    const report = await refusedRun(() => {}, {});
    expect(report.refusals).toEqual([
      expect.objectContaining({ ref: "co-ahr-transition-fondo-notarial", reason: expect.stringMatching(/--collection-bags/) }),
    ]);
  });

  it("refuses a payload in no known layout, the bag's only fault", async () => {
    // The fixture is a complete bag (Oxum, manifests and tag manifest all agree) whose payload sits in data/images/.
    const report = await refusedRun((root) => cpSync(path.join(LAYOUT_FIXTURE, "co-ahr"), path.join(root, "co-ahr"), { recursive: true }));
    expect(report.refusals).toEqual([
      { ref: "co-ahr-not-t005-captures", reason: expect.stringMatching(/^the payload is in no known layout .* data\/images\/000001\.tif$/) },
    ]);
  });

  it("refuses a registered bag whose manifest has changed", async () => {
    const root = copyOfFixtures();
    try {
      const db = database();
      await run(db, { root, apply: true, collectionBags: COLLECTION });
      const before = counts(db);
      const file = path.join(bagDir(root, "co-ahr-not-t003-captures"), "manifest-sha256.txt");
      const { createHash } = await import("node:crypto");
      const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
      const oldSha = sha(readFileSync(file));
      // The same entries in another order: a valid manifest with another SHA-256.
      writeFileSync(file, readFileSync(file, "utf8").trimEnd().split("\n").reverse().join("\n") + "\n");
      // A bag rebuilt in full: its tag manifest gives the new manifest's SHA-256.
      const tag = path.join(bagDir(root, "co-ahr-not-t003-captures"), "tagmanifest-sha256.txt");
      writeFileSync(tag, readFileSync(tag, "utf8").replace(oldSha, sha(readFileSync(file))));
      const again = await run(db, { root, apply: true, collectionBags: COLLECTION });
      expect(again.report.outcome).toBe("refused");
      expect(again.report.refusals).toEqual([
        expect.objectContaining({ ref: "co-ahr-not-t003-captures", reason: expect.stringMatching(/already registered with manifest SHA-256/) }),
      ]);
      expect(counts(db)).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Historical checks
// ---------------------------------------------------------------------------

const CHECKS_HEADER = "bag_identifier,location,occurred_at,method,result,source,note";

describe("the checks file", () => {
  it("writes one imported fixity-check event per row, against the copy at that location, once", async () => {
    const db = database();
    const checks = `${CHECKS_HEADER}\n` +
      `co-ahr-not-t004-captures,b2:${BUCKET},2026-07-23,rclone-check,pass,inventory/ahr-preservation-bags.md,"rclone check on upload, 0 differences"\n`;
    const plan = await run(db, { collectionBags: COLLECTION, checks });
    expect(plan.report.checks).toEqual([
      expect.objectContaining({ line: 2, bag: "co-ahr-not-t004-captures", status: "import", locator: `${BUCKET}/co-ahr/co-ahr-not-t004-captures/` }),
    ]);
    const apply = await run(db, { apply: true, collectionBags: COLLECTION, checks });
    expect(apply.report.outcome).toBe("verified");
    const events = db.prepare(
      "SELECT e.*, c.locator FROM preservation_events e JOIN preservation_copies c ON c.id = e.copy_id WHERE e.kind = 'fixity-check'",
    ).all() as Array<Record<string, unknown>>;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      origin: "imported", method: "rclone-check", result: "pass", source: "inventory/ahr-preservation-bags.md",
      occurred_at: Date.UTC(2026, 6, 23), recorded_at: NOW, locator: `${BUCKET}/co-ahr/co-ahr-not-t004-captures/`, federation_id: "fed-1",
    });
    expect(JSON.parse(String(events[0].detail))).toMatchObject({ note: "rclone check on upload, 0 differences" });

    const again = await run(db, { apply: true, collectionBags: COLLECTION, checks });
    expect(again.report.outcome).toBe("nothing to write");
    expect(again.report.checks[0].status).toBe("already imported");
    expect(count(db, "preservation_events")).toBe(5);
  });

  it("refuses a row for a bag that is not registered, and writes nothing", async () => {
    const db = database();
    const checks = `${CHECKS_HEADER}\n` +
      `co-ahr-not-t004-captures,b2:${BUCKET},2026-07-23,rclone-check,pass,inventory.md,\n` +
      `co-ahr-not-t999-captures,b2:${BUCKET},2026-07-23,rclone-check,pass,inventory.md,\n`;
    const apply = await run(db, { apply: true, collectionBags: COLLECTION, checks });
    expect(apply.report.outcome).toBe("refused");
    expect(apply.report.refusals).toEqual([
      expect.objectContaining({ ref: "checks.csv line 3", reason: expect.stringMatching(/co-ahr-not-t999-captures is not registered/) }),
    ]);
    expect(counts(db)).toEqual({ preservation_units: 0, preservation_bags: 0, preservation_copies: 0, preservation_events: 0 });
  });

  it("refuses a row whose copy is not at the location it names, a method or result outside the registry's, and a bad date", async () => {
    const db = database();
    const checks = `${CHECKS_HEADER}\n` +
      `co-ahr-not-t004-captures,dropbox:/Copia seguridad AHR,2026-07-23,manifest-compare,pass,inventory.md,\n` +
      `co-ahr-not-t004-captures,b2:${BUCKET},2026-07-23,sha-guess,pass,inventory.md,\n` +
      `co-ahr-not-t004-captures,b2:${BUCKET},2026-07-23,rclone-check,ok,inventory.md,\n` +
      `co-ahr-not-t004-captures,b2:${BUCKET},2026-02-30,rclone-check,pass,inventory.md,\n` +
      `co-ahr-not-t004-captures,b2:${BUCKET},2026-07-23,rclone-check,pass,,\n`;
    const { report } = await run(db, { collectionBags: COLLECTION, checks });
    expect(report.refusals.map((r) => r.ref)).toEqual([
      "checks.csv line 2", "checks.csv line 3", "checks.csv line 4", "checks.csv line 5", "checks.csv line 6",
    ]);
    expect(report.refusals[0].reason).toMatch(/no copy at dropbox/);
  });

  it("takes the reviewed columns only", () => {
    expect(() => parseChecksFile("bag_identifier,location,occurred_at,method,result,source\n", "c.csv")).toThrow(/note/);
  });
});

// ---------------------------------------------------------------------------
// Production, the bookmark and the arguments
// ---------------------------------------------------------------------------

describe("production", () => {
  it("refuses an apply without --confirm-production before reading anything", async () => {
    const db = database();
    await expect(run(db, { apply: true, target: "production", collectionBags: COLLECTION })).rejects.toThrow(/--confirm-production/);
    expect(counts(db).preservation_bags).toBe(0);
  });

  it("prints the bookmark before it applies, and stops when there is none", async () => {
    const db = database();
    const ok = await run(db, { apply: true, target: "production", confirmProduction: true, collectionBags: COLLECTION });
    expect(ok.report.outcome).toBe("verified");
    expect(ok.report.bookmark).toBe("00000001-00000002-00004e2f-test");
    const bookmarkLine = ok.log.findIndex((l) => l.includes("00000001-00000002-00004e2f-test"));
    const applyLine = ok.log.findIndex((l) => l.startsWith("\nApplying"));
    expect(bookmarkLine).toBeGreaterThanOrEqual(0);
    expect(bookmarkLine).toBeLessThan(applyLine);

    const db2 = database();
    await expect(
      run(db2, { apply: true, target: "production", confirmProduction: true, collectionBags: COLLECTION, bookmark: () => null }),
    ).rejects.toThrow(/bookmark/);
    expect(counts(db2).preservation_bags).toBe(0);
  });
});

describe("arguments", () => {
  const base = ["preservation", "register", "plan", "--target", "staging", "--federation", "testfed", "--prefix", "co-ahr/",
    "--actor-email", "steward@example.org"];
  it("take b2:<bucket>, and refuse Dropbox and the NAS as not yet supported", () => {
    expect(parseRegisterArgs([...base, "--location", "b2:zasqua-preservation"]).location).toEqual({ type: "b2", bucket: "zasqua-preservation" });
    expect(() => parseRegisterArgs([...base, "--location", "dropbox:/Copia seguridad AHR"])).toThrow(/not yet supported/);
    expect(() => parseRegisterArgs([...base, "--location", "nas:/volume1/bags"])).toThrow(/not yet supported/);
    expect(() => parseRegisterArgs([...base, "--location", "s3:bucket"])).toThrow(/--location/);
  });
  it("need the federation, the target, the location and the prefix", () => {
    expect(() => parseRegisterArgs(["preservation", "register", "plan", "--target", "staging", "--location", "b2:zasqua-preservation", "--prefix", "x/"]))
      .toThrow(/--federation/);
    expect(() => parseRegisterArgs([...base.slice(0, 3), "--federation", "x", "--location", "b2:zasqua-preservation", "--prefix", "x/"]))
      .toThrow(/--target/);
    expect(parseRegisterArgs([...base, "--location", "b2:zasqua-preservation"]).prefix).toBe("co-ahr/");
    expect(parseRegisterArgs([...base.slice(0, 7), "--prefix", "co-ahr", "--actor-email", "s@example.org", "--location", "b2:zasqua-preservation"])
      .prefix).toBe("co-ahr/");
  });
  it("refuse a federation that does not hold this bucket as its preservation bucket", async () => {
    const db = database();
    db.exec("UPDATE federations SET preservation_bucket = 'another-bucket' WHERE id = 'fed-1'");
    await expect(run(db, { collectionBags: COLLECTION })).rejects.toThrow(/another-bucket/);
  });
});

// ---------------------------------------------------------------------------
// The bag read strictly, the unit's code, who acts, and the guards
// ---------------------------------------------------------------------------

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

interface BagSpec {
  payload: Record<string, string>;
  /** Lines added to bag-info.txt after the three standard fields. */
  info?: string[];
  bagit?: string;
  /** Tag files besides the four, such as metadata/provenance.tsv. */
  extraTags?: Record<string, string>;
  /** Rewrites the payload manifest's lines before the file is written. */
  manifestLines?: (lines: string[]) => string[];
  /** Rewrites the tag manifest's lines before the file is written. */
  tagLines?: (lines: string[]) => string[];
  /** Bytes put before bagit.txt's text. */
  bagitPrefix?: Buffer;
}

/** A complete bag under `<root>/co-ahr/<name>/`, its manifests and Oxum in agreement unless the spec says otherwise. */
function writeBag(root: string, name: string, spec: BagSpec): void {
  const dir = path.join(root, "co-ahr", name);
  const files = Object.entries(spec.payload);
  for (const [p, text] of files) {
    mkdirSync(path.dirname(path.join(dir, "data", p)), { recursive: true });
    writeFileSync(path.join(dir, "data", p), text);
  }
  const bytes = files.reduce((n, [, t]) => n + Buffer.byteLength(t), 0);
  const bagit = Buffer.concat([spec.bagitPrefix ?? Buffer.alloc(0), Buffer.from(spec.bagit ?? "BagIt-Version: 1.0\nTag-File-Character-Encoding: UTF-8\n")]);
  const info = ["Source-Organization: Test Organization", "Bagging-Date: 2026-07-20", `Payload-Oxum: ${bytes}.${files.length}`, ...(spec.info ?? [])]
    .join("\n") + "\n";
  const encode = (p: string) => p.replace(/%/g, "%25").replace(/\n/g, "%0A").replace(/\r/g, "%0D");
  const manifestLines = files.map(([p, t]) => `${sha(t)}  data/${encode(p)}`);
  const manifest = (spec.manifestLines ? spec.manifestLines(manifestLines) : manifestLines).join("\n") + "\n";
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "bagit.txt"), bagit);
  writeFileSync(path.join(dir, "bag-info.txt"), info);
  writeFileSync(path.join(dir, "manifest-sha256.txt"), manifest);
  const tags: Array<[string, Buffer | string]> = [["bagit.txt", bagit], ["bag-info.txt", info], ["manifest-sha256.txt", manifest]];
  for (const [p, t] of Object.entries(spec.extraTags ?? {})) {
    mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    writeFileSync(path.join(dir, p), t);
    tags.push([p, t]);
  }
  const tagLines = tags.map(([p, t]) => `${sha(t)}  ${p}`);
  writeFileSync(path.join(dir, "tagmanifest-sha256.txt"), (spec.tagLines ? spec.tagLines(tagLines) : tagLines).join("\n") + (tagLines.length ? "\n" : ""));
}

const T006 = "co-ahr-not-t006-captures";
const PAYLOAD = { "captures/000001.tif": "fixture master of t006\n" };

/** Plans one bag written from `spec` in an empty bucket; returns the report. */
async function planOne(spec: BagSpec, name = T006, db = database(), opts: { apply?: boolean } = {}): Promise<RegisterReport> {
  const root = mkdtempSync(path.join(tmpdir(), "preservation-bag-"));
  try {
    writeBag(root, name, spec);
    return (await run(db, { root, apply: opts.apply })).report;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const reasonOf = (r: RegisterReport) => r.refusals.map((f) => f.reason).join(" | ");

describe("the tag manifest, read strictly", () => {
  it("registers a bag whose tag manifest lists every tag file, metadata/ included", async () => {
    const r = await planOne({ payload: PAYLOAD, extraTags: { "metadata/provenance.tsv": "layer\tfile\n" } });
    expect(r.refusals).toEqual([]);
    expect(r.bags[0].status).toBe("register");
  });
  it("refuses a tag file the tag manifest does not list", async () => {
    const r = await planOne({ payload: PAYLOAD, extraTags: { "metadata/provenance.tsv": "x\n" }, tagLines: (l) => l.filter((x) => !x.includes("metadata/")) });
    expect(reasonOf(r)).toMatch(/tagmanifest-sha256\.txt does not list metadata\/provenance\.tsv/);
  });
  it("refuses a tag manifest that lists a file the bag lacks", async () => {
    const r = await planOne({ payload: PAYLOAD, tagLines: (l) => [...l, `${sha("x")}  metadata/absent.tsv`] });
    expect(reasonOf(r)).toMatch(/tagmanifest-sha256\.txt lists metadata\/absent\.tsv, which the bag lacks/);
  });
  it("refuses a tag file whose SHA-256 differs, metadata/ included", async () => {
    const r = await planOne({
      payload: PAYLOAD, extraTags: { "metadata/provenance.tsv": "x\n" },
      tagLines: (l) => l.map((x) => (x.includes("metadata/") ? `${sha("other")}  metadata/provenance.tsv` : x)),
    });
    expect(reasonOf(r)).toMatch(/metadata\/provenance\.tsv does not match its SHA-256 in tagmanifest-sha256\.txt/);
  });
  it("refuses an empty tag manifest and one with a line that is not a SHA-256 and a path", async () => {
    expect(reasonOf(await planOne({ payload: PAYLOAD, tagLines: () => [] }))).toMatch(/tagmanifest-sha256\.txt does not list bagit\.txt/);
    expect(reasonOf(await planOne({ payload: PAYLOAD, tagLines: (l) => [...l, "not a manifest line"] })))
      .toMatch(/tagmanifest-sha256\.txt line 4 is not a SHA-256 and a path/);
  });
});

describe("the payload manifest, read as RFC 8493 writes it", () => {
  it("refuses a path given twice", async () => {
    const r = await planOne({ payload: PAYLOAD, manifestLines: (l) => [...l, `${sha("other")}  data/captures/000001.tif`] });
    expect(reasonOf(r)).toMatch(/manifest-sha256\.txt gives data\/captures\/000001\.tif twice/);
  });
  it("refuses a percent sign that is not %0A, %0D or %25", async () => {
    const r = await planOne({ payload: { "captures/100%.tif": "x\n" }, manifestLines: (l) => l.map((x) => x.replace("100%25.tif", "100%.tif")) });
    expect(reasonOf(r)).toMatch(/manifest-sha256\.txt line 1 has a percent sign that is not %0A, %0D or %25/);
    const r2 = await planOne({ payload: { "captures/a b.tif": "x\n" }, manifestLines: (l) => l.map((x) => x.replace("a b.tif", "a%20b.tif")) });
    expect(reasonOf(r2)).toMatch(/percent sign that is not %0A, %0D or %25/);
  });
  it("decodes %25 once, so %250A is a literal %0A in the name", async () => {
    const r = await planOne({ payload: { "captures/a%0A.tif": "x\n" } });
    expect(r.refusals).toEqual([]);
  });
  it("refuses a path that leaves the bag", async () => {
    const r = await planOne({ payload: PAYLOAD, manifestLines: (l) => [...l, `${sha("x")}  data/../bag-info.txt`] });
    expect(reasonOf(r)).toMatch(/manifest-sha256\.txt line 2 has a path that is not relative within the bag/);
  });
});

describe("the declaration and bag-info.txt", () => {
  it("refuses a byte order mark", async () => {
    const r = await planOne({ payload: PAYLOAD, bagitPrefix: Buffer.from([0xef, 0xbb, 0xbf]) });
    expect(reasonOf(r)).toMatch(/bagit\.txt begins with a byte order mark/);
  });
  it("takes BagIt-Version 0.97 or 1.0 and Tag-File-Character-Encoding UTF-8 only", async () => {
    expect((await planOne({ payload: PAYLOAD, bagit: "BagIt-Version: 0.97\nTag-File-Character-Encoding: UTF-8\n" })).refusals).toEqual([]);
    expect(reasonOf(await planOne({ payload: PAYLOAD, bagit: "BagIt-Version: 2.0\nTag-File-Character-Encoding: UTF-8\n" })))
      .toMatch(/BagIt-Version 2\.0 is not 0\.97 or 1\.0/);
    expect(reasonOf(await planOne({ payload: PAYLOAD, bagit: "BagIt-Version: 1.0\nTag-File-Character-Encoding: ISO-8859-1\n" })))
      .toMatch(/Tag-File-Character-Encoding ISO-8859-1 is not UTF-8/);
  });
  it("refuses a second Payload-Oxum", async () => {
    const r = await planOne({ payload: PAYLOAD, info: ["Payload-Oxum: 9999.9999"] });
    expect(reasonOf(r)).toMatch(/bag-info\.txt gives Payload-Oxum more than once/);
  });
});

describe("the unit's reference code from Internal-Sender-Identifier", () => {
  it("takes the code exactly as written, and links the description of that exact code", async () => {
    const db = database();
    db.exec("INSERT INTO descriptions (id, tenant_id, reference_code) VALUES ('d-ms49', 't-sbmal', 'MS 49'), ('d-ms49-lower', 't-sbmal', 'ms-49')");
    const r = await planOne({ payload: PAYLOAD, info: ["Internal-Sender-Identifier: MS 49"] }, "us-sbmal-ms-49-captures", db, { apply: true });
    expect(r.outcome).toBe("verified");
    expect(db.prepare("SELECT reference_code, description_id, tenant_id FROM preservation_units").all()).toEqual([
      { reference_code: "MS 49", description_id: "d-ms49", tenant_id: "t-sbmal" },
    ]);
  });
  it("matches a code after a <country>-<archive>- prefix only in the workspace that segment names", async () => {
    // `MS 49` is a description of another workspace, not of sbmal: refused.
    const db = database();
    db.exec("INSERT INTO descriptions (id, tenant_id, reference_code) VALUES ('d-ms49-member', 't-member', 'MS 49')");
    const r = await planOne({ payload: PAYLOAD, info: ["Internal-Sender-Identifier: MS 49"] }, "us-sbmal-ms-49-captures", db);
    expect(reasonOf(r)).toMatch(/MS 49 is a description of member, not of the sbmal workspace the identifier names/);
    // No description at all: an unlinked unit of the sbmal workspace.
    const r2 = await planOne({ payload: PAYLOAD, info: ["Internal-Sender-Identifier: MS 50"] }, "us-sbmal-ms-50-captures");
    expect(r2.refusals).toEqual([]);
    expect(r2.units).toEqual([expect.objectContaining({ referenceCode: "MS 50", descriptionId: null, tenantId: "t-sbmal" })]);
    // An archive segment that names no workspace of the federation: refused.
    const r3 = await planOne({ payload: PAYLOAD, info: ["Internal-Sender-Identifier: MS 49"] }, "us-nowhere-ms-49-captures");
    expect(reasonOf(r3)).toMatch(/no workspace of testfed has the slug nowhere/);
  });
  it("takes a co-* code that equals the stem", async () => {
    const r = await planOne({ payload: PAYLOAD, info: ["Internal-Sender-Identifier: co-ahr-not-t006"] });
    expect(r.refusals).toEqual([]);
    expect(r.bags[0].referenceCode).toBe("co-ahr-not-t006");
  });
  it("refuses a bag whose identifier's stem is not the normalised code", async () => {
    const r = await planOne({ payload: PAYLOAD, info: ["Internal-Sender-Identifier: co-ahr-not-t007"] });
    expect(reasonOf(r)).toMatch(/Internal-Sender-Identifier co-ahr-not-t007 .* stem co-ahr-not-t006/);
    const r2 = await planOne({ payload: PAYLOAD, info: ["Internal-Sender-Identifier: MS 50"] }, "us-sbmal-ms-49-captures");
    expect(reasonOf(r2)).toMatch(/Internal-Sender-Identifier MS 50/);
  });
});

describe("who acts", () => {
  it("records the steward of the federation's lead workspace, or a platform admin, as each event's actor", async () => {
    const db = database();
    const r = await run(db, { apply: true, collectionBags: COLLECTION, actorEmail: "platform@example.org" });
    expect(r.report.outcome).toBe("verified");
    expect(r.report.actor).toMatchObject({ id: "user-platform", email: "platform@example.org", basis: "platform-admin" });
    expect(db.prepare("SELECT DISTINCT actor FROM preservation_events").all()).toEqual([{ actor: "user-platform" }]);
  });
  it("lets a steward of the federation apply", async () => {
    const db = database();
    const r = await run(db, { apply: true, collectionBags: COLLECTION, actorEmail: "fed-steward@example.org" });
    expect(r.report.outcome).toBe("verified");
    expect(r.report.actor).toMatchObject({ id: "user-fed-steward", basis: "federation-steward" });
    expect(db.prepare("SELECT DISTINCT actor FROM preservation_events").all()).toEqual([{ actor: "user-fed-steward" }]);
  });
  it("aborts the whole file when a federation steward loses the role before the apply", async () => {
    const db = database();
    await expect(run(db, {
      apply: true, collectionBags: COLLECTION, actorEmail: "fed-steward@example.org",
      beforeApply: (d) => d.exec("UPDATE federation_memberships SET role = 'staff' WHERE id = 'm-1'"),
    })).rejects.toThrow();
    expect(counts(db)).toEqual({ preservation_units: 0, preservation_bags: 0, preservation_copies: 0, preservation_events: 0 });
  });
  it("refuses anyone else, and a missing --actor-email", async () => {
    // A member with records work only, staff of the federation, a steward of another federation, and no user.
    for (const email of ["member-admin@example.org", "staff@example.org", "fed-staff@example.org", "other-steward@example.org", "nobody@example.org"]) {
      await expect(run(database(), { collectionBags: COLLECTION, actorEmail: email }), email).rejects.toThrow(new RegExp(email.replace(".", "\\.")));
    }
    await expect(run(database(), { collectionBags: COLLECTION, actorEmail: null })).rejects.toThrow(/--actor-email/);
  });
  it("aborts the whole file when the actor loses the standing before the apply", async () => {
    const db = database();
    await expect(run(db, {
      apply: true, collectionBags: COLLECTION, beforeApply: (d) => d.exec("UPDATE users SET is_admin = 0 WHERE id = 'user-steward'"),
    })).rejects.toThrow();
    expect(counts(db)).toEqual({ preservation_units: 0, preservation_bags: 0, preservation_copies: 0, preservation_events: 0 });
  });
});

describe("an imported check whose copy changes before the apply", () => {
  it("aborts the whole file when the copy is moved to another bag or locator", async () => {
    const checks = `${CHECKS_HEADER}\nco-ahr-not-t004-captures,b2:${BUCKET},2026-07-23,rclone-check,pass,inventory.md,\n`;
    for (const change of [
      "UPDATE preservation_copies SET locator = 'zasqua-preservation/elsewhere/' WHERE locator LIKE '%co-ahr-not-t004-captures/'",
      "UPDATE preservation_copies SET bag_id = (SELECT id FROM preservation_bags WHERE bag_identifier = 'co-ahr-not-t003-captures') " +
        "WHERE locator LIKE '%co-ahr-not-t004-captures/'",
    ]) {
      const db = database();
      await run(db, { apply: true, collectionBags: COLLECTION });
      // node:sqlite reports a guard's abort as malformed JSON; the guard's text is in the file.
      const sqlOf = (r: Map<string, string>) => [...r].find(([k]) => k.endsWith(".sql"))?.[1] ?? "";
      let written = new Map<string, string>();
      await expect(run(db, {
        apply: true, collectionBags: COLLECTION, checks, beforeApply: (d) => d.exec(change),
        onWritten: (w) => { written = w; },
      })).rejects.toThrow();
      expect(sqlOf(written)).toMatch(/ABORT: preservation_copies [0-9a-f-]+ is not as the plan read it \(id, bag_id, location_type, locator, role, state\)/);
      expect((db.prepare("SELECT COUNT(*) AS n FROM preservation_events WHERE kind = 'fixity-check'").get() as { n: number }).n).toBe(0);
    }
  });
});

// ---------------------------------------------------------------------------
// Units by workspace, guards on what the file names, read-back,
// registered bags compared in full, listed names, the declaration
// ---------------------------------------------------------------------------

/** Writes bags into a fresh bucket, runs, and removes the bucket. */
async function runBags(
  bags: Array<[string, BagSpec]>,
  db: DatabaseSync,
  opts: Parameters<typeof run>[1] = {},
): Promise<Run> {
  const root = mkdtempSync(path.join(tmpdir(), "preservation-bags-"));
  try {
    for (const [name, spec] of bags) writeBag(root, name, spec);
    return await run(db, { root, ...opts });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const sqlOf = (w: Map<string, string>) => [...w].find(([k]) => k.endsWith(".sql"))?.[1] ?? "";

describe("units by workspace", () => {
  it("gives each workspace its own unit of a code both claim in one run, attributed and linked within it", async () => {
    const db = database();
    db.exec("INSERT INTO descriptions (id, tenant_id, reference_code) VALUES ('d-ms49-sbmal', 't-sbmal', 'MS 49'), ('d-ms49-member', 't-member', 'MS 49')");
    const ms49 = { payload: PAYLOAD, info: ["Internal-Sender-Identifier: MS 49"] };
    const { report } = await runBags([["us-member-ms-49-captures", ms49], ["us-sbmal-ms-49-captures", ms49]], db, { apply: true });
    expect(report.outcome).toBe("verified");
    expect(db.prepare(
      "SELECT u.reference_code, u.tenant_id, u.description_id, b.bag_identifier FROM preservation_units u " +
        "JOIN preservation_bags b ON b.unit_id = u.id ORDER BY u.tenant_id",
    ).all()).toEqual([
      { reference_code: "MS 49", tenant_id: "t-member", description_id: "d-ms49-member", bag_identifier: "us-member-ms-49-captures" },
      { reference_code: "MS 49", tenant_id: "t-sbmal", description_id: "d-ms49-sbmal", bag_identifier: "us-sbmal-ms-49-captures" },
    ]);
  });
  it("reuses a workspace's unit for a second bag of the same code, in the same run and in a later one", async () => {
    const db = database();
    const ms49 = { payload: PAYLOAD, info: ["Internal-Sender-Identifier: MS 49"] };
    const first = await runBags([["us-sbmal-ms-49-captures", ms49], ["us-sbmal-ms-49-captures-2022-24", ms49]], db, { apply: true });
    expect(first.report.outcome).toBe("verified");
    expect(first.report.totals).toMatchObject({ unitsCreated: 1 });
    const later = await runBags([["us-sbmal-ms-49-ocr", ms49]], db, { apply: true });
    expect(later.report.outcome).toBe("verified");
    expect(later.report.totals).toMatchObject({ unitsCreated: 0, unitsReused: 1 });
    expect(db.prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT b.unit_id) AS units FROM preservation_bags b").get()).toEqual({ n: 3, units: 1 });
    expect(db.prepare("SELECT tenant_id FROM preservation_units").all()).toEqual([{ tenant_id: "t-sbmal" }]);
  });
});

describe("guards on the units and descriptions the file names", () => {
  it("aborts when a reused unit moves to another federation or workspace before the apply", async () => {
    for (const change of ["UPDATE preservation_units SET federation_id = 'fed-2' WHERE id = 'u-existing'",
      "UPDATE preservation_units SET tenant_id = 't-member' WHERE id = 'u-existing'"]) {
      const db = database();
      db.exec("INSERT INTO preservation_units (id, federation_id, tenant_id, reference_code, unit_kind, created_at, updated_at) " +
        "VALUES ('u-existing', 'fed-1', 't-lead', 'co-ahr-not-t004', 'volume', 1, 1)");
      let written = new Map<string, string>();
      await expect(run(db, {
        apply: true, collectionBags: COLLECTION, beforeApply: (d) => d.exec(change), onWritten: (w) => { written = w; },
      })).rejects.toThrow();
      expect(sqlOf(written)).toMatch(/ABORT: preservation_units u-existing is not as the plan read it/);
      expect(count(db, "preservation_bags")).toBe(0);
    }
  });
  it("aborts when a linked description moves to another workspace or federation before the apply", async () => {
    for (const change of ["UPDATE descriptions SET tenant_id = 't-other' WHERE id = 'd-t003'",
      "UPDATE descriptions SET tenant_id = 't-lead' WHERE id = 'd-t003'"]) {
      const db = database();
      let written = new Map<string, string>();
      await expect(run(db, {
        apply: true, collectionBags: COLLECTION, beforeApply: (d) => d.exec(change), onWritten: (w) => { written = w; },
      })).rejects.toThrow();
      expect(sqlOf(written)).toMatch(/ABORT: descriptions d-t003 is not as the plan read it/);
      expect(count(db, "preservation_units")).toBe(0);
    }
  });
  it("aborts when a platform admin loses the role before the apply", async () => {
    const db = database();
    await expect(run(db, {
      apply: true, collectionBags: COLLECTION, actorEmail: "platform@example.org",
      beforeApply: (d) => d.exec("UPDATE users SET is_platform_admin = 0 WHERE id = 'user-platform'"),
    })).rejects.toThrow();
    expect(count(db, "preservation_bags")).toBe(0);
  });
});

describe("the read-back", () => {
  const changed = async (change: string) => {
    const db = database();
    const r = await run(db, { apply: true, collectionBags: COLLECTION, afterApply: (d) => d.exec(change) });
    return r.report;
  };
  it("is not verified when a written unit is not in the federation or workspace planned", async () => {
    const r = await changed("UPDATE preservation_units SET federation_id = 'fed-2' WHERE reference_code = 'co-ahr-not-t003'");
    expect(r.outcome).toBe("not verified");
    expect(r.problems.join(" ")).toMatch(/the unit co-ahr-not-t003 does not read back in testfed/);
    const r2 = await changed("UPDATE preservation_units SET tenant_id = 't-lead' WHERE reference_code = 'co-ahr-not-t003'");
    expect(r2.problems.join(" ")).toMatch(/the unit co-ahr-not-t003 reads back with description d-t003 and workspace t-lead/);
  });
  it("is not verified when a linked description is no longer the unit's workspace's", async () => {
    const r = await changed("UPDATE descriptions SET tenant_id = 't-other' WHERE id = 'd-t003'");
    expect(r.outcome).toBe("not verified");
    expect(r.problems.join(" ")).toMatch(/the description d-t003 of the unit co-ahr-not-t003 is not in workspace t-member of testfed/);
  });
  it("is not verified when a bag's unit or copy is not the one planned", async () => {
    const r = await changed("UPDATE preservation_bags SET unit_id = (SELECT id FROM preservation_units WHERE reference_code = 'co-ahr-not-t004') " +
      "WHERE bag_identifier = 'co-ahr-not-t003-captures'");
    expect(r.outcome).toBe("not verified");
    expect(r.problems.join(" ")).toMatch(/co-ahr-not-t003-captures reads back attached to unit/);
    const r2 = await changed("UPDATE preservation_copies SET locator = 'zasqua-preservation/elsewhere/' WHERE locator LIKE '%co-ahr-not-t004-captures/'");
    expect(r2.outcome).toBe("not verified");
    expect(r2.problems.join(" ")).toMatch(/the copy of co-ahr-not-t004-captures does not read back at b2:zasqua-preservation\/co-ahr\/co-ahr-not-t004-captures\//);
  });
});

describe("a registered bag compared in full", () => {
  it("refuses a registered bag whose tag manifest changed, as when Internal-Sender-Identifier changes", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "preservation-bags-"));
    try {
      const db = database();
      writeBag(root, T006, { payload: PAYLOAD, info: ["Internal-Sender-Identifier: co-ahr-not-t006"] });
      expect((await run(db, { root, apply: true })).report.outcome).toBe("verified");
      rmSync(path.join(root, "co-ahr", T006), { recursive: true });
      writeBag(root, T006, { payload: PAYLOAD, info: ["Internal-Sender-Identifier: co-ahr-not-t006", "External-Description: changed"] });
      const again = await run(db, { root, apply: true });
      expect(again.report.outcome).toBe("refused");
      expect(reasonOf(again.report)).toMatch(/already registered with tag manifest SHA-256 [0-9a-f]{64}; tagmanifest-sha256\.txt now reads [0-9a-f]{64}/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("refuses a registered bag attached to another unit than its code names", async () => {
    const db = database();
    await run(db, { apply: true, collectionBags: COLLECTION });
    db.exec("INSERT INTO preservation_units (id, federation_id, tenant_id, reference_code, unit_kind, created_at, updated_at) " +
      "VALUES ('u-stray', 'fed-1', 't-lead', 'co-ahr-not-t999', 'tomo', 1, 1)");
    db.exec("UPDATE preservation_bags SET unit_id = 'u-stray' WHERE bag_identifier = 'co-ahr-not-t004-captures'");
    const again = await run(db, { apply: true, collectionBags: COLLECTION });
    expect(again.report.outcome).toBe("refused");
    expect(reasonOf(again.report)).toMatch(/co-ahr-not-t004-captures is registered attached to unit u-stray, not to the unit of co-ahr-not-t004/);
  });
});

describe("names listed in --collection-bags", () => {
  it("are still validated, and the July AHR names are refused whatever the listing says", () => {
    for (const name of ["co-ahr-notarial-tomo-001", "co-ahr-notarial-republica-carpeta-004", "co-ahr-judicial-tomo-002", "Not A Name"]) {
      const listed = new Map([[name, { identifier: name, stage: "captures" as const, line: 1 }]]);
      expect(parseBagIdentifier(name, listed).kind, name).toBe("refused");
    }
    const july = new Map([["co-ahr-concejo-tomo-003", { identifier: "co-ahr-concejo-tomo-003", stage: "captures" as const, line: 1 }]]);
    expect(parseBagIdentifier("co-ahr-concejo-tomo-003", july)).toMatchObject({ kind: "refused", reason: expect.stringMatching(/July name/) });
  });
  it("refuses a listed July name in a run", async () => {
    const { report } = await runBags([["co-ahr-notarial-tomo-001", { payload: PAYLOAD }]], database(), { collectionBags: "co-ahr-notarial-tomo-001\n" });
    expect(reasonOf(report)).toMatch(/July name/);
  });
});

describe("bagit.txt, exactly two lines", () => {
  it("refuses the fields reversed, an extra field and a stray line", async () => {
    const cases: Array<[string, RegExp]> = [
      ["Tag-File-Character-Encoding: UTF-8\nBagIt-Version: 1.0\n", /bagit\.txt is not exactly the two lines/],
      ["BagIt-Version: 1.0\nTag-File-Character-Encoding: UTF-8\nContact-Name: x\n", /bagit\.txt is not exactly the two lines/],
      ["BagIt-Version: 1.0\ngarbage\nTag-File-Character-Encoding: UTF-8\n", /bagit\.txt is not exactly the two lines/],
    ];
    for (const [bagit, reason] of cases) expect(reasonOf(await planOne({ payload: PAYLOAD, bagit })), bagit).toMatch(reason);
    expect((await planOne({ payload: PAYLOAD, bagit: "BagIt-Version: 1.0\r\nTag-File-Character-Encoding: UTF-8\r\n" })).refusals).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The plan's read set, guarded at apply and read back
// ---------------------------------------------------------------------------

const nothingWritten = (db: DatabaseSync) =>
  expect(counts(db)).toEqual({ preservation_units: 0, preservation_bags: 0, preservation_copies: 0, preservation_events: 0 });
const existingUnit = (db: DatabaseSync, id: string, tenant: string, code: string, description: string | null = null) =>
  db.prepare(
    "INSERT INTO preservation_units (id, federation_id, tenant_id, reference_code, unit_kind, description_id, created_at, updated_at) " +
      "VALUES (?, 'fed-1', ?, ?, 'tomo', ?, 1, 1)",
  ).run(id, tenant, code, description);

describe("the read set, guarded before anything is written", () => {
  it("aborts when a reused unit's description moves to another workspace", async () => {
    const db = database();
    existingUnit(db, "u-t003", "t-member", "co-ahr-not-t003", "d-t003");
    await expect(run(db, {
      apply: true, collectionBags: COLLECTION, beforeApply: (d) => d.exec("UPDATE descriptions SET tenant_id = 't-lead' WHERE id = 'd-t003'"),
    })).rejects.toThrow();
    expect(count(db, "preservation_bags")).toBe(0);
  });
  it("aborts when a reused unit's workspace moves to another federation", async () => {
    const db = database();
    existingUnit(db, "u-t004", "t-lead", "co-ahr-not-t004");
    await expect(run(db, {
      apply: true, collectionBags: COLLECTION, beforeApply: (d) => d.exec("UPDATE tenants SET federation_id = 'fed-2' WHERE id = 't-lead'"),
    })).rejects.toThrow();
    expect(count(db, "preservation_bags")).toBe(0);
  });
  it("aborts an imported check when its existing bag moves to another federation", async () => {
    const db = database();
    await run(db, { apply: true, collectionBags: COLLECTION });
    const checks = `${CHECKS_HEADER}\nco-ahr-not-t004-captures,b2:${BUCKET},2026-07-23,rclone-check,pass,inventory.md,\n`;
    await expect(run(db, {
      apply: true, collectionBags: COLLECTION, checks,
      beforeApply: (d) => d.exec("UPDATE preservation_bags SET federation_id = 'fed-2' WHERE bag_identifier = 'co-ahr-not-t004-captures'"),
    })).rejects.toThrow();
    expect((db.prepare("SELECT COUNT(*) AS n FROM preservation_events WHERE kind = 'fixity-check'").get() as { n: number }).n).toBe(0);
  });
  it("aborts when the federation's preservation bucket changes, and another federation takes it", async () => {
    const db = database();
    await expect(run(db, {
      apply: true, collectionBags: COLLECTION,
      beforeApply: (d) => d.exec(
        "UPDATE federations SET preservation_bucket = 'another-bucket' WHERE id = 'fed-1'; " +
          `UPDATE federations SET preservation_bucket = '${BUCKET}' WHERE id = 'fed-2'`,
      ),
    })).rejects.toThrow();
    nothingWritten(db);
  });
  it("opens the file with one guard per row read, before any write", async () => {
    const db = database();
    let written = new Map<string, string>();
    const { report } = await run(db, { apply: true, collectionBags: COLLECTION, onWritten: (w) => { written = w; } });
    const statements = sqlOf(written).trimEnd().split("\n");
    const firstWrite = statements.findIndex((x) => x.startsWith("INSERT"));
    expect(firstWrite).toBe(report.readSet.length);
    expect(statements.slice(0, firstWrite).every((x) => x.startsWith("SELECT CASE WHEN EXISTS"))).toBe(true);
    expect(statements.slice(firstWrite).some((x) => x.startsWith("SELECT"))).toBe(false);
  });
});

describe("the read set covers every row the planner reads", () => {
  it("holds each row a query returned, with the values read", async () => {
    const db = database();
    existingUnit(db, "u-t004", "t-lead", "co-ahr-not-t004");
    const checks = `${CHECKS_HEADER}\nco-ahr-not-t004-captures,b2:${BUCKET},2026-07-23,rclone-check,pass,inventory.md,\n`;
    // Registered with an imported check first, so the second plan reads bags, copies and events too.
    expect((await run(db, { apply: true, collectionBags: COLLECTION, checks })).report.outcome).toBe("verified");
    const reads: Array<{ table: string; row: Record<string, unknown> }> = [];
    const { report } = await run(db, {
      collectionBags: COLLECTION, checks, actorEmail: "fed-steward@example.org",
      onRows: (sql, rows) => {
        const table = /\bFROM\s+([a-z_]+)/i.exec(sql)![1];
        for (const row of rows) reads.push({ table, row });
      },
    });
    expect(reads.length).toBeGreaterThan(10);
    expect(new Set(reads.map((r) => r.table))).toEqual(new Set([
      "federations", "users", "tenants", "federation_memberships", "preservation_units", "preservation_bags",
      "preservation_copies", "preservation_events", "descriptions",
    ]));
    for (const { table, row } of reads) {
      const entry = report.readSet.find((e) => e.table === table && e.id === row.id);
      expect(entry, `${table} ${String(row.id)}`).toBeDefined();
      for (const [column, value] of Object.entries(row)) expect(entry!.values[column], `${table}.${column}`).toEqual(value);
    }
  });
});

describe("the read-back of the read set", () => {
  it("is not verified when a row the plan read changes after the apply", async () => {
    const db = database();
    const r = await run(db, {
      apply: true, collectionBags: COLLECTION, afterApply: (d) => d.exec("UPDATE users SET email = 'renamed@example.org' WHERE id = 'user-steward'"),
    });
    expect(r.report.outcome).toBe("not verified");
    expect(r.report.problems.join(" ")).toMatch(/the read-back stopped: No user has the email steward@example\.org/);
    const db2 = database();
    const r2 = await run(db2, {
      apply: true, collectionBags: COLLECTION, afterApply: (d) => d.exec("UPDATE tenants SET slug = 'member-renamed' WHERE id = 't-member'"),
    });
    expect(r2.report.outcome).toBe("not verified");
    expect(r2.report.problems.join(" ")).toMatch(/tenants t-member reads back changed: slug/);
  });
});

describe("a reused unit the plan cannot trust", () => {
  it("is refused when its workspace is not the federation's, or its description is another workspace's", async () => {
    const db = database();
    existingUnit(db, "u-t004", "t-member", "co-ahr-not-t004", "d-t004-other");
    // `co-ahr-not-t004` has no description in the federation, so its unit is the lead workspace's: put one there that links outside.
    existingUnit(db, "u-t004-lead", "t-lead", "co-ahr-not-t004", "d-t004-other");
    const { report } = await run(db, { collectionBags: COLLECTION });
    expect(reasonOf(report)).toMatch(/the unit co-ahr-not-t004 \(u-t004-lead\) is linked to description d-t004-other, which is not of its workspace/);
    const db2 = database();
    db2.exec("INSERT INTO tenants (id, slug, federation_id) VALUES ('t-stray', 'stray', 'fed-2')");
    db2.exec("UPDATE federations SET lead_tenant_id = 't-stray' WHERE id = 'fed-1'");
    existingUnit(db2, "u-stray", "t-stray", "co-ahr-not-t004");
    const r2 = await run(db2, { collectionBags: COLLECTION, actorEmail: "platform@example.org" });
    expect(reasonOf(r2.report)).toMatch(/the unit co-ahr-not-t004 \(u-stray\) belongs to workspace t-stray, which is not a workspace of testfed/);
  });
});

// ---------------------------------------------------------------------------
// A row read twice with different values, and the lead workspace
// ---------------------------------------------------------------------------

describe("a row read twice while planning", () => {
  it("refuses the plan when the actor's workspace is disabled between the actor's read and the workspaces read", async () => {
    // The race: the lead admin's workspace is read enabled by
    // the actor check, then disabled before the federation's workspaces are read.
    const db = database();
    let disabled = false;
    await expect(run(db, {
      apply: true, collectionBags: COLLECTION,
      onRows: (sql) => {
        if (!disabled && /FROM tenants WHERE id = 't-lead'/.test(sql)) {
          db.exec("UPDATE tenants SET disabled_at = 1 WHERE id = 't-lead'");
          disabled = true;
        }
      },
    })).rejects.toThrow(/tenants t-lead changed while planning: disabled_at was read as null, then as 1/);
    expect(disabled).toBe(true);
    nothingWritten(db);
  });
  it("keeps the first values of a row read twice alike", async () => {
    const { report } = await run(database(), { collectionBags: COLLECTION });
    const lead = report.readSet.filter((e) => e.table === "tenants" && e.id === "t-lead");
    expect(lead).toEqual([{ table: "tenants", id: "t-lead", values: { id: "t-lead", federation_id: "fed-1", slug: "lead", disabled_at: null } }]);
  });
});

describe("the lead workspace a new unit falls back to", () => {
  it("is read into the read set, and refused when it is not a workspace of the federation", async () => {
    const db = database();
    db.exec("INSERT INTO tenants (id, slug, federation_id) VALUES ('t-stray', 'stray', 'fed-2')");
    db.exec("UPDATE federations SET lead_tenant_id = 't-stray' WHERE id = 'fed-1'");
    const { report, applied } = await run(db, { apply: true, collectionBags: COLLECTION, actorEmail: "platform@example.org" });
    expect(report.outcome).toBe("refused");
    expect(reasonOf(report)).toMatch(/the unit co-ahr-not-t004 would belong to workspace t-stray, which is not a workspace of testfed/);
    expect(report.readSet).toContainEqual({ table: "tenants", id: "t-stray", values: { id: "t-stray", federation_id: "fed-2", slug: "stray", disabled_at: null } });
    expect(applied).toHaveLength(0);
    nothingWritten(db);
  });
});

describe("the fixtures", () => {
  it("hold one bag of each layout, an earlier generation and a collection-level bag", () => {
    expect(readdirSync(path.join(FIXTURES, "co-ahr")).sort()).toHaveLength(4);
  });
});

// @version v0.10.0
