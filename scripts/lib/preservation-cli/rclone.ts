/**
 * Scripts — reading preservation bags where they are stored
 *
 * This module deals with the reads the preservation commands make of a
 * bag store, behind one small interface, `BagStore`:
 *
 *   - `listDirectories(prefix)`: the names of the folders directly under
 *     a key prefix (`co-ahr/`, or `""` for the store's root), sorted;
 *   - `listObjects(dir, recursive)`: every object under a folder (or,
 *     with `recursive` false, only the files at its top level), its path
 *     relative to that folder and its size in bytes, sorted by path;
 *   - `cat(path)`: one object's bytes, for the small tag files of a bag;
 *   - `hashsum(dir, { transfers })`: the SHA-256 of every object under a
 *     folder, each object downloaded and hashed on this machine
 *     (`rclone hashsum sha256 --download`), `transfers` of them at a time.
 *     With `--download`, rclone's `--transfers` (4 by default) sets how
 *     many objects it downloads at once; `--checkers` (8 by default) is
 *     held to the same number, so no other setting widens it.
 *     Neither B2 nor Dropbox stores a SHA-256 of an object (B2 keeps a
 *     SHA-1, Dropbox its own block hash), so without `--download` rclone
 *     would return no hash. A call that fails part way (an object that
 *     cannot be read, a network error, the process stopped) still gives
 *     the hashes rclone printed before it stopped, with `complete` false
 *     and the redacted error.
 *
 * `location` names the store as the commands write it (`b2:<bucket>`,
 * `dropbox:<root>`). Paths are keys within the bucket or the root
 * folder, without it.
 *
 * Two remotes, built in one place (`rcloneEnvFor` and `configArgs`):
 *
 *   - B2 (`rcloneBagStore`): the remote `fisquaops:` exists only in the
 *     environment of each call, as rclone's `RCLONE_CONFIG_FISQUAOPS_*`
 *     variables of type `b2`, whose account and key are read from the
 *     operator's macOS Keychain (service `fisqua-ops`, accounts
 *     `B2_APPLICATION_KEY_ID` and `B2_APPLICATION_KEY`) on every call.
 *     Every call passes `--config /dev/null`, which keeps rclone's
 *     configuration in memory only, so no config file can define the
 *     remote or switch on logging.
 *   - Dropbox (`rcloneDropboxStore`): the remote is one the operator has
 *     configured in their own rclone config file (`dropbox` by default),
 *     whose path `rclone config file` gives (`rcloneConfigFile`). Every
 *     call passes `--config <that file>` and names the remote; the
 *     module never reads the file, and never prints it or its token.
 *
 * For both, no key is ever an argument of a process, written to a file
 * or printed; no call is verbose; and no `RCLONE_*` variable of the
 * operator's environment reaches rclone (the dump, log and config ones
 * among them): for B2 only the remote's three are set, for Dropbox none.
 * A listing whose output does not parse as rclone's JSON is a failed
 * call ("returned output that could not be read"), like any other.
 * A failed call reports the operation, the exit status and the tail of
 * rclone's stderr with the B2 key id and key replaced by `[redacted]`,
 * never the message of the exec, which may repeat the command line.
 *
 * `localBagStore` is the same interface over a folder on the local
 * filesystem that stands for the store's root, for the tests' fixture
 * bags; its `hashsum` reads and hashes each file.
 *
 * The exec and the Keychain are injected, so the tests see each call's
 * arguments and environment and never reach rclone, the Keychain or the
 * operator's rclone config.
 *
 * @version v0.10.0
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { macKeychainStore, type KeychainStore } from "../keychain";

/** One object of a bag: its path relative to the bag's folder, and its size. */
export interface BagObject {
  path: string;
  size: number;
}

/** The SHA-256s a hashsum gave, by path; `complete` is false when it stopped part way. */
export interface Hashsum {
  hashes: Map<string, string>;
  complete: boolean;
  error: string | null;
}

/** The reads the preservation commands make of where bags are stored. */
export interface BagStore {
  /** The store as the commands name it, `b2:<bucket>` or `dropbox:<root>`. */
  readonly location: string;
  /** The names of the folders directly under `prefix`, sorted. */
  listDirectories(prefix: string): Promise<string[]>;
  /** Every object under the folder `dir` (only its top-level files when `recursive` is false), relative to it, sorted by path. */
  listObjects(dir: string, recursive?: boolean): Promise<BagObject[]>;
  /** The bytes of one object. */
  cat(key: string): Promise<Uint8Array>;
  /** The SHA-256 of every object under `dir`, relative to it, each downloaded and hashed here. */
  hashsum(dir: string, options: { transfers: number }): Promise<Hashsum>;
}

