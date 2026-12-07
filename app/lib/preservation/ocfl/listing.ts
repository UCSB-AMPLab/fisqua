/**
 * Preservation — checking an OCFL object's files against its inventory
 *
 * This module deals with checking the files under an object root against
 * the object's inventory.
 *
 * `validateObjectListing(inventory, listing, options)` takes an object's
 * inventory, already validated, and the listing of its keys under the
 * object root (path relative to the root, and size), as a bucket or a
 * file walk gives them, and checks that the files are where the
 * inventory says and that nothing else is there. Keys ending in `/`,
 * the folder markers some stores write, are left out. It reads no file:
 * sizes stand in for contents where they can.
 *
 *   - The root holds `0=ocfl_object_1.1` and no other declaration
 *     (E003), of the size of its text (E007); `inventory.json` (E063)
 *     and its sidecar by the inventory's algorithm (E058); the version
 *     directories the inventory lists; and optionally `logs/` and
 *     `extensions/`, which holds only directories (a file directly in it
 *     is E067). Anything else at the root is E001, a version directory
 *     the inventory does not list included.
 *   - Every listed version has a directory (E010). Its inventory is
 *     optional in OCFL (W010 when missing). When present it has one
 *     sidecar (E058 when none; a second, or a sidecar with no inventory,
 *     is E015). The sidecar's algorithm is the one that version's own
 *     inventory declares, which can differ from the current one after a
 *     digest migration: the caller gives it in `versionDigestAlgorithms`
 *     when it has read that inventory. The head version's copy is the
 *     root inventory, so its sidecar always takes the root's algorithm;
 *     for an earlier version not given, a sidecar of either content
 *     algorithm is taken. Any other file directly in the version
 *     directory is E015. A directory other than the content directory
 *     is ignored, with W002.
 *   - When the head version has its copy of the inventory, the root
 *     inventory has its size (E064).
 *   - Every file under a content directory is a content path of the
 *     manifest (E023), and every content path of the manifest is listed
 *     (E092).
 *
 * `options.policy` adds Fisqua's own rules on top of OCFL's. Under
 * `PRESERVATION_LISTING_POLICY`, which the preservation code passes,
 * every version must hold its inventory: Fisqua always writes one, so
 * a missing one is an error, tagged `VERSION_INVENTORY_REQUIRED` (a
 * policy code, not one of the spec's), besides the spec's W010.
 *
 * @version v0.11.0
 */

import { CONTENT_DIGEST_ALGORITHMS, type ContentDigestAlgorithm } from "./digest";
import { OBJECT_DECLARATION } from "./declarations";
import { DEFAULT_CONTENT_DIRECTORY, INVENTORY_FILE, type Inventory } from "./inventory";
import { reporter, type OcflReport } from "./report";
import { sidecarName } from "./sidecar";

export interface ListingEntry {
  /** Relative to the object root, `/`-separated. */
  path: string;
  size: number;
}

export interface ListingPolicy {
  /** Every version directory must hold its inventory and sidecar. */
  requireVersionInventories?: boolean;
}

export interface ListingOptions {
  policy?: ListingPolicy;
  /** Each version's own `digestAlgorithm`, when its inventory has been read. */
  versionDigestAlgorithms?: Readonly<Record<string, ContentDigestAlgorithm>>;
}

/** The policy Fisqua's preservation code checks its objects under. */
export const PRESERVATION_LISTING_POLICY: Readonly<ListingPolicy> = { requireVersionInventories: true };

/** The code of a version without its inventory under Fisqua's policy. */
export const VERSION_INVENTORY_REQUIRED = "POLICY-VERSION-INVENTORY";

const SIDECAR_NAMES = new Set(CONTENT_DIGEST_ALGORITHMS.map(sidecarName));

