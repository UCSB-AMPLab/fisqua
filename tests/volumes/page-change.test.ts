/**
 * Tests — comparing two page lists of a volume
 *
 * This suite pins `app/lib/pages/page-change.ts`, which holds no
 * database: what `comparePages` answers for a volume published twice
 * (nothing changed, a page replaced, one or more openings inserted, an
 * opening removed or moved), and that a gap moves with its page.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { comparePages, shiftGap, type PageChange } from "../../app/lib/pages/page-change";
import type { PublishedPage } from "../../app/lib/pages/published-pages.server";

type Opening = [recordId: number, ...roles: string[]];
const single = (id: number): Opening => [id, "single"];
const spread = (id: number): Opening => [id, "left", "right"];

function list(...openings: Opening[]): PublishedPage[] {
  let seq = 0;
  return openings.flatMap(([recordId, ...roles]) =>
    roles.map((role) => ({
      seq: (seq += 1), pageKey: `k-${recordId}-${role}`, recordId, role, sha256: `sha-${recordId}-${role}`, quarterTurns: 0, rotateDeg: null,
    })),
  );
}

function changeOf(before: PublishedPage[], after: PublishedPage[]): PageChange {
  const out = comparePages(before, after);
  if (!out.ok) throw new Error(out.reason);
  return out.change;
}
const moves = (c: PageChange) => c.map.map((m) => [m.from, m.to]);
const replaced = (c: PageChange) => c.map.filter((m) => m.replaced).map((m) => m.from);

describe("comparePages", () => {
  const before = list(single(1), spread(2), single(3));

  it("finds nothing in the same list", () => {
    const c = changeOf(before, list(single(1), spread(2), single(3)));
    expect(moves(c)).toEqual([[1, 1], [2, 2], [3, 3], [4, 4]]);
    expect(replaced(c)).toEqual([]);
    expect(c.inserted).toEqual([]);
  });

  it("finds the page replaced, by its record and role though its key changed", () => {
    const after = before.map((p) => (p.seq === 3 ? { ...p, pageKey: "another-key", sha256: "new" } : p));
    const c = changeOf(before, after);
    expect(replaced(c)).toEqual([3]);
    expect(c.inserted).toEqual([]);
  });

  it("counts a page turned another way as replaced", () => {
    expect(replaced(changeOf(before, before.map((p) => (p.seq === 1 ? { ...p, quarterTurns: 1 } : p))))).toEqual([1]);
    expect(replaced(changeOf(before, before.map((p) => (p.seq === 4 ? { ...p, rotateDeg: 90 } : p))))).toEqual([4]);
  });

  it("finds an inserted opening of two pages", () => {
    const c = changeOf(before, list(single(1), spread(9), spread(2), single(3)));
    expect(moves(c)).toEqual([[1, 1], [2, 4], [3, 5], [4, 6]]);
    expect(c.inserted).toEqual([
      { to: 2, after: 1, recordId: 9 },
      { to: 3, after: 1, recordId: 9 },
    ]);
  });

  it("finds openings inserted at two gaps", () => {
    const eight = [1, 2, 3, 4, 5, 6, 7, 8].map(single);
    const c = changeOf(list(...eight), list(...eight.slice(0, 2), single(20), ...eight.slice(2, 5), single(21), ...eight.slice(5)));
    expect(moves(c)).toEqual([[1, 1], [2, 2], [3, 4], [4, 5], [5, 6], [6, 8], [7, 9], [8, 10]]);
    expect(c.inserted.map((i) => [i.to, i.after])).toEqual([[3, 2], [7, 5]]);
  });

  it("finds a page inserted before the first", () => {
    expect(changeOf(before, list(single(9), single(1), spread(2), single(3))).inserted).toEqual([{ to: 1, after: 0, recordId: 9 }]);
  });

  it("finds the page that completes a pair published with one side, before or after it", () => {
    const half = list(single(1), [2, "right"], single(3));
    expect(changeOf(half, before).inserted).toEqual([{ to: 2, after: 1, recordId: 2 }]);
    expect(changeOf(list(single(1), [2, "left"], single(3)), before).inserted).toEqual([{ to: 3, after: 2, recordId: 2 }]);
  });

  it("refuses an opening that lost a side", () => {
    expect(comparePages(before, list(single(1), [2, "left"], single(3)))).toEqual({ ok: false, reason: "pages_removed", recordIds: [2] });
  });

  it("refuses a removed opening, naming it once", () => {
    expect(comparePages(before, list(single(1), single(3)))).toEqual({ ok: false, reason: "pages_removed", recordIds: [2] });
  });

  it("refuses an opening whose images changed role", () => {
    expect(comparePages(before, list(single(1), single(2), single(3)))).toEqual({ ok: false, reason: "pages_removed", recordIds: [2] });
  });

  it("refuses a moved opening", () => {
    expect(comparePages(before, list(single(3), single(1), spread(2)))).toMatchObject({ ok: false, reason: "pages_reordered", recordIds: [1, 2] });
  });
});

describe("shiftGap", () => {
  it("moves a gap with the page it follows", () => {
    const eight = [1, 2, 3, 4, 5, 6, 7, 8].map(single);
    const change = changeOf(list(...eight), list(...eight.slice(0, 4), single(20), ...eight.slice(4)));
    expect([0, 3, 4, 5].map((g) => shiftGap(g, change))).toEqual([0, 3, 4, 6]);
  });
});

// @version v0.12.0
