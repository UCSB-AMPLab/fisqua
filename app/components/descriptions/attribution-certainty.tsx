/**
 * Attribution Certainty
 *
 * This module holds the two pieces the description page's entity and
 * place linkers share for a link's attribution certainty: how certain
 * it is that the description belongs to the linked person or place
 * (`attribution_certainty`, migration 0143).
 *
 * `AttributionCertaintySelect` offers "stated in the source", sent as
 * the empty string, and the values of `ATTRIBUTION_CERTAINTIES`.
 * `AttributionCertaintyField` is the same choice with its label, in the
 * entity and place pages' link dialogs, labelled through the dialog's
 * own `t`. `changedCertaintyField(read, current)` is the
 * `attributionCertainty` field an edit sends: present only when the
 * person changed the certainty from the value read, so a save that left
 * it alone keeps the stored value (a form without the field keeps it).
 * An inline editor holds a `CertaintyEdit`, the value read when it
 * opened (`startCertaintyEdit`) and the draft, and sends
 * `certaintyEditField(edit)`: the comparison is with the value read at
 * opening, never with links the page has reloaded since.
 * `AttributionCertaintyQualifier` is the word shown next to a linked
 * name marked probable or possible, and nothing for a stated link.
 * Both take their labels from the `descriptions_admin` namespace.
 *
 * @version v0.11.0
 */

import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ATTRIBUTION_CERTAINTIES, isAttributionCertainty } from "~/lib/validation/enums";

interface SelectProps {
  value: string;
  onChange: (value: string) => void;
  className?: string;
}

export function AttributionCertaintySelect({ value, onChange, className }: SelectProps) {
  const { t } = useTranslation("descriptions_admin");
  return (
    <select
      aria-label={t("attribution_certainty_label")}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={className ?? "w-full rounded border border-stone-200 px-2 py-1 text-sm"}
    >
      <option value="">{t("attribution_stated")}</option>
      {ATTRIBUTION_CERTAINTIES.map((c) => (
        <option key={c} value={c}>
          {t(`attribution_${c}`)}
        </option>
      ))}
    </select>
  );
}

/** The `attributionCertainty` field of an edit: only when the certainty differs from the one read. */
export function changedCertaintyField(read: string | null | undefined, current: string): { attributionCertainty?: string } {
  return current === (read ?? "") ? {} : { attributionCertainty: current };
}

/** An inline edit of a link's certainty: the value read when the editor opened, and the draft. */
export interface CertaintyEdit {
  read: string;
  draft: string;
}

export function startCertaintyEdit(value: string | null | undefined): CertaintyEdit {
  return { read: value ?? "", draft: value ?? "" };
}

/** The `attributionCertainty` field an inline edit sends: only when the draft differs from the value read at opening. */
export function certaintyEditField(edit: CertaintyEdit): { attributionCertainty?: string } {
  return changedCertaintyField(edit.read, edit.draft);
}

interface FieldProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  t: TFunction;
}

export function AttributionCertaintyField({ id, value, onChange, t }: FieldProps) {
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-xs font-medium text-indigo">
        {t("attribution_certainty_label")}
      </label>
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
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
  );
}

export function AttributionCertaintyQualifier({ value }: { value: string | null | undefined }) {
  const { t } = useTranslation("descriptions_admin");
  if (!isAttributionCertainty(value)) return null;
  return (
    <span className="text-xs italic text-stone-500" data-attribution-certainty={value}>
      {t(`attribution_${value}`)}
    </span>
  );
}

/* @version v0.11.0 */
