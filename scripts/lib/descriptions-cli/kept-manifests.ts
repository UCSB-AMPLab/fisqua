/**
 * Scripts — the copies kept of the manifests a change file reads and replaces
 *
 * This module deals with the copies that let a file that uploads
 * manifests (`./images.ts`, `./replace-manifests.ts`) be run again after
 * a run that stopped. A row takes its canvases from source manifests. By
 * the time of a second run a source may have changed: this file may have
 * replaced it, or someone else may have corrected it. The second run has
 * to build what the first one built, so it reads the copies.
 *
 * Before its first upload, an apply keeps every source the file names
 * and every manifest it replaces (`keepAll`), in `.import/replaced/
 * <target>-<SHA-256 of the input file>/`, a folder every run of the same
 * bytes against the same target shares:
 *   - `<hash of the address without its fragment>.json`, the manifest
 *     byte for byte; two addresses that differ in their query have two;
 *   - `<hash of the address>.json.kept.json` beside it: its address, its
 *     SHA-256, and, once a run of the file is about to put a manifest at
 *     the address (`recordPut`), the SHA-256 of each one put;
 *   - `list.json`, which names every copy, and the suffixed address each
 *     `set-images` row was given. It is written last, so copies
 *     without a list are of a run that did not finish keeping them, had
 *     uploaded nothing, and are kept again;
 *   - `uploading.json`, written once the list is there and before the
 *     first put (`recordUploading`).
 * A copy is never replaced once the list names it. Each file is written
 * under a temporary name and renamed, so a write that is interrupted
 * leaves the file as it was.
 *
 * `loadKept` reads the set. When there is a list, every source is read
 * from its copy. The set is refused, and
 * the run stops with what is missing, when the list is missing though a
 * run had begun to upload, when a file the list names or its SHA-256 is
 * missing, or when a copy does not have the SHA-256 it was kept with. A
 * file changed in any way has another SHA-256, and so another folder,
 * and reads its sources as they are; so does the same file on another
 * computer or in another folder.
 *
 * @version v0.12.0
 */

import { createHash } from "node:crypto";
import { OUTPUT_DIR } from "../cli/run-file";

export const sha256Of = (body: string) => createHash("sha256").update(body, "utf8").digest("hex");

/** Where the copies of one input file against one target are, and how a run reads and writes them. */
export interface Kept {
  folder: string;
  /** A file's text, or null when there is no such file. */
  read: (path: string) => string | null;
  /** Writes a file whole, in place of one that is there (module header). */
  write: (path: string, text: string) => void;
}

export const keptFolder = (target: string, inputSha256: string) => `${OUTPUT_DIR}/replaced/${target}-${inputSha256}`;

export interface KeptCopy {
  address: string;
  text: string;
  sha256: string;
  /** The SHA-256 of each manifest the file's runs put at the address. */
  put: string[];
}
/** The copies by address (`keptKey`). */
export type KeptSet = Map<string, KeptCopy>;

/** An address without its fragment, which no server receives. A query can select another manifest, so it stays. */
export const keptKey = (address: string) => address.split("#", 1)[0];
const copyFile = (kept: Kept, address: string) => `${kept.folder}/${sha256Of(keptKey(address))}.json`;
const hashFile = (kept: Kept, address: string) => `${copyFile(kept, address)}.kept.json`;
const listFile = (kept: Kept) => `${kept.folder}/list.json`;
const uploadingFile = (kept: Kept) => `${kept.folder}/uploading.json`;
const json = (v: unknown) => JSON.stringify(v, null, 2) + "\n";
const recordOf = ({ address, sha256, put }: KeptCopy) => json({ address, sha256, put });

