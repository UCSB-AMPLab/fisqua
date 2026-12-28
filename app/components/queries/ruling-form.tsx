/**
 * Queries — the ruling forms for a reading and a name form
 *
 * This module deals with the doer's ruling, and a reviewer's edited
 * ruling, on a query's page. Each form keeps its own fields and gives
 * its parent the ruling it adds up to (`onRuling`), or null while it is
 * incomplete; the parent submits it through the envelope, which checks
 * it again against the ruling schemas and the query.
 *
 * `ReadingRulingForm`: the outcome as option rows with a line of help
 * (`OutcomeRows`); for every outcome but "not settled", the public text
 * of the passage, filled in from the recommendation when there is one
 * (and saying so), and, for a query about a description's date, the
 * date's start, end and certainty; for "not settled", what to do in
 * this case. Under it, the field now and the field after the change,
 * side by side (`BeforeAfter`).
 *
 * `NameFormRulingForm`: the form to use, the variants it replaces (one
 * per line; only whole words are replaced), and where it applies: each
 * target with its value and how many times the variants occur in it,
 * checked or not. Every target checked is `appliesTo: "all"`.
 *
 * `rulingPreview` gives the two copies of one target for a ruling, for
 * the view of a proposed ruling and of an approved one. Once a name form
 * is in the record, or has been applied, both start from the text the
 * query was filed with.
 *
 * @version v0.12.0
 */
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { nameFormCount, nameFormResult, replacePassage } from "../../lib/queries/passage";
import { BeforeAfter } from "./before-after";
import { OutcomeRows, type ReadingOutcome } from "./outcome-rows";

export interface PageTarget {
  recordType: string;
  id?: string;
  referenceCode: string;
  entityCode?: string;
  role?: string;
  field: string;
  passage?: string;
  currentValue: string;
  labelKey: string;
  now: string | null;
  /** The record the target names, as read now: a link's own id for a link. */
  recordId: string | null;
}

type DateRuling = { dateStart: string | null; dateEnd: string | null; dateCertainty: string | null };
export type ReadingRulingValue =
  | { outcome: "keep-uncertain" | "read-as"; text: string; date?: DateRuling }
  | { outcome: "omit"; text: string }
  | { outcome: "not-settled"; note: string };
export interface NameFormRulingValue {
  outcome: "name-form";
  form: string;
  variants: string[];
  appliesTo: "all" | Array<Record<string, string>>;
}

const inputClass =
  "mt-1.5 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 font-sans text-sm text-stone-800 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo";
const labelClass = "mt-4 block font-sans text-13 font-semibold text-stone-700";
const hintClass = "mt-1 font-sans text-13 text-stone-500";

/** The field after a reading's text replaces the passage, or the text for a whole-field target; null when the passage is not found once. */
export function readingAfter(target: Pick<PageTarget, "passage" | "now" | "currentValue">, text: string): string | null {
  const before = target.now ?? target.currentValue;
  return target.passage === undefined ? text : replacePassage(before, target.passage, text);
}

