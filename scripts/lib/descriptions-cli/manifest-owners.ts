/**
 * Scripts — who else names or writes the manifests a change file replaces
 *
 * This module deals with the checks that keep an `update-manifest` row
 * (`./replace-manifests.ts`) to a manifest that is its record's alone,
 * and a suffixed address a `set-images` row gives
 * (`./given-addresses.ts`) to one that nothing names.
 * Who else names one is asked in `app/lib/manifest-address.ts`, as the
 * pipeline's publication and the catalogue publication ask it: in every
 * workspace, however the address is written.
 *
 * `readOwners` reads, for the manifests a file replaces:
 *   - the other descriptions that name one;
 *   - the volumes in cataloguing that name one (`volumes.manifest_url`),
 *     also when the volume is of the same record: promotion reads the
 *     volume's pages from that manifest when none are stored;
 *   - the pipeline's publications that hold one of the bucket keys
 *     (claimed, copying or published, of any workspace), as
 *     `canonicalHeldElsewhere` in `publish.server.ts` does, and the
 *     pipeline volumes of the records;
 *   - the manifests still to be written (`pending_manifests`) for one of
 *     the records, or to one of the bucket keys: the key stored, and the
 *     one of the code the description has now, for which the manifest is
 *     built again when the code has changed.
 * `ownersProblem` says why a row is refused, and `ownerGuards` holds the
 * same just before the first upload and when the SQL file is applied.
 *
 * `runningWriter` names a publication or a manifest refresh of the
 * federation that is running, either of which may write the same
 * manifests. A publish run counts while its last heartbeat is newer than
 * `PUBLISH_STALE_AFTER_MS`, as when a publish is started. The refresh is
 * known by its lock (`refreshLockKey`): a lock that is there and not
 * released counts as held, since the state of the workflow instance that
 * holds it cannot be read from here. A lock left by a stopped refresh is
 * taken over, and then released, by the next refresh of the federation.
 *
 * @version v0.12.0
 */

import { sql, type SQL } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { PUBLISH_STALE_AFTER_MS } from "../../../app/lib/export/publish-run";
import {
  ADDRESSES_PER_READ, namesSql, namingTableSql, spelledOtherwiseSql, whoNames, type NamingTable, type WhoNames,
} from "../../../app/lib/manifest-address";
import { refreshLockKey, type RefreshLock } from "../../../app/lib/pipeline/manifest-refresh";
import type { RowReader } from "../authority-links";
import { chunks, guard, idList, render } from "../authority-merges";
import { escapeSql } from "../sql";
import type { Place } from "./manifests";

const text = (v: unknown) => (v === null || v === undefined ? "" : String(v));

const dialect = new SQLiteSyncDialect();
/** A composed query as text, its parameters inlined, without the closing semicolon. */
const sqlText = (query: SQL) => render({ toSQL: () => dialect.sqlToQuery(query) }).slice(0, -1);

/** Runs the reads of `app/lib/manifest-address.ts`. */
export const readerOf = (rows: RowReader) => (query: SQL) => rows(sqlText(query));

/** A manifest a file replaces: its record, its address and its bucket key. `given` marks a first one, at an address no record names yet. */
export interface WrittenManifest {
  recordId: string;
  url: string;
  key: string;
  given?: true;
}

export interface Owners {
  descriptions: WhoNames;
  volumes: WhoNames;
  /** The bucket keys a publication of the pipeline holds. */
  publishedKeys: Set<string>;
  /** The records that have a pipeline volume. */
  volumeRecords: Set<string>;
  /** The records that have a manifest still to be written, and the bucket keys one will be written to, with its description's code. */
  pendingRecords: Set<string>;
  pendingKeys: Map<string, string>;
}

const HOLDS_KEY = "status IN ('claimed', 'copying', 'published')";
const PENDING = "pending_manifests p JOIN descriptions d ON d.id = p.description_id";
/** The bucket keys a manifest still to be written goes to (module header). */
const PENDING_KEYS = ["p.key_prefix || p.object_key", "p.key_prefix || 'iiif/' || d.reference_code || '/manifest.json'"];

export async function readOwners(rows: RowReader, place: Place, manifests: WrittenManifest[]): Promise<Owners> {
  const read = readerOf(rows);
  const urls = manifests.map((m) => m.url);
  const owners: Owners = {
    descriptions: await whoNames(read, "descriptions", urls), volumes: await whoNames(read, "volumes", urls),
    publishedKeys: new Set(), volumeRecords: new Set(), pendingRecords: new Set(), pendingKeys: new Map(),
  };
  for (const part of chunks(manifests, ADDRESSES_PER_READ)) {
    const keys = idList(part.map((m) => m.key));
    const ids = idList(part.map((m) => m.recordId));
    for (const r of await rows(`SELECT canonical_key FROM pipeline_publications WHERE canonical_key IN (${keys}) AND ${HOLDS_KEY}`)) owners.publishedKeys.add(text(r.canonical_key));
    for (const r of await rows(`SELECT description_id FROM pipeline_volumes WHERE description_id IN (${ids})`)) owners.volumeRecords.add(text(r.description_id));
    for (const r of await rows(`SELECT description_id FROM pending_manifests WHERE description_id IN (${ids})`)) owners.pendingRecords.add(text(r.description_id));
    for (const key of PENDING_KEYS) {
      for (const r of await rows(`SELECT ${key} AS k, d.reference_code AS code FROM ${PENDING} WHERE p.bucket = ${escapeSql(place.bucket)} AND ${key} IN (${keys})`)) {
        owners.pendingKeys.set(text(r.k), text(r.code));
      }
    }
  }
  return owners;
}

