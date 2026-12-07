/**
 * Preservation — the Fixity Ledger
 *
 * This module deals with what the registry says about each copy of an
 * OCFL object: whether the copy holds the object's head version, how its
 * latest fixity check went, when its next check is due, and whether the
 * object has the copies the federation's policy asks. It is pure: it
 * reads no database. The preservation pages and the registry dump hand it
 * the rows they have read, and `fisqua preservation check`
 * (`scripts/lib/preservation-cli/check.ts`) reports each copy's standing
 * from it.
 *
 * `latestCheckOf(copyId, events)` is the copy's latest `fixity-check`
 * event with a result, or null. Only events whose `copyId` is the copy's
 * count, and only full checks: a check whose detail says it hashed only
 * its head version (`hashedScope` `head_version`, as intake's checks of
 * a new version do) is, for v2 and later, recorded as a check of that
 * version and is not the copy's fixity pass, so it neither sets nor
 * resets the cadence. Of v1 (`version` 1), the only version there is, it
 * hashed every file of every version and is a full check. A check that
 * compared the root files alone (`root_files`) is never a full check.
 * Checks are ordered by `occurredAt`, then `recordedAt`; on a tie a
 * check that did not pass is taken as the later, and when that does not
 * tell them apart either, the check with the greater id (compared as
 * strings), so the latest check does not depend on the order the events
 * are given in. Imported checks
 * count like run ones: the reviewed checks file vouches for them.
 * `isFullCheck` and `becomesLatestCheck` are that rule for one event, and
 * `latestCheckOf` folds the second over the events; the registry keeps
 * each copy's latest check on its row by the same rule
 * (`./copy-status-sql.ts`).
 *
 * `copyStatus(copy, latestCheck, object, policy, now)` is the copy's
 * status, and `copyStanding` the same with the dates and the reason
 * behind it. In this order:
 *
 *   - `stale`: the copy's `headVersionSeen` is below the object's
 *     `headVersion`; the copy last verified an earlier version than the
 *     registry's head, so its checks cannot speak for the head, whatever
 *     they found. A copy that has verified no version yet (null) is not
 *     stale. `dueAt` is null: the copy is brought up to date, then
 *     checked.
 *   - `failing`: the latest check is a `fail` or a `partial`. `dueAt` is
 *     that check's time.
 *   - `never-checked`: no check of the copy is recorded; due at once,
 *     `dueAt` null.
 *   - Otherwise the latest check is a pass, and the cadence decides: the
 *     policy's `locationCadenceDays` for the copy's location type when it
 *     gives one (a Dropbox copy always has one, under 180 days), and
 *     otherwise `cadenceDays` for the copy's role (`./policy.ts`).
 *     `dueAt` is the pass plus the cadence. Before `dueAt` the copy is
 *     `ok`; from `dueAt` it is `due`; from one more cadence after `dueAt`
 *     it is `overdue`. A cadence of null schedules no check: the copy
 *     stays `ok` and `dueAt` is null.
 *
 * `federationSummary(objects, copies, latestChecks, policy, now)` counts
 * the objects (and how many of them are withdrawn), their versions (an
 * object's versions run from 1 to its head, so its head is their number),
 * and the copies by status, retired copies left out. It lists the active
 * objects below the policy's `minCopies` or `minLocationTypes`, counting
 * an object's `present` copies that are not behind its head (a copy that
 * last verified an earlier version does not count; one that has verified
 * none yet does), an object with no copy at all included; a withdrawn
 * object is never below policy. A copy whose object
 * is not among `objects` is refused.
 *
 * Times are epoch milliseconds.
 *
 * @version v0.11.0
 */

import type {
  PRESERVATION_COPY_ROLES,
  PRESERVATION_COPY_STATES,
  PRESERVATION_EVENT_RESULTS,
  PRESERVATION_LOCATION_TYPES,
  PRESERVATION_OBJECT_STATES,
} from "../../db/schema";
import type { PreservationPolicy } from "./policy";

export const DAY_MS = 86_400_000;

export type CopyStatusName = "ok" | "due" | "overdue" | "never-checked" | "failing" | "stale";

/** Every status, in the order the summary counts them. */
export const COPY_STATUSES: readonly CopyStatusName[] = ["ok", "due", "overdue", "never-checked", "failing", "stale"];

/** The fields of an object the ledger reads. */
export interface LedgerObject {
  id: string;
  headVersion: number;
  state: (typeof PRESERVATION_OBJECT_STATES)[number];
}

