/**
 * Description creation — the engine
 *
 * This module deals with creating catalogue descriptions from a
 * volume's approved entries ("Create descriptions" in the interface;
 * the code keeps the name "promote"). The description creation task
 * (`../tasks/kinds/promotion.server.ts`) uses it when its work is
 * applied; nothing else creates descriptions from entries.
 *
 * The work is split in three, so the writes can join one batch:
 *
 *   1. `planDescriptionCreation` reads and checks. It reads the entries
 *      chosen, the open description creation tasks covering them, the
 *      reference codes already used in the workspace, the volume, its
 *      pages and its parent description; every read by a list of ids or
 *      codes passes the list as one JSON parameter (`json_each`), so no
 *      read binds more than a handful of values whatever the number of
 *      entries. Each entry must be of the volume, an item, approved,
 *      without a description and covered by no open description creation
 *      task but the one the plan is for (`taskId`); each code must have
 *      the allowed form, appear once in the request and be unused in the
 *      workspace; the mapped fields must pass the workspace's descriptive
 *      standard; and the entry's pages must match some of the volume's
 *      (`no_pages` otherwise). An entry that already has its description
 *      is skipped; any other problem is reported for its entry. When the
 *      caller gives an entry's `updatedAt`, an entry edited since then is
 *      reported as `changed`, and so is one whose `entryFingerprint`
 *      differs from the one given, which a change under the same
 *      `updated_at` cannot pass; the fingerprint also covers the last
 *      page the entry reaches (`pages/entry-ends.ts`), which moves with
 *      the next entry's start, and the links
 *      a person wrote on the entry (`readEntryLinkStamps`), but not those
 *      a proposal approval wrote (`proposal_task_id` set). An entry with
 *      a link whose role the federation no longer approves is reported
 *      as `role_refused`, with the role (`refusedLinkRoles`); one with a
 *      link to a record not available in the workspace, or to one merged away,
 *      as `link_not_visible` (`hiddenLinkEntries`), since its description
 *      would name a record its workspace cannot open. An entry
 *      whose row, journal snapshot or
 *      stored manifest would not fit one JSON parameter on its own is
 *      refused (`entry_too_large`). The plan holds each new description's row
 *      as it will be stored, with its manifest address and
 *      `manifestPending` set, its manifest as built now with its object
 *      key, and the clock.
 *   2. `composeDescriptionCreation` turns a plan into a few set-based
 *      statements for the caller's batch. Every list goes as a JSON
 *      parameter, split so no parameter reaches `MAX_PARAM_BYTES`
 *      (`jsonChunks`), with one statement per part: the INSERT of the
 *      descriptions, each part placed after the parent's last child as
 *      its statement finds it; the versions of the descriptions that
 *      record a new code as a former one (`formerCodeHoldersFollow`); one
 *      `create` journal row per description, naming the task and its
 *      approver when there is a task; one `pending_manifests` row per
 *      description, holding its manifest and object key; a guard that no
 *      other open description creation task covers an entry
 *      (`ENTRIES_IN_TASK`); one UPDATE that moves every entry to
 *      `promoted` with its description, only while the entry is still
 *      approved, without a description and unchanged since the plan read
 *      it, and a guard that every entry moved, that the volume's pages
 *      are the ones the plan read and that each entry still ends on the
 *      page it did (`ENTRIES_CHANGED`); a
 *      guard that every link each entry holds, a proposal's included,
 *      names a record the workspace still sees (`LINKS_NOT_VISIBLE`); the
 *      copy of every link each entry holds to its new description, with
 *      its role, sequence, styling, attributes and certainty, and a
 *      `link` journal row each (a role no longer approved is written as
 *      NULL, which the role column refuses); and
 *      the parent's child count, up by the number created, and its
 *      version, only while the parent holds the place in the tree (root,
 *      depth and path) the plan copied into the new rows, with a guard
 *      that its row moved (`PARENT_CHANGED`). Each stored manifest names
 *      the task, and the destination (bucket, key prefix, address) it was
 *      built for. When the batch fails, D1 keeps none of it.
 *   3. `writePendingManifests` writes the stored manifests after the
 *      batch has committed, each to its stored key exactly as stored, and
 *      deletes the row and clears the description's mark of each one
 *      written. A manifest with no canvases is never written; nor is one
 *      whose destination (endpoint, bucket, prefix, address) is not the
 *      workspace's current one. A row is dropped only when its description
 *      is gone or no longer pending. A description that no longer holds the code its key was
 *      made from has its manifest rebuilt from D1 rows under its current
 *      code, by a retry a person runs. Each write holds the key's lease
 *      (`manifest_write_leases`), so two of Fisqua's writes never write
 *      one key at once; the media pipeline's manifest writes do not take
 *      part. A run makes about three D1 calls per manifest and stops at
 *      the call budget it is given, leaving the rest `deferred`. A row that is not written keeps the reason. A stored manifest
 *      goes with its description (`ON DELETE CASCADE`).
 *      Before the entries move, the batch also checks each entry's fields,
 *      and the links a person wrote on it, against the ones the plan read
 *      (`ENTRIES_CHANGED`), whatever its `updated_at` says.
 *
 * `pendingManifestCount` counts the stored manifests of a task or under a
 * parent description; `listPendingManifests` lists the workspace's.
 *
 * `getVolumesWithPromotableEntries` lists the workspace's volumes with
 * entries ready, with their counts, in one grouped read.
 *
 * Every read and write is scoped by the workspace. A request is capped at
 * `MAX_BATCH_SIZE` entries.
 *
 * @version v0.12.0
 */
import { and, eq, getTableColumns, isNull, sql, type SQL } from "drizzle-orm";
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { z } from "zod/v4";
import { changelog, descriptionEntities, descriptionPlaces, descriptions, entries, federations, manifestWriteLeases, pendingManifests, taskRecords, tasks, tenants, volumePages, volumes } from "../../db/schema";
import { OPEN_TASK_STATES, PROMOTION_KIND } from "../tasks/types";
import { mapEntryToDescription } from "./field-mapping";
import { nextVersionSql } from "../record-version.server";
import { formerCodeHoldersFollow } from "../export/former-codes.server";
import { entryEndsSql, readEntryEnds } from "../pages/entry-ends.server";
import { ownSuffixed } from "../manifest-address";
import { buildDocumentManifest, manifestObjectPath, ownManifestSegment } from "./manifest-builder";
import { parseManifest } from "../iiif.server";
import { descriptionValidatorFor } from "../standards/validator-factory";
import { composeBatchGuard, isBatchGuardError } from "../batch-guard.server";
import { composeJournalEntry, composeStoredLinkJournal, createSnapshotDiff, storedRowOf, UUID_V4_SQL } from "../stewardship.server";
import type { Standard } from "../standards/types";
import type { VolumePage } from "./types";
import { ManifestNotSentError, type ManifestWriter } from "../pipeline/canonical.server";

/** At most this many entries are created in one request or one task. */
export const MAX_BATCH_SIZE = 200;

/** The guard code that refuses to record a manifest write whose lease, stored row, code or address changed. */
const MANIFEST_STANDING = "manifest_standing";

/** The guard code that stops the batch when an entry did not move. */
export const ENTRIES_CHANGED = "entries_changed";

/** The guard code that stops the batch when another open description creation task covers an entry. */
export const ENTRIES_IN_TASK = "entries_in_task";
/** The guard code of a creation whose entries link a record the workspace no longer sees. */
export const LINKS_NOT_VISIBLE = "links_not_visible";

/**
 * The guard code that stops the batch when the parent description's count
 * was not moved: the parent is gone, or moved since the plan read its
 * place in the tree.
 */
export const PARENT_CHANGED = "parent_changed";

/**
 * Each JSON parameter of the batch stays under this many bytes (D1 takes
 * a string of at most 2,000,000): the rows go in as many statements as
 * that takes, in the same batch.
 */
export const MAX_PARAM_BYTES = 1_500_000;

/**
 * Reference code validation: Unicode letters, digits and hyphens, at most
 * 50 characters. `\p{L}` admits Spanish, Portuguese, French and Catalan
 * diacritics, so a code like `Tutela-Niño` needs no ASCII fold.
 */
export const REFERENCE_CODE_PATTERN = /^[\p{L}\p{N}-]{1,50}$/u;

/** At most this many ids go in one statement that clears the manifest marks. */
const CLEAR_CHUNK = 500;

/** The UTF-8 length of a string. */
const byteLength = (s: string) => new TextEncoder().encode(s).length;

/**
 * Items as JSON arrays, each under `MAX_PARAM_BYTES` bytes, in order. An
 * item longer than that on its own goes alone.
 */
