/**
 * Preservation — building and writing an OCFL inventory
 *
 * This module deals with building an object's OCFL inventory from its
 * versions and writing it.
 *
 * `buildInventory(input)` turns the versions of one object, each a list
 * of files with their logical path, their content path and their
 * SHA-256, into an OCFL 1.1 inventory with `digestAlgorithm: "sha256"`
 * (Fisqua's policy: every image already has a SHA-256 from capture).
 * Versions are numbered `v1`, `v2`… unpadded, in the order given, and
 * each one lists the whole state of the object at that version. Content
 * is stored as forward deltas: a digest is stored once, at
 * `v<n>/<contentDirectory>/<contentPath>` of the first version, and the
 * first file of that version, that has it. A later version, or a later
 * file of the same version, with a digest already stored adds a logical
 * path and no content. Digests are taken in lowercase. The result is
 * validated (`validateInventory`), and any error refuses the input with
 * the spec's codes: a digest that is not SHA-256 hex, a bad or
 * conflicting path, a `created` that is not RFC 3339, an empty id or
 * no version. Two new digests whose content paths are the same path
 * are refused before that.
 *
 * `serialiseInventory(inventory)` writes the text that is stored: keys
 * in code-unit order at every level, except the versions, in number
 * order; every list of paths sorted; two-space JSON; a trailing
 * newline. The same inventory always gives the same bytes, so the text
 * can be digested for its sidecar. `inventoryDigest(text, alg)` is that
 * digest, SHA-256 unless asked otherwise.
 *
 * @version v0.11.0
 */

import { digestHex, type ContentDigestAlgorithm } from "./digest";
import {
  DEFAULT_CONTENT_DIRECTORY,
  INVENTORY_TYPE,
  validateInventory,
  versionNumber,
  type Inventory,
  type OcflUser,
  type OcflVersion,
} from "./inventory";

export interface BuildFile {
  /** The file's path as the object presents it, in this version. */
  logicalPath: string;
  /** Where the bytes go, relative to the version's content directory. */
  contentPath: string;
  sha256: string;
}

export interface BuildVersion {
  created: string;
  message: string;
  user: OcflUser;
  files: BuildFile[];
}

export interface BuildInput {
  id: string;
  /** Omitted for the default, `content`. */
  contentDirectory?: string;
  versions: BuildVersion[];
}

export function buildInventory(input: BuildInput): Inventory {
  if (typeof input.id !== "string" || input.id === "") throw new Error("an OCFL object needs an id");
  if (input.versions.length === 0) throw new Error(`object ${input.id} has no version`);
  const contentDirectory = input.contentDirectory ?? DEFAULT_CONTENT_DIRECTORY;

  const manifest: Record<string, string[]> = {};
  const versions: Record<string, OcflVersion> = {};
  input.versions.forEach((version, index) => {
    const name = `v${index + 1}`;
    const stored = new Set(Object.values(manifest).flat());
    const state: Record<string, string[]> = {};
    for (const file of version.files) {
      const digest = file.sha256.toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error(`${file.logicalPath} in ${name}: ${file.sha256} is not a SHA-256`);
      if (!manifest[digest]) {
        const contentPath = `${name}/${contentDirectory}/${file.contentPath}`;
        if (stored.has(contentPath)) throw new Error(`${name}: two digests are given the content path ${contentPath}`);
        manifest[digest] = [contentPath];
        stored.add(contentPath);
      }
      (state[digest] ??= []).push(file.logicalPath);
    }
    for (const paths of Object.values(state)) paths.sort(compare);
    const user: OcflUser = { name: version.user.name };
    if (version.user.address !== undefined) user.address = version.user.address;
    versions[name] = { created: version.created, message: version.message, user, state };
  });

  const inventory: Inventory = {
    id: input.id,
    type: INVENTORY_TYPE,
    digestAlgorithm: "sha256",
    head: `v${input.versions.length}`,
    ...(input.contentDirectory !== undefined ? { contentDirectory: input.contentDirectory } : {}),
    manifest,
    versions,
  };
  const { errors } = validateInventory(inventory);
  if (errors.length > 0) {
    throw new Error(`object ${input.id}: ${errors.map((e) => `${e.code} ${e.message}`).join("; ")}`);
  }
  return inventory;
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function ordered(value: unknown, key: string | null): unknown {
  if (Array.isArray(value)) {
    const items = value.map((v) => ordered(v, null));
    return items.every((v) => typeof v === "string") ? [...(items as string[])].sort(compare) : items;
  }
  if (typeof value === "object" && value !== null) {
    const keys = Object.keys(value);
    if (key === "versions") keys.sort((a, b) => (versionNumber(a) ?? 0) - (versionNumber(b) ?? 0) || compare(a, b));
    else keys.sort(compare);
    const out: Record<string, unknown> = {};
    for (const k of keys) out[k] = ordered((value as Record<string, unknown>)[k], k);
    return out;
  }
  return value;
}

export function serialiseInventory(inventory: Inventory): string {
  return `${JSON.stringify(ordered(inventory, null), null, 2)}\n`;
}

export function inventoryDigest(text: string | Uint8Array, alg: ContentDigestAlgorithm = "sha256"): Promise<string> {
  return digestHex(alg, text);
}

// @version v0.11.0
