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
 * type. A bucket or secret prefix another federation records is
 * refused.
 *
 * A dry run is the default: it reads the federation and prints each
 * column it would change, old value and new, and writes nothing.
 * `--apply` writes the changed columns in one UPDATE guarded on every
 * preservation column it read, and stops if any of them changed in
 * between. `--apply`
 * against production also needs `--confirm-production`.
 *
 * Credentials: wrangler's own login, for D1.
 *
 * Usage:
 *   npx tsx scripts/commands/set-federation-preservation.ts --federation neogranadina --target staging \
 *     --bucket <bucket> --endpoint <https S3 endpoint> --second-copy-type dropbox \
 *     --second-copy-root "<folder>" --secret-prefix <PREFIX> --enable
 *   npx tsx scripts/commands/set-federation-preservation.ts --federation neogranadina --target production \
 *     --disable --apply --confirm-production
 *
 * `--target` picks the database: `staging` (`--env staging`) or
 * `production`.
 *
 * @version v0.10.0
 */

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
import { PRESERVATION_SECOND_COPY_TYPES } from "../../app/db/schema";

/** The destination columns, by the flag that sets each. */
const VALUE_FLAGS = {
  "--bucket": "preservation_bucket",
  "--endpoint": "preservation_endpoint",
  "--second-copy-type": "preservation_second_copy_type",
  "--second-copy-root": "preservation_second_copy_root",
  "--secret-prefix": "preservation_secret_prefix",
} as const;

export type DestinationColumn = (typeof VALUE_FLAGS)[keyof typeof VALUE_FLAGS];
type Column = DestinationColumn | "preservation_enabled";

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
}

export interface SetPreservationProviders {
  /** Runs one statement against the target's D1 and returns its rows. */
  rows: (sql: string) => Promise<Record<string, unknown>[]>;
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
      return value;
    case "preservation_secret_prefix":
      if (!SECRET_PREFIX_PATTERN.test(value)) {
        throw new ProvisionStop(`${flag} must be a secret prefix of upper-case letters, digits and underscores: ${value}`);
      }
      return value;
  }
}

export function parseArgs(argv: string[]): SetPreservationOptions {
  const out: SetPreservationOptions = {
    federation: "",
    target: "staging",
    apply: false,
    confirmProduction: false,
    enabled: null,
    values: {},
  };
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
    else if (a === "--federation") out.federation = value();
    else if (a === "--target") target = value();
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
  out.enabled = enable ? true : disable ? false : null;
  if (out.enabled === null && Object.keys(out.values).length === 0) {
    throw new Error("There is nothing to set: give --enable, --disable or a destination flag");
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
  const values: Partial<Record<DestinationColumn, string>> = {};
  for (const [c, v] of Object.entries(options.values) as [DestinationColumn, string][]) {
    values[c] = checkValue(flagOf[c], c, v);
  }
  const [row] = await providers.rows(
    `SELECT id, slug, ${COLUMNS.join(", ")} FROM federations WHERE slug = ${escapeSql(options.federation)}`,
  );
  if (!row) throw new ProvisionStop(`No federation with slug ${options.federation}`);
  const id = String(row.id);
  const current = (c: Column) => (row[c] === undefined || row[c] === "" ? null : (row[c] as string | number | null));

  const wanted = new Map<Column, string | number | null>();
  for (const c of COLUMNS) wanted.set(c, current(c) === null ? null : c === "preservation_enabled" ? Number(current(c)) : current(c));
  for (const [c, v] of Object.entries(values) as [DestinationColumn, string][]) wanted.set(c, v);
  if (options.enabled !== null) wanted.set("preservation_enabled", options.enabled ? 1 : 0);

  if (wanted.get("preservation_enabled") === 1) {
    const missing = REQUIRED_TO_ENABLE.filter((c) => wanted.get(c) === null);
    if (missing.length > 0) {
      throw new ProvisionStop(`Turning preservation on needs ${missing.join(", ")}`);
    }
  }
  if ((wanted.get("preservation_second_copy_type") === null) !== (wanted.get("preservation_second_copy_root") === null)) {
    throw new ProvisionStop("A second-copy location needs both --second-copy-type and --second-copy-root");
  }
  for (const c of UNIQUE_COLUMNS) {
    const v = wanted.get(c);
    if (v === null || v === current(c)) continue;
    const [other] = await providers.rows(
      `SELECT slug FROM federations WHERE ${c} = ${escapeSql(v)} AND id <> ${escapeSql(id)}`,
    );
    if (other) throw new ProvisionStop(`${c} ${v} is recorded for the federation ${String(other.slug)}`);
  }

  const changes: PreservationChange[] = [];
  for (const c of COLUMNS) {
    const from = c === "preservation_enabled" ? Number(current(c) ?? 0) : current(c);
    const to = wanted.get(c) ?? null;
    if (from !== to) changes.push({ column: c, from, to });
  }

  log(`Federation ${options.federation} (${id}), ${options.target}:`);
  if (changes.length === 0) {
    log("  No change: the record already holds these values.");
    return changes;
  }
  for (const ch of changes) log(`  ${ch.column}: ${show(ch.from)} -> ${show(ch.to)}`);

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
  const guard = COLUMNS.map((c) => `${c} IS ${escapeSql(row[c] ?? null)}`).join(" AND ");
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

// @version v0.10.0
