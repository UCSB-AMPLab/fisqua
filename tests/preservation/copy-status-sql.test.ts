/**
 * Tests — a copy's latest check and status in SQL
 *
 * This suite pins `app/lib/preservation/copy-status-sql.ts` against the
 * fixity ledger (`app/lib/preservation/ledger.ts`) under workerd's D1:
 *
 *   - `becomesLatestCheck`, folded over a copy's events, gives what
 *     `latestCheckOf` gives, for random sequences of checks and other
 *     events, with ties of times, partial and root-file checks, checks
 *     of v1 and of later versions, and checks without a result;
 *   - `recordLatestCheckSql`, run in the same batch as each event's
 *     insert, leaves on the copy's row (`last_check_event_id`,
 *     `last_check_result`, `last_check_at`, `last_check_recorded_at`)
 *     what `latestCheckOf` gives over the events inserted so far; run
 *     again, or for an event that is not there or not a check of the
 *     copy, it changes nothing;
 *   - two full checks with the same times and the same result are told
 *     apart by event id, the greater the later, so the stored check and
 *     `latestCheckOf` agree whatever order the events are written or
 *     read in;
 *   - `copyStatusSql` gives every copy the status `copyStatus` gives it,
 *     over a grid of copies at every location type and role, under the
 *     default policy and one with location cadences, null cadences and
 *     cadences of a few days, with a pass on each side of each boundary,
 *     a fail, a partial, no check, and a head seen below, at and with no
 *     head at all;
 *   - `copyStatusIn` selects exactly the copies of the statuses it is
 *     given, alone and in the dashboard's set;
 *   - a count of a federation's copies by status, not retired, grouped
 *     on `copyStatusSql`, is the summary's count;
 *   - the count and a page of objects filtered by status are read on the
 *     federation's object index and the copies' status index, which
 *     covers the copy columns the status reads.
 *
 * Every value here is a test value.
 *
 * @version v0.11.0
 */
import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, seedFederations, seedTenants } from "../helpers/db";
import { insertRow } from "../helpers/media-pipeline";
import {
  COPY_STATUSES,
  DAY_MS,
  becomesLatestCheck,
  cadenceDaysOf,
  copyStatus,
  federationSummary,
  latestCheckOf,
  type CopyStatusName,
  type LedgerCheck,
  type LedgerCopy,
  type LedgerEvent,
  type LedgerObject,
} from "../../app/lib/preservation/ledger";
import { DEFAULT_PRESERVATION_POLICY, type PreservationPolicy } from "../../app/lib/preservation/policy";
import { copyStatusIn, copyStatusSql, notRetiredSql, recordLatestCheckSql } from "../../app/lib/preservation/copy-status-sql";

const HEX = "ab".repeat(32);
const NOW = Date.UTC(2026, 10, 29, 12);
const FED = DEFAULT_TEST_FEDERATION_ID;
const TENANT = DEFAULT_TEST_TENANT_ID;

const LOCATION_TYPES = ["b2", "dropbox", "nas", "glacier", "ucsb-storage", "physical-media", "other"] as const;
const ROLES = ["canonical", "offsite", "local", "offline"] as const;

/** A small seeded generator, so a failing sequence can be run again. */
function random(seed: number) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)];
  return { next, pick };
}

let n = 0;
const id = (p: string) => `${p}-${++n}`;

async function object(headVersion: number): Promise<LedgerObject> {
  const code = id("co-test-t");
  const row = {
    id: id("object"), federation_id: FED, tenant_id: TENANT, ocfl_id: `co-test/${code}`, reference_code: code, description_id: null,
    unit_kind: "tomo", head_version: headVersion, digest_algorithm: "sha256", inventory_sha256: HEX, state: "active", created_at: NOW, updated_at: NOW,
  };
  await insertRow("preservation_objects", row);
  for (let v = 1; v <= headVersion; v++) {
    await insertRow("preservation_versions", {
      tenant_id: TENANT, object_id: row.id, number: v, created: "2026-11-28T12:00:00Z", message: "Capture round", user_name: null,
      user_address: null, file_count: 1, byte_count: 1, delivery_id: null, inventory_sha256: HEX, recorded_at: NOW,
    });
  }
  return { id: row.id, headVersion, state: "active" };
}