/** The fields of a copy the ledger reads. */
export interface LedgerCopy {
  id: string;
  objectId: string;
  locationType: (typeof PRESERVATION_LOCATION_TYPES)[number];
  role: (typeof PRESERVATION_COPY_ROLES)[number];
  state: (typeof PRESERVATION_COPY_STATES)[number];
  /** The head version the copy last verified; null until one is. */
  headVersionSeen: number | null;
}

/** One fixity check of a copy. */
export interface LedgerCheck {
  id: string;
  copyId: string;
  result: (typeof PRESERVATION_EVENT_RESULTS)[number];
  method: string | null;
  origin: string;
  occurredAt: number;
  recordedAt: number;
}

/** The fields of any registry event `latestCheckOf` reads. */
export interface LedgerEvent {
  id: string;
  copyId: string | null;
  kind: string;
  result: string | null;
  method: string | null;
  origin: string;
  occurredAt: number;
  recordedAt: number;
  /** What the check hashed, from its detail's `hashed_scope`; `head_version` is a full check only of v1. */
  hashedScope?: string | null;
  /** The version the check concerns, when it names one. */
  version?: number | null;
}

export interface CopyStanding {
  status: CopyStatusName;
  /** The latest check of the copy, whatever its result, or null. */
  lastCheck: LedgerCheck | null;
  /** When the copy last passed, when its latest check is that pass; otherwise null. */
  lastPass: number | null;
  /** When the next check is due; null when due at once with no check, stale, or never scheduled. */
  dueAt: number | null;
  reason: string;
}

/** The days between checks of this copy, from the policy; null when the policy schedules none. */
export function cadenceDaysOf(copy: Pick<LedgerCopy, "locationType" | "role">, policy: PreservationPolicy): number | null {
  const byLocation = (policy.locationCadenceDays as Partial<Record<string, number>>)[copy.locationType];
  if (typeof byLocation === "number") return byLocation;
  return policy.cadenceDays[copy.role];
}

const isLater = (a: { id: string; occurredAt: number; recordedAt: number; result: string | null }, b: typeof a) =>
  a.occurredAt !== b.occurredAt
    ? a.occurredAt > b.occurredAt
    : a.recordedAt !== b.recordedAt
      ? a.recordedAt > b.recordedAt
      : (a.result !== "pass") !== (b.result !== "pass")
        ? a.result !== "pass"
        : a.id > b.id;

const RESULTS = new Set<string>(["pass", "fail", "partial"]);

/** A check of the root files alone, or of only its head version after v1: not every file of every version. */
export const isPartial = (e: Pick<LedgerEvent, "hashedScope" | "version">) =>
  e.hashedScope === "root_files" || (e.hashedScope === "head_version" && e.version !== 1);

/** A `fixity-check` with a result that hashed every file of every version: one that can be a copy's latest check. */
export const isFullCheck = (e: Pick<LedgerEvent, "kind" | "result" | "hashedScope" | "version">) =>
  e.kind === "fixity-check" && e.result !== null && RESULTS.has(e.result) && !isPartial(e);

/**
 * Whether `e` becomes the copy's latest check when `current` is the
 * latest so far (null when there is none): a full check later than
 * `current`, by `latestCheckOf`'s order. The writers that record a check
 * keep a copy's stored latest check by this rule.
 */
export function becomesLatestCheck(
  current: Pick<LedgerEvent, "id" | "occurredAt" | "recordedAt" | "result"> | null,
  e: Pick<LedgerEvent, "id" | "kind" | "result" | "hashedScope" | "version" | "occurredAt" | "recordedAt">,
): boolean {
  return isFullCheck(e) && (current === null || isLater(e, current));
}

