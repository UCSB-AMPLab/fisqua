/**
 * Tests — the world of the command line's code and manifest suites
 *
 * This module deals with what the suites of `recode-description` and
 * `update-manifest` share (`descriptions-cli-recode.test.ts`,
 * `descriptions-cli-update-manifest.test.ts`): an in-memory
 * `node:sqlite` database with every column of `descriptions`
 * (`./descriptions-cli-schema.ts`), its unique index and full-text
 * triggers, and the columns the command reads of the other tables; and
 * `run`, which drives `runDescriptions` against it. The SQL file is
 * applied as one unit, as `wrangler d1 execute --file` applies it. The
 * manifest bucket and the public host are one in-memory store, so an
 * object put is what a later fetch of its address reads. The files a run
 * writes are a map; runs given the same map share it, as runs from one
 * folder do, and each run has a name of its own. `run` counts
 * the reads of the database and the most fetches open at once. Nothing
 * here reaches D1 or a bucket, and every value is a test value.
 *
 * @version v0.12.0
 */
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { parseDescriptionChangeFile } from "../../scripts/lib/descriptions-cli/change-file";
import { runDescriptions, type DescriptionsReport } from "../../scripts/lib/descriptions-cli/run";
import { descriptionsDdl } from "./descriptions-cli-schema";
import { d1Read } from "./d1-limits";
import { commentsDdl } from "./task-tables";

const D1_LIMITS = { limits: { exprDepth: 100 } } as unknown as ConstructorParameters<typeof DatabaseSync>[1];

