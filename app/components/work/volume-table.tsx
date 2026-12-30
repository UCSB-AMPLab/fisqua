/**
 * Work — the table of volumes
 *
 * This component is the table the volume board and a project's Overview
 * show: one row per volume, with its title and code, the stage each
 * module gives it, and its open tasks, and the pages of the table under
 * it. It changes nothing; every link leads to the screen where the work
 * is done.
 *
 * A cell names the stage, in quiet text where the module holds nothing
 * for the volume, and under it what to warn of. A warning is drawn in
 * saffron, never in madder, which is kept for refusals and deletions; a
 * restricted volume, which is a decision and not a problem, is marked in
 * stone. A stage or a task links to its screen only when the reader may
 * open it.
 *
 * A row shows its first open tasks; "N more" under them shows the
 * others, and says how many there are beyond the ones it lists.
 *
 * @version v0.12.0
 */
import { Link, useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import { Pager } from "../ui/pager";
import { StatePill } from "./state-pill";
import { personName, type TaskCardRow } from "../../lib/tasks/cards";
import { BOARD_COLUMNS, type BoardCell, type BoardColumn, type BoardRow, type BoardWarning, type VolumeBoardPage } from "../../lib/volume-board";

const LINK = "font-semibold text-indigo hover:underline";
const WARNING_CLASSES: Record<BoardWarning, string> = {
  failing: "bg-white text-saffron-deep ring-1 ring-inset ring-saffron",
  overdue: "bg-white text-saffron-deep ring-1 ring-inset ring-saffron",
  changed: "bg-saffron-tint text-saffron-deep",
  restricted: "bg-stone-100 text-stone-600",
};

function Cell({ column, cell }: { column: BoardColumn; cell: BoardCell }) {
  const { t } = useTranslation("volume_board");
  const label = t(`stage.${column}.${cell.stage}`);
  return (
    <td className="px-3 py-3 align-top" data-column={column} data-stage={cell.stage}>
      {cell.href ? (
        <Link to={cell.href} className={LINK}>
          {label}
        </Link>
      ) : (
        <span className={cell.stage === "none" ? "text-stone-500" : "text-stone-700"}>{label}</span>
      )}
      {cell.warnings.length > 0 && (
        <span className="mt-1 flex flex-wrap gap-1">
          {cell.warnings.map((w) => (
            <span key={w} data-warning={w} className={`inline-flex whitespace-nowrap rounded-full px-2 py-px text-xs font-semibold ${WARNING_CLASSES[w]}`}>
              {t(`warning.${column}.${w}`)}
            </span>
          ))}
        </span>
      )}
    </td>
  );
}

/** The open tasks a row shows without being asked. */
const FIRST_TASKS = 3;
const LIST = "flex flex-col gap-1.5";

function TaskLine({ card }: { card: TaskCardRow }) {
  const { t } = useTranslation("work");
  return (
    <li className="flex flex-wrap items-center gap-x-2 gap-y-1">
      {card.href ? (
        <Link to={card.href} className={LINK}>
          {t(card.kindLabelKey)}
        </Link>
      ) : (
        <span className="font-semibold text-stone-700">{t(card.kindLabelKey)}</span>
      )}
      <StatePill state={card.task.state} />
      {card.assignee && <span className="text-13 text-stone-500">{personName(card.assignee)}</span>}
    </li>
  );
}

function Tasks({ row }: { row: BoardRow }) {
  const { t } = useTranslation("volume_board");
  if (row.tasks.length === 0 && row.moreTasks === 0) return <span className="text-stone-500">{t("no_tasks")}</span>;
  const lines = (cards: TaskCardRow[]) => cards.map((c) => <TaskLine key={c.task.id} card={c} />);
  const rest = row.tasks.slice(FIRST_TASKS);
  return (
    <>
      <ul className={LIST}>{lines(row.tasks.slice(0, FIRST_TASKS))}</ul>
      {rest.length + row.moreTasks > 0 && (
        <details className="mt-1.5">
          <summary className={`cursor-pointer text-13 ${LINK}`}>{t("more_tasks", { count: rest.length + row.moreTasks })}</summary>
          <ul className={`mt-1.5 ${LIST}`}>{lines(rest)}</ul>
          {row.moreTasks > 0 && <p className="mt-1.5 text-13 text-stone-500">{t("unlisted_tasks", { count: row.moreTasks })}</p>}
        </details>
      )}
    </>
  );
}

export function VolumeTable({ board, empty }: { board: VolumeBoardPage; empty: string }) {
  const { t } = useTranslation("volume_board");
  const { search } = useLocation();
  const pageHref = (page: number) => {
    const next = new URLSearchParams(search);
    next.set("page", String(page));
    return `?${next}`;
  };
  if (board.rows.length === 0) {
    return <p className="rounded-lg border border-stone-200 px-4 py-8 text-center font-sans text-sm text-stone-500">{empty}</p>;
  }
  return (
    <>
      <div className="overflow-x-auto rounded-lg border border-stone-200">
        <table className="w-full min-w-[56rem] text-left font-sans text-sm">
          <thead>
            <tr className="border-b border-stone-200 bg-stone-50 text-xs font-semibold text-stone-600">
              <th scope="col" className="px-3 py-3">{t("column.volume")}</th>
              {BOARD_COLUMNS.map((c) => (
                <th key={c} scope="col" className="px-3 py-3">
                  {t(`column.${c}`)}
                </th>
              ))}
              <th scope="col" className="w-48 px-3 py-3">{t("column.tasks")}</th>
            </tr>
          </thead>
          <tbody>
            {board.rows.map((row) => (
              <tr key={row.id} className="border-b border-stone-200 last:border-b-0">
                <th scope="row" className="max-w-xs px-3 py-3 align-top font-normal">
                  {row.href ? (
                    <Link to={row.href} className="font-serif text-15 font-semibold text-indigo hover:underline">
                      {row.title}
                    </Link>
                  ) : (
                    <span className="font-serif text-15 font-semibold text-stone-700">{row.title}</span>
                  )}
                  <span className="mt-0.5 block break-all font-mono text-11 text-stone-500">{row.code}</span>
                </th>
                {BOARD_COLUMNS.map((c) => (
                  <Cell key={c} column={c} cell={row.cells[c]} />
                ))}
                <td className="px-3 py-3 align-top">
                  <Tasks row={row} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager page={board.page} pageSize={board.pageSize} total={board.total} makeHref={pageHref} />
    </>
  );
}

// @version v0.12.0
