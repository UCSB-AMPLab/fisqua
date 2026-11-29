/**
 * Scripts — registering existing bags in the preservation registry
 *
 * This module runs `fisqua preservation register plan|apply`: it reads
 * every bag under a prefix of a federation's canonical bucket, from the
 * bag's own tag files (`./bag.ts`, through a `BagStore` from
 * `./rclone.ts`), and records each one in the registry of migration 0130:
 * one unit per reference code, one bag, one copy and one `registered`
 * event per bag, and one imported `fixity-check` event per row of a
 * reviewed checks file. `scripts/fisqua.ts` is a thin shell around
 * `runPreservationRegister`; the store, the reads, the writes, the clock
 * and the bookmark are injected, so the tests run it over fixture bags
 * and an in-memory SQLite database
 * (`tests/import/preservation-register.test.ts`).
 *
 *   `preservation register plan|apply --target staging|production
 *    --federation <slug> --location b2:<bucket> --prefix <prefix>
 *    --actor-email <email> [--unit-kind <kind>] [--collection-bags <file>] [--checks <file>]
 *    [--confirm-production]`
 *
 * Who acts: the user of `--actor-email`, who must be a platform admin,
 * an admin of the federation's lead workspace, or a steward of the
 * federation (a `federation_memberships` row of role `steward` for it),
 * in a workspace that is not disabled. Each event records that user's id as
 * its `actor`, and the email in its detail; the report records how they
 * acted. The rows that standing was read from are in the plan's read
 * set, so the SQL file refuses to apply once any of them changes.
 *
 * `--location` takes `b2:<bucket>`, the federation's preservation bucket
 * when it records one; `dropbox:` and `nas:` are refused as not yet
 * supported. `--prefix` is a key prefix in the bucket (`co-ahr/`), or
 * `""` for the bucket root; a trailing slash is added. `--unit-kind`
 * (free text: tomo, box, volume...) is the kind of every unit the run
 * creates, and is required when it creates one. `--collection-bags`
 * lists the collection-level bags, which belong to no unit: one
 * identifier per line, optionally followed by its stage (`captures` by
 * default); blank lines and lines starting with `#` are ignored.
 *
 * Each folder under the prefix whose top level holds a tag file is a bag;
 * the others are skipped and listed. A bag is refused, with its reasons,
 * when its identifier does not parse, when `./bag.ts` refuses it, or when
 * a bag of that identifier is already registered in the federation with
 * another manifest SHA-256, another tag-manifest SHA-256 (as when its
 * `bag-info.txt` changed), attached to another unit than its code names,
 * or without a copy at this location. A bag already registered with the
 * same manifests, unit and a copy here is "already registered", and
 * nothing is written for it. A unit is its federation's, workspace's and
 * code's (migration 0133): two workspaces' bags of one code get a unit
 * each, and a second bag of a workspace and code joins that workspace's
 * unit.
 *
 * The unit's reference code is the identifier's stem, or, when
 * `bag-info.txt` carries `Internal-Sender-Identifier`, that field's whole
 * value exactly as written (`MS 49`), provided the stem is its
 * normalised form (`referenceCodeOf` in `./bag.ts`); a bag whose stem is
 * not is refused. When the stem matches only after a `<country>-
 * <archive>-` prefix, the archive segment must be the slug of a
 * workspace of the federation, and the unit belongs to that workspace:
 * it is linked only to a description of that workspace, attributed to
 * it, and a bag whose code is a description of another workspace only is
 * refused.
 *
 * The unit's workspace is the one the identifier's prefix names; without
 * a prefix, the workspace of the one description of the federation whose
 * reference code equals the unit's exactly, or, with none or several,
 * the federation's lead workspace. The unit is the federation's unit of
 * that workspace and code when there is one, reused as it stands;
 * otherwise it is created, linked to the one description of that code in
 * that workspace, or unlinked and listed. There is no near matching.
 *
 * The copy is at location type `b2`, its locator the bucket and the bag's
 * key prefix (`zasqua-preservation/co-ahr/<bag>/`), role `canonical`,
 * state `present`. The `registered` event is `origin` run, against that
 * copy, with the listing's bytes and file count in its detail.
 *
 * The checks file (`--checks`, CSV) has exactly the columns
 * `bag_identifier, location, occurred_at, method, result, source, note`,
 * one row per documented check. `location` names the copy the check ran
 * against: `b2:<bucket>` (the bag's one copy in that bucket) or
 * `b2:<bucket>/<key prefix>`, or `<type>:<locator>` for another location
 * type; `occurred_at` is an ISO date (`2026-07-23`, read as midnight UTC)
 * or date and time with its zone, never later than the run; `method` and
 * `result` are the registry's own values; `source` names the record and
 * may not be blank; `note` goes into the event's detail. Each row becomes
 * one `fixity-check` event, `origin` imported. A row is refused when its
 * bag is not registered, before or in this run, when the bag has no copy,
 * or more than one, at its location, or when a value is not of its form.
 * The command trusts the file for which copy a check ran against: it is
 * prepared from the records and reviewed before it is applied.
 *
 * Every id is derived from what the row records (a SHA-256 of the
 * federation and reference code for a unit, of the federation and
 * identifier for a bag, of the bag, location type and locator for a copy,
 * of the bag, copy, time, method, result and source for an imported
 * check), so a run made again finds what an earlier run wrote, an
 * imported check is never written twice, and two rows of one file that
 * record the same check are refused.
 *
 * `plan` reads and writes the report (`.import/preservation-register_
 * <target>_<stamp>-<suffix>.json` and `.md`), as the other nouns' plans
 * do; it writes no SQL file and nothing to D1. `apply` refuses the whole
 * run when anything is refused. Otherwise it creates the SQL file beside
 * the report, prints the database's current bookmark (an apply to
 * production stops without one), checks the SQL file on disk against the
 * SQL planned, applies it as one unit, reads everything again and
 * plans again: every bag planned must read back already registered, in
 * the federation, attached to the unit planned, with its copy at the
 * locator planned; every unit created or used must read back in the
 * federation with the id, description and workspace planned, and each
 * description linked must still be of that workspace; every check must
 * read back already imported; and the second plan must refuse nothing and
 * find nothing to write, or the outcome is "not verified" and the exit
 * code 1. An apply to production needs `--confirm-production`, checked
 * before anything is read. Reads go through the command line's row reader,
 * which applies the production read lock and limits of `../d1-cli.ts`;
 * every read here is chunked by an IN list of at most 100 values.
 *
 * The plan records its read set: every row it read (the federation; the
 * acting user, their workspace and their stewardship; the federation's
 * workspaces, and its lead workspace wherever it is; the units, bags,
 * copies and imported checks it found; the descriptions of its codes and
 * those existing units link to), as table, id, and each column read with
 * the value read. A row read twice with a column of another value stops
 * the plan as changed while planning. A unit, created or reused, whose
 * workspace is not a workspace of the federation is refused. Every query selects the
 * columns it filters on, so they are in the set. The SQL file opens with
 * one guard per row of the set (`readSetGuard`), which fails, and so
 * refuses the whole file before anything is written, unless that row
 * still has every value read; there is no other guard. The read-back
 * reads the set again and reports every row that is gone or changed.
 * Every write is a plain INSERT, so a row written by someone else between
 * the plan and the apply aborts the file
 * on the registry's unique indexes and nothing of it is written.
 *
 * The read set and its recording reader, `resolveActor`, `readIn` and
 * `readSetGuard` are shared with `./check.ts`, whose writes are guarded
 * the same way.
 *
 * @version v0.10.0
 */

