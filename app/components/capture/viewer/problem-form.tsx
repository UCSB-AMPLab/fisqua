/**
 * Capture QC Viewer — What Is Wrong with This Opening
 *
 * This component is the form a reviewer uses to record a problem with
 * the current opening. It sits in the viewer's rail, below the
 * opening's details; R or the opening's Reject button opens it, and
 * Cancel or Escape closes it. It is the shared problem card
 * (`QcProblemCard`) with capture QC's controls under it. What the
 * chosen problem becomes is `captureOutcomeOf` (`qc-problems.ts`), so
 * the scanner receives only what it understands:
 *
 *   - an image-quality problem, or other, is a rejection for retake with
 *     that reason; on an opening with two images a required radio
 *     fieldset asks which image to retake (`capture:side.*`), and the
 *     line under the actions says that the rejection joins the review's
 *     set (`capture:afterQcLabel`, `capture:afterQc`);
 *   - repeated is an exclusion;
 *   - damaged, out of order and blank are approvals with the problem
 *     noted;
 *   - missing is, on an opening with two images, a missing page, with a
 *     required choice of the page that is missing, verso or recto (the
 *     contract's `left` and `right`), and, on any opening, a request for
 *     openings never captured after this one: how many (empty when not
 *     known), what should be there, and the Details note, required for
 *     a request. Both are offered only when the handover allows them
 *     (`missing.offered`); otherwise the form says why (`missing.why`):
 *     the handover was made under a contract older than 1.9, or a run
 *     has started on the volume.
 *
 * An opening the volume was published with (`published`) stays in it: the
 * problem that excludes one is not offered, and neither is a side
 * already published among the missing ones.
 *
 * The note is required for other and for a request, and optional
 * otherwise, at most `MAX_NOTE_CHARS` characters. Opened on an opening
 * already decided, the form starts from its problem (or, for a
 * rejection made before problems were recorded, its reason), side and
 * note.
 *
 * @version v0.12.0
 */

import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { CAPTURE_QC_SIDES, type CaptureQcSide } from "../../../lib/validation/enums";
import { captureOutcomeOf, isQcProblem, QC_PROBLEMS, type QcProblem } from "../../../lib/qc-problems";
import { MAX_NOTE_CHARS, type ViewerDecision } from "../../../lib/capture/viewer";
import { QcProblemCard, canRecordProblem } from "../../qc/qc-problem-card";

/** A decision the form records, as the viewer commits it. */
export interface ProblemDecision {
  decision: ViewerDecision["decision"];
  reason: ViewerDecision["reason"];
  side: CaptureQcSide | null;
  note: string | null;
  problem: QcProblem;
}

/** A request for openings never captured after this opening. */
export interface ProblemRequest {
  count: number | null;
  expected: string | null;
  note: string;
}

export interface ProblemFormProps {
  /** The opening's sequence number. */
  n: number;
  /** Whether the opening has two images. */
  pair?: boolean;
  /** The sides the volume was published with; the opening keeps them. */
  published?: readonly string[];
  initial?: ViewerDecision | null;
  /** Whether missing pages and requests can be sent for this handover, and why not. */
  missing?: { offered: boolean; why: "contract" | "locked" | null };
  onDecide: (d: ProblemDecision) => void;
  onRequest?: (r: ProblemRequest) => void;
  /** A request made here is waiting to be saved: the button is disabled. */
  requestPending?: boolean;
  onCancel: () => void;
}

const MISSING_SIDES = ["left", "right"] as const;
const NONE: readonly string[] = [];

function initialProblem(d: ViewerDecision | null | undefined): QcProblem | null {
  if (!d) return null;
  if (isQcProblem(d.problem)) return d.problem;
  if (d.decision === "rejected" && d.reason) return d.reason;
  if (d.decision === "missing_page") return "missing";
  return null;
}

