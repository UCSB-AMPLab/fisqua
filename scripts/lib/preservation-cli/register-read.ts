/**
 * Scripts — reading an OCFL storage root for the preservation registry
 *
 * This module deals with what `fisqua preservation register` learns from
 * the store before it plans: whether the storage root is one Fisqua
 * registers from, which objects lie under the prefix, and, for each, the
 * values the registry records or the reasons it refuses the object. It
 * reads through a `BagStore` (`./rclone.ts`): listings and the small
 * files only (declarations, the layout's files, inventories and their
 * sidecars), never content. The checks are the OCFL core's
 * (`app/lib/preservation/ocfl/`).
 *
 * `readStorageRoot(store)` stops the run unless the root holds
 * `0=ocfl_1.1` with its text, an `ocfl_layout.json` naming extension
 * 0011 (Direct Clean Path Layout), and that extension's `config.json`
 * with `extensionName` 0011 and `encodeUTF: true`; any other parameter
 * the config gives is used as given, and parameters out of range stop
 * the run. It returns the layout's parameters.
 *
 * `findObjects(store, scope, params)` lists the objects: an object root is
 * a folder holding `0=ocfl_object_1.1`. With `--object`, the one folder
 * the id maps to under the layout; otherwise every collection folder at
 * the root (all but `extensions/`), or the one `--prefix` names, each
 * listed in full once, its files given to the object root they lie
 * under. Files under no object root are returned as strays; an object
 * root inside another is refused, both of them.
 *
 * `readObject(store, found, params)` reads one object and refuses it, with
 * every reason found, when:
 *
 *   - its root inventory is missing, is not UTF-8 JSON or fails
 *     `parseInventory`, or its `digestAlgorithm` is not `sha256`;
 *   - its sidecar is missing or fails `checkSidecar`;
 *   - its listing fails `validateObjectListing` under
 *     `PRESERVATION_LISTING_POLICY`;
 *   - a warning other than W004 (sha256), W005 (an id that is not a URI)
 *     and W008 (a version user without an address), all three expected
 *     of Fisqua's objects, is reported;
 *   - its id does not map to its path under the root's layout, or the id
 *     is not `<collection prefix>/<reference code>` with the collection
 *     prefix the object's first path segment;
 *   - its `0=ocfl_object_1.1` does not hold exactly `ocfl_object_1.1` and
 *     a newline;
 *   - a version's own inventory is missing, fails `parseInventory`
 *     (`validateInventory`) or its sidecar, names another id, a head other
 *     than its version, an algorithm other than `sha256`, a content path
 *     the listing lacks or that the root inventory gives another digest,
 *     leaves out a content path of its own version or an earlier one that
 *     the root inventory lists (OCFL 1.1 §3.3.1),
 *     or a block for any of its versions unlike the root inventory's
 *     (OCFL 1.1 E066); or the head version's inventory is not the root
 *     inventory's bytes.
 *
 * For an object it does not refuse it returns the head version's number,
 * the SHA-256 of the root inventory, and per version its created,
 * message, user, the SHA-256 of its own inventory, and the files and
 * bytes of its state: every logical path, each counted at the size of
 * the content file its digest is stored in.
 *
 * @version v0.11.0
 */

import { OBJECT_DECLARATION, STORAGE_ROOT_DECLARATION } from "../../../app/lib/preservation/ocfl/declarations";
import { digestHex } from "../../../app/lib/preservation/ocfl/digest";
import {
  INVENTORY_FILE,
  parseInventory,
  sortedVersionNames,
  versionNumber,
  type OcflIssue,
  type OcflVersion,
} from "../../../app/lib/preservation/ocfl/inventory";
import {
  DIRECT_CLEAN_DEFAULTS,
  DIRECT_CLEAN_EXTENSION,
  LAYOUT_CONFIG_PATH,
  OCFL_LAYOUT_FILE,
  objectPathFor,
  type DirectCleanParams,
} from "../../../app/lib/preservation/ocfl/layout";
import { PRESERVATION_LISTING_POLICY, validateObjectListing, type ListingEntry } from "../../../app/lib/preservation/ocfl/listing";
import { checkSidecar, sidecarName } from "../../../app/lib/preservation/ocfl/sidecar";
import type { BagObject, BagStore } from "./rclone";

