/**
 * Tests — the preservation pages' rules
 *
 * This suite pins the pure part of the read-only preservation pages
 * (`app/lib/preservation/pages.ts`), the part that turns what the
 * registry holds into what the federation page, the object page and the
 * dashboard card show. No database is read here.
 *
 *   - `parseFederationFilters` takes the page's search parameters and
 *     drops any value it does not know, so a stale or hand-edited link
 *     shows the unfiltered page rather than an error.
 *   - `buildFederationPage` counts the whole federation for the summary
 *     strip (the ledger's `federationSummary`), whatever the filters;
 *     lists one row per object, grouped by collection prefix and ordered
 *     by OCFL id; and filters by collection, by the fixity of any copy
 *     (an object matches when any of its copies is in the state, and the
 *     row then shows only those copies), by location, by the copy
 *     policy and by description. "Needs a check" matches failing,
 *     overdue, never-checked and out-of-date copies. Retired copies are
 *     never shown in a row or matched. Each group carries its own count
 *     and the range of it the page shows.
 *   - `copiesNeedingCheck` counts the copies the dashboard card counts,
 *     with failing apart.
 *   - `buildObjectPage` gives each copy its standing and its next check,
 *     says whether the object is below policy, and labels each event's
 *     copy by its location.
 *
 * Every value here is a test value.
 *
 * @version v0.11.0
 */
import { describe, it, expect } from "vitest";
import { DAY_MS } from "../../app/lib/preservation/ledger";
import { DEFAULT_PRESERVATION_POLICY, type PreservationPolicy } from "../../app/lib/preservation/policy";
import {
  buildFederationPage,
  buildObjectPage,
  copiesNeedingCheck,
  parseFederationFilters,
  type RegistryCopy,
  type RegistryObject,
  type FederationRegistry,
} from "../../app/lib/preservation/pages";

const NOW = Date.UTC(2026, 10, 29);
const policy: PreservationPolicy = { ...DEFAULT_PRESERVATION_POLICY, minCopies: 2, minLocationTypes: 2 };
const T = "tenant-a";

function obj(id: string, ocflId: string, extra: Partial<RegistryObject> = {}): RegistryObject {
  return {
    id,
    tenantId: T,
    workspace: "test-ws",
    ocflId,
    referenceCode: ocflId.split("/")[1],
    descriptionId: `d-${id}`,
    descriptionTitle: `Title ${id}`,
    unitKind: "tomo",
    headVersion: 1,
    state: "active",
    fileCount: 10,
    byteCount: 1000,
    digestAlgorithm: "sha256",
    inventorySha256: "a".repeat(64),
    ...extra,
  };
}

function copy(id: string, objectId: string, locationType: RegistryCopy["locationType"], extra: Partial<RegistryCopy> = {}): RegistryCopy {
  return {
    id,
    objectId,
    locationType,
    locator: `${locationType}/${objectId}/`,
    role: locationType === "b2" ? "canonical" : "offsite",
    state: "present",
    headVersionSeen: 1,
    objectLock: "none",
    retainUntil: null,
    latestCheck: null,
    ...extra,
  };
}

const passed = (copyId: string, daysAgo: number) => ({
  id: `chk-${copyId}`,
  copyId,
  result: "pass" as const,
  method: "ocfl-validate",
  origin: "run",
  occurredAt: NOW - daysAgo * DAY_MS,
  recordedAt: NOW - daysAgo * DAY_MS,
  hashedScope: null,
  version: 1,
});
const failed = (copyId: string) => ({ ...passed(copyId, 1), result: "partial" as const });

/**
 * Six objects in two collections:
 *   a1: one B2 copy, never checked (below policy)
 *   a2: B2 ok + Dropbox ok (meets policy)
 *   a3: B2 ok + Dropbox failing, no description
 *   b1: B2 overdue + Dropbox ok
 *   b2: head v2; B2 at v2 ok + Dropbox at v1 (out of date), so below policy
 *   b3: withdrawn, one retired copy
 */
