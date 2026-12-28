/**
 * Preservation — what the read-only pages show
 *
 * This module deals with turning what the preservation registry holds
 * into what the federation's preservation page, the page of one OCFL
 * object and the dashboard's count of copies show. It is pure: the
 * loaders read the rows (`./registry-read.server.ts`) and hand them
 * here, and the ledger (`./ledger.ts`) decides every copy's status, so
 * the pages and `fisqua preservation check` can never disagree about a
 * copy. Nothing here writes, and there is no action on any page: you
 * run checks from the command line, and intake checks each version it
 * writes.
 *
 * `parseFederationFilters` reads the federation page's search
 * parameters: `collection` (a collection prefix, the part of an OCFL id
 * before its `/`), `fixity` (a copy status, or `needs-check`), `location`
 * (a location type), `policy` (`below` or `met`), `description` (`linked`
 * or `unlinked`), and the page's place in the list, `after` or `before`
 * an OCFL id (keyset paging: the page is the objects after, or before,
 * that id in OCFL id order). A value it does not know is dropped, so a
 * stale link shows the page unfiltered rather than failing.
 *
 * `buildFederationPage` gives the page its parts from the whole
 * federation's rows. The page itself reads them in SQL
 * (`readFederationPage` in `./registry-read.server.ts`), and this is
 * the rule that read is tested against, and what the render tests build
 * their data with:
 *
 *   - the summary strip, from `federationSummary` over the whole
 *     federation, whatever the filters: objects (withdrawn ones among
 *     them), versions, the copies by status with retired copies left
 *     out, and how many objects are below the copy policy;
 *   - the rows, one per object, ordered by OCFL id and grouped by
 *     collection prefix. A row lists the object's copies that are not
 *     retired, each with its status. "Fixity of any copy" matches an
 *     object when any of those copies is in the state, and the row then
 *     lists only the copies in it; `needs-check` is the dashboard's set,
 *     failing, overdue, never checked and out of date. The location
 *     filter matches an object with a copy at that location type that
 *     is not retired. `below` matches an object the summary lists below
 *     policy, `met` an active object it does not (a withdrawn object is
 *     never below policy, and matches neither);
 *   - each group's count of matching objects and of those below
 *     policy, and the range of the group the page shows, since a page
 *     can start or end inside a group;
 *   - the collection prefixes and location types the federation has,
 *     for the filters' options, and whether it holds local or offline
 *     copies, for the policy box;
 *   - where the page sits: the 1-based range it shows of the matching
 *     objects, and the OCFL ids to read the previous page before and
 *     the next page after, null at either end.
 *
 * A row's `counted` is the object's present copies that are not behind
 * its head (the summary's count toward the policy), and `below` the
 * counts when the object is below policy. `openDescription` is true only
 * when the object's description is in the request's workspace: a
 * description of another workspace of the federation cannot be opened
 * from this host, so its title is shown without a link.
 *
 * `copiesNeedingCheck` counts what the dashboard card counts: the copies
 * that are not retired whose status is failing, overdue, never checked
 * or out of date, with each kind apart. The dashboard reads the same
 * count in SQL (`readCopyCounts`), and this is the rule it is tested
 * against.
 *
 * `buildObjectPage` gives the object page its copies, each with the
 * ledger's standing, its cadence and its next check (`next`): a date;
 * `now` when it is never checked or failing; `after_update` when it is
 * out of date, since it is brought up to date and then checked; and
 * `not_scheduled` when the policy schedules no check of it. Retired
 * copies stay in the table, with their state. `below` is the object's
 * shortfall against the policy, or null. Each history event carries the
 * location type of the copy it names.
 *
 * Times are epoch milliseconds.
 *
 * @version v0.12.0
 */

import type {
  PRESERVATION_COPY_ROLES,
  PRESERVATION_COPY_STATES,
  PRESERVATION_LOCATION_TYPES,
  PRESERVATION_OBJECT_STATES,
} from "../../db/schema";
import {
  COPY_STATUSES,
  cadenceDaysOf,
  copyStanding,
  copyStatus,
  federationSummary,
  type CopyStanding,
  type CopyStatusName,
  type LedgerCheck,
} from "./ledger";
import type { PreservationPolicy } from "./policy";

export type LocationType = (typeof PRESERVATION_LOCATION_TYPES)[number];

/** The location types, in the order the filters list them. */
export const LOCATION_TYPES: readonly LocationType[] = ["b2", "dropbox", "nas", "glacier", "ucsb-storage", "physical-media", "other"];

/** The statuses the dashboard counts as needing a check. */
export const NEEDS_CHECK: readonly CopyStatusName[] = ["failing", "overdue", "never-checked", "stale"];

