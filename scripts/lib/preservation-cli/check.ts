/**
 * Scripts — checking the fixity of OCFL objects' copies
 *
 * This module runs `fisqua preservation check plan|apply`: it selects
 * the copies of registered OCFL objects at one location, works out each
 * one's standing in the fixity ledger (`app/lib/preservation/ledger.ts`),
 * and with `apply` reads each copy, hashes every content file on the
 * machine the command runs on, checks the object against its inventory
 * and the registry, and records one `fixity-check` event per copy.
 * `scripts/fisqua.ts` is a thin shell around `runPreservationCheck`; the
 * store, the reads, the writes, the clock, the bookmark and the
 * interruption are injected, so the tests run it over fixture objects
 * and an in-memory SQLite database
 * (`tests/import/preservation-check.test.ts`).
 *
 *   `preservation check plan|apply --target staging|production
 *    --federation <slug> --actor-email <email>
 *    --location b2:<bucket>|dropbox:<root> [--dropbox-remote <name>]
 *    [--object <ocfl id> ... | [--due] [--prefix <prefix>]]
 *    [--not-checked-since <date>] [--workers N] [--confirm-production]`
 *
 * One method checks every copy, B2 and Dropbox alike: `CHECK_METHOD`,
 * which the events record. Neither store keeps a SHA-256 of an object
 * (B2 a SHA-1, Dropbox its own block hash), so every check downloads the
 * bytes (`./rclone.ts`).
 *
 * Who acts: as in registration (`./register.ts`, `resolveActor`), a
 * platform admin, an admin of the federation's lead workspace, or a
 * steward of the federation. Each event records that user's id as its
 * `actor` and the email in its detail.
 *
 * The location is `b2:<bucket>` (the federation's preservation bucket
 * when it records one) or `dropbox:<root>`, a folder of the operator's
 * Dropbox reached through the rclone remote their own rclone config
 * defines, `dropbox` unless `--dropbox-remote` names another, in the
 * Dropbox root namespace the federation records
 * (`preservation_second_copy_root_namespace`): the run stops unless the
 * store reads in that namespace (`assertStoreNamespace` in
 * `./register.ts`), and the column is in the read set, so a change to it
 * before the apply stops the write. A copy is
 * at the location when its location type is the location's, its
 * locator starts with the bucket or the root and a slash, and, for a
 * Dropbox copy, it was registered in the namespace the store reads in
 * (its `root_namespace`, migration 0146); the store reads
 * the object at the locator's remainder, its folder.
 *
 * The selection is every present copy at the location, or `--object`,
 * repeatable, each object's one present copy there (an object not
 * registered in the federation, or with no such copy or more than one,
 * is refused), or `--prefix`, every present copy whose locator continues
 * with that key prefix. `--due`, with or without `--prefix`, keeps only
 * the copies whose ledger status is due, overdue, never checked, stale
 * or failing (a failed or partial check, an interrupted one included, so
 * the resume command a stopped run prints finishes it); it is what the
 * regular cadence and a first full pass run with.
 * Copies of a withdrawn object are left out.
 * `--not-checked-since` (an ISO date, or a date and time with its zone)
 * leaves out every copy whose latest full check is at or after that time
 * and passed, or failed having checked everything: run again with the
 * stamp a stopped run prints, it checks only what that run did not
 * finish. A latest check that is partial, or a fail whose detail records
 * it incomplete (`complete: false`), does not leave a copy out. A check
 * that hashed only its head version of v2 or later (`hashed_scope`
 * `head_version`, intake's check of a new version) is never a copy's
 * latest check, so it leaves no copy out and does not count for `--due`.
 * Such a check of v1 hashed every version and counts as full. Both read
 * a copy's latest full check from the copy's row (`last_check_*`, which
 * every writer of a check keeps; `app/lib/preservation/copy-status-sql.ts`).
 *
 * `plan` reads the registry and writes the report
 * (`.import/preservation-check_<target>_<stamp>-<suffix>.json` and `.md`):
 * each copy selected, its ledger status, last pass, due date, the
 * object's head version and the files and bytes of the head's state. It
 * reads no object bytes and writes nothing to D1. Reads go through the
 * command line's row reader and are chunked by IN lists of at most 100
 * values, or paged by id 500 rows at a time; the rows of the federation,
 * the acting user and their standing, and every object, version and copy
 * are recorded in the plan's read set (`ReadSet` in `./register.ts`),
 * versions keyed by object and number. Each copy's stored latest check,
 * with its event's method, origin and whether its detail records it
 * complete (the event reached by its id alone), is read without being
 * recorded: a check written meanwhile changes what is due, not what this
 * run may write, and the event itself is append-only.
 *
 * `apply` plans, refuses the whole run when anything is refused, reads
 * and prints the database's bookmark (an apply to production stops
 * without one, before any object is read), and then, copy by copy, in
 * the plan's order (by OCFL id):
 *
 *   1. lists the object's folder, and reads its root `inventory.json`.
 *      No listing, or no root inventory that can be read, is a `fail`
 *      (`inventory` `not read` or `missing` in the detail). A read that
 *      fails, here or later, is recorded by its class only: `timeout`,
 *      `refused` (rclone's 401 or 403, access or permission denied),
 *      `interrupted` (a signal, or a call stopped part way) or
 *      `unreadable` (anything else, output that does not parse
 *      included), in `error` (the first) and `errors` (the count of
 *      each); a root inventory found changed is recorded as `diverged`
 *      there too. rclone's own text, which can name the bucket and other
 *      objects, goes to the operator's terminal and the local report,
 *      never to the registry;
 *   2. compares the inventory's SHA-256 with the registry's
 *      `inventory_sha256` for the object. When they differ the copy is
 *      refused, and recorded a `fail` without hashing its content:
 *      `stale` when the inventory is, byte for byte, the registered
 *      inventory of an earlier version (the copy lacks the later ones),
 *      `diverged` otherwise (with `error` `diverged`);
 *   3. checks the root sidecar against the inventory, reads the object's
 *      declaration and fails unless its text is exactly
 *      `ocfl_object_1.1` and a newline (E007), validates the inventory
 *      (`parseInventory`) and the listing under Fisqua's policy
 *      (`validateObjectListing`, `PRESERVATION_LISTING_POLICY`, where every
 *      version holds its inventory, and each version's sidecar must be
 *      named for that version inventory's own digest algorithm, which for
 *      Fisqua's objects is always the root's, `sha256`: a sidecar of
 *      another algorithm is E015 and a missing one E058), and checks that
 *      the inventory's id is the object's. An inventory that is not valid,
 *      or whose digest algorithm is not `sha256`, is a `fail` recorded
 *      incomplete, since its content was not hashed;
 *   4. reads each version's `inventory.json`, validates it
 *      (`parseInventory`) and compares it with that version's registered
 *      inventory, and each version's sidecar with it (E060, E061). Then it hashes every object of the folder with
 *      `rclone hashsum sha256 --download`, `--workers` objects at a time
 *      (one by default, at most four; rclone's `--transfers`, and
 *      `--checkers` held to the same), and compares every content path of
 *      the manifest, of every version, with its digest (missing,
 *      differing), and every `sha256` digest the fixity block of the root
 *      inventory or of any version's inventory gives a file with the
 *      file's hash (a difference is E093, a differing file, OCFL 1.1
 *      §3.5.4); a non-empty fixity block of another algorithm the
 *      inventory parser recognises, which the check does not compute,
 *      leaves the check incomplete, and a block of an algorithm the parser
 *      does not recognise is ignored, as the parser ignores it. When the hashsum fails on a few files
 *      (`RETRY_LIMIT` or fewer listed files left unhashed) for a reason
 *      other than a stop, a timeout or a refusal, as when Dropbox answers
 *      "unexpected error occurred" for one file of thousands, each of
 *      those files is hashed again on its own (`hashFile`), up to three
 *      times, after waits of `RETRY_DELAYS_MS`; when every one of them is
 *      hashed, the hash pass counts as complete, and the detail's
 *      `retried` says how many were hashed again. An attempt that fails
 *      with a stop, a timeout or a refusal, or a run interrupted between
 *      attempts, ends the retries, and that failure's class is the one
 *      recorded. A failed read's class is read from its message without
 *      the paths in it (the store's root, the object's key and files, and
 *      every word holding a `/`), so a file's name does not decide it; a
 *      process stopped by a signal is a stop, before anything its stderr
 *      says is read. The object must not
 *      change between the first reads and the hash pass: the pass's files are exactly the listing's (nothing
 *      added; once the pass has finished, nothing gone), a second listing
 *      gives the same keys at the same sizes, modification times and,
 *      where the store gives one, the same backend id (B2's file id), so
 *      a file written again at the same size while the others were
 *      hashing is caught, and every file read whole
 *      (the declaration, the root and version inventories, every sidecar)
 *      hashes to what was read and validated. Any difference is a `fail`
 *      with `error` `diverged` and a `DIVERGED` problem naming the path; a
 *      file of the structure that was listed but never read whole (a
 *      sidecar of another algorithm) is `UNREAD`, unless its read at the
 *      start failed, which is recorded as a failed read already; such a
 *      file whose digest is known (the declaration's text, a version's
 *      registered inventory) is compared with the pass's hash, and a
 *      difference fails as it would have on the first read (E007,
 *      `REGISTRY-VERSION`). It lists as extra every file that is neither a content
 *      path nor part of the object's structure (the declaration, the
 *      inventories and their sidecars, `logs/`, `extensions/`). A path the
 *      listing showed or the hashsum read is in the copy;
 *   5. writes one event, `fixity-check`, `origin` run, `method`
 *      `CHECK_METHOD`, `version` the head checked against, with the result
 *      and, in its detail, the inventory's standing, the counts, the first
 *      five paths of each kind of difference and the first five problems
 *      (each with its OCFL validation code), the bytes read, and whether
 *      the check was complete. Paths in the detail are relative to the
 *      object's root, and the location is given by its type alone (the
 *      event's copy names the rest). `fail` when the inventory is not
 *      the registry's, or any file is missing, extra or differs, or
 *      anything was found
 *      invalid, whether or not every file was checked; otherwise `partial`
 *      when the check is incomplete (the hashsum stopped part way, a
 *      file or the second listing could not be read, or a path holds a
 *      line break, which rclone's one-path-per-line output
 *      cannot carry); otherwise `pass`. On a pass the same write sets the
 *      copy's `head_version_seen` to the head. The same write also runs
 *      `recordLatestCheckSql` (`app/lib/preservation/copy-status-sql.ts`),
 *      which makes the event the copy's stored latest check unless the
 *      copy holds a later one. Every copy the apply starts ends with an
 *      event;
 *   6. as its own SQL file (`...-NNNN.sql`), checked on disk against the
 *      SQL planned and applied as one unit, opening with one guard
 *      (`readSetGuard`) for each row of the read set the write depends
 *      on: the federation, the acting user and the rows of their standing,
 *      the object, its versions and the copy. An object, version or copy
 *      changed since the plan (a new version included) refuses that
 *      write; nothing of it is written. The event's insert and the copy's
 *      update each carry the actor rule (`actorRule` in `./register.ts`),
 *      so neither is written unless the acting user is still a platform
 *      admin, an admin of the lead workspace or a steward of the
 *      federation;
 *   7. reads the event back by its id, and on a pass the copy's
 *      `head_version_seen`.
 *
 * Each copy's event is written as soon as that copy is checked, so a run
 * stopped part way keeps every result it wrote. The run stops before the
 * next copy when it is interrupted (Ctrl-C in the shell), and at the first
 * write that is refused or does not read back. The report is rewritten
 * after each copy, with the bytes read so far: the inventories, the
 * sidecars and every object the hashsum read, at the sizes the listing
 * gives. The outcome is "verified" when every copy selected was written
 * and read back; "stopped during the write" when interrupted, with the
 * `--not-checked-since` to resume with; "not verified" when a write was
 * refused or did not read back. The exit code is 0 only for a dry run, a
 * run with nothing to check, or a verified run in which every check
 * passed.
 *
 * What a check vouches for: the bytes as it read them, between its first
 * listing and its second. It cannot stop a write after the second
 * listing; B2's Object Lock, on the canonical copy, is what stops an
 * object being overwritten or deleted afterwards. A Dropbox copy has no
 * such lock, and relies on its version history and its next check.
 *
 * An event's id is derived from the object, the copy, the time of the
 * check, the run's stamp and a fresh random id of the run, so no two runs
 * write the same id.
 *
 * @version v0.11.1
 */

