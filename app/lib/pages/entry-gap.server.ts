/**
 * Pages — the Entries at a Gap between Pages
 *
 * This module deals with the entries an inserted page can join. A gap
 * lies between two pages of a cataloguing volume; the entries at it are
 * the ones that touch it: an entry that covers both pages, one that ends
 * on the page before, and one that starts on the page after. Where an
 * entry with no end of its own ends is decided in `entry-ends.ts`, and
 * how one is extended over the page in `entry-moves.ts`.
 *
 * `entriesAtGap` lists them for the gap after page `gapAfter` (0 is
 * before page 1). With `width`, the gap holds that many pages already
 * inserted and outside any entry, and the page after it is
 * `gapAfter + width + 1`. Pages inserted at more than one gap are given
 * an entry one run at a time, and `placeableRunOf` is the next one: the
 * first with an entry beside it, since one with none has nothing to join
 * and would keep the runs after it waiting.
 *
 * A request for a missing page keeps the range its entry had when it was
 * chosen (`SeenRange`), with where the entry ended, the page and how far
 * down it: one with no end of its own reaches further, or less far, when
 * the entry after it is moved, with its stored range unchanged.
 * `seenRangeOf` gives that range and `sameAsSeen` says whether the entry
 * still has it. What a range was kept without, the height or the page
 * too, is not compared.
 *
 * @version v0.12.0
 */
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { END_OF_VOLUME, outlineEnds } from "./entry-ends";
import { outlineSql, type OutlineRow } from "./entry-ends.server";

/** An entry's stored range. */
export interface EntryRange {
  startPage: number;
  startY: number;
  endPage: number | null;
  endY: number | null;
}

/** An entry's range as `retake_requests.entry_seen` keeps it (module header). */
export interface SeenRange extends EntryRange {
  lastPage?: number;
  lastY?: number;
}

export interface GapEntry extends EntryRange {
  id: string;
  title: string | null;
}

/** The range of an entry of the outline. */
export const rangeOf = (r: EntryRange): EntryRange => ({ startPage: r.startPage, startY: r.startY, endPage: r.endPage, endY: r.endY });

export const sameRange = (a: EntryRange, b: EntryRange): boolean =>
  a.startPage === b.startPage && a.startY === b.startY && a.endPage === b.endPage && a.endY === b.endY;

/** The range of an entry of the outline with where it ends, in a volume of `pageCount` pages; null when it is not there. */
export function seenRangeOf(rows: OutlineRow[], entryId: string | null, pageCount: number): Required<SeenRange> | null {
  const found = entryId === null ? undefined : outlineEnds(rows, pageCount).find(({ row }) => row.id === entryId);
  return found ? { ...rangeOf(found.row), lastPage: found.end, lastY: found.endY } : null;
}

/** The entry has the range it had when it was chosen (module header). */
export const sameAsSeen = (now: SeenRange, seen: SeenRange): boolean =>
  sameRange(now, seen) &&
  (seen.lastPage === undefined || seen.lastPage === now.lastPage) &&
  (seen.lastY === undefined || seen.lastY === now.lastY);

/** The first unbroken run of a list of positions with an entry of `rows` beside it, and the entries there (module header). Pure. */
export function placeableRunOf(rows: OutlineRow[], positions: number[]): { from: number; to: number; entries: GapEntry[] } | null {
  const inserted = new Set(positions);
  for (const from of [...inserted].filter((p) => !inserted.has(p - 1)).sort((a, b) => a - b)) {
    let to = from;
    while (inserted.has(to + 1)) to += 1;
    const entries = gapEntriesOf(rows, from - 1, to - from + 1);
    if (entries.length > 0) return { from, to, entries };
  }
  return null;
}

/** The entries that touch the gap, in outline order (module header). */
export async function entriesAtGap(
  db: DrizzleD1Database<any>,
  tenantId: string,
  volumeId: string,
  gapAfter: number,
  width = 0,
): Promise<GapEntry[]> {
  return gapEntriesOf(await db.all<OutlineRow>(outlineSql(tenantId, volumeId)), gapAfter, width);
}

/** The entries of `rows` that touch the gap (module header). Pure. */
export function gapEntriesOf(rows: OutlineRow[], gapAfter: number, width = 0): GapEntry[] {
  const before = gapAfter;
  const after = gapAfter + width + 1;
  return outlineEnds(rows, END_OF_VOLUME)
    .filter(({ row, end }) => row.startPage === after || end === before || (row.startPage <= before && end >= after))
    .map(({ row }) => ({ id: row.id, title: row.title, ...rangeOf(row) }));
}

// @version v0.12.0
