#!/usr/bin/env npx tsx
/**
 * Federation Preservation — Set a Federation's Preservation Destination
 *
 * This script sets the preservation columns of a federation's row
 * (migration 0130): whether preservation is on for the federation
 * (`preservation_enabled`), and where its bags go, as names and
 * addresses only: the canonical bucket (`preservation_bucket`) and its
 * https S3 endpoint (`preservation_endpoint`), the second-copy location
 * type (`preservation_second_copy_type`: dropbox, b2, nas or other) and
 * its root folder (`preservation_second_copy_root`), and the prefix of
 * the runner secrets that hold the keys for both
 * (`preservation_secret_prefix`). Keys never pass through it: a value
 * that looks like a key or secret is refused before anything is read,
 * and is not printed. The keys themselves are runner secrets, set
 * outside Fisqua.
 *
 * Each flag sets one column; a column without a flag keeps its value.
 * `--enable` and `--disable` turn preservation on and off. Turning it
 * on needs a bucket, an endpoint and a secret prefix, recorded or given
 * in the same run; a second-copy type needs its root, and a root its
 * type. The root is a relative path under the second copy's remote
 * (`Archivos Comunes/Imagenes/Preservación`), stored as given: a
 * leading or trailing slash, an empty, `.` or `..` segment and a
 * backslash are refused, never stripped. A bucket or secret prefix another federation records is
 * refused, and so is a secret prefix whose runner secret names the spec
 * validation rejects (`preservationSecretPrefixProblem` in
 * `app/lib/pipeline/run-spec.ts`): one the runner keeps for itself, such
 * as `GITHUB_ARCHIVE`, or one too long.
 *
 * A Dropbox root inside a team folder lies outside the personal space
 * of the account whose token the runner holds; rclone reaches it only
 * through the team's root namespace. `--dropbox-root-namespace <id>`
 * records that namespace's id (`preservation_second_copy_root_namespace`,
 * migration 0144), 1 to 20 digits, and `--clear-dropbox-root-namespace`
 * clears it, so the root is read in the personal space again. A
 * namespace is refused unless the second copy's type, recorded or given
 * in the same run, is dropbox, and a change of type away from dropbox
 * needs the namespace cleared in the same run. A Dropbox copy records
 * its locator and its namespace (migration 0146), and intake copies each
 * later version onto the one before at the same destination, so a new
 * root or namespace has to receive every version of every object again,
 * from v1. Neither the namespace nor the second copy's root is therefore
 * set, changed or cleared while the federation has any Dropbox copy
 * registered (in any state). Neither they nor the second copy's type
 * are changed while a preservation run of the federation is open (its callback token neither revoked nor
 * expired), whatever its status: a full run, a rerun of one whose second
 * copy failed, or a copy-only retry may still report a Dropbox copy
 * written under the root and namespace it started with. The write is
 * guarded on there being neither.
 *
 * The copy policy (`preservation_policy`, read by
 * `app/lib/preservation/policy.ts`) is set with `--min-copies <n>` (the
 * copies an object must have), `--min-location-types <n>` (at how many
 * kinds of location) and `--policy-file <json>`, a JSON object of policy
 * fields such as `cadenceDays` and `locationCadenceDays`. The flags win
 * over the file. The fields given are merged over the stored policy, or
 * the default when none is stored (the two cadence maps key by key), so
 * setting only `--min-copies` keeps the rest, and the whole result must
 * pass `PreservationPolicySchema`. The fields are checked against the
 * default before anything is read, and against the stored policy before
 * anything is written; a refusal names each field and its problem, never
 * a value, and a file holding a value that looks like a key or secret is
 * refused unprinted.
 *
 * A dry run is the default: it reads the federation and prints each
 * column it would change, old value and new, each policy field on a line
 * of its own (`preservation_policy.minCopies: 3 -> 2`), and writes
 * nothing. `--apply` writes the changed columns, the whole policy among
 * them, in one UPDATE guarded on every preservation column it read, the
 * policy included, and stops if any of them changed in between. `--apply`
 * against production also needs `--confirm-production`.
 *
 * Credentials: wrangler's own login, for D1.
 *
 * Usage:
 *   npx tsx scripts/commands/set-federation-preservation.ts --federation neogranadina --target staging \
 *     --bucket <bucket> --endpoint <https S3 endpoint> --second-copy-type dropbox \
 *     --second-copy-root "<folder>" --secret-prefix <PREFIX> --enable
 *   npx tsx scripts/commands/set-federation-preservation.ts --federation neogranadina --target staging \
 *     --dropbox-root-namespace <digits> | --clear-dropbox-root-namespace [--apply]
 *   npx tsx scripts/commands/set-federation-preservation.ts --federation neogranadina --target production \
 *     --disable --apply --confirm-production
 *   npx tsx scripts/commands/set-federation-preservation.ts --federation neogranadina --target staging \
 *     --min-copies 2 --min-location-types 2 [--policy-file <cadences.json>] [--apply]
 *
 * `--target` picks the database: `staging` (`--env staging`) or
 * `production`.
 *
 * @version v0.12.0
 */

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { escapeSql } from "../lib/sql";
import {
  BUCKET_PATTERN,
  execCommand,
  ProvisionStop,
  SECRET_PREFIX_PATTERN,
  type Target,
} from "../lib/tenant-storage";
import { wranglerRows } from "../lib/capture-registration";
import { preservationSecretPrefixProblem } from "../../app/lib/pipeline/run-spec";
import { DROPBOX_ROOT_NAMESPACE_PATTERN, PRESERVATION_SECOND_COPY_TYPES } from "../../app/db/schema";
import {
  DEFAULT_PRESERVATION_POLICY,
  PreservationPolicySchema,
  readPreservationPolicy,
  type PreservationPolicy,
} from "../../app/lib/preservation/policy";

