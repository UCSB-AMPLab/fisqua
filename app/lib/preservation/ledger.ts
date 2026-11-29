/**
 * Preservation — the Fixity Ledger
 *
 * This module deals with what the registry's events say about each copy
 * of a bag: when it last passed a check, when it was last checked at
 * all, when its next check is due, and whether it is ok, due, overdue or
 * never checked. It is pure: it reads no database. The preservation pages
 * and the registry dump hand it copies and events they have read, and
 * `fisqua preservation check` uses it to find the copies that are due.
 *
 * `copyStatus(copy, events, policy, now)`:
 *
 *   - Only `fixity-check` events whose `copyId` is the copy's count. An
 *     event without a copy, against another copy, or of another kind
 *     does not. Imported checks count like run ones: the reviewed checks
 *     file vouches for them (registration, `scripts/lib/preservation-cli/
 *     register.ts`).
 *   - The cadence is the policy's `locationCadenceDays` for the copy's
 *     location type when it gives one (a Dropbox copy always has one,
 *     under 180 days), and otherwise `cadenceDays` for the copy's role.
 *     A cadence of null schedules no check (`app/lib/preservation/
 *     policy.ts`).
 *   - A copy with no check at all is `never-checked`, due at once
 *     (`dueAt` null).
 *   - A copy whose latest check is a `fail` or a `partial` is `overdue`
 *     at once, whether or not it passed before; `dueAt` is that check's
 *     time. Checks are ordered by `occurredAt`, then `recordedAt`, and on
 *     a tie a check that did not pass is taken as the later.
 *   - Otherwise the copy's latest check is a pass: `dueAt` is that pass
 *     plus the cadence. Before `dueAt` the copy is `ok`; from `dueAt` it
 *     is `due`; from one more cadence after `dueAt` it is `overdue`. With
 *     no cadence it stays `ok` and `dueAt` is null.
 *
 * `federationSummary(copies, eventsByCopy, policy, now, bagIds?)` counts
 * the copies by state (decommissioned copies left out) and lists the
 * bags below the policy's `minCopies` or `minLocationTypes`, counting a
 * bag's `present` copies only. A bag is known from its copies, and from
 * `bagIds` when given, so a bag with no copy at all is listed too.
 *
 * Times are epoch milliseconds.
 *
 * @version v0.10.0
 */

import type {
  PRESERVATION_COPY_ROLES,
  PRESERVATION_COPY_STATES,
  PRESERVATION_LOCATION_TYPES,
} from "../../db/schema";
import type { PreservationPolicy } from "./policy";

export const DAY_MS = 86_400_000;

export type CopyState = "ok" | "due" | "overdue" | "never-checked";

/** The fields of a copy the ledger reads. */
export interface LedgerCopy {
  id: string;
  bagId: string;
  locationType: (typeof PRESERVATION_LOCATION_TYPES)[number];
  role: (typeof PRESERVATION_COPY_ROLES)[number];
  state: (typeof PRESERVATION_COPY_STATES)[number];
}

/** The fields of an event the ledger reads. */
export interface LedgerEvent {
  id: string;
  copyId: string | null;
  kind: string;
  result: string | null;
  method: string | null;
  origin: string;
  occurredAt: number;
  recordedAt: number;
}

export interface LastCheck {
  at: number;
  result: string;
  method: string | null;
  origin: string;
}

export interface CopyStatus {
  /** When the copy last passed a check, or null. */
  lastPass: number | null;
  /** The latest check of the copy, whatever its result, or null. */
  lastCheck: LastCheck | null;
  /** When the next check is due; null when due at once with no check, or never scheduled. */
  dueAt: number | null;
  state: CopyState;
  reason: string;
}

/** The days between checks of this copy, from the policy; null when the policy schedules none. */
export function cadenceDaysOf(copy: Pick<LedgerCopy, "locationType" | "role">, policy: PreservationPolicy): number | null {
  const byLocation = (policy.locationCadenceDays as Partial<Record<string, number>>)[copy.locationType];
  if (typeof byLocation === "number") return byLocation;
  return policy.cadenceDays[copy.role];
}

