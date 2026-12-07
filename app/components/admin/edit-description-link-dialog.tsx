/**
 * Edit Description Link Dialog
 *
 * This dialog deals with changing which description a given
 * controlled-vocabulary term is linked to. Runs a typeahead against the
 * descriptions index, validates the new target, and returns the pending
 * reassignment to the parent without touching the database directly —
 * commits flow through the surrounding form action.
 *
 * For an entity link the dialog sends back the link's relation as read
 * (`relationAsRead`, the fields `relationAsReadFields` gives), and shows a
 * refusal the action gives because of that relation under its own
 * message (`link_error_<code>`).
 *
 * The attribution certainty select sets how certain it is that the
 * description belongs to the linked record (`attributionCertainty`):
 * stated in the source (sent as the empty string), probable or possible.
 *
 * The role select offers `roleOptions`, the federation's approved roles
 * for the record type with their labels; the caller adds the link's
 * current code when the list does not offer it.
 *
 * @version v0.11.0
 */

import { useState, useEffect, useRef } from "react";
import { useFetcher } from "react-router";
import type { TFunction } from "i18next";
import { isRelationRefusal } from "~/lib/relation-as-read";
import type { RoleOption } from "~/lib/role-options";
import { ATTRIBUTION_CERTAINTIES } from "~/lib/validation/enums";

interface EditDescriptionLinkDialogProps {
  isOpen: boolean;
  onClose: () => void;
  linkId: string;
  currentValues: {
    role: string;
    roleNote: string | null;
    attributionCertainty?: string | null;
    sequence?: number;
    honorific?: string | null;
    function?: string | null;
    nameAsRecorded?: string | null;
  };
  /** An entity link's relation as read, as form fields, sent back with the save. */
  relationAsRead?: Record<string, string>;
  roleOptions: RoleOption[];
  showEntityFields: boolean;
  t: TFunction;
}

export function EditDescriptionLinkDialog({
  isOpen,
  onClose,
  linkId,
  currentValues,
  relationAsRead,
  roleOptions,
  showEntityFields,
  t,
}: EditDescriptionLinkDialogProps) {
  const fetcher = useFetcher();
  const dialogRef = useRef<HTMLDivElement>(null);

  const [role, setRole] = useState(currentValues.role);
  const [roleNote, setRoleNote] = useState(currentValues.roleNote ?? "");
  const [attributionCertainty, setAttributionCertainty] = useState(currentValues.attributionCertainty ?? "");
  const [sequence, setSequence] = useState(currentValues.sequence ?? 0);
  const [honorific, setHonorific] = useState(currentValues.honorific ?? "");
  const [fn, setFn] = useState(currentValues.function ?? "");
  const [nameAsRecorded, setNameAsRecorded] = useState(
    currentValues.nameAsRecorded ?? ""
  );

  // Reset form values when dialog opens with new data
  useEffect(() => {
    if (isOpen) {
      setRole(currentValues.role);
      setRoleNote(currentValues.roleNote ?? "");
      setAttributionCertainty(currentValues.attributionCertainty ?? "");
      setSequence(currentValues.sequence ?? 0);
      setHonorific(currentValues.honorific ?? "");
      setFn(currentValues.function ?? "");
      setNameAsRecorded(currentValues.nameAsRecorded ?? "");
    }
  }, [isOpen, currentValues]);

  // Focus dialog
  useEffect(() => {
    if (isOpen && dialogRef.current) {
      dialogRef.current.focus();
    }
  }, [isOpen]);

  // Close on successful save
  useEffect(() => {
    if (
      fetcher.data &&
      "ok" in (fetcher.data as Record<string, unknown>) &&
      (fetcher.data as Record<string, unknown>).ok
    ) {
      onClose();
    }
  }, [fetcher.data, onClose]);

  // Escape key
  useEffect(() => {
    if (!isOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const refusal = (fetcher.data as { error?: unknown } | undefined)?.error;

  function handleSave() {
    const data: Record<string, string> = {
      _action: "edit_description_link",
      linkId,
      role,
      roleNote,
      attributionCertainty,
    };
    if (relationAsRead) Object.assign(data, relationAsRead);
    if (showEntityFields) {
      data.sequence = String(sequence);
      data.honorific = honorific;
      data.function = fn;
      data.nameAsRecorded = nameAsRecorded;
    }
    fetcher.submit(data, { method: "post" });
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-labelledby="edit-link-dialog-title"
        tabIndex={-1}
        className="w-full max-w-lg rounded-lg bg-white p-6 shadow-lg focus:outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <h2
          id="edit-link-dialog-title"
          className="font-serif text-lg font-semibold text-stone-700"
        >
          {t("edit_link")}
        </h2>

        <div className="mt-4 space-y-4">
          {/* Role */}
          <div>
            <label className="mb-1 block text-xs font-medium text-indigo">
              {t("select_role")}
            </label>
            <select
              value={role}
              onChange={(e) => setRole(e.target.value)}
              className="w-full rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
            >
              {roleOptions.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>

          {/* Role note */}
          <div>
            <label className="mb-1 block text-xs font-medium text-indigo">
              {t("role_note_label")}
            </label>
            <input
              type="text"
              value={roleNote}
              onChange={(e) => setRoleNote(e.target.value)}
              className="w-full rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
            />
          </div>

          {/* Attribution certainty */}
          <div>
            <label htmlFor="edit-link-attribution-certainty" className="mb-1 block text-xs font-medium text-indigo">
              {t("attribution_certainty_label")}
            </label>
            <select
              id="edit-link-attribution-certainty"
              value={attributionCertainty}
              onChange={(e) => setAttributionCertainty(e.target.value)}
              className="w-full rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
            >
              <option value="">{t("attribution_stated")}</option>
              {ATTRIBUTION_CERTAINTIES.map((c) => (
                <option key={c} value={c}>
                  {t(`attribution_${c}`)}
                </option>
              ))}
            </select>
          </div>

          {/* Entity-specific fields */}
          {showEntityFields && (
            <>
              <div>
                <label className="mb-1 block text-xs font-medium text-indigo">
                  {t("sequence_label")}
                </label>
                <input
                  type="number"
                  value={sequence}
                  onChange={(e) => setSequence(parseInt(e.target.value, 10) || 0)}
                  className="w-full rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-indigo">
                  {t("honorific_label")}
                </label>
                <input
                  type="text"
                  value={honorific}
                  onChange={(e) => setHonorific(e.target.value)}
                  className="w-full rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-indigo">
                  {t("function_label")}
                </label>
                <input
                  type="text"
                  value={fn}
                  onChange={(e) => setFn(e.target.value)}
                  className="w-full rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-indigo">
                  {t("name_as_recorded_label")}
                </label>
                <input
                  type="text"
                  value={nameAsRecorded}
                  onChange={(e) => setNameAsRecorded(e.target.value)}
                  className="w-full rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
                />
              </div>
            </>
          )}
        </div>

        {/* A refusal of the save because of the link's relation */}
        {isRelationRefusal(refusal) && fetcher.state === "idle" && (
          <p role="alert" className="mt-4 rounded border border-madder-soft bg-madder-tint px-3 py-2 text-sm text-madder-deep">
            {t(`link_error_${refusal}`)}
          </p>
        )}

        {/* Actions */}
        <div className="mt-6 flex justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-stone-200 px-4 py-2 text-sm font-semibold text-stone-700 hover:bg-stone-50"
          >
            {t("mergeCancel")}
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={fetcher.state === "submitting"}
            className="rounded-md bg-indigo px-4 py-2 text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t("editSave")}
          </button>
        </div>
      </div>
    </div>
  );
}

/* @version v0.11.0 */