import { createHash } from "node:crypto";
import { parseCsv } from "../../../app/lib/import/csv";
import type { RowReader } from "../authority-links";
import { STATEMENT_BUDGET, oversizedStatements } from "../authority-merges";
import { guard } from "../cli/guard";
import {
  applyCheckedSqlFile,
  assertProductionConfirmed,
  exitCodeOfOutcome,
  runNameOf,
  type Outcome,
  type RunProviders,
  type Target,
} from "../cli/run-file";
import { escapeSql } from "../sql";
import { STAGES, isBagTop, parseBagIdentifier, readBag, referenceCodeOf, type CollectionBag, type ReadBag, type Stage } from "./bag";
import type { BagStore } from "./rclone";

export class PreservationStop extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreservationStop";
  }
}
const stop = (message: string) => new PreservationStop(message);

// ---------------------------------------------------------------------------
// The arguments and the files
// ---------------------------------------------------------------------------

export interface Location {
  type: "b2";
  bucket: string;
}

export interface RegisterArgs {
  command: "plan" | "apply";
  target: Target;
  federation: string;
  location: Location;
  prefix: string;
  unitKind: string | null;
  actorEmail: string;
  collectionBagsFile: string | null;
  checksFile: string | null;
  confirmProduction: boolean;
}

const USAGE =
  "Usage: fisqua preservation register plan|apply --target staging|production --federation <slug> --location b2:<bucket> " +
  "--prefix <prefix> --actor-email <email> [--unit-kind <kind>] [--collection-bags <file>] [--checks <file>] [--confirm-production]";

const BUCKET = /^[A-Za-z0-9][A-Za-z0-9-]{4,48}[A-Za-z0-9]$/;

/** `--location`: `b2:<bucket>`; Dropbox and the NAS are refused as not yet supported. */
export function parseLocation(value: string): Location {
  const m = /^([a-z0-9-]+):(.*)$/.exec(value);
  if (m && (m[1] === "dropbox" || m[1] === "nas")) throw stop(`--location ${m[1]}: is not yet supported; this command registers B2 copies only`);
  if (!m || m[1] !== "b2" || !BUCKET.test(m[2])) throw stop(`--location takes b2:<bucket>, not ${JSON.stringify(value)}`);
  return { type: "b2", bucket: m[2] };
}

/** `preservation register plan|apply ...`; see the module header. */
export function parseRegisterArgs(argv: string[]): RegisterArgs {
  const [noun, verb, command, ...rest] = argv;
  if (noun !== "preservation" || verb !== "register") throw stop(USAGE);
  if (command !== "plan" && command !== "apply") throw stop(`preservation register takes plan or apply\n${USAGE}`);
  let target: string | null = null;
  let federation = "";
  let location: Location | null = null;
  let prefix: string | null = null;
  let unitKind: string | null = null;
  let collectionBagsFile: string | null = null;
  let checksFile: string | null = null;
  let confirmProduction = false;
  let actorEmail = "";
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const value = () => {
      const v = rest[++i];
      if (v === undefined || v.startsWith("--")) throw stop(`${a} needs a value`);
      return v;
    };
    if (a === "--confirm-production") confirmProduction = true;
    else if (a === "--target") target = value();
    else if (a === "--federation") federation = value();
    else if (a === "--location") location = parseLocation(value());
    else if (a === "--prefix") prefix = value();
    else if (a === "--unit-kind") unitKind = value().trim() || null;
    else if (a === "--collection-bags") collectionBagsFile = value();
    else if (a === "--checks") checksFile = value();
    else if (a === "--actor-email") actorEmail = value();
    else throw stop(`Unknown argument: ${a}\n${USAGE}`);
  }
  if (target !== "staging" && target !== "production") throw stop("--target is staging or production");
  if (!federation) throw stop("--federation <slug> is required");
  if (!location) throw stop("--location b2:<bucket> is required");
  if (prefix === null) throw stop('--prefix <prefix> is required ("" for the bucket root)');
  if (!actorEmail) throw stop("--actor-email is required");
  prefix = prefix.replace(/^\/+/, "");
  if (prefix !== "" && !prefix.endsWith("/")) prefix = `${prefix}/`;
  return { command, target, federation, location, prefix, unitKind, actorEmail, collectionBagsFile, checksFile, confirmProduction };
}

/** The collection-bags file: one identifier per line, optionally its stage. */
export function parseCollectionBags(text: string, file: string): CollectionBag[] {
  const out: CollectionBag[] = [];
  const seen = new Set<string>();
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    const [identifier, stage = "captures", ...extra] = line.split(/\s+/);
    if (extra.length > 0) throw stop(`${file} line ${i + 1}: one identifier and an optional stage per line`);
    if (!(STAGES as readonly string[]).includes(stage)) throw stop(`${file} line ${i + 1}: ${stage} is not a stage (${STAGES.join(", ")})`);
    if (seen.has(identifier)) throw stop(`${file} line ${i + 1}: ${identifier} is listed twice`);
    seen.add(identifier);
    out.push({ identifier, stage: stage as Stage, line: i + 1 });
  });
  return out;
}

export const CHECK_COLUMNS = ["bag_identifier", "location", "occurred_at", "method", "result", "source", "note"] as const;
export const CHECK_METHODS = ["bagit-full", "manifest-compare", "payload-oxum", "rclone-check", "md5-crosscheck"] as const;
export const CHECK_RESULTS = ["pass", "fail", "partial"] as const;
const LOCATION_TYPES = ["b2", "dropbox", "nas", "glacier", "ucsb-storage", "physical-media", "other"] as const;

export interface CheckRow {
  line: number;
  cells: Record<(typeof CHECK_COLUMNS)[number], string>;
}
export interface ChecksFile {
  file: string;
  rows: CheckRow[];
}

/** The checks file: exactly the reviewed columns, in any order. */
export function parseChecksFile(text: string, file: string): ChecksFile {
  const csv = parseCsv(text);
  const headers = csv.headers.map((h) => h.trim());
  const missing = CHECK_COLUMNS.filter((c) => !headers.includes(c));
  const unknown = headers.filter((h) => !(CHECK_COLUMNS as readonly string[]).includes(h));
  if (missing.length > 0 || unknown.length > 0) {
    throw stop(
      `${file} takes exactly the columns ${CHECK_COLUMNS.join(", ")}` +
        (missing.length ? `; it lacks ${missing.join(", ")}` : "") + (unknown.length ? `; it has ${unknown.join(", ")}` : ""),
    );
  }
  const rows: CheckRow[] = [];
  csv.rows.forEach((cells, i) => {
    if (cells.every((c) => c.trim() === "")) return;
    const row = Object.fromEntries(CHECK_COLUMNS.map((c) => [c, (cells[headers.indexOf(c)] ?? "").trim()])) as CheckRow["cells"];
    rows.push({ line: i + 2, cells: row });
  });
  return { file, rows };
}

