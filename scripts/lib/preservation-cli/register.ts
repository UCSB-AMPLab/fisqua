/**
 * Scripts — registering OCFL objects in the preservation registry
 *
 * This module runs `fisqua preservation register plan|apply`: it reads
 * the OCFL objects of a federation's preservation bucket, through a
 * `BagStore` from `./rclone.ts` and the checks of `./register-read.ts`,
 * and records each one in the registry of migration 0141: one
 * `preservation_objects` row, one `preservation_versions` row per
 * version, one canonical B2 copy, and the events `object-registered` and
 * `copy-added`; and one imported `fixity-check` event per row of a
 * reviewed checks file. `scripts/fisqua.ts` is a thin shell around
 * `runPreservationRegister`; the store, the reads, the writes, the clock
 * and the bookmark are injected, so the tests run it over fixture storage
 * roots and an in-memory SQLite database
 * (`tests/import/preservation-register.test.ts`).
 *
 *   `preservation register plan|apply --target staging|production
 *    --federation <slug> --location b2:<bucket>|dropbox:<root>
 *    [--dropbox-remote <name>] [--prefix <collection prefix>/]
 *    [--object <ocfl id>] --actor-email <email> [--unit-kind <kind>]
 *    [--checks <file>] [--confirm-production]`
 *
 * Who acts: the user of `--actor-email`, who must be a platform admin,
 * an admin of the federation's lead workspace, or a steward of the
 * federation (a `federation_memberships` row of role `steward` for it),
 * in a workspace that is not disabled (`resolveActor`). Each event records
 * that user's id as its `actor`, and the email in its detail.
 *
 * `--location` takes `b2:<bucket>`, which must be the preservation bucket
 * the federation records, or `dropbox:<root folder>` (below); `nas:` is
 * refused as not yet supported. The bucket is the storage root, which
 * `readStorageRoot` checks before anything else is listed. `--prefix` names one collection
 * folder (`co-ahrb/`); without it every collection folder of the root is
 * read. `--object` names one object by its id. `--unit-kind` (free text:
 * tomo, box, volume...) is the kind of every object the run registers,
 * and is required when it registers one.
 *
 * An object is refused, with its reasons, when `readObject` refuses it.
 * Its id is `<collection prefix>/<segment>`. When the segment is
 * `<prefix>-<normalised code>` (diacritics stripped, lowercase, each run
 * of whitespace one hyphen, as intake writes it), the exact code comes from the registry's
 * object of that id; else, in a `co-*` collection, a segment that is a
 * description's code is that code (`co-ahrb/co-ahrb-not-n1-001`); else
 * from an intake version message (`Captures of <code> from delivery
 * ...`), else from the one description of the prefix's workspace whose
 * normalised code is that form (`co-ahr/co-ahr-tomo-1` for `Tomo 1`; two
 * such codes refuse the object); with none of them, the segment is the
 * code. Its workspace comes from the collection prefix's archive
 * segment (`sbmal` of `us-sbmal`): the workspace of the federation with
 * that slug. When the federation has none and the reference code carries
 * the prefix itself (`co-ahrb-not-n1-001` under `co-ahrb`), the code names
 * its archive, and the workspace is that of the one description of the
 * federation with that exact code, or, with none or several, the
 * federation's lead workspace; otherwise the object is refused. The
 * object is linked to the one description of its exact code in its
 * workspace; with none it registers unlinked and is listed. An object
 * whose code is described in other workspaces of the federation only is
 * refused, as is one whose workspace is not of the federation, one whose
 * workspace and code another object holds, and one whose description
 * another object is linked to. There is no near matching.
 *
 * An object already registered in the federation under its id is:
 *
 *   - skipped as already registered when its root inventory's SHA-256 is
 *     the one recorded and its versions read as recorded;
 *   - grown when its head is later than the one recorded and every
 *     version recorded reads as recorded (created, message, user, files,
 *     bytes and the SHA-256 of the version's own inventory): the new
 *     versions are recorded, each with a `version-added` event, the
 *     object's head and inventory SHA-256 move; its copy keeps the head
 *     it had verified, so it reads as stale until a check passes at the
 *     new head;
 *   - refused for review otherwise: an earlier version that changed, a
 *     head that went backwards, a root inventory that changed without a
 *     new version, another workspace than the one recorded, a linked
 *     description not of its workspace, or no copy at this location.
 *
 * The code an object is registered under stays when the reference code of
 * its description changes, so the two may differ: a registered object
 * belongs to the description it is linked to, whichever description has
 * its code now, and is read back by that link.
 *
 * The copy is location type `b2`, its locator the bucket and the object's
 * path (`neogranadina-preservation/co-ahrb/co-ahrb-not-n1-001/`), role
 * `canonical`, state `present`, `head_version_seen` the head. The locator
 * is held by the copy only: the events record the location type and the
 * OCFL id, never a bucket or a path.
 *
 * With `dropbox:<root folder>` the command adds the Dropbox copies of
 * objects already registered, such as those a conversion tool writes into
 * the federation's Dropbox storage root, and registers no object. The root
 * must be the second copy root the federation records
 * (`preservation_second_copy_type` dropbox); it is read through the
 * operator's rclone remote (`--dropbox-remote`, `dropbox` unless given),
 * as `preservation check` reads Dropbox, in the root namespace the
 * federation records: the run stops unless the store reads in it
 * (`assertStoreNamespace`), and the column is in the read set, so a
 * change to it before the apply stops the write. The root must be an OCFL storage
 * root, which `readStorageRoot` checks as it checks the bucket: a root
 * without its declaration and layout files is not a second copy. Each
 * object found is read by `readObject`, as on B2: its root inventory, its
 * sidecar, its versions' inventories and its listing. Its copy is the one
 * at `<root>/<ocfl id>/`, where intake keeps it, in the namespace the
 * store reads in: the copy records that namespace (`root_namespace`,
 * migration 0146), and a copy at the same path in another namespace is
 * another copy, whose id (`copyIdOf`) takes the namespace, the personal
 * space as the empty string, as a part besides the object, the location
 * type and the locator. It is refused, with the
 * reason and nothing written, when `readObject` refuses it, when it does
 * not lie at that path, when the registry holds no active object of its
 * id, when the registry holds no version of the number its root
 * inventory's head is, when the root inventory's SHA-256 is not that
 * version's `inventory_sha256` (so the root inventory is that version's
 * inventory byte for byte, and the listing is complete for it), or when
 * the registry's copy at that locator is `missing` or `retired`
 * (registering never revives a copy). Otherwise, with no copy there, it
 * adds one (location type `dropbox`, role `offsite`, state `present`,
 * `head_version_seen` that version) with its `copy-added` event; with a
 * present copy that saw an earlier version, or none, it moves its
 * `head_version_seen` forward to that version and writes no event; and
 * with a present copy that saw that version or a later one it writes
 * nothing. It records no fixity check: a full check is `preservation
 * check`'s. `--checks` is refused with a `dropbox:` location. The plan,
 * the apply, the read set and its guards, the actor rule, the read-back
 * and the production confirmation are those of a B2 run.
 *
 * The checks file (`--checks`, CSV) has exactly the columns
 * `ocfl_id, location, occurred_at, method, result, source, note`, one row
 * per documented past check. `location` names the copy the check ran
 * against: `b2:<bucket>` (the object's one copy in that bucket) or
 * `<type>:<locator>`; `occurred_at` is an ISO date (`2026-07-23`, read as
 * midnight UTC) or date and time with its zone, never later than the run;
 * `method` and `result` are the registry's own values; `source` names the
 * record and may not be blank; `note` goes into the event's detail. Each
 * row becomes one `fixity-check` event, `origin` imported, against that
 * copy, with no version: the record does not say which. The event's
 * `source` is the checks file's base name and the SHA-256 of its text
 * (`checks.csv (sha256 …)`), never its path; the row's line, its record
 * and its note are in the detail. After each event the same file runs
 * `recordLatestCheckSql` (`app/lib/preservation/copy-status-sql.ts`),
 * so the latest of the copy's checks, whatever order the file lists them
 * in, is kept on the copy's row. A row is refused
 * when its object is refused in this run or not registered before or in
 * it, when the object has no copy, or more than one, at its location, or
 * when a value is not of its form.
 *
 * Every id is derived from what the row records (a SHA-256 of the
 * federation and OCFL id for an object, of the object, location type and
 * locator for a copy, of the object and kind, and the version or copy, for
 * an event, and of the object, copy, time, method, result and source for
 * an imported check), so a run made again finds what an earlier run
 * wrote, an event is never written twice, and two rows of one file that
 * record the same check are refused.
 *
 * `plan` reads and writes the report (`.import/preservation-register_
 * <target>_<stamp>-<suffix>.json` and `.md`); it writes no SQL file and
 * nothing to D1. The writes are split into SQL files (`-0001.sql`, ...)
 * of at most `FILE_STATEMENT_BUDGET` statements and `FILE_BYTE_BUDGET`
 * bytes, guards included, beside the per-statement `STATEMENT_BUDGET`.
 * An object's writes and the imported checks against its copies are one
 * unit and go into one file, so each object's rows land together; a unit
 * too large for a file alone is refused. Each file opens with the guards
 * of the read-set rows its units rely on: the federation and the acting
 * user's rows, and the rows read for its objects, each as it stands once
 * the files before it are applied.
 *
 * `apply` refuses the whole run when anything is refused. Otherwise it
 * creates the SQL files beside the report, prints the database's current
 * bookmark (an apply to production stops without one), and then, file by
 * file, checks the file on disk against the SQL planned, applies it as
 * one unit (D1 rolls back the whole `--file` when a statement fails), and
 * reads it back: every object, version, copy and event the file wrote
 * must read back with the values planned, and every row it relied on as
 * read or as the apply changed it. A file that fails, or does not read
 * back, stops the run there, with the files before it written and
 * verified; the report gives each file's status. Once every file is
 * verified, a second plan, the store read again, must refuse nothing and
 * find nothing to write. Otherwise the outcome is "not verified" and the
 * exit code 1. An apply to production needs `--confirm-production`,
 * checked before anything is read. Every read is chunked by an IN list
 * of at most 100 values.
 *
 * The plan records its read set: every row it read (the federation; the
 * acting user, their workspace and their stewardship; the federation's
 * workspaces, and its lead workspace wherever it is; the objects,
 * versions, copies and imported checks it found; the descriptions of its
 * codes and those existing objects link to), as table, key, and each
 * column read with the value read. A row read twice with a column of
 * another value stops the plan as changed while planning. Each guard
 * (`readSetGuard`) fails, and so refuses its whole file before anything
 * of it is written, unless that row still has every value read. Every
 * write carries the actor rule (`actorRule`): it aborts the file unless
 * the acting user is still a platform admin, an admin of the
 * federation's lead workspace or a steward of the federation. Every
 * insert is a plain INSERT, so a row written by someone else between the
 * plan and the apply aborts its file
 * on the registry's unique indexes; an event's id already present aborts
 * it on the ledger's trigger.
 *
 * The read set and its recording reader, `resolveActor`, `readIn`,
 * `readSetGuard`, `registryId` and `parseOccurredAt` are shared with
 * `./check.ts`, whose writes are guarded the same way.
 *
 * @version v0.12.0
 */