import { createHash } from "node:crypto";
import type { BagObject, BagStore } from "./rclone";
import { DEFAULT_DROPBOX_REMOTE } from "./rclone";
import {
  ACTOR_RULE_MESSAGE,
  PreservationStop,
  ReadSet,
  actorRule,
  assertStoreNamespace,
  parseOccurredAt,
  readIn,
  readSetGuard,
  recording,
  registryId,
  resolveActor,
  type Federation,
  type PreservationActor,
  type ReadSetEntry,
  type Refusal,
} from "./register";
import type { RowReader } from "../authority-links";
import {
  applyCheckedSqlFile,
  assertProductionConfirmed,
  runNameOf,
  type Outcome,
  type RunProviders,
  type Target,
} from "../cli/run-file";
import { escapeSql } from "../sql";
import { copyStanding, isFullCheck, type CopyStatusName, type LedgerCheck, type LedgerCopy } from "../../../app/lib/preservation/ledger";
import { recordLatestCheckSql } from "../../../app/lib/preservation/copy-status-sql";
import { readPreservationPolicy, type PreservationPolicy } from "../../../app/lib/preservation/policy";
import { OBJECT_DECLARATION } from "../../../app/lib/preservation/ocfl/declarations";
import { FIXITY_ALGORITHMS, INVENTORY_FILE, parseInventory, sortedVersionNames, versionNumber, type Inventory } from "../../../app/lib/preservation/ocfl/inventory";
import { PRESERVATION_LISTING_POLICY, validateObjectListing } from "../../../app/lib/preservation/ocfl/listing";
import type { OcflIssue } from "../../../app/lib/preservation/ocfl/report";
import { checkSidecar, sidecarName } from "../../../app/lib/preservation/ocfl/sidecar";

const stop = (message: string) => new PreservationStop(message);

/** The method every check records: the whole object against its inventory and the registry. */
export const CHECK_METHOD = "ocfl-validate" as const;

// ---------------------------------------------------------------------------
// The arguments
// ---------------------------------------------------------------------------

export type CheckLocation = { type: "b2"; bucket: string } | { type: "dropbox"; root: string; remote: string };
/** `--object`, or a key prefix (`""` for every copy at the location). */
export type Selection = { kind: "objects"; ids: string[] } | { kind: "prefix"; prefix: string };

export interface CheckArgs {
  command: "plan" | "apply";
  /** Only the copies due, overdue, never checked or stale. */
  due: boolean;
  target: Target;
  federation: string;
  actorEmail: string;
  location: CheckLocation;
  selection: Selection;
  notCheckedSince: number | null;
  workers: number;
  confirmProduction: boolean;
}

export const MAX_WORKERS = 4;
const BUCKET = /^[A-Za-z0-9][A-Za-z0-9-]{4,48}[A-Za-z0-9]$/;
const REMOTE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

const USAGE =
  "Usage: fisqua preservation check plan|apply --target staging|production --federation <slug> --actor-email <email> " +
  "--location b2:<bucket>|dropbox:<root> [--dropbox-remote <name>] [--object <ocfl id> ... | [--due] [--prefix <prefix>]] " +
  "[--not-checked-since <date>] [--workers N] [--confirm-production]";

/** The location as `--location` gives it, without the Dropbox remote. */
function parseLocation(value: string): { type: "b2"; bucket: string } | { type: "dropbox"; root: string } {
  const m = /^([a-z0-9-]+):(.*)$/.exec(value);
  if (m && m[1] === "b2" && BUCKET.test(m[2])) return { type: "b2", bucket: m[2] };
  if (m && m[1] === "dropbox") {
    const root = m[2].replace(/^\/+/, "").replace(/\/+$/, "");
    if (root !== "") return { type: "dropbox", root };
  }
  throw stop(`--location takes b2:<bucket> or dropbox:<root folder>, not ${JSON.stringify(value)}`);
}