const copyRow = (c: LedgerCopy, check: LedgerCheck | null) => ({
  id: c.id, tenant_id: TENANT, object_id: c.objectId, location_type: c.locationType, locator: `${c.id}/`, role: c.role, object_lock: "none",
  retain_until: null, state: c.state, head_version_seen: c.headVersionSeen, created_at: NOW, updated_at: NOW,
  last_check_event_id: check?.id ?? null, last_check_result: check?.result ?? null, last_check_at: check?.occurredAt ?? null,
  last_check_recorded_at: check?.recordedAt ?? null,
});

const insertStatement = (table: string, row: Record<string, unknown>) => {
  const cols = Object.keys(row);
  return env.DB.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).bind(...cols.map((c) => row[c]));
};

async function insertAll(table: string, rows: Record<string, unknown>[]) {
  for (let i = 0; i < rows.length; i += 50) await env.DB.batch(rows.slice(i, i + 50).map((r) => insertStatement(table, r)));
}

interface StoredRow {
  last_check_event_id: string | null;
  last_check_result: string | null;
  last_check_at: number | null;
  last_check_recorded_at: number | null;
}
const stored = (copyId: string) =>
  env.DB.prepare("SELECT last_check_event_id, last_check_result, last_check_at, last_check_recorded_at FROM preservation_copies WHERE id = ?")
    .bind(copyId).first<StoredRow>();
const expected = (check: LedgerCheck | null): StoredRow => ({
  last_check_event_id: check?.id ?? null, last_check_result: check?.result ?? null, last_check_at: check?.occurredAt ?? null,
  last_check_recorded_at: check?.recordedAt ?? null,
});

beforeAll(async () => {
  await applyMigrations();
  await cleanDatabase();
  await seedTenants();
  await seedFederations();
});

// ---------------------------------------------------------------------------
// The latest check, kept on the copy's row
// ---------------------------------------------------------------------------

/** A random event of `copyId`, or of `otherCopyId` now and then. */
function randomEvent(r: ReturnType<typeof random>, copyId: string, otherCopyId: string): LedgerEvent {
  const kind = r.next() < 0.8 ? "fixity-check" : r.pick(["copy-added", "copy-missing"]);
  return {
    id: id("event"),
    copyId: r.next() < 0.15 ? otherCopyId : copyId,
    kind,
    result: kind === "fixity-check" ? r.pick(["pass", "pass", "fail", "partial", null]) : null,
    method: kind === "fixity-check" ? "ocfl-validate" : null,
    origin: r.pick(["run", "imported"]),
    occurredAt: NOW + r.pick([0, 1000, 2000, 3000]),
    recordedAt: NOW + r.pick([0, 5]),
    hashedScope: r.pick([undefined, undefined, "head_version", "root_files", "all_versions"]),
    version: r.pick([null, 1, 2, 3]),
  };
}

const eventRow = (o: LedgerObject, e: LedgerEvent) => ({
  id: e.id, federation_id: FED, tenant_id: TENANT, object_id: o.id, version: e.version ?? null, copy_id: e.copyId, kind: e.kind,
  result: e.result, method: e.method, origin: e.origin, source: e.origin === "imported" ? "test record" : null,
  detail: JSON.stringify(e.hashedScope === undefined ? { note: "test" } : { hashed_scope: e.hashedScope }), actor: null,
  occurred_at: e.occurredAt, recorded_at: e.recordedAt,
});