export const TENANT = "t-1";
export const NOW = 1_763_200_000_000;
export const OLD = 1_700_000_000_000;
export const BASE = "https://manifests.test";
export const BUCKET = "manifests-test";
export const REPO = "a1a1a1a1-0000-4000-8000-000000000001";
export const REPO_NORIGHTS = "a1a1a1a1-0000-4000-8000-000000000002";
export const urlOf = (code: string) => `${BASE}/iiif/${code}/manifest.json`;
export const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const DDL = `
CREATE TABLE federations (id TEXT PRIMARY KEY, slug TEXT, manifest_base_url TEXT, manifest_bucket TEXT,
  hosting_statement_es TEXT, hosting_statement_en TEXT);
CREATE TABLE tenants (id TEXT PRIMARY KEY, slug TEXT, federation_id TEXT, disabled_at INTEGER, descriptive_standard TEXT,
  public_site_url TEXT, public_site_name TEXT, provider_name TEXT, provider_url TEXT, mets_base_url TEXT);
CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, name TEXT, tenant_id TEXT, is_admin INTEGER DEFAULT 0, is_super_admin INTEGER DEFAULT 0,
  is_records_admin INTEGER DEFAULT 0, is_authorities_admin INTEGER DEFAULT 0, is_imports_admin INTEGER DEFAULT 0,
  is_digitization_admin INTEGER DEFAULT 0);
CREATE TABLE repositories (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, code TEXT NOT NULL, name TEXT NOT NULL, city TEXT, region TEXT,
  country TEXT, country_code TEXT, manifest_rights TEXT, credit_statement_es TEXT, credit_statement_en TEXT, attribution_en TEXT,
  attribution_es TEXT);
${descriptionsDdl()}
CREATE TABLE drafts (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, record_id TEXT NOT NULL, record_type TEXT NOT NULL, user_id TEXT NOT NULL,
  snapshot TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE changelog (id TEXT PRIMARY KEY, record_id TEXT NOT NULL, record_type TEXT NOT NULL, user_id TEXT NOT NULL, note TEXT,
  diff TEXT NOT NULL, run_id TEXT, kind TEXT NOT NULL DEFAULT 'update', created_at INTEGER NOT NULL, acted_as TEXT, decision_id TEXT, task_id TEXT, reviewed_by TEXT, cited_task_id TEXT);
CREATE TABLE description_entities (id TEXT PRIMARY KEY, description_id TEXT NOT NULL REFERENCES descriptions(id) ON DELETE CASCADE, entity_id TEXT,
  role TEXT NOT NULL DEFAULT 'creator', role_note TEXT, role_raw TEXT, sequence INTEGER NOT NULL DEFAULT 0, honorific TEXT, name_as_recorded TEXT,
  created_at INTEGER NOT NULL DEFAULT 0, related_to TEXT, relation_certainty TEXT, attributes TEXT NOT NULL DEFAULT '{}', attribution_certainty TEXT CHECK (attribution_certainty IS NULL OR attribution_certainty IN ('probable','possible')));
CREATE TABLE description_places (id TEXT PRIMARY KEY, description_id TEXT NOT NULL REFERENCES descriptions(id) ON DELETE CASCADE, place_id TEXT,
  role TEXT NOT NULL DEFAULT 'mentioned', role_note TEXT, role_raw TEXT, created_at INTEGER NOT NULL DEFAULT 0, attribution_certainty TEXT CHECK (attribution_certainty IS NULL OR attribution_certainty IN ('probable','possible')));
CREATE TABLE description_links (id TEXT PRIMARY KEY NOT NULL, tenant_id TEXT NOT NULL, description_a_id TEXT NOT NULL REFERENCES descriptions(id) ON DELETE CASCADE,
  description_b_id TEXT NOT NULL REFERENCES descriptions(id) ON DELETE CASCADE, created_by TEXT, created_at INTEGER NOT NULL, CHECK (description_a_id < description_b_id));
CREATE UNIQUE INDEX description_links_pair_idx ON description_links(description_a_id, description_b_id);
CREATE TABLE pipeline_volumes (id TEXT PRIMARY KEY, tenant_id TEXT, reference_code TEXT, description_id TEXT REFERENCES descriptions(id) ON DELETE RESTRICT,
  recipe_scope_description_id TEXT REFERENCES descriptions(id) ON DELETE RESTRICT);
CREATE TABLE pipeline_publications (id TEXT PRIMARY KEY, tenant_id TEXT, canonical_key TEXT, status TEXT);
CREATE TABLE export_runs (id TEXT PRIMARY KEY, tenant_id TEXT, federation_id TEXT, status TEXT, last_heartbeat_at INTEGER, started_at INTEGER, created_at INTEGER);
CREATE TABLE pipeline_run_volumes (id TEXT PRIMARY KEY, tenant_id TEXT, reference_code TEXT);
CREATE TABLE capture_deliveries (id TEXT PRIMARY KEY, tenant_id TEXT, reference_code TEXT);
CREATE TABLE pending_manifests (description_id TEXT PRIMARY KEY, tenant_id TEXT, bucket TEXT, key_prefix TEXT, object_key TEXT);
CREATE TABLE preservation_objects (id TEXT PRIMARY KEY, tenant_id TEXT, ocfl_id TEXT, reference_code TEXT, description_id TEXT);
CREATE TABLE pipeline_recipe_declarations (id TEXT PRIMARY KEY, scope_description_id TEXT REFERENCES descriptions(id) ON DELETE RESTRICT);
CREATE TABLE tasks (id TEXT PRIMARY KEY, tenant_id TEXT, state TEXT, volume_description_id TEXT REFERENCES descriptions(id) ON DELETE RESTRICT);
CREATE TABLE task_records (task_id TEXT, record_type TEXT, record_id TEXT, access TEXT, description_id TEXT);
CREATE TABLE query_tasks (task_id TEXT PRIMARY KEY);
${commentsDdl(["descriptions"])}
CREATE TABLE volumes (id TEXT PRIMARY KEY, tenant_id TEXT, reference_code TEXT, description_id TEXT REFERENCES descriptions(id) ON DELETE RESTRICT, manifest_url TEXT);
CREATE TABLE entries (id TEXT PRIMARY KEY, promoted_description_id TEXT REFERENCES descriptions(id));
CREATE VIRTUAL TABLE descriptions_fts USING fts5(reference_code, title, scope_content, notes, legacy_ids, tokenize='unicode61');
CREATE TRIGGER descriptions_fts_ai AFTER INSERT ON descriptions BEGIN
  INSERT INTO descriptions_fts(rowid, reference_code, title, scope_content, notes, legacy_ids)
  VALUES (new.rowid, new.reference_code, new.title, new.scope_content, new.notes, new.legacy_ids);
END;
CREATE TRIGGER descriptions_fts_au AFTER UPDATE ON descriptions BEGIN
  DELETE FROM descriptions_fts WHERE rowid = old.rowid;
  INSERT INTO descriptions_fts(rowid, reference_code, title, scope_content, notes, legacy_ids)
  VALUES (new.rowid, new.reference_code, new.title, new.scope_content, new.notes, new.legacy_ids);
END;
CREATE TRIGGER descriptions_fts_ad AFTER DELETE ON descriptions BEGIN
  DELETE FROM descriptions_fts WHERE rowid = old.rowid;
END;
`;

