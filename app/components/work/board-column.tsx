/**
 * Work — one column of the work board
 *
 * This component is one column of the work board: its heading names a
 * state (or the closed tasks) with the number of tasks in it, and its
 * cards follow, the longest in the state first. A column holds at most
 * the cards the board read for it; the rest are counted under them
 * ("12 more"). An empty column says so.
 *
 * @version v0.12.0
 */
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TaskCardRow } from "../../lib/tasks/cards";
import { TaskCard } from "./task-card";

export function BoardColumn({
  title,
  count,
  cards,
  showWorkspace,
}: {
  title: ReactNode;
  count: number;
  cards: readonly TaskCardRow[];
  showWorkspace?: boolean;
}) {
  const { t } = useTranslation("work");
  return (
    <section className="flex w-64 flex-none flex-col rounded-lg bg-stone-50 p-2">
      <h2 className="mb-2 flex items-center justify-between px-1 font-sans text-sm font-semibold text-stone-700">
        {title}
        <span className="font-mono text-xs text-stone-500">{count}</span>
      </h2>
      {cards.length === 0 ? (
        <p className="px-1 font-sans text-sm text-stone-500">{t("board.no_tasks")}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {cards.map((c) => (
            <TaskCard key={c.task.id} card={c} showWorkspace={showWorkspace} />
          ))}
        </ul>
      )}
      {count > cards.length && <p className="mt-2 px-1 font-mono text-xs text-stone-500">{t("board.more", { count: count - cards.length })}</p>}
    </section>
  );
}

// @version v0.12.0
