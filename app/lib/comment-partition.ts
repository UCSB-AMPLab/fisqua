/**
 * Comment Partition
 *
 * This module deals with the pure helpers that split an array of
 * comments into the buckets the viewer and outline render: by page,
 * by entry, by QC flag, and by anchored region. Keeping the
 * partitioning logic in one testable place means the server and
 * client agree on how each comment is surfaced.
 *
 * A reply goes where its thread's first comment goes, whatever the reply
 * is stored on: a reply to a pin carries no region of its own, and one
 * written before 0.12.0 is stored on the entry the pin was in then.
 *
 * @version v0.12.0
 */
import type { Entry } from "./boundary-types";
import { findCurrentEntry } from "./entry-ownership";

/**
 * The subset of a raw comments row this module needs. Matching the
 * loader's Drizzle select shape would couple this helper to the schema —
 * keep it narrow so tests can construct fixtures without importing
 * schema.ts.
 */
export interface PartitionInputComment {
  id: string;
  entryId: string | null;
  pageId: string | null;
  qcFlagId: string | null;
  regionX: number | null;
  regionY: number | null;
  regionW: number | null;
  regionH: number | null;
  /** Author id threaded through regionsByPage for task 15 per-pin
 *  move-mode gating (non-authors can't drag someone else's pin).
 *  NULL for label-authored comments (author user-XOR-label): they
 *  match no user, so gated affordances simply never light up. */
  authorId: string | null;
  /** The thread's first comment, on a reply. */
  parentId?: string | null;
  // Other fields pass through unchanged; the helper is generic over extras.
  [key: string]: unknown;
}

export interface PartitionInputPage {
  id: string;
  position: number;
}

export interface PartitionResult<C extends PartitionInputComment> {
  commentsByEntry: Record<string, C[]>;
  commentsByPage: Record<string, C[]>;
  commentsByQcFlag: Record<string, C[]>;
  regionsByPage: Record<
 string,
 Array<{
 commentId: string;
 x: number;
 y: number;
 w: number;
 h: number;
 authorId: string | null;
 }>
  >;
  commentCountByEntry_attached: Record<string, number>;
  commentCountByEntry_anchored: Record<string, number>;
}

/**
 * Partition a volume's raw comments into the viewer / outline shape.
 * Pure: no IO, no global state, no framework dependencies. Safe to call
 * from loader code and from tests.
 */
export function partitionComments<C extends PartitionInputComment>(
  rawComments: C[],
  pages: PartitionInputPage[],
  entries: Entry[],
): PartitionResult<C> {
  const commentsByEntry: Record<string, C[]> = {};
  const commentsByPage: Record<string, C[]> = {};
  const commentsByQcFlag: Record<string, C[]> = {};
  const regionsByPage: Record<
 string,
 Array<{
 commentId: string;
 x: number;
 y: number;
 w: number;
 h: number;
 authorId: string | null;
 }>
  > = {};
  const commentCountByEntry_attached: Record<string, number> = {};
  const commentCountByEntry_anchored: Record<string, number> = {};

  const pageIdToPosition: Record<string, number> = {};
  for (const p of pages) pageIdToPosition[p.id] = p.position;
  const totalPages = pages.length;

  const byId = new Map(rawComments.map((c) => [c.id, c]));

  for (const c of rawComments) {
 // What places the comment: the first comment of its thread, or itself.
 const at = (c.parentId && byId.get(c.parentId)) || c;
 const hasRegion = at.regionX !== null && at.regionY !== null;

 if (at.entryId) {
 (commentsByEntry[at.entryId] ??= []).push(c);
 const bucket = hasRegion
 ? commentCountByEntry_anchored
 : commentCountByEntry_attached;
 bucket[at.entryId] = (bucket[at.entryId] ?? 0) + 1;
 } else if (at.qcFlagId) {
 (commentsByQcFlag[at.qcFlagId] ??= []).push(c);
 } else if (at.pageId) {
 (commentsByPage[at.pageId] ??= []).push(c);
 // Page-anchored comments with a region re-resolve to
 // their owning entry so the outline renders them under the
 // correct entry. Skip silently when no entry covers the point
 // (volume-edge case) — the legacy page bucket still holds the row.
 if (hasRegion) {
 const pagePosition = pageIdToPosition[at.pageId];
 if (pagePosition !== undefined) {
 const owningEntryId = findCurrentEntry(
 entries,
 pagePosition + 1,
 at.regionY!,
 totalPages,
 );
 if (owningEntryId) {
 (commentsByEntry[owningEntryId] ??= []).push(c);
 commentCountByEntry_anchored[owningEntryId] =
 (commentCountByEntry_anchored[owningEntryId] ?? 0) + 1;
 }
 }
 }
 }

 // regionsByPage keys by pageId for any row with region coordinates.
 // Entry-anchored + region rows don't exist in the current data model
 // (the three-way XOR CHECK rejects entry_id + page_id together, and
 // createComment only sets region on the page arm) but the predicate
 // is defensive in case a future `entry-region` arm lands.
 if (c.pageId && c.regionX !== null && c.regionY !== null) {
 (regionsByPage[c.pageId] ??= []).push({
 commentId: c.id,
 x: c.regionX,
 y: c.regionY,
 w: c.regionW ?? 0,
 h: c.regionH ?? 0,
 authorId: c.authorId,
 });
 }
  }

  return {
 commentsByEntry,
 commentsByPage,
 commentsByQcFlag,
 regionsByPage,
 commentCountByEntry_attached,
 commentCountByEntry_anchored,
  };
}

// @version v0.12.0
