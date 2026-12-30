/**
 * Work — one task as a row of a list
 *
 * This component shows one task (`TaskCardRow`) as a row of the common
 * home's lists: a project's Pendientes, To review and My work. The left
 * side names the kind of task in small capitals, the record in Spectral
 * (a volume's name; an entry's title, else its type and first page) and,
 * under it, the volume's name with its code in JetBrains Mono. The right
 * side holds what the page puts there: the people, the days in the
 * current state, a button.
 *
 * A row may carry a checkbox for a selection. The days in the current
 * state read "Today" for a task that entered it less than a day ago.
 *
 * A capture QC review carries its own lines under the record
 * (`CaptureLines`): the advice to keep the volume at hand, on its own
 * line, on a first review whose set is not sent, then which review it
 * is and how many of its openings are decided.
 *
 * `recordText`, `CaptureLines` and `DaysInState` are shared with the
 * board's cards.
 *
 * @version v0.12.0
 */
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { TaskCardRow } from "../../lib/tasks/cards";

/** The record's label as a card shows it; for a record the reader cannot open, that. */
export function recordText(t: TFunction, card: Pick<TaskCardRow, "record">): string {
  const r = card.record;
  if (r.hidden) {
    const unnamed = t("history:unknownRecord");
    return unnamed.charAt(0).toUpperCase() + unnamed.slice(1);
  }
  if (r.label) return r.label;
  if (r.page !== null) {
    return r.type
      ? t("work:card.entry", { type: t(`viewer:outline.type.${r.type}`), page: r.page })
      : t("work:card.entry_untyped", { page: r.page });
  }
  return "";
}

export function DaysInState({ days }: { days: number }) {
  const { t } = useTranslation("work");
  return (
    <span className="font-mono text-xs tabular-nums text-stone-500">
      {days < 1 ? t("card.today") : t("card.days_in_state", { count: days })}
    </span>
  );
}

/**
 * A capture QC review's lines under the title: the advice to keep the
 * volume at hand on a first review whose set is not sent, on its own
 * line, then which review it is and how many of its openings are
 * decided. Nothing for any other kind.
 */
export function CaptureLines({ card }: { card: Pick<TaskCardRow, "capture" | "adviceLine"> }) {
  const { t } = useTranslation("capture");
  if (!card.capture) return null;
  const c = card.capture;
  return (
    <>
      {card.adviceLine && <span className="font-sans text-xs leading-snug text-saffron-deep">{t("advice")}</span>}
      <span className="text-xs text-stone-500">
        {c.pass === "first" ? t("firstPass") : t("retakePass")}
        {" · "}
        {c.pass === "first" ? t("queue.decided", { decided: c.decided, total: c.total }) : t("retakeDecided", { decided: c.decided, total: c.total })}
      </span>
    </>
  );
}

export function VolumeLine({ card }: { card: Pick<TaskCardRow, "volumeName" | "volumeCode"> }) {
  if (!card.volumeName && !card.volumeCode) return null;
  return (
    <span className="text-xs text-stone-500">
      {card.volumeName}
      {card.volumeName && card.volumeCode ? " · " : null}
      {card.volumeCode && <span className="font-mono">{card.volumeCode}</span>}
    </span>
  );
}

export function TaskListRow({
  card,
  right,
  below,
  selected,
  onSelect,
}: {
  card: TaskCardRow;
  right?: ReactNode;
  /** A line under the record, such as a send-back note. */
  below?: ReactNode;
  selected?: boolean;
  onSelect?: (checked: boolean) => void;
}) {
  const { t } = useTranslation(["work", "viewer", "history"]);
  const label = recordText(t, card);
  return (
    <li className="flex min-h-[52px] items-center justify-between gap-3 border-b border-stone-100 px-3 py-2 last:border-b-0">
      <div className="flex min-w-0 items-center gap-3">
        {onSelect && (
          <input
            type="checkbox"
            className="h-4 w-4 rounded border-stone-300 text-indigo focus:ring-indigo"
            checked={!!selected}
            onChange={(e) => onSelect(e.target.checked)}
            aria-label={t("work:backlog.select_row", { label })}
          />
        )}
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="font-sans text-[10px] font-semibold uppercase tracking-[0.06em] text-stone-600">{t(card.kindLabelKey)}</span>
          {card.href ? (
            <a href={card.href} className="truncate font-serif text-[15px] leading-snug text-indigo hover:underline">
              {label}
            </a>
          ) : (
            <span className="truncate font-serif text-[15px] leading-snug text-indigo">{label}</span>
          )}
          <CaptureLines card={card} />
          <VolumeLine card={card} />
          {below}
        </div>
      </div>
      {right && <div className="flex flex-none flex-col items-end gap-0.5 text-right">{right}</div>}
    </li>
  );
}

// @version v0.12.0