/** `preservation check plan|apply ...`; see the module header. */
export function parseCheckArgs(argv: string[]): CheckArgs {
  const [noun, verb, command, ...rest] = argv;
  if (noun !== "preservation" || verb !== "check") throw stop(USAGE);
  if (command !== "plan" && command !== "apply") throw stop(`preservation check takes plan or apply\n${USAGE}`);
  let target: string | null = null;
  let federation = "";
  let actorEmail = "";
  let location: ReturnType<typeof parseLocation> | null = null;
  let remote: string | null = null;
  const objects: string[] = [];
  let prefix: string | null = null;
  let due = false;
  let since: number | null = null;
  let workers = 1;
  let confirmProduction = false;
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
    else if (a === "--actor-email") actorEmail = value();
    else if (a === "--location") location = parseLocation(value());
    else if (a === "--dropbox-remote") remote = value();
    else if (a === "--object") objects.push(value());
    else if (a === "--prefix") prefix = value();
    else if (a === "--due") due = true;
    else if (a === "--not-checked-since") {
      const v = value();
      since = parseOccurredAt(v);
      if (since === null) throw stop(`--not-checked-since takes an ISO date, or a date and time with its zone, not ${JSON.stringify(v)}`);
    } else if (a === "--workers") {
      const v = value();
      workers = /^\d+$/.test(v) ? Number(v) : NaN;
      if (!(workers >= 1 && workers <= MAX_WORKERS)) throw stop(`--workers takes a whole number from 1 to ${MAX_WORKERS}, not ${v}`);
    } else throw stop(`Unknown argument: ${a}\n${USAGE}`);
  }
  if (target !== "staging" && target !== "production") throw stop("--target is staging or production");
  if (!federation) throw stop("--federation <slug> is required");
  if (!actorEmail) throw stop("--actor-email is required");
  if (!location) throw stop("--location b2:<bucket> or dropbox:<root> is required");
  if (remote !== null && location.type !== "dropbox") throw stop("--dropbox-remote is for a dropbox: location only");
  if (remote !== null && !REMOTE.test(remote)) throw stop(`--dropbox-remote ${JSON.stringify(remote)} is not an rclone remote name`);
  if (objects.length > 0 && prefix !== null) throw stop("Give only one of --object and --prefix (--object is repeatable)");
  if (objects.length > 0 && due) throw stop("--due takes the copies at the location, or under --prefix, not those --object names");
  let selection: Selection;
  if (objects.length > 0) selection = { kind: "objects", ids: [...new Set(objects)] };
  else {
    const p = (prefix ?? "").replace(/^\/+/, "");
    selection = { kind: "prefix", prefix: p === "" || p.endsWith("/") ? p : `${p}/` };
  }
  return {
    command, target, federation, actorEmail, selection, due, notCheckedSince: since, workers, confirmProduction,
    location: location.type === "b2" ? location : { ...location, remote: remote ?? DEFAULT_DROPBOX_REMOTE },
  };
}

/** The location as the commands write it. */
export const locationName = (l: CheckLocation) => (l.type === "b2" ? `b2:${l.bucket}` : `dropbox:${l.root}`);
/** The bucket or root folder every locator at the location starts with, and its slash. */
const locatorRoot = (l: CheckLocation) => `${l.type === "b2" ? l.bucket : l.root}/`;

// ---------------------------------------------------------------------------
// Reading and planning
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
const str = (v: unknown) => (v === null || v === undefined ? null : String(v));
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const PAGE = 500;
const ACTOR_TABLES = new Set(["federations", "users", "tenants", "federation_memberships"]);
/** The statuses `--due` selects. */
const DUE_STATUSES = new Set<CopyStatusName>(["due", "overdue", "never-checked", "stale", "failing"]);

export interface PlannedCheck {
  /** The object's OCFL id. */
  object: string;
  objectId: string;
  tenantId: string;
  copyId: string;
  locator: string;
  /** The object's folder in the store: the locator after the bucket or root, with a trailing slash. */
  key: string;
  role: string;
  status: CopyStatusName;
  reason: string;
  lastPass: number | null;
  dueAt: number | null;
  headVersion: number;
  /** The registry's SHA-256 of the head inventory. */
  inventorySha256: string;
  /** The registry's SHA-256 of each version's inventory, by number. */
  versionInventories: Record<number, string>;
  /** The files and bytes of the head version's state, from the registry. */
  files: number | null;
  bytes: number | null;
}

interface CheckState {
  federation: Federation;
  actor: PreservationActor;
  policy: PreservationPolicy;
  readSet: ReadSetEntry[];
  planned: PlannedCheck[];
  skipped: Array<{ object: string; locator: string; reason: string }>;
  refusals: Refusal[];
}

