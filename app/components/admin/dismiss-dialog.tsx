/**
 * DismissDialog — a confirmation with a reason
 *
 * This component is the window that asks a person to confirm an answer
 * that closes a question, and to give a reason if they wish: "keep both"
 * on a duplicate pair's task, "keep as its own term" on a vocabulary
 * card, a query's ruling that needs no review.
 *
 * `tone` picks the color of the confirming button. `"neutral"`, the
 * indigo one, is for an answer that is final but destroys nothing. The
 * default, `"destructive"`, is madder.
 *
 * Presentational only: the caller owns the submission and receives the
 * typed reason, an empty string if untouched, through `onConfirm`.
 *
 * @version v0.12.0
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";

export function DismissDialog({
  tone = "destructive",
  title,
  body,
  confirmLabel,
  reasonPlaceholder,
  reasonLabel,
  pending,
  onCancel,
  onConfirm,
}: {
  tone?: "destructive" | "neutral";
  title: string;
  body: string;
  confirmLabel: string;
  reasonPlaceholder?: string;
  /** The label of the text field; "Reason (optional)" by default. */
  reasonLabel?: string;
  pending: boolean;
  onCancel: () => void;
  onConfirm: (reason: string) => void;
}) {
  const { t } = useTranslation("decisions");
  const [reason, setReason] = useState("");

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(20,32,58,0.42)] p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="dismiss-dialog-title"
    >
      <div className="w-full max-w-[27rem] rounded-lg border border-stone-200 bg-white p-6 shadow-lg">
        <p
          id="dismiss-dialog-title"
          className="font-serif text-xl font-semibold leading-snug tracking-[-0.005em] text-indigo"
        >
          {title}
        </p>
        <p className="mt-2 text-sm leading-relaxed text-indigo-soft [text-wrap:pretty]">
          {body}
        </p>

        <label
          htmlFor="dismiss-dialog-reason"
          className="mt-5 block text-sm font-medium text-stone-700"
        >
          {reasonLabel ?? t("rejectReasonLabel")}
        </label>
        <textarea
          id="dismiss-dialog-reason"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          className="mt-1.5 h-[76px] w-full resize-none rounded-lg border border-stone-300 px-3 py-2.5 text-sm leading-normal text-stone-700 placeholder:text-stone-400 focus:border-verdigris focus:outline-none focus:ring-1 focus:ring-verdigris"
          placeholder={reasonPlaceholder}
        />

        <div className="mt-5 flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onCancel}
            className="inline-flex h-11 items-center rounded-lg border border-stone-300 bg-white px-4.5 text-15 font-semibold text-indigo hover:border-stone-400 hover:bg-stone-50"
          >
            {t("cancel")}
          </button>
          <button
            type="button"
            disabled={pending}
            onClick={() => onConfirm(reason)}
            className={`inline-flex h-11 items-center rounded-lg px-4.5 text-15 font-semibold text-white disabled:cursor-not-allowed disabled:opacity-30 ${
              tone === "neutral"
                ? "bg-indigo hover:bg-indigo-deep"
                : "bg-madder hover:bg-madder-deep"
            }`}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

// @version v0.12.0
