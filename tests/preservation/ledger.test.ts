/**
 * Tests — the fixity ledger
 *
 * This suite pins `app/lib/preservation/ledger.ts`, the pure functions
 * the preservation pages, the registry dump and the check command read a
 * copy's standing from:
 *
 *   - `latestCheckOf`: the latest fixity check of one copy among events,
 *     leaving out other copies, other kinds and events without a result;
 *     on a tie of times, the check that did not pass is the later;
 *   - `copyStatus` and `copyStanding`: a copy that verified an earlier
 *     head than the object's is stale, whatever its checks say; a copy
 *     whose latest check is a fail or a partial is failing; a copy with no
 *     check is never checked; a pass within the cadence is ok, past it
 *     due, past it by more than one interval overdue; an imported pass
 *     counts like a run one; a Dropbox copy takes its location's cadence
 *     rather than its role's; a copy whose cadence the policy leaves unset
 *     stays ok once it has passed; a copy that has verified nothing yet
 *     is not stale; a check that hashed only its head version
 *     (`hashedScope` `head_version`) is not the copy's fixity pass, so it
 *     neither sets nor resets the cadence;
 *   - `federationSummary`: objects, versions, copies counted by status
 *     (retired copies left out), and the active objects whose present
 *     copies fall short of the policy's copies or location types, an
 *     object with no copy included and a withdrawn object never; a copy
 *     that last verified an earlier version than the object's head does
 *     not count toward the policy.
 *
 * Every value here is a test value.
 *
 * @version v0.11.0
 */
import { describe, it, expect } from "vitest";
import { DEFAULT_PRESERVATION_POLICY, type PreservationPolicy } from "../../app/lib/preservation/policy";
import {
  copyStanding,
  copyStatus,
  federationSummary,
  latestCheckOf,
  type LedgerCheck,
  type LedgerCopy,
  type LedgerEvent,
  type LedgerObject,
} from "../../app/lib/preservation/ledger";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 28);
const policy: PreservationPolicy = DEFAULT_PRESERVATION_POLICY; // canonical 365, dropbox 90

const object: LedgerObject = { id: "obj-1", headVersion: 2, state: "active" };
const b2Copy: LedgerCopy = {
  id: "copy-b2", objectId: "obj-1", locationType: "b2", role: "canonical", state: "present", headVersionSeen: 2,
};
const dropboxCopy: LedgerCopy = {
  id: "copy-dbx", objectId: "obj-1", locationType: "dropbox", role: "offsite", state: "present", headVersionSeen: 2,
};

let n = 0;
function check(copyId: string, daysAgo: number, result: "pass" | "fail" | "partial", origin = "run"): LedgerCheck {
  const at = NOW - daysAgo * DAY;
  return { id: `e-${++n}`, copyId, result, method: "ocfl-validate", origin, occurredAt: at, recordedAt: at };
}

describe("latestCheckOf", () => {
  it("takes the latest fixity check of the copy, and nothing else", () => {
    const older = check("copy-b2", 10, "pass");
    const newer = check("copy-b2", 2, "fail");
    const events: LedgerEvent[] = [
      { ...older, kind: "fixity-check" },
      { ...newer, kind: "fixity-check" },
      { ...check("copy-other", 1, "pass"), kind: "fixity-check" },
      { ...check("copy-b2", 0, "pass"), kind: "copy-added", result: null },
    ];
    expect(latestCheckOf("copy-b2", events)).toEqual(newer);
    expect(latestCheckOf("copy-none", events)).toBeNull();
  });

  it("on a tie of times takes the check that did not pass as the later", () => {
    const pass = check("copy-b2", 1, "pass");
    const fail = { ...check("copy-b2", 1, "fail"), occurredAt: pass.occurredAt, recordedAt: pass.recordedAt };
    expect(latestCheckOf("copy-b2", [{ ...fail, kind: "fixity-check" }, { ...pass, kind: "fixity-check" }])?.result).toBe("fail");
  });

  it("leaves out a check that hashed only a head version after v1: it is no full fixity pass of the copy", () => {
    const full = check("copy-b2", 200, "pass");
    const scoped = check("copy-b2", 1, "pass");
    const events: LedgerEvent[] = [
      { ...full, kind: "fixity-check", hashedScope: null },
      { ...scoped, kind: "fixity-check", hashedScope: "head_version", version: 2 },
    ];
    expect(latestCheckOf("copy-b2", events)).toEqual(full);
    const v2Only: LedgerEvent[] = [{ ...scoped, kind: "fixity-check", hashedScope: "head_version", version: 2 }];
    expect(latestCheckOf("copy-b2", v2Only)).toBeNull();
    expect(copyStanding(b2Copy, latestCheckOf("copy-b2", v2Only), object, policy, NOW).status).toBe("never-checked");
  });

  it("never takes a check of the root files alone as a fixity pass, even of v1", () => {
    const full = check("copy-b2", 200, "pass");
    const roots = check("copy-b2", 1, "pass");
    const events: LedgerEvent[] = [
      { ...full, kind: "fixity-check", hashedScope: null },
      { ...roots, kind: "fixity-check", hashedScope: "root_files", version: 1 },
    ];
    expect(latestCheckOf("copy-b2", events)).toEqual(full);
  });

  it("takes a head-version check of v1 as a full check: v1 is every version", () => {
    const full = check("copy-b2", 200, "pass");
    const v1 = check("copy-b2", 1, "pass");
    const events: LedgerEvent[] = [
      { ...full, kind: "fixity-check", hashedScope: null },
      { ...v1, kind: "fixity-check", hashedScope: "head_version", version: 1 },
    ];
    expect(latestCheckOf("copy-b2", events)).toEqual(v1);
  });
});

