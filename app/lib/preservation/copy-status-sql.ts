/**
 * Preservation — a copy's latest check and status, in SQL
 *
 * This module deals with the SQL side of the fixity ledger
 * (`./ledger.ts`): keeping each copy's latest full fixity check on the
 * copy's own row, and computing a copy's status from that row, so the
 * preservation pages can filter, count and page copies by status in the
 * database instead of reading every event into TypeScript. The SQL here
 * agrees with the ledger exactly; the tests hold the two together. It is
 * pure: it builds SQL text and reads no database. Every value it puts in
 * the text is an event id it quotes, an integer it checks, or a name from
 * a fixed list, so the text can be run as it is, or wrapped in Drizzle's
 * `sql.raw`.
 *
 * `recordLatestCheckSql(eventId)` is one UPDATE that a writer runs in the
 * same batch as, and after, the INSERT of a `fixity-check` event: the
 * registration command (`scripts/lib/preservation-cli/register.ts`), the
 * check command (`scripts/lib/preservation-cli/check.ts`) and intake's
 * registration of a report (`./intake.server.ts`). It reads the event
 * back by its id and sets the copy's `last_check_event_id`,
 * `last_check_result`, `last_check_at` (the event's `occurred_at`) and
 * `last_check_recorded_at` from it, only when the event is a full check
 * (`isFullCheck`) and later than the check the row holds
 * (`becomesLatestCheck`): later `occurred_at`, then later `recorded_at`,
 * then a check that did not pass over one that did, then the greater
 * event id. An event that
 * is not there (its insert's guard held it back), is not a check, or is
 * not later changes nothing, and the statement run again for the same
 * event changes nothing either, so a replayed batch is harmless. A writer
 * whose every statement carries a condition of its own (the check
 * command's actor rule) passes it as `guard`. It does
 * not touch `updated_at`, which the writers' own statements set. Since
 * the order ends on the event id, no two checks tie, and the stored check
 * is what `latestCheckOf` gives over the copy's events whatever order
 * they were written or are read in. Ids are compared as SQLite compares
 * text and as JavaScript compares strings, which agree for the ASCII ids
 * the registry writes.
 *
 * The status fragments read a copy as `c` and its object as `o` unless
 * other aliases are given (`{ copy, object }`, plain SQL names). The
 * query must join the copy to its object, since staleness compares the
 * copy's `head_version_seen` with the object's `head_version`. The
 * policy is the federation's (`./policy.ts`) and `now` an integer of
 * epoch milliseconds; both are written into the text.
 *
 *   - `cadenceDaysSql(policy, copy)` is the copy's cadence in days, the
 *     policy's location cadence for its location type when there is one
 *     and its role's otherwise, or NULL when the policy schedules none
 *     (`cadenceDaysOf`).
 *   - `copyStatusSql(policy, now, aliases)` is a CASE expression giving
 *     the status `copyStatus` gives: `stale`, `never-checked`,
 *     `failing`, and from a pass `ok`, `due` or `overdue`, in the
 *     ledger's order and with its boundaries. Use it to show a status or
 *     to GROUP BY for counts.
 *   - `copyStatusIn(statuses, policy, now, aliases)` is a WHERE predicate
 *     true of a copy whose status is one of `statuses` (false for none).
 *     It compares `last_check_at` with constants, one range per cadence,
 *     so a filter can use `preservation_copies_status_idx`. Use it for
 *     filters and for paging objects that have a copy in a status.
 *   - `notRetiredSql(copy)` is the copies the pages count, those whose
 *     state is not `retired`, written as a list the status index can
 *     seek on.
 *
 * A count of a federation's copies by status reads, for example:
 *
 *     SELECT <copyStatusSql> AS status, COUNT(*) AS n
 *     FROM preservation_objects o JOIN preservation_copies c ON c.object_id = o.id
 *     WHERE o.federation_id = ? AND <notRetiredSql> GROUP BY status
 *
 * which reads the federation's objects on their federation index and
 * each object's copies on the status index alone.
 *
 * @version v0.11.0
 */