/**
 * Warnings Fisqua's objects carry: a sha256 inventory, an id that is not a
 * URI, and a version user given by name only, without an address.
 */
export const EXPECTED_WARNINGS: readonly string[] = ["W004", "W005", "W008"];

export class StorageRootRefused extends Error {
  constructor(readonly reasons: string[]) {
    super(`The storage root is not one this command registers from: ${reasons.join("; ")}`);
    this.name = "StorageRootRefused";
  }
}

const decoder = new TextDecoder("utf-8", { fatal: true });
const text = (bytes: Uint8Array): string | null => {
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
};
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const parseJson = (bytes: Uint8Array): unknown => {
  const t = text(bytes);
  if (t === null) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
};
const names = (objects: BagObject[]) => new Set(objects.map((o) => o.path));

/** The storage root's layout parameters, or a stop with every reason it is refused. */
export async function readStorageRoot(store: BagStore): Promise<DirectCleanParams> {
  const reasons: string[] = [];
  const top = names(await store.listObjects("", false));
  if (!top.has(STORAGE_ROOT_DECLARATION.name)) reasons.push(`it has no ${STORAGE_ROOT_DECLARATION.name}`);
  else if (text(await store.cat(STORAGE_ROOT_DECLARATION.name)) !== STORAGE_ROOT_DECLARATION.content) {
    reasons.push(`${STORAGE_ROOT_DECLARATION.name} does not hold ${JSON.stringify(STORAGE_ROOT_DECLARATION.content)}`);
  }
  if (!top.has(OCFL_LAYOUT_FILE)) reasons.push(`it has no ${OCFL_LAYOUT_FILE}`);
  else {
    const layout = parseJson(await store.cat(OCFL_LAYOUT_FILE));
    if (!isObject(layout)) reasons.push(`${OCFL_LAYOUT_FILE} is not a JSON object`);
    else if (layout.extension !== DIRECT_CLEAN_EXTENSION) {
      reasons.push(`${OCFL_LAYOUT_FILE} names the extension ${JSON.stringify(layout.extension)}, not ${DIRECT_CLEAN_EXTENSION}`);
    }
  }
  const configDir = LAYOUT_CONFIG_PATH.slice(0, LAYOUT_CONFIG_PATH.lastIndexOf("/") + 1);
  const configName = LAYOUT_CONFIG_PATH.slice(configDir.length);
  let params: DirectCleanParams | null = null;
  if (!names(await store.listObjects(configDir, false)).has(configName)) reasons.push(`it has no ${LAYOUT_CONFIG_PATH}`);
  else {
    const config = parseJson(await store.cat(LAYOUT_CONFIG_PATH));
    if (!isObject(config)) reasons.push(`${LAYOUT_CONFIG_PATH} is not a JSON object`);
    else {
      if (config.extensionName !== DIRECT_CLEAN_EXTENSION) {
        reasons.push(`${LAYOUT_CONFIG_PATH} gives extensionName ${JSON.stringify(config.extensionName)}, not ${DIRECT_CLEAN_EXTENSION}`);
      }
      if (config.encodeUTF !== true) reasons.push(`${LAYOUT_CONFIG_PATH} does not give encodeUTF: true`);
      const given: Partial<DirectCleanParams> = {};
      for (const key of Object.keys(DIRECT_CLEAN_DEFAULTS) as Array<keyof DirectCleanParams>) {
        if (key in config) (given as Record<string, unknown>)[key] = config[key];
      }
      try {
        await objectPathFor("probe", given);
        params = { ...DIRECT_CLEAN_DEFAULTS, ...given };
      } catch (err) {
        reasons.push(`${LAYOUT_CONFIG_PATH}: ${(err as Error).message}`);
      }
    }
  }
  if (reasons.length > 0 || params === null) throw new StorageRootRefused(reasons);
  return params;
}

/** Where to look: one object by id, one collection folder, or every collection folder. */
export type ObjectScope = { kind: "object"; id: string; prefix: string | null } | { kind: "prefix"; prefix: string | null };