describe("copyStatus", () => {
  it("a copy with no check is never checked, due at once", () => {
    expect(copyStatus(b2Copy, null, object, policy, NOW)).toBe("never-checked");
    const s = copyStanding(b2Copy, null, object, policy, NOW);
    expect(s.lastPass).toBeNull();
    expect(s.lastCheck).toBeNull();
    expect(s.dueAt).toBeNull();
  });

  it("a pass within the cadence is ok, and due a cadence after it", () => {
    const s = copyStanding(b2Copy, check("copy-b2", 100, "pass"), object, policy, NOW);
    expect(s.status).toBe("ok");
    expect(s.lastPass).toBe(NOW - 100 * DAY);
    expect(s.dueAt).toBe(NOW - 100 * DAY + 365 * DAY);
  });

  it("past the cadence it is due", () => {
    expect(copyStatus(b2Copy, check("copy-b2", 400, "pass"), object, policy, NOW)).toBe("due");
  });

  it("past the cadence by more than one interval it is overdue", () => {
    expect(copyStatus(b2Copy, check("copy-b2", 731, "pass"), object, policy, NOW)).toBe("overdue");
  });

  it("a latest check that failed makes it failing, due at once", () => {
    const fail = check("copy-b2", 5, "fail");
    const s = copyStanding(b2Copy, fail, object, policy, NOW);
    expect(s.status).toBe("failing");
    expect(s.dueAt).toBe(fail.occurredAt);
    expect(s.lastCheck).toEqual(fail);
    expect(s.reason).toMatch(/fail/);
  });

  it("a latest check that was partial makes it failing too", () => {
    expect(copyStatus(b2Copy, check("copy-b2", 1, "partial"), object, policy, NOW)).toBe("failing");
  });

  it("a copy that verified an earlier head than the object's is stale, whatever its checks say", () => {
    const behind: LedgerCopy = { ...b2Copy, headVersionSeen: 1 };
    expect(copyStatus(behind, check("copy-b2", 1, "pass"), object, policy, NOW)).toBe("stale");
    expect(copyStatus(behind, check("copy-b2", 1, "fail"), object, policy, NOW)).toBe("stale");
    expect(copyStatus(behind, null, object, policy, NOW)).toBe("stale");
    expect(copyStanding(behind, null, object, policy, NOW).reason).toMatch(/v1.*v2/);
  });

  it("a copy that has verified no version yet is not stale", () => {
    const unseen: LedgerCopy = { ...b2Copy, headVersionSeen: null };
    expect(copyStatus(unseen, null, object, policy, NOW)).toBe("never-checked");
    expect(copyStatus(unseen, check("copy-b2", 3, "fail"), object, policy, NOW)).toBe("failing");
  });

  it("an imported pass counts like a run one", () => {
    const s = copyStanding(b2Copy, check("copy-b2", 30, "pass", "imported"), object, policy, NOW);
    expect(s.status).toBe("ok");
    expect(s.lastPass).toBe(NOW - 30 * DAY);
  });

  it("a Dropbox copy uses its location's cadence, not its role's", () => {
    // 100 days: inside the offsite role's 365, past Dropbox's 90.
    const s = copyStanding(dropboxCopy, check("copy-dbx", 100, "pass"), object, policy, NOW);
    expect(s.status).toBe("due");
    expect(s.dueAt).toBe(NOW - 100 * DAY + 90 * DAY);
    expect(copyStatus(dropboxCopy, check("copy-dbx", 200, "pass"), object, policy, NOW)).toBe("overdue");
  });

  it("a copy with no cadence in the policy stays ok once it has passed", () => {
    const offline: LedgerCopy = { ...b2Copy, id: "copy-tape", locationType: "physical-media", role: "offline" };
    const s = copyStanding(offline, check("copy-tape", 3000, "pass"), object, policy, NOW);
    expect(s.status).toBe("ok");
    expect(s.dueAt).toBeNull();
  });
});