describe("the copy's latest check", () => {
  it("folds to latestCheckOf over random sequences of events", () => {
    for (let seed = 1; seed <= 500; seed++) {
      const r = random(seed);
      const events = Array.from({ length: 1 + Math.floor(r.next() * 14) }, () => randomEvent(r, "copy-a", "copy-b"));
      let latest: LedgerEvent | null = null;
      for (const e of events) if (e.copyId === "copy-a" && becomesLatestCheck(latest, e)) latest = e;
      expect(latest?.id ?? null, `seed ${seed}`).toBe(latestCheckOf("copy-a", events)?.id ?? null);
    }
  });

  it("is what latestCheckOf gives over the events, after each insert, for random sequences", async () => {
    const o = await object(3);
    for (let seed = 1; seed <= 40; seed++) {
      const r = random(seed);
      const a: LedgerCopy = { id: id("copy"), objectId: o.id, locationType: "b2", role: "canonical", state: "present", headVersionSeen: 3 };
      const b: LedgerCopy = { ...a, id: id("copy"), locationType: "dropbox", role: "offsite" };
      await insertAll("preservation_copies", [copyRow(a, null), copyRow(b, null)]);
      const events: LedgerEvent[] = [];
      for (let k = 0; k < 1 + Math.floor(r.next() * 10); k++) {
        const e = randomEvent(r, a.id, b.id);
        await env.DB.batch([insertStatement("preservation_events", eventRow(o, e)), env.DB.prepare(recordLatestCheckSql(e.id))]);
        events.push(e);
        // Now and then a statement is run again for an earlier event, as a replayed batch would.
        if (r.next() < 0.2) await env.DB.prepare(recordLatestCheckSql(r.pick(events).id)).run();
        expect(await stored(a.id), `seed ${seed}, event ${k}`).toEqual(expected(latestCheckOf(a.id, events)));
        expect(await stored(b.id), `seed ${seed}, event ${k}`).toEqual(expected(latestCheckOf(b.id, events)));
      }
    }
  });

  it("breaks a tie of times and result by event id, the greater being the later, in either order of reading or writing", async () => {
    const o = await object(1);
    const tie = (eventId: string, copyId: string, result: "pass" | "fail"): LedgerEvent => ({
      id: eventId, copyId, kind: "fixity-check", result, method: "ocfl-validate", origin: "run", occurredAt: NOW, recordedAt: NOW,
    });
    for (const result of ["pass", "fail"] as const) {
      const low = (copyId: string) => tie(id(`tie-a-${result}`), copyId, result);
      const high = (copyId: string) => tie(id(`tie-b-${result}`), copyId, result);
      for (const order of ["low first", "high first"] as const) {
        const c: LedgerCopy = { id: id("copy"), objectId: o.id, locationType: "b2", role: "canonical", state: "present", headVersionSeen: 1 };
        await insertAll("preservation_copies", [copyRow(c, null)]);
        const pair = [low(c.id), high(c.id)];
        const written = order === "low first" ? pair : [...pair].reverse();
        for (const e of written) {
          await env.DB.batch([insertStatement("preservation_events", eventRow(o, e)), env.DB.prepare(recordLatestCheckSql(e.id))]);
        }
        expect(latestCheckOf(c.id, pair)?.id, `${result}, ${order}`).toBe(pair[1].id);
        expect(latestCheckOf(c.id, [...pair].reverse())?.id, `${result}, ${order}`).toBe(pair[1].id);
        expect((await stored(c.id))?.last_check_event_id, `${result}, ${order}`).toBe(pair[1].id);
      }
    }
  });

  it("changes nothing for an event that is not there, or not a check", async () => {
    const o = await object(1);
    const c: LedgerCopy = { id: id("copy"), objectId: o.id, locationType: "b2", role: "canonical", state: "present", headVersionSeen: 1 };
    await insertAll("preservation_copies", [copyRow(c, null)]);
    await env.DB.prepare(recordLatestCheckSql("event-not-there")).run();
    const added: LedgerEvent = {
      id: id("event"), copyId: c.id, kind: "copy-added", result: null, method: null, origin: "run", occurredAt: NOW, recordedAt: NOW,
    };
    await env.DB.batch([insertStatement("preservation_events", eventRow(o, added)), env.DB.prepare(recordLatestCheckSql(added.id))]);
    expect(await stored(c.id)).toEqual(expected(null));
  });

  it("takes an event id with a quote in it as a value", async () => {
    expect(recordLatestCheckSql("it's")).toContain("'it''s'");
  });
});

// ---------------------------------------------------------------------------
// The status in SQL
// ---------------------------------------------------------------------------