async function readState(
  args: CheckArgs,
  rows: RowReader,
  now: number,
  store: Pick<BagStore, "location" | "rootNamespace">,
): Promise<CheckState> {
  const set = new ReadSet();
  const read = recording(rows, set);
  const fed = (await read("federations")(
    "SELECT id, slug, lead_tenant_id, preservation_enabled, preservation_bucket, preservation_policy, " +
      "preservation_second_copy_type, preservation_second_copy_root_namespace FROM federations " +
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
  if (args.location.type === "b2" && federation.bucket !== null && federation.bucket !== args.location.bucket) {
    throw stop(`The federation ${federation.slug} records ${federation.bucket} as its preservation bucket, not ${args.location.bucket}`);
  }
  let policy: PreservationPolicy;
  try {
    policy = readPreservationPolicy(str(fed.preservation_policy));
  } catch (err) {
    throw stop(`The federation ${federation.slug}'s preservation policy does not parse: ${(err as Error).message}`);
  }
  const actor = await resolveActor(read, args.actorEmail, federation, "check copies in");
  const fid = escapeSql(federation.id);
  const type = escapeSql(args.location.type);
  const root = locatorRoot(args.location);

  const OBJECT_COLUMNS = "id, federation_id, tenant_id, ocfl_id, head_version, inventory_sha256, state";
  const COPY_COLUMNS = "id, tenant_id, object_id, location_type, locator, root_namespace, role, state, head_version_seen";
  let objects: Row[];
  let copies: Row[];
  const refusals: Refusal[] = [];
  if (args.selection.kind === "objects") {
    objects = await readIn(read("preservation_objects"), args.selection.ids, (list) =>
      `SELECT ${OBJECT_COLUMNS} FROM preservation_objects WHERE federation_id = ${fid} AND ocfl_id IN (${list})`);
    copies = await readIn(read("preservation_copies"), objects.map((o) => String(o.id)), (list) =>
      `SELECT ${COPY_COLUMNS} FROM preservation_copies WHERE object_id IN (${list})`);
  } else {
    // Every copy at the location under the prefix, in pages by id; then their objects.
    const start = escapeSql(`${root}${args.selection.prefix}`);
    copies = [];
    let after = "";
    for (;;) {
      const page = await read("preservation_copies")(
        `SELECT ${COPY_COLUMNS} FROM preservation_copies WHERE location_type = ${type} ` +
          `AND substr(locator, 1, length(${start})) = ${start} ` +
          `AND object_id IN (SELECT id FROM preservation_objects WHERE federation_id = ${fid}) ` +
          `AND id > ${escapeSql(after)} ORDER BY id LIMIT ${PAGE}`,
      );
      copies.push(...page);
      if (page.length < PAGE) break;
      after = String(page[page.length - 1].id);
    }
    objects = await readIn(read("preservation_objects"), copies.map((c) => String(c.object_id)), (list) =>
      `SELECT ${OBJECT_COLUMNS} FROM preservation_objects WHERE federation_id = ${fid} AND id IN (${list})`);
  }
  const objectById = new Map(objects.map((o) => [String(o.id), o]));
  // A Dropbox copy is checked only in the namespace it was registered in, which is the one the store reads in.
  const storeNamespace = args.location.type === "dropbox" ? store.rootNamespace ?? null : null;
  const atLocation = copies.filter((c) => c.location_type === args.location.type && String(c.locator).startsWith(root) &&
    str(c.root_namespace) === storeNamespace);

  // The objects' versions, in the read set by object and number.
  const versions = await readIn(read("preservation_versions", ["object_id", "number"]), objects.map((o) => String(o.id)), (list) =>
    `SELECT object_id, number, inventory_sha256, file_count, byte_count FROM preservation_versions WHERE object_id IN (${list})`);
  const versionsOf = new Map<string, Row[]>();
  for (const v of versions) versionsOf.set(String(v.object_id), [...(versionsOf.get(String(v.object_id)) ?? []), v]);

  // Each copy's latest full check, as the copy's row keeps it, with whether that check records itself incomplete
  // (`complete` false in its detail; an imported check records none). The event is reached by its id alone. Not in the
  // read set: a check recorded meanwhile changes what is due, not what this run may write.
  const latestRows = await readIn(rows, atLocation.map((c) => String(c.id)), (list) =>
    "SELECT c.id AS copy_id, c.last_check_event_id AS id, c.last_check_result AS result, c.last_check_at AS occurred_at, " +
      "c.last_check_recorded_at AS recorded_at, e.method AS method, e.origin AS origin, " +
      "json_extract(e.detail, '$.complete') AS detail_complete " +
      "FROM preservation_copies c LEFT JOIN preservation_events e ON e.id = c.last_check_event_id " +
      `WHERE c.id IN (${list}) AND c.last_check_event_id IS NOT NULL`);
  const latestByCopy = new Map<string, { check: LedgerCheck; incomplete: boolean }>();
  for (const r of latestRows) {
    latestByCopy.set(String(r.copy_id), {
      check: {
        id: String(r.id), copyId: String(r.copy_id), result: String(r.result) as LedgerCheck["result"], method: str(r.method),
        origin: String(r.origin ?? "run"), occurredAt: Number(r.occurred_at), recordedAt: Number(r.recorded_at),
      },
      incomplete: r.detail_complete === 0 || r.detail_complete === false,
    });
  }

  const planned: PlannedCheck[] = [];
  const skipped: CheckState["skipped"] = [];
  const consider = (copy: Row, object: Row) => {
    const ocflId = String(object.ocfl_id);
    const locator = String(copy.locator);
    if (object.state !== "active") {
      skipped.push({ object: ocflId, locator, reason: `the object is ${String(object.state)}` });
      return;
    }
    if (copy.state !== "present") {
      skipped.push({ object: ocflId, locator, reason: `the copy is ${String(copy.state)}` });
      return;
    }
    const headVersion = Number(object.head_version);
    const ledgerCopy: LedgerCopy = {
      id: String(copy.id), objectId: String(object.id), locationType: copy.location_type as LedgerCopy["locationType"],
      role: copy.role as LedgerCopy["role"], state: "present", headVersionSeen: num(copy.head_version_seen),
    };
    const latest = latestByCopy.get(ledgerCopy.id) ?? null;
    const standing = copyStanding(ledgerCopy, latest?.check ?? null, { id: ledgerCopy.objectId, headVersion, state: "active" }, policy, now);
    if (args.due && !DUE_STATUSES.has(standing.status)) return;
    if (args.notCheckedSince !== null) {
      const since = args.notCheckedSince;
      // The latest check, when it is a pass, or a fail that checked everything, since then; a partial check, or a
      // fail that stopped part way, is checked again.
      const recent = latest !== null && latest.check.occurredAt >= since &&
        (latest.check.result === "pass" || (latest.check.result === "fail" && !latest.incomplete)) ? latest.check : null;
      if (recent) {
        skipped.push({ object: ocflId, locator, reason: `checked on ${new Date(recent.occurredAt).toISOString()}, a ${recent.result}` });
        return;
      }
    }
    const own = versionsOf.get(ledgerCopy.objectId) ?? [];
    const head = own.find((v) => Number(v.number) === headVersion);
    const rest = locator.slice(root.length);
    planned.push({
      object: ocflId, objectId: ledgerCopy.objectId, tenantId: String(object.tenant_id), copyId: ledgerCopy.id, locator,
      key: rest === "" || rest.endsWith("/") ? rest : `${rest}/`,
      role: String(copy.role), status: standing.status, reason: standing.reason, lastPass: standing.lastPass, dueAt: standing.dueAt,
      headVersion, inventorySha256: String(object.inventory_sha256),
      versionInventories: Object.fromEntries(own.map((v) => [Number(v.number), String(v.inventory_sha256)])),
      files: head ? num(head.file_count) : null, bytes: head ? num(head.byte_count) : null,
    });
  };

  if (args.selection.kind === "objects") {
    const byOcflId = new Map(objects.map((o) => [String(o.ocfl_id), o]));
    for (const ocflId of args.selection.ids) {
      const object = byOcflId.get(ocflId);
      if (!object) {
        refusals.push({ ref: ocflId, reason: `${ocflId} is not registered in ${federation.slug}` });
        continue;
      }
      const here = atLocation.filter((c) => String(c.object_id) === String(object.id));
      if (here.length === 0) refusals.push({ ref: ocflId, reason: `${ocflId} has no copy at ${locationName(args.location)}` });
      else if (here.length > 1) refusals.push({ ref: ocflId, reason: `${ocflId} has ${here.length} copies at ${locationName(args.location)}` });
      else if (here[0].state !== "present") refusals.push({ ref: ocflId, reason: `the copy of ${ocflId} at ${String(here[0].locator)} is ${String(here[0].state)}` });
      else consider(here[0], object);
    }
  } else {
    for (const copy of atLocation) {
      const object = objectById.get(String(copy.object_id));
      if (object) consider(copy, object);
    }
  }
  const order = (a: { object: string; locator: string }, b: { object: string; locator: string }) =>
    a.object !== b.object ? (a.object < b.object ? -1 : 1) : a.locator < b.locator ? -1 : a.locator > b.locator ? 1 : 0;
  planned.sort(order);
  skipped.sort(order);
  return { federation, actor, policy, readSet: set.entries(), planned, skipped, refusals };
}

// ---------------------------------------------------------------------------
// The check of one copy
// ---------------------------------------------------------------------------

export type CheckResult = "pass" | "fail" | "partial";

/** The root inventory as the check found it, against the registry. */
export type InventoryStanding = "matches the registry" | "stale" | "diverged" | "missing" | "not read";

export interface FileCounts {
  /** The content paths of the manifest, every version's. */
  expected: number;
  checked: number;
  matched: number;
  missing: number;
  /** Files of the copy that are neither content paths nor part of the object's structure. */
  extra: number;
  differing: number;
  unchecked: number;
}

const noCounts = (): FileCounts => ({ expected: 0, checked: 0, matched: 0, missing: 0, extra: 0, differing: 0, unchecked: 0 });

export interface CopyCheck {
  result: CheckResult;
  inventory: InventoryStanding;
  /** The head version the copy's root inventory names, when it could be read. */
  inventoryHead: number | null;
  files: FileCounts;
  /** The first paths of each kind of difference, relative to the object's root. */
  first: { missing: string[]; extra: string[]; differing: string[] };
  /** The first problems found, each with its OCFL validation code or a code of this command's own. */
  problems: OcflIssue[];
  problemCount: number;
  bytesRead: number;
  /** Files the hashsum could not read that were hashed again on their own. */
  retried: number;
  /** False when something of the copy could not be checked; `incomplete` says why. */
  complete: boolean;
  incomplete: string[];
  /** The class of the first read that failed, or null. */
  error: ReadErrorClass | null;
  /** How many reads failed, by class. */
  errors: Partial<Record<ReadErrorClass, number>>;
  /** What rclone said of each failed read: for the terminal and the local report only, never the registry. */
  errorText: string[];
}

/** A failed read's class, or `diverged` for a root inventory found changed. */
export type ReadErrorClass = "unreadable" | "interrupted" | "timeout" | "refused" | "diverged";

/**
 * The class of a failed read, from its message; see the module header. The message is read without the paths
 * in it: each of `paths` (the object's key, its files, the store's root), longest first, and then every word
 * holding a `/`, so a file named `403.tif` or `timeout/` does not decide the class. A process stopped by a signal
 * (`(signal SIGINT)` in the message, as `failureOf` in `./rclone.ts` writes it) is a stop, whatever its stderr says.
 */
export function readErrorClass(message: string, paths: readonly string[] = []): Exclude<ReadErrorClass, "diverged"> {
  if (/\(signal [A-Z0-9]+\)/.test(message)) return "interrupted";
  let text = message;
  for (const p of [...paths].filter((x) => x !== "").sort((a, b) => b.length - a.length)) text = text.split(p).join(" ");
  text = text.replace(/\S*\/\S*/g, " ");
  if (/timed? ?out|deadline exceeded/i.test(text)) return "timeout";
  if (/\b40[13]\b|forbidden|access denied|permission denied|unauthori[sz]ed/i.test(text)) return "refused";
  if (/interrupt|signal|killed|exit 130|stopped before/i.test(text)) return "interrupted";
  return "unreadable";
}

const FIRST = 5;
/** A hashsum that left at most this many listed files unhashed has them hashed again one by one. */
export const RETRY_LIMIT = 20;
/** The waits before the second and third attempts at a file the hashsum could not read. */
export const RETRY_DELAYS_MS = [5_000, 30_000];
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const SIDECAR = sidecarName("sha256");
/** A sidecar's text: a digest, whitespace and `inventory.json` (OCFL 1.1 §3.6). */
const SIDECAR_LINE = /^([0-9A-Fa-f]+)[ \t]+inventory\.json\n?$/;
/** rclone prints one path per line, so a path holding a line break cannot be matched to its hash. */
export const LINE_BREAK_REASON = "a path in the object contains a line break; this command cannot verify it";
const hasLineBreak = (p: string) => /[\r\n]/.test(p);
const isFault = (err: unknown) =>
  err instanceof TypeError || err instanceof RangeError || err instanceof ReferenceError || err instanceof SyntaxError;

/** The files of the object's structure: the declaration, the inventories and their sidecars, `logs/` and `extensions/`. */
function isStructure(p: string, inventory: Inventory): boolean {
  if (p === OBJECT_DECLARATION.name || p === INVENTORY_FILE || p.startsWith(`${INVENTORY_FILE}.`)) return true;
  if (p.startsWith("logs/") || p.startsWith("extensions/")) return true;
  const m = /^(v\d+)\/inventory\.json(\.[a-z0-9]+)?$/.exec(p);
  return m !== null && m[1] in inventory.versions;
}

/** The files of the structure the check reads whole: the declaration, and every inventory and sidecar. */
function isReadWhole(p: string): boolean {
  return p === OBJECT_DECLARATION.name || p === INVENTORY_FILE || p.startsWith(`${INVENTORY_FILE}.`) ||
    /^v\d+\/inventory\.json(\.[a-z0-9]+)?$/.test(p);
}

/** Lists, reads and hashes one copy, and checks it against its inventory and the registry; see the module header. */
export async function checkCopy(
  store: BagStore,
  planned: PlannedCheck,
  transfers: number,
  options: { sleep?: (ms: number) => Promise<void>; interrupted?: () => boolean } = {},
): Promise<CopyCheck> {
  const sleep = options.sleep ?? wait;
  const files = noCounts();
  const missing: string[] = [];
  const extra: string[] = [];
  const differing: string[] = [];
  const problems: OcflIssue[] = [];
  const incomplete: string[] = [];
  let inventory: InventoryStanding = "not read";
  let inventoryHead: number | null = null;
  let bytesRead = 0;
  let retried = 0;
  let error: ReadErrorClass | null = null;
  const errors: Partial<Record<ReadErrorClass, number>> = {};
  const errorText: string[] = [];
  const key = planned.key;
  // The paths a failed read's message may hold, which never decide its class: the store's root, the object's key
  // and, once listed, its files.
  const knownPaths = [store.location.slice(store.location.indexOf(":") + 1), key];
  const classOf = (message: string) => readErrorClass(message, knownPaths);
  /** Records a failed read by its class; the text is kept apart from what the registry gets. */
  const failedRead = (what: string, message: string, phrase = "could not be read") => {
    const cls = classOf(message);
    error ??= cls;
    errors[cls] = (errors[cls] ?? 0) + 1;
    errorText.push(`${what}: ${message}`);
    incomplete.push(`${what} ${phrase} (${cls})`);
  };
  const noteDiverged = () => {
    error ??= "diverged";
    errors.diverged = (errors.diverged ?? 0) + 1;
  };
  const readFailed = (what: string, err: unknown) => {
    if (isFault(err)) throw err;
    failedRead(what, (err as Error).message);
  };
  // The files of the structure whose read at the start failed: already recorded as not read, so the hash pass
  // finding them is no `UNREAD` problem.
  const notReadWhole = new Set<string>();
  const finish = (): CopyCheck => {
    const complete = incomplete.length === 0;
    // A difference found is a difference, complete or not.
    const failed = inventory !== "matches the registry" || missing.length > 0 || extra.length > 0 || differing.length > 0 || problems.length > 0;
    return {
      result: failed ? "fail" : complete ? "pass" : "partial",
      inventory, inventoryHead, files,
      first: { missing: missing.slice(0, FIRST), extra: extra.slice(0, FIRST), differing: differing.slice(0, FIRST) },
      problems: problems.slice(0, FIRST), problemCount: problems.length,
      bytesRead, retried, complete, incomplete, error, errors, errorText,
    };
  };

  // 1. The listing and the root inventory.
  let listing: BagObject[];
  try {
    listing = await store.listObjects(key, true, { versions: true });
  } catch (err) {
    readFailed("the listing of the object", err);
    return finish();
  }
  const sizes = new Map(listing.map((o) => [o.path, o.size]));
  for (const o of listing) knownPaths.push(`${key}${o.path}`, o.path);
  if (!sizes.has(INVENTORY_FILE)) {
    inventory = "missing";
    incomplete.push(`the object has no root ${INVENTORY_FILE}`);
    return finish();
  }
  let inventoryBytes: Uint8Array;
  try {
    inventoryBytes = await store.cat(`${key}${INVENTORY_FILE}`);
  } catch (err) {
    readFailed(`the root ${INVENTORY_FILE}`, err);
    return finish();
  }
  bytesRead += inventoryBytes.length;
  const parsed = parseInventory(Buffer.from(inventoryBytes).toString("utf8"));
  const digest = sha256(inventoryBytes);

  // 2. The inventory against the registry.
  if (digest !== planned.inventorySha256) {
    const head = parsed.inventory ? versionNumber(parsed.inventory.head) : null;
    inventoryHead = head;
    const earlier = head !== null && head < planned.headVersion && planned.versionInventories[head] === digest;
    inventory = earlier ? "stale" : "diverged";
    if (!earlier) noteDiverged();
    problems.push({
      code: earlier ? "REGISTRY-STALE" : "REGISTRY-DIVERGED",
      message: earlier
        ? `the root inventory is the registered inventory of v${head}; the registry's head is v${planned.headVersion}`
        : `the root inventory's SHA-256 is ${digest}, not the registry's ${planned.inventorySha256}`,
    });
    incomplete.push("the content was not hashed: the root inventory is not the registry's");
    return finish();
  }
  inventory = "matches the registry";
  inventoryHead = planned.headVersion;

  // 3. The sidecar, the inventory and the listing.
  let rootSidecar: Uint8Array | null = null;
  if (sizes.has(SIDECAR)) {
    try {
      rootSidecar = await store.cat(`${key}${SIDECAR}`);
      bytesRead += rootSidecar.length;
      problems.push(...(await checkSidecar(Buffer.from(rootSidecar).toString("utf8"), inventoryBytes, "sha256")).errors);
    } catch (err) {
      readFailed(`the root ${SIDECAR}`, err);
      notReadWhole.add(SIDECAR);
    }
  }
  if (!parsed.inventory) {
    problems.push(...parsed.report.errors);
    incomplete.push("the content was not hashed: the root inventory is not valid");
    return finish();
  }
  const inv = parsed.inventory;
  if (inv.id !== planned.object) problems.push({ code: "REGISTRY-ID", message: `the inventory's id is ${inv.id}, not the registry's ${planned.object}` });
  if (inv.digestAlgorithm !== "sha256") {
    problems.push({ code: "POLICY-DIGEST", message: `the inventory's digest algorithm is ${inv.digestAlgorithm}, not sha256` });
    incomplete.push("the content was not hashed: the inventory's digest algorithm is not sha256");
    return finish();
  }
  // Every file of the object's structure that the check reads whole, by path: its SHA-256 as read here. The
  // hash pass must find each one as it was read, and the folder as it was listed.
  const readAtStart = new Map<string, string>([[INVENTORY_FILE, digest]]);
  if (rootSidecar !== null) readAtStart.set(SIDECAR, sha256(rootSidecar));
  const readWhole = async (p: string): Promise<Uint8Array | null> => {
    try {
      const bytes = await store.cat(`${key}${p}`);
      bytesRead += bytes.length;
      readAtStart.set(p, sha256(bytes));
      return bytes;
    } catch (err) {
      readFailed(p, err);
      notReadWhole.add(p);
      return null;
    }
  };
  // The declaration's text, read whole: its size alone would pass `ocfl_object_9.9`.
  if (sizes.has(OBJECT_DECLARATION.name)) {
    const declaration = await readWhole(OBJECT_DECLARATION.name);
    if (declaration && Buffer.from(declaration).toString("utf8") !== OBJECT_DECLARATION.content) {
      problems.push({ code: "E007", message: `${OBJECT_DECLARATION.name} does not hold ${JSON.stringify(OBJECT_DECLARATION.content)}` });
    }
  }
  // Every version's sidecar is named for that version's own algorithm: the root's, sha256. A sidecar of
  // another algorithm is not accepted in its place.
  const versionDigestAlgorithms = Object.fromEntries(Object.keys(inv.versions).map((name) => [name, inv.digestAlgorithm]));
  problems.push(...validateObjectListing(inv, listing, { policy: PRESERVATION_LISTING_POLICY, versionDigestAlgorithms }).errors);
  // Each version's inventory against the registry, and its sidecar against it (a missing one is the listing's E058).
  // The fixity blocks to compare with the hash pass: the root inventory's and each version inventory's, since a
  // later inventory may leave out an earlier one's fixity values.
  const fixityBlocks: Array<NonNullable<Inventory["fixity"]>> = inv.fixity ? [inv.fixity] : [];
  for (const name of sortedVersionNames(inv)) {
    const p = `${name}/${INVENTORY_FILE}`;
    const sidecarPath = `${name}/${SIDECAR}`;
    const versionInventory = sizes.has(p) ? await readWhole(p) : null;
    const registered = planned.versionInventories[versionNumber(name) ?? 0];
    if (versionInventory && registered !== undefined && sha256(versionInventory) !== registered) {
      differing.push(p);
      problems.push({ code: "REGISTRY-VERSION", message: `${p} is not the registered inventory of ${name}` });
    }
    if (versionInventory) {
      const own = parseInventory(Buffer.from(versionInventory).toString("utf8"));
      if (own.inventory) {
        if (own.inventory.fixity) fixityBlocks.push(own.inventory.fixity);
      } else problems.push(...own.report.errors.map((e) => ({ code: e.code, message: `${p}: ${e.message}` })));
    }
    const sidecar = sizes.has(sidecarPath) ? await readWhole(sidecarPath) : null;
    if (sidecar && versionInventory) {
      const found = (await checkSidecar(Buffer.from(sidecar).toString("utf8"), versionInventory, "sha256")).errors;
      if (found.length > 0) differing.push(sidecarPath);
      problems.push(...found.map((e) => ({ code: e.code, message: `${name}: ${e.message}` })));
    }
  }

  // 4. Every object of the folder, hashed, against the manifest and against what was read and listed.
  let hashes = new Map<string, string>();
  let hashsumComplete = false;
  let hashsumError: string | null = null;
  try {
    const hashsum = await store.hashsum(key, { transfers });
    hashes = hashsum.hashes;
    hashsumComplete = hashsum.complete;
    if (!hashsum.complete) hashsumError = hashsum.error ?? "the hashsum stopped before it finished";
  } catch (err) {
    readFailed("the object's files, by hashsum,", err);
  }
  if (hashsumError !== null) {
    // A few files the store could not read (not a stop, a timeout or a refusal) are hashed again one by one.
    // An attempt that fails other than as unreadable, or a stop of the run, ends the retries, and its class is
    // the one recorded.
    const left = listing.map((o) => o.path).filter((p) => !hashes.has(p) && !hasLineBreak(p));
    let retryStop: { what: string; message: string } | null = null;
    if (classOf(hashsumError) === "unreadable" && left.length > 0 && left.length <= RETRY_LIMIT) {
      files: for (const p of left) {
        for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
          if (attempt > 0) await sleep(RETRY_DELAYS_MS[attempt - 1]);
          if (options.interrupted?.()) {
            retryStop = { what: "the hashing again of the files the hashsum could not read", message: "interrupted" };
            break files;
          }
          try {
            hashes.set(p, await store.hashFile(`${key}${p}`));
            retried++;
            break;
          } catch (err) {
            if (isFault(err)) throw err;
            const message = (err as Error).message;
            if (classOf(message) !== "unreadable") {
              retryStop = { what: `${p}, hashed again on its own,`, message };
              break files;
            }
          }
        }
      }
      if (retryStop === null && left.every((p) => hashes.has(p))) {
        hashsumComplete = true;
        hashsumError = null;
      }
    }
    if (retryStop !== null) {
      errorText.push(`the hashsum: ${hashsumError}`);
      failedRead(retryStop.what, retryStop.message, "stopped before it finished");
    } else if (hashsumError !== null) failedRead("the hashsum", hashsumError, "stopped before it finished");
  }
  bytesRead += [...hashes.keys()].reduce((n, p) => n + (sizes.get(p) ?? 0), 0);
  const diverged = (p: string, message: string) => {
    noteDiverged();
    if (!differing.includes(p)) differing.push(p);
    problems.push({ code: "DIVERGED", message: `${p} ${message}` });
  };
  // The hash pass's files are the listing's: nothing added, nothing gone (once the pass finished).
  for (const p of [...hashes.keys()].sort()) if (!sizes.has(p)) diverged(p, "was not in the listing; the object changed during the check");
  if (hashsumComplete) {
    for (const o of listing) {
      if (!hashes.has(o.path) && !hasLineBreak(o.path)) diverged(o.path, "was listed but is gone; the object changed during the check");
    }
  }
  // The folder listed again: the same keys at the same sizes.
  try {
    const again = await store.listObjects(key, true, { versions: true });
    const first = new Map(listing.map((o) => [o.path, o]));
    const now = new Map(again.map((o) => [o.path, o]));
    for (const [p, o] of now) {
      const was = first.get(p);
      if (!was) diverged(p, "was added after the listing");
      else if (was.size !== o.size) diverged(p, `was ${was.size} bytes when listed and is ${o.size}`);
      else if (was.modTime !== o.modTime) diverged(p, "was written again after the listing (its modification time changed)");
      else if (was.id !== o.id) diverged(p, "is another version of the file than the one listed (the store's id changed)");
    }
    for (const p of first.keys()) if (!now.has(p)) diverged(p, "was removed after the listing");
  } catch (err) {
    readFailed("the second listing of the object", err);
  }
  // Every file of the structure as the pass hashed it: as it was read and validated at the start.
  for (const [p, hash] of hashes) {
    if (!isReadWhole(p)) continue;
    const expected = readAtStart.get(p);
    if (expected === undefined) {
      if (notReadWhole.has(p)) {
        // Read whole by the pass only: compared with the digest known for it, where one is known.
        const versionInventory = /^(v\d+)\/inventory\.json$/.exec(p);
        if (p === OBJECT_DECLARATION.name && hash !== sha256(new TextEncoder().encode(OBJECT_DECLARATION.content))) {
          if (!differing.includes(p)) differing.push(p);
          problems.push({ code: "E007", message: `${OBJECT_DECLARATION.name} does not hold ${JSON.stringify(OBJECT_DECLARATION.content)}` });
        } else if (versionInventory) {
          const registered = planned.versionInventories[versionNumber(versionInventory[1]) ?? 0];
          if (registered !== undefined && hash !== registered) {
            if (!differing.includes(p)) differing.push(p);
            problems.push({ code: "REGISTRY-VERSION", message: `${p} is not the registered inventory of ${versionInventory[1]}` });
          }
        }
      } else if (sizes.has(p)) {
        problems.push({ code: "UNREAD", message: `${p} is a file of the object's structure this check does not read` });
      }
    } else if (hash !== expected) {
      if (p === INVENTORY_FILE) inventory = "diverged";
      diverged(p, "changed after it was read");
    }
  }

  // Every path the listing showed or the hashsum read is in the copy.
  const observed = new Set<string>([...sizes.keys(), ...hashes.keys()]);
  let lineBreaks = 0;
  const contentPaths = new Set<string>();
  const manifestDigestOf = new Map<string, string>();
  for (const [want, paths] of Object.entries(inv.manifest)) {
    for (const p of paths) {
      contentPaths.add(p);
      manifestDigestOf.set(p, want.toLowerCase());
      files.expected++;
      if (hasLineBreak(p)) {
        files.unchecked++;
        lineBreaks++;
      } else if (!observed.has(p)) {
        missing.push(p);
        files.missing++;
      } else if (!hashes.has(p)) files.unchecked++;
      else if (hashes.get(p) !== want.toLowerCase()) {
        differing.push(p);
        files.differing++;
        files.checked++;
      } else {
        files.matched++;
        files.checked++;
      }
    }
  }
  // Every digest an inventory's fixity block gives a file must match it (OCFL 1.1 §3.5.4). Only the algorithms
  // the inventory parser recognises count; any other is optional and ignored, as the parser ignores it. The
  // check computes sha256 only: a sha256 digest is compared with the bytes hashed, and a non-empty block of any
  // other recognised algorithm leaves the check incomplete.
  const fixityMismatch = new Set<string>();
  const fixityUnchecked = new Set<string>();
  for (const fixity of fixityBlocks) {
    for (const [algorithm, block] of Object.entries(fixity)) {
      if (!FIXITY_ALGORITHMS.includes(algorithm) || block === null || typeof block !== "object") continue;
      if (Object.keys(block).length === 0) continue;
      if (algorithm !== "sha256") {
        fixityUnchecked.add(algorithm);
        continue;
      }
      for (const [want, paths] of Object.entries(block)) {
        if (!Array.isArray(paths)) continue;
        for (const p of paths) {
          const hash = hashes.get(p);
          if (hash === undefined || hash === want.toLowerCase() || fixityMismatch.has(`${p}\n${want.toLowerCase()}`)) continue;
          fixityMismatch.add(`${p}\n${want.toLowerCase()}`);
          if (!differing.includes(p)) {
            differing.push(p);
            if (hash === manifestDigestOf.get(p)) {
              files.differing++;
              files.matched--;
            }
          }
          problems.push({ code: "E093", message: `${p} does not match its fixity sha256 digest ${want}` });
        }
      }
    }
  }
  for (const algorithm of fixityUnchecked) {
    incomplete.push(`the inventory's fixity ${algorithm} digests were not checked: this check computes sha256`);
  }
  for (const p of [...observed].sort()) {
    if (contentPaths.has(p) || isStructure(p, inv)) continue;
    extra.push(p);
    files.extra++;
  }
  if (lineBreaks > 0 || listing.some((o) => hasLineBreak(o.path))) incomplete.push(LINE_BREAK_REASON);
  return finish();
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

export interface CheckReport {
  stamp: string;
  target: Target;
  federation: { id: string; slug: string; preservationEnabled: boolean };
  actor: { id: string; email: string; basis: PreservationActor["basis"] };
  location: string;
  method: typeof CHECK_METHOD;
  selection: string;
  notCheckedSince: string | null;
  workers: number;
  applied: boolean;
  outcome: Outcome;
  problems: string[];
  bookmark: string | null;
  /** The bytes read so far: inventories, sidecars and every object hashed, at the listing's sizes. */
  bytesRead: number;
  /** The flag that resumes a stopped run, or null. */
  resume: string | null;
  totals: { selected: number; bytes: number; files: number; checked: number; pass: number; fail: number; partial: number; written: number };
  refusals: Refusal[];
  readSet: ReadSetEntry[];
  copies: Array<{
    object: string; objectId: string; copyId: string; locator: string; role: string; status: CopyStatusName; reason: string;
    lastPass: string | null; dueAt: string | null; headVersion: number; bytes: number | null; files: number | null;
    result: CheckResult | null; eventId: string | null; written: boolean; check: CopyCheck | null;
  }>;
  skipped: Array<{ object: string; locator: string; reason: string }>;
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

function selectionName(sel: Selection): string {
  if (sel.kind === "objects") return `--object ${sel.ids.join(" --object ")}`;
  return sel.prefix === "" ? "every copy at the location" : `--prefix ${sel.prefix}`;
}

function reportOf(args: CheckArgs, state: CheckState, stamp: string): CheckReport {
  return {
    stamp,
    target: args.target,
    federation: { id: state.federation.id, slug: state.federation.slug, preservationEnabled: state.federation.enabled },
    actor: { id: state.actor.id, email: state.actor.email, basis: state.actor.basis },
    location: locationName(args.location),
    method: CHECK_METHOD,
    selection: `${selectionName(args.selection)}${args.due ? " --due" : ""}`,
    notCheckedSince: iso(args.notCheckedSince),
    workers: args.workers,
    applied: false,
    outcome: "dry run",
    problems: [],
    bookmark: null,
    bytesRead: 0,
    resume: null,
    totals: {
      selected: state.planned.length,
      bytes: state.planned.reduce((n, c) => n + (c.bytes ?? 0), 0),
      files: state.planned.reduce((n, c) => n + (c.files ?? 0), 0),
      checked: 0, pass: 0, fail: 0, partial: 0, written: 0,
    },
    refusals: state.refusals,
    readSet: state.readSet,
    copies: state.planned.map((c) => ({
      object: c.object, objectId: c.objectId, copyId: c.copyId, locator: c.locator, role: c.role, status: c.status, reason: c.reason,
      lastPass: iso(c.lastPass), dueAt: iso(c.dueAt), headVersion: c.headVersion, bytes: c.bytes, files: c.files,
      result: null, eventId: null, written: false, check: null,
    })),
    skipped: state.skipped,
  };
}

const mib = (bytes: number) => `${(bytes / 1_048_576).toFixed(1)} MiB`;

function differencesOf(d: CopyCheck): string[] {
  return [
    ...(d.inventory === "matches the registry" ? [] : [`inventory ${d.inventory}`]),
    ...d.first.missing.map((p) => `missing ${p}`), ...d.first.extra.map((p) => `extra ${p}`), ...d.first.differing.map((p) => `differs ${p}`),
    ...d.problems.map((p) => `${p.code} ${p.message}`), ...d.incomplete.map((r) => `incomplete: ${r}`),
  ];
}

function markdownOf(r: CheckReport): string {
  const cell = (v: unknown) => String(v ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const t = r.totals;
  const outcome: Record<Outcome, string> = {
    verified: "**Verified: every copy selected was checked, and its event reads back.**",
    "not verified": `**Not verified.** ${r.problems.join(" ")}`,
    refused: `**Refused: ${r.refusals.length} refusals. Nothing was checked or written.**`,
    "dry run": "**Dry run: no object was read and nothing was written.**",
    "nothing to write": "**Nothing to check: no copy is selected.**",
    "stopped during the write": `**Stopped: ${t.written} of ${t.selected} copies checked and written.** Resume with ${r.resume ?? "the same command"}.`,
  };
  return [
    `# Preservation check: ${r.target}, ${r.stamp}`,
    "",
    outcome[r.outcome],
    "",
    `Federation ${r.federation.slug}${r.federation.preservationEnabled ? "" : " (preservation not enabled)"}; ${r.location}; ${r.method}; ` +
      `${r.selection}${r.notCheckedSince ? ` --not-checked-since ${r.notCheckedSince}` : ""}; ${r.workers} worker(s); ` +
      `acting as ${r.actor.email} (${r.actor.basis}).${r.bookmark ? ` Bookmark before the first write: ${r.bookmark}.` : ""}`,
    "",
    "| Total | |",
    "|---|---|",
    `| Copies selected | ${t.selected} (${mib(t.bytes)} in ${t.files} files of the head versions' states) |`,
    `| Checked | ${t.checked}: ${t.pass} pass, ${t.fail} fail, ${t.partial} partial; ${t.written} written |`,
    `| Bytes read | ${r.bytesRead} (${mib(r.bytesRead)}) |`,
    `| Refusals | ${r.refusals.length} |`,
    "",
    "## Refusals",
    "",
    ...(r.refusals.length === 0 ? ["None."] : r.refusals.map((f) => `- ${f.ref}: ${cell(f.reason)}`)),
    "",
    "## Copies",
    "",
    "| Object | Locator | Head | Status | Last pass | Due | Bytes | Result | Differences |",
    "|---|---|---|---|---|---|---|---|---|",
    ...r.copies.map((c) =>
      `| ${c.object} | ${cell(c.locator)} | v${c.headVersion} | ${c.status} | ${c.lastPass?.slice(0, 10) ?? ""} | ${c.dueAt?.slice(0, 10) ?? ""} | ` +
        `${c.bytes ?? ""} | ${c.result ?? ""}${c.result && !c.written ? " (not written)" : ""} | ${cell(c.check ? differencesOf(c.check).join("; ") : "")} |`),
    "",
    "## Copies left out",
    "",
    ...(r.skipped.length === 0 ? ["None."] : r.skipped.map((s) => `- ${s.object} (${cell(s.locator)}): ${cell(s.reason)}`)),
  ].join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

export interface CheckProviders extends RunProviders {
  store: BagStore;
  /** The target database's current bookmark, or null when it cannot be read. */
  bookmark?: () => Promise<string | null> | string | null;
  /** True once the operator has asked the run to stop; read before each copy. */
  interrupted?: () => boolean;
  /** Waits before a file is hashed again; `setTimeout` unless replaced. */
  sleep?: (ms: number) => Promise<void>;
}

/** 0 for a dry run, nothing to check, or a verified run in which every check passed; 1 otherwise. */
export function exitCodeOf(report: CheckReport): number {
  if (report.outcome === "dry run") return report.refusals.length === 0 ? 0 : 1;
  if (report.outcome === "nothing to write") return 0;
  return report.outcome === "verified" && report.totals.fail === 0 && report.totals.partial === 0 ? 0 : 1;
}

/** The SQL that writes one check: the guards of the rows the write depends on, the event, and on a pass the copy's head seen. */
function statementsOf(state: CheckState, c: PlannedCheck, eventId: string, result: CopyCheck, args: CheckArgs, stamp: string, at: number): string[] {
  const v = escapeSql;
  const guards = state.readSet
    .filter((e) => ACTOR_TABLES.has(e.table) || (e.table === "preservation_objects" && e.id === c.objectId) ||
      (e.table === "preservation_versions" && String(e.values.object_id) === c.objectId) || (e.table === "preservation_copies" && e.id === c.copyId))
    .map(readSetGuard);
  // The actor rule every write carries: it aborts the file unless the user still has their standing.
  const rule = `CASE WHEN ${actorRule(state.actor, state.federation)} THEN 1 ELSE json(${v(`ABORT: ${ACTOR_RULE_MESSAGE}`)}) END`;
  const detail = {
    run: stamp, actorEmail: state.actor.email, locationType: args.location.type, method: CHECK_METHOD, version: c.headVersion,
    inventory: result.inventory, inventoryHead: result.inventoryHead, files: result.files, first: result.first,
    problems: result.problems, problemCount: result.problemCount, bytesRead: result.bytesRead, retried: result.retried,
    complete: result.complete, incomplete: result.incomplete, error: result.error, errors: result.errors,
  };
  return [
    ...guards,
    "INSERT INTO preservation_events (id, federation_id, tenant_id, object_id, version, copy_id, kind, result, method, origin, source, detail, actor, occurred_at, recorded_at) " +
      `SELECT ${v(eventId)}, ${v(state.federation.id)}, ${v(c.tenantId)}, ${v(c.objectId)}, ${c.headVersion}, ${v(c.copyId)}, 'fixity-check', ` +
      `${v(result.result)}, ${v(CHECK_METHOD)}, 'run', NULL, ${v(JSON.stringify(detail))}, ${v(state.actor.id)}, ${at}, ${at} WHERE ${rule};`,
    // The check hashes every file of every version, so it is the copy's latest when it is later than the one the copy holds.
    ...(isFullCheck({ kind: "fixity-check", result: result.result, version: c.headVersion, hashedScope: null }) ? [recordLatestCheckSql(eventId, rule)] : []),
    ...(result.result === "pass"
      ? [`UPDATE preservation_copies SET head_version_seen = ${c.headVersion}, updated_at = ${at} WHERE id = ${v(c.copyId)} AND ${rule};`]
      : []),
  ];
}

/** Plans, writes the report, and with `apply` checks and records each copy in turn; see the module header. */
export async function runPreservationCheck(
  args: CheckArgs,
  providers: CheckProviders,
  log: (line: string) => void,
): Promise<CheckReport> {
  const apply = args.command === "apply";
  assertProductionConfirmed({ apply, target: args.target, confirmProduction: args.confirmProduction, tenant: "", actorEmail: "" }, stop);
  if (providers.store.location !== locationName(args.location)) {
    throw stop(`The store reads ${providers.store.location}, not ${locationName(args.location)}`);
  }
  const now = providers.now();
  const { stamp, name } = runNameOf("preservation-check", args.target, providers, now);
  // The whole of a fresh id, so two runs' events never share an id.
  const runId = providers.newId();
  const state = await readState(args, providers.rows, now, providers.store);
  const report = reportOf(args, state, stamp);
  report.outcome = state.refusals.length > 0 ? "refused" : state.planned.length === 0 ? "nothing to write" : apply ? "stopped during the write" : "dry run";

  const t = report.totals;
  log(`Preservation check in ${state.federation.slug} on ${args.target}, ${report.location}, ${CHECK_METHOD}, ${report.selection}${apply ? "" : " (dry run)"}`);
  if (!state.federation.enabled) log("  Preservation is not enabled for this federation; the checks are recorded all the same.");
  log(`  ${t.selected} copies, ${mib(t.bytes)} in ${t.files} files of the head versions' states; ${state.skipped.length} left out; ${state.refusals.length} refused`);
  for (const c of report.copies) log(`  ${c.object} at ${c.locator}: v${c.headVersion}, ${c.status} (${c.reason})`);
  for (const f of state.refusals) log(`  refused ${f.ref}: ${f.reason}`);

  const finish = () => {
    providers.writeFile(`${name}.json`, JSON.stringify(report, null, 2) + "\n");
    providers.writeFile(`${name}.md`, markdownOf(report));
    return report;
  };
  if (report.outcome !== "stopped during the write") {
    finish();
    log(`Report: ${name}.json, ${name}.md`);
    return report;
  }

  // The bookmark is read and printed before any object is read.
  const bookmark = providers.bookmark ? await providers.bookmark() : null;
  if (bookmark === null && args.target === "production") {
    finish();
    throw stop("The production database's bookmark could not be read; nothing was checked");
  }
  report.bookmark = bookmark;
  if (bookmark) log(`\nBookmark before the first write: ${bookmark}`);
  finish();
  log(`Report: ${name}.json, ${name}.md (rewritten after each copy)`);

  const resumeFlag = `--not-checked-since ${new Date(now).toISOString()}`;
  let stoppedBy: "interrupted" | "write" | null = null;
  for (let i = 0; i < state.planned.length; i++) {
    // A turn of the event loop, so a Ctrl-C during the last copy's
    // synchronous rclone and wrangler calls has been seen.
    await new Promise((resolve) => setImmediate(resolve));
    if (providers.interrupted?.()) {
      stoppedBy = "interrupted";
      break;
    }
    const c = state.planned[i];
    const entry = report.copies[i];
    log(`\n[${i + 1}/${state.planned.length}] ${c.object} v${c.headVersion} at ${c.locator}`);
    const result = await checkCopy(providers.store, c, args.workers, { sleep: providers.sleep, interrupted: providers.interrupted });
    report.bytesRead += result.bytesRead;
    t.checked++;
    t[result.result]++;
    entry.result = result.result;
    entry.check = result;
    const f = result.files;
    log(`  ${result.result}: inventory ${result.inventory}; ${f.matched} of ${f.expected} content files match; ` +
      `${f.missing} missing, ${f.extra} extra, ${f.differing} differ, ${f.unchecked} unchecked`);
    for (const p of result.first.missing) log(`    missing ${p}`);
    for (const p of result.first.extra) log(`    extra ${p}`);
    for (const p of result.first.differing) log(`    differs ${p}`);
    for (const p of result.problems) log(`    ${p.code} ${p.message}`);
    if (result.retried > 0) log(`    hashed again on its own: ${result.retried} file(s) the hashsum could not read`);
    for (const r of result.incomplete) log(`    incomplete: ${r}`);
    for (const e of result.errorText) log(`    rclone: ${e}`);
    log(`  bytes read so far: ${report.bytesRead} (${mib(report.bytesRead)})`);

    const at = providers.now();
    const eventId = registryId("check-run", c.objectId, c.copyId, at, stamp, runId);
    const sql = statementsOf(state, c, eventId, result, args, stamp, at);
    const sqlText = sql.join("\n") + "\n";
    const sqlFile = `${name}-${String(i + 1).padStart(4, "0")}.sql`;
    try {
      providers.createFile(sqlFile, sqlText);
      await applyCheckedSqlFile(providers, sqlFile, sqlText, sql, log, stop);
    } catch (err) {
      report.problems.push(`the write for ${c.object} at ${c.locator} (${sqlFile}) was refused or failed: ${(err as Error).message}`);
      stoppedBy = "write";
      finish();
      break;
    }
    const back = await providers.rows(
      `SELECT e.id, e.copy_id, e.result, c.head_version_seen FROM preservation_events e JOIN preservation_copies c ON c.id = e.copy_id ` +
        `WHERE e.id = ${escapeSql(eventId)} AND e.kind = 'fixity-check'`,
    );
    const readsBack = back.length === 1 && str(back[0].copy_id) === c.copyId && back[0].result === result.result &&
      (result.result !== "pass" || num(back[0].head_version_seen) === c.headVersion);
    if (!readsBack) {
      report.problems.push(`the event for ${c.object} at ${c.locator} (${eventId}) does not read back as written`);
      stoppedBy = "write";
      finish();
      break;
    }
    entry.eventId = eventId;
    entry.written = true;
    t.written++;
    report.applied = true;
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    if (result.error !== null && providers.interrupted?.()) {
      stoppedBy = "interrupted";
      break;
    }
  }

  if (stoppedBy === "write") report.outcome = "not verified";
  else if (stoppedBy === "interrupted" || t.written < t.selected) {
    report.outcome = "stopped during the write";
    report.resume = resumeFlag;
  } else report.outcome = "verified";
  log(
    report.outcome === "verified"
      ? `\nVerified: ${t.written} checks written and read back; ${t.pass} pass, ${t.fail} fail, ${t.partial} partial.`
      : report.outcome === "not verified"
        ? `\n${report.problems.join("\n")}`
        : `\nStopped after ${t.written} of ${t.selected} copies. Resume with the same command and ${resumeFlag}.`,
  );
  return finish();
}

// @version v0.11.1
