/**
 * Tests — OCFL storage roots on the local filesystem
 *
 * This module writes the OCFL objects the preservation command suites
 * check, with the OCFL core itself (`app/lib/preservation/ocfl/`): the
 * inventory from `buildInventory` and `serialiseInventory`, its sidecar
 * from `sidecarText`, the object's declaration, and the object's path
 * under the storage root from `objectPathFor` with Fisqua's layout. Each
 * version directory holds the inventory as it stood at that version, and
 * the root holds the head's.
 *
 * `writeStorageRoot(dir)` writes a storage root's declaration and layout
 * files; `writeObject(root, id, versions)` writes one object, each
 * version given as its files (logical path to text), with the content
 * path the same as the logical path, and returns the object's path, its
 * head, and the SHA-256 of each version's inventory, to register it with.
 *
 * Every value here is a test value.
 *
 * @version v0.11.0
 */

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { buildInventory, serialiseInventory } from "../../app/lib/preservation/ocfl/build";
import { OBJECT_DECLARATION, STORAGE_ROOT_DECLARATION } from "../../app/lib/preservation/ocfl/declarations";
import { LAYOUT_CONFIG_PATH, OCFL_LAYOUT_FILE, PRESERVATION_LAYOUT, layoutConfigJson, objectPathFor, ocflLayoutJson } from "../../app/lib/preservation/ocfl/layout";
import { sidecarName, sidecarText } from "../../app/lib/preservation/ocfl/sidecar";

export const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

const put = (file: string, text: string | Uint8Array) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};

export function writeStorageRoot(dir: string): void {
  put(path.join(dir, STORAGE_ROOT_DECLARATION.name), STORAGE_ROOT_DECLARATION.content);
  put(path.join(dir, OCFL_LAYOUT_FILE), ocflLayoutJson());
  put(path.join(dir, LAYOUT_CONFIG_PATH), layoutConfigJson(PRESERVATION_LAYOUT));
}

export interface WrittenObject {
  /** The object's path under the storage root, without a trailing slash. */
  objectPath: string;
  head: number;
  /** The SHA-256 of each version's inventory, by version number; the head's is the root inventory's. */
  inventorySha256: Map<number, string>;
  /** The root inventory's text. */
  inventoryText: string;
}

/** The inventory and its sidecar written into `dir`. */
function writeInventory(dir: string, text: string): string {
  const digest = sha256(text);
  put(path.join(dir, "inventory.json"), text);
  put(path.join(dir, sidecarName("sha256")), sidecarText(digest));
  return digest;
}

export async function writeObject(root: string, id: string, versions: Array<Record<string, string>>): Promise<WrittenObject> {
  const objectPath = await objectPathFor(id, PRESERVATION_LAYOUT);
  const dir = path.join(root, objectPath);
  put(path.join(dir, OBJECT_DECLARATION.name), OBJECT_DECLARATION.content);
  const buildVersions = versions.map((files, i) => ({
    created: `2026-11-${String(10 + i).padStart(2, "0")}T12:00:00Z`,
    message: `Capture round ${i + 1}`,
    user: { name: "Test operator", address: "mailto:operator@example.org" },
    files: Object.entries(files).map(([logicalPath, text]) => ({ logicalPath, contentPath: logicalPath, sha256: sha256(text) })),
  }));
  const textOf = new Map<string, string>();
  for (const files of versions) for (const text of Object.values(files)) textOf.set(sha256(text), text);
  const inventorySha256 = new Map<number, string>();
  let inventoryText = "";
  for (let n = 1; n <= versions.length; n++) {
    const inventory = buildInventory({ id, versions: buildVersions.slice(0, n) });
    inventoryText = serialiseInventory(inventory);
    for (const [digest, paths] of Object.entries(inventory.manifest)) {
      for (const p of paths) if (p.startsWith(`v${n}/`)) put(path.join(dir, p), textOf.get(digest)!);
    }
    inventorySha256.set(n, writeInventory(path.join(dir, `v${n}`), inventoryText));
  }
  writeInventory(dir, inventoryText);
  return { objectPath, head: versions.length, inventorySha256, inventoryText };
}

/** Rewrites an object's root inventory (and its sidecar) with `text`. */
export function rewriteRootInventory(root: string, objectPath: string, text: string): string {
  return writeInventory(path.join(root, objectPath), text);
}

// @version v0.11.0
