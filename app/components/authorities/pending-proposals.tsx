/**
 * Record proposals waiting on a description
 *
 * This component lists, under a description's people or places, the
 * record proposals that cite it and wait on someone: a new record or a
 * change, each by its name in the serif of record names. One in review
 * shows a saffron «Por aprobar» pill and "Waiting for review". One a
 * steward sent back shows "Sent back", the steward's note and, for its
 * proposer, "Correct and resend", which opens the proposal again,
 * prefilled, for the page to resend. Nothing links to a new record yet:
 * it is created, and linked to the description, when a steward approves
 * the proposal.
 *
 * @version v0.12.0
 */

import { useTranslation } from "react-i18next";

export interface PendingItem {
  taskId: string;
  kind: "new" | "change";
  name: string;
  state: "in_review" | "sent_back";
  note: string | null;
  mine: boolean;
}

export function PendingProposals({ items, onResend }: { items: PendingItem[]; onResend?: (taskId: string) => void }) {
  const { t } = useTranslation("proposals");
  if (items.length === 0) return null;
  return (
    <ul className="mt-2 space-y-2">
      {items.map((p) => (
        <li key={p.taskId}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-serif text-sm text-stone-700">{p.name}</span>
            {p.kind === "change" && <span className="font-sans text-xs text-stone-500">{t("changeProposed")}</span>}
            {p.state === "in_review" ? (
              <>
                <span className="rounded-full border border-saffron bg-saffron-tint px-2 py-0.5 font-sans text-11 font-semibold text-stone-700">{t("proposed")}</span>
                <span className="font-sans text-xs text-stone-500">{t("waiting")}</span>
              </>
            ) : (
              <span className="rounded-full border border-stone-300 bg-stone-50 px-2 py-0.5 font-sans text-11 font-semibold text-stone-700">{t("sentBackState")}</span>
            )}
          </div>
          {p.state === "sent_back" && (
            <div className="mt-1 pl-1">
              {p.note && <p className="font-serif text-13 text-stone-600">{p.note}</p>}
              {p.mine && onResend && (
                <button type="button" onClick={() => onResend(p.taskId)} className="mt-1 font-sans text-sm font-semibold text-indigo hover:underline">
                  {t("correctAndResend")}
                </button>
              )}
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

// @version v0.12.0
