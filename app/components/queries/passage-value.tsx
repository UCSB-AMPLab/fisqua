/**
 * Queries — a field's text with its doubtful passage marked
 *
 * This component deals with showing a field's value on a query's page
 * with the passage the query asks about tinted indigo, as the design
 * settled: the tint marks the place, it does not say anything about the
 * reading. With no passage, or one that no longer occurs exactly once
 * in the value, the value is shown whole and unmarked. The value keeps
 * its line breaks. `highlight` marks a different text than the passage,
 * for the field after a change, where the ruling's text replaced it.
 * `queryField` marks the value for raising another query on a passage
 * of it.
 *
 * @version v0.12.0
 */
import { splitPassage } from "../../lib/queries/passage";

export const PASSAGE_MARK = "rounded-[3px] bg-indigo-tint px-[3px] py-px text-indigo";

export function PassageValue({
  value,
  passage,
  className = "",
  queryField,
}: {
  value: string;
  passage?: string | null;
  className?: string;
  /** The field's column, when a passage selected in the value can raise a query (`RaiseQueryArea`). */
  queryField?: string;
}) {
  const parts = passage ? splitPassage(value, passage) : null;
  return (
    <p className={`whitespace-pre-wrap font-serif text-15 leading-relaxed text-stone-800 ${className}`} data-query-field={queryField}>
      {parts ? (
        <>
          {parts[0]}
          <mark className={PASSAGE_MARK}>{parts[1]}</mark>
          {parts[2]}
        </>
      ) : (
        value
      )}
    </p>
  );
}

// @version v0.12.0