export function ReadingRulingForm({
  target,
  isDate,
  initial,
  recommendation,
  onRuling,
}: {
  target: PageTarget;
  isDate: boolean;
  initial: ReadingRulingValue | null;
  recommendation: { ruling: string; text?: string } | null;
  onRuling: (r: ReadingRulingValue | null) => void;
}) {
  const { t } = useTranslation("queries");
  const recOutcome = recommendation && recommendation.ruling !== "not-settled" ? (recommendation.ruling as ReadingOutcome) : null;
  const [outcome, setOutcome] = useState<ReadingOutcome | null>((initial?.outcome as ReadingOutcome) ?? recOutcome);
  const initialText = initial && "text" in initial ? initial.text : (recommendation?.text ?? target.passage ?? "");
  const prefilled = !(initial && "text" in initial) && recommendation?.text !== undefined;
  const [text, setText] = useState(initialText);
  const [note, setNote] = useState(initial && "note" in initial ? initial.note : "");
  const initialDate = initial && "date" in initial && initial.date ? initial.date : null;
  const [dateStart, setDateStart] = useState(initialDate?.dateStart ?? "");
  const [dateEnd, setDateEnd] = useState(initialDate?.dateEnd ?? "");
  const [dateCertainty, setDateCertainty] = useState(initialDate?.dateCertainty ?? "");

  const ruling = useMemo((): ReadingRulingValue | null => {
    if (!outcome) return null;
    if (outcome === "not-settled") return note.trim() ? { outcome, note } : null;
    if (outcome === "omit") return { outcome, text };
    if (!text.trim()) return null;
    if (isDate) return { outcome, text, date: { dateStart: dateStart || null, dateEnd: dateEnd || null, dateCertainty: dateCertainty || null } };
    return { outcome, text };
  }, [outcome, text, note, isDate, dateStart, dateEnd, dateCertainty]);
  useEffect(() => onRuling(ruling), [ruling, onRuling]);

  const before = target.now ?? target.currentValue;
  return (
    <div>
      <OutcomeRows name="outcome" value={outcome} onChange={setOutcome} />
      {outcome && outcome !== "not-settled" && (
        <>
          <label className={labelClass} htmlFor="ruling-text">
            {t("rulingTextLabel")}
          </label>
          <input id="ruling-text" className={inputClass} value={text} onChange={(e) => setText(e.target.value)} />
          {prefilled && <p className={hintClass}>{t("rulingTextPrefilled")}</p>}
          {isDate && outcome !== "omit" && (
            <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-3">
              <label className="font-sans text-13 text-stone-700">
                {t("dateStart")}
                <input className={`${inputClass} font-mono`} value={dateStart} onChange={(e) => setDateStart(e.target.value)} />
              </label>
              <label className="font-sans text-13 text-stone-700">
                {t("dateEnd")}
                <input className={`${inputClass} font-mono`} value={dateEnd} onChange={(e) => setDateEnd(e.target.value)} />
              </label>
              <label className="font-sans text-13 text-stone-700">
                {t("dateCertainty")}
                <input className={inputClass} value={dateCertainty} onChange={(e) => setDateCertainty(e.target.value)} />
              </label>
              <p className={`${hintClass} sm:col-span-3`}>{t("dateHint")}</p>
            </div>
          )}
          <BeforeAfter before={before} passage={target.passage} after={readingAfter(target, text)} afterMark={target.passage === undefined ? null : text} />
        </>
      )}
      {outcome === "not-settled" && (
        <>
          <label className={labelClass} htmlFor="ruling-note">
            {t("notSettledNoteLabel")}
          </label>
          <textarea id="ruling-note" className={`${inputClass} h-20`} value={note} onChange={(e) => setNote(e.target.value)} />
        </>
      )}
    </div>
  );
}

/**
 * What a ruling does to a target's field, for the before and after view:
 * the field before the change, the field after it and the text to tint in
 * that one. A name form changes only the targets its `appliesTo` names
 * (or all of them); any other target shows unchanged. The field before
 * the change is the value as it stands, unless the name form has been
 * applied (`applied`) or the value already has it with nothing left to
 * replace: then it is the text the query was filed with. A reading not
 * settled changes nothing it can show.
 */
export function rulingPreview(
  target: Pick<PageTarget, "recordType" | "id" | "referenceCode" | "entityCode" | "role" | "field" | "passage" | "currentValue" | "now">,
  ruling: ReadingRulingValue | NameFormRulingValue | null,
  applied = false,
): { before: string; after: string | null; mark: string | null } {
  const before = target.now ?? target.currentValue;
  if (!ruling) return { before, after: null, mark: null };
  if (ruling.outcome === "name-form") {
    const named = ruling.appliesTo === "all" || ruling.appliesTo.some((r) => JSON.stringify(r) === JSON.stringify(targetRef(target as PageTarget)));
    if (!named) return { before, after: before, mark: null };
    const now = nameFormResult(target.field, before, ruling);
    if (!applied && !(now.holds && now.value === before)) return { before, after: now.value, mark: ruling.form };
    return { before: target.currentValue, after: nameFormResult(target.field, target.currentValue, ruling).value, mark: ruling.form };
  }
  if (ruling.outcome === "not-settled") return { before, after: null, mark: null };
  return { before, after: readingAfter(target, ruling.text), mark: target.passage === undefined ? null : ruling.text };
}