function registry(): FederationRegistry {
  const objects = [
    obj("a1", "co-aa/co-aa-001"),
    obj("a2", "co-aa/co-aa-002"),
    obj("a3", "co-aa/co-aa-003", { descriptionId: null, descriptionTitle: null }),
    obj("b1", "co-bb/co-bb-001", { tenantId: "tenant-b", workspace: "other-ws" }),
    obj("b2", "co-bb/co-bb-002", { headVersion: 2 }),
    obj("b3", "co-bb/co-bb-003", { state: "withdrawn" }),
  ];
  const copies = [
    copy("c-a1-b2", "a1", "b2"),
    copy("c-a2-b2", "a2", "b2", { latestCheck: passed("c-a2-b2", 10) }),
    copy("c-a2-dbx", "a2", "dropbox", { latestCheck: passed("c-a2-dbx", 10) }),
    copy("c-a3-b2", "a3", "b2", { latestCheck: passed("c-a3-b2", 10) }),
    copy("c-a3-dbx", "a3", "dropbox", { latestCheck: failed("c-a3-dbx") }),
    copy("c-b1-b2", "b1", "b2", { latestCheck: passed("c-b1-b2", 800) }),
    copy("c-b1-dbx", "b1", "dropbox", { latestCheck: passed("c-b1-dbx", 10) }),
    copy("c-b2-b2", "b2", "b2", { headVersionSeen: 2, latestCheck: passed("c-b2-b2", 10) }),
    copy("c-b2-dbx", "b2", "dropbox", { latestCheck: passed("c-b2-dbx", 10) }),
    copy("c-b3-b2", "b3", "b2", { state: "retired" }),
  ];
  return { objects, copies };
}

const filters = (q = "") => parseFederationFilters(new URLSearchParams(q));

describe("parseFederationFilters", () => {
  it("reads every filter and the page", () => {
    expect(filters("collection=co-aa&fixity=failing&location=dropbox&policy=below&description=unlinked&after=co-aa/co-aa-001")).toEqual({
      collection: "co-aa", fixity: "failing", location: "dropbox", policy: "below", description: "unlinked", after: "co-aa/co-aa-001", before: null,
    });
    expect(filters("before=co-aa/co-aa-002&after=co-aa/co-aa-001")).toMatchObject({ after: null, before: "co-aa/co-aa-002" });
  });

  it("drops values it does not know", () => {
    expect(filters("fixity=broken&location=mars&policy=x&description=y&after=nope")).toEqual({
      collection: null, fixity: null, location: null, policy: null, description: null, after: null, before: null,
    });
  });

  it("knows needs-check", () => {
    expect(filters("fixity=needs-check").fixity).toBe("needs-check");
  });
});