import { DAY_MS, type CopyStatusName } from "./ledger";
import type { PreservationPolicy } from "./policy";

export interface StatusAliases {
  /** The alias of `preservation_copies`; `c` by default. */
  copy?: string;
  /** The alias of `preservation_objects`; `o` by default. */
  object?: string;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function aliasesOf(aliases: StatusAliases): { c: string; o: string } {
  const c = aliases.copy ?? "c";
  const o = aliases.object ?? "o";
  for (const a of [c, o]) if (!NAME.test(a)) throw new Error(`The alias ${JSON.stringify(a)} is not a plain SQL name`);
  return { c, o };
}

function checkedNow(now: number): number {
  if (!Number.isSafeInteger(now)) throw new Error(`now must be a whole number of milliseconds, not ${now}`);
  return now;
}

const days = (n: number) => {
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`A cadence must be a positive whole number of days, not ${n}`);
  return n;
};

const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** The full check condition of `isFullCheck`, over the events alias `e`. */
const FULL_CHECK = `e.kind = 'fixity-check' AND e.result IN ('pass', 'fail', 'partial')
    AND NOT (json_extract(e.detail, '$.hashed_scope') IS 'root_files'
      OR (json_extract(e.detail, '$.hashed_scope') IS 'head_version' AND e.version IS NOT 1))`;

/** `becomesLatestCheck`'s order: the event `e` is later than the check the copy row `c` holds. */
const LATER = `(c.last_check_event_id IS NULL OR e.occurred_at > c.last_check_at
    OR (e.occurred_at = c.last_check_at AND (e.recorded_at > c.last_check_recorded_at
      OR (e.recorded_at = c.last_check_recorded_at AND (
        (e.result <> 'pass' AND c.last_check_result = 'pass')
        OR ((e.result <> 'pass') = (c.last_check_result <> 'pass') AND e.id > c.last_check_event_id))))))`;

/**
 * The UPDATE that makes the event the copy's stored latest check when the
 * ledger would; see the module header. `guard`, when given, is a further
 * SQL condition the update carries, such as a writer's actor rule.
 */
export function recordLatestCheckSql(eventId: string, guard?: string): string {
  const id = quote(eventId);
  const of = (column: string) => `(SELECT e.${column} FROM preservation_events e WHERE e.id = ${id})`;
  return `UPDATE preservation_copies AS c SET last_check_event_id = ${of("id")}, last_check_result = ${of("result")},
    last_check_at = ${of("occurred_at")}, last_check_recorded_at = ${of("recorded_at")}
  WHERE c.id = ${of("copy_id")}
    AND EXISTS (SELECT 1 FROM preservation_events e WHERE e.id = ${id} AND e.copy_id = c.id AND e.object_id = c.object_id
      AND ${FULL_CHECK}
      AND ${LATER})${guard === undefined ? "" : ` AND ${guard}`};`;
}

/** The cadences the policy gives, each with the condition on a copy that selects it; null for a copy with none. */
function cadenceGroups(policy: PreservationPolicy, c: string): Array<{ days: number | null; when: string }> {
  const byLocation = Object.entries(policy.locationCadenceDays as Partial<Record<string, number>>)
    .filter((entry): entry is [string, number] => typeof entry[1] === "number");
  const located = byLocation.map(([type]) => quote(type));
  const groups = new Map<number | null, string[]>();
  const add = (d: number | null, when: string) => groups.set(d, [...(groups.get(d) ?? []), when]);
  for (const [type, d] of byLocation) add(days(d), `${c}.location_type = ${quote(type)}`);
  const notLocated = located.length === 0 ? "" : `${c}.location_type NOT IN (${located.join(", ")}) AND `;
  for (const [role, d] of Object.entries(policy.cadenceDays)) add(d === null ? null : days(d), `(${notLocated}${c}.role = ${quote(role)})`);
  return [...groups.entries()].map(([d, whens]) => ({ days: d, when: whens.length === 1 ? whens[0] : `(${whens.join(" OR ")})` }));
}