export type FixityFilter = CopyStatusName | "needs-check";

/** The fixity filter's options, in the order the page lists them. */
export const FIXITY_FILTERS: readonly FixityFilter[] = [...COPY_STATUSES, "needs-check"];

/** One OCFL object as the pages read it. */
export interface RegistryObject {
  id: string;
  tenantId: string;
  /** The workspace's slug. */
  workspace: string | null;
  digestAlgorithm: string;
  inventorySha256: string;
  ocflId: string;
  referenceCode: string;
  /** The linked description, when it is in the object's workspace. */
  descriptionId: string | null;
  descriptionTitle: string | null;
  unitKind: string;
  headVersion: number;
  state: (typeof PRESERVATION_OBJECT_STATES)[number];
  /** The head version's files and bytes. */
  fileCount: number | null;
  byteCount: number | null;
}

/** A fixity check as the pages read it: the ledger's check with what it hashed. */
export interface RegistryCheck extends LedgerCheck {
  hashedScope: string | null;
  version: number | null;
}

/** One copy as the pages read it, with its latest full fixity check. */
export interface RegistryCopy {
  id: string;
  objectId: string;
  locationType: LocationType;
  locator: string;
  role: (typeof PRESERVATION_COPY_ROLES)[number];
  state: (typeof PRESERVATION_COPY_STATES)[number];
  headVersionSeen: number | null;
  objectLock: "none" | "compliance";
  retainUntil: number | null;
  latestCheck: RegistryCheck | null;
}

export interface FederationRegistry {
  objects: RegistryObject[];
  copies: RegistryCopy[];
}

export interface FederationFilters {
  collection: string | null;
  fixity: FixityFilter | null;
  location: LocationType | null;
  policy: "below" | "met" | null;
  description: "linked" | "unlinked" | null;
  /** Read the objects after this OCFL id; null from the start. */
  after: string | null;
  /** Read the objects before this OCFL id, the page before; null unless set. */
  before: string | null;
}

/** The page's filters from its search parameters; see the module header. */
export function parseFederationFilters(params: URLSearchParams): FederationFilters {
  const pick = <V extends string>(name: string, known: readonly V[]): V | null => {
    const v = params.get(name);
    return v !== null && (known as readonly string[]).includes(v) ? (v as V) : null;
  };
  const collection = params.get("collection");
  const id = (name: string) => {
    const v = params.get(name);
    return v && v.includes("/") ? v : null;
  };
  const before = id("before");
  return {
    collection: collection && /^[^/]+$/.test(collection) ? collection : null,
    fixity: pick("fixity", FIXITY_FILTERS),
    location: pick("location", LOCATION_TYPES),
    policy: pick("policy", ["below", "met"] as const),
    description: pick("description", ["linked", "unlinked"] as const),
    after: before === null ? id("after") : null,
    before,
  };
}

/** The collection prefix of an OCFL id: the part before its `/`. */
export const collectionOf = (ocflId: string) => ocflId.slice(0, ocflId.indexOf("/"));

export interface RowCopy {
  id: string;
  locationType: LocationType;
  status: CopyStatusName;
}

export interface FederationRow {
  id: string;
  ocflId: string;
  workspace: string | null;
  referenceCode: string;
  descriptionId: string | null;
  descriptionTitle: string | null;
  openDescription: boolean;
  headVersion: number;
  fileCount: number | null;
  byteCount: number | null;
  state: RegistryObject["state"];
  counted: number;
  below: { copies: number; locationTypes: number } | null;
  copies: RowCopy[];
}

export interface FederationGroup {
  prefix: string;
  /** Matching objects in the group, over every page. */
  objects: number;
  /** Matching objects in the group below policy, over every page. */
  belowPolicy: number;
  /** The 1-based range of the group's matching objects this page shows. */
  from: number;
  to: number;
  rows: FederationRow[];
}

export interface FederationPage {
  summary: {
    objects: number;
    withdrawn: number;
    versions: number;
    copies: { total: number } & Record<CopyStatusName, number>;
    belowPolicy: number;
  };
  collections: string[];
  locationTypes: LocationType[];
  heldRoles: { local: boolean; offline: boolean };
  /** Matching objects over every page. */
  total: number;
  pageSize: number;
  /** The 1-based range of the matching objects this page shows; 0 and 0 when none. */
  from: number;
  to: number;
  /** The OCFL id to read the previous page before; null on the first page. */
  previousBefore: string | null;
  /** The OCFL id to read the next page after; null on the last page. */
  nextAfter: string | null;
  groups: FederationGroup[];
}

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The order copies are listed in: retired ones last, then by location
 * type (`LOCATION_TYPES`), locator and id. `copyOrderSql` in
 * `./registry-read.server.ts` gives the same order in SQL.
 */
