/**
 * The Work Board («Tablero de trabajo»)
 *
 * This route shows the tasks a person can see, across every workspace
 * they reach with the work system on, as cards in five columns, one per
 * open state: Backlog, Assigned, In progress, In review, Sent back. A
 * switch adds the done and withdrawn tasks, most recently closed first.
 * Filters narrow the board by project, kind of task and doer, and, for
 * someone who reaches more than one workspace, by workspace. A card
 * opens its subject on its own workspace's address.
 *
 * Who sees what: the tasks of the projects a person belongs to and the
 * tasks they do or review; every task of a workspace for its admins and
 * the cataloguing area's admin; in a workspace reached through a
 * federation grant, what the grant reaches. Volunteers never see the
 * board (403). The loader lives in `app/lib/work-pages.server.ts`.
 *
 * @version v0.12.0
 */
import { Form, useSubmit } from "react-router";
import { useTranslation } from "react-i18next";
import type { Route } from "./+types/_auth.tablero";
import { pageMeta, heading } from "../lib/page-title";
import { BoardColumn } from "../components/work/board-column";
import { StatePill } from "../components/work/state-pill";

export function meta(args: Route.MetaArgs) {
  return pageMeta(args, heading("work:board.title"));
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const { loadBoard } = await import("../lib/work-pages.server");
  return loadBoard(request, context as any);
}

const selectClass =
  "rounded-md border border-stone-300 bg-white py-1 pl-2 pr-7 font-sans text-sm text-stone-800 focus:border-indigo focus:ring-indigo";

export default function BoardPage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation(["work", "common"]);
  const submit = useSubmit();
  const d = loaderData;
  const many = d.workspaces !== null;
  const closedTitle = (
    <span className="flex gap-1">
      <StatePill state="done" />
      <StatePill state="withdrawn" />
    </span>
  );

  const filter = (name: string, label: string, value: string, all: string, options: Array<{ value: string; label: string }>) => (
    <label className="flex items-center gap-1.5 font-sans text-sm text-stone-600">
      {label}
      <select name={name} defaultValue={value} className={selectClass} onChange={(e) => submit(e.currentTarget.form)}>
        <option value="">{all}</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <div className="mx-auto max-w-[96rem]">
      <h1 className="font-serif text-3xl font-semibold text-stone-700">{t("board.title")}</h1>
      <Form method="get" className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
        {many &&
          filter(
            "workspace",
            t("board.filter_workspace"),
            d.filter.workspace,
            t("board.all_workspaces"),
            d.workspaces!.map((w) => ({ value: w.id, label: w.name })),
          )}
        {filter(
          "project",
          t("board.filter_project"),
          d.filter.project,
          t("board.all"),
          d.options.projects.map((p) => ({ value: p.id, label: p.name })),
        )}
        {filter(
          "kind",
          t("board.filter_kind"),
          d.filter.kind,
          t("board.all"),
          d.kinds.map((k) => ({ value: k.kind, label: t(k.labelKey) })),
        )}
        {filter(
          "person",
          t("board.filter_person"),
          d.filter.person,
          t("board.anyone"),
          d.options.people.map((p) => ({ value: p.id, label: p.name })),
        )}
        <label className="ml-auto flex items-center gap-2 font-sans text-sm text-stone-700">
          <input
            type="checkbox"
            name="closed"
            value="1"
            defaultChecked={d.filter.closed}
            onChange={(e) => submit(e.currentTarget.form)}
            className="h-4 w-4 rounded border-stone-300 text-indigo focus:ring-indigo"
          />
          {t("board.show_closed")}
        </label>
      </Form>
      <div className="mt-4 flex gap-3 overflow-x-auto pb-4">
        {d.columns.map((c) => (
          <BoardColumn key={c.state} title={<StatePill state={c.state} />} count={c.count} cards={c.cards} showWorkspace={many} />
        ))}
        {d.closed && (
          <BoardColumn
            title={closedTitle}
            count={d.closed.count}
            cards={d.closed.cards}
            showWorkspace={many}
          />
        )}
      </div>
    </div>
  );
}

// @version v0.12.0
