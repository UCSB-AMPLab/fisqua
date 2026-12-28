/**
 * Pages — What Changed between Two Publications
 *
 * This module compares the page list a volume was last published from
 * with the one it is published from now, and moves positions by the
 * difference. It holds no database.
 *
 *   - `comparePages` recognises a page by its capture record and its
 *     role in it, since a retake can change its key. The change has the
 *     new position of every page kept, whether its image is another one
 *     (another digest, or the same one turned another way), and the
 *     pages inserted, each with the old position it follows (0 before
 *     the first). A list that lacks a page of the last one, or has two
 *     in another order, is no change the cataloguing can take: the
 *     answer names the records.
 *   - `positionAfter` is a page's new position: it moves by the pages
 *     inserted before it. `shiftGap` moves a gap, named by the page it
 *     follows, with that page. How the entries move is in
 *     `entry-moves.ts`.
 *
 * @version v0.12.0
 */
import type { PublishedPage } from "./published-pages.server";

export interface PageChange {
  /** Every page kept: its old and new position. */
  map: Array<{ from: number; to: number; replaced: boolean }>;
  /** Every page inserted: its position, and the old position it follows. */
  inserted: Array<{ to: number; after: number; recordId: number }>;
}

export type PageComparison =
  | { ok: true; change: PageChange }
  | { ok: false; reason: "pages_removed" | "pages_reordered"; recordIds: number[] };

const identity = (p: PublishedPage) => `${p.recordId}/${p.role}`;
const unique = (ids: number[]) => [...new Set(ids)];

/** What changed from `before` to `after`, both in order (module header). */
export function comparePages(before: PublishedPage[], after: PublishedPage[]): PageComparison {
  const now = new Set(after.map(identity));
  const removed = before.filter((p) => !now.has(identity(p)));
  if (removed.length > 0) return { ok: false, reason: "pages_removed", recordIds: unique(removed.map((p) => p.recordId)) };

  const was = new Map(before.map((p) => [identity(p), p]));
  const change: PageChange = { map: [], inserted: [] };
  const moved: number[] = [];
  let last = 0;
  for (const p of after) {
    const old = was.get(identity(p));
    if (!old) {
      change.inserted.push({ to: p.seq, after: last, recordId: p.recordId });
      continue;
    }
    if (old.seq < last) moved.push(p.recordId);
    last = Math.max(last, old.seq);
    const replaced = old.sha256 !== p.sha256 || old.quarterTurns !== p.quarterTurns || old.rotateDeg !== p.rotateDeg;
    change.map.push({ from: old.seq, to: p.seq, replaced });
  }
  return moved.length > 0 ? { ok: false, reason: "pages_reordered", recordIds: unique(moved) } : { ok: true, change };
}

/** The new position of the page at an old one. */
export function positionAfter(position: number, change: PageChange): number {
  return position + change.inserted.filter((i) => i.after < position).length;
}

/** The new name of a gap: the new position of the page it follows. */
export const shiftGap = (gapAfter: number, change: PageChange): number => positionAfter(gapAfter, change);

// @version v0.12.0