const SHORT: PreservationPolicy = {
  ...DEFAULT_PRESERVATION_POLICY,
  cadenceDays: { canonical: 30, offsite: null, local: 7, offline: 400 },
  locationCadenceDays: { dropbox: 10, nas: 3, glacier: 1 },
};

interface GridCopy {
  copy: LedgerCopy;
  check: LedgerCheck | null;
  object: LedgerObject;
}

/** Every location type and role, each with a check on either side of each boundary and every head seen. */
async function grid(policy: PreservationPolicy, objects: { head1: LedgerObject; head3: LedgerObject }): Promise<GridCopy[]> {
  const out: GridCopy[] = [];
  for (const locationType of LOCATION_TYPES) {
    for (const role of ROLES) {
      const cadence = cadenceDaysOf({ locationType, role }, policy);
      const c = (cadence ?? 10_000) * DAY_MS;
      const passes = [0, c - 1, c, c + 1, 2 * c - 1, 2 * c, 2 * c + 1, 3 * c];
      const checks: Array<{ result: LedgerCheck["result"]; ago: number } | null> = [
        null, { result: "fail", ago: 1 }, { result: "partial", ago: 4 * c }, ...passes.map((ago) => ({ result: "pass" as const, ago })),
      ];
      for (const [object, seen] of [[objects.head1, 1], [objects.head1, null], [objects.head3, 2], [objects.head3, 3], [objects.head3, null]] as const) {
        for (const ch of checks) {
          const copy: LedgerCopy = {
            id: id("copy"), objectId: object.id, locationType, role, headVersionSeen: seen,
            state: out.length % 11 === 0 ? "retired" : out.length % 7 === 0 ? "missing" : "present",
          };
          const at = NOW - (ch?.ago ?? 0);
          const check: LedgerCheck | null = ch === null
            ? null
            : { id: id("event"), copyId: copy.id, result: ch.result, method: "ocfl-validate", origin: "run", occurredAt: at, recordedAt: at };
          out.push({ copy, check, object });
        }
      }
    }
  }
  await insertAll("preservation_copies", out.map((g) => copyRow(g.copy, g.check)));
  return out;
}

