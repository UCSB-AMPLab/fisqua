/**
 * Preservation — the registry reads behind the read-only pages
 *
 * This module deals with reading, for the preservation pages and the
 * dashboard's count, what the registry holds about a federation's OCFL
 * objects, their versions, copies and history. Nothing is written. Each
 * copy's status comes from its own row: the registry keeps the copy's
 * latest full fixity check on it (`last_check_*`), and
 * `./copy-status-sql.ts` turns that row, the object's head and the
 * federation's policy into the status the ledger (`./ledger.ts`) gives,
 * so statuses can be counted, filtered and paged in the database. No
 * event is read for a status.
 *
 *   - `readFederationPage(db, federationId, policy, filters, now,
 *     requestTenantId, pageSize)` gives the federation page the parts
 *     `buildFederationPage` (`./pages.ts`) gives over the whole
 *     federation's rows, and the tests hold the two equal. It reads:
 *       - the summary and each collection's totals, one GROUP BY over the
 *         federation's objects by collection prefix (objects, withdrawn
 *         ones, versions, objects below policy);
 *       - the copies by status, location type and role, one GROUP BY over
 *         the federation's copies that are not retired, on
 *         `copyStatusSql` (`readCopyCounts`, which the dashboard reads
 *         alone);
 *       - with any filter set, the matching objects by collection prefix,
 *         one GROUP BY with the filters in its WHERE, for the total and
 *         each group's count; and, past the first page, the matching
 *         objects before the page by collection prefix, for the range;
 *       - the page's objects, in OCFL id order on
 *         `preservation_objects_ocfl_id_idx`, read after (or before) the
 *         id the link carries, `pageSize` of them;
 *       - the page's objects' copies that are not retired, each with its
 *         status, one statement keyed by a JSON list of the page's ids.
 *     The filters are in SQL: the collection as a range of OCFL ids, the
 *     description by the join, the policy by `belowPolicySql`, and the
 *     location and the fixity of any copy as an EXISTS over the object's
 *     copies, the fixity on `copyStatusIn`. The counts are the reads
 *     that grow with the federation, each one indexed GROUP BY; the page
 *     reads only its own objects and their copies.
 *
 *   - `readCopyCounts(db, federationId, policy, now)` is the GROUP BY of
 *     the federation's copies above, and `copiesNeedingCheckOf` turns it
 *     into the dashboard's count.
 *
 *   - `readObject(db, federationId, objectId)` reads one object of the
 *     federation, or null when the federation has no object of that id;
 *     `readObjectVersions` its versions by number; `readObjectCopies` its
 *     copies with their latest checks, the method and what the check
 *     hashed read from the check's event by its id; `readObjectHistory` a
 *     page of its events, newest first, on `preservation_events_object_idx`,
 *     with the name of the person who acted when Fisqua knows them, and
 *     the count of all its events; `readWithdrawnAt` when it was
 *     withdrawn.
 *
 *   - `readFederationLocationTypes(db, federationId)` reads the location
 *     types of the federation's copies that are not retired, for the
 *     object page's line on where the federation keeps copies.
 *
 * Every statement is scoped to the federation through
 * `preservation_objects.federation_id`; copies and events carry no
 * federation of their own, so they are reached through the objects. A
 * policy value or a time written into the SQL text is an integer the
 * builders check.
 *
 * @version v0.12.0
 */

import { sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { COPY_STATUSES, type CopyStatusName } from "./ledger";
import type { PreservationPolicy } from "./policy";
import { copyStatusIn, copyStatusSql, notRetiredSql } from "./copy-status-sql";
import {
  LOCATION_TYPES,
  NEEDS_CHECK,
  collectionOf,
  type FederationFilters,
  type FederationGroup,
  type FederationPage,
  type FederationRow,
  type LocationType,
  type NeedingCheck,
  type RegistryCheck,
  type RegistryCopy,
  type RegistryEvent,
  type RegistryObject,
} from "./pages";

/** History events per page of the object page. */
export const HISTORY_PAGE = 50;

type Db = DrizzleD1Database<any>;

const OBJECT_COLUMNS = sql`o.id AS id, o.tenant_id AS tenantId, t.slug AS workspace, o.ocfl_id AS ocflId,
  o.reference_code AS referenceCode, d.id AS descriptionId, d.title AS descriptionTitle, o.unit_kind AS unitKind,
  o.head_version AS headVersion, o.state AS state, v.file_count AS fileCount, v.byte_count AS byteCount,
  o.digest_algorithm AS digestAlgorithm, o.inventory_sha256 AS inventorySha256`;

const OBJECT_JOINS = sql`LEFT JOIN tenants t ON t.id = o.tenant_id
  LEFT JOIN descriptions d ON d.id = o.description_id AND d.tenant_id = o.tenant_id
  LEFT JOIN preservation_versions v ON v.object_id = o.id AND v.number = o.head_version`;

const COPY_COLUMNS = sql`c.id AS id, c.object_id AS objectId, c.location_type AS locationType,
  c.locator AS locator, c.role AS role, c.state AS state, c.head_version_seen AS headVersionSeen,
  c.object_lock AS objectLock, c.retain_until AS retainUntil,
  c.last_check_event_id AS checkId, c.last_check_result AS result, e.method AS method, e.origin AS origin,
  c.last_check_at AS occurredAt, c.last_check_recorded_at AS recordedAt,
  json_extract(e.detail, '$.hashed_scope') AS hashedScope, e.version AS checkVersion`;

/**
 * The order copies are listed in: retired ones last, then by location
 * type (`LOCATION_TYPES`), locator and id. `byCopyOrder` in `./pages.ts`
 * is the same order over rows already read.
 */
const copyOrderSql = () =>
  `c.state = 'retired', CASE c.location_type ${LOCATION_TYPES.map((l, i) => `WHEN '${l}' THEN ${i}`).join(" ")} ELSE ${LOCATION_TYPES.length} END, c.locator, c.id`;

const CHECK_JOIN = sql`LEFT JOIN preservation_events e ON e.id = c.last_check_event_id`;

interface CopyRow {
  id: string;
  objectId: string;
  locationType: RegistryCopy["locationType"];
  locator: string;
  role: RegistryCopy["role"];
  state: RegistryCopy["state"];
  headVersionSeen: number | null;
  objectLock: RegistryCopy["objectLock"];
  retainUntil: number | null;
  checkId: string | null;
  result: RegistryCheck["result"] | null;
  method: string | null;
  origin: string | null;
  occurredAt: number | null;
  recordedAt: number | null;
  hashedScope: string | null;
  checkVersion: number | null;
}

function toCopy(r: CopyRow): RegistryCopy {
  const latestCheck: RegistryCheck | null =
    r.checkId === null
      ? null
      : {
          id: r.checkId,
          copyId: r.id,
          result: r.result!,
          method: r.method,
          origin: r.origin ?? "run",
          occurredAt: r.occurredAt!,
          recordedAt: r.recordedAt!,
          hashedScope: r.hashedScope,
          version: r.checkVersion,
        };
  return {
    id: r.id,
    objectId: r.objectId,
    locationType: r.locationType,
    locator: r.locator,
    role: r.role,
    state: r.state,
    headVersionSeen: r.headVersionSeen,
    objectLock: r.objectLock,
    retainUntil: r.retainUntil,
    latestCheck,
  };
}

const whole = (n: number) => {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`Expected a whole number, not ${n}`);
  return n;
};

/** The collection prefix of `o`'s OCFL id. */
const PREFIX = "substr(o.ocfl_id, 1, instr(o.ocfl_id, '/') - 1)";

/** The object's present copies that are not behind its head, the ones the policy counts. */
const COUNTED = `FROM preservation_copies k WHERE k.object_id = o.id AND k.state = 'present'
  AND (k.head_version_seen IS NULL OR k.head_version_seen >= o.head_version)`;
const countedSql = () => `(SELECT COUNT(*) ${COUNTED})`;
const countedTypesSql = () => `(SELECT COUNT(DISTINCT k.location_type) ${COUNTED})`;

/** True of an active object below the policy, as `federationSummary` lists it. */
export function belowPolicySql(policy: PreservationPolicy): string {
  return `(o.state = 'active' AND (${countedSql()} < ${whole(policy.minCopies)} OR ${countedTypesSql()} < ${whole(policy.minLocationTypes)}))`;
}