function parsed(text: string | null): Record<string, unknown> | null {
  try {
    const v: unknown = text === null ? null : JSON.parse(text);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The copies of the set, null when no run has finished keeping them; throws `stop` with what is missing (module header). */
export function loadKept(kept: Kept, stop: (message: string) => Error): KeptSet | null {
  const refuse = (what: string) =>
    stop(`An earlier run of this file kept copies of the manifests it reads in ${kept.folder}, and ${what}. Without them this run could take other images than that one did; nothing was uploaded or written`);
  const listText = kept.read(listFile(kept));
  if (listText === null) {
    if (kept.read(uploadingFile(kept)) !== null) throw refuse(`it had begun to upload, but the list of the copies, ${listFile(kept)}, is missing`);
    return null;
  }
  const addresses = parsed(listText)?.addresses;
  if (!Array.isArray(addresses)) throw refuse(`the list of the copies, ${listFile(kept)}, is not readable`);
  const set: KeptSet = new Map();
  for (const address of addresses.map(String)) {
    const text = kept.read(copyFile(kept, address));
    if (text === null) throw refuse(`the copy of ${address}, ${copyFile(kept, address)}, is missing`);
    const record = parsed(kept.read(hashFile(kept, address)));
    if (!record || record.address !== address || typeof record.sha256 !== "string" || !Array.isArray(record.put)) {
      throw refuse(`the SHA-256 of the copy of ${address}, in ${hashFile(kept, address)}, is missing or not readable`);
    }
    if (sha256Of(text) !== record.sha256) throw refuse(`the copy of ${address}, ${copyFile(kept, address)}, does not have the SHA-256 it was kept with`);
    set.set(keptKey(address), { address, text, sha256: record.sha256, put: record.put.map(String) });
  }
  return set;
}

/** The suffixed addresses an earlier run of the file gave to records, by code (`./given-addresses.ts`), for a set `loadKept` has read. */
export function loadGiven(kept: Kept): Map<string, string> {
  const given = parsed(kept.read(listFile(kept)))?.given;
  return new Map(given && typeof given === "object" ? Object.entries(given).map(([code, url]) => [code, String(url)]) : []);
}

/** Keeps the manifests the set does not have yet, each with its SHA-256, and then writes the list, with the suffixed addresses the run gives. */
export function keepAll(kept: Kept, set: KeptSet, manifests: Array<{ address: string; text: string }>, given: Map<string, string>): KeptSet {
  const next: KeptSet = new Map(set);
  for (const { address, text } of manifests) {
    if (next.has(keptKey(address))) continue;
    const copy: KeptCopy = { address, text, sha256: sha256Of(text), put: [] };
    kept.write(copyFile(kept, address), text);
    kept.write(hashFile(kept, address), recordOf(copy));
    next.set(keptKey(address), copy);
  }
  const before = loadGiven(kept);
  if (next.size > set.size || kept.read(listFile(kept)) === null || [...given].some(([code, url]) => before.get(code) !== url)) {
    kept.write(listFile(kept), json({ addresses: [...next.values()].map((c) => c.address), given: Object.fromEntries([...before, ...given]) }));
  }
  return next;
}

/** Records that a run is about to upload, once the list is written. */
export const recordUploading = (kept: Kept) => kept.write(uploadingFile(kept), json({ list: listFile(kept) }));

/** Records the manifest about to be put at an address the set has a copy of. */
export function recordPut(kept: Kept, set: KeptSet, address: string, body: string): void {
  const copy = set.get(keptKey(address))!;
  copy.put = [...new Set([...copy.put, sha256Of(body)])];
  kept.write(hashFile(kept, address), recordOf(copy));
}

/** The SHA-256 of what this file replaced at an address, when the address holds what the file put there; null otherwise. */
export function replacedBefore(set: KeptSet | null, address: string, present: string): string | null {
  const copy = set?.get(keptKey(address));
  return copy?.put.includes(sha256Of(present)) ? copy.sha256 : null;
}

/** Whether an address the file replaces holds neither what the file's first run found there nor what the file put there. */
export function writtenSince(set: KeptSet | null, address: string, present: string): boolean {
  const copy = set?.get(keptKey(address));
  return copy !== undefined && copy.sha256 !== sha256Of(present) && !copy.put.includes(sha256Of(present));
}

// @version v0.12.0