export interface Seed { [column: string]: string | number | null }

/** A database with two workspaces of one federation, one of another, and the descriptions given. */
export function database(seeds: Seed[]): DatabaseSync {
  const db = new DatabaseSync(":memory:", D1_LIMITS);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(DDL);
  db.prepare("INSERT INTO federations VALUES ('fed-1', 'test-fed', ?, ?, NULL, NULL)").run(BASE, BUCKET);
  db.exec(
    `INSERT INTO tenants VALUES ('${TENANT}', 'neogranadina', 'fed-1', NULL, 'isadg', 'https://site.test', 'Test site', 'Test provider', ` +
      `'https://provider.test', 'https://mets.test'), ('t-2', 'other', 'fed-1', NULL, 'isadg', NULL, NULL, NULL, NULL, NULL), ` +
      `('t-3', 'apart', 'fed-2', NULL, 'isadg', NULL, NULL, NULL, NULL, NULL);`,
  );
  db.exec(`INSERT INTO users (id, email, name, tenant_id, is_admin) VALUES ('user_001', 'admin@example.org', 'Admin', '${TENANT}', 1);`);
  const repository = db.prepare("INSERT INTO repositories (id, tenant_id, code, name, manifest_rights) VALUES (?, ?, ?, ?, ?)");
  repository.run(REPO, TENANT, "TR", "Test repository", "http://creativecommons.org/licenses/by-nc/4.0/");
  repository.run(REPO_NORIGHTS, TENANT, "NR", "Test repository without rights", null);
  db.exec("BEGIN");
  for (const s of seeds) seed(db, s);
  db.exec("COMMIT");
  return db;
}

