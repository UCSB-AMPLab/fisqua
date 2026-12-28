/**
 * A Project's Backlog («Pendientes»)
 *
 * This route is the project's tab for the work nobody has been given
 * yet. It lists the project's backlog tasks, the longest waiting first,
 * each as a row with its kind, record and volume,
 * and lets whoever may assign the project's work (its Lead, a workspace
 * admin, the cataloguing area's admin) give one row or a selection of
 * rows to a person, optionally naming a reviewer from the Reviewer
 * standing and the project's Leads. A selection is sent in parts the
 * server takes, one after the other, and the counts are added up. "New task" opens the dialog that
 * files tasks, and can assign them, for a volume or for entries of one
 * (`NewTaskDialog`); with `?promote=<volume id>` it is open from the
 * start, on description creation from that volume. They also see the project's tasks that wait for
 * review, the longest waiting first, each with who reviews it and
 * "Change reviewer" (`ChangeReviewer`). Under the lists, one line counts the project's other
 * open tasks and links to the work board, where they are.
 *
 * A member of the project who may take work (anyone with a standing but
 * a volunteer) sees the same list with "Take" on each row, which gives
 * the task to them. Anyone else gets 403. The loader and the action live in
 * `app/lib/work-pages.server.ts`; every task is filed and given through
 * the envelope.
 *
 * @version v0.12.0
 */