/** The SQL conditions of the filters on the object `o`, its description `d` and its copies. */
function filterSql(filters: FederationFilters, policy: PreservationPolicy, now: number): SQL {
  const parts: SQL[] = [];
  if (filters.collection !== null) {
    // The objects whose id starts with the prefix and a slash: `0` follows `/`.
    parts.push(sql`o.ocfl_id > ${filters.collection + "/"} AND o.ocfl_id < ${filters.collection + "0"}`);
  }
  if (filters.description === "linked") parts.push(sql`d.id IS NOT NULL`);
  if (filters.description === "unlinked") parts.push(sql`d.id IS NULL`);
  if (filters.policy === "below") parts.push(sql.raw(belowPolicySql(policy)));
  if (filters.policy === "met") parts.push(sql.raw(`(o.state = 'active' AND NOT ${belowPolicySql(policy)})`));
  if (filters.location !== null) {
    parts.push(sql`EXISTS (SELECT 1 FROM preservation_copies c WHERE c.object_id = o.id AND ${sql.raw(notRetiredSql())}
      AND c.location_type = ${filters.location})`);
  }
  if (filters.fixity !== null) {
    const statuses = filters.fixity === "needs-check" ? NEEDS_CHECK : [filters.fixity];
    parts.push(sql.raw(`EXISTS (SELECT 1 FROM preservation_copies c WHERE c.object_id = o.id AND ${notRetiredSql()}
      AND ${copyStatusIn(statuses, policy, now)})`));
  }
  return parts.length === 0 ? sql`1` : sql.join(parts, sql` AND `);
}

const hasFilter = (f: FederationFilters) =>
  f.collection !== null || f.description !== null || f.policy !== null || f.location !== null || f.fixity !== null;

export interface CopyCount {
  status: CopyStatusName;
  locationType: LocationType;
  role: RegistryCopy["role"];
  n: number;
}

/** The federation's copies that are not retired, by status, location type and role: one GROUP BY. */
export function readCopyCounts(db: Db, federationId: string, policy: PreservationPolicy, now: number): Promise<CopyCount[]> {
  return db.all<CopyCount>(sql`SELECT ${sql.raw(copyStatusSql(policy, now))} AS status, c.location_type AS locationType,
      c.role AS role, COUNT(*) AS n
    FROM preservation_objects o JOIN preservation_copies c ON c.object_id = o.id
    WHERE o.federation_id = ${federationId} AND ${sql.raw(notRetiredSql())}
    GROUP BY status, locationType, role`);
}

/** The dashboard's count from the copy counts. */
export function copiesNeedingCheckOf(counts: readonly CopyCount[]): NeedingCheck {
  const out: NeedingCheck = { total: 0, failing: 0, overdue: 0, neverChecked: 0, stale: 0 };
  for (const { status, n } of counts) {
    if (!NEEDS_CHECK.includes(status)) continue;
    out.total += n;
    if (status === "failing") out.failing += n;
    else if (status === "overdue") out.overdue += n;
    else if (status === "never-checked") out.neverChecked += n;
    else out.stale += n;
  }
  return out;
}

interface GroupCount {
  prefix: string;
  objects: number;
  withdrawn: number;
  versions: number;
  belowPolicy: number;
}

/** Objects by collection prefix, under `where`. */
function readGroupCounts(db: Db, federationId: string, policy: PreservationPolicy, where: SQL): Promise<GroupCount[]> {
  return db.all<GroupCount>(sql`SELECT ${sql.raw(PREFIX)} AS prefix, COUNT(*) AS objects,
      SUM(o.state = 'withdrawn') AS withdrawn, SUM(o.head_version) AS versions,
      SUM(${sql.raw(belowPolicySql(policy))}) AS belowPolicy
    FROM preservation_objects o
    LEFT JOIN descriptions d ON d.id = o.description_id AND d.tenant_id = o.tenant_id
    WHERE o.federation_id = ${federationId} AND ${where}
    GROUP BY prefix ORDER BY prefix`);
}

type PageRow = RegistryObject & { counted: number; countedTypes: number; below: number };