import { createHash } from "node:crypto";
import { parseCsv } from "../../../app/lib/import/csv";
import { PRESERVATION_EVENT_METHODS, PRESERVATION_EVENT_RESULTS, PRESERVATION_LOCATION_TYPES } from "../../../app/db/schema";
import type { DirectCleanParams } from "../../../app/lib/preservation/ocfl/layout";
import { normaliseReferenceCode } from "../../../app/lib/pipeline/run-spec";
import type { RowReader } from "../authority-links";
import { STATEMENT_BUDGET, oversizedStatements } from "../statement-budget";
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
import { isFullCheck } from "../../../app/lib/preservation/ledger";
import { recordLatestCheckSql } from "../../../app/lib/preservation/copy-status-sql";
import type { BagStore } from "./rclone";
import {
  StorageRootRefused,
  findObjects,
  readObject,
  readStorageRoot,
  type ObjectScope,
  type ReadObject,
  type ReadVersion,
} from "./register-read";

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

/** A B2 bucket, or a Dropbox root folder read through the operator's rclone remote (`remote`, `dropbox` unless given). */
export type Location = { type: "b2"; bucket: string } | { type: "dropbox"; root: string; remote?: string };

/** The location as the commands write it. */
export const locationName = (l: Location) => (l.type === "b2" ? `b2:${l.bucket}` : `dropbox:${l.root}`);

/** A Dropbox root folder as the registry compares it: no leading or trailing slash. */
const dropboxRoot = (root: string) => root.replace(/^\/+/, "").replace(/\/+$/, "");

export interface RegisterArgs {
  command: "plan" | "apply";
  target: Target;
  federation: string;
  location: Location;
  /** One collection folder, with its trailing slash, or null for every one. */
  prefix: string | null;
  /** One object's OCFL id, or null. */
  object: string | null;
  unitKind: string | null;
  actorEmail: string;
  checksFile: string | null;
  confirmProduction: boolean;
}

const USAGE =
  "Usage: fisqua preservation register plan|apply --target staging|production --federation <slug> --location b2:<bucket>|dropbox:<root> " +
  "[--dropbox-remote <name>] [--prefix <collection prefix>/] [--object <ocfl id>] --actor-email <email> [--unit-kind <kind>] [--checks <file>] " +
  "[--confirm-production]";

const BUCKET = /^[A-Za-z0-9][A-Za-z0-9-]{4,48}[A-Za-z0-9]$/;

/** `--location`: `b2:<bucket>`, or `dropbox:<root folder>` to add Dropbox copies; the NAS is refused as not yet supported. */
export function parseLocation(value: string): Location {
  const m = /^([a-z0-9-]+):(.*)$/.exec(value);
  if (m && m[1] === "nas") throw stop("--location nas: is not yet supported; this command registers B2 and Dropbox copies only");
  if (m && m[1] === "dropbox" && dropboxRoot(m[2]) !== "") return { type: "dropbox", root: dropboxRoot(m[2]) };
  if (!m || m[1] !== "b2" || !BUCKET.test(m[2])) throw stop(`--location takes b2:<bucket> or dropbox:<root folder>, not ${JSON.stringify(value)}`);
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
  let object: string | null = null;
  let unitKind: string | null = null;
  let checksFile: string | null = null;
  let remote: string | null = null;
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
    else if (a === "--dropbox-remote") remote = value();
    else if (a === "--prefix") prefix = value();
    else if (a === "--object") object = value();
    else if (a === "--unit-kind") unitKind = value().trim() || null;
    else if (a === "--checks") checksFile = value();
    else if (a === "--actor-email") actorEmail = value();
    else throw stop(`Unknown argument: ${a}\n${USAGE}`);
  }
  if (target !== "staging" && target !== "production") throw stop("--target is staging or production");
  if (!federation) throw stop("--federation <slug> is required");
  if (!location) throw stop("--location b2:<bucket> or dropbox:<root folder> is required");
  if (remote !== null && location.type !== "dropbox") throw stop("--dropbox-remote is for a dropbox: location only");
  if (remote !== null && !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(remote)) throw stop(`--dropbox-remote ${JSON.stringify(remote)} is not an rclone remote name`);
  if (location.type === "dropbox" && remote !== null) location = { ...location, remote };
  if (location.type === "dropbox" && checksFile !== null) {
    throw stop("--checks imports past checks with a b2: location run; a dropbox: run adds copies only");
  }
  if (!actorEmail) throw stop("--actor-email is required");
  if (prefix !== null) {
    prefix = prefix.replace(/^\/+/, "").replace(/\/+$/, "");
    if (prefix === "" || prefix.includes("/") || prefix === "." || prefix === ".." || prefix === "extensions") {
      throw stop(`--prefix names one collection folder of the storage root (co-ahrb/), not ${JSON.stringify(prefix)}`);
    }
    prefix = `${prefix}/`;
  }
  if (object !== null && (object.trim() === "" || !object.includes("/"))) {
    throw stop(`--object takes an OCFL id, <collection prefix>/<reference code>, not ${JSON.stringify(object)}`);
  }
  return { command, target, federation, location, prefix, object, unitKind, actorEmail, checksFile, confirmProduction };
}

export const CHECK_COLUMNS = ["ocfl_id", "location", "occurred_at", "method", "result", "source", "note"] as const;
export const CHECK_METHODS = PRESERVATION_EVENT_METHODS;
export const CHECK_RESULTS = PRESERVATION_EVENT_RESULTS;
const LOCATION_TYPES = PRESERVATION_LOCATION_TYPES;

export interface CheckRow {
  line: number;
  cells: Record<(typeof CHECK_COLUMNS)[number], string>;
}
export interface ChecksFile {
  /** The file's base name, never its path. */
  file: string;
  /** The SHA-256 of the file's text. */
  sha256: string;
  rows: CheckRow[];
}