/** The destination columns, by the flag that sets each. */
const VALUE_FLAGS = {
  "--bucket": "preservation_bucket",
  "--endpoint": "preservation_endpoint",
  "--second-copy-type": "preservation_second_copy_type",
  "--second-copy-root": "preservation_second_copy_root",
  "--dropbox-root-namespace": "preservation_second_copy_root_namespace",
  "--secret-prefix": "preservation_secret_prefix",
} as const;

export type DestinationColumn = (typeof VALUE_FLAGS)[keyof typeof VALUE_FLAGS];
type Column = DestinationColumn | "preservation_enabled" | "preservation_policy";

const DESTINATION_COLUMNS = Object.values(VALUE_FLAGS) as DestinationColumn[];
const COLUMNS: Column[] = ["preservation_enabled", ...DESTINATION_COLUMNS];
/** What turning preservation on needs. */
const REQUIRED_TO_ENABLE: DestinationColumn[] = ["preservation_bucket", "preservation_endpoint", "preservation_secret_prefix"];
/** The columns no two federations may share. */
const UNIQUE_COLUMNS: DestinationColumn[] = ["preservation_bucket", "preservation_secret_prefix"];

export interface SetPreservationOptions {
  federation: string;
  target: Exclude<Target, "local">;
  apply: boolean;
  confirmProduction: boolean;
  /** true for --enable, false for --disable, null for neither. */
  enabled: boolean | null;
  values: Partial<Record<DestinationColumn, string>>;
  /** `--clear-dropbox-root-namespace`: the root is read in the personal space again. */
  clearRootNamespace?: boolean;
  /**
   * The policy fields to set (`--min-copies`, `--min-location-types`, a
   * `--policy-file`), merged over the stored policy or the default; null
   * to leave the policy as it is.
   */
  policy?: Record<string, unknown> | null;
}

export interface SetPreservationProviders {
  /** Runs one statement against the target's D1 and returns its rows. */
  rows: (sql: string) => Promise<Record<string, unknown>[]>;
  /** The clock a run's token expiry is compared with; `Date.now` unless given. */
  now?: () => number;
}

export interface PreservationChange {
  column: Column;
  from: string | number | null;
  to: string | number | null;
}

/**
 * Whether a value looks like a key, a token or a secret rather than a
 * name or an address: PEM text, a user name or password in a URL, an AWS-style key
 * id, a Backblaze application key, a Dropbox token, a run of 24 or more
 * hex digits, or a run of 32 or more letters and digits (with `+`, `/`
 * or `=`) that holds both.
 */
