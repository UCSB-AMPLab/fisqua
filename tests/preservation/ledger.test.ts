/**
 * Tests — the fixity ledger
 *
 * This suite pins `app/lib/preservation/ledger.ts`, the pure functions
 * the preservation pages and the registry dump read a copy's standing
 * from:
 *
 *   - `copyStatus`: a copy with no check is never checked; a pass within
 *     the cadence is ok; past the cadence it is due; past it by more than
 *     one interval it is overdue; a fail or a partial check after the last
 *     pass makes it overdue at once; an imported check counts like a run
 *     one; a check of another copy, or an event that is not a check,
 *     does not count; a Dropbox copy takes its location's cadence rather
 *     than its role's; a copy whose cadence the policy leaves unset is
 *     never due once it has passed;
 *   - `federationSummary`: copies counted by state, and a bag with fewer
 *     copies or location types than the policy asks is below policy.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect } from "vitest";
import { DEFAULT_PRESERVATION_POLICY, type PreservationPolicy } from "../../app/lib/preservation/policy";
import { copyStatus, federationSummary, type LedgerCopy, type LedgerEvent } from "../../app/lib/preservation/ledger";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 27);
const policy: PreservationPolicy = DEFAULT_PRESERVATION_POLICY; // canonical 365, dropbox 90

const b2Copy: LedgerCopy = { id: "copy-b2", bagId: "bag-1", locationType: "b2", role: "canonical", state: "present" };
const dropboxCopy: LedgerCopy = { id: "copy-dbx", bagId: "bag-1", locationType: "dropbox", role: "offsite", state: "present" };

let n = 0;
function check(copyId: string | null, daysAgo: number, result: "pass" | "fail" | "partial", origin: "run" | "imported" = "run"): LedgerEvent {
  const at = NOW - daysAgo * DAY;
  return { id: `e-${++n}`, copyId, kind: "fixity-check", result, method: "bagit-full", origin, occurredAt: at, recordedAt: at };
}

describe("copyStatus", () => {
  it("a copy with no check is never checked, due at once", () => {
    const s = copyStatus(b2Copy, [], policy, NOW);
    expect(s.state).toBe("never-checked");
    expect(s.lastPass).toBeNull();
    expect(s.lastCheck).toBeNull();
    expect(s.dueAt).toBeNull();
  });

  it("a pass within the cadence is ok, and due a cadence after it", () => {
    const s = copyStatus(b2Copy, [check("copy-b2", 100, "pass")], policy, NOW);
    expect(s.state).toBe("ok");
    expect(s.lastPass).toBe(NOW - 100 * DAY);
    expect(s.dueAt).toBe(NOW - 100 * DAY + 365 * DAY);
  });

  it("past the cadence it is due", () => {
    expect(copyStatus(b2Copy, [check("copy-b2", 400, "pass")], policy, NOW).state).toBe("due");
  });

  it("past the cadence by more than one interval it is overdue", () => {
    expect(copyStatus(b2Copy, [check("copy-b2", 731, "pass")], policy, NOW).state).toBe("overdue");
  });

  it("a fail after the last pass makes it overdue at once", () => {
    const fail = check("copy-b2", 5, "fail");
    const s = copyStatus(b2Copy, [check("copy-b2", 10, "pass"), fail], policy, NOW);
    expect(s.state).toBe("overdue");
    expect(s.lastPass).toBe(NOW - 10 * DAY);
    expect(s.lastCheck).toEqual({ at: fail.occurredAt, result: "fail", method: "bagit-full", origin: "run" });
    expect(s.reason).toMatch(/fail/);
  });

  it("a partial check after the last pass makes it overdue too", () => {
    expect(copyStatus(b2Copy, [check("copy-b2", 10, "pass"), check("copy-b2", 1, "partial")], policy, NOW).state).toBe("overdue");
  });

  it("a fail before the last pass does not count against it", () => {
    expect(copyStatus(b2Copy, [check("copy-b2", 10, "fail"), check("copy-b2", 5, "pass")], policy, NOW).state).toBe("ok");
  });

  it("a copy whose only check failed is overdue, not never checked", () => {
    expect(copyStatus(b2Copy, [check("copy-b2", 3, "fail")], policy, NOW).state).toBe("overdue");
  });

  it("imported checks count like run ones", () => {
    const s = copyStatus(b2Copy, [check("copy-b2", 30, "pass", "imported")], policy, NOW);
    expect(s.state).toBe("ok");
    expect(s.lastPass).toBe(NOW - 30 * DAY);
  });

  it("only fixity checks against this copy count", () => {
    const other = check("copy-other", 1, "pass");
    const bagLevel = check(null, 1, "pass");
    const registered: LedgerEvent = { ...check("copy-b2", 1, "pass"), kind: "registered", result: null, method: null };
    expect(copyStatus(b2Copy, [other, bagLevel, registered], policy, NOW).state).toBe("never-checked");
  });

  it("a Dropbox copy uses its location's cadence, not its role's", () => {
    // 100 days: inside the offsite role's 365, past Dropbox's 90.
    const s = copyStatus(dropboxCopy, [check("copy-dbx", 100, "pass")], policy, NOW);
    expect(s.state).toBe("due");
    expect(s.dueAt).toBe(NOW - 100 * DAY + 90 * DAY);
    expect(copyStatus(dropboxCopy, [check("copy-dbx", 200, "pass")], policy, NOW).state).toBe("overdue");
  });

  it("a copy with no cadence in the policy is never due once it has passed", () => {
    const offline: LedgerCopy = { id: "copy-tape", bagId: "bag-1", locationType: "physical-media", role: "offline", state: "present" };
    const s = copyStatus(offline, [check("copy-tape", 3000, "pass")], policy, NOW);
    expect(s.state).toBe("ok");
    expect(s.dueAt).toBeNull();
    expect(copyStatus(offline, [], policy, NOW).state).toBe("never-checked");
  });
});

describe("federationSummary", () => {
  it("counts copies by state and lists the bags below policy", () => {
    const copies: LedgerCopy[] = [
      { id: "c1", bagId: "bag-one", locationType: "b2", role: "canonical", state: "present" },
      { id: "c2", bagId: "bag-three", locationType: "b2", role: "canonical", state: "present" },
      { id: "c3", bagId: "bag-three", locationType: "dropbox", role: "offsite", state: "present" },
      { id: "c4", bagId: "bag-three", locationType: "nas", role: "local", state: "present" },
    ];
    const events = new Map<string, LedgerEvent[]>([
      ["c2", [check("c2", 10, "pass")]],
      ["c3", [check("c3", 100, "pass")]],
      ["c4", [check("c4", 10, "pass"), check("c4", 1, "fail")]],
    ]);
    const summary = federationSummary(copies, events, policy, NOW);
    expect(summary.copies).toEqual({ total: 4, ok: 1, due: 1, overdue: 1, "never-checked": 1 });
    expect(summary.bags).toBe(2);
    expect(summary.belowPolicy).toEqual([
      { bagId: "bag-one", copies: 1, locationTypes: 1, reasons: ["1 copy of the 3 the policy asks", "1 location type of the 2 the policy asks"] },
    ]);
  });

  it("counts only present copies toward the policy, and takes bags with no copy", () => {
    const copies: LedgerCopy[] = [
      { id: "c1", bagId: "bag-a", locationType: "b2", role: "canonical", state: "present" },
      { id: "c2", bagId: "bag-a", locationType: "dropbox", role: "offsite", state: "missing" },
      { id: "c3", bagId: "bag-a", locationType: "nas", role: "local", state: "present" },
    ];
    const summary = federationSummary(copies, new Map(), policy, NOW, ["bag-a", "bag-empty"]);
    expect(summary.bags).toBe(2);
    expect(summary.belowPolicy.map((b) => [b.bagId, b.copies, b.locationTypes])).toEqual([
      ["bag-a", 2, 2],
      ["bag-empty", 0, 0],
    ]);
  });
});

// @version v0.10.0
