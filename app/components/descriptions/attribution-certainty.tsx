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
 * `AttributionCertaintyQualifier` is the word shown next to a linked
 * name marked probable or possible, and nothing for a stated link.
 * Both take their labels from the `descriptions_admin` namespace.
 *
 * @version v0.11.0
 */

import { useTranslation } from "react-i18next";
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