export function looksLikeSecret(value: string): boolean {
  if (/-----BEGIN/.test(value)) return true;
  if (/:\/\/[^/@\s]*@/.test(value)) return true;
  // A URL with a user name or password in any form the URL parser takes,
  // `https:user:pass@host` without the slashes included.
  try {
    const url = new URL(value);
    if (url.username !== "" || url.password !== "") return true;
  } catch {
    // Not a URL.
  }
  if (/(^|[^A-Za-z0-9])AKIA[0-9A-Z]{16}([^A-Za-z0-9]|$)/.test(value)) return true;
  if (/(^|[^A-Za-z0-9])K\d{3}[A-Za-z0-9+/]{27}([^A-Za-z0-9+/]|$)/.test(value)) return true;
  if (/(^|[^A-Za-z0-9])sl\.[A-Za-z0-9_-]{20,}/.test(value)) return true;
  if (/[0-9a-fA-F]{24,}/.test(value)) return true;
  for (const run of value.match(/[A-Za-z0-9+/=]{32,}/g) ?? []) {
    if (/[A-Za-z]/.test(run) && /\d/.test(run)) return true;
  }
  return false;
}

function isHttpsEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.pathname.replace(/\/+$/, "") === "" && !url.search && !url.hash;
  } catch {
    return false;
  }
}

/** Refuses a value of the wrong form for its column. */
function checkValue(flag: string, column: DestinationColumn, value: string): string {
  if (looksLikeSecret(value)) {
    throw new ProvisionStop(`${flag} looks like a key or secret; give names and addresses only`);
  }
  switch (column) {
    case "preservation_bucket":
      if (!BUCKET_PATTERN.test(value)) throw new ProvisionStop(`${flag} is not a bucket name: ${value}`);
      return value;
    case "preservation_endpoint":
      if (!isHttpsEndpoint(value)) throw new ProvisionStop(`${flag} must be an https URL with no path: ${value}`);
      return value.replace(/\/+$/, "");
    case "preservation_second_copy_type":
      if (!(PRESERVATION_SECOND_COPY_TYPES as readonly string[]).includes(value)) {
        throw new ProvisionStop(`--second-copy-type must be one of ${PRESERVATION_SECOND_COPY_TYPES.join(", ")}: ${value}`);
      }
      return value;
    case "preservation_second_copy_root":
      if (value.trim() === "") throw new ProvisionStop("--second-copy-root needs a folder");
      if (value.includes("\\") || value.split("/").some((x) => x === "" || x === "." || x === "..")) {
        throw new ProvisionStop(
          "--second-copy-root must be a relative path, with no leading or trailing slash and no empty, . or .. segment",
        );
      }
      return value;
    case "preservation_second_copy_root_namespace":
      if (!DROPBOX_ROOT_NAMESPACE_PATTERN.test(value)) {
        throw new ProvisionStop(`${flag} must be the namespace id, 1 to 20 digits: ${value}`);
      }
      return value;
    case "preservation_secret_prefix":
      if (!SECRET_PREFIX_PATTERN.test(value)) {
        throw new ProvisionStop(`${flag} must be a secret prefix of upper-case letters, digits and underscores: ${value}`);
      }
      {
        // The spec validation's own rule, so a prefix set here never gives a spec it refuses.
        const problem = preservationSecretPrefixProblem(value);
        if (problem !== null) {
          const why = problem === "secret_reserved" ? "names the runner keeps for itself" : "names too long or of the wrong form";
          throw new ProvisionStop(`${flag} gives runner secret names the spec validation rejects (${problem}: ${why}): ${value}`);
        }
      }
      return value;
  }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Every key and string value of a parsed JSON value. */
function stringsIn(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.flatMap(stringsIn);
  if (isPlainObject(v)) return Object.entries(v).flatMap(([k, x]) => [k, ...stringsIn(x)]);
  return [];
}

/** The policy fields over `base`: top-level fields replaced, the two cadence maps merged key by key. */
function mergePolicy(base: PreservationPolicy, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base, ...patch };
  for (const k of ["cadenceDays", "locationCadenceDays"] as const) {
    if (isPlainObject(patch[k])) out[k] = { ...base[k], ...patch[k] };
  }
  return out;
}