/** The checks file: exactly the reviewed columns, in any order; it is named by its base name and its SHA-256. */
export function parseChecksFile(text: string, path: string): ChecksFile {
  const file = path.slice(path.replace(/\\/g, "/").lastIndexOf("/") + 1);
  const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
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
  return { file, sha256, rows };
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

/**
 * A new copy's id: from the object, the location type and the locator,
 * and, for a Dropbox copy, its namespace too, the personal space as the
 * empty string, so the id names the whole destination and differs from
 * that of any row registered before copies recorded their namespace. An
 * existing copy is found by its destination, never by a derived id.
 * Intake derives the same.
 */
export function copyIdOf(objectId: string, locationType: string, locator: string, rootNamespace: string | null): string {
  return locationType === "dropbox"
    ? registryId("copy", objectId, locationType, locator, rootNamespace ?? "")
    : registryId("copy", objectId, locationType, locator);
}

// ---------------------------------------------------------------------------
// The read set, the actor and the reads
// ---------------------------------------------------------------------------

export interface Refusal {
  ref: string;
  reason: string;
}

type Row = Record<string, unknown>;

/** One row the plan relied on: its table, its key, and every column it read with the value read. */
export interface ReadSetEntry {
  table: string;
  /** The row's key: its `id`, or its key columns' values joined by `/`. */
  id: string;
  values: Record<string, unknown>;
}

/**
 * The rows a plan read, by table and key. Every query of the plan selects
 * plain columns, the key among them (`id`, or the columns a table without
 * one is keyed by), so each row it returns is recorded as read. A row read
 * twice keeps its first values and adds the columns only the later read
 * gave; a column the later read gives another value stops the plan
 * ("changed while planning"), since the plan may have decided on the
 * first value and the guard would hold it to the second.
 */
export class ReadSet {
  private rows = new Map<string, ReadSetEntry>();

  add(table: string, found: Row[], keys: readonly string[] = ["id"]): void {
    for (const row of found) {
      if (keys.some((k) => row[k] === undefined || row[k] === null)) {
        throw new Error(`A read of ${table} returned a row without its key (${keys.join(", ")})`);
      }
      const id = keys.map((k) => String(row[k])).join("/");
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

/**
 * Stops the run unless a Dropbox store reads in the root namespace the
 * federation's row records (null for none, or for a second copy that is
 * not on Dropbox). The column is in the read set, so a change after this
 * read stops the write as well.
 */
export function assertStoreNamespace(store: Pick<BagStore, "location" | "rootNamespace">, fed: Row, slug: string): void {
  const recorded = fed.preservation_second_copy_type === "dropbox" && fed.preservation_second_copy_root_namespace != null &&
    fed.preservation_second_copy_root_namespace !== ""
    ? String(fed.preservation_second_copy_root_namespace)
    : null;
  const used = store.rootNamespace ?? null;
  if (store.location.startsWith("dropbox:") && used !== recorded) {
    throw stop(
      `The federation ${slug} records the Dropbox root namespace ${recorded ?? "(none)"}, but the store reads in ${used ?? "(none)"}; run the command again`,
    );
  }
}

/** A reader that records every row it returns in `set` as a row of `table`, keyed by `keys`. */
export const recording = (rows: RowReader, set: ReadSet) => (table: string, keys: readonly string[] = ["id"]) =>
  async (sql: string): Promise<Row[]> => {
    const found = await rows(sql);
    set.add(table, found, keys);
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
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export interface Federation {
  id: string;
  slug: string;
  leadTenantId: string | null;
  enabled: boolean;
  bucket: string | null;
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
  doing = "register objects in",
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

export const ACTOR_RULE_MESSAGE = "the acting user may not write this federation's preservation registry";

/**
 * The actor rule as one SQL condition, which every write carries: the user
 * is a platform admin, or, in a workspace that is not disabled, an admin
 * of the federation's lead workspace or a steward of the federation.
 */
export function actorRule(actor: Pick<PreservationActor, "id">, federation: Pick<Federation, "id">): string {
  const U = escapeSql(actor.id);
  const F = escapeSql(federation.id);
  return (
    `EXISTS (SELECT 1 FROM users u WHERE u.id = ${U} AND (IFNULL(u.is_platform_admin, 0) = 1 OR (` +
    "EXISTS (SELECT 1 FROM tenants h WHERE h.id = u.tenant_id AND h.disabled_at IS NULL) AND (" +
    `(IFNULL(u.is_admin, 0) = 1 AND u.tenant_id = (SELECT lead_tenant_id FROM federations WHERE id = ${F})) OR ` +
    `EXISTS (SELECT 1 FROM federation_memberships m WHERE m.user_id = u.id AND m.federation_id = ${F} AND m.role = 'steward')))))`
  );
}

/** The WHERE clause that aborts the file unless the actor rule holds. */
const actorWhere = (rule: string) => `WHERE CASE WHEN ${rule} THEN 1 ELSE json(${escapeSql(`ABORT: ${ACTOR_RULE_MESSAGE}`)}) END`;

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

const OBJECT_COLUMNS =
  "id, federation_id, tenant_id, ocfl_id, reference_code, description_id, head_version, digest_algorithm, inventory_sha256, state";
const VERSION_COLUMNS =
  "object_id, number, tenant_id, created, message, user_name, user_address, file_count, byte_count, inventory_sha256";
const VERSION_KEYS = ["object_id", "number"] as const;
const COPY_COLUMNS = "id, tenant_id, object_id, location_type, locator, root_namespace, role, state, head_version_seen";

interface RegisterState {
  actor: PreservationActor;
  federation: Federation;
  params: DirectCleanParams;
  readings: ReadObject[];
  strays: string[];
  collections: string[];
  /** The federation's workspaces, by slug. */
  tenants: Map<string, string>;
  /** The federation's registered objects found, by OCFL id. */
  objects: Map<string, Row>;
  /** Registered objects found by workspace and code, or by description. */
  objectsByCode: Row[];
  versions: Map<string, Row[]>;
  copies: Row[];
  /** The Dropbox root namespace the store reads in (the federation's), null for the personal space or a B2 store. */
  rootNamespace: string | null;
  /** The descriptions of the federation's workspaces with the codes read, by code. */
  descriptions: Map<string, Row[]>;
  /** The descriptions registered objects link to, by id, wherever they are. */
  descriptionsById: Map<string, Row>;
  /** The imported checks already recorded, by id. */
  events: Set<string>;
  readSet: ReadSetEntry[];
  now: number;
}

/** What the store gave: read once a run, and reused by the read-back of each file. */
interface StoreRead {
  params: DirectCleanParams;
  readings: ReadObject[];
  strays: string[];
  collections: string[];
}

async function readStore(args: RegisterArgs, store: BagStore): Promise<StoreRead> {
  let params: DirectCleanParams;
  try {
    params = await readStorageRoot(store);
  } catch (err) {
    if (err instanceof StorageRootRefused) throw stop(`${locationName(args.location)}: ${err.message}`);
    throw err;
  }
  const scope: ObjectScope = args.object !== null ? { kind: "object", id: args.object, prefix: args.prefix } : { kind: "prefix", prefix: args.prefix };
  let found;
  try {
    found = await findObjects(store, scope, params);
  } catch (err) {
    if (err instanceof Error && !(err instanceof PreservationStop) && args.object !== null) throw stop(err.message);
    throw err;
  }
  const readings: ReadObject[] = [];
  for (const f of found.objects) readings.push(await readObject(store, f, params));
  return { params, readings, strays: found.strays, collections: found.collections };
}

async function readState(
  args: RegisterArgs,
  input: RegisterInput,
  store: BagStore,
  rows: RowReader,
  now: number,
  cached: StoreRead | null = null,
): Promise<RegisterState> {
  const set = new ReadSet();
  const read = recording(rows, set);
  const fed = (await read("federations")(
    "SELECT id, slug, lead_tenant_id, preservation_enabled, preservation_bucket, preservation_second_copy_type, " +
      "preservation_second_copy_root, preservation_second_copy_root_namespace FROM federations " +
      `WHERE slug = ${escapeSql(args.federation)}`,
  ))[0];
  if (!fed) throw stop(`No federation has the slug ${args.federation}`);
  assertStoreNamespace(store, fed, args.federation);
  const federation: Federation = {
    id: String(fed.id),
    slug: String(fed.slug),
    leadTenantId: str(fed.lead_tenant_id),
    enabled: Number(fed.preservation_enabled) === 1,
    bucket: str(fed.preservation_bucket),
  };
  if (federation.bucket === null) {
    throw stop(`The federation ${federation.slug} records no preservation bucket; set it with set-federation-preservation first`);
  }
  if (args.location.type === "b2" && federation.bucket !== args.location.bucket) {
    throw stop(`The federation ${federation.slug} records ${federation.bucket} as its preservation bucket, not ${args.location.bucket}`);
  }
  if (args.location.type === "dropbox") {
    const root = str(fed.preservation_second_copy_root);
    if (str(fed.preservation_second_copy_type) !== "dropbox" || root === null) {
      throw stop(`The federation ${federation.slug} records no Dropbox second copy; set it with set-federation-preservation first`);
    }
    if (dropboxRoot(root) !== args.location.root) {
      throw stop(`The federation ${federation.slug} records ${dropboxRoot(root)} as its second copy root, not ${args.location.root}`);
    }
  }
  const actor = await resolveActor(read, args.actorEmail, federation);
  const found = cached ?? (await readStore(args, store));

  const fid = escapeSql(federation.id);
  const ids = [
    ...found.readings.flatMap((r) => (r.id !== null ? [r.id] : [])),
    ...(input.checks?.rows ?? []).map((r) => r.cells.ocfl_id).filter(Boolean),
  ];
  // Each query selects the columns it filters on, so the read set holds them.
  const tenantRows = await read("tenants")(`SELECT id, federation_id, slug, disabled_at FROM tenants WHERE federation_id = ${fid}`);
  if (federation.leadTenantId !== null && !tenantRows.some((t) => String(t.id) === federation.leadTenantId)) {
    await read("tenants")(`SELECT id, federation_id, slug, disabled_at FROM tenants WHERE id = ${escapeSql(federation.leadTenantId)}`);
  }
  const objects = await readIn(read("preservation_objects"), ids, (list) =>
    `SELECT ${OBJECT_COLUMNS} FROM preservation_objects WHERE federation_id = ${fid} AND ocfl_id IN (${list})`);
  const readings = await exactCodes(found.readings, objects, tenantRows, read, rows, fid);
  const codes = readings.flatMap((r) => (r.referenceCode !== null ? [r.referenceCode] : []));
  const byCode = await readIn(read("preservation_objects"), codes, (list) =>
    `SELECT ${OBJECT_COLUMNS} FROM preservation_objects WHERE federation_id = ${fid} AND reference_code IN (${list})`);
  const descriptionRows = await readIn(read("descriptions"), codes, (list) =>
    "SELECT id, tenant_id, reference_code FROM descriptions " +
      `WHERE tenant_id IN (SELECT id FROM tenants WHERE federation_id = ${fid}) AND reference_code IN (${list})`);
  const byDescription = await readIn(read("preservation_objects"), descriptionRows.map((d) => String(d.id)), (list) =>
    `SELECT ${OBJECT_COLUMNS} FROM preservation_objects WHERE description_id IN (${list})`);
  const objectIds = objects.map((o) => String(o.id));
  const versions = await readIn(read("preservation_versions", VERSION_KEYS), objectIds, (list) =>
    `SELECT ${VERSION_COLUMNS} FROM preservation_versions WHERE object_id IN (${list})`);
  const copies = await readIn(read("preservation_copies"), objectIds, (list) =>
    `SELECT ${COPY_COLUMNS} FROM preservation_copies WHERE object_id IN (${list})`);
  const events = await readIn(read("preservation_events"), objectIds, (list) =>
    "SELECT id, federation_id, object_id, kind, origin FROM preservation_events WHERE kind = 'fixity-check' AND origin = 'imported' " +
      `AND federation_id = ${fid} AND object_id IN (${list})`);
  const linked = objects.map((o) => str(o.description_id)).filter((x): x is string => x !== null);
  const linkedRows = await readIn(read("descriptions"), linked, (list) =>
    `SELECT id, tenant_id, reference_code FROM descriptions WHERE id IN (${list})`);

  const descriptions = new Map<string, Row[]>();
  for (const d of descriptionRows) descriptions.set(String(d.reference_code), [...(descriptions.get(String(d.reference_code)) ?? []), d]);
  const versionsBy = new Map<string, Row[]>();
  for (const v of versions) versionsBy.set(String(v.object_id), [...(versionsBy.get(String(v.object_id)) ?? []), v]);
  const seen = new Set<string>();
  const objectsByCode = [...byCode, ...byDescription].filter((o) => !seen.has(String(o.id)) && seen.add(String(o.id)));
  return {
    actor,
    federation,
    params: found.params,
    readings,
    strays: found.strays,
    collections: found.collections,
    tenants: new Map(tenantRows.map((t) => [String(t.slug), String(t.id)])),
    objects: new Map(objects.map((o) => [String(o.ocfl_id), o])),
    objectsByCode,
    versions: versionsBy,
    copies,
    rootNamespace: store.location.startsWith("dropbox:") ? store.rootNamespace ?? null : null,
    descriptions,
    descriptionsById: new Map(linkedRows.map((d) => [String(d.id), d])),
    events: new Set(events.map((e) => String(e.id))),
    readSet: set.entries(),
    now,
  };
}

const normalised = normaliseReferenceCode;

/** Descriptions one page of the workspace read for normalised matching takes. */
const WORKSPACE_PAGE = 1000;

/**
 * The descriptions of one workspace whose normalised reference code is
 * one of `normals`, read page by page through `readPage` (rows after the
 * id given, at most `limit`, in id order). Each page is matched as it
 * arrives and only its matches are kept, so what is held grows with the
 * matches, not with the workspace.
 */
export async function workspaceMatches(
  readPage: (after: string, limit: number) => Promise<Row[]>,
  normals: ReadonlySet<string>,
  pageSize = WORKSPACE_PAGE,
): Promise<Row[]> {
  const kept: Row[] = [];
  let after = "";
  for (;;) {
    const page = await readPage(after, pageSize);
    for (const d of page) if (normals.has(normalised(String(d.reference_code)))) kept.push(d);
    if (page.length < pageSize) return kept;
    after = String(page[page.length - 1].id);
  }
}

/** A version message intake writes, and the exact reference code in it. */
const INTAKE_MESSAGE = /^(?:Captures of|Correction of the capture states of) (.+) from delivery \S+$/;

/**
 * The readings with each object's exact reference code (module header).
 * An object whose id's segment is `<prefix>-<normalised code>` takes its
 * exact code from the registry's object of that id; else, in a `co-*`
 * collection, a segment that is itself a description's code is that code;
 * else from an intake version message whose code normalises to the
 * segment, else from the one description of the prefix's workspace whose
 * code does (two such codes refuse the object); otherwise the segment is
 * the code.
 */
async function exactCodes(
  readings: ReadObject[],
  objects: Row[],
  tenantRows: Row[],
  read: ReturnType<typeof recording>,
  rows: RowReader,
  fid: string,
): Promise<ReadObject[]> {
  const out = readings.map((r) => ({ ...r, reasons: [...r.reasons] }));
  const wanted = new Map<number, { normal: string; prefix: string }>();
  const open = out.filter((r) => r.id !== null && r.collectionPrefix !== null && r.referenceCode !== null &&
    r.referenceCode.startsWith(`${r.collectionPrefix}-`));
  // A co-* segment that is a description's code is that code, as it always was.
  const coSegments = open.filter((r) => r.collectionPrefix!.startsWith("co-")).map((r) => r.referenceCode!);
  const literal = new Set((await readIn(read("descriptions"), coSegments, (list) =>
    "SELECT id, tenant_id, reference_code FROM descriptions " +
      `WHERE tenant_id IN (SELECT id FROM tenants WHERE federation_id = ${fid}) AND reference_code IN (${list})`))
    .map((d) => String(d.reference_code)));
  out.forEach((r, k) => {
    const prefix = r.collectionPrefix;
    const segment = r.referenceCode;
    if (r.id === null || prefix === null || segment === null || !segment.startsWith(`${prefix}-`)) return;
    const registered = objects.find((o) => String(o.ocfl_id) === r.id);
    if (registered) {
      r.referenceCode = String(registered.reference_code);
      return;
    }
    if (prefix.startsWith("co-") && literal.has(segment)) return;
    const fromMessage = r.versions
      .map((v) => INTAKE_MESSAGE.exec(v.message)?.[1] ?? null)
      .find((c): c is string => c !== null && `${prefix}-${normalised(c)}` === segment);
    if (fromMessage !== undefined) {
      r.referenceCode = fromMessage;
      return;
    }
    wanted.set(k, { normal: segment.slice(prefix.length + 1), prefix });
  });
  if (wanted.size === 0) return out;
  // No SQL prefilter: no LIKE pattern covers every code a normalised form can come from (diacritics, compatibility
  // characters). Each workspace the objects' prefixes name is read once for the whole plan, in small pages by id
  // through the command line's one reader (which paces production reads), and each page is matched by intake's own
  // normalisation as it arrives: only the matches are kept, and only they are recorded in the read set.
  const normals = new Set([...wanted.values()].map((w) => w.normal));
  const archives = new Set([...wanted.values()].map((w) => ARCHIVE_SEGMENT.exec(w.prefix)?.[1] ?? null).filter((a): a is string => a !== null));
  const hits: string[] = [];
  for (const archive of archives) {
    const matches = await workspaceMatches((after, limit) => rows(
      "SELECT id, tenant_id, reference_code FROM descriptions " +
        `WHERE tenant_id IN (SELECT id FROM tenants WHERE federation_id = ${fid} AND slug = ${escapeSql(archive)}) ` +
        `AND id > ${escapeSql(after)} ORDER BY id LIMIT ${limit}`,
    ), normals);
    hits.push(...matches.map((d) => String(d.id)));
  }
  const candidates = await readIn(read("descriptions"), hits, (list) =>
    `SELECT id, tenant_id, reference_code FROM descriptions WHERE id IN (${list})`);
  const slugOf = new Map(tenantRows.map((t) => [String(t.id), String(t.slug)]));
  for (const [k, w] of wanted) {
    const archive = ARCHIVE_SEGMENT.exec(w.prefix)?.[1] ?? null;
    const codes = [...new Set(candidates
      .filter((d) => normalised(String(d.reference_code)) === w.normal && slugOf.get(String(d.tenant_id)) === archive)
      .map((d) => String(d.reference_code)))].sort();
    if (codes.length === 1) out[k].referenceCode = codes[0];
    else if (codes.length > 1) {
      out[k].reasons.push(`the id's segment ${out[k].referenceCode} is the normalised form of more than one reference code: ${codes.join(", ")}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

export type ObjectStatus = "register" | "add versions" | "add copy" | "advance copy" | "already registered" | "refused";

interface ObjectPlan {
  path: string;
  ocflId: string | null;
  referenceCode: string | null;
  status: ObjectStatus;
  reasons: string[];
  reading: ReadObject;
  objectId: string;
  tenantId: string | null;
  descriptionId: string | null;
  /** Why an object registers unlinked, when there is more to say than "no description". */
  note: string | null;
  locator: string;
  /** The Dropbox root namespace of a Dropbox copy, null for the personal space and for a B2 copy. */
  rootNamespace: string | null;
  copyId: string;
  /** The head recorded before this run, for an object already registered. */
  headBefore: number | null;
  /** The head its copy here had verified before this run, for an object already registered. */
  headSeenBefore: number | null;
  /** The versions this run records. */
  newVersions: ReadVersion[];
}

export type CheckStatus = "import" | "already imported" | "refused";

interface CheckPlan {
  row: CheckRow;
  status: CheckStatus;
  reason: string | null;
  objectId: string | null;
  tenantId: string | null;
  copyId: string | null;
  locator: string | null;
  occurredAt: number | null;
  eventId: string | null;
}

interface RegisterPlan {
  objects: ObjectPlan[];
  checks: CheckPlan[];
  refusals: Refusal[];
}

const ARCHIVE_SEGMENT = /^[a-z0-9]+-([a-z0-9]+)$/;

/** The registered values of a version, as read, and the version as the store holds it; the fields that differ. */
function versionDifferences(row: Row, v: ReadVersion): string[] {
  const pairs: Array<[string, unknown, unknown]> = [
    ["created", str(row.created), v.created],
    ["message", str(row.message), v.message],
    ["user_name", str(row.user_name), v.userName],
    ["user_address", str(row.user_address), v.userAddress],
    ["file_count", num(row.file_count), v.fileCount],
    ["byte_count", num(row.byte_count), v.byteCount],
    ["inventory_sha256", str(row.inventory_sha256), v.inventorySha256],
  ];
  return pairs.filter(([, a, b]) => a !== b).map(([name]) => name);
}

/**
 * The object's workspace, or the reason it has none: the workspace the
 * collection prefix's archive segment names; else, for a code that carries
 * the prefix, the workspace of the description a registered object is
 * linked to, the one description's workspace or the lead workspace.
 */
function workspaceOf(prefix: string, code: string, state: RegisterState, linked?: Row): { tenantId: string } | { reason: string } {
  const segment = ARCHIVE_SEGMENT.exec(prefix)?.[1] ?? null;
  const named = segment !== null ? state.tenants.get(segment) : undefined;
  if (named !== undefined) return { tenantId: named };
  if (code.startsWith(`${prefix}-`)) {
    const matches = state.descriptions.get(code) ?? [];
    const home = linked ? String(linked.tenant_id) : matches.length === 1 ? String(matches[0].tenant_id) : state.federation.leadTenantId;
    if (home === null) return { reason: `${state.federation.slug} has no lead workspace to register ${code} in` };
    return { tenantId: home };
  }
  return {
    reason: segment === null
      ? `the collection prefix ${prefix} is not <country>-<archive>, and ${code} does not carry it`
      : `no workspace of ${state.federation.slug} has the slug ${segment}, which the collection prefix ${prefix} names`,
  };
}

/**
 * The plan of an object's Dropbox copy (module header): added at the version
 * its root inventory is, moved forward when it is a present copy that saw
 * an earlier one, left as it is when it already saw that version or a later
 * one, or refused with the reasons.
 */
function planDropboxCopy(root: string, reading: ReadObject, state: RegisterState): ObjectPlan {
  const ocflId = reading.id;
  const existing = ocflId !== null ? state.objects.get(ocflId) : undefined;
  const objectId = existing ? String(existing.id) : registryId("object", state.federation.id, ocflId ?? reading.path);
  const locator = `${root}/${ocflId ?? reading.path}/`;
  const plan: ObjectPlan = {
    path: reading.path, ocflId, referenceCode: existing ? str(existing.reference_code) : reading.referenceCode, status: "already registered",
    reasons: [...reading.reasons], reading, objectId, tenantId: existing ? str(existing.tenant_id) : null,
    descriptionId: existing ? str(existing.description_id) : null, note: null, locator, rootNamespace: state.rootNamespace,
    copyId: copyIdOf(objectId, "dropbox", locator, state.rootNamespace), headBefore: existing ? num(existing.head_version) : null,
    headSeenBefore: null, newVersions: [],
  };
  const head = reading.head;
  if (plan.reasons.length === 0 && ocflId !== null && head !== null) {
    if (reading.path !== ocflId) {
      plan.reasons.push(`${ocflId} lies at ${reading.path}/; intake keeps an object's Dropbox copy at <root>/${ocflId}/`);
    } else if (!existing) {
      plan.reasons.push(`${ocflId} is not registered in ${state.federation.slug}; register it from its canonical copy on b2 first`);
    } else if (existing.state !== "active") {
      plan.reasons.push(`${ocflId} is ${String(existing.state)}`);
    } else {
      const version = (state.versions.get(objectId) ?? []).find((v) => Number(v.number) === head);
      if (!version) {
        plan.reasons.push(`its Dropbox copy's head is v${head}, a version the registry does not hold (the registry's head is v${plan.headBefore})`);
      } else if (str(version.inventory_sha256) !== reading.inventorySha256) {
        plan.reasons.push(
          `its Dropbox copy's root inventory (sha256 ${reading.inventorySha256}) is not the registry's v${head} inventory (sha256 ${str(version.inventory_sha256)})`,
        );
      } else {
        // A copy at the same path in another namespace is another copy.
        const copy = state.copies.find((c) => String(c.object_id) === objectId && c.location_type === "dropbox" && c.locator === locator &&
          str(c.root_namespace) === state.rootNamespace);
        if (!copy) plan.status = "add copy";
        else if (copy.state !== "present") plan.reasons.push(`its copy at dropbox:${locator} is ${String(copy.state)}; registering does not revive it`);
        else {
          plan.copyId = String(copy.id);
          plan.headSeenBefore = num(copy.head_version_seen);
          if (plan.headSeenBefore === null || plan.headSeenBefore < head) plan.status = "advance copy";
        }
      }
    }
  }
  return plan;
}

function planRegister(args: RegisterArgs, input: RegisterInput, state: RegisterState): RegisterPlan {
  const fed = state.federation;
  const refusals: Refusal[] = [];
  const fedTenants = new Set(state.tenants.values());
  const slugOf = new Map([...state.tenants].map(([slug, id]) => [id, slug]));

  const objects: ObjectPlan[] = [];
  for (const reading of state.readings) {
    if (args.location.type === "dropbox") {
      objects.push(planDropboxCopy(args.location.root, reading, state));
      continue;
    }
    const ocflId = reading.id;
    const objectId = str(ocflId !== null ? state.objects.get(ocflId)?.id : null) ?? registryId("object", fed.id, ocflId ?? reading.path);
    const locator = `${(args.location as Extract<Location, { type: "b2" }>).bucket}/${reading.path}/`;
    const plan: ObjectPlan = {
      path: reading.path, ocflId, referenceCode: reading.referenceCode, status: "register", reasons: [...reading.reasons], reading,
      objectId, tenantId: null, descriptionId: null, note: null, locator, rootNamespace: null, copyId: registryId("copy", objectId, "b2", locator),
      headBefore: null, headSeenBefore: null, newVersions: [],
    };
    const code = reading.referenceCode;
    const prefix = reading.collectionPrefix;
    const existing = ocflId !== null ? state.objects.get(ocflId) : undefined;
    const linkedTo = str(existing?.description_id);
    const linked = linkedTo !== null ? state.descriptionsById.get(linkedTo) : undefined;
    if (plan.reasons.length === 0 && code !== null && prefix !== null) {
      const home = workspaceOf(prefix, code, state, linked);
      if ("reason" in home) plan.reasons.push(home.reason);
      else if (!fedTenants.has(home.tenantId)) {
        plan.reasons.push(`${code} would belong to workspace ${home.tenantId}, which is not a workspace of ${fed.slug}`);
      } else plan.tenantId = home.tenantId;
    }
    if (plan.reasons.length === 0 && existing) {
      plan.headBefore = num(existing.head_version);
      const recorded = (state.versions.get(objectId) ?? []).sort((a, b) => Number(a.number) - Number(b.number));
      const head = reading.head!;
      const copy = state.copies.find((c) => String(c.object_id) === objectId && c.location_type === "b2" && c.locator === locator);
      if (str(existing.tenant_id) !== plan.tenantId) {
        plan.reasons.push(`${ocflId} is registered in workspace ${str(existing.tenant_id)}; its collection prefix now gives ${plan.tenantId}`);
      }
      if (linkedTo !== null && str(linked?.tenant_id) !== str(existing.tenant_id)) {
        plan.reasons.push(`${ocflId} is linked to description ${linkedTo}, which is not of its workspace`);
      }
      if (recorded.length !== plan.headBefore || recorded.some((r, i) => Number(r.number) !== i + 1)) {
        plan.reasons.push(`${ocflId} is registered at v${plan.headBefore} with versions ${recorded.map((r) => `v${r.number}`).join(", ") || "none"}`);
      }
      if (plan.headBefore !== null && head < plan.headBefore) {
        plan.reasons.push(`${ocflId} is registered at v${plan.headBefore}, and its inventory now has head v${head}: it went backwards`);
      } else {
        for (const r of recorded) {
          const v = reading.versions.find((x) => x.number === Number(r.number));
          const diff = v ? versionDifferences(r, v) : ["the version itself"];
          if (diff.length > 0) plan.reasons.push(`v${r.number} of ${ocflId} differs from the version registered: ${diff.join(", ")}`);
        }
        if (plan.headBefore === head && str(existing.inventory_sha256) !== reading.inventorySha256) {
          plan.reasons.push(
            `${ocflId}'s root inventory now has SHA-256 ${reading.inventorySha256}, not ${str(existing.inventory_sha256)}, at the same head v${head}`,
          );
        }
      }
      if (!copy) plan.reasons.push(`${ocflId} is registered with no copy at b2:${locator}; adding a copy is not done here`);
      else {
        plan.copyId = String(copy.id);
        plan.headSeenBefore = num(copy.head_version_seen);
      }
      plan.descriptionId = linkedTo;
      if (plan.reasons.length === 0) {
        if (plan.headBefore === head) plan.status = "already registered";
        else {
          plan.status = "add versions";
          plan.newVersions = reading.versions.filter((v) => v.number > plan.headBefore!);
        }
      }
    } else if (plan.reasons.length === 0 && code !== null && plan.tenantId !== null) {
      const all = state.descriptions.get(code) ?? [];
      const here = all.filter((d) => String(d.tenant_id) === plan.tenantId);
      if (all.length > 0 && here.length === 0) {
        const others = [...new Set(all.map((d) => slugOf.get(String(d.tenant_id)) ?? String(d.tenant_id)))].join(", ");
        plan.reasons.push(`${code} is a description of ${others}, not of ${slugOf.get(plan.tenantId) ?? plan.tenantId}, the object's workspace`);
      } else if (here.length === 1) plan.descriptionId = String(here[0].id);
      else if (here.length > 1) plan.note = `${here.length} descriptions of its workspace have this reference code`;
      const holder = state.objectsByCode.find((o) =>
        String(o.ocfl_id) !== ocflId &&
          ((str(o.tenant_id) === plan.tenantId && str(o.reference_code) === code) ||
            (plan.descriptionId !== null && str(o.description_id) === plan.descriptionId && str(o.tenant_id) === plan.tenantId)));
      if (holder) plan.reasons.push(`the object ${String(holder.ocfl_id)} already holds ${code} in this workspace, or its description`);
      plan.newVersions = reading.versions;
    }
    objects.push(plan);
  }

  // Two objects of this run with one workspace and code, or one description.
  const claims = new Map<string, ObjectPlan[]>();
  for (const p of objects.filter((x) => x.status === "register" && x.reasons.length === 0)) {
    for (const k of [`code\u0000${p.tenantId}\u0000${p.referenceCode}`, ...(p.descriptionId ? [`desc\u0000${p.descriptionId}`] : [])]) {
      claims.set(k, [...(claims.get(k) ?? []), p]);
    }
  }
  for (const group of claims.values()) {
    if (group.length < 2) continue;
    for (const p of group) {
      p.reasons.push(`${group.map((g) => g.ocflId).join(" and ")} hold one reference code, or one description, in one workspace`);
    }
  }
  for (const p of objects) {
    if (p.reasons.length > 0) {
      p.reasons = [...new Set(p.reasons)];
      p.status = "refused";
      refusals.push({ ref: p.ocflId ?? p.path, reason: p.reasons.join("; ") });
    }
  }

  const checks: CheckPlan[] = [];
  const seenChecks = new Map<string, number>();
  for (const row of input.checks?.rows ?? []) {
    const c = row.cells;
    const plan: CheckPlan = {
      row, status: "import", reason: null, objectId: null, tenantId: null, copyId: null, locator: null, occurredAt: null, eventId: null,
    };
    const refuse = (reason: string) => {
      plan.status = "refused";
      plan.reason = reason;
    };
    const occurredAt = parseOccurredAt(c.occurred_at);
    const loc = /^([a-z0-9-]+):(.+)$/.exec(c.location);
    const inRun = objects.find((o) => o.ocflId === c.ocfl_id);
    const held = state.objects.get(c.ocfl_id);
    if (!c.ocfl_id) refuse("ocfl_id is blank");
    else if (occurredAt === null) refuse(`occurred_at ${JSON.stringify(c.occurred_at)} is not an ISO date, or a date and time with its zone`);
    else if (occurredAt > state.now) refuse(`occurred_at ${c.occurred_at} is later than this run`);
    else if (!(CHECK_METHODS as readonly string[]).includes(c.method)) refuse(`method ${JSON.stringify(c.method)} is not one of ${CHECK_METHODS.join(", ")}`);
    else if (!(CHECK_RESULTS as readonly string[]).includes(c.result)) refuse(`result ${JSON.stringify(c.result)} is not one of ${CHECK_RESULTS.join(", ")}`);
    else if (!c.source) refuse("source is blank: an imported check names the record it comes from");
    else if (!loc || !(LOCATION_TYPES as readonly string[]).includes(loc[1])) {
      refuse(`location ${JSON.stringify(c.location)} is not <type>:<locator> with a type of ${LOCATION_TYPES.join(", ")}`);
    } else if (inRun?.status === "refused") refuse(`the object ${c.ocfl_id} is refused in this run`);
    else if (!held && inRun?.status !== "register") refuse(`the object ${c.ocfl_id} is not registered, in this run or before`);
    else {
      const objectId = inRun?.objectId ?? String(held!.id);
      const candidates: Array<{ id: string; type: string; locator: string }> = [
        ...state.copies.filter((x) => String(x.object_id) === objectId).map((x) => ({ id: String(x.id), type: String(x.location_type), locator: String(x.locator) })),
        ...(inRun?.status === "register" ? [{ id: inRun.copyId, type: "b2", locator: inRun.locator }] : []),
      ];
      const [type, rest] = [loc[1], loc[2]];
      const wanted = type === "b2" && !rest.includes("/")
        ? (x: { type: string; locator: string }) => x.type === "b2" && x.locator.startsWith(`${rest}/`)
        : (x: { type: string; locator: string }) => x.type === type && x.locator.replace(/\/+$/, "") === rest.replace(/\/+$/, "");
      const matching = candidates.filter(wanted);
      if (matching.length === 0) refuse(`the object ${c.ocfl_id} has no copy at ${c.location}`);
      else if (matching.length > 1) refuse(`the object ${c.ocfl_id} has ${matching.length} copies at ${c.location}; name the locator`);
      else {
        plan.objectId = objectId;
        plan.tenantId = inRun?.tenantId ?? str(held?.tenant_id);
        plan.copyId = matching[0].id;
        plan.locator = matching[0].locator;
        plan.occurredAt = occurredAt;
        plan.eventId = registryId("check", objectId, matching[0].id, occurredAt, c.method, c.result, c.source);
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

  return { objects, checks, refusals };
}

/** The statuses that write an object's rows. */
const WRITES: ReadonlySet<ObjectStatus> = new Set(["register", "add versions", "add copy", "advance copy"]);

const hasWrites = (plan: RegisterPlan) => plan.objects.some((o) => WRITES.has(o.status)) || plan.checks.some((c) => c.status === "import");

// ---------------------------------------------------------------------------
// The SQL
// ---------------------------------------------------------------------------

const eventIdOf = (objectId: string, kind: string, part: string | number) => registryId("event", objectId, kind, part);

/** The events a plan writes for an object, by id: what the read-back looks for. */
function plannedEvents(o: ObjectPlan): Array<{ id: string; kind: string; version: number | null; copyId: string | null }> {
  const head = o.reading.head!;
  if (o.status === "register") {
    return [
      { id: eventIdOf(o.objectId, "object-registered", head), kind: "object-registered", version: head, copyId: null },
      { id: eventIdOf(o.objectId, "copy-added", o.copyId), kind: "copy-added", version: head, copyId: o.copyId },
    ];
  }
  if (o.status === "add versions") {
    return o.newVersions.map((v) => ({ id: eventIdOf(o.objectId, "version-added", v.number), kind: "version-added", version: v.number, copyId: null }));
  }
  if (o.status === "add copy") return [{ id: eventIdOf(o.objectId, "copy-added", o.copyId), kind: "copy-added", version: head, copyId: o.copyId }];
  return [];
}

/** The writes of one object, with the imported checks against its copies: they land in one file, together. */
interface SqlUnit {
  objectId: string;
  ref: string;
  objects: ObjectPlan[];
  checks: CheckPlan[];
  statements: string[];
}

/** One SQL file of an apply: its units, the read-set rows it guards, and its statements, guards first. */
interface SqlFile {
  path: string;
  units: SqlUnit[];
  /** The read-set rows the file's units rely on, as the plan read them. */
  entries: ReadSetEntry[];
  statements: string[];
  bytes: number;
}

/** The most statements, its guards included, one SQL file holds. */
export const FILE_STATEMENT_BUDGET = 1000;
/** The most bytes one SQL file holds. */
export const FILE_BYTE_BUDGET = 1_000_000;

export interface FileBudget {
  statements: number;
  bytes: number;
}

function unitsOf(args: RegisterArgs, input: RegisterInput, plan: RegisterPlan, state: RegisterState, now: number, stamp: string): SqlUnit[] {
  const fed = state.federation;
  const v = escapeSql;
  const actor = state.actor;
  const where = actorWhere(actorRule(actor, fed));
  const units = new Map<string, SqlUnit>();
  const unitOf = (objectId: string, ref: string) => {
    let u = units.get(objectId);
    if (!u) units.set(objectId, (u = { objectId, ref, objects: [], checks: [], statements: [] }));
    return u;
  };
  let sql: string[] = [];
  const versionInsert = (o: ObjectPlan, x: ReadVersion) =>
    "INSERT INTO preservation_versions (tenant_id, object_id, number, created, message, user_name, user_address, file_count, " +
      "byte_count, delivery_id, inventory_sha256, recorded_at) " +
      `SELECT ${v(o.tenantId)}, ${v(o.objectId)}, ${x.number}, ${v(x.created)}, ${v(x.message)}, ${v(x.userName)}, ${v(x.userAddress)}, ` +
      `${x.fileCount}, ${x.byteCount}, NULL, ${v(x.inventorySha256)}, ${now} ${where};`;
  const eventInsert = (o: ObjectPlan, e: ReturnType<typeof plannedEvents>[number], detail: Record<string, unknown>) =>
    "INSERT INTO preservation_events (id, federation_id, tenant_id, object_id, version, copy_id, kind, result, method, origin, source, " +
      "detail, actor, occurred_at, recorded_at) " +
      `SELECT ${v(e.id)}, ${v(fed.id)}, ${v(o.tenantId)}, ${v(o.objectId)}, ${e.version ?? "NULL"}, ${v(e.copyId)}, ${v(e.kind)}, ` +
      `NULL, NULL, 'run', NULL, ${v(JSON.stringify(detail))}, ${v(actor.id)}, ${now}, ${now} ${where};`;

  for (const o of plan.objects.filter((x) => x.status === "register")) {
    const r = o.reading;
    const unit = unitOf(o.objectId, o.ocflId!);
    unit.objects.push(o);
    sql = unit.statements;
    sql.push(
      "INSERT INTO preservation_objects (id, federation_id, tenant_id, ocfl_id, reference_code, description_id, unit_kind, " +
        "preservation_scope, publication_scope, head_version, digest_algorithm, inventory_sha256, state, created_at, updated_at) " +
        `SELECT ${v(o.objectId)}, ${v(fed.id)}, ${v(o.tenantId)}, ${v(o.ocflId)}, ${v(o.referenceCode)}, ${v(o.descriptionId)}, ` +
        `${v(args.unitKind)}, 1, 0, ${r.head}, 'sha256', ${v(r.inventorySha256)}, 'active', ${now}, ${now} ${where};`,
    );
    for (const x of o.newVersions) sql.push(versionInsert(o, x));
    sql.push(
      "INSERT INTO preservation_copies (id, tenant_id, object_id, location_type, locator, role, object_lock, retain_until, state, " +
        "head_version_seen, created_at, updated_at) " +
        `SELECT ${v(o.copyId)}, ${v(o.tenantId)}, ${v(o.objectId)}, 'b2', ${v(o.locator)}, 'canonical', 'none', NULL, 'present', ` +
        `${r.head}, ${now}, ${now} ${where};`,
    );
    const detail = { run: stamp, actorEmail: actor.email, ocflId: o.ocflId, locationType: "b2", head: `v${r.head}`, listing: { files: r.files, bytes: r.bytes } };
    for (const e of plannedEvents(o)) sql.push(eventInsert(o, e, detail));
  }
  for (const o of plan.objects.filter((x) => x.status === "add versions")) {
    const r = o.reading;
    const unit = unitOf(o.objectId, o.ocflId!);
    unit.objects.push(o);
    sql = unit.statements;
    for (const x of o.newVersions) sql.push(versionInsert(o, x));
    sql.push(
      `UPDATE preservation_objects SET head_version = ${r.head}, inventory_sha256 = ${v(r.inventorySha256)}, updated_at = ${now} ` +
        `${where} AND id = ${v(o.objectId)} AND head_version = ${o.headBefore};`,
    );
    for (const e of plannedEvents(o)) {
      const x = o.newVersions.find((n) => n.number === e.version)!;
      sql.push(eventInsert(o, e, {
        run: stamp, actorEmail: actor.email, ocflId: o.ocflId, locationType: "b2", created: x.created, message: x.message,
        headBefore: `v${o.headBefore}`, listing: { files: r.files, bytes: r.bytes },
      }));
    }
  }
  // A Dropbox copy: added with its copy-added event, or its head seen moved forward. No check is recorded.
  for (const o of plan.objects.filter((x) => x.status === "add copy" || x.status === "advance copy")) {
    const head = o.reading.head!;
    const unit = unitOf(o.objectId, o.ocflId!);
    unit.objects.push(o);
    if (o.status === "add copy") {
      unit.statements.push(
        "INSERT INTO preservation_copies (id, tenant_id, object_id, location_type, locator, role, object_lock, retain_until, state, " +
          "head_version_seen, created_at, updated_at, root_namespace) " +
          `SELECT ${v(o.copyId)}, ${v(o.tenantId)}, ${v(o.objectId)}, 'dropbox', ${v(o.locator)}, 'offsite', 'none', NULL, 'present', ` +
          `${head}, ${now}, ${now}, ${v(o.rootNamespace)} ${where};`,
      );
      const detail = {
        run: stamp, actorEmail: actor.email, ocflId: o.ocflId, locationType: "dropbox", head: `v${head}`,
        listing: { files: o.reading.files, bytes: o.reading.bytes },
      };
      for (const e of plannedEvents(o)) unit.statements.push(eventInsert(o, e, detail));
    } else {
      unit.statements.push(
        `UPDATE preservation_copies SET head_version_seen = ${head}, updated_at = ${now} ${where} AND id = ${v(o.copyId)} ` +
          `AND state = 'present' AND (head_version_seen IS NULL OR head_version_seen < ${head});`,
      );
    }
  }
  for (const c of plan.checks.filter((x) => x.status === "import")) {
    const detail = {
      run: stamp, actorEmail: actor.email, ocflId: c.row.cells.ocfl_id, line: c.row.line, record: c.row.cells.source,
      locationType: c.row.cells.location.slice(0, c.row.cells.location.indexOf(":")), note: c.row.cells.note || null,
    };
    const unit = unitOf(c.objectId!, c.row.cells.ocfl_id);
    unit.checks.push(c);
    unit.statements.push(
      "INSERT INTO preservation_events (id, federation_id, tenant_id, object_id, version, copy_id, kind, result, method, origin, source, " +
        "detail, actor, occurred_at, recorded_at) " +
        `SELECT ${v(c.eventId)}, ${v(fed.id)}, ${v(c.tenantId)}, ${v(c.objectId)}, NULL, ${v(c.copyId)}, 'fixity-check', ` +
        `${v(c.row.cells.result)}, ${v(c.row.cells.method)}, 'imported', ${v(`${input.checks!.file} (sha256 ${input.checks!.sha256})`)}, ` +
        `${v(JSON.stringify(detail))}, ` +
        `${v(actor.id)}, ${c.occurredAt}, ${now} ${where};`,
      // A check of the whole copy, with no version: the copy's latest when it is later than the one the copy holds.
      ...(c.eventId !== null && isFullCheck({ kind: "fixity-check", result: c.row.cells.result, version: null, hashedScope: null })
        ? [recordLatestCheckSql(c.eventId)] : []),
    );
  }
  return [...units.values()];
}

const ACTING_TABLES = new Set(["federations", "users", "tenants", "federation_memberships"]);

/**
 * The read-set rows a set of units relies on: the federation and the
 * acting user's rows, and every row read for one of the units' objects
 * (the object itself, its versions, copies and imported checks, the
 * objects and descriptions of its code, and its description).
 */
function entriesFor(units: SqlUnit[], state: RegisterState): ReadSetEntry[] {
  const ids = new Set<string>();
  const ocflIds = new Set<string>();
  const codes = new Set<string>();
  const descriptions = new Set<string>();
  for (const u of units) {
    ids.add(u.objectId);
    ocflIds.add(u.ref);
    for (const o of u.objects) {
      if (o.referenceCode !== null) {
        codes.add(o.referenceCode);
        for (const d of state.descriptions.get(o.referenceCode) ?? []) descriptions.add(String(d.id));
      }
      if (o.descriptionId !== null) descriptions.add(o.descriptionId);
    }
  }
  const has = (set: Set<string>, value: unknown) => value !== null && value !== undefined && set.has(String(value));
  return state.readSet.filter((e) => {
    const x = e.values;
    if (ACTING_TABLES.has(e.table)) return true;
    if (e.table === "preservation_objects") {
      return has(ids, x.id) || has(ocflIds, x.ocfl_id) || has(codes, x.reference_code) || has(descriptions, x.description_id);
    }
    if (e.table === "descriptions") return has(codes, x.reference_code) || has(descriptions, x.id);
    return has(ids, x.object_id);
  });
}

/**
 * A read-set row as it stands once the plans `grown` are written: an object
 * given versions has its new head (its copies are unchanged), and a Dropbox
 * copy moved forward has seen the version its root inventory is.
 */
function asAfter(entry: ReadSetEntry, grown: readonly ObjectPlan[]): ReadSetEntry {
  const g = entry.table === "preservation_objects"
    ? grown.find((o) => o.status === "add versions" && o.objectId === entry.id)
    : undefined;
  if (g) return { ...entry, values: { ...entry.values, head_version: g.reading.head, inventory_sha256: g.reading.inventorySha256 } };
  const moved = entry.table === "preservation_copies" ? grown.find((o) => o.status === "advance copy" && o.copyId === entry.id) : undefined;
  if (moved) return { ...entry, values: { ...entry.values, head_version_seen: moved.reading.head } };
  return entry;
}
const grownIn = (units: SqlUnit[]) => units.flatMap((u) => u.objects.filter((o) => o.status === "add versions" || o.status === "advance copy"));

/**
 * The apply's SQL files, in order: units packed whole, in plan order,
 * into files of at most `budget.statements` statements and
 * `budget.bytes` bytes (`FILE_STATEMENT_BUDGET` and `FILE_BYTE_BUDGET`
 * unless the providers give others). Each file opens with a guard for every
 * read-set row its units rely on, as that row stands once the files
 * before it are applied. A unit that fits no file alone is refused.
 */
function filesOf(units: SqlUnit[], state: RegisterState, name: string, refusals: Refusal[], budget: FileBudget): SqlFile[] {
  const files: SqlFile[] = [];
  const grownBefore: ObjectPlan[] = [];
  const build = (us: SqlUnit[]): SqlFile => {
    const entries = entriesFor(us, state);
    const statements = [...entries.map((e) => readSetGuard(asAfter(e, grownBefore))), ...us.flatMap((u) => u.statements)];
    return { path: "", units: us, entries, statements, bytes: Buffer.byteLength(statements.join("\n") + "\n") };
  };
  const fits = (f: SqlFile) => f.statements.length <= budget.statements && f.bytes <= budget.bytes;
  const close = (f: SqlFile) => {
    f.path = `${name}-${String(files.length + 1).padStart(4, "0")}.sql`;
    files.push(f);
    grownBefore.push(...grownIn(f.units));
  };
  let current: SqlUnit[] = [];
  for (const u of units) {
    if (fits(build([...current, u]))) {
      current.push(u);
      continue;
    }
    if (current.length > 0) close(build(current));
    current = [];
    const alone = build([u]);
    if (fits(alone)) current = [u];
    else {
      refusals.push({
        ref: u.ref,
        reason: `its writes and guards make ${alone.statements.length} statements and ${alone.bytes} bytes, over one file's budget ` +
          `(${budget.statements} statements, ${budget.bytes} bytes)`,
      });
    }
  }
  if (current.length > 0) close(build(current));
  return files;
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
  prefix: string | null;
  object: string | null;
  unitKind: string | null;
  applied: boolean;
  outcome: Outcome;
  problems: string[];
  bookmark: string | null;
  totals: {
    objects: number;
    register: number;
    addVersions: number;
    alreadyRegistered: number;
    /** Dropbox copies to add, and Dropbox copies whose head seen moves forward. */
    addCopies: number;
    advanceCopies: number;
    /** Refusals of objects and of checks rows. */
    refused: number;
    linked: number;
    unlinked: number;
    versions: number;
    strays: number;
    checks: number;
    checksImport: number;
    checksAlreadyImported: number;
    statements: number;
    sqlBytes: number;
    largestStatement: number;
    /** SQL files of the apply, and the largest of them. */
    files: number;
    largestFileStatements: number;
    largestFileBytes: number;
  };
  /** Each SQL file of the apply: the objects it writes, its size, and what became of it. */
  files: Array<{
    path: string; objects: string[]; checks: number; statements: number; bytes: number;
    status: "planned" | "verified" | "not verified" | "failed" | "not applied";
  }>;
  refusals: Refusal[];
  /** Every row the plan read, as it read it; the SQL file opens with one guard for each. */
  readSet: ReadSetEntry[];
  objects: Array<{
    ocflId: string | null; path: string; status: ObjectStatus; referenceCode: string | null; tenantId: string | null;
    descriptionId: string | null; note: string | null; head: number | null; headBefore: number | null; newVersions: number[];
    inventorySha256: string | null; locator: string; warnings: string[];
  }>;
  /** OCFL ids of the objects this run registers that no description is linked to. */
  unlinked: string[];
  checks: Array<{
    line: number; ocflId: string; location: string; locator: string | null; occurredAt: string; method: string; result: string;
    source: string; status: CheckStatus;
  }>;
  /** Files under the scope in no object root. */
  strays: string[];
}

function reportOf(args: RegisterArgs, plan: RegisterPlan, state: RegisterState, files: SqlFile[] | null, stamp: string): RegisterReport {
  const sql = files ? files.flatMap((f) => f.statements) : null;
  const registering = plan.objects.filter((o) => o.status === "register");
  const unlinked = registering.filter((o) => o.descriptionId === null).map((o) => o.ocflId!).sort();
  return {
    stamp,
    target: args.target,
    federation: { id: state.federation.id, slug: state.federation.slug, preservationEnabled: state.federation.enabled },
    actor: { id: state.actor.id, email: state.actor.email, basis: state.actor.basis },
    location: locationName(args.location),
    prefix: args.prefix,
    object: args.object,
    unitKind: args.unitKind,
    applied: false,
    outcome: "dry run",
    problems: [],
    bookmark: null,
    totals: {
      objects: plan.objects.length,
      register: registering.length,
      addVersions: plan.objects.filter((o) => o.status === "add versions").length,
      alreadyRegistered: plan.objects.filter((o) => o.status === "already registered").length,
      addCopies: plan.objects.filter((o) => o.status === "add copy").length,
      advanceCopies: plan.objects.filter((o) => o.status === "advance copy").length,
      refused: plan.refusals.length,
      linked: registering.length - unlinked.length,
      unlinked: unlinked.length,
      versions: plan.objects.filter((o) => o.status === "register" || o.status === "add versions").reduce((n, o) => n + o.newVersions.length, 0),
      strays: state.strays.length,
      checks: plan.checks.length,
      checksImport: plan.checks.filter((c) => c.status === "import").length,
      checksAlreadyImported: plan.checks.filter((c) => c.status === "already imported").length,
      statements: sql?.length ?? 0,
      sqlBytes: files ? files.reduce((n, f) => n + f.bytes, 0) : 0,
      largestStatement: sql ? Math.max(0, ...sql.map((s) => Buffer.byteLength(s))) : 0,
      files: files?.length ?? 0,
      largestFileStatements: files ? Math.max(0, ...files.map((f) => f.statements.length)) : 0,
      largestFileBytes: files ? Math.max(0, ...files.map((f) => f.bytes)) : 0,
    },
    files: (files ?? []).map((f) => ({
      path: f.path, objects: f.units.map((u) => u.ref), checks: f.units.reduce((n, u) => n + u.checks.length, 0),
      statements: f.statements.length, bytes: f.bytes, status: "planned" as const,
    })),
    refusals: plan.refusals,
    readSet: state.readSet,
    objects: plan.objects.map((o) => ({
      ocflId: o.ocflId, path: o.path, status: o.status, referenceCode: o.referenceCode, tenantId: o.tenantId, descriptionId: o.descriptionId,
      note: o.note, head: o.reading.head, headBefore: o.headBefore, newVersions: o.newVersions.map((v) => v.number),
      inventorySha256: o.reading.inventorySha256, locator: o.locator, warnings: [...new Set(o.reading.warnings.map((w) => w.code))].sort(),
    })),
    unlinked,
    checks: plan.checks.map((c) => ({
      line: c.row.line, ocflId: c.row.cells.ocfl_id, location: c.row.cells.location, locator: c.locator,
      occurredAt: c.row.cells.occurred_at, method: c.row.cells.method, result: c.row.cells.result, source: c.row.cells.source, status: c.status,
    })),
    strays: state.strays,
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
    "nothing to write": "**Nothing to write: every object is already registered and every check already imported.**",
    "stopped during the write": "**Stopped during the write: run the command again, and read what it reports.**",
  };
  const scope = r.object !== null ? `object ${r.object}` : r.prefix !== null ? `prefix ${r.prefix}` : "every collection";
  return [
    `# Preservation register: ${r.target}, ${r.stamp}`,
    "",
    outcome[r.outcome],
    "",
    `Federation ${r.federation.slug}${r.federation.preservationEnabled ? "" : " (preservation not enabled)"}; ${r.location}, ${scope}; ` +
      `unit kind ${r.unitKind ?? "none given"}; acting as ${r.actor.email} (${r.actor.basis}).` +
      (r.bookmark ? ` Bookmark before the apply: ${r.bookmark}.` : ""),
    "",
    "| Total | |",
    "|---|---|",
    `| Objects | ${t.objects} (to register: ${t.register}; to add versions to: ${t.addVersions}; already registered: ${t.alreadyRegistered}) |`,
    `| Dropbox copies | ${t.addCopies} to add, ${t.advanceCopies} to move forward |`,
    `| Linked to a description | ${t.linked} linked, ${t.unlinked} unlinked |`,
    `| Versions to record | ${t.versions} |`,
    `| Files in no object, left alone | ${t.strays} |`,
    `| Checks | ${t.checks} (to import: ${t.checksImport}; already imported: ${t.checksAlreadyImported}) |`,
    `| Refusals | ${t.refused} |`,
    `| Statements | ${t.statements} (${(t.sqlBytes / 1_048_576).toFixed(2)} MiB; largest ${t.largestStatement} bytes) |`,
    `| SQL files | ${t.files} (largest ${t.largestFileStatements} statements, ${t.largestFileBytes} bytes) |`,
    "",
    "## Refusals",
    "",
    ...(r.refusals.length === 0 ? ["None."] : r.refusals.map((f) => `- ${f.ref}: ${cell(f.reason)}`)),
    "",
    "## Objects left unlinked",
    "",
    ...(r.unlinked.length === 0 ? ["None."] : r.unlinked.map((id) => {
      const o = r.objects.find((x) => x.ocflId === id)!;
      return `- ${id} (workspace ${o.tenantId ?? "none"})${o.note ? `: ${o.note}` : ""}`;
    })),
    "",
    "## Objects",
    "",
    "| Object | Status | Head | Versions to record | Description | Locator |",
    "|---|---|---|---|---|---|",
    ...r.objects.map((o) =>
      `| ${cell(o.ocflId ?? o.path)} | ${o.status} | ${o.head !== null ? `v${o.head}` : ""}${o.headBefore !== null && o.headBefore !== o.head ? ` (was v${o.headBefore})` : ""} | ` +
        `${o.newVersions.map((n) => `v${n}`).join(", ")} | ${o.descriptionId ?? ""} | ${cell(o.locator)} |`),
    "",
    "## SQL files",
    "",
    ...(r.files.length === 0 ? ["None."] : [
      "| File | Objects | Checks | Statements | Bytes | Status |",
      "|---|---|---|---|---|---|",
      ...r.files.map((f) => `| ${cell(f.path)} | ${f.objects.length} | ${f.checks} | ${f.statements} | ${f.bytes} | ${f.status} |`),
    ]),
    "",
    "## Checks",
    "",
    ...(r.checks.length === 0 ? ["None."] : [
      "| Line | Object | Copy | Date | Method | Result | Source | Status |",
      "|---|---|---|---|---|---|---|---|",
      ...r.checks.map((c) =>
        `| ${c.line} | ${cell(c.ocflId)} | ${cell(c.locator ?? c.location)} | ${c.occurredAt} | ${c.method} | ${c.result} | ${cell(c.source)} | ${c.status} |`),
    ]),
    "",
    "## Files in no object",
    "",
    ...(r.strays.length === 0 ? ["None."] : [...r.strays.slice(0, 50).map((s) => `- ${cell(s)}`), ...(r.strays.length > 50 ? [`- and ${r.strays.length - 50} more`] : [])]),
  ].join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

export interface RegisterInput {
  checks: ChecksFile | null;
}

export interface RegisterProviders extends RunProviders {
  store: BagStore;
  /** The target database's current bookmark, or null when it cannot be read. */
  bookmark?: () => Promise<string | null> | string | null;
  /** Each SQL file's budget; `FILE_STATEMENT_BUDGET` and `FILE_BYTE_BUDGET` when not given. */
  fileBudget?: FileBudget;
}

/** The exit code: 0 for a dry run without refusals, nothing to write, or a write that read back as planned. */
export function exitCodeOf(report: RegisterReport): number {
  return exitCodeOfOutcome(report.outcome);
}

/** What the read-back finds wrong with the rows the apply was to write. */
/**
 * What the read-back of one file finds wrong: `entries` are the rows the
 * file relied on, as they should stand once it is applied; `objects` and
 * `checks` are what it wrote.
 */
async function readBackProblems(
  rows: RowReader,
  objects: ObjectPlan[],
  entries: ReadSetEntry[],
  state: RegisterState,
  again: RegisterState,
): Promise<string[]> {
  const problems: string[] = [];
  const written = objects.filter((o) => o.status === "register" || o.status === "add versions");
  const copied = objects.filter((o) => o.status === "add copy" || o.status === "advance copy");
  const readBack = new Map(again.readSet.map((e) => [`${e.table}\u0000${e.id}`, e]));
  for (const e of entries) {
    const b = readBack.get(`${e.table}\u0000${e.id}`);
    if (!b) {
      problems.push(`${e.table} ${e.id} does not read back`);
      continue;
    }
    const expected = e.values;
    const changed = Object.keys(expected).filter((k) => b.values[k] !== expected[k]);
    if (changed.length > 0) problems.push(`${e.table} ${e.id} reads back changed: ${changed.join(", ")}`);
  }
  for (const o of written) {
    const held = again.objects.get(o.ocflId!);
    if (!held) {
      problems.push(`${o.ocflId} does not read back in ${state.federation.slug}`);
      continue;
    }
    const want: Record<string, unknown> = {
      id: o.objectId, tenant_id: o.tenantId, reference_code: o.referenceCode, description_id: o.descriptionId,
      head_version: o.reading.head, inventory_sha256: o.reading.inventorySha256, digest_algorithm: "sha256", state: "active",
    };
    const off = Object.keys(want).filter((k) => (k === "head_version" ? num(held[k]) : str(held[k])) !== want[k]);
    if (off.length > 0) problems.push(`${o.ocflId} reads back with other values: ${off.join(", ")}`);
    const versions = again.versions.get(o.objectId) ?? [];
    for (const x of o.newVersions) {
      const r = versions.find((y) => Number(y.number) === x.number);
      const diff = r ? versionDifferences(r, x) : ["the version itself"];
      if (r && str(r.tenant_id) !== o.tenantId) diff.push("tenant_id");
      if (diff.length > 0) problems.push(`v${x.number} of ${o.ocflId} reads back with other values: ${diff.join(", ")}`);
    }
    // A new copy has seen the head it was registered at; a grown object's copy keeps the head it had.
    const seen = o.status === "register" ? o.reading.head : o.headSeenBefore;
    const copy = again.copies.find((x) => String(x.id) === o.copyId);
    if (!copy || String(copy.object_id) !== o.objectId || copy.location_type !== "b2" || copy.locator !== o.locator ||
      num(copy.head_version_seen) !== seen || copy.role !== "canonical" || copy.state !== "present") {
      problems.push(`the copy of ${o.ocflId} does not read back at b2:${o.locator}, canonical and present, having seen ${seen === null ? "no version" : `v${seen}`}`);
    }
    if (o.descriptionId !== null) {
      const d = again.descriptionsById.get(o.descriptionId);
      if (!d || str(d.tenant_id) !== o.tenantId) problems.push(`the description ${o.descriptionId} of ${o.ocflId} is not of its workspace`);
    }
  }
  // A Dropbox copy is offsite and present, having seen the version its root inventory is.
  for (const o of copied) {
    const copy = again.copies.find((x) => String(x.id) === o.copyId);
    if (!copy || String(copy.object_id) !== o.objectId || copy.location_type !== "dropbox" || copy.locator !== o.locator ||
      str(copy.root_namespace) !== o.rootNamespace ||
      num(copy.head_version_seen) !== o.reading.head || (o.status === "add copy" && copy.role !== "offsite") || copy.state !== "present") {
      problems.push(`the Dropbox copy of ${o.ocflId} does not read back at dropbox:${o.locator}, present, having seen v${o.reading.head}`);
    }
  }
  const events = [...written, ...copied].flatMap((o) => plannedEvents(o).map((e) => ({ ...e, objectId: o.objectId, ocflId: o.ocflId })));
  const found = await readIn(rows, events.map((e) => e.id), (list) =>
    `SELECT id, object_id, kind, version, copy_id, origin, actor FROM preservation_events WHERE id IN (${list})`);
  const byId = new Map(found.map((e) => [String(e.id), e]));
  for (const e of events) {
    const r = byId.get(e.id);
    if (!r || str(r.object_id) !== e.objectId || r.kind !== e.kind || num(r.version) !== e.version || str(r.copy_id) !== e.copyId ||
      r.origin !== "run" || str(r.actor) !== state.actor.id) {
      problems.push(`the ${e.kind} event of ${e.ocflId} does not read back as planned`);
    }
  }
  return problems;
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
  if (providers.store.location !== locationName(args.location)) {
    throw stop(`The store reads ${providers.store.location}, not ${locationName(args.location)}`);
  }
  if (args.location.type === "dropbox" && input.checks !== null) {
    throw stop("--checks imports past checks with a b2: location run; a dropbox: run adds copies only");
  }
  const now = providers.now();
  const { stamp, name } = runNameOf("preservation-register", args.target, providers, now);

  const planOnce = async (cached: StoreRead | null = null, subset: RegisterInput = input) => {
    const state = await readState(args, subset, providers.store, providers.rows, now, cached);
    return { state, plan: planRegister(args, subset, state) };
  };
  const { state, plan } = await planOnce();
  const registering = plan.objects.filter((o) => o.status === "register");
  if (registering.length > 0 && !args.unitKind) {
    throw stop(
      `--unit-kind is required: this run registers ${registering.length} objects (${registering.slice(0, 3).map((o) => o.ocflId).join(", ")}...)`,
    );
  }

  const writes = hasWrites(plan);
  let files: SqlFile[] | null = null;
  if (plan.refusals.length === 0 && writes) {
    files = filesOf(unitsOf(args, input, plan, state, now, stamp), state, name, plan.refusals, providers.fileBudget ?? {
      statements: FILE_STATEMENT_BUDGET, bytes: FILE_BYTE_BUDGET,
    });
    for (const f of files) {
      for (const o of oversizedStatements(f.statements)) {
        plan.refusals.push({ ref: f.path, reason: `statement ${o.index + 1} is ${o.bytes} bytes, over the ${STATEMENT_BUDGET}-byte budget: ${o.head}` });
      }
    }
    if (plan.refusals.length > 0) files = null;
  }
  const report = reportOf(args, plan, state, files, stamp);
  report.outcome = plan.refusals.length > 0 ? "refused" : !writes ? "nothing to write" : apply ? "stopped during the write" : "dry run";

  const t = report.totals;
  const where = args.object !== null ? `object ${args.object}` : args.prefix !== null ? args.prefix : "every collection";
  log(`Preservation register in ${state.federation.slug} on ${args.target}, ${report.location}, ${where}${apply ? "" : " (dry run)"}`);
  if (!state.federation.enabled) log("  Preservation is not enabled for this federation; the registry is written all the same.");
  log(`  ${t.objects} objects: ${t.register} to register, ${t.addVersions} to add versions to, ${t.alreadyRegistered} already registered`);
  if (args.location.type === "dropbox") log(`  Dropbox copies: ${t.addCopies} to add, ${t.advanceCopies} to move forward`);
  log(`  ${t.linked} linked to a description, ${t.unlinked} unlinked; ${t.versions} versions to record; ${t.strays} files in no object`);
  if (t.checks > 0) log(`  checks: ${t.checks} rows, ${t.checksImport} to import, ${t.checksAlreadyImported} already imported`);
  log(`  ${t.refused} refused; ${t.statements} statements in ${t.files} files, ${(t.sqlBytes / 1_048_576).toFixed(2)} MiB; ` +
    `largest file ${t.largestFileStatements} statements, ${t.largestFileBytes} bytes; largest statement ${t.largestStatement} bytes`);
  for (const f of plan.refusals) log(`  refused ${f.ref}: ${f.reason}`);

  const finish = () => {
    providers.writeFile(`${name}.json`, JSON.stringify(report, null, 2) + "\n");
    providers.writeFile(`${name}.md`, markdownOf(report));
    log(`Report: ${name}.json, ${name}.md`);
    return report;
  };
  if (report.outcome !== "stopped during the write") return finish();

  // Only an apply writes the SQL files.
  const textOf = (f: SqlFile) => f.statements.join("\n") + "\n";
  for (const f of files!) providers.createFile(f.path, textOf(f));
  log(`SQL: ${files!.length} files, ${files![0].path} to ${files![files!.length - 1].path}`);
  for (const r of report.files) r.status = "not applied";

  // The bookmark is read and printed before anything is written.
  const bookmark = providers.bookmark ? await providers.bookmark() : null;
  if (bookmark === null && args.target === "production") {
    finish();
    throw stop("The production database's bookmark could not be read; nothing was applied");
  }
  report.bookmark = bookmark;
  if (bookmark) log(`\nBookmark before the apply: ${bookmark}`);
  finish();

  // One file at a time, each read back before the next: a file that fails
  // stops the run, with the files before it written and verified.
  const cached: StoreRead = { params: state.params, readings: state.readings, strays: state.strays, collections: state.collections };
  const grownSoFar: ObjectPlan[] = [];
  for (let i = 0; i < files!.length; i++) {
    const f = files![i];
    const entry = report.files[i];
    const before = `${i} file${i === 1 ? "" : "s"} before it ${i === 1 ? "is" : "are"} written and verified`;
    try {
      await applyCheckedSqlFile(providers, f.path, textOf(f), f.statements, log, stop);
    } catch (err) {
      entry.status = "failed";
      report.problems.push(`${f.path} was not applied, and nothing of it was written: ${(err as Error).message}; the ${before}`);
      report.outcome = "not verified";
      finish();
      throw stop(report.problems[report.problems.length - 1]);
    }
    report.applied = true;
    grownSoFar.push(...grownIn(f.units));

    const objects = f.units.flatMap((u) => u.objects);
    const checks = f.units.flatMap((u) => u.checks);
    const ocflIds = new Set(f.units.map((u) => u.ref));
    const problems: string[] = [];
    // A stop while reading back (the actor or the federation not found as
    // read) is a failed read-back, not a fault of the command.
    let again: Awaited<ReturnType<typeof planOnce>> | null = null;
    try {
      again = await planOnce(
        { ...cached, readings: cached.readings.filter((r) => r.id !== null && ocflIds.has(r.id)) },
        { checks: input.checks ? { ...input.checks, rows: checks.map((c) => c.row) } : null },
      );
    } catch (err) {
      if (!(err instanceof PreservationStop)) throw err;
      problems.push(`the read-back of ${f.path} stopped: ${err.message}`);
    }
    if (again) {
      for (const r of again.plan.refusals) problems.push(`refused on the read-back of ${f.path}: ${r.ref}: ${r.reason}`);
      problems.push(...(await readBackProblems(providers.rows, objects, f.entries.map((e) => asAfter(e, grownSoFar)), state, again.state)));
      for (const o of objects) {
        const a = again.plan.objects.find((x) => x.ocflId === o.ocflId);
        if (a?.status !== "already registered") problems.push(`${o.ocflId} reads back as ${a?.status ?? "absent"}, not already registered`);
      }
      for (const c of checks) {
        const a = again.plan.checks.find((x) => x.row === c.row);
        if (a?.status !== "already imported") problems.push(`${input.checks!.file} line ${c.row.line} reads back as ${a?.status ?? "absent"}, not already imported`);
      }
    }
    if (problems.length > 0) {
      entry.status = "not verified";
      report.problems = [...new Set([...problems, `the run stopped at ${f.path}; the ${before}`])];
      report.outcome = "not verified";
      log(report.problems.join("\n"));
      return finish();
    }
    entry.status = "verified";
    log(`  ${f.path}: verified (${f.units.length} objects)`);
  }

  // A second plan, the store read again, finds nothing to write.
  const problems: string[] = [];
  try {
    const again = await planOnce();
    for (const r of again.plan.refusals) problems.push(`refused on the second plan: ${r.ref}: ${r.reason}`);
    if (hasWrites(again.plan)) problems.push("a second plan finds more to write");
  } catch (err) {
    if (!(err instanceof PreservationStop)) throw err;
    problems.push(`the second plan stopped: ${err.message}`);
  }
  report.problems = problems;
  report.outcome = problems.length === 0 ? "verified" : "not verified";
  if (problems.length === 0) log("Verified: every file reads back as planned, and a second plan finds nothing to write.");
  else log(problems.join("\n"));
  return finish();
}

// @version v0.12.0
