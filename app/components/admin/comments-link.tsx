/**
 * Admin — the link to a record's comments
 *
 * This component is the "Comments" link in a record's header, beside
 * "History", on the pages of descriptions, repositories, entities and
 * places, with the number of open threads when there are any. It is
 * drawn as the row's other actions are, and not at all when `open` is
 * null: in a workspace without the work system the page does not exist.
 *
 * @version v0.12.0
 */
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { MessagesSquare } from "lucide-react";

export function CommentsLink({ to, open }: { to: string; open: number | null }) {
  const { t } = useTranslation("threads");
  if (open === null) return null;
  return (
    <Link
      to={to}
      className="inline-flex items-center gap-2 rounded-md border border-stone-200 px-4 py-2 text-sm font-semibold text-stone-700 hover:bg-stone-50"
    >
      <MessagesSquare className="h-4 w-4" aria-hidden="true" />
      {t("title")}
      {open > 0 && (
        <span className="rounded-full bg-indigo-tint px-1.5 text-xs text-indigo">
          <span aria-hidden="true">{open}</span>
          <span className="sr-only">{t("openCount", { count: open })}</span>
        </span>
      )}
    </Link>
  );
}

// @version v0.12.0