export function ProblemForm({ n, pair = false, published = NONE, initial = null, missing, onDecide, onRequest, requestPending = false, onCancel }: ProblemFormProps) {
  const { t } = useTranslation("capture");
  const id = useId();
  const [problem, setProblem] = useState<QcProblem | null>(initialProblem(initial));
  const [note, setNote] = useState(initial?.note ?? "");
  const [side, setSide] = useState<CaptureQcSide | null>(pair ? (initial?.side ?? null) : null);
  const [count, setCount] = useState("");
  const [expected, setExpected] = useState("");
  const outcome = problem ? captureOutcomeOf(problem) : null;
  const trimmed = note.trim();
  const noteOut = trimmed.length > 0 ? trimmed : null;
  const recordable = canRecordProblem(problem, note) && Array.from(trimmed).length <= MAX_NOTE_CHARS;
  const offered = missing?.offered ?? false;
  const problems = published.length > 0 ? QC_PROBLEMS.filter((p) => captureOutcomeOf(p).kind !== "exclude") : QC_PROBLEMS;
  const missable = MISSING_SIDES.filter((s) => !published.includes(s));

  const button = "rounded-md px-4 py-2 font-sans text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-30";
  const primary = `${button} bg-madder text-parchment hover:bg-madder-deep`;
  const secondary = `${button} border border-stone-200 bg-white text-indigo hover:bg-stone-50`;

  const sideFieldset = (sides: readonly CaptureQcSide[], legend: string, label: (s: CaptureQcSide) => string) => (
    <fieldset>
      <legend className="font-sans text-sm font-semibold text-indigo">{legend}</legend>
      <div className="mt-2 flex flex-wrap gap-1">
        {sides.map((s) => {
          const inputId = `${id}-side-${s}`;
          return (
            <div key={s} className={`flex items-center gap-2 rounded-md px-2 py-1.5 ${side === s ? "bg-madder-tint" : ""}`}>
              <input
                id={inputId}
                type="radio"
                name={`${id}-side`}
                value={s}
                checked={side === s}
                onChange={() => setSide(s)}
                required
                className="accent-madder"
              />
              <label htmlFor={inputId} className={`font-sans text-sm font-semibold ${side === s ? "text-madder-deep" : "text-stone-700"}`}>
                {label(s)}
              </label>
            </div>
          );
        })}
      </div>
    </fieldset>
  );

  const cancel = (
    <button type="button" onClick={onCancel} className={secondary}>
      {t("cancel")}
    </button>
  );

  let controls = <div className="flex items-center justify-end gap-2">{cancel}</div>;
  if (outcome?.kind === "reject") {
    const ready = recordable && (!pair || side !== null);
    controls = (
      <>
        {pair ? sideFieldset(CAPTURE_QC_SIDES, t("viewer.reject.side_legend"), (s) => t(`side.${s}`)) : null}
        <div className="flex items-center justify-end gap-2">
          {cancel}
          <button
            type="button"
            disabled={!ready}
            className={primary}
            onClick={() => onDecide({ decision: "rejected", reason: outcome.reason, side: pair ? side : null, note: noteOut, problem: problem! })}
          >
            {t("reject")}
          </button>
        </div>
        <p className="font-sans text-xs text-stone-500">
          <span className="font-semibold">{t("afterQcLabel")}</span> {t("afterQc")}
        </p>
      </>
    );
  } else if (outcome?.kind === "exclude" || outcome?.kind === "approve") {
    const kind = outcome.kind;
    controls = (
      <div className="flex items-center justify-end gap-2">
        {cancel}
        <button
          type="button"
          disabled={!recordable}
          className={primary}
          onClick={() =>
            onDecide({ decision: kind === "exclude" ? "excluded" : "approved", reason: null, side: null, note: noteOut, problem: problem! })
          }
        >
          {kind === "exclude" ? t("exclude") : t("approveNoted")}
        </button>
      </div>
    );
  } else if (outcome?.kind === "missing") {
    const parsedCount = count.trim() === "" ? null : Number(count);
    const countOk = parsedCount === null || (Number.isInteger(parsedCount) && parsedCount >= 1 && parsedCount <= 100);
    const requestReady = offered && onRequest !== undefined && !requestPending && trimmed.length > 0 && countOk;
    controls = !offered ? (
      <>
        <p role="note" className="rounded-md bg-saffron-tint px-3 py-2 font-sans text-xs text-stone-700">
          {t(missing?.why === "locked" ? "missingNotOffered.locked" : "missingNotOffered.contract")}
        </p>
        <div className="flex items-center justify-end gap-2">{cancel}</div>
      </>
    ) : (
      <>
        {pair && missable.length > 0 ? (
          <div className="space-y-2">
            {sideFieldset(missable, t("missingSideLegend"), (s) => t(`missingSide.${s}`))}
            <div className="flex justify-end">
              <button
                type="button"
                disabled={side === null || side === "both" || !missable.includes(side)}
                className={primary}
                onClick={() => onDecide({ decision: "missing_page", reason: null, side, note: noteOut, problem: "missing" })}
              >
                {t("markMissing")}
              </button>
            </div>
          </div>
        ) : (
          <p className="font-sans text-xs text-stone-500">{t(pair ? "missingPublished" : "missingSingle")}</p>
        )}
        <fieldset className="space-y-2 border-t border-stone-200 pt-3">
          <legend className="font-sans text-sm font-semibold text-indigo">{t("requestOpenings")}</legend>
          <p className="font-sans text-xs text-stone-500">{t("requestAfter", { n })}</p>
          <label className="block font-sans text-sm text-indigo">
            {t("requestCount")}
            <input
              type="number"
              min={1}
              max={100}
              value={count}
              onChange={(e) => setCount(e.target.value)}
              className="mt-1 block w-24 rounded-md border border-stone-200 px-2 py-1 text-sm"
            />
            <span className="mt-1 block text-xs text-stone-500">{t("requestCountHint")}</span>
          </label>
          <label className="block font-sans text-sm text-indigo">
            {t("requestExpected")}
            <input
              type="text"
              maxLength={256}
              value={expected}
              onChange={(e) => setExpected(e.target.value)}
              className="mt-1 block w-full rounded-md border border-stone-200 px-2 py-1 text-sm"
            />
          </label>
          <p className="font-sans text-xs text-stone-500">{t("requestNoteHint")}</p>
          <div className="flex items-center justify-end gap-2">
            {cancel}
            <button
              type="button"
              disabled={!requestReady}
              className={primary}
              onClick={() => onRequest?.({ count: parsedCount, expected: expected.trim() || null, note: trimmed })}
            >
              {t("requestSubmit")}
            </button>
          </div>
        </fieldset>
      </>
    );
  }

  return (
    <form aria-label={t("viewer.reject_opening", { n })} className="space-y-4" onSubmit={(e) => e.preventDefault()}>
      <QcProblemCard problems={problems} value={problem} onChange={setProblem} note={note} onNoteChange={setNote}>
        {controls}
      </QcProblemCard>
    </form>
  );
}

// @version v0.12.0