/** The Keychain service that holds the operator's B2 key. */
export const KEYCHAIN_SERVICE = "fisqua-ops";
/** The B2 rclone remote, defined only in the environment of each call. */
export const OPS_REMOTE = "fisquaops";
/** The Dropbox remote of the operator's rclone config the commands use unless told otherwise. */
export const DEFAULT_DROPBOX_REMOTE = "dropbox";

/** Which remote a store's calls go through; see the module header. */
export type RcloneRemote = { kind: "b2" } | { kind: "dropbox"; remote: string; configFile: string };

/** Runs rclone with these arguments and this environment, and returns its stdout. */
export type RcloneExec = (args: string[], env: Record<string, string | undefined>) => Buffer;

const defaultExec: RcloneExec = (args, env) =>
  execFileSync("rclone", args, {
    env: env as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 1024 * 1024 * 1024,
  });

const B2_PREFIX = `RCLONE_CONFIG_${OPS_REMOTE.toUpperCase()}_`;

/**
 * The environment of one rclone call: `base` without any `RCLONE_*`
 * variable, and for B2 the remote with the key read from the Keychain now.
 */
export function rcloneEnvFor(
  remote: RcloneRemote,
  keychain: Pick<KeychainStore, "read">,
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(base)) {
    if (k.startsWith("RCLONE_")) continue;
    env[k] = v;
  }
  if (remote.kind === "dropbox") return env;
  const read = (account: string) => {
    const value = keychain.read(KEYCHAIN_SERVICE, account);
    if (!value) throw new Error(`The Keychain entry ${KEYCHAIN_SERVICE}/${account} is not readable`);
    return value;
  };
  env[`${B2_PREFIX}TYPE`] = "b2";
  env[`${B2_PREFIX}ACCOUNT`] = read("B2_APPLICATION_KEY_ID");
  env[`${B2_PREFIX}KEY`] = read("B2_APPLICATION_KEY");
  return env;
}

/** The B2 remote's environment; see `rcloneEnvFor`. */
export function rcloneEnv(
  keychain: Pick<KeychainStore, "read">,
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  return rcloneEnvFor({ kind: "b2" }, keychain, base);
}

/** The config arguments every call of the remote opens with. */
const configArgs = (remote: RcloneRemote) => ["--config", remote.kind === "b2" ? "/dev/null" : remote.configFile];

/** A failed rclone call: the redacted message, and what rclone printed on stdout before it stopped. */
export class RcloneFailure extends Error {
  constructor(message: string, readonly stdout: string) {
    super(message);
    this.name = "RcloneFailure";
  }
}

function failureOf(operation: string, err: unknown, secrets: string[]): RcloneFailure {
  const e = err as { status?: unknown; stderr?: unknown; stdout?: unknown };
  const stdout = e.stdout instanceof Uint8Array ? Buffer.from(e.stdout).toString("utf8") : typeof e.stdout === "string" ? e.stdout : "";
  let stderr = e.stderr instanceof Uint8Array ? Buffer.from(e.stderr).toString("utf8") : typeof e.stderr === "string" ? e.stderr : "";
  // The secrets are replaced before the tail is cut, so no part of one is left.
  for (const secret of secrets) if (secret) stderr = stderr.split(secret).join("[redacted]");
  const status = typeof e.status === "number" ? ` (exit ${e.status})` : "";
  return new RcloneFailure(`rclone ${operation} failed${status}: ${stderr.trim().slice(-500) || "no output on stderr"}`, stdout);
}

const withSlash = (p: string) => (p === "" || p.endsWith("/") ? p : `${p}/`);

/** `rclone hashsum` output, `<sha256>  <path>` per line; lines of another form are not hashes. */
export function parseHashsum(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (m) out.set(m[2], m[1]);
  }
  return out;
}

/** The path of the operator's rclone config file, from `rclone config file`, with no `RCLONE_*` variable inherited. */
export function rcloneConfigFile(
  options: { exec?: RcloneExec; baseEnv?: Record<string, string | undefined> } = {},
): string {
  const { exec = defaultExec, baseEnv = process.env } = options;
  let out: string;
  try {
    out = exec(["config", "file"], rcloneEnvFor({ kind: "dropbox", remote: "", configFile: "" }, { read: () => null }, baseEnv)).toString("utf8");
  } catch (err) {
    throw failureOf("config file", err, []);
  }
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const file = lines[lines.length - 1];
  if (!file || !file.startsWith("/")) throw new Error("rclone config file gave no path to the operator's rclone config");
  return file;
}

interface StoreOptions {
  keychain?: Pick<KeychainStore, "read">;
  exec?: RcloneExec;
  baseEnv?: Record<string, string | undefined>;
}

