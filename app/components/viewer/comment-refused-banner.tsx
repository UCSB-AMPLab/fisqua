/**
 * The viewer's notice of a change to a comment that was not saved
 *
 * This component shows, above the segmentation viewer's outline, why the
 * last edit, deletion, resolution or pin move of a comment was not saved
 * (`refused` of `../../lib/use-comment-writes.ts`). Nothing is shown
 * otherwise.
 *
 * @version v0.12.0
 */

import { useTranslation } from "react-i18next";
import type { CommentRefusal } from "../../lib/use-comment-writes";

export function CommentRefusedBanner({ refused }: { refused: CommentRefusal | null }) {
  const { t } = useTranslation(["comments", "viewer", "common"]);
  if (!refused) return null;
  return (
    <p role="alert" className="border-b border-madder-soft bg-madder-tint px-4 py-2 font-sans text-sm text-madder-deep">
      {t(refused)}
    </p>
  );
}

// @version v0.12.0