const byCopyOrder = (a: RegistryCopy, b: RegistryCopy) =>
  Number(a.state === "retired") - Number(b.state === "retired") ||
  LOCATION_TYPES.indexOf(a.locationType) - LOCATION_TYPES.indexOf(b.locationType) ||
  byString(a.locator, b.locator) ||
  byString(a.id, b.id);

/** Each copy's status, from the ledger. */
function statusesOf(registry: FederationRegistry, policy: PreservationPolicy, now: number): Map<string, CopyStatusName> {
  const objects = new Map(registry.objects.map((o) => [o.id, o]));
  const out = new Map<string, CopyStatusName>();
  for (const c of registry.copies) {
    const o = objects.get(c.objectId);
    if (!o) continue;
    out.set(c.id, copyStatus(c, c.latestCheck, o, policy, now));
  }
  return out;
}

function checksOf(copies: readonly RegistryCopy[]): Map<string, LedgerCheck> {
  const out = new Map<string, LedgerCheck>();
  for (const c of copies) if (c.latestCheck) out.set(c.id, c.latestCheck);
  return out;
}

/** The federation page's parts; see the module header. */
export function buildFederationPage(
  registry: FederationRegistry,
  policy: PreservationPolicy,
  filters: FederationFilters,
  now: number,
  requestTenantId: string,
  pageSize: number,
): FederationPage {
  const ids = new Set(registry.objects.map((o) => o.id));
  const copies = registry.copies.filter((c) => ids.has(c.objectId));
  const summary = federationSummary(registry.objects, copies, checksOf(copies), policy, now);
  const below = new Map(summary.belowPolicy.map((b) => [b.objectId, b]));
  const status = statusesOf(registry, policy, now);

  const copiesOf = new Map<string, RegistryCopy[]>();
  for (const c of [...copies].sort(byCopyOrder)) {
    if (c.state === "retired") continue;
    const list = copiesOf.get(c.objectId);
    if (list) list.push(c);
    else copiesOf.set(c.objectId, [c]);
  }

  const wanted = (s: CopyStatusName) =>
    filters.fixity === null || (filters.fixity === "needs-check" ? NEEDS_CHECK.includes(s) : s === filters.fixity);

  const rows: FederationRow[] = [];
  const sorted = [...registry.objects].sort((a, b) => byString(a.ocflId, b.ocflId));
  for (const o of sorted) {
    if (filters.collection !== null && collectionOf(o.ocflId) !== filters.collection) continue;
    if (filters.description === "linked" && o.descriptionId === null) continue;
    if (filters.description === "unlinked" && o.descriptionId !== null) continue;
    const short = below.get(o.id);
    if (filters.policy === "below" && !short) continue;
    if (filters.policy === "met" && (short || o.state !== "active")) continue;
    const live = copiesOf.get(o.id) ?? [];
    if (filters.location !== null && !live.some((c) => c.locationType === filters.location)) continue;
    const shown = live.filter((c) => wanted(status.get(c.id)!));
    if (filters.fixity !== null && shown.length === 0) continue;
    const counted = live.filter(
      (c) => c.state === "present" && !(c.headVersionSeen !== null && c.headVersionSeen < o.headVersion),
    ).length;
    rows.push({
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
      counted,
      below: short ? { copies: short.copies, locationTypes: short.locationTypes } : null,
      copies: shown.map((c) => ({ id: c.id, locationType: c.locationType, status: status.get(c.id)! })),
    });
  }

  let start = 0;
  if (filters.after !== null) start = rows.filter((r) => r.ocflId <= filters.after!).length;
  if (filters.before !== null) start = Math.max(0, rows.filter((r) => r.ocflId < filters.before!).length - pageSize);
  const end = filters.before !== null ? Math.min(rows.length, rows.filter((r) => r.ocflId < filters.before!).length) : start + pageSize;
  const onPage = rows.slice(start, Math.min(end, start + pageSize));

  // Each group's totals over every page, and its position at the page's start.
  const totals = new Map<string, { objects: number; belowPolicy: number }>();
  const before = new Map<string, number>();
  rows.forEach((r, i) => {
    const prefix = collectionOf(r.ocflId);
    const t = totals.get(prefix) ?? { objects: 0, belowPolicy: 0 };
    t.objects++;
    if (r.below) t.belowPolicy++;
    totals.set(prefix, t);
    if (i < start) before.set(prefix, (before.get(prefix) ?? 0) + 1);
  });
  const groups: FederationGroup[] = [];
  for (const r of onPage) {
    const prefix = collectionOf(r.ocflId);
    let g = groups[groups.length - 1];
    if (!g || g.prefix !== prefix) {
      const from = (before.get(prefix) ?? 0) + 1;
      g = { prefix, ...totals.get(prefix)!, from, to: from - 1, rows: [] };
      groups.push(g);
    }
    g.rows.push(r);
    g.to++;
  }

  const collections = [...new Set(registry.objects.map((o) => collectionOf(o.ocflId)))].sort(byString);
  const live = copies.filter((c) => c.state !== "retired");
  const present = new Set(live.map((c) => c.locationType));
  return {
    summary: {
      objects: summary.objects,
      withdrawn: summary.withdrawnObjects,
      versions: summary.versions,
      copies: summary.copies,
      belowPolicy: summary.belowPolicy.length,
    },
    collections,
    locationTypes: LOCATION_TYPES.filter((l) => present.has(l)),
    heldRoles: { local: live.some((c) => c.role === "local"), offline: live.some((c) => c.role === "offline") },
    total: rows.length,
    pageSize,
    from: onPage.length === 0 ? 0 : start + 1,
    to: onPage.length === 0 ? 0 : start + onPage.length,
    previousBefore: onPage.length > 0 && start > 0 ? onPage[0].ocflId : null,
    nextAfter: onPage.length > 0 && start + onPage.length < rows.length ? onPage[onPage.length - 1].ocflId : null,
    groups,
  };
}