/** The copy's cadence in days, or NULL; see the module header. */
export function cadenceDaysSql(policy: PreservationPolicy, copy = "c"): string {
  const { c } = aliasesOf({ copy });
  const arms = cadenceGroups(policy, c).map((g) => `WHEN ${g.when} THEN ${g.days === null ? "NULL" : g.days}`);
  return `(CASE ${arms.join(" ")} ELSE NULL END)`;
}

/** The copies the pages count: those not retired. */
export function notRetiredSql(copy = "c"): string {
  const { c } = aliasesOf({ copy });
  return `${c}.state IN ('present', 'missing')`;
}

const staleOf = (c: string, o: string) => `(${c}.head_version_seen IS NOT NULL AND ${c}.head_version_seen < ${o}.head_version)`;
const currentOf = (c: string, o: string) => `(${c}.head_version_seen IS NULL OR ${c}.head_version_seen >= ${o}.head_version)`;

/** The status `copyStatus` gives, as a CASE expression; see the module header. */
export function copyStatusSql(policy: PreservationPolicy, now: number, aliases: StatusAliases = {}): string {
  const { c, o } = aliasesOf(aliases);
  const t = checkedNow(now);
  const cadence = cadenceDaysSql(policy, c);
  return `(CASE
    WHEN ${staleOf(c, o)} THEN 'stale'
    WHEN ${c}.last_check_result IS NULL THEN 'never-checked'
    WHEN ${c}.last_check_result <> 'pass' THEN 'failing'
    WHEN ${cadence} IS NULL THEN 'ok'
    WHEN ${t} < ${c}.last_check_at + ${cadence} * ${DAY_MS} THEN 'ok'
    WHEN ${t} < ${c}.last_check_at + 2 * ${cadence} * ${DAY_MS} THEN 'due'
    ELSE 'overdue' END)`;
}

/** The ranges of a last pass, by cadence, that give one of the cadence statuses. */
function passRanges(status: "ok" | "due" | "overdue", policy: PreservationPolicy, t: number, c: string): string[] {
  const out: string[] = [];
  for (const g of cadenceGroups(policy, c)) {
    if (g.days === null) {
      if (status === "ok") out.push(g.when);
      continue;
    }
    const one = t - g.days * DAY_MS;
    const two = t - 2 * g.days * DAY_MS;
    const range =
      status === "ok" ? `${c}.last_check_at > ${one}`
        : status === "due" ? `${c}.last_check_at <= ${one} AND ${c}.last_check_at > ${two}`
          : `${c}.last_check_at <= ${two}`;
    out.push(`(${g.when} AND ${range})`);
  }
  return out;
}

/** True of a copy whose status is one of `statuses`; see the module header. */
export function copyStatusIn(statuses: readonly CopyStatusName[], policy: PreservationPolicy, now: number, aliases: StatusAliases = {}): string {
  const { c, o } = aliasesOf(aliases);
  const t = checkedNow(now);
  const wanted = new Set(statuses);
  const arms: string[] = [];
  if (wanted.has("stale")) arms.push(staleOf(c, o));
  const current: string[] = [];
  if (wanted.has("never-checked")) current.push(`${c}.last_check_result IS NULL`);
  if (wanted.has("failing")) current.push(`${c}.last_check_result IN ('fail', 'partial')`);
  for (const status of ["ok", "due", "overdue"] as const) {
    if (!wanted.has(status)) continue;
    const ranges = passRanges(status, policy, t, c);
    if (ranges.length > 0) current.push(`(${c}.last_check_result = 'pass' AND (${ranges.join(" OR ")}))`);
  }
  if (current.length > 0) arms.push(`(${currentOf(c, o)} AND (${current.join(" OR ")}))`);
  return arms.length === 0 ? "0" : `(${arms.join(" OR ")})`;
}

// @version v0.11.0