/** The federation page's parts, read in SQL; see the module header. */
export async function readFederationPage(
  db: Db,
  federationId: string,
  policy: PreservationPolicy,
  filters: FederationFilters,
  now: number,
  requestTenantId: string,
  pageSize: number,
): Promise<FederationPage> {
  const size = whole(pageSize);
  const where = filterSql(filters, policy, now);
  const all = await readGroupCounts(db, federationId, policy, sql`1`);
  const copyCounts = await readCopyCounts(db, federationId, policy, now);
  const matching = hasFilter(filters) ? await readGroupCounts(db, federationId, policy, where) : all;
  const total = matching.reduce((n, g) => n + g.objects, 0);

  // The page: after the id the link carries, or the page before an id.
  const backwards = filters.before !== null;
  const edge = backwards
    ? sql`AND o.ocfl_id < ${filters.before}`
    : filters.after !== null
      ? sql`AND o.ocfl_id > ${filters.after}`
      : sql``;
  const read = await db.all<PageRow>(sql`SELECT ${OBJECT_COLUMNS},
      ${sql.raw(countedSql())} AS counted, ${sql.raw(countedTypesSql())} AS countedTypes,
      ${sql.raw(belowPolicySql(policy))} AS below
    FROM preservation_objects o ${OBJECT_JOINS}
    WHERE o.federation_id = ${federationId} ${edge} AND ${where}
    ORDER BY o.ocfl_id ${sql.raw(backwards ? "DESC" : "ASC")} LIMIT ${size}`);
  const objects = read.slice(0, size);
  if (backwards) objects.reverse();

  // How many matching objects come before the page, in all and in each group.
  const firstId = objects[0]?.ocflId ?? null;
  const before =
    firstId === null || (!backwards && filters.after === null)
      ? []
      : await db.all<{ prefix: string; n: number }>(sql`SELECT ${sql.raw(PREFIX)} AS prefix, COUNT(*) AS n
          FROM preservation_objects o
          LEFT JOIN descriptions d ON d.id = o.description_id AND d.tenant_id = o.tenant_id
          WHERE o.federation_id = ${federationId} AND o.ocfl_id < ${firstId} AND ${where}
          GROUP BY prefix`);
  const start = before.reduce((n, b) => n + b.n, 0);
  const beforeIn = new Map(before.map((b) => [b.prefix, b.n]));

  // The page's objects' copies that are not retired, with their statuses.
  const ids = objects.map((o) => o.id);
  const copies =
    ids.length === 0
      ? []
      : await db.all<{ id: string; objectId: string; locationType: LocationType; status: CopyStatusName }>(sql`SELECT c.id AS id,
            c.object_id AS objectId, c.location_type AS locationType, ${sql.raw(copyStatusSql(policy, now))} AS status
          FROM preservation_copies c JOIN preservation_objects o ON o.id = c.object_id
          WHERE c.object_id IN (SELECT value FROM json_each(${JSON.stringify(ids)})) AND ${sql.raw(notRetiredSql())}
          ORDER BY ${sql.raw(copyOrderSql())}`);
  const wanted = (s: CopyStatusName) =>
    filters.fixity === null || (filters.fixity === "needs-check" ? NEEDS_CHECK.includes(s) : s === filters.fixity);
  const copiesOf = new Map<string, FederationRow["copies"]>();
  for (const c of copies) {
    if (!wanted(c.status)) continue;
    const list = copiesOf.get(c.objectId) ?? [];
    list.push({ id: c.id, locationType: c.locationType, status: c.status });
    copiesOf.set(c.objectId, list);
  }

  const totals = new Map(matching.map((g) => [g.prefix, g]));
  const groups: FederationGroup[] = [];
  for (const o of objects) {
    const prefix = collectionOf(o.ocflId);
    let g = groups[groups.length - 1];
    if (!g || g.prefix !== prefix) {
      const from = (beforeIn.get(prefix) ?? 0) + 1;
      const t = totals.get(prefix);
      g = { prefix, objects: t?.objects ?? 0, belowPolicy: t?.belowPolicy ?? 0, from, to: from - 1, rows: [] };
      groups.push(g);
    }
    g.to++;
    g.rows.push({
      id: o.id,
      ocflId: o.ocflId,
      workspace: o.workspace,
      referenceCode: o.referenceCode,
      descriptionId: o.descriptionId,
      descriptionTitle: o.descriptionTitle,
      openDescription: o.descriptionId !== null && o.tenantId === requestTenantId,
      headVersion: o.headVersion,
      fileCount: o.fileCount,
      byteCount: o.byteCount,
      state: o.state,
      counted: o.counted,
      below: o.below ? { copies: o.counted, locationTypes: o.countedTypes } : null,
      copies: copiesOf.get(o.id) ?? [],
    });
  }

  const byStatus = Object.fromEntries(COPY_STATUSES.map((s) => [s, 0])) as Record<CopyStatusName, number>;
  for (const c of copyCounts) byStatus[c.status] += c.n;
  const present = new Set(copyCounts.map((c) => c.locationType));
  return {
    summary: {
      objects: all.reduce((n, g) => n + g.objects, 0),
      withdrawn: all.reduce((n, g) => n + g.withdrawn, 0),
      versions: all.reduce((n, g) => n + g.versions, 0),
      copies: { total: copyCounts.reduce((n, c) => n + c.n, 0), ...byStatus },
      belowPolicy: all.reduce((n, g) => n + g.belowPolicy, 0),
    },
    collections: all.map((g) => g.prefix),
    locationTypes: LOCATION_TYPES.filter((l) => present.has(l)),
    heldRoles: { local: copyCounts.some((c) => c.role === "local"), offline: copyCounts.some((c) => c.role === "offline") },
    total,
    pageSize: size,
    from: objects.length === 0 ? 0 : start + 1,
    to: objects.length === 0 ? 0 : start + objects.length,
    previousBefore: objects.length > 0 && start > 0 ? objects[0].ocflId : null,
    nextAfter: objects.length > 0 && start + objects.length < total ? objects[objects.length - 1].ocflId : null,
    groups,
  };
}