/** An object root found under the scope, with its listing relative to the root. */
export interface FoundObject {
  /** The object root from the storage root, without a trailing slash. */
  path: string;
  listing: ListingEntry[];
  /** Set when the root lies inside another object root, or holds one. */
  nested: string | null;
}

export interface Found {
  objects: FoundObject[];
  /** Files under the scope that lie in no object root, from the storage root. */
  strays: string[];
  /** The collection folders listed. */
  collections: string[];
}

/** The objects under the scope; see the module header. */
export async function findObjects(store: BagStore, scope: ObjectScope, params: DirectCleanParams): Promise<Found> {
  if (scope.kind === "object") {
    const objectPath = await objectPathFor(scope.id, params);
    if (scope.prefix !== null && !objectPath.startsWith(scope.prefix)) {
      throw new Error(`the object ${scope.id} lies at ${objectPath}/, not under --prefix ${scope.prefix}`);
    }
    const slash = objectPath.lastIndexOf("/");
    const parent = slash === -1 ? "" : objectPath.slice(0, slash + 1);
    const exists = (await store.listDirectories(parent)).includes(objectPath.slice(slash + 1));
    const listing = exists ? await store.listObjects(`${objectPath}/`, true) : [];
    if (!listing.some((o) => o.path === OBJECT_DECLARATION.name)) {
      throw new Error(`no object root at ${objectPath}/, where the layout puts ${scope.id}: it holds no ${OBJECT_DECLARATION.name}`);
    }
    return { objects: [{ path: objectPath, listing, nested: null }], strays: [], collections: [objectPath.split("/")[0]] };
  }
  const collections = scope.prefix !== null
    ? [scope.prefix.replace(/\/$/, "")]
    : (await store.listDirectories("")).filter((d) => d !== "extensions");
  const objects: FoundObject[] = [];
  const strays: string[] = [];
  for (const collection of collections) {
    const all = (await store.listObjects(`${collection}/`, true)).map((o) => ({ path: `${collection}/${o.path}`, size: o.size }));
    const suffix = `/${OBJECT_DECLARATION.name}`;
    const roots = all.filter((o) => o.path.endsWith(suffix)).map((o) => o.path.slice(0, -suffix.length)).sort();
    const nestedIn = new Map<string, string>();
    for (const r of roots) {
      for (const other of roots) {
        if (other !== r && r.startsWith(`${other}/`)) {
          nestedIn.set(r, `it lies inside the object root ${other}/`);
          nestedIn.set(other, `it holds the object root ${r}/`);
        }
      }
    }
    const byRoot = new Map<string, ListingEntry[]>(roots.map((r) => [r, []]));
    // Longest root first, so a file goes to the innermost root it lies under.
    const longest = [...roots].sort((a, b) => b.length - a.length);
    for (const o of all) {
      const root = longest.find((r) => o.path.startsWith(`${r}/`));
      if (root === undefined) strays.push(o.path);
      else byRoot.get(root)!.push({ path: o.path.slice(root.length + 1), size: o.size });
    }
    for (const r of roots) objects.push({ path: r, listing: byRoot.get(r)!, nested: nestedIn.get(r) ?? null });
  }
  return { objects, strays, collections };
}

/** One version as the registry records it. */
export interface ReadVersion {
  number: number;
  created: string;
  message: string;
  userName: string | null;
  userAddress: string | null;
  fileCount: number;
  byteCount: number;
  inventorySha256: string;
}

export interface ReadObject {
  path: string;
  /** The inventory's id, or null when it could not be read. */
  id: string | null;
  collectionPrefix: string | null;
  referenceCode: string | null;
  reasons: string[];
  /** Warnings that do not refuse the object (W004, W005, W008). */
  warnings: OcflIssue[];
  head: number | null;
  inventorySha256: string | null;
  versions: ReadVersion[];
  files: number;
  bytes: number;
}

const issues = (list: OcflIssue[]) => list.map((i) => `${i.code} ${i.message}`);

