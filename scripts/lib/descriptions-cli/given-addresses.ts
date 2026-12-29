/**
 * Scripts — the address a set-images row gives its record
 *
 * This module deals with where the manifest of a `set-images` row
 * (`./images.ts`) goes. It is the address made from the record's code,
 * `/iiif/<code>/manifest.json`, or, for a record that already names one
 * of its own (`ownManifestSegment`), the address it names.
 *
 * There is one exception. After codes are exchanged, a record keeps its
 * manifest at the address made from its former code, and the record that
 * now has that code cannot use the address: a published address never
 * starts to show another record. When every record that names it is
 * another one of the same workspace that has the code among its former
 * ones, the row takes the first free address with a suffix,
 * `/iiif/<code>--2/manifest.json` and on to `--9`. When any other record
 * names it, or no suffixed address is free, the row is refused.
 *
 * An address is free when no description, volume in cataloguing, pipeline
 * publication or manifest still to be written names it
 * (`./manifest-owners.ts`), no description has the suffixed code itself,
 * no other row of the file takes or gives it, and it answers 404. The address made from a row's code goes to that row
 * before another takes it as a suffixed one. An object left by a run of
 * the same file that stopped is that file's own: the addresses a run gives
 * are kept with its copies before its first upload
 * (`./kept-manifests.ts`), and a later run gives them again.
 *
 * @version v0.12.0
 */

import { descriptionsWithCode, manifestObject, whoNames, type NamingRecord } from "../../../app/lib/manifest-address";
import { manifestObjectPath, manifestSegments, ownManifestSegment } from "../../../app/lib/promote/manifest-builder";
import type { RowReader } from "../authority-links";
import { escapeSql } from "../sql";
import { ownersProblem, readOwners, readerOf, type Owners, type WrittenManifest } from "./manifest-owners";
import type { Fetched, Place } from "./manifests";
import { formerHoldersQuery } from "./recode";

export interface GivenAddress {
  url: string;
  key: string;
  /** The record that keeps the address made from the code, when this one is suffixed for that reason. */
  holder: NamingRecord | null;
  /** Why the row can be given no address; null when it can. */
  problem: string | null;
}

export interface AddressScope {
  place: Place;
  tenantId: string;
  /** The record each code names, null for one the file creates. */
  recordOf: (code: string) => { id: string; url: string | null } | null;
  /** The addresses other rows of the file give to records. */
  givenByFile: string[];
  /** The codes other rows of the file give to records. */
  codesByFile: string[];
  /** The addresses an earlier run of the file gave, by code. */
  kept: Map<string, string>;
  /** The manifests the file's update-manifest rows replace, whose owners are read with the rest. */
  replaced: WrittenManifest[];
  fetch: (urls: string[]) => Promise<Map<string, Fetched>>;
}

