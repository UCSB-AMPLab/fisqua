/**
 * Work — one task as a card of the work board
 *
 * This component shows one task (`TaskCardRow`) as a card in a column
 * of the work board: the kind of task in small capitals, the record in
 * Spectral (linked to its subject, on the task's own workspace), the
 * volume's code in JetBrains Mono, who does it ("Not assigned" when no
 * one does), who reviews it ("Review:" and the name; the federation's
 * stewards; "No reviewer named"), and the days it has spent in its
 * current state. A capture QC review adds, under the record, the advice
 * to keep the volume at hand (a first review whose set is not sent) and
 * which review it is with its openings decided (`CaptureLines`). With
 * `showWorkspace`, the workspace it belongs to
 * heads the card, for a board that spans several.
 *
 * @version v0.12.0
 */
import { useTranslation } from "react-i18next";
import { personName, type TaskCardRow } from "../../lib/tasks/cards";
import { CaptureLines, DaysInState, recordText } from "./task-list-row";

export function ReviewerLine({ card }: { card: Pick<TaskCardRow, "reviewer"> }) {
  const { t } = useTranslation("work");
  if (card.reviewer === null) return <span className="text-xs text-stone-500">{t("card.no_reviewer")}</span>;
  if (card.reviewer === "pool") return <span className="text-xs text-stone-500">{t("card.reviewer_pool")}</span>;
  return (
    <span className="text-xs text-stone-500">
      {t("card.review_by")} <span className="text-stone-700">{personName(card.reviewer)}</span>
    </span>
  );
}

export function TaskCard({ card, showWorkspace }: { card: TaskCardRow; showWorkspace?: boolean }) {
  const { t } = useTranslation(["work", "viewer", "history"]);
  const label = recordText(t, card);
  return (
    <li className="flex flex-col gap-1 rounded-md border border-stone-200 bg-white px-3 py-2.5">
      {showWorkspace && <span className="font-sans text-[11px] text-stone-500">{card.workspace.name}</span>}
      <span className="font-sans text-[10px] font-semibold uppercase tracking-[0.06em] text-stone-600">{t(card.kindLabelKey)}</span>
      {card.href ? (
        <a href={card.href} className="font-serif text-[15px] leading-snug text-indigo hover:underline">
          {label}
        </a>
      ) : (
        <span className="font-serif text-[15px] leading-snug text-indigo">{label}</span>
      )}
      <CaptureLines card={card} />
      {card.volumeCode && <span className="font-mono text-xs text-stone-500">{card.volumeCode}</span>}
      <span className="font-sans text-[13px] font-semibold text-stone-800">
        {card.assignee ? personName(card.assignee) : <span className="font-normal text-stone-500">{t("work:card.not_assigned")}</span>}
      </span>
      <ReviewerLine card={card} />
      <DaysInState days={card.daysInState} />
    </li>
  );
}

// @version v0.12.0
