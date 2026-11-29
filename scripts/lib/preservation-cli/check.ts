/**
 * Scripts — checking the fixity of registered copies
 *
 * This module runs `fisqua preservation check plan|apply`: it selects
 * copies of registered bags at one location, works out each one's
 * standing in the fixity ledger (`app/lib/preservation/ledger.ts`), and
 * with `apply` downloads each copy, hashes it on the machine the command
 * runs on, compares it with the bag's manifests, and records one
 * `fixity-check` event per copy. `scripts/fisqua.ts` is a thin shell
 * around `runPreservationCheck`; the store, the reads, the writes, the
 * clock, the bookmark and the interruption are injected, so the tests run
 * it over fixture bags and an in-memory SQLite database
 * (`tests/import/preservation-check.test.ts`).
 *
 *   `preservation check plan|apply --target staging|production
 *    --federation <slug> --actor-email <email>
 *    --location b2:<bucket>|dropbox:<root> [--dropbox-remote <name>]
 *    --method bagit-full|manifest-compare
 *    (--bag <identifier> ... | --prefix <prefix> | --due)
 *    [--not-checked-since <date>] [--workers N] [--confirm-production]`
 *
 * Who acts: as in registration (`./register.ts`, `resolveActor`), a
 * platform admin, an admin of the federation's lead workspace, or a
 * steward of the federation. Each event records that user's id as its
 * `actor` and the email in its detail.
 *
 * The location is `b2:<bucket>` (the federation's preservation bucket
 * when it records one) or `dropbox:<root>`, a folder of the operator's
 * Dropbox reached through the rclone remote their own rclone config
 * defines, `dropbox` unless `--dropbox-remote` names another
 * (`./rclone.ts`). A copy is at the location when its location type is
 * the location's and its locator starts with the bucket or the root and a
 * slash; the store reads it at the locator's remainder.
 *
 * The selection is exactly one of: `--bag`, repeatable, each bag's one
 * present copy at the location (a bag not registered in the federation,
 * or with no such copy or more than one, is refused); `--prefix`, every
 * present copy whose locator continues with that key prefix; `--due`,
 * every present copy at the location that the ledger finds due, overdue
 * or never checked. `--not-checked-since` (an ISO date, or a date and
 * time with its zone) leaves out every copy with a check at or after that
 * time that passed, or that failed having checked every file: run again
 * with the stamp a stopped run prints, it checks only what that run did
 * not finish. A partial check, or a fail whose detail records it
 * incomplete (`complete: false`), does not leave a copy out.
 *
 * `plan` reads the registry and writes the report
 * (`.import/preservation-check_<target>_<stamp>-<suffix>.json` and `.md`):
 * each copy selected, its ledger status, last pass, due date and size
 * (from the bag's registered `Payload-Oxum`). It reads no bag bytes and
 * writes nothing to D1. Reads go through the command line's row reader
 * and are chunked by IN lists of at most 100 values, or paged by id 500
 * rows at a time; the rows of the federation, the acting user and their
 * standing, and every bag and copy are recorded in the plan's read set
 * (`ReadSet` in `./register.ts`). Events are read without being recorded:
 * the ledger is append-only, so no event read can change.
 *
 * `apply` plans, refuses the whole run when anything is refused, reads
 * and prints the database's bookmark (an apply to production stops
 * without one, before any bag is read), and then, bag by bag, in the
 * plan's order:
 *
 *   1. lists the copy and hashes every object of it with
 *      `rclone hashsum sha256 --download`, `--workers` objects at a time
 *      (one by default, at most four; rclone's `--transfers`), and prints
 *      the bytes read so far;
 *   2. compares: the SHA-256 of the copy's `manifest-sha256.txt` with the
 *      bag's registered one, then every payload file against it (missing,
 *      extra, differing). A path the listing showed or the hashsum read is
 *      in the copy, so a file the hashsum read that the listing did not
 *      show is extra too. `bagit-full` also compares the copy's
 *      `tagmanifest-sha256.txt` with the registered one, every tag file
 *      against it, and `Payload-Oxum` in `bag-info.txt` with the listing of
 *      `data/`. `manifest-compare` is the payload against the manifest
 *      only, the method for a Dropbox copy, whose own hash is not SHA-256;
 *   3. writes one event, `fixity-check`, `origin` run, with `method`,
 *      `result` and the counts and the first five paths of each kind of
 *      difference in its detail: `fail` when any file is missing, extra or
 *      differs (or a manifest differs from the registered one, or the Oxum
 *      disagrees), whether or not every file was checked; otherwise
 *      `partial` when the check is incomplete; otherwise `pass`. A check is
 *      incomplete when the hashsum stopped part way (with what it hashed
 *      before it stopped), when a listing or a tag file cannot be read
 *      (the check ends there, with the error; rclone output that does not
 *      parse is such a read), when any object of the listing was not
 *      hashed, whatever names it (a payload file, `bagit.txt`, a second tag
 *      manifest such as `tagmanifest-sha512.txt`, a file under
 *      `metadata/`), or when a path, named in a manifest or only listed,
 *      holds a line break, which rclone's
 *      one-path-per-line output cannot carry ("a path in the bag contains
 *      a line break; this command cannot verify it"). The detail records
 *      `complete` and the reasons in `incomplete`. Every bag the apply
 *      starts ends with an event;
 *   4. as its own SQL file (`...-NNNN.sql`), checked on disk against the
 *      SQL planned and applied as one unit, opening with one guard
 *      (`readSetGuard`) for each row of the read set the write depends
 *      on: the federation, the acting user and the rows of their standing,
 *      the bag and the copy. A copy or bag changed since the plan refuses
 *      that write; nothing of it is written;
 *   5. reads the event back by its id.
 *
 * Each bag's event is written as soon as that bag is checked, so a run
 * stopped part way keeps every result it wrote. The run stops before the
 * next bag when it is interrupted (Ctrl-C in the shell), and at the first
 * write that is refused or does not read back. The report is rewritten
 * after each bag. The outcome is "verified" when every copy selected was
 * written and read back; "stopped during the write" when interrupted,
 * with the `--not-checked-since` to resume with; "not verified" when a
 * write was refused or did not read back. The exit code is 0 only for a
 * dry run, a run with nothing to check, or a verified run in which every
 * check passed.
 *
 * An event's id is derived from the bag, the copy, the time of the check,
 * the run's stamp and a fresh random id of the run, so no two runs write
 * the same id.
 *
 * @version v0.10.0
 */

