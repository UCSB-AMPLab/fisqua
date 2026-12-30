/**
 * DuplicatePairCard — the list unit for a scan-found duplicate pair.
 *
 * This component is the list unit for a duplicate pair the scan found: two
 * authority records that answer to one name. Fisqua's scan finds the pair
 * but does not recommend on identity — it asks — so the ask slot always
 * carries the outlined-saffron judgement material through `AskPanel`'s
 * `judgement` state, never the filled recommendation panel
 * `VocabularyTermCard` uses.
 *
 * Each pane separates two registers with a hairline: provenance prose
 * above is evidence of identity, the thing an admin actually reasons
 * about; the description load below is the consequence of merging —
 * it says nothing about whether the two records are the same person.
 * Conflating the two is the defect the hairline fixes. A non-zero load
 * is the single most decision-relevant fact on an uneven card, so it
 * is promoted to heavy type; a zero count stays quiet — same slot,
 * same geometry, different mass. The design promotes only the count
 * phrase within the sentence, but `pairLoad` / `pairLoadNone` are each
 * a single translated string, and a translated sentence's phrase
 * boundary is not a stable place to split a `<b>` around. The ruled
 * adaptation from the duplicates design round is therefore whole-line
 * promotion: the entire load line takes the heavy treatment when the
 * count is non-zero, and stays quiet as a unit when it is zero.
 *
 * Direction (which record would survive a merge) is mechanical, never
 * a judgement — the alternative orphans whatever descriptions name the
 * losing form — so `directionNote` always renders in the quietest tone
 * on the card, even when it names a survivor. The open question above
 * it stays saffron regardless of what the direction line says.
 *
 * `signals` are the chips under the heading: what the scan found for the
 * pair (the same name or a near spelling, overlapping dates with both
 * spans, a shared external id), already translated. They inform the
 * reader and are not evidence: a merge still needs a fact and the
 * descriptions that show it, given on the pair's task.
 *
 * Entity pairs pass `facts` instead of `signals`: the stored facts block
 * (`DuplicateFacts`), shown in the same place under the heading.
 *
 * The card rules nothing: a pair is answered on its task's page.
 * `selection` puts a tick box at the card's left edge, for choosing the
 * pairs to make tasks of. `onTakeIt` gives the button with which the
 * person takes the pair as a task of their own, and `taskLine` takes its
 * place when the pair has an open task: the kind, the task's state, who
 * reviews, and a link to the task. `note` shows the note of the pair's
 * last task when it was answered "can't tell yet". Each pane's code links
 * to its record.
 *
 * @version v0.12.0
 */

import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { useFormatters } from "~/lib/use-formatters";
import { AskPanel } from "./decision-panels";

export interface PairPaneRecord {
  /** Authority code, e.g. "ne-9v4vda". Set in mono. */
  code: string;
  /** The record's page. */
  to: string;
  /** Pre-translated record type, e.g. t("typePerson"). Rendered uppercase. */
  typeLabel: string;
  /** Where the record came from, in prose. */
  provenance: string;
  /** How many catalogue descriptions name this form. */
  descriptionCount: number;
}

function PairLoadLine({ count }: { count: number }) {
  const { t } = useTranslation("decisions");
  const { formatNumber } = useFormatters();
  return (
    <p
      className={`mt-2.5 border-t border-stone-200 pt-[9px] leading-[1.4] ${
        count > 0
          ? "text-sm font-semibold text-indigo"
          : "text-xs text-stone-500"
      }`}
    >
      {count > 0
        ? t("pairLoad", { count, formattedCount: formatNumber(count) })
        : t("pairLoadNone")}
    </p>
  );
}

function PairPane({ record }: { record: PairPaneRecord }) {
  return (
    <div className="rounded-md border border-stone-200 bg-stone-50 px-3.5 py-3">
      <div className="flex items-baseline justify-between gap-2.5">
        <p className="font-mono text-11 font-medium tracking-[0.04em] text-stone-500">
          <Link to={record.to} className="hover:text-indigo hover:underline">
            {record.code}
          </Link>
        </p>
        <p className="text-11 font-semibold uppercase tracking-[0.06em] text-stone-400">
          {record.typeLabel}
        </p>
      </div>
      <p className="mt-2 text-13 leading-[1.5] text-stone-700 [text-wrap:pretty]">
        {record.provenance}
      </p>
      <PairLoadLine count={record.descriptionCount} />
    </div>
  );
}