/** One object of the federation, or null. */
export async function readObject(db: Db, federationId: string, objectId: string): Promise<RegistryObject | null> {
  const rows = await db.all<RegistryObject>(sql`SELECT ${OBJECT_COLUMNS}
    FROM preservation_objects o ${OBJECT_JOINS}
    WHERE o.id = ${objectId} AND o.federation_id = ${federationId}`);
  return rows[0] ?? null;
}

export interface ObjectVersion {
  number: number;
  created: string;
  message: string;
  userName: string | null;
  fileCount: number;
  byteCount: number;
}

/** The object's versions, by number. */
export function readObjectVersions(db: Db, objectId: string): Promise<ObjectVersion[]> {
  return db.all<ObjectVersion>(sql`SELECT number, created, message, user_name AS userName,
      file_count AS fileCount, byte_count AS byteCount
    FROM preservation_versions WHERE object_id = ${objectId} ORDER BY number`);
}

/** The object's copies, each with its latest full check, retired ones included and last. */
export async function readObjectCopies(db: Db, objectId: string): Promise<RegistryCopy[]> {
  const rows = await db.all<CopyRow>(sql`SELECT ${COPY_COLUMNS}
    FROM preservation_copies c ${CHECK_JOIN}
    WHERE c.object_id = ${objectId}
    ORDER BY ${sql.raw(copyOrderSql())}`);
  return rows.map(toCopy);
}

/**
 * The OFFSET for a history page. A page past the last one reads from the end,
 * so an empty page is returned and SQLite never receives an offset beyond its
 * integer range.
 */
function historyOffset(page: number, total: number): number {
  const p = Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1;
  return Math.min((p - 1) * HISTORY_PAGE, total);
}

/** A page of the object's history, newest first, and the count of all of it. */
export async function readObjectHistory(
  db: Db,
  objectId: string,
  page: number,
): Promise<{ events: RegistryEvent[]; total: number }> {
  const [count] = await db.all<{ n: number }>(sql`SELECT count(*) AS n FROM preservation_events WHERE object_id = ${objectId}`);
  const events = await db.all<RegistryEvent>(sql`SELECT e.id AS id, e.kind AS kind, e.version AS version,
      e.copy_id AS copyId, e.result AS result, e.method AS method, e.origin AS origin, e.source AS source,
      u.name AS actorName, e.occurred_at AS occurredAt, e.recorded_at AS recordedAt,
      json_extract(e.detail, '$.hashed_scope') AS hashedScope
    FROM preservation_events e
    LEFT JOIN users u ON u.id = e.actor
    WHERE e.object_id = ${objectId}
    ORDER BY e.occurred_at DESC, e.id DESC
    LIMIT ${HISTORY_PAGE} OFFSET ${historyOffset(page, count?.n ?? 0)}`);
  return { events, total: count?.n ?? 0 };
}

/** When the object was withdrawn, from its latest `object-withdrawn` event; null when none is recorded. */
export async function readWithdrawnAt(db: Db, objectId: string): Promise<number | null> {
  const [row] = await db.all<{ at: number | null }>(sql`SELECT max(occurred_at) AS at FROM preservation_events
    WHERE object_id = ${objectId} AND kind = 'object-withdrawn'`);
  return row?.at ?? null;
}

/** The location types of the federation's copies that are not retired, in the filters' order. */
export async function readFederationLocationTypes(db: Db, federationId: string): Promise<RegistryCopy["locationType"][]> {
  const rows = await db.all<{ locationType: RegistryCopy["locationType"] }>(sql`SELECT DISTINCT c.location_type AS locationType
    FROM preservation_objects o
    JOIN preservation_copies c ON c.object_id = o.id
    WHERE o.federation_id = ${federationId} AND ${sql.raw(notRetiredSql())}`);
  const present = new Set(rows.map((r) => r.locationType));
  return LOCATION_TYPES.filter((l) => present.has(l));
}

// @version v0.12.0