describe.each([
  ["the default policy", DEFAULT_PRESERVATION_POLICY],
  ["a policy with location cadences, a null cadence and cadences of days", SHORT],
])("the status in SQL under %s", (_name, policy) => {
  let copies: GridCopy[] = [];
  let objectIds: string[] = [];

  beforeAll(async () => {
    await cleanDatabase();
    await seedTenants();
    await seedFederations();
    const objects = { head1: await object(1), head3: await object(3) };
    objectIds = [objects.head1.id, objects.head3.id];
    copies = await grid(policy, objects);
  });

  const statusOf = (g: GridCopy) => copyStatus(g.copy, g.check, g.object, policy, NOW);

  it("gives every copy the status copyStatus gives it", async () => {
    const rows = (await env.DB.prepare(`SELECT c.id AS id, ${copyStatusSql(policy, NOW)} AS status
      FROM preservation_copies c JOIN preservation_objects o ON o.id = c.object_id`).all<{ id: string; status: string }>()).results;
    const sqlStatus = new Map(rows.map((r) => [r.id, r.status]));
    expect(sqlStatus.size).toBe(copies.length);
    const mismatches = copies.filter((g) => sqlStatus.get(g.copy.id) !== statusOf(g))
      .map((g) => ({ copy: g.copy, check: g.check, ts: statusOf(g), sql: sqlStatus.get(g.copy.id) }));
    expect(mismatches).toEqual([]);
    // The grid reaches every status.
    expect(new Set(copies.map(statusOf))).toEqual(new Set(COPY_STATUSES));
  });

  it("selects exactly the copies of the statuses copyStatusIn is given", async () => {
    const sets: CopyStatusName[][] = [...COPY_STATUSES.map((s) => [s]), ["failing", "overdue", "never-checked", "stale"], ["ok", "due"], []];
    for (const statuses of sets) {
      const rows = (await env.DB.prepare(`SELECT c.id AS id FROM preservation_copies c JOIN preservation_objects o ON o.id = c.object_id
        WHERE ${copyStatusIn(statuses, policy, NOW)}`).all<{ id: string }>()).results;
      const want = copies.filter((g) => statuses.includes(statusOf(g))).map((g) => g.copy.id).sort();
      expect(rows.map((r) => r.id).sort(), statuses.join(", ")).toEqual(want);
    }
  });

  it("counts a federation's copies by status as the summary does", async () => {
    const rows = (await env.DB.prepare(`SELECT ${copyStatusSql(policy, NOW)} AS status, COUNT(*) AS n
      FROM preservation_objects o JOIN preservation_copies c ON c.object_id = o.id
      WHERE o.federation_id = ? AND ${notRetiredSql()} GROUP BY status`).bind(FED).all<{ status: CopyStatusName; n: number }>()).results;
    const objects = [...new Map(copies.map((g) => [g.object.id, g.object])).values()];
    const checks = new Map(copies.filter((g) => g.check).map((g) => [g.copy.id, g.check!]));
    const summary = federationSummary(objects, copies.map((g) => g.copy), checks, policy, NOW);
    const counts = Object.fromEntries(COPY_STATUSES.map((s) => [s, 0]));
    for (const r of rows) counts[r.status] = r.n;
    expect({ total: rows.reduce((s, r) => s + r.n, 0), ...counts }).toEqual(summary.copies);
    expect(objectIds).toHaveLength(2);
  });

  it("reads the count and a filtered page on the federation's object index and the copies' status index", async () => {
    const plan = async (query: string, ...binds: unknown[]) =>
      (await env.DB.prepare(`EXPLAIN QUERY PLAN ${query}`).bind(...binds).all<{ detail: string }>()).results.map((r) => r.detail);
    const count = await plan(`SELECT ${copyStatusSql(policy, NOW)} AS status, COUNT(*) AS n
      FROM preservation_objects o JOIN preservation_copies c ON c.object_id = o.id
      WHERE o.federation_id = ? AND ${notRetiredSql()} GROUP BY status`, FED);
    expect(count.some((d) => /SEARCH o USING (COVERING )?INDEX preservation_objects_federation_\w+ \(federation_id=\?/.test(d)), count.join("\n")).toBe(true);
    expect(count.some((d) => /SEARCH c USING COVERING INDEX preservation_copies_status_idx \(object_id=\? AND state=\?\)/.test(d)), count.join("\n")).toBe(true);
    const page = await plan(`SELECT o.id FROM preservation_objects o WHERE o.federation_id = ? AND o.ocfl_id > ?
      AND EXISTS (SELECT 1 FROM preservation_copies c WHERE c.object_id = o.id AND ${notRetiredSql()}
        AND ${copyStatusIn(["failing", "overdue", "never-checked", "stale"], policy, NOW)})
      ORDER BY o.ocfl_id LIMIT 50`, FED, "");
    expect(page.some((d) => /SEARCH o USING INDEX preservation_objects_ocfl_id_idx \(federation_id=\? AND ocfl_id>\?\)/.test(d)), page.join("\n")).toBe(true);
    expect(page.some((d) => /SEARCH c USING COVERING INDEX preservation_copies_status_idx \(object_id=\? AND state=\?/.test(d)), page.join("\n")).toBe(true);
    expect(page.some((d) => /TEMP B-TREE/.test(d)), page.join("\n")).toBe(false);
  });
});

describe("the fragments' arguments", () => {
  it("refuse an alias that is not a plain name and a time that is not a whole number", () => {
    expect(() => copyStatusSql(DEFAULT_PRESERVATION_POLICY, NOW, { copy: "c; DROP TABLE x" })).toThrow(/alias/);
    expect(() => copyStatusSql(DEFAULT_PRESERVATION_POLICY, NOW + 0.5)).toThrow(/now/);
    expect(() => copyStatusIn(["ok"], DEFAULT_PRESERVATION_POLICY, NOW, { object: "o.x" })).toThrow(/alias/);
  });
});

// @version v0.11.0
