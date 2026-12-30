/**
 * Pages — Where an Entry Ends
 *
 * This module deals with the last page an entry reaches. A top-level
 * entry is stored with a start and no end, so its end follows from the
 * outline: it reaches the page before the next entry under the same
 * parent, or that entry's own page when it starts part of the way down
 * it, and the last one reaches the end of its parent, or of the volume.
 * How far down that page it reaches follows in the same way.
 * An entry with an end of its own keeps it, and cannot start past it
 * (`endsBeforeStart`).
 *
 * Every part of Fisqua that needs an entry's last page takes it from
 * here, or from the same rule in SQL (`entry-ends.server.ts`) where the
 * entries are read by the statement that uses them.
 *
 * @version v0.12.0
 */

/** What the rule reads of an entry. */
export interface OutlineEntry {
  id: string;
  parentId: string | null;
  position: number;
  startPage: number;
  startY: number;
  endPage: number | null;
  endY?: number | null;
}

/** An entry with an end of its own that is not after its start. An end without a height is the bottom of its page. */
export function endsBeforeStart(e: { startPage: number; startY: number; endPage: number | null; endY: number | null }): boolean {
  if (e.endPage === null || e.startPage < e.endPage) return false;
  return e.startPage > e.endPage || (e.endY !== null && e.startY >= e.endY);
}

/** Stands for the volume's last page where the number of pages does not matter: an entry that ends here runs to the end of the volume. */
export const END_OF_VOLUME = 1_000_000_000;

/**
 * Each entry in outline order with the last page it reaches and how far
 * down it (1 is the bottom); `lastPage` is the volume's. An entry whose
 * parent is not among `rows` counts as top-level.
 */
export function outlineEnds<T extends OutlineEntry>(rows: readonly T[], lastPage: number): Array<{ row: T; end: number; endY: number }> {
  const known = new Set(rows.map((r) => r.id));
  const children = new Map<string | null, T[]>();
  for (const r of rows) {
    const parent = r.parentId !== null && known.has(r.parentId) ? r.parentId : null;
    const siblings = children.get(parent);
    if (siblings) siblings.push(r);
    else children.set(parent, [r]);
  }
  for (const siblings of children.values()) siblings.sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1));
  const out: Array<{ row: T; end: number; endY: number }> = [];
  const walk = (parentId: string | null, limit: number, limitY: number): void => {
    const siblings = children.get(parentId) ?? [];
    siblings.forEach((row, i) => {
      const next = siblings[i + 1];
      const end = row.endPage ?? Math.max(row.startPage, next ? (next.startY > 0 ? next.startPage : next.startPage - 1) : limit);
      const endY = row.endPage !== null ? (row.endY ?? 1) : next ? next.startY || 1 : limitY;
      out.push({ row, end, endY });
      walk(row.id, end, endY);
    });
  };
  walk(null, lastPage, 1);
  return out;
}

/** The last page of each entry, by id. */
export function lastPages(rows: readonly OutlineEntry[], lastPage: number): Map<string, number> {
  return new Map(outlineEnds(rows, lastPage).map(({ row, end }) => [row.id, end]));
}

// @version v0.12.0
