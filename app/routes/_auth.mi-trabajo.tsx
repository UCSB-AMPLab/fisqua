/**
 * My Work («Mi trabajo»)
 *
 * This route lists the person's own tasks, grouped by what comes next:
 * To do (tasks given to them and tasks sent back to them, a sent-back
 * task with the reviewer's note and name), In progress, and Waiting for
 * review. Each group puts the longest in its state first; each row
 * names the kind of task, the record and its volume and the days in the
 * state, and links to the subject, where the work is done. Done tasks
 * show on request.
 *
 * For someone who may take work (anyone with a standing but a
 * volunteer), one line per project of theirs with tasks in the backlog
 * says how many wait there and links to its Pendientes. A volunteer
 * sees only their own tasks: they are given work, they never take it.
 *
 * The loader lives in `app/lib/work-pages.server.ts`.
 *
 * @version v0.12.0
 */
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import type { Route } from "./+types/_auth.mi-trabajo";
import { pageMeta, heading } from "../lib/page-title";
import type { TaskCardRow } from "../lib/tasks/cards";
import { DaysInState, TaskListRow } from "../components/work/task-list-row";

export function meta(args: Route.MetaArgs) {
  return pageMeta(args, heading("work:mine.title"));
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const { loadMyWork } = await import("../lib/work-pages.server");
  return loadMyWork(request, context as any);
}

function Group({
  title,
  empty,
  cards,
  sentBack,
}: {
  title: string;
  empty: string;
  cards: readonly TaskCardRow[];
  sentBack?: Record<string, { note: string; by: string | null }>;
}) {
  const { t } = useTranslation("work");
  return (
    <section className="mt-6">
      <h2 className="mb-1.5 flex items-center gap-2 font-sans text-11 font-semibold uppercase tracking-[0.1em] text-stone-500">
        {title}
        <span className="font-mono text-xs normal-case tracking-normal">{cards.length}</span>
      </h2>
      {cards.length === 0 ? (
        <p className="rounded-lg border border-stone-200 px-3 py-4 font-sans text-sm text-stone-500">{empty}</p>
      ) : (
        <ul className="rounded-lg border border-stone-200">
          {cards.map((card) => {
            const back = sentBack?.[card.task.id];
            return (
              <TaskListRow
                key={card.task.id}
                card={card}
                below={
                  back ? (
                    <p className="mt-1 rounded-md bg-saffron-tint/40 px-2 py-1 font-sans text-xs text-stone-700">
                      {back.by && <span className="font-semibold">{t("mine.sent_back_by", { name: back.by })} </span>}
                      {back.note}
                    </p>
                  ) : null
                }
                right={<DaysInState days={card.daysInState} />}
              />
            );
          })}
        </ul>
      )}
    </section>
  );
}

export default function MyWorkPage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("work");
  const d = loaderData;
  return (
    <div className="mx-auto max-w-4xl">
      <h1 className="font-serif text-3xl font-semibold text-stone-700">{t("mine.title")}</h1>
      <Group title={t("mine.to_do")} empty={t("mine.nothing_to_do")} cards={d.toDo} sentBack={d.sentBack} />
      <Group title={t("mine.in_progress")} empty={t("mine.nothing_in_progress")} cards={d.inProgress} />
      <Group title={t("mine.waiting")} empty={t("mine.nothing_waiting")} cards={d.waiting} />
      {d.toTake.map((p) => (
        <p key={p.projectId} className="mt-4 font-sans text-sm text-stone-600">
          {t("mine.backlog_line", { count: p.count, project: p.name })}{" "}
          <Link to={`/projects/${p.projectId}/pendientes`} className="font-semibold text-indigo hover:underline">
            {t("mine.open_backlog")}
          </Link>
        </p>
      ))}
      <p className="mt-6">
        <Link to={d.done ? "/mi-trabajo" : "/mi-trabajo?done=1"} className="font-sans text-sm font-semibold text-indigo hover:underline">
          {d.done ? t("mine.hide_done") : t("mine.show_done")}
        </Link>
      </p>
      {d.done && <Group title={t("state.done")} empty={t("board.no_tasks")} cards={d.done} />}
    </div>
  );
}

// @version v0.12.0
