/**
 * Links to records no longer available in the workspace, on an approved entry
 *
 * This component lists, in the people and places section of the project
 * description editor, an entry's links to records the workspace can no
 * longer see (owned by another workspace, or in another federation). The
 * description creation refuses such an entry (`link_not_visible`), and
 * only an admin or a project lead may remove the link once the entry is
 * approved, so the page gives them these links, each as one unnamed row
 * ("A record that is no longer available in this workspace") with a removal and
 * nothing else. A removal asks for confirmation and sends back the link
 * as it was read when the confirmation opened (`asRead`); the
 * confirmation closes when the page reloads the link with other values.
 * The action's refusals show as the linkers show them.
 *
 * @version v0.12.0
 */

import { useState } from "react";
import { useFetcher } from "react-router";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { isEntryLinkRefusal } from "../../lib/entry-link-refusals";

export interface HiddenEntryLinkRow {
  id: string;
  asRead: string;
}

export function HiddenEntryLinks({ kind, links }: { kind: "entity" | "place"; links: readonly HiddenEntryLinkRow[] }) {
  const { t } = useTranslation("descriptions_admin");
  const fetcher = useFetcher();
  const [confirm, setConfirm] = useState<HiddenEntryLinkRow | null>(null);
  // A link changed or gone since the confirmation opened closes it.
  const open = confirm && links.some((l) => l.id === confirm.id && l.asRead === confirm.asRead) ? confirm : null;
  if (confirm && !open) setConfirm(null);
  if (links.length === 0) return null;
  const refusal = (fetcher.data as { error?: unknown } | undefined)?.error;

  function remove(link: HiddenEntryLinkRow) {
    fetcher.submit({ _action: kind === "entity" ? "remove_entity_link" : "remove_place_link", linkId: link.id, asRead: link.asRead }, { method: "post" });
    setConfirm(null);
  }

  return (
    <div className="mt-2">
      {isEntryLinkRefusal(refusal) && fetcher.state === "idle" && (
        <p role="alert" className="mb-2 rounded border border-madder-soft bg-madder-tint px-3 py-2 text-sm text-madder-deep">
          {t(`entry_link_error_${refusal}`)}
        </p>
      )}
      <ul className="space-y-1">
        {links.map((link) => (
          <li key={link.id} className="flex items-center gap-2 rounded border border-stone-200 bg-stone-50 px-3 py-2">
            <span className="flex-1 text-sm italic text-stone-600">{t("hidden_link_label")}</span>
            {open?.id === link.id ? (
              <div className="flex items-center gap-1">
                <button type="button" onClick={() => remove(open)} className="text-xs font-semibold text-madder hover:underline">
                  {t("remove_link_button")}
                </button>
                <button type="button" onClick={() => setConfirm(null)} className="text-xs text-stone-500 hover:text-stone-700">
                  {t("link_cancel")}
                </button>
              </div>
            ) : (
              <button
                type="button"
                aria-label={t("aria_remove_hidden_link")}
                onClick={() => setConfirm({ id: link.id, asRead: link.asRead })}
                className="text-stone-500 hover:text-madder"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

// @version v0.12.0