/** A target as a ruling names it: no values. */
export function targetRef(t: PageTarget): Record<string, string> {
  return t.recordType === "entity-link"
    ? { recordType: t.recordType, referenceCode: t.referenceCode, entityCode: t.entityCode!, role: t.role!, field: t.field }
    : { recordType: t.recordType, id: t.id!, field: t.field };
}

export function NameFormRulingForm({
  targets,
  initial,
  onRuling,
}: {
  targets: PageTarget[];
  initial: NameFormRulingValue | null;
  onRuling: (r: NameFormRulingValue | null) => void;
}) {
  const { t } = useTranslation("queries");
  const defaultVariants = initial?.variants ?? [...new Set(targets.map((x) => x.passage ?? x.currentValue).filter(Boolean))];
  const [form, setForm] = useState(initial?.form ?? "");
  const [variants, setVariants] = useState(defaultVariants.join("\n"));
  const initialChecked = targets.map((x) =>
    !initial || initial.appliesTo === "all" ? true : initial.appliesTo.some((r) => JSON.stringify(r) === JSON.stringify(targetRef(x))),
  );
  const [checked, setChecked] = useState<boolean[]>(initialChecked);
  const list = useMemo(() => variants.split("\n").map((v) => v.trim()).filter(Boolean), [variants]);

  const ruling = useMemo((): NameFormRulingValue | null => {
    if (!form.trim() || list.length === 0 || list.includes(form) || !checked.some(Boolean)) return null;
    const appliesTo = checked.every(Boolean) ? "all" : targets.filter((_, i) => checked[i]).map(targetRef);
    return { outcome: "name-form", form, variants: list, appliesTo };
  }, [form, list, checked, targets]);
  useEffect(() => onRuling(ruling), [ruling, onRuling]);

  return (
    <div>
      <label className={labelClass} htmlFor="name-form">
        {t("nameFormChosen")}
      </label>
      <input id="name-form" className={inputClass} value={form} onChange={(e) => setForm(e.target.value)} />
      <label className={labelClass} htmlFor="name-variants">
        {t("nameFormVariants")}
      </label>
      <textarea id="name-variants" className={`${inputClass} h-20`} value={variants} onChange={(e) => setVariants(e.target.value)} />
      <p className={hintClass}>
        {t("variantsHint")} {t("nameFormWholeWords")}
      </p>
      <p className={labelClass}>{t("nameFormAppliesTo")}</p>
      <ul className="mt-1.5 flex flex-col gap-2">
        {targets.map((x, i) => {
          const value = x.now ?? x.currentValue;
          const n = nameFormCount(x.field, value, list);
          return (
            <li key={JSON.stringify(targetRef(x))} className="rounded-lg border border-stone-200 bg-white px-3 py-2">
              <label className="flex items-start gap-3">
                <input
                  type="checkbox"
                  checked={checked[i]}
                  onChange={(e) => setChecked((c) => c.map((v, j) => (j === i ? e.target.checked : v)))}
                  className="mt-1 accent-indigo"
                />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="font-sans text-13 font-semibold text-stone-800">
                    <span className="font-mono font-normal">{x.referenceCode}</span> · {t(x.labelKey)}
                  </span>
                  <span className="truncate font-serif text-sm text-stone-700">{value}</span>
                  {form.trim() && list.length > 0 && <span className="font-serif text-sm text-indigo">{nameFormResult(x.field, value, { form, variants: list }).value}</span>}
                </span>
                <span className="font-mono text-11 text-stone-500">{t("nameFormOccurrences", { count: n })}</span>
              </label>
            </li>
          );
        })}
      </ul>
      <p className={hintClass}>{t("nameFormOnlyChecked")}</p>
    </div>
  );
}

// @version v0.12.0