function rcloneStore(root: string, remote: RcloneRemote, location: string, options: StoreOptions): BagStore {
  const { keychain = macKeychainStore, exec = defaultExec, baseEnv = process.env } = options;
  const remoteName = remote.kind === "b2" ? OPS_REMOTE : remote.remote;
  const target = (key: string) => `${remoteName}:${root}/${key}`;
  const call = (operation: string, args: string[]): Buffer => {
    const env = rcloneEnvFor(remote, keychain, baseEnv);
    try {
      return exec([...configArgs(remote), ...args], env);
    } catch (err) {
      throw failureOf(operation, err, [env[`${B2_PREFIX}ACCOUNT`] ?? "", env[`${B2_PREFIX}KEY`] ?? ""]);
    }
  };
  /** rclone's JSON listing; output that does not parse as one is a failed call, not a fault of the command. */
  const json = (operation: string, args: string[]) => {
    const out = call(operation, args).toString("utf8") || "[]";
    let parsed: unknown;
    try {
      parsed = JSON.parse(out);
    } catch {
      parsed = null;
    }
    if (!Array.isArray(parsed) || !parsed.every((e) => e !== null && typeof e === "object" && typeof (e as { Path?: unknown }).Path === "string")) {
      throw new RcloneFailure(`rclone ${operation} returned output that could not be read`, "");
    }
    return parsed as Array<{ Path: string; Name?: string; Size?: number; IsDir?: boolean }>;
  };
  return {
    location,
    async listDirectories(prefix) {
      const entries = json(`lsjson ${withSlash(prefix)}`, ["lsjson", "--dirs-only", "--no-modtime", "--no-mimetype", target(withSlash(prefix))]);
      return entries.filter((e) => e.IsDir !== false).map((e) => e.Name ?? e.Path).sort();
    },
    async listObjects(dir, recursive = true) {
      const entries = json(`lsjson ${withSlash(dir)}`, [
        "lsjson", ...(recursive ? ["-R", "--fast-list"] : []), "--files-only", "--no-modtime", "--no-mimetype", target(withSlash(dir)),
      ]);
      return entries.map((e) => ({ path: e.Path, size: Number(e.Size ?? 0) })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    },
    async cat(key) {
      return new Uint8Array(call(`cat ${key}`, ["cat", target(key)]));
    },
    async hashsum(dir, { transfers }) {
      const n = String(transfers);
      const args = ["hashsum", "sha256", "--download", "--transfers", n, "--checkers", n, target(withSlash(dir))];
      try {
        return { hashes: parseHashsum(call(`hashsum ${withSlash(dir)}`, args).toString("utf8")), complete: true, error: null };
      } catch (err) {
        // The hashes rclone printed before it stopped; the message is already redacted.
        if (!(err instanceof RcloneFailure)) throw err;
        return { hashes: parseHashsum(err.stdout), complete: false, error: err.message };
      }
    },
  };
}

/** A B2 bucket read with rclone; see the module header. */
export function rcloneBagStore(bucket: string, options: StoreOptions = {}): BagStore {
  return rcloneStore(bucket, { kind: "b2" }, `b2:${bucket}`, options);
}

/** A folder of Dropbox read with the operator's configured rclone remote; see the module header. */
export function rcloneDropboxStore(
  root: string,
  options: Omit<StoreOptions, "keychain"> & { remote: string; configFile: string },
): BagStore {
  const { remote, configFile, ...rest } = options;
  return rcloneStore(root.replace(/\/+$/, ""), { kind: "dropbox", remote, configFile }, `dropbox:${root.replace(/\/+$/, "")}`, rest);
}

/** A folder on the local filesystem that stands for a store's root; see the module header. */
export function localBagStore(root: string, location: string): BagStore {
  const walk = (dir: string, rel: string, into: BagObject[], recursive: boolean) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const key = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (recursive) walk(full, key, into, recursive);
      }
      else if (entry.isFile()) into.push({ path: key, size: fs.statSync(full).size });
    }
  };
  return {
    location,
    async listDirectories(prefix) {
      const dir = path.join(root, prefix);
      if (!fs.existsSync(dir)) return [];
      return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    },
    async listObjects(dir, recursive = true) {
      const out: BagObject[] = [];
      walk(path.join(root, dir), "", out, recursive);
      return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    },
    async cat(key) {
      return new Uint8Array(fs.readFileSync(path.join(root, key)));
    },
    async hashsum(dir) {
      const out: BagObject[] = [];
      walk(path.join(root, dir), "", out, true);
      const hashes = new Map<string, string>();
      for (const o of out) hashes.set(o.path, createHash("sha256").update(fs.readFileSync(path.join(root, dir, o.path))).digest("hex"));
      return { hashes, complete: true, error: null };
    },
  };
}

// @version v0.10.0