/** Why a record's manifest is not its own to write; null when it is. A pipeline volume of the record, or a manifest to be written for it, does not matter to a first one. */
export function ownersProblem(owners: Owners, m: WrittenManifest): string | null {
  const other = (owners.descriptions.byAddress.get(m.url) ?? []).find((x) => x.id !== m.recordId);
  if (other) return `the manifest at ${m.url} is also the manifest of ${other.code} (${other.id})`;
  const volume = (owners.volumes.byAddress.get(m.url) ?? [])[0];
  if (volume) return `the manifest at ${m.url} is the one the volume ${volume.code} (${volume.id}) in cataloguing takes its pages from`;
  if (owners.publishedKeys.has(m.key) || (!m.given && owners.volumeRecords.has(m.recordId))) return `the manifest at ${m.url} belongs to a pipeline volume, and the pipeline publishes it`;
  const pending = owners.pendingKeys.get(m.key);
  const ofRecord = !m.given && owners.pendingRecords.has(m.recordId);
  if (ofRecord || pending !== undefined) {
    return `a manifest ${ofRecord ? "of this record" : `of ${pending}`} is still to be written, and would replace the one at ${m.url}: write it first`;
  }
  return null;
}

export const OWNER_MESSAGES = {
  shared: "another description names a manifest the file writes",
  volume: "a volume in cataloguing takes its pages from a manifest the file writes",
  pipeline: "a manifest the file writes belongs to a pipeline volume",
  code: "a description has the code a suffixed address the file gives is made from",
  pending: "a manifest still to be written would replace one the file writes",
} as const;

/** `ownersProblem` for every manifest given, as guards; empty when there is none. */
export function ownerGuards(manifests: WrittenManifest[], place: Place, owners: Owners): string[] {
  if (manifests.length === 0) return [];
  const urls = manifests.map((m) => m.url);
  // Of the rows that can only be compared after decoding, as many as the plan read and compared.
  const otherwise = (table: NamingTable, message: string) =>
    guard(`(${sqlText(sql`SELECT count(*) FROM ${namingTableSql(table)} WHERE ${spelledOtherwiseSql(table, urls)}`)}) = ${owners[table].otherSpellings}`, message);
  const naming = (table: NamingTable, part: WrittenManifest[]) =>
    `(${sqlText(sql`SELECT count(*) FROM ${namingTableSql(table)} WHERE ${namesSql(table, part.map((m) => m.url))}`)})`;
  const out = [otherwise("descriptions", OWNER_MESSAGES.shared), otherwise("volumes", OWNER_MESSAGES.volume)];
  for (const part of chunks(manifests, ADDRESSES_PER_READ)) {
    const keys = idList(part.map((m) => m.key));
    const replaced = part.filter((m) => !m.given);
    const ids = idList(replaced.map((m) => m.recordId));
    // Each record names the address it replaces, which the guards on what was read hold, and none names a first one: one more is another description.
    out.push(guard(`${naming("descriptions", part)} = ${replaced.length}`, OWNER_MESSAGES.shared));
    out.push(guard(`${naming("volumes", part)} = 0`, OWNER_MESSAGES.volume));
    out.push(guard(`NOT EXISTS (SELECT 1 FROM pipeline_publications WHERE canonical_key IN (${keys}) AND ${HOLDS_KEY})`, OWNER_MESSAGES.pipeline));
    const given = part.filter((m) => m.given);
    if (given.length > 0) {
      out.push(guard(`NOT EXISTS (SELECT 1 FROM descriptions WHERE reference_code IN (${idList(given.map((m) => m.key.split("/").at(-2)!))}))`, OWNER_MESSAGES.code));
    }
    if (replaced.length > 0) {
      out.push(guard(`NOT EXISTS (SELECT 1 FROM pipeline_volumes WHERE description_id IN (${ids}))`, OWNER_MESSAGES.pipeline));
      out.push(guard(`NOT EXISTS (SELECT 1 FROM pending_manifests WHERE description_id IN (${ids}))`, OWNER_MESSAGES.pending));
    }
    for (const key of PENDING_KEYS) {
      out.push(guard(`NOT EXISTS (SELECT 1 FROM ${PENDING} WHERE p.bucket = ${escapeSql(place.bucket)} AND ${key} IN (${keys}))`, OWNER_MESSAGES.pending));
    }
  }
  return out;
}

/** Reads the object the refresh lock is kept in: its text, or null when there is none. Throws when neither can be told. */
export type ReadLock = (key: string) => Promise<string | null> | string | null;

/** The publication or manifest refresh of the tenant's federation that is running, in words; null when there is none. */
export async function runningWriter(rows: RowReader, tenantId: string, now: number, readLock: ReadLock): Promise<string | null> {
  const [f] = await rows(`SELECT f.id, f.slug FROM tenants t JOIN federations f ON f.id = t.federation_id WHERE t.id = ${escapeSql(tenantId)}`);
  if (!f) return null;
  const F = escapeSql(text(f.id));
  const [run] = await rows(
    `SELECT id FROM export_runs WHERE status IN ('pending', 'running') AND COALESCE(last_heartbeat_at, started_at, created_at) > ${now - PUBLISH_STALE_AFTER_MS} ` +
      `AND (federation_id = ${F} OR tenant_id IN (SELECT id FROM tenants WHERE federation_id = ${F})) LIMIT 1`,
  );
  if (run) return `a publication of the federation is running (${text(run.id)})`;
  const held = await readLock(refreshLockKey(text(f.slug)));
  if (held === null) return null;
  let lock: Partial<RefreshLock> | null = null;
  try {
    lock = JSON.parse(held) as Partial<RefreshLock> | null;
  } catch {
    lock = null;
  }
  return lock && lock.released_at !== undefined ? null : `a manifest refresh of the federation is running (${text(lock?.instance_id) || "its lock cannot be read"})`;
}

// @version v0.12.0