/** The merged policy, validated by `PreservationPolicySchema`; refused with each problem's field, never a value. */
function validPolicy(base: PreservationPolicy, patch: Record<string, unknown>): PreservationPolicy {
  if (stringsIn(patch).some(looksLikeSecret)) {
    throw new ProvisionStop("The policy holds a value that looks like a key or secret; give the policy's numbers only");
  }
  const parsed = PreservationPolicySchema.safeParse(mergePolicy(base, patch));
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.length > 0 ? i.path.join(".") : "policy"}: ${i.message}`);
    throw new ProvisionStop(`The copy policy does not validate: ${problems.join("; ")}`);
  }
  return parsed.data;
}

const wholeNumber = (flag: string, v: string) => {
  if (!/^\d+$/.test(v)) throw new ProvisionStop(`${flag} takes a whole number`);
  return Number(v);
};

/** The policy file: a JSON object of policy fields, such as the cadences. */
function readPolicyFile(file: string, readFile: (path: string) => string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFile(file));
  } catch (err) {
    if (err instanceof SyntaxError) throw new ProvisionStop(`${file} is not JSON`);
    throw err;
  }
  if (!isPlainObject(parsed)) throw new ProvisionStop(`${file} must hold a JSON object of policy fields`);
  return parsed;
}

export function parseArgs(argv: string[], readFile: (path: string) => string = (p) => readFileSync(p, "utf8")): SetPreservationOptions {
  // No value the operator passes is ever printed if it looks like a key:
  // every argument is checked before any is used, named only by position.
  argv.forEach((arg, i) => {
    if (looksLikeSecret(arg)) {
      throw new ProvisionStop(`argument ${i + 1} looks like a key or secret; give names and addresses only`);
    }
  });
  const out: SetPreservationOptions = {
    federation: "",
    target: "staging",
    apply: false,
    confirmProduction: false,
    enabled: null,
    values: {},
    policy: null,
  };
  let policyFile: Record<string, unknown> | null = null;
  const policyFlags: Record<string, unknown> = {};
  let target: string | null = null;
  let enable = false;
  let disable = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--apply") out.apply = true;
    else if (a === "--confirm-production") out.confirmProduction = true;
    else if (a === "--enable") enable = true;
    else if (a === "--disable") disable = true;
    else if (a === "--clear-dropbox-root-namespace") out.clearRootNamespace = true;
    else if (a === "--federation") out.federation = value();
    else if (a === "--target") target = value();
    else if (a === "--min-copies") policyFlags.minCopies = wholeNumber(a, value());
    else if (a === "--min-location-types") policyFlags.minLocationTypes = wholeNumber(a, value());
    else if (a === "--policy-file") policyFile = readPolicyFile(value(), readFile);
    else if (a in VALUE_FLAGS) {
      const column = VALUE_FLAGS[a as keyof typeof VALUE_FLAGS];
      out.values[column] = checkValue(a, column, value());
    } else throw new Error(`Unknown argument: ${a}`);
  }
  if (!out.federation) throw new Error("--federation is required");
  if (target !== "staging" && target !== "production") {
    throw new Error("--target is required (staging or production)");
  }
  out.target = target;
  if (enable && disable) throw new Error("Give --enable or --disable, not both");
  if (out.clearRootNamespace && out.values.preservation_second_copy_root_namespace !== undefined) {
    throw new Error("Give --dropbox-root-namespace or --clear-dropbox-root-namespace, not both");
  }
  out.enabled = enable ? true : disable ? false : null;
  if (policyFile !== null || Object.keys(policyFlags).length > 0) {
    // The flags win over the file; the policy is checked against the default before anything is read.
    out.policy = { ...(policyFile ?? {}), ...policyFlags };
    validPolicy(DEFAULT_PRESERVATION_POLICY, out.policy);
  }
  if (out.enabled === null && Object.keys(out.values).length === 0 && out.policy === null && !out.clearRootNamespace) {
    throw new Error("There is nothing to set: give --enable, --disable, a destination flag or a policy flag");
  }
  if (out.apply && out.target === "production" && !out.confirmProduction) {
    throw new Error("--apply against production also needs --confirm-production");
  }
  return out;
}

const show = (v: unknown) => (v === null || v === undefined || v === "" ? "(none)" : String(v));

/** Reads the federation, checks the change, prints it, and writes it on --apply. */
export async function runSetFederationPreservation(
  options: SetPreservationOptions,
  providers: SetPreservationProviders,
  log: (line: string) => void,
): Promise<PreservationChange[]> {
  // The values are checked again here, so a caller that builds the
  // options without parseArgs cannot print or write a key either.
  const flagOf = Object.fromEntries(Object.entries(VALUE_FLAGS).map(([flag, column]) => [column, flag]));
  const policy = options.policy ?? null;
  if (policy !== null) validPolicy(DEFAULT_PRESERVATION_POLICY, policy);
  const values: Partial<Record<DestinationColumn, string>> = {};
  for (const [c, v] of Object.entries(options.values) as [DestinationColumn, string][]) {
    values[c] = checkValue(flagOf[c], c, v);
  }
  const [row] = await providers.rows(
    `SELECT id, slug, ${COLUMNS.join(", ")}, preservation_policy FROM federations WHERE slug = ${escapeSql(options.federation)}`,
  );
  if (!row) throw new ProvisionStop(`No federation with slug ${options.federation}`);
  const id = String(row.id);
  const current = (c: Column) => (row[c] === undefined || row[c] === "" ? null : (row[c] as string | number | null));

  const wanted = new Map<Column, string | number | null>();
  for (const c of COLUMNS) wanted.set(c, current(c) === null ? null : c === "preservation_enabled" ? Number(current(c)) : current(c));
  for (const [c, v] of Object.entries(values) as [DestinationColumn, string][]) wanted.set(c, v);
  if (options.enabled !== null) wanted.set("preservation_enabled", options.enabled ? 1 : 0);
  if (options.clearRootNamespace) {
    if (values.preservation_second_copy_root_namespace !== undefined) {
      throw new ProvisionStop("Give --dropbox-root-namespace or --clear-dropbox-root-namespace, not both");
    }
    wanted.set("preservation_second_copy_root_namespace", null);
  }

  if (wanted.get("preservation_enabled") === 1) {
    const missing = REQUIRED_TO_ENABLE.filter((c) => wanted.get(c) === null);
    if (missing.length > 0) {
      throw new ProvisionStop(`Turning preservation on needs ${missing.join(", ")}`);
    }
  }
  if ((wanted.get("preservation_second_copy_type") === null) !== (wanted.get("preservation_second_copy_root") === null)) {
    throw new ProvisionStop("A second-copy location needs both --second-copy-type and --second-copy-root");
  }
  if (wanted.get("preservation_second_copy_root_namespace") !== null && wanted.get("preservation_second_copy_type") !== "dropbox") {
    throw new ProvisionStop(
      "A Dropbox root namespace is for a second copy of type dropbox; give --clear-dropbox-root-namespace with another type",
    );
  }
  for (const c of UNIQUE_COLUMNS) {
    const v = wanted.get(c);
    if (v === null || v === current(c)) continue;
    const [other] = await providers.rows(
      `SELECT slug FROM federations WHERE ${c} = ${escapeSql(v)} AND id <> ${escapeSql(id)}`,
    );
    if (other) throw new ProvisionStop(`${c} ${v} is recorded for the federation ${String(other.slug)}`);
  }

  const NAMESPACE: Column = "preservation_second_copy_root_namespace";
  const ROOT: Column = "preservation_second_copy_root";
  const namespaceChanges = (wanted.get(NAMESPACE) ?? null) !== current(NAMESPACE);
  const rootChanges = (wanted.get(ROOT) ?? null) !== current(ROOT);
  const typeChanges = (wanted.get("preservation_second_copy_type") ?? null) !== current("preservation_second_copy_type");
  // The Dropbox destination: its root and its namespace. A change of the second copy's type changes the destination
  // too, as far as an open run is concerned.
  const destinationChanges = namespaceChanges || rootChanges;
  const secondCopyChanges = destinationChanges || typeChanges;
  const dropboxCopiesSql =
    `SELECT c.id FROM preservation_copies c JOIN preservation_objects o ON o.id = c.object_id ` +
    `WHERE o.federation_id = ${escapeSql(id)} AND c.location_type = 'dropbox'`;
  // A preservation run that may still report: its token neither revoked nor expired. Its report would register
  // a Dropbox copy at the path it wrote to, under the root and namespace it started with.
  const openRunsSql =
    `SELECT r.run_id FROM preservation_intake_runs r JOIN pipeline_runs p ON p.id = r.run_id AND p.tenant_id = r.tenant_id ` +
    `WHERE r.federation_id = ${escapeSql(id)} AND p.token_revoked_at IS NULL AND p.token_expires_at > ${(providers.now ?? Date.now)()}`;
  if (secondCopyChanges) {
    const [open] = await providers.rows(`${openRunsSql} LIMIT 1`);
    if (open) {
      const what = [typeChanges ? "type" : null, rootChanges ? "root" : null, namespaceChanges ? "root namespace" : null]
        .filter(Boolean).join(", ");
      throw new ProvisionStop(
        `The federation ${options.federation} has a preservation run open; its report would register a Dropbox copy ` +
          `where it started, so the second copy's ${what} is not changed until every such run has reported or closed`,
      );
    }
  }
  if (destinationChanges) {
    const [copy] = await providers.rows(`${dropboxCopiesSql} LIMIT 1`);
    if (copy) {
      const what = [rootChanges ? "root" : null, namespaceChanges ? "root namespace" : null].filter(Boolean).join(" and ");
      throw new ProvisionStop(
        `The federation ${options.federation} has Dropbox copies registered; a later version is copied onto the one ` +
          `before at the same destination, so a new Dropbox ${what} would have to receive every version again, and it is ` +
          `not changed while any is registered`,
      );
    }
  }

  const changes: PreservationChange[] = [];
  for (const c of COLUMNS) {
    const from = c === "preservation_enabled" ? Number(current(c) ?? 0) : current(c);
    const to = wanted.get(c) ?? null;
    if (from !== to) changes.push({ column: c, from, to });
  }
  // The policy: the fields given over the stored policy, or the default when none is stored.
  const storedPolicy = row.preservation_policy === undefined || row.preservation_policy === null ? null : String(row.preservation_policy);
  const policyLines: string[] = [];
  if (policy !== null) {
    let before: PreservationPolicy;
    try {
      before = readPreservationPolicy(storedPolicy);
    } catch {
      throw new ProvisionStop(`The federation ${options.federation}'s stored policy does not parse; nothing was written`);
    }
    const after = validPolicy(before, policy);
    const shown = (v: unknown) => (v === undefined || v === null ? "(none)" : String(v));
    for (const key of Object.keys(after) as Array<keyof PreservationPolicy>) {
      const [a, b] = [before[key], after[key]];
      if (isPlainObject(a) || isPlainObject(b)) {
        const inner = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
        for (const k of inner) {
          const [x, y] = [(a as Record<string, unknown>)?.[k], (b as Record<string, unknown>)?.[k]];
          if (x !== y) policyLines.push(`  preservation_policy.${key}.${k}: ${shown(x)} -> ${shown(y)}`);
        }
      } else if (a !== b) policyLines.push(`  preservation_policy.${key}: ${shown(a)} -> ${shown(b)}`);
    }
    if (policyLines.length > 0) changes.push({ column: "preservation_policy", from: storedPolicy, to: JSON.stringify(after) });
  }

  log(`Federation ${options.federation} (${id}), ${options.target}:`);
  if (changes.length === 0) {
    log("  No change: the record already holds these values.");
    return changes;
  }
  for (const ch of changes) if (ch.column !== "preservation_policy") log(`  ${ch.column}: ${show(ch.from)} -> ${show(ch.to)}`);
  for (const line of policyLines) log(line);

  if (!options.apply) {
    log("\nDry run: nothing was written. Run with --apply to write.");
    return changes;
  }

  const set = changes.map((ch) => `${ch.column} = ${escapeSql(ch.to)}`).join(", ");
  // Every column read is guarded, those checked but not changed
  // included: an enable-only run checked the recorded destination, so a
  // change to it after the read must stop the write. The guard compares
  // the values as stored, not as `current` reads them, so a stored empty
  // string is matched as an empty string.
  const guard = [
    ...[...COLUMNS, "preservation_policy"].map((c) => `${c} IS ${escapeSql(row[c] ?? null)}`),
    // A Dropbox copy registered, or a preservation run opened, after the read stops a change of root or namespace
    // as one found by it does.
    ...(destinationChanges ? [`NOT EXISTS (${dropboxCopiesSql})`] : []),
    ...(secondCopyChanges ? [`NOT EXISTS (${openRunsSql})`] : []),
  ].join(" AND ");
  const written = await providers.rows(
    `UPDATE federations SET ${set} WHERE id = ${escapeSql(id)} AND ${guard} RETURNING id`,
  );
  if (written.length === 0) {
    throw new ProvisionStop(
      `The federation ${options.federation} changed after it was read; nothing was written. Run the command again.`,
    );
  }
  log("\nWritten.");
  return changes;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  await runSetFederationPreservation(options, { rows: wranglerRows(options.target, execCommand) }, (line) =>
    console.log(line),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error((err as Error).message);
    process.exit(1);
  });
}

// @version v0.12.0