/** The copy's latest fixity check among `events`, or null; see the module header. */
export function latestCheckOf(copyId: string, events: readonly LedgerEvent[]): LedgerCheck | null {
  let latest: LedgerEvent | null = null;
  for (const e of events) {
    if (e.copyId === copyId && becomesLatestCheck(latest, e)) latest = e;
  }
  if (!latest) return null;
  return {
    id: latest.id, copyId, result: latest.result as LedgerCheck["result"], method: latest.method, origin: latest.origin,
    occurredAt: latest.occurredAt, recordedAt: latest.recordedAt,
  };
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The copy's status with its dates and reason; see the module header. */
export function copyStanding(
  copy: LedgerCopy,
  latestCheck: LedgerCheck | null,
  object: LedgerObject,
  policy: PreservationPolicy,
  now: number,
): CopyStanding {
  const lastPass = latestCheck?.result === "pass" ? latestCheck.occurredAt : null;
  const base = { lastCheck: latestCheck, lastPass };
  if (copy.headVersionSeen !== null && copy.headVersionSeen < object.headVersion) {
    return {
      ...base, status: "stale", dueAt: null,
      reason: `the copy last verified v${copy.headVersionSeen}; the object's head is v${object.headVersion}`,
    };
  }
  if (!latestCheck) return { ...base, status: "never-checked", dueAt: null, reason: "no fixity check of this copy is recorded" };
  if (latestCheck.result !== "pass") {
    return {
      ...base, status: "failing", dueAt: latestCheck.occurredAt,
      reason: `the latest check, on ${isoDay(latestCheck.occurredAt)}, is a ${latestCheck.result}`,
    };
  }
  const passed = latestCheck.occurredAt;
  const cadence = cadenceDaysOf(copy, policy);
  if (cadence === null) {
    return { ...base, status: "ok", dueAt: null, reason: `passed on ${isoDay(passed)}; the policy schedules no check for this copy` };
  }
  const dueAt = passed + cadence * DAY_MS;
  const status: CopyStatusName = now < dueAt ? "ok" : now < dueAt + cadence * DAY_MS ? "due" : "overdue";
  const reason =
    status === "ok"
      ? `passed on ${isoDay(passed)}; next check due on ${isoDay(dueAt)} (every ${cadence} days)`
      : status === "due"
        ? `passed on ${isoDay(passed)}; due since ${isoDay(dueAt)} (every ${cadence} days)`
        : `passed on ${isoDay(passed)}; due since ${isoDay(dueAt)}, more than one interval of ${cadence} days ago`;
  return { ...base, status, dueAt, reason };
}

/** The copy's status: `ok | due | overdue | never-checked | failing | stale`; see the module header. */
export function copyStatus(
  copy: LedgerCopy,
  latestCheck: LedgerCheck | null,
  object: LedgerObject,
  policy: PreservationPolicy,
  now: number,
): CopyStatusName {
  return copyStanding(copy, latestCheck, object, policy, now).status;
}

export interface BelowPolicy {
  objectId: string;
  /** The object's present copies that are not behind its head. */
  copies: number;
  /** The distinct location types of its present copies. */
  locationTypes: number;
  reasons: string[];
}

export interface FederationSummary {
  /** Every object given, withdrawn ones included. */
  objects: number;
  withdrawnObjects: number;
  /** The versions of every object given. */
  versions: number;
  /** The copies by status, retired copies left out. */
  copies: { total: number } & Record<CopyStatusName, number>;
  belowPolicy: BelowPolicy[];
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The federation's objects, versions and copies, and its objects below policy; see the module header. */
export function federationSummary(
  objects: readonly LedgerObject[],
  copies: readonly LedgerCopy[],
  latestChecks: ReadonlyMap<string, LedgerCheck>,
  policy: PreservationPolicy,
  now: number,
): FederationSummary {
  const counts = { total: 0, ...Object.fromEntries(COPY_STATUSES.map((s) => [s, 0])) } as FederationSummary["copies"];
  const byId = new Map(objects.map((o) => [o.id, o]));
  const present = new Map<string, LedgerCopy[]>(objects.map((o) => [o.id, []]));
  for (const copy of copies) {
    const object = byId.get(copy.objectId);
    if (!object) throw new Error(`The copy ${copy.id} is of the object ${copy.objectId}, which the summary was not given`);
    if (copy.state === "retired") continue;
    counts.total++;
    counts[copyStatus(copy, latestChecks.get(copy.id) ?? null, object, policy, now)]++;
    const behind = copy.headVersionSeen !== null && copy.headVersionSeen < object.headVersion;
    if (copy.state === "present" && !behind) present.get(copy.objectId)!.push(copy);
  }
  const belowPolicy: BelowPolicy[] = [];
  const active = objects.filter((o) => o.state === "active").map((o) => o.id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const objectId of active) {
    const here = present.get(objectId)!;
    const types = new Set(here.map((c) => c.locationType)).size;
    const reasons: string[] = [];
    if (here.length < policy.minCopies) reasons.push(`${plural(here.length, "copy", "copies")} of the ${policy.minCopies} the policy asks`);
    if (types < policy.minLocationTypes) {
      reasons.push(`${plural(types, "location type", "location types")} of the ${policy.minLocationTypes} the policy asks`);
    }
    if (reasons.length > 0) belowPolicy.push({ objectId, copies: here.length, locationTypes: types, reasons });
  }
  return {
    objects: objects.length,
    withdrawnObjects: objects.filter((o) => o.state === "withdrawn").length,
    versions: objects.reduce((n, o) => n + o.headVersion, 0),
    copies: counts,
    belowPolicy,
  };
}

// @version v0.11.0
