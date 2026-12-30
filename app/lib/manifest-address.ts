/**
 * Manifests — comparing addresses, and who else names one
 *
 * This module deals with one question: which records name the manifest
 * at an address. Two addresses can name one manifest without being the
 * same text: one may have a fragment (`#canvas-2`) or a query, another
 * case or port in its host, `http` for `https`, an escape, or a dot
 * segment.
 *
 * `manifestObject` is the form addresses are compared in: the host and
 * the decoded path. A manifest is not told apart by its scheme, query or
 * fragment.
 *
 * `whoNames` reads the descriptions, or the cataloguing volumes
 * (`volumes.manifest_url`), that name any of some addresses, in every
 * workspace, since the space of addresses is shared by all of them. A
 * statement can cut a fragment and a query (`bareAddressSql`) but cannot
 * decode a path, so the read also takes every address at the same hosts
 * that is spelled in another way than `<scheme>://<host>/<plain path>`
 * (`spelledOtherwiseSql`), and those are compared here. A caller that
 * has to hold the answer in a later statement holds two things: how many
 * rows name the addresses (`namesSql`), and how many are spelled in
 * another way (`otherSpellings`).
 *
 * `ownSuffixed` asks it of the addresses made from a record's code with a
 * suffix (`ownManifestSegment` in `./promote/manifest-builder.ts`). The
 * form alone does not make one the record's: `A--2` can also be the code
 * of another. It is asked before every write to one, and reads nothing
 * for an address made from the code itself.
 *
 * The media pipeline's publication, the catalogue publication and the
 * command line's `update-manifest` all use these functions, so they
 * agree on whose a manifest is.
 *
 * @version v0.12.0
 */

import { sql, type SQL } from "drizzle-orm";

/** The manifest an address names: its host and decoded path. Null when it is not an absolute URL. */
export function manifestObject(address: string): string | null {
  try {
    const u = new URL(address);
    return `${u.host}${decodeURIComponent(u.pathname)}`;
  } catch {
    return null;
  }
}

/** Whether two addresses name one manifest. */
export function sameManifest(a: string, b: string): boolean {
  return a === b || (manifestObject(a) !== null && manifestObject(a) === manifestObject(b));
}

/** The records that name a manifest: descriptions, or volumes in cataloguing. */
export type NamingTable = "descriptions" | "volumes";
const TABLE: Record<NamingTable, SQL> = { descriptions: sql.raw("descriptions n"), volumes: sql.raw("volumes n") };
const ADDRESS: Record<NamingTable, SQL> = { descriptions: sql.raw("n.iiif_manifest_url"), volumes: sql.raw("n.manifest_url") };
const DESCRIPTION: Record<NamingTable, SQL> = { descriptions: sql.raw("n.id"), volumes: sql.raw("n.description_id") };

/** An address a statement reads, without its fragment and query. */
const bareAddressSql = (address: SQL): SQL =>
  sql`substr(${address}, 1, min(instr(${address} || '#', '#'), instr(${address} || '?', '?')) - 1)`;