import { parseManifest, parseBagInfo } from "./bag";
import type { BagObject, BagStore } from "./rclone";
import { DEFAULT_DROPBOX_REMOTE } from "./rclone";
import {
  PreservationStop,
  ReadSet,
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
import { createHash } from "node:crypto";
import { copyStatus, type CopyState, type LedgerCopy, type LedgerEvent } from "../../../app/lib/preservation/ledger";
import { readPreservationPolicy, type PreservationPolicy } from "../../../app/lib/preservation/policy";

const stop = (message: string) => new PreservationStop(message);

// ---------------------------------------------------------------------------
// The arguments
// ---------------------------------------------------------------------------

export type CheckLocation = { type: "b2"; bucket: string } | { type: "dropbox"; root: string; remote: string };
export type CheckMethod = "bagit-full" | "manifest-compare";
export type Selection = { kind: "bags"; identifiers: string[] } | { kind: "prefix"; prefix: string } | { kind: "due" };

export interface CheckArgs {
  command: "plan" | "apply";
  target: Target;
  federation: string;
  actorEmail: string;
  location: CheckLocation;
  method: CheckMethod;
  selection: Selection;
  notCheckedSince: number | null;
  workers: number;
  confirmProduction: boolean;
}

export const MAX_WORKERS = 4;
const METHODS: readonly CheckMethod[] = ["bagit-full", "manifest-compare"];
const BUCKET = /^[A-Za-z0-9][A-Za-z0-9-]{4,48}[A-Za-z0-9]$/;
const REMOTE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

const USAGE =
  "Usage: fisqua preservation check plan|apply --target staging|production --federation <slug> --actor-email <email> " +
  "--location b2:<bucket>|dropbox:<root> [--dropbox-remote <name>] --method bagit-full|manifest-compare " +
  "(--bag <identifier> ... | --prefix <prefix> | --due) [--not-checked-since <date>] [--workers N] [--confirm-production]";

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
  let method: string | null = null;
  const bags: string[] = [];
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
    else if (a === "--method") method = value();
    else if (a === "--bag") bags.push(value());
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
  if (!method || !(METHODS as readonly string[]).includes(method)) throw stop(`--method is ${METHODS.join(" or ")}`);
  if (remote !== null && location.type !== "dropbox") throw stop("--dropbox-remote is for a dropbox: location only");
  if (remote !== null && !REMOTE.test(remote)) throw stop(`--dropbox-remote ${JSON.stringify(remote)} is not an rclone remote name`);
  const given = [bags.length > 0, prefix !== null, due].filter(Boolean).length;
  if (given === 0) throw stop("Name the copies to check with --bag, --prefix or --due (--bag is repeatable)");
  if (given > 1) throw stop("Give only one of --bag, --prefix and --due");
  let selection: Selection;
  if (bags.length > 0) selection = { kind: "bags", identifiers: [...new Set(bags)] };
  else if (prefix !== null) {
    const p = prefix.replace(/^\/+/, "");
    selection = { kind: "prefix", prefix: p === "" || p.endsWith("/") ? p : `${p}/` };
  } else selection = { kind: "due" };
  return {
    command, target, federation, actorEmail, method: method as CheckMethod, selection, notCheckedSince: since, workers, confirmProduction,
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
const PAGE = 500;
const ACTOR_TABLES = new Set(["federations", "users", "tenants", "federation_memberships"]);

export interface PlannedCheck {
  identifier: string;
  bagId: string;
  copyId: string;
  locator: string;
  /** The copy's folder in the store, the locator after the bucket or root. */
  key: string;
  role: string;
  status: CopyState;
  reason: string;
  lastPass: number | null;
  dueAt: number | null;
  bytes: number | null;
  files: number | null;
  manifestSha256: string | null;
  tagmanifestSha256: string | null;
}

interface CheckState {
  federation: Federation;
  actor: PreservationActor;
  policy: PreservationPolicy;
  readSet: ReadSetEntry[];
  planned: PlannedCheck[];
  skipped: Array<{ identifier: string; locator: string; reason: string }>;
  refusals: Refusal[];
}

const oxumOf = (v: unknown): { bytes: number; files: number } | null => {
  const m = /^(\d+)\.(\d+)$/.exec(String(v ?? ""));
  return m ? { bytes: Number(m[1]), files: Number(m[2]) } : null;
};

async function readState(args: CheckArgs, rows: RowReader, now: number): Promise<CheckState> {
  const set = new ReadSet();
  const read = recording(rows, set);
  const fed = (await read("federations")(
    "SELECT id, slug, lead_tenant_id, preservation_enabled, preservation_bucket, preservation_policy FROM federations " +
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

  const BAG_COLUMNS = "id, federation_id, bag_identifier, manifest_sha256, tagmanifest_sha256, payload_oxum, state";
  const COPY_COLUMNS = "id, bag_id, location_type, locator, role, state";
  let bags: Row[];
  let copies: Row[];
  const refusals: Refusal[] = [];
  if (args.selection.kind === "bags") {
    bags = await readIn(read("preservation_bags"), args.selection.identifiers, (list) =>
      `SELECT ${BAG_COLUMNS} FROM preservation_bags WHERE federation_id = ${fid} AND bag_identifier IN (${list})`);
    copies = await readIn(read("preservation_copies"), bags.map((b) => String(b.id)), (list) =>
      `SELECT ${COPY_COLUMNS} FROM preservation_copies WHERE bag_id IN (${list})`);
  } else {
    // Every copy at the location, in pages by id; then their bags.
    const start = escapeSql(args.selection.kind === "prefix" ? `${root}${args.selection.prefix}` : root);
    copies = [];
    let after = "";
    for (;;) {
      const page = await read("preservation_copies")(
        `SELECT ${COPY_COLUMNS} FROM preservation_copies WHERE location_type = ${type} ` +
          `AND substr(locator, 1, length(${start})) = ${start} ` +
          `AND bag_id IN (SELECT id FROM preservation_bags WHERE federation_id = ${fid}) ` +
          `AND id > ${escapeSql(after)} ORDER BY id LIMIT ${PAGE}`,
      );
      copies.push(...page);
      if (page.length < PAGE) break;
      after = String(page[page.length - 1].id);
    }
    bags = await readIn(read("preservation_bags"), copies.map((c) => String(c.bag_id)), (list) =>
      `SELECT ${BAG_COLUMNS} FROM preservation_bags WHERE federation_id = ${fid} AND id IN (${list})`);
  }
  const bagById = new Map(bags.map((b) => [String(b.id), b]));
  const atLocation = copies.filter((c) => c.location_type === args.location.type && String(c.locator).startsWith(root));

  // The ledger's checks of those copies; append-only, so not in the read set.
  const events = await readIn(rows, atLocation.map((c) => String(c.id)), (list) =>
    "SELECT id, copy_id, kind, result, method, origin, occurred_at, recorded_at, json_extract(detail, '$.complete') AS detail_complete " +
      "FROM preservation_events " +
      `WHERE federation_id = ${fid} AND kind = 'fixity-check' AND copy_id IN (${list})`);
  const eventsByCopy = new Map<string, LedgerEvent[]>();
  // The checks whose detail records them incomplete (`complete` false); an imported check records none.
  const incompleteChecks = new Set(events.filter((e) => e.detail_complete === 0 || e.detail_complete === false).map((e) => String(e.id)));
  for (const e of events) {
    const copyId = String(e.copy_id);
    eventsByCopy.set(copyId, [...(eventsByCopy.get(copyId) ?? []), {
      id: String(e.id), copyId, kind: String(e.kind), result: str(e.result), method: str(e.method), origin: String(e.origin),
      occurredAt: Number(e.occurred_at), recordedAt: Number(e.recorded_at),
    }]);
  }

  const planned: PlannedCheck[] = [];
  const skipped: CheckState["skipped"] = [];
  const consider = (copy: Row, bag: Row) => {
    const identifier = String(bag.bag_identifier);
    const locator = String(copy.locator);
    if (copy.state !== "present") {
      skipped.push({ identifier, locator, reason: `the copy is ${String(copy.state)}` });
      return;
    }
    const ledgerCopy: LedgerCopy = {
      id: String(copy.id), bagId: String(bag.id), locationType: copy.location_type as LedgerCopy["locationType"],
      role: copy.role as LedgerCopy["role"], state: "present",
    };
    const copyEvents = eventsByCopy.get(ledgerCopy.id) ?? [];
    const status = copyStatus(ledgerCopy, copyEvents, policy, now);
    if (args.selection.kind === "due" && status.state === "ok") return;
    if (args.notCheckedSince !== null) {
      const since = args.notCheckedSince;
      // A pass, or a fail that checked every file; a partial check, or a fail that stopped part way, is checked again.
      const recent = copyEvents.find((e) =>
        e.occurredAt >= since && (e.result === "pass" || (e.result === "fail" && !incompleteChecks.has(e.id))));
      if (recent) {
        skipped.push({ identifier, locator, reason: `checked on ${new Date(recent.occurredAt).toISOString()}, a ${recent.result}` });
        return;
      }
    }
    const oxum = oxumOf(bag.payload_oxum);
    planned.push({
      identifier, bagId: String(bag.id), copyId: ledgerCopy.id, locator, key: locator.slice(root.length),
      role: String(copy.role), status: status.state, reason: status.reason, lastPass: status.lastPass, dueAt: status.dueAt,
      bytes: oxum?.bytes ?? null, files: oxum?.files ?? null,
      manifestSha256: str(bag.manifest_sha256), tagmanifestSha256: str(bag.tagmanifest_sha256),
    });
  };

  if (args.selection.kind === "bags") {
    const byIdentifier = new Map(bags.map((b) => [String(b.bag_identifier), b]));
    for (const identifier of args.selection.identifiers) {
      const bag = byIdentifier.get(identifier);
      if (!bag) {
        refusals.push({ ref: identifier, reason: `${identifier} is not registered in ${federation.slug}` });
        continue;
      }
      const here = atLocation.filter((c) => String(c.bag_id) === String(bag.id));
      if (here.length === 0) refusals.push({ ref: identifier, reason: `${identifier} has no copy at ${locationName(args.location)}` });
      else if (here.length > 1) refusals.push({ ref: identifier, reason: `${identifier} has ${here.length} copies at ${locationName(args.location)}` });
      else if (here[0].state !== "present") refusals.push({ ref: identifier, reason: `the copy of ${identifier} at ${String(here[0].locator)} is ${String(here[0].state)}` });
      else consider(here[0], bag);
    }
  } else {
    for (const copy of atLocation) {
      const bag = bagById.get(String(copy.bag_id));
      if (bag) consider(copy, bag);
    }
  }
  const order = (a: { identifier: string; locator: string }, b: { identifier: string; locator: string }) =>
    a.identifier !== b.identifier ? (a.identifier < b.identifier ? -1 : 1) : a.locator < b.locator ? -1 : a.locator > b.locator ? 1 : 0;
  planned.sort(order);
  skipped.sort(order);
  return { federation, actor, policy, readSet: set.entries(), planned, skipped, refusals };
}

// ---------------------------------------------------------------------------
// The check of one copy
// ---------------------------------------------------------------------------

export type CheckResult = "pass" | "fail" | "partial";

export interface FileCounts {
  expected: number;
  checked: number;
  matched: number;
  missing: number;
  extra: number;
  differing: number;
  unchecked: number;
}

const noCounts = (): FileCounts => ({ expected: 0, checked: 0, matched: 0, missing: 0, extra: 0, differing: 0, unchecked: 0 });

export interface CopyCheck {
  result: CheckResult;
  /** The payload files `manifest-sha256.txt` names, and what the check found of them. */
  files: FileCounts;
  /** The tag files `tagmanifest-sha256.txt` names, for `bagit-full`; null otherwise. */
  tagFiles: FileCounts | null;
  first: { missing: string[]; extra: string[]; differing: string[] };
  manifest: "matches the registry" | "differs from the registry" | "missing" | "not registered" | "not read";
  tagmanifest: "matches the registry" | "differs from the registry" | "missing" | "not registered" | "not read" | null;
  payloadOxum: { stated: string | null; listed: string } | null;
  bytesRead: number;
  /** False when a file the manifests name could not be checked; `incomplete` says why. */
  complete: boolean;
  incomplete: string[];
  /** The error of the hashsum or of the read that stopped the check, or null. */
  interrupted: string | null;
  problems: string[];
}

const FIRST = 5;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const isTagManifest = (p: string) => /^tagmanifest-[a-z0-9]+\.txt$/.test(p);
/** rclone prints one path per line, so a path holding a line break cannot be matched to its hash. */
export const LINE_BREAK_REASON = "a path in the bag contains a line break; this command cannot verify it";
const isFault = (err: unknown) =>
  err instanceof TypeError || err instanceof RangeError || err instanceof ReferenceError || err instanceof SyntaxError;

/** Lists, hashes and compares one copy; see the module header. A read that fails ends the check as incomplete, never as an error. */
export async function checkCopy(store: BagStore, planned: PlannedCheck, method: CheckMethod, transfers: number): Promise<CopyCheck> {
  const files = noCounts();
  let tagFiles: FileCounts | null = null;
  const missing: string[] = [];
  const extra: string[] = [];
  const differing: string[] = [];
  const problems: string[] = [];
  const incomplete: string[] = [];
  let manifest: CopyCheck["manifest"] = "not read";
  let tagmanifest: CopyCheck["tagmanifest"] = method === "bagit-full" ? "not read" : null;
  let payloadOxum: CopyCheck["payloadOxum"] = null;
  let bytesRead = 0;
  let interrupted: string | null = null;
  let hashsumComplete = false;
  let lineBreaks = 0;
  let listedPaths: string[] = [];
  let hashedPaths = new Set<string>();

  try {
    const listing = await store.listObjects(planned.key);
    const sizes = new Map(listing.map((o) => [o.path, o.size]));
    const hashsum = await store.hashsum(planned.key, { transfers });
    const hashes = hashsum.hashes;
    hashsumComplete = hashsum.complete;
    listedPaths = listing.map((o) => o.path);
    hashedPaths = new Set(hashes.keys());
    bytesRead = [...hashes.keys()].reduce((n, p) => n + (sizes.get(p) ?? 0), 0);
    if (!hashsum.complete) {
      interrupted = hashsum.error ?? "the hashsum stopped before it finished";
      incomplete.push(`the hashsum stopped before it finished: ${interrupted}`);
    }
    // Every path the listing showed or the hashsum read is in the copy.
    const observed = new Set<string>([...sizes.keys(), ...hashes.keys()]);

    const text = async (p: string): Promise<{ bytes: Uint8Array; text: string } | null> => {
      if (!observed.has(p)) return null;
      const bytes = await store.cat(`${planned.key}${p}`);
      return { bytes, text: Buffer.from(bytes).toString("utf8") };
    };
    const against = (registered: string | null, file: { bytes: Uint8Array } | null) =>
      file === null ? "missing" as const : registered === null ? "not registered" as const
        : sha256(file.bytes) === registered ? "matches the registry" as const : "differs from the registry" as const;
    /** Compares the files a manifest names with the hashes, and counts them. */
    const compare = (entries: Map<string, string>, counts: FileCounts) => {
      for (const [p, want] of entries) {
        counts.expected++;
        if (/[\r\n]/.test(p)) {
          counts.unchecked++;
          lineBreaks++;
        } else if (!observed.has(p)) {
          missing.push(p);
          counts.missing++;
        } else if (!hashes.has(p)) counts.unchecked++;
        else if (hashes.get(p) !== want) {
          differing.push(p);
          counts.differing++;
          counts.checked++;
        } else {
          counts.matched++;
          counts.checked++;
        }
      }
    };

    const manifestFile = await text("manifest-sha256.txt");
    manifest = against(planned.manifestSha256, manifestFile);
    if (manifest === "missing") missing.push("manifest-sha256.txt");
    if (manifest === "differs from the registry") problems.push("manifest-sha256.txt differs from the registered one");
    if (manifestFile) {
      const { entries, errors } = parseManifest(manifestFile.text, "manifest-sha256.txt");
      problems.push(...errors);
      compare(entries, files);
      for (const p of [...observed].sort()) {
        if (p.startsWith("data/") && !entries.has(p)) {
          extra.push(p);
          files.extra++;
        }
      }
    }

    if (method === "bagit-full") {
      const tagFile = await text("tagmanifest-sha256.txt");
      tagmanifest = against(planned.tagmanifestSha256, tagFile);
      if (tagmanifest === "missing") missing.push("tagmanifest-sha256.txt");
      if (tagmanifest === "differs from the registry") problems.push("tagmanifest-sha256.txt differs from the registered one");
      if (tagFile) {
        const { entries, errors } = parseManifest(tagFile.text, "tagmanifest-sha256.txt");
        problems.push(...errors);
        tagFiles = noCounts();
        compare(entries, tagFiles);
        for (const p of [...observed].sort()) {
          if (!p.startsWith("data/") && !isTagManifest(p) && !entries.has(p)) {
            extra.push(p);
            tagFiles.extra++;
          }
        }
      }
      const payload = listing.filter((o) => o.path.startsWith("data/"));
      const listed = `${payload.reduce((n, o) => n + o.size, 0)}.${payload.length}`;
      const info = await text("bag-info.txt");
      const stated = info ? parseBagInfo(info.text)["Payload-Oxum"] : undefined;
      payloadOxum = { stated: typeof stated === "string" ? stated : null, listed };
      if (payloadOxum.stated !== listed) problems.push(`Payload-Oxum ${payloadOxum.stated ?? "(none)"} disagrees with the listing of data/, ${listed}`);
    }
  } catch (err) {
    if (isFault(err)) throw err;
    interrupted = (err as Error).message;
    incomplete.push(`a read of the copy failed: ${interrupted}`);
  }

  // A path with a line break, named in a manifest or only listed, cannot be matched to rclone's output.
  if (lineBreaks > 0 || listedPaths.some((p) => /[\r\n]/.test(p))) incomplete.push(LINE_BREAK_REASON);
  // A pass needs every listed object hashed, whatever names it: a payload file, a
  // tag file, a second tag manifest. A listed path with a line break is reported above.
  if (hashsumComplete && interrupted === null) {
    const unhashed = listedPaths.filter((p) => !hashedPaths.has(p) && !/[\r\n]/.test(p));
    if (unhashed.length > 0) {
      incomplete.push(`${unhashed.length} listed ${unhashed.length === 1 ? "object was" : "objects were"} not hashed, the first ${unhashed[0]}`);
    }
  }
  const complete = incomplete.length === 0;
  // A difference found is a difference, complete or not.
  const failed = missing.length > 0 || extra.length > 0 || differing.length > 0 || problems.length > 0;
  return {
    result: failed ? "fail" : complete ? "pass" : "partial",
    files,
    tagFiles,
    first: { missing: missing.slice(0, FIRST), extra: extra.slice(0, FIRST), differing: differing.slice(0, FIRST) },
    manifest,
    tagmanifest,
    payloadOxum,
    bytesRead,
    complete,
    incomplete,
    interrupted,
    problems: problems.slice(0, FIRST),
  };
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
  method: CheckMethod;
  selection: string;
  notCheckedSince: string | null;
  workers: number;
  applied: boolean;
  outcome: Outcome;
  problems: string[];
  bookmark: string | null;
  /** The bytes hashed so far, as the listings give their sizes. */
  bytesRead: number;
  /** The flag that resumes a stopped run, or null. */
  resume: string | null;
  totals: { selected: number; bytes: number; files: number; checked: number; pass: number; fail: number; partial: number; written: number };
  refusals: Refusal[];
  readSet: ReadSetEntry[];
  copies: Array<{
    identifier: string; bagId: string; copyId: string; locator: string; role: string; status: CopyState; reason: string;
    lastPass: string | null; dueAt: string | null; bytes: number | null; files: number | null;
    result: CheckResult | null; eventId: string | null; written: boolean; check: CopyCheck | null;
  }>;
  skipped: Array<{ identifier: string; locator: string; reason: string }>;
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

function reportOf(args: CheckArgs, state: CheckState, stamp: string): CheckReport {
  const sel = args.selection;
  return {
    stamp,
    target: args.target,
    federation: { id: state.federation.id, slug: state.federation.slug, preservationEnabled: state.federation.enabled },
    actor: { id: state.actor.id, email: state.actor.email, basis: state.actor.basis },
    location: locationName(args.location),
    method: args.method,
    selection: sel.kind === "bags" ? `--bag ${sel.identifiers.join(" --bag ")}` : sel.kind === "prefix" ? `--prefix ${sel.prefix}` : "--due",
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
      identifier: c.identifier, bagId: c.bagId, copyId: c.copyId, locator: c.locator, role: c.role, status: c.status, reason: c.reason,
      lastPass: iso(c.lastPass), dueAt: iso(c.dueAt), bytes: c.bytes, files: c.files, result: null, eventId: null, written: false, check: null,
    })),
    skipped: state.skipped,
  };
}

const mib = (bytes: number) => `${(bytes / 1_048_576).toFixed(1)} MiB`;

function markdownOf(r: CheckReport): string {
  const cell = (v: unknown) => String(v ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const t = r.totals;
  const outcome: Record<Outcome, string> = {
    verified: "**Verified: every copy selected was checked, and its event reads back.**",
    "not verified": `**Not verified.** ${r.problems.join(" ")}`,
    refused: `**Refused: ${r.refusals.length} refusals. Nothing was checked or written.**`,
    "dry run": "**Dry run: no bag was read and nothing was written.**",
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
    `| Copies selected | ${t.selected} (${mib(t.bytes)} in ${t.files} payload files) |`,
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
    "| Bag | Locator | Status | Last pass | Due | Bytes | Result | Differences |",
    "|---|---|---|---|---|---|---|---|",
    ...r.copies.map((c) => {
      const d = c.check;
      const diff = d
        ? [...d.first.missing.map((p) => `missing ${p}`), ...d.first.extra.map((p) => `extra ${p}`), ...d.first.differing.map((p) => `differs ${p}`),
          ...d.problems, ...d.incomplete.map((r) => `incomplete: ${r}`)].join("; ")
        : "";
      return `| ${c.identifier} | ${cell(c.locator)} | ${c.status} | ${c.lastPass?.slice(0, 10) ?? ""} | ${c.dueAt?.slice(0, 10) ?? ""} | ` +
        `${c.bytes ?? ""} | ${c.result ?? ""}${c.result && !c.written ? " (not written)" : ""} | ${cell(diff)} |`;
    }),
    "",
    "## Copies left out",
    "",
    ...(r.skipped.length === 0 ? ["None."] : r.skipped.map((s) => `- ${s.identifier} (${cell(s.locator)}): ${cell(s.reason)}`)),
  ].join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

export interface CheckProviders extends RunProviders {
  store: BagStore;
  /** The target database's current bookmark, or null when it cannot be read. */
  bookmark?: () => Promise<string | null> | string | null;
  /** True once the operator has asked the run to stop; read before each bag. */
  interrupted?: () => boolean;
}

/** 0 for a dry run, nothing to check, or a verified run in which every check passed; 1 otherwise. */
export function exitCodeOf(report: CheckReport): number {
  if (report.outcome === "dry run") return report.refusals.length === 0 ? 0 : 1;
  if (report.outcome === "nothing to write") return 0;
  return report.outcome === "verified" && report.totals.fail === 0 && report.totals.partial === 0 ? 0 : 1;
}

/** The SQL that writes one check: the guards of the rows the write depends on, then the event. */
function statementsOf(state: CheckState, c: PlannedCheck, eventId: string, result: CopyCheck, args: CheckArgs, stamp: string, at: number): string[] {
  const v = escapeSql;
  const guards = state.readSet
    .filter((e) => ACTOR_TABLES.has(e.table) || (e.table === "preservation_bags" && e.id === c.bagId) || (e.table === "preservation_copies" && e.id === c.copyId))
    .map(readSetGuard);
  const detail = {
    run: stamp, actorEmail: state.actor.email, location: locationName(args.location), locator: c.locator, method: args.method,
    files: result.files, tagFiles: result.tagFiles, first: result.first, manifest: result.manifest, tagmanifest: result.tagmanifest, payloadOxum: result.payloadOxum,
    problems: result.problems, bytesRead: result.bytesRead, complete: result.complete, incomplete: result.incomplete,
    interrupted: result.interrupted,
  };
  return [
    ...guards,
    "INSERT INTO preservation_events (id, federation_id, bag_id, copy_id, kind, result, method, origin, source, detail, actor, occurred_at, recorded_at) VALUES " +
      `(${v(eventId)}, ${v(state.federation.id)}, ${v(c.bagId)}, ${v(c.copyId)}, 'fixity-check', ${v(result.result)}, ${v(args.method)}, 'run', NULL, ` +
      `${v(JSON.stringify(detail))}, ${v(state.actor.id)}, ${at}, ${at});`,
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
  const state = await readState(args, providers.rows, now);
  const report = reportOf(args, state, stamp);
  report.outcome = state.refusals.length > 0 ? "refused" : state.planned.length === 0 ? "nothing to write" : apply ? "stopped during the write" : "dry run";

  const t = report.totals;
  log(`Preservation check in ${state.federation.slug} on ${args.target}, ${report.location}, ${args.method}, ${report.selection}${apply ? "" : " (dry run)"}`);
  if (!state.federation.enabled) log("  Preservation is not enabled for this federation; the checks are recorded all the same.");
  log(`  ${t.selected} copies, ${mib(t.bytes)} in ${t.files} payload files; ${state.skipped.length} left out; ${state.refusals.length} refused`);
  for (const c of report.copies) log(`  ${c.identifier} at ${c.locator}: ${c.status}, ${c.bytes ?? "?"} bytes (${c.reason})`);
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

  // The bookmark is read and printed before any bag is read.
  const bookmark = providers.bookmark ? await providers.bookmark() : null;
  if (bookmark === null && args.target === "production") {
    finish();
    throw stop("The production database's bookmark could not be read; nothing was checked");
  }
  report.bookmark = bookmark;
  if (bookmark) log(`\nBookmark before the first write: ${bookmark}`);
  finish();
  log(`Report: ${name}.json, ${name}.md (rewritten after each bag)`);

  const resumeFlag = `--not-checked-since ${new Date(now).toISOString()}`;
  let stoppedBy: "interrupted" | "write" | null = null;
  for (let i = 0; i < state.planned.length; i++) {
    // A turn of the event loop, so a Ctrl-C during the last bag's
    // synchronous rclone and wrangler calls has been seen.
    await new Promise((resolve) => setImmediate(resolve));
    if (providers.interrupted?.()) {
      stoppedBy = "interrupted";
      break;
    }
    const c = state.planned[i];
    const entry = report.copies[i];
    log(`\n[${i + 1}/${state.planned.length}] ${c.identifier} at ${c.locator}`);
    const result = await checkCopy(providers.store, c, args.method, args.workers);
    report.bytesRead += result.bytesRead;
    t.checked++;
    t[result.result]++;
    entry.result = result.result;
    entry.check = result;
    const f = result.files;
    log(`  ${result.result}: ${f.matched} of ${f.expected} payload files match; ${f.missing} missing, ${f.extra} extra, ${f.differing} differ, ${f.unchecked} unchecked`);
    if (result.tagFiles) log(`  tag files: ${result.tagFiles.matched} of ${result.tagFiles.expected} match`);
    for (const p of result.first.missing) log(`    missing ${p}`);
    for (const p of result.first.extra) log(`    extra ${p}`);
    for (const p of result.first.differing) log(`    differs ${p}`);
    for (const p of result.problems) log(`    ${p}`);
    for (const r of result.incomplete) log(`    incomplete: ${r}`);
    log(`  bytes read so far: ${report.bytesRead} (${mib(report.bytesRead)})`);

    const at = providers.now();
    const eventId = registryId("check-run", c.bagId, c.copyId, at, stamp, runId);
    const sql = statementsOf(state, c, eventId, result, args, stamp, at);
    const sqlText = sql.join("\n") + "\n";
    const sqlFile = `${name}-${String(i + 1).padStart(4, "0")}.sql`;
    try {
      providers.createFile(sqlFile, sqlText);
      await applyCheckedSqlFile(providers, sqlFile, sqlText, sql, log, stop);
    } catch (err) {
      report.problems.push(`the write for ${c.identifier} (${sqlFile}) was refused or failed: ${(err as Error).message}`);
      stoppedBy = "write";
      finish();
      break;
    }
    const back = await providers.rows(
      `SELECT id, copy_id, result FROM preservation_events WHERE id = ${escapeSql(eventId)} AND kind = 'fixity-check'`,
    );
    if (back.length !== 1 || str(back[0].copy_id) !== c.copyId || back[0].result !== result.result) {
      report.problems.push(`the event for ${c.identifier} (${eventId}) does not read back as written`);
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
    if (result.interrupted && providers.interrupted?.()) {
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

// @version v0.10.0