export function jsonChunks(items: readonly unknown[], limit = MAX_PARAM_BYTES): string[] {
  const out: string[] = [];
  let current: string[] = [];
  let size = 2;
  for (const item of items) {
    const text = JSON.stringify(item);
    const len = byteLength(text) + 1;
    if (current.length > 0 && size + len > limit) {
      out.push(`[${current.join(",")}]`);
      current = [];
      size = 2;
    }
    current.push(text);
    size += len;
  }
  if (current.length > 0) out.push(`[${current.join(",")}]`);
  return out;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * A refusal of the whole request. `message` is a stable token, never
 * prose: the route maps it to a locale key, with `detail` carrying the
 * values.
 */
export class PromotionError extends Error {
  constructor(
    token: "batch_too_large" | "volume_not_found" | "no_matching_description" | "entries_changed" | "reference_code_taken",
    readonly detail: Record<string, string | number> = {},
  ) {
    super(token);
    this.name = "PromotionError";
  }
}

/** Why one entry cannot have its description created. */
export type EntryProblem =
  | "invalid_code"
  | "duplicate_code"
  | "code_taken"
  | "not_found"
  | "other_volume"
  | "not_item"
  | "not_approved"
  | "changed"
  | "standard"
  | "in_task"
  | "no_pages"
  | "entry_too_large"
  | "role_refused"
  | "link_not_visible";

export interface ChosenEntry {
  entryId: string;
  referenceCode: string;
  /** The entry's `updated_at` as the person saw it; an entry edited since is `changed`. */
  updatedAt?: number;
  /** The entry's `entryFingerprint` as the person saw it; an entry whose fields differ now is `changed`. */
  fingerprint?: string;
}

/**
 * Where the workspace's manifests go: the storage endpoint, the bucket,
 * the key prefix under it, and the public address the manifests' ids are
 * built under.
 */
export interface ManifestTarget {
  endpoint: string;
  bucket: string;
  keyPrefix: string;
  /** `{manifest_base_url}/{slug}`, without a trailing slash. */
  manifestBaseUrl: string;
}

export interface PlanArgs {
  tenantId: string;
  volumeId: string;
  entries: readonly ChosenEntry[];
  standard: Standard;
  /** Where the manifests go; each stored manifest names it. */
  destination: ManifestTarget;
  /** Who creates the descriptions: a task's doer. */
  userId: string;
  /** The description creation task the plan is for; any other open one covering an entry refuses it. */
  taskId?: string;
  now?: number;
}

export interface PlannedDescription {
  entryId: string;
  /** The entry's `updated_at` as the plan read it. */
  entryUpdatedAt: number;
  /** The last page the entry reached as the plan read the outline; the batch refuses one that ends elsewhere. */
  lastPage: number;
  descriptionId: string;
  referenceCode: string;
  /** The row as it will be stored, by field name; its position is set when the batch runs. */
  row: Record<string, unknown>;
  /** The manifest's key under the workspace's part of the manifest bucket. */
  objectKey: string;
  /** The manifest, built from the entry's pages and the volume's. */
  manifest: object;
  /** The entry's fingerprinted fields by column name as the plan read them; the batch refuses an entry that differs. */
  entryValues: Record<string, unknown>;
  /** The links a person wrote on the entry as the plan read them; the batch refuses an entry whose links differ. */
  entryLinks: EntryLinkStamp;
}

export interface CreationPlan {
  tenantId: string;
  /** The workspace's federation, whose link roles the copied links must hold approved. */
  federationId: string;
  /** The task the plan is for, if any. */
  taskId: string | null;
  volumeId: string;
  /** The revision of the volume's pages the manifests were built from; the batch refuses pages changed since. */
  pagesRevision: number;
  parentId: string;
  /** The parent's place in the tree as the plan read it; the batch refuses a parent moved since. */
  parentPlace: { rootDescriptionId: string | null; depth: number; pathCache: string | null };
  destination: ManifestTarget;
  now: number;
  rows: PlannedDescription[];
  skipped: Array<{ entryId: string; referenceCode: string; descriptionId: string }>;
  errors: Array<{ entryId: string; problem: EntryProblem; detail?: string }>;
}

export interface VolumeWithCount {
  id: string;
  name: string;
  referenceCode: string;
  promotableCount: number;
}

/** `column IN (the list)`, the list bound as one JSON parameter. */
const inJson = (column: SQL | { getSQL(): SQL } | unknown, list: readonly string[]) =>
  sql`${column} IN (SELECT value FROM json_each(${JSON.stringify(list)}))`;

// ---------------------------------------------------------------------------
// Reads for the page
// ---------------------------------------------------------------------------

/** The workspace's volumes with at least one entry ready (an approved item without a description), with their counts. */
export async function getVolumesWithPromotableEntries(db: DrizzleD1Database<any>, tenantId: string): Promise<VolumeWithCount[]> {
  const rows = await db
    .select({ id: volumes.id, name: volumes.name, referenceCode: volumes.referenceCode, promotableCount: sql<number>`count(${entries.id})` })
    .from(volumes)
    .innerJoin(entries, and(eq(entries.volumeId, volumes.id), eq(entries.tenantId, tenantId)))
    .where(and(eq(volumes.tenantId, tenantId), eq(entries.type, "item"), eq(entries.descriptionStatus, "approved"), isNull(entries.promotedDescriptionId)))
    .groupBy(volumes.id)
    .orderBy(volumes.referenceCode)
    .all();
  return rows.map((r) => ({ ...r, promotableCount: Number(r.promotableCount) }));
}

/** A volume's entries ready to have their descriptions created, and those that have them. */
export async function getPromotableEntries(
  db: DrizzleD1Database<any>,
  tenantId: string,
  volumeId: string,
): Promise<{ promotable: Array<typeof entries.$inferSelect>; alreadyPromoted: Array<typeof entries.$inferSelect> }> {
  const rows = await db
    .select()
    .from(entries)
    .where(and(eq(entries.tenantId, tenantId), eq(entries.volumeId, volumeId), eq(entries.type, "item")))
    .orderBy(entries.position)
    .all();
  return {
    promotable: rows.filter((e) => e.descriptionStatus === "approved" && e.promotedDescriptionId === null),
    alreadyPromoted: rows.filter((e) => e.descriptionStatus === "promoted" && e.promotedDescriptionId !== null),
  };
}

/**
 * The workspace's manifest destination, read from its federation, as the
 * storage destination builds it (endpoint, bucket, `{slug}/`,
 * `{manifest_base_url}/{slug}`); null when the endpoint, the bucket or
 * the address is not set.
 */
/** The destination a request looked up before an approval, by its database (`presetManifestTarget`). */
const presetTargets = new WeakMap<object, ManifestTarget>();

/**
 * Names the destination the request already looked up, so the creation
 * planner builds the manifests for the one the request writes them to,
 * and a destination changed between the two lookups cannot follow a
 * commit with a refusal.
 */
export function presetManifestTarget(db: DrizzleD1Database<any>, target: ManifestTarget): void {
  presetTargets.set(db, { endpoint: target.endpoint, bucket: target.bucket, keyPrefix: target.keyPrefix, manifestBaseUrl: target.manifestBaseUrl });
}

/** The destination the request named, else the workspace's as read now. */
export async function manifestTargetForApply(db: DrizzleD1Database<any>, tenantId: string): Promise<ManifestTarget | null> {
  return presetTargets.get(db) ?? manifestTargetFor(db, tenantId);
}

export async function manifestTargetFor(db: DrizzleD1Database<any>, tenantId: string): Promise<ManifestTarget | null> {
  const row = await db
    .select({ base: federations.manifestBaseUrl, bucket: federations.manifestBucket, endpoint: federations.manifestEndpoint, slug: tenants.slug })
    .from(tenants)
    .innerJoin(federations, eq(federations.id, tenants.federationId))
    .where(eq(tenants.id, tenantId))
    .get();
  if (!row?.base || !row.bucket || !row.endpoint) return null;
  return { endpoint: row.endpoint, bucket: row.bucket, keyPrefix: `${row.slug}/`, manifestBaseUrl: `${row.base.replace(/\/+$/, "")}/${row.slug}` };
}

/** The fields of an entry its description and manifest are built from. */
const FINGERPRINT_FIELDS = [
  "type",
  "title",
  "translatedTitle",
  "resourceType",
  "dateExpression",
  "dateStart",
  "dateEnd",
  "extent",
  "scopeContent",
  "language",
  "descriptionNotes",
  "internalNotes",
  "descriptionLevel",
  "startPage",
  "startY",
  "endPage",
  "endY",
] as const;

/**
 * A SHA-256 of the fields an entry's description and manifest are built
 * from, and of the links a person wrote on it, so a change is seen even
 * when the entry's `updated_at` did not move.
 */
const ENTRY_COLUMNS = getTableColumns(entries) as Record<string, { name: string }>;

/** The entry's fingerprinted fields by column name, as the batch compares them. */
function entryValues(entry: typeof entries.$inferSelect): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of FINGERPRINT_FIELDS) out[ENTRY_COLUMNS[f].name] = entry[f] ?? null;
  return out;
}

/** An entry's people and places, by column name, ordered by id. */
export interface EntryLinkStamp {
  ee: Record<string, unknown>[];
  ep: Record<string, unknown>[];
}

/** The columns of an entry's links that its description copies and the batch compares. */
const ENTITY_LINK_COLUMNS = ["id", "entity_id", "role", "role_note", "role_raw", "sequence", "honorific", "name_as_recorded", "attributes", "attribution_certainty"] as const;
const PLACE_LINK_COLUMNS = ["id", "place_id", "role", "role_note", "role_raw", "attribution_certainty"] as const;

/**
 * The links a person wrote on each entry (`proposal_task_id` NULL), by
 * entry. A link a proposal approval wrote is left out: it never makes a
 * creation refuse, and is copied all the same.
 */
export async function readEntryLinkStamps(db: DrizzleD1Database<any>, tenantId: string, entryIds: readonly string[]): Promise<Map<string, EntryLinkStamp>> {
  const out = new Map<string, EntryLinkStamp>();
  if (entryIds.length === 0) return out;
  const ids = JSON.stringify(entryIds);
  const read = async (table: "entry_entities" | "entry_places", columns: readonly string[], key: "ee" | "ep") => {
    const rows = await db.all<Record<string, unknown>>(
      sql`SELECT entry_id, ${sql.raw(columns.map((c) => `"${c}"`).join(", "))} FROM ${sql.raw(table)}
          WHERE tenant_id = ${tenantId} AND proposal_task_id IS NULL AND entry_id IN (SELECT value FROM json_each(${ids})) ORDER BY id`,
    );
    for (const r of rows) {
      const entryId = String(r.entry_id);
      const stamp = out.get(entryId) ?? { ee: [], ep: [] };
      const link: Record<string, unknown> = {};
      for (const c of columns) link[c] = r[c] ?? null;
      stamp[key].push(link);
      out.set(entryId, stamp);
    }
  };
  await read("entry_entities", ENTITY_LINK_COLUMNS, "ee");
  await read("entry_places", PLACE_LINK_COLUMNS, "ep");
  return out;
}

