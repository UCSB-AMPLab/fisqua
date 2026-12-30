/**
 * QC Problem Card
 *
 * This component is the one card on which a person says what is wrong
 * with an image, in capture QC and in the splitting screen's page flags
 * (`app/lib/qc-problems.ts` holds the vocabulary). It asks "What's wrong
 * with this image?" and offers the problems as a radio group in two
 * labelled groups, image quality and sequence or content, with other at
 * the end, then a Details note, required (`aria-required`) only for
 * other. What the card leads to differs by place, so the caller gives
 * the rest of the form as children: capture QC its decision controls and
 * actions, a page flag its own. `problems` limits the choices to those
 * the place can store; a group with none of them is left out.
 * `noteRequiredFor` says where the note is required, when a place needs
 * more than other (a page flag stored as `other`).
 *
 * `compact` draws the card for the page-flag dialog: tighter spacing
 * and the problems as chips in rows rather than one per line.
 *
 * Labels are the capture namespace's shared rows (`capture:title`,
 * `capture:grpImage`, `capture:grpSequence`, `capture:<problem>`,
 * `capture:details`).
 *
 * @version v0.12.0
 */

import { useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  IMAGE_PROBLEMS,
  SEQUENCE_PROBLEMS,
  noteRequired,
  problemLabelKey,
  QC_PROBLEMS,
  type QcProblem,
} from "../../lib/qc-problems";
import { MAX_NOTE_CHARS } from "../../lib/capture/viewer";

export interface QcProblemCardProps {
  value: QcProblem | null;
  onChange: (problem: QcProblem) => void;
  note: string;
  onNoteChange: (note: string) => void;
  /** The problems this place can record; all of them when absent. */
  problems?: readonly QcProblem[];
  /** Whether the note is required for a problem; `noteRequired` (other only) when absent. */
  noteRequiredFor?: (problem: QcProblem | null) => boolean;
  compact?: boolean;
  /** The heading's level, so the card fits the page it sits in. */
  headingLevel?: 2 | 3;
  children?: ReactNode;
}

export function QcProblemCard({
  value,
  onChange,
  note,
  onNoteChange,
  problems = QC_PROBLEMS,
  noteRequiredFor = noteRequired,
  compact = false,
  headingLevel = 3,
  children,
}: QcProblemCardProps) {
  const { t } = useTranslation("capture");
  const id = useId();
  const allowed = new Set(problems);
  const groups: Array<{ key: "grpImage" | "grpSequence" | null; items: QcProblem[] }> = [
    { key: "grpImage", items: IMAGE_PROBLEMS.filter((p) => allowed.has(p)) },
    { key: "grpSequence", items: SEQUENCE_PROBLEMS.filter((p) => allowed.has(p)) },
    { key: null, items: allowed.has("other") ? ["other"] : [] },
  ];
  const required = noteRequiredFor(value);
  const Heading = headingLevel === 2 ? "h2" : "h3";
  const noteId = `${id}-note`;

  return (
    <div className={compact ? "space-y-3" : "space-y-4"}>
      <Heading className="font-sans text-sm font-semibold text-indigo">{t("title")}</Heading>
      {groups
        .filter((g) => g.items.length > 0)
        .map((g) => (
          <fieldset key={g.key ?? "other"}>
            {g.key ? (
              <legend className="font-sans text-xs font-semibold uppercase tracking-wide text-stone-500">{t(g.key)}</legend>
            ) : (
              <legend className="sr-only">{t("other")}</legend>
            )}
            <div className={`mt-1 flex flex-wrap ${compact ? "gap-1" : "gap-1.5"}`}>
              {g.items.map((p) => {
                const inputId = `${id}-${p}`;
                const chosen = value === p;
                return (
                  <div key={p}>
                    <input
                      id={inputId}
                      type="radio"
                      name={`${id}-problem`}
                      value={p}
                      checked={chosen}
                      onChange={() => onChange(p)}
                      className="peer sr-only"
                    />
                    <label
                      htmlFor={inputId}
                      className={`inline-block cursor-pointer rounded-full border px-3 py-1 font-sans text-sm peer-focus-visible:ring-2 peer-focus-visible:ring-indigo ${
                        chosen
                          ? "border-madder bg-madder-tint font-semibold text-madder-deep"
                          : "border-stone-200 bg-white text-stone-700 hover:bg-stone-50"
                      }`}
                    >
                      {t(problemLabelKey(p))}
                    </label>
                  </div>
                );
              })}
            </div>
          </fieldset>
        ))}
      <div>
        <label htmlFor={noteId} className="font-sans text-sm font-medium text-indigo">
          {t("details")}
        </label>
        <textarea
          id={noteId}
          rows={compact ? 2 : 3}
          value={note}
          maxLength={MAX_NOTE_CHARS}
          onChange={(e) => onNoteChange(e.target.value)}
          aria-required={required ? "true" : undefined}
          className={`mt-1 w-full rounded-md border bg-white px-3 py-2 font-sans text-sm focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo ${
            required ? "border-madder ring-1 ring-madder" : "border-stone-200"
          }`}
        />
      </div>
      {children}
    </div>
  );
}

/** Whether a card's choice can be recorded: a problem chosen, and a note where it is required. */
export function canRecordProblem(
  problem: QcProblem | null,
  note: string,
  required: (problem: QcProblem | null) => boolean = noteRequired,
): boolean {
  return problem !== null && (!required(problem) || note.trim().length > 0);
}

// @version v0.12.0