export interface NeedingCheck {
  total: number;
  failing: number;
  overdue: number;
  neverChecked: number;
  stale: number;
}

/** The copies the dashboard counts as needing a check; see the module header. */
export function copiesNeedingCheck(registry: FederationRegistry, policy: PreservationPolicy, now: number): NeedingCheck {
  const out: NeedingCheck = { total: 0, failing: 0, overdue: 0, neverChecked: 0, stale: 0 };
  const retired = new Set(registry.copies.filter((c) => c.state === "retired").map((c) => c.id));
  for (const [id, s] of statusesOf(registry, policy, now)) {
    if (retired.has(id) || !NEEDS_CHECK.includes(s)) continue;
    out.total++;
    if (s === "failing") out.failing++;
    else if (s === "overdue") out.overdue++;
    else if (s === "never-checked") out.neverChecked++;
    else out.stale++;
  }
  return out;
}

/** One history event as the object page reads it. */
export interface RegistryEvent {
  id: string;
  kind: string;
  version: number | null;
  copyId: string | null;
  result: string | null;
  method: string | null;
  origin: string;
  source: string | null;
  /** The name of the person who acted, when the event names one Fisqua knows. */
  actorName: string | null;
  occurredAt: number;
  recordedAt: number;
  hashedScope: string | null;
}

export type NextCheck =
  | { kind: "date"; at: number }
  | { kind: "now" }
  | { kind: "after_update" }
  | { kind: "not_scheduled" };

export interface ObjectPageCopy extends RegistryCopy {
  standing: CopyStanding;
  next: NextCheck;
}

export interface ObjectPage {
  copies: ObjectPageCopy[];
  /** Each copy's days between checks; null when the policy schedules none. */
  cadence: Record<string, number | null>;
  below: { copies: number; locationTypes: number } | null;
  history: (RegistryEvent & { copyLocation: LocationType | null })[];
}

function nextOf(standing: CopyStanding): NextCheck {
  switch (standing.status) {
    case "never-checked":
    case "failing":
      return { kind: "now" };
    case "stale":
      return { kind: "after_update" };
    default:
      return standing.dueAt === null ? { kind: "not_scheduled" } : { kind: "date", at: standing.dueAt };
  }
}

/** The object page's parts; see the module header. */
export function buildObjectPage(
  object: RegistryObject,
  copies: readonly RegistryCopy[],
  events: readonly RegistryEvent[],
  policy: PreservationPolicy,
  now: number,
): ObjectPage {
  const mine = copies.filter((c) => c.objectId === object.id);
  const summary = federationSummary([object], mine, checksOf(mine), policy, now);
  const short = summary.belowPolicy[0];
  const location = new Map(mine.map((c) => [c.id, c.locationType]));
  return {
    copies: mine.map((c) => {
      const standing = copyStanding(c, c.latestCheck, object, policy, now);
      return { ...c, standing, next: nextOf(standing) };
    }),
    cadence: Object.fromEntries(mine.map((c) => [c.id, cadenceDaysOf(c, policy)])),
    below: short ? { copies: short.copies, locationTypes: short.locationTypes } : null,
    history: events.map((e) => ({ ...e, copyLocation: e.copyId ? (location.get(e.copyId) ?? null) : null })),
  };
}

// @version v0.12.0
