/**
 * The viewer's notice of a save refused for an entry a proposal cites
 *
 * This component shows, above the segmentation viewer's outline, the
 * notice of a save the server refused because it would delete an entry
 * an open record proposal cites (`entryCitedBanner` in
 * `../../lib/use-autosave.ts`): the proposals' names, and, when an
 * earlier batch of the save had been written, that part of it was saved.
 * Nothing is shown otherwise.
 *
 * @version v0.12.0
 */

import { useTranslation } from "react-i18next";
import { entryCitedBanner } from "../../lib/use-autosave";

export function EntryCitedBanner({ saveStatus, lastError }: { saveStatus: string; lastError: string | null }) {
  const { t } = useTranslation("viewer");
  const banner = entryCitedBanner(saveStatus, lastError);
  if (!banner) return null;
  return (
    <p role="alert" className="border-b border-madder-soft bg-madder-tint px-4 py-2 font-sans text-sm text-madder-deep">
      {t(banner.key, { names: banner.names })}
    </p>
  );
}

// @version v0.12.0