describe("buildFederationPage", () => {
  const page = (q = "", pageSize = 50) => buildFederationPage(registry(), policy, filters(q), NOW, T, pageSize);

  it("counts the whole federation for the summary, whatever the filters", () => {
    for (const q of ["", "collection=co-bb&fixity=failing"]) {
      expect(page(q).summary).toEqual({
        objects: 6,
        withdrawn: 1,
        versions: 7,
        copies: { total: 9, ok: 5, due: 0, overdue: 1, "never-checked": 1, failing: 1, stale: 1 },
        belowPolicy: 2,
      });
    }
  });

  it("groups by collection prefix, orders by OCFL id, and shows every copy that is not retired", () => {
    const p = page();
    expect(p.total).toBe(6);
    expect(p.groups.map((g) => [g.prefix, g.objects, g.belowPolicy, g.from, g.to])).toEqual([
      ["co-aa", 3, 1, 1, 3],
      ["co-bb", 3, 1, 1, 3],
    ]);
    expect(p.groups[0].rows.map((r) => r.ocflId)).toEqual(["co-aa/co-aa-001", "co-aa/co-aa-002", "co-aa/co-aa-003"]);
    const a2 = p.groups[0].rows[1];
    expect(a2.copies).toEqual([
      { id: "c-a2-b2", locationType: "b2", status: "ok" },
      { id: "c-a2-dbx", locationType: "dropbox", status: "ok" },
    ]);
    expect(a2.counted).toBe(2);
    expect(a2.below).toBeNull();
    const b3 = p.groups[1].rows[2];
    expect(b3.copies).toEqual([]);
    expect(b3.below).toBeNull();
  });

  it("says why an object is below policy", () => {
    const a1 = page().groups[0].rows[0];
    expect(a1.counted).toBe(1);
    expect(a1.below).toEqual({ copies: 1, locationTypes: 1 });
    const b2 = page().groups[1].rows[1];
    expect(b2.counted).toBe(1);
    expect(b2.below).toEqual({ copies: 1, locationTypes: 1 });
  });

  it("opens a description only of the request's workspace", () => {
    const p = page();
    expect(p.groups[0].rows[0].openDescription).toBe(true);
    expect(p.groups[0].rows[2].openDescription).toBe(false);
    expect(p.groups[1].rows[0].openDescription).toBe(false);
  });

  it("matches an object when any copy is in the state, and shows that copy only", () => {
    const p = page("fixity=failing");
    expect(p.total).toBe(1);
    expect(p.groups).toHaveLength(1);
    expect(p.groups[0].rows[0].ocflId).toBe("co-aa/co-aa-003");
    expect(p.groups[0].rows[0].copies).toEqual([{ id: "c-a3-dbx", locationType: "dropbox", status: "failing" }]);
  });

  it("matches the copies that need a check", () => {
    const p = page("fixity=needs-check");
    expect(p.groups.flatMap((g) => g.rows.map((r) => [r.id, r.copies.map((c) => c.status)]))).toEqual([
      ["a1", ["never-checked"]],
      ["a3", ["failing"]],
      ["b1", ["overdue"]],
      ["b2", ["stale"]],
    ]);
  });

  it("filters by collection, location, policy and description", () => {
    expect(page("collection=co-bb").total).toBe(3);
    expect(page("location=dropbox").groups.flatMap((g) => g.rows.map((r) => r.id))).toEqual(["a2", "a3", "b1", "b2"]);
    expect(page("policy=below").groups.flatMap((g) => g.rows.map((r) => r.id))).toEqual(["a1", "b2"]);
    expect(page("policy=met").groups.flatMap((g) => g.rows.map((r) => r.id))).toEqual(["a2", "a3", "b1"]);
    expect(page("description=unlinked").groups.flatMap((g) => g.rows.map((r) => r.id))).toEqual(["a3"]);
    expect(page("description=linked").total).toBe(5);
  });

  it("pages by OCFL id across groups and gives each group the range of it the page shows", () => {
    const second = page("after=co-aa/co-aa-002", 2);
    expect(second.groups.map((g) => [g.prefix, g.objects, g.from, g.to])).toEqual([
      ["co-aa", 3, 3, 3],
      ["co-bb", 3, 1, 1],
    ]);
    expect([second.from, second.to, second.total]).toEqual([3, 4, 6]);
    expect([second.previousBefore, second.nextAfter]).toEqual(["co-aa/co-aa-003", "co-bb/co-bb-001"]);
    const back = page("before=co-bb/co-bb-001", 2);
    expect(back.groups.flatMap((g) => g.rows.map((r) => r.id))).toEqual(["a2", "a3"]);
    expect([back.previousBefore, back.nextAfter]).toEqual(["co-aa/co-aa-002", "co-aa/co-aa-003"]);
    const first = page("", 2);
    expect([first.from, first.to, first.previousBefore, first.nextAfter]).toEqual([1, 2, null, "co-aa/co-aa-002"]);
    const last = page("after=co-bb/co-bb-002", 2);
    expect([last.from, last.to, last.nextAfter]).toEqual([6, 6, null]);
  });

  it("lists the collections and location types the federation has", () => {
    const p = page("collection=co-bb");
    expect(p.collections).toEqual(["co-aa", "co-bb"]);
    expect(p.locationTypes).toEqual(["b2", "dropbox"]);
    expect(p.heldRoles).toEqual({ local: false, offline: false });
  });
});

