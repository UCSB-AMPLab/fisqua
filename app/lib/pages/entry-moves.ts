/**
 * Pages — How Entries Move with the Pages
 *
 * This module deals with the ranges of a volume's entries when pages are
 * inserted in it, and when an entry is extended over pages already
 * inserted. It holds no database.
 *
 * `moveEntries` moves every range by the pages inserted before it, then
 * settles which entry each run of inserted pages belongs to:
 *
 *   - Pages asked for by a request (a `Claim`) join the entry chosen for
 *     them, while it still has the range it had then: an entry that
 *     ended on the page before is extended to the foot of the new pages,
 *     one that started on the page after starts at the top of them, and
 *     so do the entries above it that ended or started there too. Where
 *     several requests share a gap, each block of pages joins its entry
 *     only when it lies next to it.
 *   - An entry that covers both sides of the gap takes the pages, since
 *     they cannot be outside it without dividing it. This also holds
 *     when the entry chosen was changed or deleted, or is not inside the
 *     one that covers the gap.
 *   - Any other page is outside every entry. An entry with no end of its
 *     own, which would reach over the page, is given the end it had.
 *
 * `extendOver` extends one entry, with those above it, over pages that
 * touch it. Both answer with whole outlines, so a caller can write the
 * rows that differ and tell where each description now starts.
 *
 * @version v0.12.0
 */
import { outlineEnds, type OutlineEntry } from "./entry-ends";
import { positionAfter, type PageChange } from "./page-change";

export interface OutlineRange extends OutlineEntry {
  endY: number | null;
}

/** The pages that came for a request, by their new positions, in order. */
export interface Claim {
  id: string;
  /** The entry the pages join; null when none was chosen, or it no longer has the range it had. */
  entryId: string | null;
  from: number;
  to: number;
  /** The gap they were asked for; its pages are at no other, in one run. */
  gap: number;
}

/** The entry and those above it, from the innermost out. */
function lineOf(rows: ReadonlyMap<string, OutlineRange>, entryId: string): string[] {
  const line: string[] = [];
  for (let id: string | null = entryId; id !== null && rows.has(id) && !line.includes(id); id = rows.get(id)!.parentId) line.push(id);
  return line;
}

/** Extends the entry and those above it that touch the pages; false when the entry itself does not. */
function extend(rows: ReadonlyMap<string, OutlineRange>, entryId: string, from: number, to: number): boolean {
  const own = rows.get(entryId);
  if (!own || (own.endPage !== from - 1 && own.startPage !== to + 1)) return false;
  for (const id of lineOf(rows, entryId)) {
    const row = rows.get(id)!;
    if (row.startPage === to + 1) Object.assign(row, { startPage: from, startY: 0 });
    if (row.endPage === from - 1) Object.assign(row, { endPage: to, endY: 1 });
  }
  return true;
}

/**
 * Gives back their missing end to the entries that had none, where the
 * outline says the same; the others keep the one written here.
 */
function reopen<T extends OutlineRange>(rows: T[], open: ReadonlySet<string>, lastPage: number): T[] {
  const wanted = new Map(rows.map((r) => [r.id, r.endPage as number]));
  let out = rows.map((r) => (open.has(r.id) ? { ...r, endPage: null, endY: null } : r));
  for (;;) {
    // Parents come first, and an end written on one can settle those of the entries inside it.
    const closed = new Set<string>();
    const inside = new Set<string>();
    for (const { row, end } of outlineEnds(out, lastPage)) {
      if (row.parentId !== null && (closed.has(row.parentId) || inside.has(row.parentId))) inside.add(row.id);
      else if (row.endPage === null && end !== wanted.get(row.id)) closed.add(row.id);
    }
    if (closed.size === 0) return out;
    out = out.map((r) => (closed.has(r.id) ? { ...r, endPage: wanted.get(r.id) as number, endY: 1 } : r));
  }
}

/** The rows with every end written out, by id, and those that had none. */
function resolve<T extends OutlineRange>(rows: readonly T[], lastPage: number): { byId: Map<string, T>; open: Set<string> } {
  return {
    byId: new Map(outlineEnds(rows, lastPage).map(({ row, end }) => [row.id, { ...row, endPage: end }])),
    open: new Set(rows.filter((r) => r.endPage === null).map((r) => r.id)),
  };
}

/** The outline after the change (module header); `placed` holds the claims whose pages are in an entry. `lastPage` is the volume's before it. */
export function moveEntries<T extends OutlineRange>(
  rows: readonly T[],
  change: PageChange,
  lastPage: number,
  claims: readonly Claim[],
): { rows: T[]; placed: Set<string> } {
  const { byId, open } = resolve(rows, lastPage);
  const gaps = new Set(change.inserted.map((i) => i.after));
  /** The entries that cover both sides of each gap. */
  const covering = new Map([...gaps].map((gap) => [gap, [...byId.values()].filter((r) => r.startPage <= gap && (r.endPage as number) > gap).map((r) => r.id)]));
  for (const row of byId.values()) {
    row.endPage = positionAfter(row.endPage as number, change);
    row.startPage = positionAfter(row.startPage, change);
  }

  const placed = new Set<string>();
  const waiting = claims.filter((c) => {
    if (c.entryId === null || !byId.has(c.entryId)) return false;
    const line = lineOf(byId, c.entryId);
    return covering.get(c.gap)?.every((id) => line.includes(id)) ?? false;
  });
  // A block can reach its entry only once the blocks between them have joined it.
  for (let found = true; found; ) {
    found = false;
    for (const c of waiting) {
      if (placed.has(c.id) || !extend(byId, c.entryId as string, c.from, c.to)) continue;
      placed.add(c.id);
      found = true;
    }
  }
  for (const c of claims) if ((covering.get(c.gap)?.length ?? 0) > 0) placed.add(c.id);
  return { rows: reopen(rows.map((r) => byId.get(r.id) as T), open, lastPage + change.inserted.length), placed };
}

/** The outline with the entry extended over the pages `from` to `to`; null when they do not touch it. `lastPage` is the volume's. */
export function extendOver<T extends OutlineRange>(rows: readonly T[], entryId: string, from: number, to: number, lastPage: number): T[] | null {
  const { byId, open } = resolve(rows, lastPage);
  const row = byId.get(entryId);
  const inside = row !== undefined && row.startPage <= from && (row.endPage as number) >= to;
  if (!inside && !extend(byId, entryId, from, to)) return null;
  return reopen(rows.map((r) => byId.get(r.id) as T), open, lastPage);
}

// @version v0.12.0