export function validateObjectListing(
  inventory: Inventory,
  listing: readonly ListingEntry[],
  options: ListingOptions = {},
): OcflReport {
  const { report, error, warn } = reporter();
  const sidecar = sidecarName(inventory.digestAlgorithm);
  const contentDirectory = inventory.contentDirectory ?? DEFAULT_CONTENT_DIRECTORY;
  const versions = new Set(Object.keys(inventory.versions));
  const manifestPaths = new Set(Object.values(inventory.manifest).flat());
  const versionSidecars = (version: string): Set<string> => {
    const alg =
      options.versionDigestAlgorithms?.[version] ?? (version === inventory.head ? inventory.digestAlgorithm : undefined);
    return alg ? new Set([sidecarName(alg)]) : SIDECAR_NAMES;
  };

  const entries = listing.filter((e) => !e.path.endsWith("/"));
  const sizeOf = new Map(entries.map((e) => [e.path, e.size]));

  // The root's own files.
  const declarations = entries.filter((e) => !e.path.includes("/") && e.path.startsWith("0="));
  const declaration = sizeOf.get(OBJECT_DECLARATION.name);
  if (declarations.length !== 1 || declaration === undefined) {
    error("E003", `the object root holds ${declarations.map((d) => d.path).join(", ") || "no declaration"}, not one ${OBJECT_DECLARATION.name}`);
  }
  if (declaration !== undefined && declaration !== new TextEncoder().encode(OBJECT_DECLARATION.content).length) {
    error("E007", `${OBJECT_DECLARATION.name} is ${declaration} bytes, not its text's`);
  }
  if (!sizeOf.has(INVENTORY_FILE)) error("E063", `the object root has no ${INVENTORY_FILE}`);
  if (!sizeOf.has(sidecar)) error("E058", `the object root has no ${sidecar}`);

  const auxiliary = new Set<string>();
  const sidecarsIn = new Map<string, string[]>();
  for (const { path } of entries) {
    const slash = path.indexOf("/");
    if (slash === -1) {
      if (path !== INVENTORY_FILE && path !== sidecar && !path.startsWith("0=")) error("E001", `unexpected file ${path} at the object root`);
      continue;
    }
    const top = path.slice(0, slash);
    const rest = path.slice(slash + 1);
    if (top === "logs") continue;
    if (top === "extensions") {
      if (!rest.includes("/")) error("E067", `${path} is a file directly in extensions/`);
      continue;
    }
    if (!versions.has(top)) {
      error("E001", `unexpected ${path}: ${top} is not a version of the inventory`);
      continue;
    }
    if (rest === INVENTORY_FILE) continue;
    if (!rest.includes("/")) {
      if (versionSidecars(top).has(rest)) sidecarsIn.set(top, [...(sidecarsIn.get(top) ?? []), rest]);
      else error("E015", `unexpected file ${path} in version directory ${top}`);
      continue;
    }
    if (rest.startsWith(`${contentDirectory}/`)) {
      if (!manifestPaths.has(path)) error("E023", `${path} is not in the manifest`);
      continue;
    }
    const dir = `${top}/${rest.slice(0, rest.indexOf("/"))}`;
    if (!auxiliary.has(dir)) {
      auxiliary.add(dir);
      warn("W002", `${dir}/ is a directory other than ${contentDirectory}/ in version ${top}; it is ignored`);
    }
  }

  // Each version directory.
  for (const version of versions) {
    if (!entries.some((e) => e.path.startsWith(`${version}/`))) {
      error("E010", `version directory ${version} is missing`);
      continue;
    }
    const hasInventory = sizeOf.has(`${version}/${INVENTORY_FILE}`);
    const sidecars = sidecarsIn.get(version) ?? [];
    if (!hasInventory) {
      warn("W010", `version ${version} has no ${INVENTORY_FILE}`);
      if (options.policy?.requireVersionInventories) {
        error(VERSION_INVENTORY_REQUIRED, `version ${version} has no ${INVENTORY_FILE}, which Fisqua's policy requires`);
      }
      for (const s of sidecars) error("E015", `version ${version} has ${s} without ${INVENTORY_FILE}`);
      continue;
    }
    if (sidecars.length === 0) error("E058", `version ${version} has no ${[...versionSidecars(version)].join(" or ")}`);
    if (sidecars.length > 1) error("E015", `version ${version} has more than one sidecar: ${sidecars.join(", ")}`);
  }

  const root = sizeOf.get(INVENTORY_FILE);
  const head = sizeOf.get(`${inventory.head}/${INVENTORY_FILE}`);
  if (root !== undefined && head !== undefined && root !== head) {
    error("E064", `the root inventory is ${root} bytes and ${inventory.head}'s copy ${head}`);
  }

  for (const path of [...manifestPaths].sort()) {
    if (!sizeOf.has(path)) error("E092", `${path}, in the manifest, is missing`);
  }

  return report;
}

// @version v0.11.0