import { useEffect, useRef, useState } from "react";
import { Link, useFetcher, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import type { Route } from "./+types/_auth.projects.$id.pendientes";
import { pageMeta, heading } from "../lib/page-title";
import { accessRefusalKey } from "../lib/access-refusal";
import { TaskListRow, DaysInState } from "../components/work/task-list-row";
import { NewTaskDialog, type FiledResult } from "../components/work/new-task-dialog";
import { PeoplePicker } from "../components/work/people-picker";
import { ChangeReviewer } from "../components/work/change-reviewer";
import { ReviewerLine } from "../components/work/task-card";
import { inParts, peopleFor } from "../lib/tasks/cards";

export function meta(args: Route.MetaArgs) {
  return pageMeta(args, heading("project:tab.backlog"));
}

export async function loader({ request, context, params }: Route.LoaderArgs) {
  const { loadPendientes } = await import("../lib/work-pages.server");
  return loadPendientes(request, context as any, params.id);
}

export async function action({ request, context, params }: Route.ActionArgs) {
  const { pendientesAction } = await import("../lib/work-pages.server");
  return pendientesAction(request, context as any, params.id);
}

type AssignResult = { ok: boolean; assigned: number; skipped: number; reason?: string };

export default function PendientesPage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation(["work", "common"]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [assigning, setAssigning] = useState(false);
  const [assigneeId, setAssigneeId] = useState("");
  const [reviewerId, setReviewerId] = useState("");
  // "Make a task" on Create descriptions names the volume to create descriptions from.
  const [params, setParams] = useSearchParams();
  const promote = params.get("promote");
  const [dialog, setDialog] = useState(promote !== null && loaderData.kind === "page" && loaderData.mayAssign);
  const closeDialog = () => {
    setDialog(false);
    if (promote === null) return;
    const rest = new URLSearchParams(params);
    rest.delete("promote");
    setParams(rest, { replace: true });
  };
  const [notice, setNotice] = useState<string | null>(null);
  const assign = useFetcher<AssignResult>();
  const take = useFetcher<{ ok: boolean; reason?: string }>();

  const data = loaderData.kind === "page" ? loaderData : null;

  // A selection goes in parts the server takes (`REQUEST_PART`), one
  // after the other; the counts are added up across them.
  const queue = useRef<string[][]>([]);
  const total = useRef({ assigned: 0, skipped: 0 });
  const assignForm = (ids: readonly string[]) => {
    const form = new FormData();
    form.set("_action", "assign");
    for (const id of ids) form.append("taskId", id);
    form.set("assigneeId", assigneeId);
    if (reviewerId) form.set("reviewerId", reviewerId);
    return form;
  };
  useEffect(() => {
    if (assign.state !== "idle" || !assign.data) return;
    const d = assign.data;
    total.current = { assigned: total.current.assigned + (d.assigned ?? 0), skipped: total.current.skipped + (d.skipped ?? 0) };
    const next = queue.current.shift();
    if (d.ok && next) {
      assign.submit(assignForm(next), { method: "post" });
      return;
    }
    queue.current = [];
    const { assigned, skipped } = total.current;
    setNotice(
      d.ok
        ? [t("result.assigned", { count: assigned }), skipped > 0 ? t("result.skipped", { count: skipped }) : ""].filter(Boolean).join(" ")
        : d.reason === "not_for_volunteers"
          ? t("result.not_for_volunteers")
          : t(accessRefusalKey(d.reason) ?? "result.failed"),
    );
    if (d.ok) {
      setSelected(new Set());
      setAssigning(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assign.state, assign.data, t]);

  useEffect(() => {
    if (take.state === "idle" && take.data && !take.data.ok) setNotice(t(accessRefusalKey(take.data.reason) ?? "result.failed"));
  }, [take.state, take.data, t]);

  if (!data) return null;

  const filedNotice = (r: FiledResult) => {
    closeDialog();
    setNotice(
      r.ok
        ? [t("result.filed", { count: r.filed }), r.skipped > 0 ? t("result.skipped", { count: r.skipped }) : ""].filter(Boolean).join(" ")
        : r.reason === "not_for_volunteers"
          ? t("result.not_for_volunteers")
          : t(accessRefusalKey(r.reason) ?? "result.failed"),
    );
  };

  // Only people who can do, or review, every task selected are offered, and one chosen before the selection grew is let go.
  const chosen = data.backlog.filter((c) => selected.has(c.task.id));
  const kinds = chosen.map((c) => c.task.kind);
  const assignees = peopleFor(data.assignees, kinds, data.openTo);
  // Work on shared records goes to the federation's stewards when it is submitted, whoever is named.
  const toStewards = chosen.length > 0 && chosen.every((c) => c.reviewer === "pool");
  const reviewers = toStewards ? [] : peopleFor(data.reviewers, kinds, data.reviewersOf).filter((p) => p.id !== assigneeId);
  if (assigneeId && !assignees.some((p) => p.id === assigneeId)) setAssigneeId("");
  if (reviewerId && !reviewers.some((p) => p.id === reviewerId)) setReviewerId("");

  const submitAssign = () => {
    total.current = { assigned: 0, skipped: 0 };
    const parts = inParts([...selected]);
    queue.current = parts.slice(1);
    assign.submit(assignForm(parts[0] ?? []), { method: "post" });
  };

  const openFor = (ids: string[]) => {
    setSelected(new Set(ids));
    setAssigning(true);
  };

  const allIds = data.backlog.map((c) => c.task.id);
  const allSelected = allIds.length > 0 && selected.size === allIds.length;

  return (
    <div>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="font-sans text-sm font-semibold text-stone-700">
          {t("backlog.title")}
          <span className="ml-1.5 font-mono text-xs text-stone-500">{data.backlogTotal}</span>
        </h2>
        {data.mayAssign && (
          <button
            type="button"
            onClick={() => setDialog(true)}
            className="inline-flex h-8 items-center rounded-md bg-indigo px-3 font-sans text-sm font-semibold text-parchment hover:bg-indigo-deep"
          >
            {t("new.title")}
          </button>
        )}
      </div>

      {notice && (
        <p role="status" className="mb-2 font-sans text-sm text-stone-700">
          {notice}
        </p>
      )}

      {selected.size > 0 && (
        <div className="mb-2 rounded-md border border-stone-200 bg-stone-50 px-3 py-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-xs text-stone-600">{t("backlog.selected", { count: selected.size })}</span>
            {!assigning && (
              <button
                type="button"
                onClick={() => setAssigning(true)}
                className="inline-flex h-8 items-center rounded-md bg-indigo px-3 font-sans text-sm font-semibold text-parchment hover:bg-indigo-deep"
              >
                {t("action.assign")}
              </button>
            )}
          </div>
          {assigning && (
            <div className="mt-1">
              <PeoplePicker
                name="bulk-assignee"
                legend={t("new.assign_to")}
                noneLabel={t("new.leave_in_backlog")}
                people={assignees}
                value={assigneeId}
                onChange={setAssigneeId}
              />
              {toStewards ? (
                <p className="mt-3 font-sans text-sm text-stone-700">{t("card.reviewer_pool")}</p>
              ) : (
                <PeoplePicker
                  name="bulk-reviewer"
                  legend={t("new.reviewer")}
                  noneLabel={t("new.no_reviewer")}
                  people={reviewers}
                  value={reviewerId}
                  onChange={setReviewerId}
                  showLead
                  note={data.reviewers.some((p) => p.standing === "reviewer") ? null : t("new.no_reviewer_standing")}
                />
              )}
              <div className="mt-3 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setAssigning(false)}
                  className="inline-flex h-8 items-center rounded-md border border-stone-300 bg-white px-3 font-sans text-sm font-semibold text-stone-700 hover:bg-stone-50"
                >
                  {t("common:button.cancel")}
                </button>
                <button
                  type="button"
                  disabled={!assigneeId || assign.state !== "idle"}
                  onClick={submitAssign}
                  className="inline-flex h-8 items-center rounded-md bg-indigo px-3 font-sans text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:opacity-30"
                >
                  {t("backlog.assign_selected", { count: selected.size })}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {data.backlog.length === 0 ? (
        <p className="rounded-lg border border-stone-200 px-3 py-4 font-sans text-sm text-stone-500">{t("backlog.empty")}</p>
      ) : (
        <div className="rounded-lg border border-stone-200">
          {data.mayAssign && (
          <label className="flex items-center gap-3 border-b border-stone-100 px-3 py-1.5 font-sans text-xs text-stone-500">
            <input
              type="checkbox"
              checked={allSelected}
              onChange={(e) => setSelected(e.target.checked ? new Set(allIds) : new Set())}
              className="h-4 w-4 rounded border-stone-300 text-indigo focus:ring-indigo"
            />
            {t("backlog.select_all")}
          </label>
          )}
          <ul>
            {data.backlog.map((card) => (
              <TaskListRow
                key={card.task.id}
                card={card}
                selected={selected.has(card.task.id)}
                onSelect={!data.mayAssign ? undefined : (checked) => {
                  const next = new Set(selected);
                  if (checked) next.add(card.task.id);
                  else next.delete(card.task.id);
                  setSelected(next);
                }}
                right={
                  <div className="flex items-center gap-3">
                    <DaysInState days={card.daysInState} />
                    {data.mayAssign ? (
                      <button
                        type="button"
                        onClick={() => openFor([card.task.id])}
                        className="inline-flex h-8 items-center rounded-md border border-stone-300 bg-white px-3 font-sans text-sm font-semibold text-stone-700 hover:bg-stone-50"
                      >
                        {t("action.assign")}
                      </button>
                    ) : (
                      <take.Form method="post">
                        <input type="hidden" name="_action" value="take" />
                        <input type="hidden" name="taskId" value={card.task.id} />
                        <button
                          type="submit"
                          disabled={take.state !== "idle"}
                          className="inline-flex h-8 items-center rounded-md bg-indigo px-3 font-sans text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:opacity-30"
                        >
                          {t("action.take")}
                        </button>
                      </take.Form>
                    )}
                  </div>
                }
              />
            ))}
          </ul>
        </div>
      )}

      {data.waiting.length > 0 && (
        <>
          <h2 className="mb-2 mt-6 font-sans text-sm font-semibold text-stone-700">
            {t("mine.waiting")}
            <span className="ml-1.5 font-mono text-xs text-stone-500">{data.waiting.length}</span>
          </h2>
          <ul className="rounded-lg border border-stone-200">
            {data.waiting.map((card) => (
              <TaskListRow
                key={card.task.id}
                card={card}
                right={<DaysInState days={card.daysInState} />}
                below={
                  data.reviewerChanges[card.task.id] ? (
                    <ChangeReviewer change={data.reviewerChanges[card.task.id]} showReviewer className="mt-1" />
                  ) : (
                    <ReviewerLine card={card} />
                  )
                }
              />
            ))}
          </ul>
        </>
      )}

      {data.onBoard > 0 && (
        <p className="mt-2.5 font-sans text-sm text-stone-600">
          {t("backlog.board_line", { count: data.onBoard })}{" "}
          <Link to={`/tablero?project=${data.project.id}`} className="font-semibold text-indigo hover:underline">
            {t("backlog.open_board")}
          </Link>
        </p>
      )}

      {dialog && (
        <NewTaskDialog
          projectName={data.project.name}
          volumes={data.volumes}
          assignees={data.assignees}
          reviewers={data.reviewers}
          promote={promote}
          onClose={closeDialog}
          onDone={filedNotice}
        />
      )}
    </div>
  );
}

// @version v0.12.0
