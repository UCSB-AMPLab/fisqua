/**
 * Admin — the link to a record's history
 *
 * This component is the "History" link in a record's header, on the
 * pages of descriptions, repositories, entities and places. It is drawn
 * as the row's other actions are.
 *
 * @version v0.12.0
 */
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { History } from "lucide-react";

export function HistoryLink({ to }: { to: string }) {
  const { t } = useTranslation("history");
  return (
    <Link
      to={to}
      className="inline-flex items-center gap-2 rounded-md border border-stone-200 px-4 py-2 text-sm font-semibold text-stone-700 hover:bg-stone-50"
    >
      <History className="h-4 w-4" aria-hidden="true" />
      {t("title")}
    </Link>
  );
}

// @version v0.12.0