const isLater = (a: LedgerEvent, b: LedgerEvent) =>
  a.occurredAt !== b.occurredAt
    ? a.occurredAt > b.occurredAt
    : a.recordedAt !== b.recordedAt
      ? a.recordedAt > b.recordedAt
      : a.result !== "pass" && b.result === "pass";

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** One copy's standing in the ledger; see the module header. */
export function copyStatus(copy: LedgerCopy, events: LedgerEvent[], policy: PreservationPolicy, now: number): CopyStatus {
  const checks = events.filter((e) => e.kind === "fixity-check" && e.copyId === copy.id && e.result !== null);
  let latest: LedgerEvent | null = null;
  let latestPass: LedgerEvent | null = null;
  for (const e of checks) {
    if (!latest || isLater(e, latest)) latest = e;
    if (e.result === "pass" && (!latestPass || isLater(e, latestPass))) latestPass = e;
  }
  const lastPass = latestPass?.occurredAt ?? null;
  const lastCheck = latest ? { at: latest.occurredAt, result: latest.result!, method: latest.method, origin: latest.origin } : null;
  if (!latest) return { lastPass, lastCheck, dueAt: null, state: "never-checked", reason: "no fixity check of this copy is recorded" };
  if (latest.result !== "pass") {
    return {
      lastPass, lastCheck, dueAt: latest.occurredAt, state: "overdue",
      reason: `the latest check, on ${isoDay(latest.occurredAt)}, is a ${latest.result}` +
        (lastPass === null ? ", and the copy has never passed" : `, after the last pass on ${isoDay(lastPass)}`),
    };
  }
  const cadence = cadenceDaysOf(copy, policy);
  if (cadence === null) {
    return { lastPass, lastCheck, dueAt: null, state: "ok", reason: `passed on ${isoDay(lastPass!)}; the policy schedules no check for this copy` };
  }
  const dueAt = lastPass! + cadence * DAY_MS;
  const state: CopyState = now < dueAt ? "ok" : now < dueAt + cadence * DAY_MS ? "due" : "overdue";
  const reason =
    state === "ok"
      ? `passed on ${isoDay(lastPass!)}; next check due on ${isoDay(dueAt)} (every ${cadence} days)`
      : state === "due"
        ? `passed on ${isoDay(lastPass!)}; due since ${isoDay(dueAt)} (every ${cadence} days)`
        : `passed on ${isoDay(lastPass!)}; due since ${isoDay(dueAt)}, more than one interval of ${cadence} days ago`;
  return { lastPass, lastCheck, dueAt, state, reason };
}

export interface BelowPolicy {
  bagId: string;
  /** The bag's present copies. */
  copies: number;
  /** The distinct location types of its present copies. */
  locationTypes: number;
  reasons: string[];
}

export interface FederationSummary {
  copies: { total: number } & Record<CopyState, number>;
  bags: number;
  belowPolicy: BelowPolicy[];
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The federation's copies counted by state, and its bags below policy; see the module header. */
export function federationSummary(
  copies: LedgerCopy[],
  eventsByCopy: Map<string, LedgerEvent[]>,
  policy: PreservationPolicy,
  now: number,
  bagIds: string[] = [],
): FederationSummary {
  const counts: FederationSummary["copies"] = { total: 0, ok: 0, due: 0, overdue: 0, "never-checked": 0 };
  const byBag = new Map<string, LedgerCopy[]>();
  for (const id of bagIds) byBag.set(id, []);
  for (const copy of copies) {
    if (!byBag.has(copy.bagId)) byBag.set(copy.bagId, []);
    if (copy.state === "decommissioned") continue;
    counts.total++;
    counts[copyStatus(copy, eventsByCopy.get(copy.id) ?? [], policy, now).state]++;
    if (copy.state === "present") byBag.get(copy.bagId)!.push(copy);
  }
  const belowPolicy: BelowPolicy[] = [];
  for (const [bagId, present] of [...byBag].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const types = new Set(present.map((c) => c.locationType)).size;
    const reasons: string[] = [];
    if (present.length < policy.minCopies) reasons.push(`${plural(present.length, "copy", "copies")} of the ${policy.minCopies} the policy asks`);
    if (types < policy.minLocationTypes) {
      reasons.push(`${plural(types, "location type", "location types")} of the ${policy.minLocationTypes} the policy asks`);
    }
    if (reasons.length > 0) belowPolicy.push({ bagId, copies: present.length, locationTypes: types, reasons });
  }
  return { copies: counts, bags: byBag.size, belowPolicy };
}

// @version v0.10.0