/** An ISO date (midnight UTC) or date and time with its zone, in epoch milliseconds, or null. */
export function parseOccurredAt(value: string): number | null {
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (date) {
    const [y, m, d] = [Number(date[1]), Number(date[2]), Number(date[3])];
    const ms = Date.UTC(y, m - 1, d);
    const back = new Date(ms);
    return back.getUTCFullYear() === y && back.getUTCMonth() === m - 1 && back.getUTCDate() === d ? ms : null;
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  if (parseOccurredAt(value.slice(0, 10)) === null) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

// ---------------------------------------------------------------------------
// Ids
// ---------------------------------------------------------------------------

/** A stable id from what the row records; see the module header. */
export function registryId(...parts: Array<string | number>): string {
  const hex = createHash("sha256").update(parts.map(String).join("\u0000"), "utf8").digest("hex").slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ---------------------------------------------------------------------------
// Reading and planning
// ---------------------------------------------------------------------------

export interface Refusal {
  ref: string;
  reason: string;
}

type Row = Record<string, unknown>;

/** One row the plan relied on: its table, its id, and every column it read with the value read. */
export interface ReadSetEntry {
  table: string;
  id: string;
  values: Record<string, unknown>;
}

/**
 * The rows a plan read, by table and id. Every query of the plan selects
 * plain columns, `id` among them, so each row it returns is recorded as
 * read. A row read twice keeps its first values and adds the columns only
 * the later read gave; a column the later read gives another value stops
 * the plan ("changed while planning"), since the plan may have decided on
 * the first value and the guard would hold it to the second.
 */
export class ReadSet {
  private rows = new Map<string, ReadSetEntry>();

  add(table: string, found: Row[]): void {
    for (const row of found) {
      if (row.id === undefined || row.id === null) throw new Error(`A read of ${table} returned a row without its id`);
      const id = String(row.id);
      const key = `${table}\u0000${id}`;
      const held = this.rows.get(key);
      if (held) {
        for (const [column, value] of Object.entries(row)) {
          if (column in held.values && held.values[column] !== value) {
            throw stop(
              `${table} ${id} changed while planning: ${column} was read as ${JSON.stringify(held.values[column])}, ` +
                `then as ${JSON.stringify(value)}; plan again`,
            );
          }
        }
      }
      this.rows.set(key, { table, id, values: { ...row, ...(held?.values ?? {}) } });
    }
  }

  entries(): ReadSetEntry[] {
    return [...this.rows.values()];
  }
}

/** A reader that records every row it returns in `set` as a row of `table`. */
export const recording = (rows: RowReader, set: ReadSet) => (table: string) => async (sql: string): Promise<Row[]> => {
  const found = await rows(sql);
  set.add(table, found);
  return found;
};

/**
 * The guard that a row is as the plan read it: one statement per row,
 * comparing every column read with `IS`, so a NULL compares as read.
 */
export function readSetGuard(entry: ReadSetEntry): string {
  const columns = Object.keys(entry.values);
  const condition = columns.map((c) => `${c} IS ${escapeSql(entry.values[c])}`).join(" AND ");
  return guard(
    `EXISTS (SELECT 1 FROM ${entry.table} WHERE ${condition})`,
    `${entry.table} ${entry.id} is not as the plan read it (${columns.join(", ")})`,
  );
}
const str = (v: unknown) => (v === null || v === undefined ? null : String(v));

export interface Federation {
  id: string;
  slug: string;
  leadTenantId: string | null;
  enabled: boolean;
  bucket: string | null;
}

interface UnitPlan {
  id: string;
  referenceCode: string;
  status: "create" | "reuse";
  descriptionId: string | null;
  tenantId: string | null;
  note: string | null;
  /** The workspace slug the identifier's prefix named, or null. */
  workspace: string | null;
}

export type BagStatus = "register" | "already registered" | "refused";

interface BagPlan {
  identifier: string;
  status: BagStatus;
  reasons: string[];
  referenceCode: string | null;
  stage: Stage | null;
  generation: string | null;
  bag: ReadBag | null;
  locator: string;
  bagId: string;
  copyId: string;
  eventId: string;
  unit: UnitPlan | null;
}

export type CheckStatus = "import" | "already imported" | "refused";

interface CheckPlan {
  row: CheckRow;
  status: CheckStatus;
  reason: string | null;
  bagId: string | null;
  copyId: string | null;
  locationType: string | null;
  locator: string | null;
  occurredAt: number | null;
  eventId: string | null;
}

/** Who acts: a platform admin, an admin of the federation's lead workspace, or a steward of the federation. */
export interface PreservationActor {
  id: string;
  email: string;
  homeTenantId: string;
  basis: "platform-admin" | "lead-admin" | "federation-steward";
}

/** The user of `email`, if they may write the federation's registry; see the module header. */
export async function resolveActor(
  read: (table: string) => RowReader,
  email: string,
  federation: Federation,
  doing = "register bags in",
): Promise<PreservationActor> {
  const [u] = await read("users")(
    `SELECT id, email, tenant_id, is_admin, is_platform_admin FROM users WHERE lower(email) = lower(${escapeSql(email)})`,
  );
  if (!u) throw stop(`No user has the email ${email}`);
  const actor = { id: String(u.id), email: String(u.email), homeTenantId: String(u.tenant_id) };
  if (Number(u.is_platform_admin) === 1) return { ...actor, basis: "platform-admin" };
  const [home] = await read("tenants")(
    `SELECT id, federation_id, slug, disabled_at FROM tenants WHERE id = ${escapeSql(actor.homeTenantId)}`,
  );
  if (home && (home.disabled_at === null || home.disabled_at === undefined)) {
    if (Number(u.is_admin) === 1 && actor.homeTenantId === federation.leadTenantId) return { ...actor, basis: "lead-admin" };
    const [m] = await read("federation_memberships")(
      "SELECT id, user_id, federation_id, role FROM federation_memberships " +
        `WHERE user_id = ${escapeSql(actor.id)} AND federation_id = ${escapeSql(federation.id)} AND role = 'steward'`,
    );
    if (m) return { ...actor, basis: "federation-steward" };
  }
  throw stop(
    `${email} may not ${doing} ${federation.slug}: not a platform admin, not an admin of the federation's lead workspace, ` +
      "and not a steward of the federation",
  );
}

interface RegisterState {
  actor: PreservationActor;
  federation: Federation;
  skipped: string[];
  readings: Array<{
    identifier: string;
    parsed: ReturnType<typeof parseBagIdentifier>;
    reading: Awaited<ReturnType<typeof readBag>> | null;
    /** The unit's reference code (`referenceCodeOf`), or the reason it has none. */
    code: string | null;
    codeReason: string | null;
    /** The slug of the only workspace the code may belong to, when a prefix was taken off the stem. */
    workspace: string | null;
  }>;
  /** The federation's workspaces, by slug. */
  tenants: Map<string, string>;
  units: Map<string, Row>;
  bags: Map<string, Row>;
  copies: Row[];
  descriptions: Map<string, Row[]>;
  /** The descriptions the federation's existing units link to, by id, wherever they are. */
  descriptionsById: Map<string, Row>;
  events: Set<string>;
  /** Every row the plan read. */
  readSet: ReadSetEntry[];
  /** The run's clock: no imported check may be later. */
  now: number;
}

interface RegisterPlan {
  bags: BagPlan[];
  units: UnitPlan[];
  checks: CheckPlan[];
  refusals: Refusal[];
}

const IN_CHUNK = 100;
const chunked = <T>(values: T[]): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += IN_CHUNK) out.push(values.slice(i, i + IN_CHUNK));
  return out;
};
const inList = (values: string[]) => values.map(escapeSql).join(", ");

export async function readIn(rows: RowReader, values: string[], sql: (list: string) => string): Promise<Row[]> {
  if (values.length === 0) return [];
  const out: Row[] = [];
  for (const chunk of chunked([...new Set(values)].sort())) out.push(...(await rows(sql(inList(chunk)))));
  return out;
}

async function readState(
  args: RegisterArgs,
  input: RegisterInput,
  store: BagStore,
  rows: RowReader,
  collectionBags: Map<string, CollectionBag>,
  now: number,
): Promise<RegisterState> {
  const set = new ReadSet();
  const read = recording(rows, set);
  const fed = (await read("federations")(
    "SELECT id, slug, lead_tenant_id, preservation_enabled, preservation_bucket FROM federations " +
      `WHERE slug = ${escapeSql(args.federation)}`,
  ))[0];
  if (!fed) throw stop(`No federation has the slug ${args.federation}`);
  const federation: Federation = {
    id: String(fed.id),
    slug: String(fed.slug),
    leadTenantId: str(fed.lead_tenant_id),
    enabled: Number(fed.preservation_enabled) === 1,
    bucket: str(fed.preservation_bucket),
  };
  if (federation.bucket !== null && federation.bucket !== args.location.bucket) {
    throw stop(`The federation ${federation.slug} records ${federation.bucket} as its preservation bucket, not ${args.location.bucket}`);
  }
  const actor = await resolveActor(read, args.actorEmail, federation);

  const skipped: string[] = [];
  const readings: RegisterState["readings"] = [];
  for (const identifier of await store.listDirectories(args.prefix)) {
    const top = await store.listObjects(`${args.prefix}${identifier}/`, false);
    if (!isBagTop(top)) {
      skipped.push(identifier);
      continue;
    }
    const parsed = parseBagIdentifier(identifier, collectionBags);
    const reading = parsed.kind === "refused" ? null : await readBag(store, args.prefix, identifier);
    let code: string | null = null;
    let codeReason: string | null = null;
    let workspace: string | null = null;
    if (parsed.kind === "unit") {
      const resolved = referenceCodeOf(parsed.referenceCode, reading?.kind === "bag" ? reading.bag.senderIdentifier : null);
      if ("code" in resolved) {
        code = resolved.code;
        workspace = resolved.workspace;
      } else codeReason = resolved.reason;
    }
    readings.push({ identifier, parsed, reading, code, codeReason, workspace });
  }

  const codes = readings.flatMap((r) => (r.code !== null ? [r.code] : []));
  const identifiers = [...readings.map((r) => r.identifier), ...(input.checks?.rows ?? []).map((r) => r.cells.bag_identifier).filter(Boolean)];
  const fid = escapeSql(federation.id);
  // Each query selects the columns it filters on, so the read set holds them.
  const tenantRows = await read("tenants")(`SELECT id, federation_id, slug, disabled_at FROM tenants WHERE federation_id = ${fid}`);
  // The lead workspace a new unit falls back to, read wherever it is, so the
  // read set holds it and a lead outside the federation is refused.
  if (federation.leadTenantId !== null && !tenantRows.some((t) => String(t.id) === federation.leadTenantId)) {
    await read("tenants")(`SELECT id, federation_id, slug, disabled_at FROM tenants WHERE id = ${escapeSql(federation.leadTenantId)}`);
  }
  const units = await readIn(read("preservation_units"), codes, (list) =>
    "SELECT id, federation_id, tenant_id, reference_code, description_id FROM preservation_units " +
      `WHERE federation_id = ${fid} AND reference_code IN (${list})`);
  const bags = await readIn(read("preservation_bags"), identifiers, (list) =>
    "SELECT id, federation_id, bag_identifier, unit_id, manifest_sha256, tagmanifest_sha256, state FROM preservation_bags " +
      `WHERE federation_id = ${fid} AND bag_identifier IN (${list})`);
  const bagIds = bags.map((b) => String(b.id));
  const copies = await readIn(read("preservation_copies"), bagIds, (list) =>
    `SELECT id, bag_id, location_type, locator, role, state FROM preservation_copies WHERE bag_id IN (${list})`);
  const events = await readIn(read("preservation_events"), bagIds, (list) =>
    "SELECT id, federation_id, bag_id, kind, origin FROM preservation_events WHERE kind = 'fixity-check' AND origin = 'imported' " +
      `AND federation_id = ${fid} AND bag_id IN (${list})`);
  const descriptionRows = await readIn(read("descriptions"), codes, (list) =>
    "SELECT id, tenant_id, reference_code FROM descriptions " +
      `WHERE tenant_id IN (SELECT id FROM tenants WHERE federation_id = ${fid}) AND reference_code IN (${list})`);
  // The descriptions existing units link to, by id: a unit's link may name one outside the federation.
  const linked = units.map((u) => str(u.description_id)).filter((x): x is string => x !== null);
  const linkedRows = await readIn(read("descriptions"), linked, (list) =>
    `SELECT id, tenant_id, reference_code FROM descriptions WHERE id IN (${list})`);
  const descriptions = new Map<string, Row[]>();
  for (const d of descriptionRows) descriptions.set(String(d.reference_code), [...(descriptions.get(String(d.reference_code)) ?? []), d]);
  return {
    actor,
    federation,
    tenants: new Map(tenantRows.map((t) => [String(t.slug), String(t.id)])),
    skipped,
    readings,
    units: new Map(units.map((u) => [unitKey(String(u.tenant_id), String(u.reference_code)), u])),
    bags: new Map(bags.map((b) => [String(b.bag_identifier), b])),
    copies,
    descriptions,
    descriptionsById: new Map(linkedRows.map((d) => [String(d.id), d])),
    events: new Set(events.map((e) => String(e.id))),
    readSet: set.entries(),
    now,
  };
}

/**
 * Why a code that matched only after a `<country>-<archive>-` prefix may
 * not be registered: the archive segment names no workspace of the
 * federation, or the code is a description of another workspace only.
 */
function workspaceReasons(code: string, workspace: string, state: RegisterState): string[] {
  const home = state.tenants.get(workspace);
  if (!home) return [`no workspace of ${state.federation.slug} has the slug ${workspace}, which the identifier's prefix names`];
  const slugOf = new Map([...state.tenants].map(([slug, id]) => [id, slug]));
  const reasons: string[] = [];
  const descriptions = state.descriptions.get(code) ?? [];
  if (descriptions.length > 0 && !descriptions.some((d) => String(d.tenant_id) === home)) {
    const others = [...new Set(descriptions.map((d) => slugOf.get(String(d.tenant_id)) ?? String(d.tenant_id)))].join(", ");
    reasons.push(`${code} is a description of ${others}, not of the ${workspace} workspace the identifier names`);
  }
  return reasons;
}

/**
 * Why a code's unit may not take a new bag: the workspace a new unit
 * would belong to (the lead workspace among them) is not a workspace of
 * the federation; or the existing unit's workspace is not, or it links to
 * a description that is not of its workspace.
 */
function unitReasons(code: string, workspace: string | null, state: RegisterState): string[] {
  const home = homeOf(code, workspace, state);
  const existing = state.units.get(unitKey(home, code));
  if (!existing) {
    return home !== null && ![...state.tenants.values()].includes(home)
      ? [`the unit ${code} would belong to workspace ${home}, which is not a workspace of ${state.federation.slug}`]
      : [];
  }
  const reasons: string[] = [];
  const tenant = str(existing.tenant_id);
  const fedTenants = new Set(state.tenants.values());
  if (tenant === null || !fedTenants.has(tenant)) {
    reasons.push(`the unit ${code} (${String(existing.id)}) belongs to workspace ${tenant}, which is not a workspace of ${state.federation.slug}`);
  }
  const description = str(existing.description_id);
  if (description !== null) {
    const d = state.descriptionsById.get(description);
    if (!d || str(d.tenant_id) !== tenant) {
      reasons.push(`the unit ${code} (${String(existing.id)}) is linked to description ${description}, which is not of its workspace`);
    }
  }
  return reasons;
}

/** A unit's key within the federation: its workspace and reference code (migration 0133). */
export const unitKey = (tenantId: string | null, code: string) => `${tenantId ?? ""}\u0000${code}`;

/**
 * The workspace a code's unit belongs to: the workspace the identifier's
 * prefix names; otherwise the workspace of the one description of that
 * code in the federation; otherwise, with none or several, the lead
 * workspace.
 */
function homeOf(code: string, workspace: string | null, state: RegisterState): string | null {
  if (workspace !== null) return state.tenants.get(workspace) ?? null;
  const matches = state.descriptions.get(code) ?? [];
  return matches.length === 1 ? String(matches[0].tenant_id) : state.federation.leadTenantId;
}

function planRegister(args: RegisterArgs, input: RegisterInput, state: RegisterState): RegisterPlan {
  const fed = state.federation;
  const refusals: Refusal[] = [];
  // A unit is its federation's, workspace's and code's (migration 0133):
  // planned and existing units are keyed by workspace and code, the
  // federation being the run's.
  const units = new Map<string, UnitPlan>();
  const unitFor = (code: string, workspace: string | null): UnitPlan => {
    const home = homeOf(code, workspace, state);
    const key = unitKey(home, code);
    const held = units.get(key);
    if (held) return held;
    const existing = state.units.get(key);
    let plan: UnitPlan;
    if (existing) {
      plan = {
        id: String(existing.id), referenceCode: code, status: "reuse",
        descriptionId: str(existing.description_id), tenantId: str(existing.tenant_id), note: null, workspace,
      };
    } else {
      const all = state.descriptions.get(code) ?? [];
      const matches = all.filter((d) => String(d.tenant_id) === home);
      const one = matches.length === 1 ? matches[0] : null;
      plan = {
        id: registryId("unit", fed.id, home ?? "", code), referenceCode: code, status: "create",
        descriptionId: one ? String(one.id) : null,
        tenantId: home,
        note: workspace === null && all.length > 1 ? `${all.length} descriptions of the federation have this reference code` : null,
        workspace,
      };
    }
    units.set(key, plan);
    return plan;
  };

  const bags: BagPlan[] = [];
  for (const { identifier, parsed, reading, code, codeReason, workspace } of state.readings) {
    const locator = `${args.location.bucket}/${args.prefix}${identifier}/`;
    const bagId = str(state.bags.get(identifier)?.id) ?? registryId("bag", fed.id, identifier);
    const copyId = registryId("copy", bagId, "b2", locator);
    const plan: BagPlan = {
      identifier, status: "register", reasons: [], referenceCode: null, stage: null, generation: null, bag: null, locator,
      bagId, copyId, eventId: registryId("event", bagId, "registered", copyId), unit: null,
    };
    if (parsed.kind === "refused") plan.reasons.push(parsed.reason);
    else {
      plan.referenceCode = code;
      plan.stage = parsed.stage;
      plan.generation = parsed.generation;
    }
    if (reading?.kind === "refused") plan.reasons.push(...reading.reasons);
    if (codeReason !== null) plan.reasons.push(codeReason);
    if (code !== null && workspace !== null) plan.reasons.push(...workspaceReasons(code, workspace, state));
    if (reading?.kind === "bag") plan.bag = reading.bag;
    const existing = state.bags.get(identifier);
    if (plan.reasons.length === 0 && existing && plan.bag) {
      const copy = state.copies.find((c) => String(c.bag_id) === bagId && c.location_type === "b2" && c.locator === locator);
      const expectedUnit = code === null ? null : str(state.units.get(unitKey(homeOf(code, workspace, state), code))?.id);
      if (str(existing.manifest_sha256) !== plan.bag.manifestSha256) {
        plan.reasons.push(
          `already registered with manifest SHA-256 ${str(existing.manifest_sha256) ?? "none"}; manifest-sha256.txt now reads ${plan.bag.manifestSha256}`,
        );
      } else if (str(existing.tagmanifest_sha256) !== plan.bag.tagmanifestSha256) {
        plan.reasons.push(
          `already registered with tag manifest SHA-256 ${str(existing.tagmanifest_sha256) ?? "none"}; ` +
            `tagmanifest-sha256.txt now reads ${plan.bag.tagmanifestSha256}`,
        );
      } else if (str(existing.unit_id) !== expectedUnit) {
        plan.reasons.push(
          `${identifier} is registered attached to unit ${str(existing.unit_id) ?? "none"}, not to ` +
            (code === null ? "no unit, as a collection-level bag" : `the unit of ${code} (${expectedUnit ?? "none in the federation"})`),
        );
      } else if (!copy) {
        plan.reasons.push(`already registered, with no copy at ${locator}; adding a copy to a registered bag is not yet supported`);
      } else {
        plan.status = "already registered";
        plan.copyId = String(copy.id);
      }
    }
    if (plan.reasons.length === 0 && plan.status === "register" && code !== null) {
      plan.reasons.push(...unitReasons(code, workspace, state));
    }
    if (plan.reasons.length > 0) {
      plan.status = "refused";
      refusals.push({ ref: identifier, reason: plan.reasons.join("; ") });
    } else if (plan.status === "register" && code !== null) {
      plan.unit = unitFor(code, workspace);
    } else if (plan.status === "already registered" && code !== null && state.units.has(unitKey(homeOf(code, workspace, state), code))) {
      plan.unit = unitFor(code, workspace);
    }
    bags.push(plan);
  }

  const checks: CheckPlan[] = [];
  const seenChecks = new Map<string, number>();
  for (const row of input.checks?.rows ?? []) {
    const c = row.cells;
    const plan: CheckPlan = { row, status: "import", reason: null, bagId: null, copyId: null, locationType: null, locator: null, occurredAt: null, eventId: null };
    const refuse = (reason: string) => {
      plan.status = "refused";
      plan.reason = reason;
    };
    const occurredAt = parseOccurredAt(c.occurred_at);
    const loc = /^([a-z0-9-]+):(.+)$/.exec(c.location);
    const inRun = bags.find((b) => b.identifier === c.bag_identifier);
    const held = state.bags.get(c.bag_identifier);
    if (!c.bag_identifier) refuse("bag_identifier is blank");
    else if (occurredAt === null) refuse(`occurred_at ${JSON.stringify(c.occurred_at)} is not an ISO date, or a date and time with its zone`);
    else if (occurredAt > state.now) refuse(`occurred_at ${c.occurred_at} is later than this run`);
    else if (!(CHECK_METHODS as readonly string[]).includes(c.method)) refuse(`method ${JSON.stringify(c.method)} is not one of ${CHECK_METHODS.join(", ")}`);
    else if (!(CHECK_RESULTS as readonly string[]).includes(c.result)) refuse(`result ${JSON.stringify(c.result)} is not one of ${CHECK_RESULTS.join(", ")}`);
    else if (!c.source) refuse("source is blank: an imported check names the record it comes from");
    else if (!loc || !(LOCATION_TYPES as readonly string[]).includes(loc[1])) {
      refuse(`location ${JSON.stringify(c.location)} is not <type>:<locator> with a type of ${LOCATION_TYPES.join(", ")}`);
    } else if (inRun?.status === "refused") refuse(`the bag ${c.bag_identifier} is refused in this run`);
    else if (!held && inRun?.status !== "register") refuse(`the bag ${c.bag_identifier} is not registered, in this run or before`);
    else {
      const bagId = inRun?.bagId ?? String(held!.id);
      const candidates: Array<{ id: string; type: string; locator: string }> = [
        ...state.copies.filter((x) => String(x.bag_id) === bagId).map((x) => ({ id: String(x.id), type: String(x.location_type), locator: String(x.locator) })),
        ...(inRun?.status === "register" ? [{ id: inRun.copyId, type: "b2", locator: inRun.locator }] : []),
      ];
      const [type, rest] = [loc[1], loc[2]];
      const wanted = type === "b2" && !rest.includes("/")
        ? (x: { type: string; locator: string }) => x.type === "b2" && x.locator.startsWith(`${rest}/`)
        : (x: { type: string; locator: string }) => x.type === type && x.locator.replace(/\/+$/, "") === rest.replace(/\/+$/, "");
      const found = candidates.filter(wanted);
      if (found.length === 0) refuse(`the bag ${c.bag_identifier} has no copy at ${c.location}`);
      else if (found.length > 1) refuse(`the bag ${c.bag_identifier} has ${found.length} copies at ${c.location}; name the key prefix`);
      else {
        plan.bagId = bagId;
        plan.copyId = found[0].id;
        plan.locator = found[0].locator;
        plan.locationType = found[0].type;
        plan.occurredAt = occurredAt;
        plan.eventId = registryId("check", bagId, found[0].id, occurredAt, c.method, c.result, c.source);
        const earlier = seenChecks.get(plan.eventId);
        if (earlier !== undefined) refuse(`it records the same check as line ${earlier}`);
        else {
          seenChecks.set(plan.eventId, row.line);
          if (state.events.has(plan.eventId)) plan.status = "already imported";
        }
      }
    }
    if (plan.status === "refused") refusals.push({ ref: `${input.checks!.file} line ${row.line}`, reason: plan.reason! });
    checks.push(plan);
  }

  return { bags, units: [...units.values()], checks, refusals };
}

const hasWrites = (plan: RegisterPlan) => plan.bags.some((b) => b.status === "register") || plan.checks.some((c) => c.status === "import");

// ---------------------------------------------------------------------------
// The SQL
// ---------------------------------------------------------------------------

function statementsOf(args: RegisterArgs, input: RegisterInput, plan: RegisterPlan, state: RegisterState, now: number, stamp: string): string[] {
  const fed = state.federation;
  const v = escapeSql;
  const actor = state.actor;
  // Every row the plan read, as it read it, before anything is written.
  const sql: string[] = state.readSet.map(readSetGuard);
  for (const u of plan.units.filter((x) => x.status === "create")) {
    sql.push(
      "INSERT INTO preservation_units (id, federation_id, tenant_id, reference_code, unit_kind, description_id, created_at, updated_at) VALUES " +
        `(${v(u.id)}, ${v(fed.id)}, ${v(u.tenantId)}, ${v(u.referenceCode)}, ${v(args.unitKind)}, ${v(u.descriptionId)}, ${now}, ${now});`,
    );
  }
  for (const b of plan.bags.filter((x) => x.status === "register")) {
    const bag = b.bag!;
    sql.push(
      "INSERT INTO preservation_bags (id, federation_id, unit_id, bag_identifier, stage, payload_layout, generation, payload_oxum, " +
        "manifest_sha256, tagmanifest_sha256, bag_info, bagging_date, supersedes_bag_id, state, created_at, updated_at) VALUES " +
        `(${v(b.bagId)}, ${v(fed.id)}, ${v(b.unit?.id ?? null)}, ${v(b.identifier)}, ${v(b.stage)}, ${v(bag.layout)}, ${v(b.generation)}, ` +
        `${v(bag.payloadOxum)}, ${v(bag.manifestSha256)}, ${v(bag.tagmanifestSha256)}, ${v(JSON.stringify(bag.bagInfo))}, ` +
        `${v(bag.baggingDate)}, NULL, 'current', ${now}, ${now});`,
    );
    sql.push(
      "INSERT INTO preservation_copies (id, bag_id, location_type, locator, role, object_lock, retain_until, state, created_at, updated_at) VALUES " +
        `(${v(b.copyId)}, ${v(b.bagId)}, 'b2', ${v(b.locator)}, 'canonical', 'none', NULL, 'present', ${now}, ${now});`,
    );
    const detail = {
      run: stamp, actorEmail: actor.email, locator: b.locator, payloadOxum: bag.payloadOxum, listing: { bytes: bag.bytes, files: bag.files },
    };
    sql.push(
      "INSERT INTO preservation_events (id, federation_id, bag_id, copy_id, kind, result, method, origin, source, detail, actor, occurred_at, recorded_at) VALUES " +
        `(${v(b.eventId)}, ${v(fed.id)}, ${v(b.bagId)}, ${v(b.copyId)}, 'registered', NULL, NULL, 'run', NULL, ${v(JSON.stringify(detail))}, ` +
        `${v(actor.id)}, ${now}, ${now});`,
    );
  }
  for (const c of plan.checks.filter((x) => x.status === "import")) {
    const detail = {
      run: stamp, actorEmail: actor.email, file: input.checks!.file, line: c.row.line, location: c.row.cells.location, note: c.row.cells.note || null,
    };
    sql.push(
      "INSERT INTO preservation_events (id, federation_id, bag_id, copy_id, kind, result, method, origin, source, detail, actor, occurred_at, recorded_at) VALUES " +
        `(${v(c.eventId)}, ${v(fed.id)}, ${v(c.bagId)}, ${v(c.copyId)}, 'fixity-check', ${v(c.row.cells.result)}, ${v(c.row.cells.method)}, ` +
        `'imported', ${v(c.row.cells.source)}, ${v(JSON.stringify(detail))}, ${v(actor.id)}, ${c.occurredAt}, ${now});`,
    );
  }
  return sql;
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

export interface RegisterReport {
  stamp: string;
  target: Target;
  federation: { id: string; slug: string; preservationEnabled: boolean };
  actor: { id: string; email: string; basis: PreservationActor["basis"] };
  location: string;
  prefix: string;
  unitKind: string | null;
  applied: boolean;
  outcome: Outcome;
  problems: string[];
  bookmark: string | null;
  totals: {
    bags: number;
    register: number;
    alreadyRegistered: number;
    /** Refusals of bags and of checks rows. */
    refused: number;
    skipped: number;
    unitsCreated: number;
    unitsReused: number;
    unlinked: number;
    checks: number;
    checksImport: number;
    checksAlreadyImported: number;
    statements: number;
    sqlBytes: number;
    largestStatement: number;
  };
  refusals: Refusal[];
  /** Every row the plan read, as it read it; the SQL file opens with one guard for each. */
  readSet: ReadSetEntry[];
  bags: Array<{
    identifier: string; status: BagStatus; referenceCode: string | null; stage: Stage | null; generation: string | null;
    layout: string | null; payloadOxum: string | null; manifestSha256: string | null; locator: string; unit: "create" | "reuse" | null;
  }>;
  units: Array<{ referenceCode: string; id: string; status: "create" | "reuse"; descriptionId: string | null; tenantId: string | null; note: string | null }>;
  /** Reference codes of the units this run creates or uses that no description is linked to. */
  unlinked: string[];
  checks: Array<{
    line: number; bag: string; location: string; locator: string | null; occurredAt: string; method: string; result: string;
    source: string; status: CheckStatus;
  }>;
  skipped: string[];
}

function reportOf(args: RegisterArgs, plan: RegisterPlan, state: RegisterState, sql: string[] | null, stamp: string): RegisterReport {
  const units = plan.units;
  const unlinked = units.filter((u) => u.descriptionId === null).map((u) => u.referenceCode).sort();
  return {
    stamp,
    target: args.target,
    federation: { id: state.federation.id, slug: state.federation.slug, preservationEnabled: state.federation.enabled },
    actor: { id: state.actor.id, email: state.actor.email, basis: state.actor.basis },
    location: `b2:${args.location.bucket}`,
    prefix: args.prefix,
    unitKind: args.unitKind,
    applied: false,
    outcome: "dry run",
    problems: [],
    bookmark: null,
    totals: {
      bags: plan.bags.length,
      register: plan.bags.filter((b) => b.status === "register").length,
      alreadyRegistered: plan.bags.filter((b) => b.status === "already registered").length,
      refused: plan.refusals.length,
      skipped: state.skipped.length,
      unitsCreated: units.filter((u) => u.status === "create").length,
      unitsReused: units.filter((u) => u.status === "reuse" && plan.bags.some((b) => b.status === "register" && b.unit === u)).length,
      unlinked: unlinked.length,
      checks: plan.checks.length,
      checksImport: plan.checks.filter((c) => c.status === "import").length,
      checksAlreadyImported: plan.checks.filter((c) => c.status === "already imported").length,
      statements: sql?.length ?? 0,
      sqlBytes: sql ? Buffer.byteLength(sql.join("\n") + "\n") : 0,
      largestStatement: sql ? Math.max(0, ...sql.map((s) => Buffer.byteLength(s))) : 0,
    },
    refusals: plan.refusals,
    readSet: state.readSet,
    bags: plan.bags.map((b) => ({
      identifier: b.identifier, status: b.status, referenceCode: b.referenceCode, stage: b.stage, generation: b.generation,
      layout: b.bag?.layout ?? null, payloadOxum: b.bag?.payloadOxum ?? null, manifestSha256: b.bag?.manifestSha256 ?? null,
      locator: b.locator, unit: b.unit?.status ?? null,
    })),
    units: units.map((u) => ({ ...u })),
    unlinked,
    checks: plan.checks.map((c) => ({
      line: c.row.line, bag: c.row.cells.bag_identifier, location: c.row.cells.location, locator: c.locator,
      occurredAt: c.row.cells.occurred_at, method: c.row.cells.method, result: c.row.cells.result, source: c.row.cells.source, status: c.status,
    })),
    skipped: state.skipped,
  };
}

function markdownOf(r: RegisterReport): string {
  const cell = (v: unknown) => String(v ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const t = r.totals;
  const outcome: Record<Outcome, string> = {
    verified: "**Verified: everything written reads back as planned, and a second plan finds nothing to write.**",
    "not verified": `**Not verified.** ${r.problems.join(" ")}`,
    refused: `**Refused: ${t.refused} refusals. Nothing was written.**`,
    "dry run": "**Dry run: nothing was written.**",
    "nothing to write": "**Nothing to write: every bag is already registered and every check already imported.**",
    "stopped during the write": "**Stopped during the write: run the command again, and read what it reports.**",
  };
  return [
    `# Preservation register: ${r.target}, ${r.stamp}`,
    "",
    outcome[r.outcome],
    "",
    `Federation ${r.federation.slug}${r.federation.preservationEnabled ? "" : " (preservation not enabled)"}; ${r.location}, prefix ` +
      `${r.prefix === "" ? "the bucket root" : r.prefix}; unit kind ${r.unitKind ?? "none given"}; acting as ${r.actor.email} (${r.actor.basis}).` +
      (r.bookmark ? ` Bookmark before the apply: ${r.bookmark}.` : ""),
    "",
    "| Total | |",
    "|---|---|",
    `| Bags | ${t.bags} (to register: ${t.register}; already registered: ${t.alreadyRegistered}) |`,
    `| Folders that are not bags, skipped | ${t.skipped} |`,
    `| Units | ${t.unitsCreated} to create, ${t.unitsReused} reused; ${t.unlinked} unlinked |`,
    `| Checks | ${t.checks} (to import: ${t.checksImport}; already imported: ${t.checksAlreadyImported}) |`,
    `| Refusals | ${t.refused} |`,
    `| Statements | ${t.statements} (${(t.sqlBytes / 1_048_576).toFixed(2)} MiB; largest ${t.largestStatement} bytes) |`,
    "",
    "## Refusals",
    "",
    ...(r.refusals.length === 0 ? ["None."] : r.refusals.map((f) => `- ${f.ref}: ${cell(f.reason)}`)),
    "",
    "## Units left unlinked",
    "",
    ...(r.unlinked.length === 0 ? ["None."] : r.unlinked.map((code) => {
      const u = r.units.find((x) => x.referenceCode === code)!;
      return `- ${code} (${u.status}, workspace ${u.tenantId ?? "none"})${u.note ? `: ${u.note}` : ""}`;
    })),
    "",
    "## Bags",
    "",
    "| Bag | Status | Unit | Stage | Generation | Layout | Payload-Oxum | Locator |",
    "|---|---|---|---|---|---|---|---|",
    ...r.bags.map((b) =>
      `| ${b.identifier} | ${b.status} | ${b.referenceCode ?? "collection"}${b.unit ? ` (${b.unit})` : ""} | ${b.stage ?? ""} | ` +
        `${b.generation ?? ""} | ${b.layout ?? ""} | ${b.payloadOxum ?? ""} | ${b.locator} |`),
    "",
    "## Checks",
    "",
    ...(r.checks.length === 0 ? ["None."] : [
      "| Line | Bag | Copy | Date | Method | Result | Source | Status |",
      "|---|---|---|---|---|---|---|---|",
      ...r.checks.map((c) =>
        `| ${c.line} | ${c.bag} | ${cell(c.locator ?? c.location)} | ${c.occurredAt} | ${c.method} | ${c.result} | ${cell(c.source)} | ${c.status} |`),
    ]),
    "",
    "## Folders skipped",
    "",
    ...(r.skipped.length === 0 ? ["None."] : r.skipped.map((s) => `- ${s}`)),
  ].join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

export interface RegisterInput {
  collectionBags: CollectionBag[];
  checks: ChecksFile | null;
}

export interface RegisterProviders extends RunProviders {
  store: BagStore;
  /** The target database's current bookmark, or null when it cannot be read. */
  bookmark?: () => Promise<string | null> | string | null;
}

/** The exit code: 0 for a dry run without refusals, nothing to write, or a write that read back as planned. */
export function exitCodeOf(report: RegisterReport): number {
  return exitCodeOfOutcome(report.outcome);
}

/** Reads, plans, writes the report and the SQL file, and with `apply` and no refusal applies, reads back and plans again. */
export async function runPreservationRegister(
  args: RegisterArgs,
  input: RegisterInput,
  providers: RegisterProviders,
  log: (line: string) => void,
): Promise<RegisterReport> {
  const apply = args.command === "apply";
  assertProductionConfirmed({ apply, target: args.target, confirmProduction: args.confirmProduction, tenant: "", actorEmail: "" }, stop);
  if (args.location.bucket !== providers.store.location.replace(/^b2:/, "")) {
    throw stop(`The store reads ${providers.store.location}, not b2:${args.location.bucket}`);
  }
  const now = providers.now();
  const { stamp, name } = runNameOf("preservation-register", args.target, providers, now);
  const collectionBags = new Map(input.collectionBags.map((c) => [c.identifier, c]));

  const planOnce = async () => {
    const state = await readState(args, input, providers.store, providers.rows, collectionBags, now);
    return { state, plan: planRegister(args, input, state) };
  };
  const { state, plan } = await planOnce();
  const creates = plan.units.filter((u) => u.status === "create");
  if (creates.length > 0 && !args.unitKind) {
    throw stop(`--unit-kind is required: this run creates ${creates.length} units (${creates.slice(0, 3).map((u) => u.referenceCode).join(", ")}...)`);
  }
  const homeless = creates.filter((u) => u.tenantId === null);
  if (homeless.length > 0) {
    throw stop(`The federation ${state.federation.slug} has no lead workspace to attribute ${homeless.length} unlinked units to`);
  }

  const writes = hasWrites(plan);
  let sql: string[] | null = null;
  if (plan.refusals.length === 0 && writes) {
    sql = statementsOf(args, input, plan, state, now, stamp);
    for (const o of oversizedStatements(sql)) {
      plan.refusals.push({ ref: "sql", reason: `statement ${o.index + 1} is ${o.bytes} bytes, over the ${STATEMENT_BUDGET}-byte budget: ${o.head}` });
    }
    if (plan.refusals.length > 0) sql = null;
  }
  const report = reportOf(args, plan, state, sql, stamp);
  report.outcome = plan.refusals.length > 0 ? "refused" : !writes ? "nothing to write" : apply ? "stopped during the write" : "dry run";

  const t = report.totals;
  log(`Preservation register in ${state.federation.slug} on ${args.target}, ${report.location}/${args.prefix}${apply ? "" : " (dry run)"}`);
  if (!state.federation.enabled) log("  Preservation is not enabled for this federation; the registry is written all the same.");
  log(`  ${t.bags} bags: ${t.register} to register, ${t.alreadyRegistered} already registered; ${t.skipped} folders skipped as not bags`);
  log(`  units: ${t.unitsCreated} to create, ${t.unitsReused} reused, ${t.unlinked} unlinked`);
  if (t.checks > 0) log(`  checks: ${t.checks} rows, ${t.checksImport} to import, ${t.checksAlreadyImported} already imported`);
  log(`  ${t.refused} refused; ${t.statements} statements, ${(t.sqlBytes / 1_048_576).toFixed(2)} MiB, largest ${t.largestStatement} bytes`);
  for (const f of plan.refusals) log(`  refused ${f.ref}: ${f.reason}`);

  const finish = () => {
    providers.writeFile(`${name}.json`, JSON.stringify(report, null, 2) + "\n");
    providers.writeFile(`${name}.md`, markdownOf(report));
    log(`Report: ${name}.json, ${name}.md`);
    return report;
  };
  const sqlFile = `${name}.sql`;
  const sqlText = sql ? sql.join("\n") + "\n" : "";
  if (report.outcome !== "stopped during the write") return finish();

  // Only an apply writes the SQL file.
  providers.createFile(sqlFile, sqlText);
  log(`SQL: ${sqlFile}`);

  // The bookmark is read and printed before anything is written.
  const bookmark = providers.bookmark ? await providers.bookmark() : null;
  if (bookmark === null && args.target === "production") {
    finish();
    throw stop("The production database's bookmark could not be read; nothing was applied");
  }
  report.bookmark = bookmark;
  if (bookmark) log(`\nBookmark before the apply: ${bookmark}`);
  finish();
  await applyCheckedSqlFile(providers, sqlFile, sqlText, sql!, log, stop);
  report.applied = true;

  const problems: string[] = [];
  // A stop while reading back (the actor or the federation no longer
  // found as read) is a failed read-back, not a fault of the command.
  let again: Awaited<ReturnType<typeof planOnce>> | null = null;
  try {
    again = await planOnce();
  } catch (err) {
    if (!(err instanceof PreservationStop)) throw err;
    problems.push(`the read-back stopped: ${err.message}`);
  }
  if (again) {
    for (const f of again.plan.refusals) problems.push(`refused on read-back: ${f.ref}: ${f.reason}`);
    // Every row the plan read reads back as it was read; nothing here updates a row.
    const readBack = new Map(again.state.readSet.map((e) => [`${e.table}\u0000${e.id}`, e]));
    for (const e of state.readSet) {
      const again2 = readBack.get(`${e.table}\u0000${e.id}`);
      if (!again2) {
        problems.push(`${e.table} ${e.id} does not read back`);
        continue;
      }
      const changed = Object.keys(e.values).filter((c) => again2.values[c] !== e.values[c]);
      if (changed.length > 0) problems.push(`${e.table} ${e.id} reads back changed: ${changed.join(", ")}`);
    }
    const fedSlug = state.federation.slug;
    for (const b of plan.bags.filter((x) => x.status === "register")) {
      const a = again.plan.bags.find((x) => x.identifier === b.identifier);
      if (a?.status !== "already registered") problems.push(`${b.identifier} reads back as ${a?.status ?? "absent"}, not already registered`);
      // Every read is of this federation, so a row found is the federation's.
      const held = again.state.bags.get(b.identifier);
      if (!held) problems.push(`${b.identifier} does not read back in ${fedSlug}`);
      else if (str(held.unit_id) !== (b.unit?.id ?? null)) {
        problems.push(`${b.identifier} reads back attached to unit ${str(held.unit_id) ?? "none"}, not ${b.unit?.id ?? "none"}`);
      }
      const copy = again.state.copies.find((c) => String(c.id) === b.copyId);
      if (!copy || String(copy.bag_id) !== b.bagId || copy.location_type !== "b2" || copy.locator !== b.locator) {
        problems.push(`the copy of ${b.identifier} does not read back at b2:${b.locator}`);
      }
    }
    const usedUnits = new Set(plan.bags.filter((b) => b.status === "register" && b.unit).map((b) => b.unit!));
    for (const u of plan.units.filter((x) => x.status === "create" || usedUnits.has(x))) {
      // By id, so a unit that moved to another workspace is reported where it is.
      const held = [...again.state.units.values()].find((x) => String(x.id) === u.id);
      if (!held) problems.push(`the unit ${u.referenceCode} does not read back in ${fedSlug}`);
      else if (str(held.description_id) !== u.descriptionId || str(held.tenant_id) !== u.tenantId) {
        problems.push(`the unit ${u.referenceCode} reads back with description ${str(held.description_id)} and workspace ${str(held.tenant_id)}`);
      }
      if (u.status === "create" && u.descriptionId !== null) {
        const d = (again.state.descriptions.get(u.referenceCode) ?? []).find((x) => String(x.id) === u.descriptionId);
        if (!d || String(d.tenant_id) !== u.tenantId) {
          problems.push(`the description ${u.descriptionId} of the unit ${u.referenceCode} is not in workspace ${u.tenantId} of ${fedSlug}`);
        }
      }
    }
    for (const c of plan.checks.filter((x) => x.status === "import")) {
      const a = again.plan.checks.find((x) => x.row === c.row);
      if (a?.status !== "already imported") problems.push(`${input.checks!.file} line ${c.row.line} reads back as ${a?.status ?? "absent"}, not already imported`);
    }
    if (hasWrites(again.plan)) problems.push("a second plan finds more to write");
  }
  report.problems = [...new Set(problems)];
  report.outcome = report.problems.length === 0 ? "verified" : "not verified";
  if (report.problems.length === 0) log("Verified: everything planned reads back, and a second plan finds nothing to write.");
  else log(report.problems.join("\n"));
  return finish();
}

// @version v0.10.0
