/**
 * Comment Card
 *
 * This card is the presentational surface for one comment thread post —
 * author, timestamp, body, and, when the current user owns the comment,
 * the kebab menu with edit and delete actions. Renders the resolved badge
 * when the thread has been closed. The author shows by name with their
 * pronouns, or by email when they have no name; the pill beside it is
 * the role they held when posting, in the author's current form.
 *
 * @version v0.12.0
 */
import { useTranslation } from "react-i18next";
import type { CommentWithAuthor } from "../../lib/description-types";
import { useFormatters } from "../../lib/use-formatters";
import { RegionChip } from "./region-chip";
import { PeoplePill } from "../people/people-pill";
import { PersonName } from "../people/person-name";
import { isPillKind } from "../../lib/people";

type CommentCardProps = {
  comment: CommentWithAuthor;
  onReply: (commentId: string) => void;
  depth: number;
  /**
 * click handler for the inline RegionChip.
 * Forwarded from OutlineEntry -> CommentThread. Chip is rendered
 * only when the comment has region coords AND the caller supplied
 * a `pageNumber` lookup. When this prop is missing, the chip still
 * renders but its click is a no-op (defence-in-depth).
 */
  onScrollToRegion?: (commentId: string) => void;
  /** 1-indexed page number for the chip label. */
  pageNumber?: number;
};


/**
 * Pure predicate: should the inline RegionChip render above this
 * comment's body? True iff the comment row carries both region X/Y
 * coordinates AND a pageId, AND the caller supplied a 1-indexed
 * `pageNumber` to label the chip. Exported so tests can assert the
 * gate without rendering ().
 */
export function shouldRenderRegionChip(
  comment: Pick<CommentWithAuthor, "regionX" | "regionY" | "pageId">,
  pageNumber: number | undefined,
): boolean {
  // Visibility gate: the chip renders iff `regionX !== null`,
  // `regionY !== null`, `pageId !== null`, AND the caller supplied a
  // pageNumber for the label. Any of those falling through yields
  // `false` and the chip stays hidden.
  if (pageNumber == null) return false;
  if (comment.pageId == null) return false;
  if (!(comment.regionX !== null)) return false;
  if (!(comment.regionY !== null)) return false;
  return true;
}

export function CommentCard({
  comment,
  onReply,
  depth,
  onScrollToRegion,
  pageNumber,
}: CommentCardProps) {
  const { t } = useTranslation("comments");
  const { relativeTime } = useFormatters();

  const isTopLevel = depth === 0;
  const cardBg = isTopLevel ? "bg-indigo-tint" : "bg-white border border-stone-200";
  const showChip = shouldRenderRegionChip(comment, pageNumber);

  return (
 <div
 className={`rounded-lg p-3 ${cardBg}`}
 style={depth > 0 ? { marginLeft: `${depth * 1.5}rem` } : undefined}
 >
 {/* Header: author with pronouns, the role held when posting, timestamp */}
 <div className="mb-1.5 flex items-center justify-between">
 <div className="flex items-center gap-2">
 <span className="font-sans text-xs text-stone-700">
 <PersonName name={comment.authorName ?? null} email={comment.authorEmail ?? ""} pronouns={comment.authorPronouns ?? null} />
 </span>
 {isPillKind(comment.authorRole) && (
 <PeoplePill kind={comment.authorRole} pronouns={comment.authorPronouns ?? null} size="house" title={t("posted_as")} />
 )}
 </div>
 <span className="font-sans text-xs text-stone-400">
 {relativeTime(comment.createdAt)}
 </span>
 </div>

 {/* Region chip -- rendered ABOVE the comment body when the
 comment is region-anchored and a page number is available. */}
 {showChip && pageNumber != null && (
 <div className="mb-2">
 <RegionChip
 commentId={comment.id}
 pageNumber={pageNumber}
 onScrollToRegion={onScrollToRegion ?? (() => {})}
 />
 </div>
 )}

 {/* Comment text */}
 <p className="font-serif text-15 italic leading-[1.6] text-stone-700">
 {comment.text}
 </p>

 {/* Reply link */}
 <button
 type="button"
 className="mt-1.5 font-sans text-xs font-semibold text-indigo hover:underline"
 onClick={() => onReply(comment.id)}
 >
 {t("responder")}
 </button>
 </div>
  );
}

// @version v0.12.0
