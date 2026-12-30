/**
 * The viewer's notice of a save refused because the pages were changed
 *
 * This component shows, above the segmentation viewer's outline, the
 * notice of a save the server refused because the volume's pages were
 * changed after the screen was opened: a retaken or missing page came
 * in, and the outline on the screen has the old page numbers
 * (`pagesChanged` in `../../lib/use-autosave.ts`). Its button reloads
 * the screen. Nothing is shown otherwise.
 *
 * @version v0.12.0
 */

import { useTranslation } from "react-i18next";
import { pagesChanged } from "../../lib/use-autosave";

export function PagesChangedBanner({ lastError }: { lastError: string | null }) {
  const { t } = useTranslation("viewer");
  if (!pagesChanged(lastError)) return null;
  return (
    <div role="alert" className="flex items-center justify-between gap-4 border-b border-madder-soft bg-madder-tint px-4 py-2 font-sans text-sm text-madder-deep">
      <p>{t("save_status.pages_changed")}</p>
      <button type="button" className="shrink-0 font-medium underline" onClick={() => window.location.reload()}>
        {t("save_status.pages_changed_reload")}
      </button>
    </div>
  );
}

// @version v0.12.0