describe("federationSummary", () => {
  const objects: LedgerObject[] = [
    { id: "obj-one", headVersion: 1, state: "active" },
    { id: "obj-three", headVersion: 2, state: "active" },
    { id: "obj-empty", headVersion: 1, state: "active" },
    { id: "obj-gone", headVersion: 3, state: "withdrawn" },
  ];
  const copy = (id: string, objectId: string, locationType: LedgerCopy["locationType"], extra: Partial<LedgerCopy> = {}): LedgerCopy => ({
    id, objectId, locationType, role: locationType === "b2" ? "canonical" : locationType === "dropbox" ? "offsite" : "local",
    state: "present", headVersionSeen: objects.find((o) => o.id === objectId)!.headVersion, ...extra,
  });

  it("counts objects, versions and copies by status, and lists the objects below policy", () => {
    const copies: LedgerCopy[] = [
      copy("c1", "obj-one", "b2"),
      copy("c2", "obj-three", "b2"),
      copy("c3", "obj-three", "dropbox"),
      copy("c4", "obj-three", "nas"),
      copy("c5", "obj-three", "nas", { headVersionSeen: 1 }),
      copy("c6", "obj-three", "other", { state: "missing" }),
      copy("c7", "obj-three", "glacier", { state: "retired" }),
    ];
    const latest = new Map<string, LedgerCheck>([
      ["c2", check("c2", 10, "pass")],
      ["c3", check("c3", 100, "pass")],
      ["c4", check("c4", 1, "fail")],
      ["c6", check("c6", 800, "pass")],
    ]);
    const summary = federationSummary(objects, copies, latest, policy, NOW);
    expect(summary.objects).toBe(4);
    expect(summary.withdrawnObjects).toBe(1);
    expect(summary.versions).toBe(1 + 2 + 1 + 3);
    expect(summary.copies).toEqual({ total: 6, ok: 1, due: 1, overdue: 1, "never-checked": 1, failing: 1, stale: 1 });
    expect(summary.belowPolicy).toEqual([
      { objectId: "obj-empty", copies: 0, locationTypes: 0, reasons: ["0 copies of the 3 the policy asks", "0 location types of the 2 the policy asks"] },
      { objectId: "obj-one", copies: 1, locationTypes: 1, reasons: ["1 copy of the 3 the policy asks", "1 location type of the 2 the policy asks"] },
    ]);
  });

  it("does not count a copy that verified an earlier version than the head", () => {
    const head2: LedgerObject = { id: "obj-two", headVersion: 2, state: "active" };
    const copies: LedgerCopy[] = [
      { id: "d1", objectId: "obj-two", locationType: "b2", role: "canonical", state: "present", headVersionSeen: 2 },
      { id: "d2", objectId: "obj-two", locationType: "dropbox", role: "offsite", state: "present", headVersionSeen: 1 },
      { id: "d3", objectId: "obj-two", locationType: "nas", role: "local", state: "present", headVersionSeen: 2 },
    ];
    const lenient = { ...policy, minCopies: 3, minLocationTypes: 3 };
    expect(federationSummary([head2], copies, new Map(), lenient, NOW).belowPolicy.map((b) => [b.objectId, b.copies, b.locationTypes]))
      .toEqual([["obj-two", 2, 2]]);
    const caughtUp = copies.map((c) => ({ ...c, headVersionSeen: 2 }));
    expect(federationSummary([head2], caughtUp, new Map(), lenient, NOW).belowPolicy).toEqual([]);
  });

  it("counts only present copies toward the policy", () => {
    const copies: LedgerCopy[] = [
      copy("c1", "obj-one", "b2"),
      copy("c2", "obj-one", "dropbox", { state: "missing" }),
      copy("c3", "obj-one", "nas"),
    ];
    const summary = federationSummary([objects[0]], copies, new Map(), policy, NOW);
    expect(summary.belowPolicy.map((b) => [b.objectId, b.copies, b.locationTypes])).toEqual([["obj-one", 2, 2]]);
  });

  it("refuses a copy whose object it was not given", () => {
    expect(() => federationSummary([], [copy("c1", "obj-one", "b2")], new Map(), policy, NOW)).toThrow(/obj-one/);
  });
});

// @version v0.11.0