/** The address each code's row gives, and what the suffixed ones hold; the owners read, null when nothing needed them. */
export async function readGivenAddresses(
  rows: RowReader,
  codes: string[],
  scope: AddressScope,
): Promise<{ addresses: Map<string, GivenAddress>; fetched: Map<string, Fetched>; owners: Owners | null }> {
  const { place } = scope;
  const base = `${place.baseUrl.replace(/\/+$/, "")}/`;
  const at = (segment: string) => ({ url: `${base}${manifestObjectPath(segment)}`, key: manifestObjectPath(segment) });
  const objectOf = (url: string) => manifestObject(url) ?? url;
  const addresses = new Map<string, GivenAddress>();
  const fetched = new Map<string, Fetched>();
  const open: string[] = [];
  for (const code of new Set(codes)) {
    const stored = scope.recordOf(code)?.url ?? "";
    const own = stored.startsWith(base) ? ownManifestSegment(stored.slice(base.length), code) : null;
    addresses.set(code, { ...at(own ?? code), holder: null, problem: null });
    if (stored === "") open.push(code);
  }

  // The records without a manifest whose address another record names.
  const { byAddress } = await whoNames(readerOf(rows), "descriptions", open.map((code) => at(code).url));
  const held = open.filter((code) => byAddress.get(at(code).url)!.length > 0);
  const former = new Set<string>();
  if (held.length > 0) {
    for (const r of await rows(formerHoldersQuery(escapeSql(scope.tenantId), held))) former.add(`${String(r.id)}|${String(r.former)}`);
  }
  const displaced: string[] = [];
  for (const code of held) {
    const holders = byAddress.get(at(code).url)!;
    const other = holders.find((h) => h.tenantId !== scope.tenantId || !former.has(`${h.id}|${code}`));
    if (other) addresses.get(code)!.problem = `its address ${at(code).url} is that of the manifest of ${other.code} (${other.id}), which does not have ${code} among its former codes`;
    else {
      addresses.get(code)!.holder = holders[0];
      displaced.push(code);
    }
  }

  const candidatesOf = (code: string): WrittenManifest[] =>
    manifestSegments(code).slice(1).map((segment) => ({ recordId: scope.recordOf(code)?.id ?? "", ...at(segment), given: true }));
  const candidates = new Map(displaced.map((code) => [code, candidatesOf(code)]));
  const written = [...scope.replaced, ...[...candidates.values()].flat()];
  const owners = written.length > 0 ? await readOwners(rows, place, written) : null;
  if (displaced.length === 0) return { addresses, fetched, owners };

  const taken = new Set([...addresses.values()].map((a) => objectOf(a.url)));
  for (const url of scope.givenByFile) taken.add(objectOf(url));
  // The address made from a code is that of the description that has it, also before it has a manifest.
  const segments = displaced.flatMap((code) => manifestSegments(code).slice(1));
  const inUse = await descriptionsWithCode(readerOf(rows), segments);
  for (const code of [...inUse.map((d) => d.code), ...scope.codesByFile]) taken.add(objectOf(at(code).url));
  const isFree = (m: WrittenManifest) => !taken.has(objectOf(m.url)) && ownersProblem(owners!, m) === null;
  const give = (code: string, m: WrittenManifest) => {
    taken.add(objectOf(m.url));
    Object.assign(addresses.get(code)!, { url: m.url, key: m.key });
  };
  let left = displaced.filter((code) => {
    const m = candidates.get(code)!.find((x) => x.url === scope.kept.get(code));
    if (!m || !isFree(m)) return true;
    give(code, m);
    return false;
  });
  for (let i = 0; left.length > 0 && i < candidates.get(left[0])!.length; i += 1) {
    const here = left.map((code) => candidates.get(code)![i]).filter(isFree);
    for (const [url, got] of await scope.fetch(here.map((m) => m.url))) fetched.set(url, got);
    left = left.filter((code) => {
      const m = candidates.get(code)![i];
      if (!isFree(m)) return true;
      const got = fetched.get(m.url)!;
      if (got.status === 200) return true;
      if (got.status !== 404) {
        addresses.get(code)!.problem = `whether ${m.url} is free cannot be told: HTTP ${got.status}${got.error ? ` (${got.error})` : ""}`;
        return false;
      }
      give(code, m);
      return false;
    });
  }
  for (const code of left) {
    const { holder } = addresses.get(code)!;
    addresses.get(code)!.problem = `its address ${at(code).url} stays with ${holder!.code} (${holder!.id}), which had the code before, and none of ${code}--2 to ${manifestSegments(code).at(-1)} is free`;
  }
  return { addresses, fetched, owners };
}

/** Why a record's manifest is at a suffixed address, for the plan and the report. */
export const suffixedLine = (code: string, url: string, holder: Pick<NamingRecord, "id" | "code">) =>
  `${code} is given the address ${url}, because the one made from its code is that of the manifest of ${holder.code} (${holder.id}), which had the code before`;

// @version v0.12.0