describe("copiesNeedingCheck", () => {
  it("counts failing, overdue, never-checked and out-of-date copies, failing apart", () => {
    expect(copiesNeedingCheck(registry(), policy, NOW)).toEqual({ total: 4, failing: 1, overdue: 1, neverChecked: 1, stale: 1 });
  });

  it("is zero for a federation with nothing to check", () => {
    expect(copiesNeedingCheck({ objects: [], copies: [] }, policy, NOW).total).toBe(0);
  });
});

describe("buildObjectPage", () => {
  it("gives each copy its standing and next check", () => {
    const r = registry();
    const a3 = r.objects.find((o) => o.id === "a3")!;
    const page = buildObjectPage(a3, r.copies.filter((c) => c.objectId === "a3"), [], policy, NOW);
    expect(page.copies.map((c) => [c.id, c.standing.status, c.next])).toEqual([
      ["c-a3-b2", "ok", { kind: "date", at: NOW - 10 * DAY_MS + 365 * DAY_MS }],
      ["c-a3-dbx", "failing", { kind: "now" }],
    ]);
    expect(page.cadence["c-a3-dbx"]).toBe(90);
    expect(page.below).toBeNull();
  });

  it("is below policy with one copy, and says when the next check of each kind falls", () => {
    const r = registry();
    const a1 = r.objects.find((o) => o.id === "a1")!;
    const page = buildObjectPage(a1, r.copies.filter((c) => c.objectId === "a1"), [], policy, NOW);
    expect(page.copies[0].next).toEqual({ kind: "now" });
    expect(page.below).toEqual({ copies: 1, locationTypes: 1 });

    const b2 = r.objects.find((o) => o.id === "b2")!;
    const stale = buildObjectPage(b2, r.copies.filter((c) => c.objectId === "b2"), [], policy, NOW);
    expect(stale.copies[1].next).toEqual({ kind: "after_update" });
    const unscheduled = buildObjectPage(a1, [copy("off", "a1", "glacier", { role: "offline", latestCheck: passed("off", 5) })], [], policy, NOW);
    expect(unscheduled.copies[0].next).toEqual({ kind: "not_scheduled" });
  });

  it("is never below policy when withdrawn, and keeps retired copies in the table", () => {
    const r = registry();
    const b3 = r.objects.find((o) => o.id === "b3")!;
    const page = buildObjectPage(b3, r.copies.filter((c) => c.objectId === "b3"), [], policy, NOW);
    expect(page.below).toBeNull();
    expect(page.copies.map((c) => c.state)).toEqual(["retired"]);
  });

  it("labels each event's copy by its location", () => {
    const r = registry();
    const a2 = r.objects.find((o) => o.id === "a2")!;
    const events = [
      { id: "e1", kind: "fixity-check", version: 1, copyId: "c-a2-dbx", result: "pass", method: "ocfl-validate", origin: "run", source: null, actorName: "Test Person", occurredAt: NOW, recordedAt: NOW, hashedScope: null },
      { id: "e2", kind: "object-registered", version: 1, copyId: null, result: null, method: null, origin: "run", source: null, actorName: null, occurredAt: NOW - DAY_MS, recordedAt: NOW - DAY_MS, hashedScope: null },
    ];
    const page = buildObjectPage(a2, r.copies.filter((c) => c.objectId === "a2"), events, policy, NOW);
    expect(page.history.map((h) => [h.id, h.copyLocation])).toEqual([["e1", "dropbox"], ["e2", null]]);
  });
});

// @version v0.11.0
