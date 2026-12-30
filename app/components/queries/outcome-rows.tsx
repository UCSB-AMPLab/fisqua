/**
 * Queries — the outcome of a reading, as option rows
 *
 * This component deals with choosing a reading's outcome on the ruling
 * form: one row per outcome, each a radio with its name and a line of
 * help under it, as the design settled (option rows, as the merge
 * dialog has them). The chosen row is indigo, the selected state, never
 * a "yes". The four outcomes are the reading schema's
 * (`keep-uncertain`, `omit`, `read-as`, `not-settled`); their names and
 * help come from the `queries` namespace.
 *
 * @version v0.12.0
 */
import { useTranslation } from "react-i18next";

export const READING_OUTCOMES = ["keep-uncertain", "omit", "read-as", "not-settled"] as const;
export type ReadingOutcome = (typeof READING_OUTCOMES)[number];

const KEY: Record<ReadingOutcome, string> = {
  "keep-uncertain": "keepUncertain",
  omit: "omit",
  "read-as": "readAs",
  "not-settled": "notSettled",
};

/** The i18n key of an outcome's name, in the `queries` namespace. */
export const outcomeKey = (o: ReadingOutcome) => `outcome_${KEY[o]}`;
/** The i18n key of an outcome's help line, in the `queries` namespace. */
export const outcomeHelpKey = (o: ReadingOutcome) => `outcomeHelp_${KEY[o]}`;

export function OutcomeRows({
  name,
  value,
  onChange,
  disabled = false,
}: {
  name: string;
  value: ReadingOutcome | null;
  onChange: (o: ReadingOutcome) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation("queries");
  return (
    <fieldset className="mt-2 flex flex-col gap-2" disabled={disabled}>
      <legend className="sr-only">{t("rulingOutcomeLabel")}</legend>
      {READING_OUTCOMES.map((o) => {
        const on = value === o;
        return (
          <label
            key={o}
            data-outcome={o}
            data-selected={on ? "true" : "false"}
            className={`flex cursor-pointer items-start gap-3 rounded-lg border px-3.5 py-3 ${on ? "border-indigo bg-indigo-wash" : "border-stone-200 bg-white hover:border-stone-300"}`}
          >
            <input type="radio" name={name} value={o} checked={on} onChange={() => onChange(o)} className="mt-1 accent-indigo" />
            <span className="flex flex-col gap-0.5">
              <span className="font-sans text-sm font-semibold text-indigo">{t(outcomeKey(o))}</span>
              <span className="font-sans text-13 text-stone-600">{t(outcomeHelpKey(o))}</span>
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}

// @version v0.12.0