const bareAddress = (address: string) => address.split(/[#?]/, 1)[0];

/** Holds for the rows of `namingTableSql` that name one of the addresses, whatever their fragment and query. */
export const namesSql = (table: NamingTable, addresses: string[]): SQL =>
  sql`${bareAddressSql(ADDRESS[table])} IN (SELECT value FROM json_each(${JSON.stringify([...new Set(addresses.map(bareAddress))])}))`;

/** Holds for the rows of `namingTableSql` at the addresses' hosts that a statement cannot compare (module header). */
export function spelledOtherwiseSql(table: NamingTable, addresses: string[]): SQL {
  const at = ADDRESS[table];
  const origins = new Map<string, string>();
  for (const address of addresses) if (manifestObject(address) !== null) origins.set(new URL(address).origin, new URL(address).hostname);
  if (origins.size === 0) return sql`0`;
  const bare = bareAddressSql(at);
  return sql`(${sql.join(
    [...origins].map(([origin, host]) => sql`(instr(lower(${at}), ${host}) > 0 AND (substr(${bare}, 1, ${origin.length + 1}) <> ${`${origin}/`}
      OR ${bare} GLOB '*[^-A-Za-z0-9._~/:]*' OR instr(${bare}, '/./') > 0 OR instr(${bare}, '/../') > 0))`),
    sql` OR `,
  )})`;
}

/** The table `namesSql` and `spelledOtherwiseSql` read, as it goes after FROM. */
export const namingTableSql = (table: NamingTable): SQL => TABLE[table];

export interface NamingRecord {
  id: string;
  code: string;
  tenantId: string;
  /** The description itself, or the one a volume is of, if any. */
  descriptionId: string | null;
}

export interface WhoNames {
  /** The records that name each address, by the address as given. */
  byAddress: Map<string, NamingRecord[]>;
  /** How many rows at the addresses' hosts are spelled in another way. */
  otherSpellings: number;
}

/** Runs a read. */
export type ReadRows = (query: SQL) => Promise<Array<Record<string, unknown>>>;

/** Addresses per statement; each statement scans the table once. */
export const ADDRESSES_PER_READ = 300;

/** The records of a table, in any workspace, that name each of the addresses (module header). */
export async function whoNames(read: ReadRows, table: NamingTable, addresses: string[]): Promise<WhoNames> {
  const wanted = [...new Set(addresses)].filter((a) => a !== "");
  const keyOf = (address: string) => manifestObject(address) ?? bareAddress(address);
  const found = new Map<string, Map<string, NamingRecord>>(wanted.map((a) => [keyOf(a), new Map()]));
  let otherSpellings = 0;
  for (let i = 0; i < wanted.length; i += ADDRESSES_PER_READ) {
    const other = i === 0 ? spelledOtherwiseSql(table, wanted) : sql`0`;
    const rows = await read(sql`SELECT n.id AS id, n.reference_code AS code, n.tenant_id AS tenant_id, ${DESCRIPTION[table]} AS description_id, ${ADDRESS[table]} AS address, ${other} AS other
      FROM ${TABLE[table]} WHERE ${ADDRESS[table]} IS NOT NULL AND (${namesSql(table, wanted.slice(i, i + ADDRESSES_PER_READ))} OR ${other})`);
    for (const r of rows) {
      if (Number(r.other) === 1) otherSpellings += 1;
      found.get(keyOf(String(r.address)))?.set(String(r.id), { id: String(r.id), code: String(r.code), tenantId: String(r.tenant_id), descriptionId: r.description_id == null ? null : String(r.description_id) });
    }
  }
  return { byAddress: new Map(wanted.map((a) => [a, [...found.get(keyOf(a))!.values()]])), otherSpellings };
}

/** Those of the addresses that more than one description names. */
export async function sharedAddresses(read: ReadRows, addresses: string[]): Promise<string[]> {
  const { byAddress } = await whoNames(read, "descriptions", addresses);
  return [...byAddress].filter(([, records]) => records.length > 1).map(([address]) => address).sort();
}

/** The descriptions, in any workspace, that have one of the codes. */
export async function descriptionsWithCode(read: ReadRows, codes: string[]): Promise<Array<{ id: string; code: string }>> {
  if (codes.length === 0) return [];
  const rows = await read(sql`SELECT id, reference_code AS code FROM descriptions WHERE reference_code IN (SELECT value FROM json_each(${JSON.stringify([...new Set(codes)])}))`);
  return rows.map((r) => ({ id: String(r.id), code: String(r.code) }));
}

/** A description, a suffixed address made from its code, and the segment of the address that has the suffix. */
export interface SuffixedAddress {
  descriptionId: string;
  address: string;
  segment: string;
}

/**
 * The descriptions whose suffixed address is their own: no other
 * description, in any workspace, has the segment as its code or names the
 * address, and no volume in cataloguing of another record names it.
 */
export async function ownSuffixed(read: ReadRows, suffixed: SuffixedAddress[]): Promise<Set<string>> {
  if (suffixed.length === 0) return new Set();
  const addresses = suffixed.map((s) => s.address);
  const withCode = await descriptionsWithCode(read, suffixed.map((s) => s.segment));
  const naming = [await whoNames(read, "descriptions", addresses), await whoNames(read, "volumes", addresses)];
  const own = suffixed.filter(({ descriptionId, address, segment }) =>
    !withCode.some((d) => d.code === segment && d.id !== descriptionId)
    && naming.every(({ byAddress }) => byAddress.get(address)!.every((r) => r.descriptionId === descriptionId)));
  return new Set(own.map((s) => s.descriptionId));
}

// @version v0.12.0