export function seed(db: DatabaseSync, s: Seed): void {
  const r: Seed = { tenant_id: TENANT, repository_id: REPO, description_level: "file", updated_at: OLD, created_at: 1, is_published: 1, ...s };
  const cols = Object.keys(r);
  db.prepare(`INSERT INTO descriptions (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => r[c]));
}

export type Cells = Record<string, string>;
/** A change file whose header has the columns its rows fill. */
export const csvOf = (rows: Cells[]) => {
  const header = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return [header.join(","), ...rows.map((r) => header.map((h) => {
    const v = r[h] ?? "";
    return /[",\n\r]|^\s|\s$/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  }).join(","))].join("\n") + "\n";
};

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

/** The bucket and the public host: what is put under a key is what its address returns. */
export type Store = Map<string, string>;

export interface Run {
  report: DescriptionsReport;
  written: Map<string, string>;
  applied: string[][];
  puts: string[];
  events: string[];
  log: string[];
  /** The reads of the database when the plan's report was first written: one plan's. */
  planReads: number;
  /** The reads of the database in the whole run. */
  reads: number;
  /** The most fetches open at once. */
  openFetches: number;
}

export interface RunOptions {
  apply?: boolean;
  file?: string;
  store?: Store;
  /** Runs just before the SQL file is applied. */
  beforeApply?: (db: DatabaseSync) => void;
  /** Runs before each put, with its key and how many went before; a throw stops the run there. */
  beforePut?: (key: string, done: number) => void;
  /** Answers a fetch in place of the store, by address and how many times it was fetched before. */
  answer?: (url: string, before: number) => { status: number; text?: string } | undefined;
  /** Receives every file written, also when the run throws; runs that share it find each other's files. */
  written?: Map<string, string>;
  /** The refresh lock's text, by how many times it was read before; none by default. */
  lock?: (before: number) => string | null;
  /** Runs before each read of the database, with its SQL. */
  onRead?: (db: DatabaseSync, sql: string) => void;
}

let runs = 0;

export async function run(db: DatabaseSync, rows: Cells[], opts: RunOptions = {}): Promise<Run> {
  const written = opts.written ?? new Map<string, string>();
  const store = opts.store ?? new Map<string, string>();
  const applied: string[][] = [];
  const puts: string[] = [];
  const events: string[] = [];
  const log: string[] = [];
  const fetched = new Map<string, number>();
  let reads = 0;
  let planReads = 0;
  let open = 0;
  let openFetches = 0;
  let locks = 0;
  const name = opts.file ?? "test-changes.csv";
  const input = csvOf(rows);
  const suffix = (runs += 1).toString(16).padStart(8, "0");
  const report = await runDescriptions(
    { file: name, rows: parseDescriptionChangeFile(input, name), sha256: createHash("sha256").update(input).digest("hex") },
    { target: "staging", tenant: "neogranadina", actorEmail: "admin@example.org", apply: opts.apply ?? false, confirmProduction: false },
    {
      rows: async (sql) => {
        reads += 1;
        opts.onRead?.(db, sql);
        return d1Read(db, sql);
      },
      writeFile: (p, t) => {
        if (planReads === 0) planReads = reads;
        written.set(p, t);
      },
      createFile: (p, t) => {
        if (written.has(p)) throw new Error(`EEXIST: ${p}`);
        written.set(p, t);
      },
      readFile: (p) => written.get(p) ?? "",
      readIfPresent: (p) => written.get(p) ?? null,
      renameFile: (from, to) => {
        written.set(to, written.get(from)!);
        written.delete(from);
      },
      readLock: (key) => {
        if (key !== "reports/manifest-refresh/test-fed/apply.lock") throw new Error(`${key} is not the lock`);
        return opts.lock?.(locks++) ?? null;
      },
      newId: () => `${suffix}-0000-4000-8000-000000000000`,
      applyFile: (_p, statements) => {
        events.push("apply");
        applied.push(statements);
        opts.beforeApply?.(db);
        applyAsOneUnit(db, statements);
      },
      now: () => NOW,
      fetchManifest: async (url) => {
        open += 1;
        openFetches = Math.max(openFetches, open);
        await Promise.resolve();
        open -= 1;
        const address = url.replace(/[?#].*$/, "");
        const before = fetched.get(address) ?? 0;
        fetched.set(address, before + 1);
        const forced = opts.answer?.(address, before);
        if (forced) return forced;
        const held = store.get(address);
        return held === undefined ? { status: 404 } : { status: 200, text: held };
      },
      putObject: (bucket, key, body, path) => {
        if (bucket !== BUCKET || written.get(path) !== body) throw new Error(`${path} does not hold the body put in ${bucket}`);
        opts.beforePut?.(key, puts.length);
        events.push(`put ${key}`);
        puts.push(key);
        store.set(`${BASE}/${key}`, body);
      },
    },
    (line) => log.push(line),
  );
  return { report, written, applied, puts, events, log, planReads, reads, openFetches };
}

export const all = (db: DatabaseSync, sql: string) => db.prepare(sql).all() as Array<Record<string, any>>;
export const reasons = (r: DescriptionsReport) => r.refusals.map((f) => `${f.ref}: ${f.reason}`).join("\n");
export const statuses = (r: DescriptionsReport) => r.rows.map((x) => x.status);
export const snapshot = (db: DatabaseSync) => JSON.stringify([all(db, "SELECT * FROM descriptions ORDER BY id"), all(db, "SELECT * FROM changelog ORDER BY id")]);

// @version v0.12.0
