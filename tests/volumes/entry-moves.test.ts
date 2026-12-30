/**
 * Tests — how entries move with the pages
 *
 * This suite pins `app/lib/pages/entry-moves.ts`, which holds no
 * database: how `moveEntries` moves a range past inserted pages, which
 * entry each run of them joins (the one chosen, with those above it; one
 * that covers the gap; or none, when the end an entry had is written
 * out), and how `extendOver` gives an entry pages already inserted.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { extendOver, moveEntries, type Claim, type OutlineRange } from "../../app/lib/pages/entry-moves";
import type { PageChange } from "../../app/lib/pages/page-change";

/** Eight pages, with the pages of `gaps` inserted: how many after each old page. */
function inserting(gaps: Record<number, number>): PageChange {
  const change: PageChange = { map: [], inserted: [] };
  let to = 0;
  for (let from = 0; from <= 8; from += 1) {
    if (from > 0) change.map.push({ from, to: (to += 1), replaced: false });
    for (let i = 0; i < (gaps[from] ?? 0); i += 1) change.inserted.push({ to: (to += 1), after: from, recordId: 100 + to });
  }
  return change;
}

type Range = [start: number, startY: number, end: number | null, endY: number | null];
let position = 0;
const row = (id: string, [startPage, startY, endPage, endY]: Range, parentId: string | null = null): OutlineRange => ({
  id, parentId, position: (position += 1), startPage, startY, endPage, endY,
});
const claim = (id: string, entryId: string | null, gap: number, from: number, to = from): Claim => ({ id, entryId, gap, from, to });
const rangesOf = (rows: OutlineRange[]) => Object.fromEntries(rows.map((r) => [r.id, [r.startPage, r.startY, r.endPage, r.endY]]));
const move = (rows: OutlineRange[], gaps: Record<number, number>, claims: Claim[] = []) => {
  const out = moveEntries(rows, inserting(gaps), 8, claims);
  return { ranges: rangesOf(out.rows), placed: [...out.placed].sort() };
};

describe("moveEntries", () => {
  it("moves each end by the pages inserted before it", () => {
    const rows = [row("before", [1, 0.25, 3, 0.75]), row("ends", [2, 0.25, 4, 0.75]), row("after", [5, 0.25, 6, 0.75])];
    expect(move(rows, { 4: 1 }).ranges).toEqual({ before: [1, 0.25, 3, 0.75], ends: [2, 0.25, 4, 0.75], after: [6, 0.25, 7, 0.75] });
    expect(move([row("a", [3, 0.25, 6, 0.75])], { 2: 2, 5: 1 }).ranges).toEqual({ a: [5, 0.25, 9, 0.75] });
  });

  it("ends the chosen entry before the gap at the foot of the new page, and starts one after it at the top", () => {
    expect(move([row("a", [2, 0.25, 4, 0.75])], { 4: 1 }, [claim("r", "a", 4, 5)])).toEqual({ ranges: { a: [2, 0.25, 5, 1] }, placed: ["r"] });
    expect(move([row("a", [5, 0.25, 6, 0.75])], { 4: 1 }, [claim("r", "a", 4, 5)])).toEqual({ ranges: { a: [5, 0, 7, 0.75] }, placed: ["r"] });
  });

  it("extends the entries above the chosen one that end or start there too", () => {
    const rows = [row("top", [1, 0, 4, 1]), row("child", [3, 0, 4, 0.5], "top"), row("other", [5, 0, 8, 1])];
    expect(move(rows, { 4: 1 }, [claim("r", "child", 4, 5)]).ranges).toEqual({ top: [1, 0, 5, 1], child: [3, 0, 5, 1], other: [6, 0, 9, 1] });
  });

  it("leaves the page inside an entry that covers the gap, whatever was chosen", () => {
    const rows = [row("a", [1, 0, 6, 1]), row("b", [7, 0, 8, 1])];
    for (const chosen of ["a", null, "gone"]) {
      expect(move(rows, { 4: 1 }, [claim("r", chosen, 4, 5)])).toEqual({ ranges: { a: [1, 0, 7, 1], b: [8, 0, 9, 1] }, placed: ["r"] });
    }
    // The two share page 5: a page missing before it is a's.
    const shared = [row("a", [1, 0, null, null]), row("b", [5, 0.5, null, null])];
    expect(move(shared, { 4: 1 }, [claim("r", "b", 4, 5)])).toEqual({ ranges: { a: [1, 0, null, null], b: [6, 0.5, null, null] }, placed: ["r"] });
  });

  it("writes the end an entry had when it would reach over a page of no entry", () => {
    const rows = [row("a", [1, 0, null, null]), row("in", [2, 0, null, null], "a"), row("b", [5, 0, null, null])];
    expect(move(rows, { 4: 1 }, [claim("r", null, 4, 5)])).toEqual({
      ranges: { a: [1, 0, 4, 1], in: [2, 0, null, null], b: [6, 0, null, null] }, placed: [],
    });
    // Given to a, the page is not in the entry inside a.
    expect(move(rows, { 4: 1 }, [claim("r", "a", 4, 5)]).ranges).toEqual({ a: [1, 0, null, null], in: [2, 0, 4, 1], b: [6, 0, null, null] });
    // Given to b, nothing reaches over it.
    expect(move(rows, { 4: 1 }, [claim("r", "b", 4, 5)]).ranges).toEqual({ a: [1, 0, null, null], in: [2, 0, null, null], b: [5, 0, null, null] });
  });

  it("gives each of several blocks at one gap to the entry it lies next to", () => {
    const rows = [row("a", [1, 0, 4, 1]), row("b", [5, 0, 8, 1])];
    expect(move(rows, { 4: 2 }, [claim("for-b", "b", 4, 6), claim("for-a", "a", 4, 5)])).toEqual({ ranges: { a: [1, 0, 5, 1], b: [6, 0, 10, 1] }, placed: ["for-a", "for-b"] });
    expect(move(rows, { 4: 2 }, [claim("for-b", "b", 4, 5), claim("for-a", "a", 4, 6)])).toEqual({ ranges: { a: [1, 0, 4, 1], b: [7, 0, 10, 1] }, placed: [] });
    expect(move(rows, { 4: 2 }, [claim("second", "a", 4, 6), claim("first", "a", 4, 5)]).ranges.a).toEqual([1, 0, 6, 1]);
  });
});

describe("extendOver", () => {
  it("extends an entry over pages next to it, and refuses pages that are not", () => {
    const rows = [row("a", [1, 0, 4, 1]), row("b", [6, 0, null, null])];
    expect(rangesOf(extendOver(rows, "a", 5, 5, 8)!)).toEqual({ a: [1, 0, 5, 1], b: [6, 0, null, null] });
    expect(rangesOf(extendOver(rows, "b", 5, 5, 8)!)).toEqual({ a: [1, 0, 4, 1], b: [5, 0, null, null] });
    expect(extendOver(rows, "a", 6, 6, 8)).toBeNull();
  });
});

// @version v0.12.0