export function DuplicatePairCard({
  object,
  contextLine,
  left,
  right,
  question,
  directionNote,
  signals = [],
  facts,
  pending,
  selection,
  taskLine,
  onTakeIt,
  takeItLabel,
  note,
}: {
  /** The shared name both records answer to. */
  object: string;
  contextLine: string;
  left: PairPaneRecord;
  right: PairPaneRecord;
  /** The unresolved question. Always rendered in the saffron judgement material. */
  question: string;
  /** States the mechanical consequence of merging — which code
   *  survives and why. A statement of consequence, never a
   *  recommendation; the question above it stays open. */
  directionNote?: React.ReactNode;
  /** What the scan found, pre-translated, one chip each. Informative only. */
  signals?: string[];
  /** Entities: the stored facts block (`DuplicateFacts`), shown under the heading. */
  facts?: React.ReactNode;
  /** Disables the button while the pair is being taken. */
  pending?: boolean;
  /** A tick box for choosing the pair, labelled for screen readers. */
  selection?: { checked: boolean; label: string; onChange: (checked: boolean) => void };
  /** The pair's open task, shown in place of the button. */
  taskLine?: React.ReactNode;
  /** Takes the pair as a task of one's own. */
  onTakeIt?: () => void;
  takeItLabel?: string;
  /** The note of the pair's last task, answered "can't tell yet". */
  note?: React.ReactNode;
}) {
  const { t } = useTranslation("decisions");
  const { t: ta } = useTranslation("authorities");
  return (
    <div
      className={`relative rounded-lg px-6 pb-4 pt-5 transition-shadow duration-150 hover:shadow-sm ${
        selection ? "pl-[60px]" : ""
      } ${selection?.checked ? "border-2 border-indigo" : "border border-stone-200"}`}
    >
      {selection ? (
        <input
          type="checkbox"
          aria-label={selection.label}
          checked={selection.checked}
          onChange={(e) => selection.onChange(e.target.checked)}
          className="absolute left-[22px] top-6 h-5 w-5 rounded border-stone-400 text-indigo focus:ring-indigo"
        />
      ) : null}
      <h3 className="font-serif text-2xl font-semibold leading-tight tracking-[-0.01em] text-indigo">
        {object}
      </h3>
      <p className="mt-[3px] text-13 text-stone-500">{contextLine}</p>
      {signals.length > 0 ? (
        <ul className="mt-2.5 flex flex-wrap items-center gap-1.5" aria-label={ta("duplicates.signals_label")}>
          {signals.map((signal) => (
            <li
              key={signal}
              className="rounded-full border border-stone-200 bg-stone-50 px-2.5 py-0.5 text-xs leading-normal text-stone-600"
            >
              {signal}
            </li>
          ))}
        </ul>
      ) : null}
      {facts}

      <div className="mt-4 grid grid-cols-2 gap-2.5">
        <PairPane record={left} />
        <PairPane record={right} />
      </div>
      {directionNote ? (
        <p className="mt-2.5 text-xs leading-[1.5] text-stone-500 [text-wrap:pretty]">
          {directionNote}
        </p>
      ) : null}

      <AskPanel value={question} judgement eyebrow={t("askQuestionEyebrow")} />

      {note ? <div className="mt-4 rounded-md bg-saffron-tint px-3 py-2 text-13 leading-[1.5] text-stone-700">{note}</div> : null}

      {taskLine || onTakeIt ? (
        <div className="mt-4 flex items-center justify-end gap-2 border-t border-stone-200 pt-3">
          {taskLine ?? (
            <button
              type="button"
              onClick={onTakeIt}
              disabled={pending}
              className="inline-flex h-[42px] items-center rounded-lg bg-indigo px-4 text-15 font-semibold text-white hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-30"
            >
              {takeItLabel}
            </button>
          )}
        </div>
      ) : null}
    </div>
  );
}

// @version v0.12.0