/** A canonical text of a value: keys sorted at every level, lists as given. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  return JSON.stringify(value);
}
/** A version block with each state's paths sorted, so two writings of one state compare equal. */
const blockText = (block: OcflVersion) =>
  canonical({ ...block, state: Object.fromEntries(Object.entries(block.state).map(([d, p]) => [d.toLowerCase(), [...p].sort()])) });

/** Reads and checks one object; see the module header. */
export async function readObject(store: BagStore, found: FoundObject, params: DirectCleanParams): Promise<ReadObject> {
  const out: ReadObject = {
    path: found.path, id: null, collectionPrefix: null, referenceCode: null, reasons: [], warnings: [],
    head: null, inventorySha256: null, versions: [], files: 0, bytes: 0,
  };
  const reasons = out.reasons;
  if (found.nested) reasons.push(found.nested);
  const sizeOf = new Map(found.listing.map((e) => [e.path, e.size]));
  out.files = found.listing.length;
  out.bytes = found.listing.reduce((n, e) => n + e.size, 0);
  const at = (p: string) => `${found.path}/${p}`;
  if (sizeOf.has(OBJECT_DECLARATION.name) && text(await store.cat(at(OBJECT_DECLARATION.name))) !== OBJECT_DECLARATION.content) {
    reasons.push(`${OBJECT_DECLARATION.name} does not hold ${JSON.stringify(OBJECT_DECLARATION.content)}`);
  }

  if (!sizeOf.has(INVENTORY_FILE)) {
    reasons.push(`it has no ${INVENTORY_FILE}`);
    return out;
  }
  const rootBytes = await store.cat(at(INVENTORY_FILE));
  const rootText = text(rootBytes);
  if (rootText === null) {
    reasons.push(`${INVENTORY_FILE} is not UTF-8`);
    return out;
  }
  const { inventory, report } = parseInventory(rootText);
  reasons.push(...issues(report.errors));
  if (!inventory) return out;
  const unexpected = report.warnings.filter((w) => !EXPECTED_WARNINGS.includes(w.code));
  reasons.push(...issues(unexpected));
  out.warnings = report.warnings.filter((w) => EXPECTED_WARNINGS.includes(w.code));
  out.id = inventory.id;
  if (inventory.digestAlgorithm !== "sha256") {
    reasons.push(`its digestAlgorithm is ${inventory.digestAlgorithm}; the registry takes sha256 only`);
    return out;
  }
  const rootSha = await digestHex("sha256", rootBytes);
  out.inventorySha256 = rootSha;

  const sidecar = sidecarName("sha256");
  if (!sizeOf.has(sidecar)) reasons.push(`it has no ${sidecar}`);
  else {
    const t = text(await store.cat(at(sidecar)));
    if (t === null) reasons.push(`${sidecar} is not UTF-8`);
    else reasons.push(...issues((await checkSidecar(t, rootBytes, "sha256")).errors));
  }

  // The id: `<collection prefix>/<reference code>`, at its path under the layout.
  const slash = inventory.id.lastIndexOf("/");
  const firstSegment = found.path.split("/")[0];
  if (slash <= 0 || slash === inventory.id.length - 1) {
    reasons.push(`its id ${inventory.id} is not <collection prefix>/<reference code>`);
  } else {
    out.collectionPrefix = inventory.id.slice(0, slash);
    out.referenceCode = inventory.id.slice(slash + 1);
    if (out.collectionPrefix !== firstSegment) {
      reasons.push(`its id's collection prefix ${out.collectionPrefix} is not the object's first path segment, ${firstSegment}`);
    }
  }
  try {
    const expected = await objectPathFor(inventory.id, params);
    if (expected !== found.path) reasons.push(`its id ${inventory.id} maps to ${expected}/ under extension 0011, not to ${found.path}/`);
  } catch (err) {
    reasons.push(`its id ${inventory.id} maps to no path under extension 0011: ${(err as Error).message}`);
  }

  const names = sortedVersionNames(inventory);
  const listingReport = validateObjectListing(inventory, found.listing, {
    policy: PRESERVATION_LISTING_POLICY,
    versionDigestAlgorithms: Object.fromEntries(names.map((n) => [n, "sha256" as const])),
  });
  reasons.push(...issues(listingReport.errors));
  reasons.push(...issues(listingReport.warnings.filter((w) => !EXPECTED_WARNINGS.includes(w.code) && w.code !== "W010")));

  out.head = versionNumber(inventory.head);
  const sizeOfDigest = new Map<string, number>();
  for (const [digest, paths] of Object.entries(inventory.manifest)) {
    const size = sizeOf.get(paths[0]);
    if (size !== undefined) sizeOfDigest.set(digest.toLowerCase(), size);
  }

  for (const name of names) {
    const block = inventory.versions[name];
    const own = `${name}/${INVENTORY_FILE}`;
    let ownSha: string | null = null;
    if (sizeOf.has(own)) {
      const bytes = await store.cat(at(own));
      ownSha = await digestHex("sha256", bytes);
      const t = text(bytes);
      const parsed = t === null ? null : parseInventory(t);
      if (!parsed) reasons.push(`${own} is not UTF-8`);
      else if (!parsed.inventory) reasons.push(...issues(parsed.report.errors).map((m) => `${own}: ${m}`));
      else {
        const v = parsed.inventory;
        if (v.id !== inventory.id) reasons.push(`${own} names the id ${v.id}, not ${inventory.id}`);
        if (v.head !== name) reasons.push(`${own} gives the head ${v.head}, not ${name}`);
        if (v.digestAlgorithm !== "sha256") reasons.push(`${own} has the digestAlgorithm ${v.digestAlgorithm}, not sha256`);
        // Every content path the version's manifest names is in the listing,
        // and is where the root inventory stores that digest.
        const rootPaths = new Map(Object.entries(inventory.manifest).map(([d, p]) => [d.toLowerCase(), new Set(p)]));
        for (const [digest, paths] of Object.entries(v.manifest)) {
          for (const p of paths) {
            if (!sizeOf.has(p)) reasons.push(`${own} names ${p}, which the object does not hold`);
            else if (!rootPaths.get(digest.toLowerCase())?.has(p)) {
              reasons.push(`${own} gives ${p} to a digest the root inventory does not, ${digest}`);
            }
          }
        }
        // Every file of this version's content directory, and of each earlier one's, is in the version's
        // manifest under the root's digest for it (OCFL 1.1 §3.3.1).
        const ownPaths = new Map(Object.entries(v.manifest).map(([d, p]) => [d.toLowerCase(), new Set(p)]));
        for (const [digest, paths] of Object.entries(inventory.manifest)) {
          for (const p of paths) {
            const version = p.slice(0, p.indexOf("/"));
            if (version in v.versions && !ownPaths.get(digest.toLowerCase())?.has(p)) {
              reasons.push(`${own} does not list ${p}, a file of ${version}'s content directory`);
            }
          }
        }
        for (const earlier of sortedVersionNames(v)) {
          const mine = inventory.versions[earlier];
          if (!mine || blockText(mine) !== blockText(v.versions[earlier])) {
            reasons.push(`E066 ${own} records ${earlier} unlike the root inventory`);
          }
        }
        const ownSidecar = `${name}/${sidecarName(v.digestAlgorithm)}`;
        if (sizeOf.has(ownSidecar) && t !== null) {
          const s = text(await store.cat(at(ownSidecar)));
          if (s === null) reasons.push(`${ownSidecar} is not UTF-8`);
          else reasons.push(...issues((await checkSidecar(s, bytes, v.digestAlgorithm)).errors).map((m) => `${ownSidecar}: ${m}`));
        }
      }
      if (name === inventory.head && ownSha !== rootSha) reasons.push(`${own} is not the root inventory's bytes`);
    }
    let fileCount = 0;
    let byteCount = 0;
    for (const [digest, paths] of Object.entries(block.state)) {
      fileCount += paths.length;
      byteCount += paths.length * (sizeOfDigest.get(digest.toLowerCase()) ?? 0);
    }
    out.versions.push({
      number: versionNumber(name)!,
      created: block.created,
      message: block.message ?? "",
      userName: block.user?.name ?? null,
      userAddress: block.user?.address ?? null,
      fileCount,
      byteCount,
      inventorySha256: ownSha ?? "",
    });
  }
  return out;
}

// @version v0.11.0