/**
 * The entry's fingerprint. `lastPage` is the last page it reaches
 * (`readEntryEnds`): it counts for an entry with no end of its own,
 * whose pages change when the next entry's start moves. The links count
 * only when the entry has some.
 */
export async function entryFingerprint(entry: typeof entries.$inferSelect, lastPage: number, links?: EntryLinkStamp): Promise<string> {
  const text = JSON.stringify([
    ...FINGERPRINT_FIELDS.map((f) => entry[f] ?? null),
    ...(entry.endPage === null ? [{ lastPage }] : []),
    ...(links && (links.ee.length > 0 || links.ep.length > 0) ? [links] : []),
  ]);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The roles of each entry's links, a proposal's included, that the
 * federation's lists no longer approve, by entry.
 */
export async function refusedLinkRoles(db: DrizzleD1Database<any>, tenantId: string, federationId: string, entryIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (entryIds.length === 0) return out;
  const ids = JSON.stringify(entryIds);
  const rows = await db.all<{ entry_id: string; role: string }>(
    sql`SELECT DISTINCT x.entry_id, x.role FROM entry_entities x WHERE x.tenant_id = ${tenantId} AND x.entry_id IN (SELECT value FROM json_each(${ids}))
          AND NOT EXISTS (SELECT 1 FROM vocabulary_values v WHERE v.federation_id = ${federationId} AND v.list = 'entity_role' AND v.code = x.role AND v.status = 'approved')
        UNION
        SELECT DISTINCT x.entry_id, x.role FROM entry_places x WHERE x.tenant_id = ${tenantId} AND x.entry_id IN (SELECT value FROM json_each(${ids}))
          AND NOT EXISTS (SELECT 1 FROM vocabulary_values v WHERE v.federation_id = ${federationId} AND v.list = 'place_role' AND v.code = x.role AND v.status = 'approved')`,
  );
  for (const r of rows) out.set(r.entry_id, [...(out.get(r.entry_id) ?? []), r.role]);
  return out;
}

/**
 * The entries, among those given, with a link to a record not available
 * in the workspace (owned by another workspace) or to one merged away.
 */
export async function hiddenLinkEntries(db: DrizzleD1Database<any>, tenantId: string, federationId: string, entryIds: readonly string[]): Promise<Set<string>> {
  if (entryIds.length === 0) return new Set();
  const ids = JSON.stringify(entryIds);
  const rows = await db.all<{ entry_id: string }>(
    sql`SELECT DISTINCT x.entry_id FROM entry_entities x JOIN entities r ON r.id = x.entity_id
          WHERE x.tenant_id = ${tenantId} AND x.entry_id IN (SELECT value FROM json_each(${ids}))
            AND (r.merged_into IS NOT NULL OR r.federation_id <> ${federationId} OR (r.tenant_id IS NOT NULL AND r.tenant_id <> ${tenantId}))
        UNION
        SELECT DISTINCT x.entry_id FROM entry_places x JOIN places r ON r.id = x.place_id
          WHERE x.tenant_id = ${tenantId} AND x.entry_id IN (SELECT value FROM json_each(${ids}))
            AND (r.merged_into IS NOT NULL OR r.federation_id <> ${federationId} OR (r.tenant_id IS NOT NULL AND r.tenant_id <> ${tenantId}))`,
  );
  return new Set(rows.map((r) => r.entry_id));
}

// ---------------------------------------------------------------------------
// 1. Plan
// ---------------------------------------------------------------------------

export async function planDescriptionCreation(db: DrizzleD1Database<any>, args: PlanArgs): Promise<CreationPlan> {
  const { tenantId, volumeId, standard, destination, userId } = args;
  const manifestBaseUrl = destination.manifestBaseUrl;
  const now = args.now ?? Date.now();
  if (args.entries.length > MAX_BATCH_SIZE) throw new PromotionError("batch_too_large", { max: MAX_BATCH_SIZE });
  const validator = descriptionValidatorFor(standard, "item");
  const errors: CreationPlan["errors"] = [];
  const skipped: CreationPlan["skipped"] = [];

  // Each code: its form, and once in the request.
  const uses = new Map<string, number>();
  for (const e of args.entries) uses.set(e.referenceCode, (uses.get(e.referenceCode) ?? 0) + 1);
  const candidates: ChosenEntry[] = [];
  for (const e of args.entries) {
    if (!REFERENCE_CODE_PATTERN.test(e.referenceCode)) errors.push({ entryId: e.entryId, problem: "invalid_code", detail: e.referenceCode });
    else if (uses.get(e.referenceCode)! > 1) errors.push({ entryId: e.entryId, problem: "duplicate_code", detail: e.referenceCode });
    else candidates.push(e);
  }

  const volume = await db.select().from(volumes).where(and(eq(volumes.tenantId, tenantId), eq(volumes.id, volumeId))).get();
  if (!volume) throw new PromotionError("volume_not_found", { id: volumeId });

  const loaded = candidates.length
    ? await db.select().from(entries).where(and(eq(entries.tenantId, tenantId), inJson(entries.id, candidates.map((e) => e.entryId)))).all()
    : [];
  const byId = new Map(loaded.map((e) => [e.id, e]));
  const stamps = await readEntryLinkStamps(db, tenantId, loaded.map((e) => e.id));
  const ends = loaded.length > 0 ? await readEntryEnds(db, tenantId, volumeId) : new Map<string, number>();
  const noLinks: EntryLinkStamp = { ee: [], ep: [] };
  const ready: Array<{ entry: typeof entries.$inferSelect; referenceCode: string }> = [];
  for (const c of candidates) {
    const entry = byId.get(c.entryId);
    if (!entry) errors.push({ entryId: c.entryId, problem: "not_found" });
    else if (entry.volumeId !== volumeId) errors.push({ entryId: c.entryId, problem: "other_volume" });
    else if (entry.type !== "item") errors.push({ entryId: c.entryId, problem: "not_item" });
    else if (entry.descriptionStatus === "promoted" && entry.promotedDescriptionId) {
      skipped.push({ entryId: c.entryId, referenceCode: c.referenceCode, descriptionId: entry.promotedDescriptionId });
    } else if (entry.descriptionStatus !== "approved" || entry.promotedDescriptionId !== null) errors.push({ entryId: c.entryId, problem: "not_approved" });
    else if (c.updatedAt !== undefined && c.updatedAt !== entry.updatedAt) errors.push({ entryId: c.entryId, problem: "changed" });
    else if (c.fingerprint !== undefined && c.fingerprint !== (await entryFingerprint(entry, ends.get(entry.id) as number, stamps.get(entry.id)))) errors.push({ entryId: c.entryId, problem: "changed" });
    else ready.push({ entry, referenceCode: c.referenceCode });
  }

  // Entries another open description creation task covers.
  if (ready.length > 0) {
    const covered = await db
      .select({ id: taskRecords.recordId })
      .from(taskRecords)
      .innerJoin(tasks, eq(tasks.id, taskRecords.taskId))
      .where(
        and(
          eq(taskRecords.recordType, "entry"),
          inJson(taskRecords.recordId, ready.map((r) => r.entry.id)),
          eq(tasks.tenantId, tenantId),
          eq(tasks.kind, PROMOTION_KIND),
          sql`${tasks.state} IN (SELECT value FROM json_each(${JSON.stringify(OPEN_TASK_STATES)}))`,
          sql`${tasks.id} <> ${args.taskId ?? ""}`,
        ),
      )
      .all();
    const inTask = new Set(covered.map((r) => r.id));
    for (let i = ready.length - 1; i >= 0; i -= 1) {
      if (inTask.has(ready[i].entry.id)) {
        errors.push({ entryId: ready[i].entry.id, problem: "in_task" });
        ready.splice(i, 1);
      }
    }
  }

  // Every link the entry holds, a proposal's included, is copied with its role, which the federation must still approve.
  const tenant = await db.select({ federationId: tenants.federationId }).from(tenants).where(eq(tenants.id, tenantId)).get();
  if (!tenant) throw new PromotionError("volume_not_found", { id: volumeId });
  const federationId = tenant.federationId;
  if (ready.length > 0) {
    const refused = await refusedLinkRoles(db, tenantId, federationId, ready.map((r) => r.entry.id));
    for (let i = ready.length - 1; i >= 0; i -= 1) {
      const roles = refused.get(ready[i].entry.id);
      if (roles) {
        for (const role of roles) errors.push({ entryId: ready[i].entry.id, problem: "role_refused", detail: role });
        ready.splice(i, 1);
      }
    }
  }
  // A link to a record not available in the workspace is not carried into a description.
  if (ready.length > 0) {
    const hidden = await hiddenLinkEntries(db, tenantId, federationId, ready.map((r) => r.entry.id));
    for (let i = ready.length - 1; i >= 0; i -= 1) {
      if (hidden.has(ready[i].entry.id)) {
        errors.push({ entryId: ready[i].entry.id, problem: "link_not_visible" });
        ready.splice(i, 1);
      }
    }
  }

  // Codes already used in the workspace (`desc_ref_code_idx` is per workspace).
  const taken = new Set<string>();
  if (ready.length > 0) {
    const rows = await db
      .select({ code: descriptions.referenceCode })
      .from(descriptions)
      .where(and(eq(descriptions.tenantId, tenantId), inJson(descriptions.referenceCode, ready.map((r) => r.referenceCode))))
      .all();
    for (const r of rows) taken.add(r.code);
  }

  // The parent is the volume's own description: the one it is anchored to
  // (`volumes.description_id`) when set, else the one with the volume's
  // code. A volume's code can be edited after it was anchored, so the
  // anchor wins.
  const parent = await db
    .select()
    .from(descriptions)
    .where(and(eq(descriptions.tenantId, tenantId), volume.descriptionId ? eq(descriptions.id, volume.descriptionId) : eq(descriptions.referenceCode, volume.referenceCode)))
    .get();
  if (!parent) throw new PromotionError("no_matching_description", { code: volume.referenceCode });

  // The volume's pages, from which each manifest is built now and stored with its description.
  const pages = ready.length > 0 ? await volumePagesOf(db, tenantId, volumeId).catch(() => [] as VolumePage[]) : [];

  const rows: PlannedDescription[] = [];
  for (const { entry, referenceCode } of ready) {
    if (taken.has(referenceCode)) {
      errors.push({ entryId: entry.id, problem: "code_taken", detail: referenceCode });
      continue;
    }
    const mapped = mapEntryToDescription(
      {
        entry,
        volumeReferenceCode: volume.referenceCode,
        assignedReferenceCode: referenceCode,
        repositoryId: parent.repositoryId,
        parentDescriptionId: parent.id,
        rootDescriptionId: parent.rootDescriptionId ?? parent.id,
        parentDepth: parent.depth,
        parentPathCache: parent.pathCache ?? "",
        lastPage: ends.get(entry.id) as number,
        userId,
        tenantId,
      },
      standard,
    );
    // The workspace's standard is checked before anything is written.
    const parsed = validator.safeParse(mapped.description);
    if (!parsed.success) {
      const fields = Object.keys(z.flattenError(parsed.error).fieldErrors).join(", ") || "validation failed";
      errors.push({ entryId: entry.id, problem: "standard", detail: fields });
      continue;
    }
    const manifest = buildDocumentManifest(mapped.manifestSpec, pages, `${manifestBaseUrl}/iiif`) as { items?: unknown[] };
    if (!Array.isArray(manifest.items) || manifest.items.length === 0) {
      errors.push({ entryId: entry.id, problem: "no_pages" });
      continue;
    }
    const descriptionId = crypto.randomUUID();
    const planned: PlannedDescription = {
      entryId: entry.id,
      entryUpdatedAt: entry.updatedAt,
      lastPage: ends.get(entry.id) as number,
      descriptionId,
      referenceCode,
      objectKey: manifestObjectPath(referenceCode),
      manifest,
      entryValues: entryValues(entry),
      entryLinks: stamps.get(entry.id) ?? noLinks,
      row: storedRowOf(descriptions, {
        ...mapped.description,
        id: descriptionId,
        iiifManifestUrl: `${manifestBaseUrl}/${manifestObjectPath(referenceCode)}`,
        manifestPending: true,
        createdAt: now,
        updatedAt: now,
      }),
    };
    // Each of its bound values, as the batch encodes them, must fit one parameter on its own.
    if (boundItems(planned).some((item) => byteLength(JSON.stringify(item)) + 2 > MAX_PARAM_BYTES)) {
      errors.push({ entryId: entry.id, problem: "entry_too_large" });
      continue;
    }
    rows.push(planned);
  }
  return {
    tenantId,
    federationId,
    taskId: args.taskId ?? null,
    volumeId,
    pagesRevision: volume.pagesRevision,
    parentId: parent.id,
    parentPlace: { rootDescriptionId: parent.rootDescriptionId, depth: parent.depth, pathCache: parent.pathCache },
    destination,
    now,
    rows,
    skipped,
    errors,
  };
}

// ---------------------------------------------------------------------------
// 2. Compose
// ---------------------------------------------------------------------------

/** Who the journal rows name: the doer, and with a task, the task and its approver. */
export interface CreationJournal {
  userId: string;
  taskId?: string | null;
  reviewedBy?: string | null;
}

const DESCRIPTION_COLUMNS = getTableColumns(descriptions) as Record<string, { name: string }>;
const PENDING_KEYS = Object.keys(getTableColumns(pendingManifests));

/**
 * One planned description's items in the batch's four JSON parameters,
 * as the batch encodes them: its row by column name, its journal
 * snapshot, its stored manifest, and its entry's fields and links as read.
 */
function boundItems(
  r: PlannedDescription,
): [Record<string, unknown>, { id: string; diff: string }, { d: string; k: string; b: string }, { e: string; v: Record<string, unknown>; ee: Record<string, unknown>[]; ep: Record<string, unknown>[] }] {
  const row: Record<string, unknown> = {};
  for (const k of Object.keys(DESCRIPTION_COLUMNS)) if (k !== "position") row[DESCRIPTION_COLUMNS[k].name] = jsonValue(r.row[k]);
  return [
    row,
    { id: r.descriptionId, diff: JSON.stringify(createSnapshotDiff(r.row)) },
    { d: r.descriptionId, k: r.objectKey, b: JSON.stringify(r.manifest) },
    { e: r.entryId, v: r.entryValues, ee: r.entryLinks.ee, ep: r.entryLinks.ep },
  ];
}
const CHANGELOG_KEYS = Object.keys(getTableColumns(changelog));

/** A stored value as JSON carries it: booleans as 1 and 0, so the insert reads integers back. */
const jsonValue = (v: unknown) => (typeof v === "boolean" ? (v ? 1 : 0) : (v ?? null));

/** `SELECT` values in the table's column order, which is the order `insert().select()` names them. */
function inColumnOrder(keys: readonly string[], values: Record<string, SQL>, table: string): SQL {
  return sql.join(
    keys.map((k) => {
      if (!values[k]) throw new Error(`No value for ${table}.${k}`);
      return values[k];
    }),
    sql`, `,
  );
}

/**
 * The copy of each entry's links to its new description, by the moves'
 * JSON (`{ e, d }` per entry), and their `link` journal rows: every
 * description the batch creates is new, so its links are the ones
 * copied here.
 */
function composeLinkCarryOver(db: DrizzleD1Database<any>, plan: CreationPlan, movesJson: string, journal: CreationJournal): BatchItem<"sqlite">[] {
  const approved = (list: string) =>
    sql`(SELECT v.code FROM vocabulary_values v WHERE v.federation_id = ${plan.federationId} AND v.list = ${list} AND v.code = x.role AND v.status = 'approved')`;
  const moved = sql`json_each(${movesJson}) j JOIN `;
  const created = sql`(SELECT json_extract(value, '$.d') FROM json_each(${movesJson}))`;
  const linkJournal = { userId: journal.userId, now: plan.now, taskId: journal.taskId ?? null, reviewedBy: journal.reviewedBy ?? null };
  return [
    db.insert(descriptionEntities).select(
      sql`SELECT ${UUID_V4_SQL}, json_extract(j.value, '$.d'), x.entity_id, ${approved("entity_role")}, x.role_note, x.role_raw, x.sequence, x.honorific, x.name_as_recorded, ${plan.now}, NULL, NULL, x.attributes, x.attribution_certainty
          FROM ${moved}entry_entities x ON x.entry_id = json_extract(j.value, '$.e') AND x.tenant_id = ${plan.tenantId} ORDER BY x.entry_id, x.sequence`,
    ),
    composeStoredLinkJournal(db, { ...linkJournal, junction: "entity", where: sql`${descriptionEntities.descriptionId} IN ${created}`, kind: "link" }),
    db.insert(descriptionPlaces).select(
      sql`SELECT ${UUID_V4_SQL}, json_extract(j.value, '$.d'), x.place_id, ${approved("place_role")}, x.role_note, x.role_raw, ${plan.now}, x.attribution_certainty
          FROM ${moved}entry_places x ON x.entry_id = json_extract(j.value, '$.e') AND x.tenant_id = ${plan.tenantId}`,
    ),
    composeStoredLinkJournal(db, { ...linkJournal, junction: "place", where: sql`${descriptionPlaces.descriptionId} IN ${created}`, kind: "link" }),
  ];
}

/** The plan's statements, in the order the batch runs them (module header); none when the plan has no rows. */
export function composeDescriptionCreation(db: DrizzleD1Database<any>, plan: CreationPlan, journal: CreationJournal): BatchItem<"sqlite">[] {
  if (plan.rows.length === 0) return [];
  const keys = Object.keys(DESCRIPTION_COLUMNS);
  const statements: BatchItem<"sqlite">[] = [];

  // Every row by column name, with its place in its part, in parts under the parameter limit.
  // Each part's positions follow the parent's last child as its statement finds it, so parts follow each other.
  const firstFree = sql`(SELECT coalesce(max(p.position), -1) + 1 FROM descriptions p WHERE p.tenant_id = ${plan.tenantId} AND p.parent_id = ${plan.parentId})`;
  const rowItems = plan.rows.map((r) => boundItems(r)[0]);
  for (const part of jsonChunks(rowItems)) {
    const values: Record<string, SQL> = {};
    for (const k of keys) {
      values[k] = k === "position" ? sql`${firstFree} + j.key` : sql.raw(`json_extract(j.value, '$."${DESCRIPTION_COLUMNS[k].name}"')`);
    }
    statements.push(db.insert(descriptions).select(sql`SELECT ${inColumnOrder(keys, values, "descriptions")} FROM json_each(${part}) j ORDER BY j.key`));
  }

  const holders = formerCodeHoldersFollow(db, plan.tenantId, plan.rows.map((r) => r.referenceCode), plan.now);
  if (holders) statements.push(holders);

  // One `create` row per description: the stored row's snapshot, with the position the insert gave it.
  const diffItems = plan.rows.map((r) => boundItems(r)[1]);
  for (const part of jsonChunks(diffItems)) {
    const journalValues: Record<string, SQL> = {
      id: UUID_V4_SQL,
      recordId: sql`d.id`,
      recordType: sql`'description'`,
      userId: sql`${journal.userId}`,
      note: sql`NULL`,
      diff: sql`json_set(json_extract(j.value, '$.diff'), '$.position', json_object('old', NULL, 'new', d.position))`,
      runId: sql`NULL`,
      kind: sql`'create'`,
      createdAt: sql`${plan.now}`,
      actedAs: sql`NULL`,
      decisionId: sql`NULL`,
      taskId: sql`${journal.taskId ?? null}`,
      reviewedBy: sql`${journal.reviewedBy ?? null}`,
      citedTaskId: sql`NULL`,
    };
    statements.push(
      db
        .insert(changelog)
        .select(
          sql`SELECT ${inColumnOrder(CHANGELOG_KEYS, journalValues, "changelog")} FROM json_each(${part}) j JOIN descriptions d ON d.id = json_extract(j.value, '$.id') AND d.tenant_id = ${plan.tenantId}`,
        ),
    );
  }

  // Each manifest as built now, stored until it is written after the batch.
  const manifestItems = plan.rows.map((r) => boundItems(r)[2]);
  const dest = plan.destination;
  for (const part of jsonChunks(manifestItems)) {
    const values: Record<string, SQL> = {
      tenantId: sql`${plan.tenantId}`,
      descriptionId: sql`json_extract(j.value, '$.d')`,
      taskId: sql`${plan.taskId}`,
      endpoint: sql`${dest.endpoint}`,
      bucket: sql`${dest.bucket}`,
      keyPrefix: sql`${dest.keyPrefix}`,
      baseUrl: sql`${dest.manifestBaseUrl}`,
      objectKey: sql`json_extract(j.value, '$.k')`,
      body: sql`json_extract(j.value, '$.b')`,
      lastError: sql`NULL`,
      attemptedAt: sql`NULL`,
      attemptSeq: sql`0`,
      revision: sql`lower(hex(randomblob(16)))`,
      createdAt: sql`${plan.now}`,
    };
    statements.push(db.insert(pendingManifests).select(sql`SELECT ${inColumnOrder(PENDING_KEYS, values, "pending_manifests")} FROM json_each(${part}) j`));
  }

  // No other open description creation task covers an entry.
  const movesJson = JSON.stringify(plan.rows.map((r) => ({ e: r.entryId, d: r.descriptionId, u: r.entryUpdatedAt, l: r.lastPage })));
  const open = sql.join(OPEN_TASK_STATES.map((st) => sql`${st}`), sql`, `);
  statements.push(
    composeBatchGuard(
      db,
      sql`NOT EXISTS (SELECT 1 FROM task_records r JOIN tasks t ON t.id = r.task_id
        WHERE r.record_type = 'entry' AND r.record_id IN (SELECT json_extract(value, '$.e') FROM json_each(${movesJson}))
          AND t.tenant_id = ${plan.tenantId} AND t.kind = ${PROMOTION_KIND} AND t.state IN (${open}) AND t.id <> ${plan.taskId ?? ""})`,
      ENTRIES_IN_TASK,
    ),
  );

  // Every entry's fields are still the ones the plan read, whatever its `updated_at` says.
  const valueChecks = sql.raw(
    FINGERPRINT_FIELDS.map((f) => `e."${ENTRY_COLUMNS[f].name}" IS json_extract(j.value, '$.v."${ENTRY_COLUMNS[f].name}"')`).join(" AND "),
  );
  // And so are the links a person wrote on it: as many, each with the values the plan read. A link a
  // proposal approval wrote meanwhile is left out of the check, and copied below all the same.
  const linkChecks = (table: string, columns: readonly string[], key: string) =>
    sql.raw(
      `(SELECT count(*) FROM ${table} x WHERE x.entry_id = json_extract(j.value, '$.e') AND x.proposal_task_id IS NULL) <> json_array_length(j.value, '$.${key}')
       OR EXISTS (SELECT 1 FROM json_each(j.value, '$.${key}') r WHERE NOT EXISTS (
         SELECT 1 FROM ${table} x WHERE x.entry_id = json_extract(j.value, '$.e') AND x.proposal_task_id IS NULL AND ` +
        columns.map((c) => `x."${c}" IS json_extract(r.value, '$.${c}')`).join(" AND ") +
        `))`,
    );
  for (const part of jsonChunks(plan.rows.map((r) => boundItems(r)[3]))) {
    statements.push(
      composeBatchGuard(
        db,
        sql`NOT EXISTS (SELECT 1 FROM json_each(${part}) j WHERE NOT EXISTS (
          SELECT 1 FROM entries e WHERE e.id = json_extract(j.value, '$.e') AND ${valueChecks})
          OR ${linkChecks("entry_entities", ENTITY_LINK_COLUMNS, "ee")}
          OR ${linkChecks("entry_places", PLACE_LINK_COLUMNS, "ep")})`,
        ENTRIES_CHANGED,
      ),
    );
  }

  // Every link of every entry, a proposal's included, names a record the workspace sees as the batch runs:
  // shared or its own, of its federation, and not merged away.
  statements.push(
    composeBatchGuard(
      db,
      sql`NOT EXISTS (SELECT 1 FROM entry_entities x JOIN entities r ON r.id = x.entity_id
            WHERE x.entry_id IN (SELECT json_extract(value, '$.e') FROM json_each(${movesJson})) AND x.tenant_id = ${plan.tenantId}
              AND (r.merged_into IS NOT NULL OR r.federation_id <> ${plan.federationId} OR (r.tenant_id IS NOT NULL AND r.tenant_id <> ${plan.tenantId})))
        AND NOT EXISTS (SELECT 1 FROM entry_places x JOIN places r ON r.id = x.place_id
            WHERE x.entry_id IN (SELECT json_extract(value, '$.e') FROM json_each(${movesJson})) AND x.tenant_id = ${plan.tenantId}
              AND (r.merged_into IS NOT NULL OR r.federation_id <> ${plan.federationId} OR (r.tenant_id IS NOT NULL AND r.tenant_id <> ${plan.tenantId})))`,
      LINKS_NOT_VISIBLE,
    ),
  );

  // Every link each entry holds goes to its new description, with its role (still approved: a role
  // the federation no longer approves is written as NULL and the role column refuses the batch),
  // and one `link` journal row each, read from the stored link.
  statements.push(...composeLinkCarryOver(db, plan, movesJson, journal));

  // Every entry moves to `promoted`, only while approved, without a description and unchanged since the plan read it.
  // The subqueries name `entries.id` in full: `json_each` has an `id` column of its own.
  statements.push(
    db
      .update(entries)
      .set({
        descriptionStatus: "promoted",
        promotedDescriptionId: sql`(SELECT json_extract(j.value, '$.d') FROM json_each(${movesJson}) j WHERE json_extract(j.value, '$.e') = entries.id)`,
        updatedAt: plan.now,
      })
      .where(
        and(
          eq(entries.tenantId, plan.tenantId),
          eq(entries.volumeId, plan.volumeId),
          eq(entries.type, "item"),
          eq(entries.descriptionStatus, "approved"),
          isNull(entries.promotedDescriptionId),
          sql`EXISTS (SELECT 1 FROM json_each(${movesJson}) j WHERE json_extract(j.value, '$.e') = entries.id AND json_extract(j.value, '$.u') = entries.updated_at)`,
        ),
      ),
    // The volume's pages, which the manifests show, are still the ones the plan read, and each entry still
    // ends where it did: one with no end of its own follows the entry after it.
    composeBatchGuard(
      db,
      sql`EXISTS (SELECT 1 FROM volumes w WHERE w.tenant_id = ${plan.tenantId} AND w.id = ${plan.volumeId} AND w.pages_revision = ${plan.pagesRevision})
        AND NOT EXISTS (SELECT 1 FROM json_each(${movesJson}) j LEFT JOIN ${entryEndsSql(plan.tenantId, plan.volumeId)} x ON x.id = json_extract(j.value, '$.e')
          WHERE x.end_page IS NOT json_extract(j.value, '$.l'))
        AND NOT EXISTS (SELECT 1 FROM json_each(${movesJson}) j WHERE NOT EXISTS (
        SELECT 1 FROM entries e WHERE e.id = json_extract(j.value, '$.e') AND e.promoted_description_id = json_extract(j.value, '$.d')))`,
      ENTRIES_CHANGED,
    ),
  );

  // The parent's count is part of its published record, so its version moves with it; a parent
  // gone, or moved in the tree since the plan copied its place into the new rows, moves no row,
  // and the guard after it stops the batch.
  const place = plan.parentPlace;
  statements.push(
    db
      .update(descriptions)
      .set({ childCount: sql`${descriptions.childCount} + ${plan.rows.length}`, updatedAt: nextVersionSql(descriptions.updatedAt, plan.now) })
      .where(
        and(
          eq(descriptions.id, plan.parentId),
          eq(descriptions.tenantId, plan.tenantId),
          sql`${descriptions.rootDescriptionId} IS ${place.rootDescriptionId}`,
          eq(descriptions.depth, place.depth),
          sql`${descriptions.pathCache} IS ${place.pathCache}`,
        ),
      ),
    composeBatchGuard(db, sql`changes() = 1`, PARENT_CHANGED),
  );
  return statements;
}

/** Whether a failed creation batch was refused because one of its codes was taken after the plan read them. */
export function isCodeTaken(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 6 && current instanceof Error; depth += 1) {
    if (/UNIQUE constraint failed: descriptions\.tenant_id, descriptions\.reference_code/.test(current.message)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 3. Manifests
// ---------------------------------------------------------------------------

/** How many stored manifests still wait to be written, of a task or under a parent description. */
export async function pendingManifestCount(db: DrizzleD1Database<any>, tenantId: string, of: { taskId: string } | { parentId: string }): Promise<number> {
  const row = await db
    .select({ n: sql<number>`count(*)` })
    .from(pendingManifests)
    .innerJoin(descriptions, eq(descriptions.id, pendingManifests.descriptionId))
    .where(and(eq(pendingManifests.tenantId, tenantId), "taskId" in of ? eq(pendingManifests.taskId, of.taskId) : eq(descriptions.parentId, of.parentId)))
    .get();
  return Number(row?.n ?? 0);
}

/** How many of the workspace's stored manifests one page of its list shows. */
export const PENDING_PAGE_SIZE = 100;

/** How many stored manifests the workspace still has to write. */
export async function pendingManifestTotal(db: DrizzleD1Database<any>, tenantId: string): Promise<number> {
  const row = await db.select({ n: sql<number>`count(*)` }).from(pendingManifests).where(eq(pendingManifests.tenantId, tenantId)).get();
  return Number(row?.n ?? 0);
}

/**
 * One page (1-based, `PENDING_PAGE_SIZE` rows) of the workspace's stored
 * manifests still to be written, oldest first, with their code and task.
 */
export async function listPendingManifests(db: DrizzleD1Database<any>, tenantId: string, page = 1) {
  return db
    .select({
      descriptionId: pendingManifests.descriptionId,
      taskId: pendingManifests.taskId,
      referenceCode: descriptions.referenceCode,
      title: descriptions.title,
      lastError: pendingManifests.lastError,
      createdAt: pendingManifests.createdAt,
    })
    .from(pendingManifests)
    .innerJoin(descriptions, eq(descriptions.id, pendingManifests.descriptionId))
    .where(eq(pendingManifests.tenantId, tenantId))
    .orderBy(pendingManifests.createdAt, descriptions.referenceCode)
    .limit(PENDING_PAGE_SIZE)
    .offset((Math.max(1, Math.floor(page)) - 1) * PENDING_PAGE_SIZE)
    .all();
}

/**
 * A volume's pages: its `volume_pages` rows, else those of its manifest
 * (`known.manifestUrl` when the caller has read it already, which saves
 * a read).
 */
async function volumePagesOf(db: DrizzleD1Database<any>, tenantId: string, volumeId: string, known?: { manifestUrl: string | null }): Promise<VolumePage[]> {
  const pages = await db
    .select()
    .from(volumePages)
    .where(and(eq(volumePages.tenantId, tenantId), eq(volumePages.volumeId, volumeId)))
    .orderBy(volumePages.position)
    .all();
  if (pages.length > 0) {
    return pages.map((p) => ({ position: p.position, width: p.width, height: p.height, imageUrl: p.imageUrl, label: p.label ?? String(p.position) }));
  }
  const volume = known ?? (await db.select({ manifestUrl: volumes.manifestUrl }).from(volumes).where(and(eq(volumes.tenantId, tenantId), eq(volumes.id, volumeId))).get());
  return volume?.manifestUrl ? (await parseManifest(volume.manifestUrl)).pages : [];
}

/**
 * Why a stored manifest was not written: no canvases, no entry to rebuild
 * it from, a failed (or possibly failed) write, another writer holding the
 * key's lease, a description whose code changed and whose manifest is to
 * be rebuilt by a retry someone runs, or a request that ran out of D1
 * calls before it.
 */
export type PendingReason = "no_pages" | "no_entry" | "write_failed" | "busy" | "code_changed" | "deferred";

/** How long a key's write lease lasts: longer than one write is given to finish. */
export const MANIFEST_LEASE_MS = 60_000;

/**
 * A description's manifest rebuilt from D1 rows under its current code and
 * the destination given: its entry's span and its volume's pages (else
 * its volume's manifest), in at most two D1 calls. Refused when it has no
 * entry or no canvases.
 */
async function rebuildManifest(
  db: DrizzleD1Database<any>,
  tenantId: string,
  descriptionId: string,
  destination: ManifestTarget,
): Promise<{ ok: true; key: string; body: string; url: string } | { ok: false; reason: PendingReason }> {
  const row = await db
    .select({
      code: descriptions.referenceCode,
      title: descriptions.title,
      volumeId: entries.volumeId,
      startPage: entries.startPage,
      startY: entries.startY,
      lastPage: sql<number>`(SELECT x.end_page FROM ${entryEndsSql(tenantId, sql`(SELECT m.volume_id FROM entries m WHERE m.tenant_id = ${tenantId} AND m.promoted_description_id = ${descriptionId})`)} x WHERE x.id = ${entries.id})`,
      endY: entries.endY,
      manifestUrl: volumes.manifestUrl,
    })
    .from(descriptions)
    .innerJoin(entries, and(eq(entries.promotedDescriptionId, descriptions.id), eq(entries.tenantId, tenantId)))
    .leftJoin(volumes, and(eq(volumes.id, entries.volumeId), eq(volumes.tenantId, tenantId)))
    .where(and(eq(descriptions.id, descriptionId), eq(descriptions.tenantId, tenantId)))
    .get();
  if (!row) return { ok: false, reason: "no_entry" };
  const pages = await volumePagesOf(db, tenantId, row.volumeId, { manifestUrl: row.manifestUrl ?? null }).catch(() => [] as VolumePage[]);
  const manifest = buildDocumentManifest(
    { referenceCode: row.code, title: row.title, startPage: row.startPage, startY: row.startY, endPage: row.lastPage, endY: row.endY ?? null },
    pages,
    `${destination.manifestBaseUrl}/iiif`,
  ) as { items?: unknown[] };
  if (!Array.isArray(manifest.items) || manifest.items.length === 0) return { ok: false, reason: "no_pages" };
  const key = manifestObjectPath(row.code);
  return { ok: true, key, body: JSON.stringify(manifest), url: `${destination.manifestBaseUrl}/${key}` };
}

const leaseIs = (tenantId: string, key: string, token: string) =>
  and(eq(manifestWriteLeases.tenantId, tenantId), eq(manifestWriteLeases.objectKey, key), eq(manifestWriteLeases.token, token));

/** How long one manifest write may take before it is aborted. */
export const MANIFEST_PUT_TIMEOUT_MS = 20_000;

/**
 * Lease time kept beyond the write's timeout. A write starts only while at
 * least `MANIFEST_PUT_TIMEOUT_MS` plus this is left of its lease, which a
 * fresh renewal always gives (60 s against 25 s).
 */
export const MANIFEST_PUT_MARGIN_MS = 5_000;

/** At most this many D1 calls in one request, the approval's own included. */
export const REQUEST_D1_CALL_BUDGET = 900;

/**
 * The most D1 calls one manifest can take: two reads to rebuild it, the
 * lease, the renewal and reads under it, the recording, the read after a
 * refused recording, the row's update and the lease given up.
 */
const MOST_CALLS_PER_MANIFEST = 8;

/**
 * The most statements one manifest can take, each statement of a batch
 * counted: as above, with three in the renewal's batch and five in the
 * recording's.
 */
const MOST_STATEMENTS_PER_MANIFEST = 14;

/** The reads that say whether a suffixed address is the description's own (`ownSuffixed`), made only for one that has a suffix. */
const SUFFIX_CALLS = 3;

/** The D1 calls a run makes before its first manifest: the expired leases cleared, the rows read, their descriptions read. */
const OPENING_CALLS = 3;

/** At most this many stored manifests are read in one call (without their bodies). */
export const MAX_MANIFESTS_PER_READ = 250;

/**
 * Whether storage refused a write outright, so nothing was written: a 4xx
 * status other than 408 (timeout) and 429 (too many requests). Anything
 * else (a 5xx, a status of 0 or none, an abort, any other error) may
 * still have written it.
 */
const isDefiniteRefusal = (err: unknown) => {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429;
};

/**
 * The D1 binding given, counting every call made through it: each
 * statement run and each batch, one apiece; with `statements`, a batch
 * counts as many as it holds.
 */
export function countD1Calls(binding: D1Database, statements = false): { binding: D1Database; calls: () => number } {
  let calls = 0;
  const count = (stmt: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(stmt, {
      get(target, prop) {
        if (prop === "bind") return (...values: unknown[]) => count(target.bind(...values));
        if (prop === "all" || prop === "run" || prop === "first" || prop === "raw") {
          return (...a: unknown[]) => {
            calls += 1;
            return (target as any)[prop](...a);
          };
        }
        const value = (target as any)[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  const counted = new Proxy(binding, {
    get(target, prop) {
      if (prop === "prepare") return (q: string) => count(target.prepare(q));
      if (prop === "batch") {
        return (stmts: D1PreparedStatement[]) => {
          calls += statements ? stmts.length : 1;
          return target.batch(stmts);
        };
      }
      const value = (target as any)[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { binding: counted, calls: () => calls };
}

/**
 * Writes the workspace's stored manifests (of the descriptions given, of
 * a task, or every one). For each stored manifest:
 *
 *   - built for a destination other than `destination` (endpoint, bucket,
 *     prefix or address): not read or written; the row stays, and the
 *     final count reports it (`movedPending`);
 *   - its description gone, or no longer pending (its manifest was
 *     written, perhaps more recently than the stored body): the row is
 *     deleted (`dropped`);
 *   - its description holding a code other than the one its key was made
 *     from: with `userId`, the manifest is rebuilt from D1 rows for the
 *     current code and destination and written under the current key, and
 *     the description's manifest address moves there with a journal row
 *     naming `userId`; without one, nothing is written and the row stays
 *     (`code_changed`), so a retry by a person finishes the move;
 *   - otherwise written as the creating batch built it.
 *
 * A run reads rows a page at a time, each page as many as what is left
 * of its budget lets it try (at most `MAX_MANIFESTS_PER_READ`), without
 * their bodies: rows never tried first, then those tried longest ago
 * (`attempted_at`), then by key. Every page reads only rows built for
 * this destination, so rows built for another one, which no run stamps,
 * never fill the pages ahead of the rows a run can write. A later page
 * starts after the last row the previous one read, in that order; a row
 * the run has already handled comes back there once it is stamped and is
 * passed over. A stored body is read under the lease, so no read's
 * result grows with the backlog. An attempt raises the row's
 * `attempt_seq` and stamps `attempted_at`, and is recorded only on a row
 * still at the revision and `attempt_seq` this run read, so an attempt
 * another run recorded meanwhile is never replaced. Rows the run does not
 * reach that were never tried are marked `deferred` in one statement
 * with no list of rows; rows tried before keep their last reason. So
 * repeated retries reach every row.
 *
 * Each write holds the key's lease (`manifest_write_leases`), so two of
 * Fisqua's writes never write one key at once; the media pipeline's
 * writes do not take part. A run first clears the workspace's leases that
 * have run out. The lease is taken in one call (`RETURNING` its token); a
 * key whose lease another writer holds is left for later (`busy`). Then,
 * in one batch, the lease is renewed (only while it is this writer's and
 * has not run out) and the description and its stored row are read
 * again; a lease that ran out stops the write (`busy`), and so does one
 * with less than `MANIFEST_PUT_TIMEOUT_MS` plus `MANIFEST_PUT_MARGIN_MS`
 * left once the renewal's answer is in. Under the lease the writer checks
 * that the description exists, is still pending, holds the key's code,
 * and still has the same stored manifest (its `revision`) for the same
 * destination (else the row is stamped and kept), then writes, with the lease's
 * end as the deadline (the writer does not send a write that could not
 * finish before it, `ManifestNotSentError`, which counts as `busy`) and
 * aborting after `MANIFEST_PUT_TIMEOUT_MS`. It records the write in one
 * batch guarded on its lease (its token, not run out), the stored row's
 * revision, the description's pending flag, the key's code and the
 * manifest address it read, which also gives the lease up. Every exit
 * gives the lease up, by its token (a failure while taking it, and a
 * renewal refused, included), except a write whose outcome is unknown:
 * its row stays (`write_failed`) and the lease is kept until it runs out,
 * so no later write of the key starts while it may still land. Only a
 * write storage refused outright (`isDefiniteRefusal`) gives the lease up
 * at once. A write whose recording was refused is read again: gone, or
 * its description no longer pending, it is dropped; built for another
 * destination now, it is stamped and left to the final count
 * (`movedPending`); otherwise it stays pending with its reason.
 *
 * Every D1 call the run makes is counted against `callBudget`. A run
 * that cannot cover its opening calls and one manifest at its most makes
 * no call and reports nothing (`notStarted`): every row stays as it was,
 * pending. Otherwise a manifest is started only while the most it can
 * take (`MOST_CALLS_PER_MANIFEST`, and `SUFFIX_CALLS` for a suffixed
 * address) and one more call still fit. That
 * call ends every run that started: it marks the rows never tried as
 * `deferred` and counts the rows still pending (`pending`), and those
 * among them built for another destination (`movedPending`). A caller
 * that passes `progress` reads the manifests written so far in it even
 * when the run throws. With `statementBudget` the same holds with every
 * statement counted (`MOST_STATEMENTS_PER_MANIFEST`).
 */
export async function writePendingManifests(
  db: DrizzleD1Database<any>,
  args: {
    tenantId: string;
    writer: ManifestWriter;
    destination: ManifestTarget;
    descriptionIds?: readonly string[];
    taskId?: string;
    userId?: string;
    /** At most this many D1 calls in this run. */
    callBudget?: number;
    /**
     * In place of `callBudget`: at most this many statements in this run,
     * each one of a batch counted, as D1's limit on an invocation counts
     * them.
     */
    statementBudget?: number;
    /** Filled as the run goes, so a caller whose run throws still knows the manifests written before it. */
    progress?: { written: string[] };
  },
): Promise<{ written: string[]; failed: string[]; dropped: string[]; notStarted?: true; pending?: number; movedPending?: number }> {
  const { tenantId, destination } = args;
  const out = { written: args.progress?.written ?? ([] as string[]), failed: [] as string[], dropped: [] as string[] };
  if (args.descriptionIds && args.descriptionIds.length === 0) return out;
  const inStatements = args.statementBudget !== undefined;
  const budget = args.statementBudget ?? args.callBudget ?? Number.POSITIVE_INFINITY;
  const perManifest = inStatements ? MOST_STATEMENTS_PER_MANIFEST : MOST_CALLS_PER_MANIFEST;
  // What ends the run: one batch of two statements.
  const ending = inStatements ? 2 : 1;
  if (budget < OPENING_CALLS + perManifest + ending) return { ...out, notStarted: true };
  const counter = countD1Calls((db as unknown as { $client: D1Database }).$client, inStatements);
  const calls = counter.calls;
  db = drizzle(counter.binding);

  await db.delete(manifestWriteLeases).where(and(eq(manifestWriteLeases.tenantId, tenantId), sql`${manifestWriteLeases.expiresAt} <= ${Date.now()}`));
  const scope = and(
    eq(pendingManifests.tenantId, tenantId),
    args.descriptionIds ? inJson(pendingManifests.descriptionId, args.descriptionIds) : undefined,
    args.taskId ? eq(pendingManifests.taskId, args.taskId) : undefined,
  );
  const sameDestinationSql = and(
    eq(pendingManifests.endpoint, destination.endpoint),
    eq(pendingManifests.bucket, destination.bucket),
    eq(pendingManifests.keyPrefix, destination.keyPrefix),
    eq(pendingManifests.baseUrl, destination.manifestBaseUrl),
  );
  type Row = {
    descriptionId: string;
    endpoint: string;
    bucket: string;
    keyPrefix: string;
    baseUrl: string;
    objectKey: string;
    revision: string;
    attemptSeq: number;
  };
  const rowIs = (id: string) => and(eq(pendingManifests.tenantId, tenantId), eq(pendingManifests.descriptionId, id));
  // The row as this run read it: same revision, no attempt recorded since.
  const asRead = (r: Row) => and(rowIs(r.descriptionId), eq(pendingManifests.revision, r.revision), eq(pendingManifests.attemptSeq, r.attemptSeq));
  const stamp = async (r: Row, reason?: PendingReason) => {
    const attempt = { attemptedAt: Date.now(), attemptSeq: sql`${pendingManifests.attemptSeq} + 1` };
    await db
      .update(pendingManifests)
      .set(reason ? { lastError: reason, ...attempt } : attempt)
      .where(asRead(r));
  };
  const fail = async (r: Row, reason: PendingReason) => {
    out.failed.push(r.descriptionId);
    await stamp(r, reason);
  };
  const drop = async (id: string) => {
    out.dropped.push(id);
    await db.delete(pendingManifests).where(rowIs(id));
  };
  type Destination = Pick<Row, "endpoint" | "bucket" | "keyPrefix" | "baseUrl">;
  const sameDestination = (x: Destination) =>
    x.endpoint === destination.endpoint && x.bucket === destination.bucket && x.keyPrefix === destination.keyPrefix && x.baseUrl === destination.manifestBaseUrl;

  // Rows are read a page at a time, each page as many as the budget left lets this run try (two calls to read it, the
  // most each manifest can take, one more for the end), without their bodies, and only rows for this destination. A
  // later page starts after the last row the previous page read, in the same order; a row this run has already
  // handled (seen) is passed over, so a page of them only moves the cursor on.
  // Rows after `c` in the reading order (attempted_at with NULL first, then key, then id).
  const after = (c: { attemptedAt: number | null; objectKey: string; descriptionId: string }) => {
    const sameStamp = c.attemptedAt === null ? isNull(pendingManifests.attemptedAt) : eq(pendingManifests.attemptedAt, c.attemptedAt);
    const later = c.attemptedAt === null ? sql`${pendingManifests.attemptedAt} IS NOT NULL` : sql`${pendingManifests.attemptedAt} > ${c.attemptedAt}`;
    return sql`(${later} OR (${sameStamp} AND (${pendingManifests.objectKey} > ${c.objectKey} OR (${pendingManifests.objectKey} = ${c.objectKey} AND ${pendingManifests.descriptionId} > ${c.descriptionId}))))`;
  };
  const seen = new Set<string>();
  let cursor: { attemptedAt: number | null; objectKey: string; descriptionId: string } | null = null;
  let stopped = false;
  for (;;) {
    const limit = Math.min(MAX_MANIFESTS_PER_READ, Math.floor((budget - calls() - 2 - ending) / perManifest));
    if (limit <= 0) {
      stopped = true;
      break;
    }
    const read: Array<Row & { attemptedAt: number | null }> = await db
      .select({
        descriptionId: pendingManifests.descriptionId,
        endpoint: pendingManifests.endpoint,
        bucket: pendingManifests.bucket,
        keyPrefix: pendingManifests.keyPrefix,
        baseUrl: pendingManifests.baseUrl,
        objectKey: pendingManifests.objectKey,
        revision: pendingManifests.revision,
        attemptSeq: pendingManifests.attemptSeq,
        attemptedAt: pendingManifests.attemptedAt,
      })
      .from(pendingManifests)
      // Every page reads only rows built for this destination: rows for another one are never stamped, so a run of them
      // would take the pages, on every retry, ahead of the rows this run can write. The final count reports them.
      .where(cursor ? and(scope, sameDestinationSql, after(cursor)) : and(scope, sameDestinationSql))
      // NULL first: rows never tried, then the longest waiting, then by key.
      .orderBy(pendingManifests.attemptedAt, pendingManifests.objectKey, pendingManifests.descriptionId)
      .limit(limit)
      .all();
    if (read.length === 0) break;
    const last = read[read.length - 1];
    cursor = { attemptedAt: last.attemptedAt, objectKey: last.objectKey, descriptionId: last.descriptionId };
    const rows = read.filter((r) => !seen.has(r.descriptionId));
    for (const r of rows) seen.add(r.descriptionId);
    if (rows.length === 0) {
      if (read.length < limit) break;
      continue;
    }
    const found = await db
      .select({ id: descriptions.id, code: descriptions.referenceCode, url: descriptions.iiifManifestUrl, pending: descriptions.manifestPending })
      .from(descriptions)
      .where(and(eq(descriptions.tenantId, tenantId), inJson(descriptions.id, rows.map((r) => r.descriptionId))))
      .all();
    const described = new Map(found.map((d) => [d.id, d]));

    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i];
      const now = described.get(r.descriptionId);
      const segment = now ? ownManifestSegment(r.objectKey, now.code) : null;
      const isSuffixed = segment !== null && segment !== now!.code;
      // Past the budget, the rest wait for a retry.
      if (calls() + perManifest + (isSuffixed ? SUFFIX_CALLS : 0) + ending > budget) {
        for (const x of rows.slice(i)) out.failed.push(x.descriptionId);
        stopped = true;
        break;
      }
      if (!now || now.pending !== true) {
        await drop(r.descriptionId);
        continue;
      }
      let key = r.objectKey;
      // The stored body is read under the lease; a rebuilt one is set here.
      let body: string | null = null;
      let movedUrl: string | null = null;
      const suffixIsOwn = isSuffixed
        && (await ownSuffixed((q) => db.all(q), [{ descriptionId: r.descriptionId, address: `${destination.manifestBaseUrl}/${key}`, segment: segment! }])).size > 0;
      /** Whether the key is that of a description with this code: the one made from it, or the suffixed one found to be its own. */
      const isKeyOf = (code: string) => key === manifestObjectPath(code) || (suffixIsOwn && key === r.objectKey && code === now.code);
      if (!isKeyOf(now.code)) {
        // The description's code changed: its manifest is rebuilt for the code it holds now, by a person.
        if (!args.userId) {
          await fail(r, "code_changed");
          continue;
        }
        const rebuilt = await rebuildManifest(db, tenantId, r.descriptionId, destination);
        if (!rebuilt.ok) {
          await fail(r, rebuilt.reason);
          continue;
        }
        key = rebuilt.key;
        body = rebuilt.body;
        movedUrl = rebuilt.url !== now.url ? rebuilt.url : null;
      }

      // The key's lease: a new one, or one that ran out taken over; its token comes back only when it is this writer's.
      const token = crypto.randomUUID();
      // Whether this writer may hold the lease: from the moment it asks for it, until another writer is seen holding it.
      let mayHold = true;
      let keepLease = false;
      let recorded = false;
      try {
        const acquiredAt = Date.now();
        const taken = await db
          .insert(manifestWriteLeases)
          .values({ tenantId, objectKey: key, token, expiresAt: acquiredAt + MANIFEST_LEASE_MS })
          .onConflictDoUpdate({
            target: [manifestWriteLeases.tenantId, manifestWriteLeases.objectKey],
            set: { token, expiresAt: acquiredAt + MANIFEST_LEASE_MS },
            where: sql`${manifestWriteLeases.expiresAt} <= ${acquiredAt}`,
          })
          .returning({ token: manifestWriteLeases.token })
          .all();
        if (taken[0]?.token !== token) {
          mayHold = false;
          await fail(r, "busy");
          continue;
        }

        // In one call: the lease renewed while it is still this writer's and has not run out, and the reads under it.
        const renewedAt = Date.now();
        const until = renewedAt + MANIFEST_LEASE_MS;
        const [renewed, heldRows, storedRows] = (await db.batch([
          db
            .update(manifestWriteLeases)
            .set({ expiresAt: until })
            .where(and(leaseIs(tenantId, key, token), sql`${manifestWriteLeases.expiresAt} > ${renewedAt}`))
            .returning({ token: manifestWriteLeases.token }),
          db
            .select({ code: descriptions.referenceCode, url: descriptions.iiifManifestUrl, pending: descriptions.manifestPending })
            .from(descriptions)
            .where(and(eq(descriptions.id, r.descriptionId), eq(descriptions.tenantId, tenantId))),
          db.select().from(pendingManifests).where(rowIs(r.descriptionId)),
        ])) as unknown as [Array<{ token: string }>, Array<{ code: string; url: string | null; pending: boolean }>, Array<typeof pendingManifests.$inferSelect>];
        // Refused: the lease ran out (perhaps still holding this token, which the cleanup deletes) or another writer took it.
        if (renewed.length === 0) {
          await fail(r, "busy");
          continue;
        }
        // The renewal's answer may arrive late: the write starts only while the lease leaves room for all of it.
        if (until - Date.now() < MANIFEST_PUT_TIMEOUT_MS + MANIFEST_PUT_MARGIN_MS) {
          await fail(r, "busy");
          continue;
        }
        const held = heldRows[0];
        const stillStored = storedRows[0];
        if (!held || !stillStored) {
          out.dropped.push(r.descriptionId);
          continue;
        }
        if (held.pending !== true) {
          await drop(r.descriptionId);
          continue;
        }
        if (!isKeyOf(held.code)) {
          await fail(r, "code_changed");
          continue;
        }
        if (!sameDestination(stillStored)) {
          await stamp(r);
          continue;
        }
        if (stillStored.revision !== r.revision) {
          await fail(r, "busy");
          continue;
        }
        body ??= stillStored.body;
        const items = (JSON.parse(body) as { items?: unknown }).items;
        if (!Array.isArray(items) || items.length === 0) {
          await fail(r, "no_pages");
          continue;
        }
        try {
          await args.writer.put(key, body, {
            httpMetadata: { contentType: "application/ld+json" },
            signal: AbortSignal.timeout(MANIFEST_PUT_TIMEOUT_MS),
            deadline: { at: until, needMs: MANIFEST_PUT_TIMEOUT_MS },
          });
        } catch (err) {
          if (err instanceof ManifestNotSentError) {
            // Not sent: nothing was written, and the lease is given up.
            await fail(r, "busy");
            continue;
          }
          // Unless storage refused it outright, the write may still land, so the key stays leased until the lease runs out.
          if (!isDefiniteRefusal(err)) keepLease = true;
          await fail(r, "write_failed");
          continue;
        }

        // Recorded only while this lease (unexpired), the stored row it wrote, the pending flag, the key's code and the address read all still stand.
        const standing = composeBatchGuard(
          db,
          sql`EXISTS (SELECT 1 FROM manifest_write_leases l WHERE l.tenant_id = ${tenantId} AND l.object_key = ${key} AND l.token = ${token} AND l.expires_at > ${Date.now()})
            AND EXISTS (SELECT 1 FROM pending_manifests p WHERE p.tenant_id = ${tenantId} AND p.description_id = ${r.descriptionId} AND p.revision = ${r.revision})
            AND EXISTS (SELECT 1 FROM descriptions d WHERE d.id = ${r.descriptionId} AND d.tenant_id = ${tenantId} AND d.manifest_pending = 1
              AND d.reference_code = ${held.code} AND d.iiif_manifest_url IS ${held.url})`,
          MANIFEST_STANDING,
        );
        const statements: BatchItem<"sqlite">[] = [standing, db.delete(pendingManifests).where(rowIs(r.descriptionId))];
        const self = and(eq(descriptions.id, r.descriptionId), eq(descriptions.tenantId, tenantId));
        if (movedUrl !== null) {
          statements.push(
            db.update(descriptions).set({ manifestPending: false, iiifManifestUrl: movedUrl }).where(self),
            composeJournalEntry(db, {
              recordId: r.descriptionId,
              recordType: "description",
              userId: args.userId!,
              kind: "update",
              diff: { iiifManifestUrl: { old: held.url, new: movedUrl } },
            }),
          );
        } else {
          statements.push(db.update(descriptions).set({ manifestPending: false }).where(self));
        }
        statements.push(db.delete(manifestWriteLeases).where(leaseIs(tenantId, key, token)));
        try {
          await db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
          recorded = true;
          out.written.push(r.descriptionId);
        } catch (err) {
          if (!isBatchGuardError(err, MANIFEST_STANDING)) throw err;
          // Refused: read again, and classified as after the renewal.
          const after = await db
            .select({
              code: descriptions.referenceCode,
              pending: descriptions.manifestPending,
              stored: pendingManifests.descriptionId,
              endpoint: pendingManifests.endpoint,
              bucket: pendingManifests.bucket,
              keyPrefix: pendingManifests.keyPrefix,
              baseUrl: pendingManifests.baseUrl,
            })
            .from(descriptions)
            .leftJoin(pendingManifests, rowIs(r.descriptionId))
            .where(and(eq(descriptions.id, r.descriptionId), eq(descriptions.tenantId, tenantId)))
            .get();
          if (!after || !after.stored) out.dropped.push(r.descriptionId);
          else if (after.pending !== true) await drop(r.descriptionId);
          else if (!sameDestination(after as Destination)) await stamp(r); else await fail(r, isKeyOf(after.code) ? "busy" : "code_changed");
        }
      } finally {
        if (mayHold && !recorded && !keepLease) await db.delete(manifestWriteLeases).where(leaseIs(tenantId, key, token));
      }
    }
    if (stopped || read.length < limit) break;
  }

  // Every started run ends with one call: the rows never tried that are still for this destination are marked
  // deferred, with no list of rows, and the rows still pending are counted, with those built for another destination.
  const [, counted] = (await db.batch([
    db
      .update(pendingManifests)
      .set({ lastError: "deferred" })
      .where(and(scope, isNull(pendingManifests.attemptedAt), isNull(pendingManifests.lastError), sameDestinationSql)),
    db
      .select({ n: sql<number>`count(*)`, elsewhere: sql<number>`coalesce(sum(CASE WHEN ${sameDestinationSql} THEN 0 ELSE 1 END), 0)` })
      .from(pendingManifests)
      .where(scope),
  ])) as unknown as [unknown, Array<{ n: number; elsewhere: number }>];
  return { ...out, pending: Number(counted[0]?.n ?? 0), movedPending: Number(counted[0]?.elsewhere ?? 0) };
}

// @version v0.12.0
