/**
 * Split task bar — the task on the split page
 *
 * This module deals with what the split page shows when it is a split
 * task's page (`?task=`). `SplitTaskBar` sits at the top of the page: the
 * kind, the task's state, who holds it, who reviews it, and the notes the
 * moves carried; for whoever may, it offers Take, and Release as one
 * quiet button in the bar that asks for the note only once it is chosen,
 * so the work stays at the top of the page. `SplitTaskActions` takes the place of the split form when the
 * page is read-only for a reviewer: Approve, which applies the doer's
 * split, and Send back with a note. `splitTaskMode` builds the
 * workbench's `task` from the loader's task: the holder answers, a
 * reviewer reviews, anyone else reads. Every move is posted to the split
 * page's own action as a `task_*` intent.
 *
 * @version v0.12.0
 */

import { useState } from "react";
import { useFetcher } from "react-router";
import { useTranslation } from "react-i18next";
import type { SplitTaskView } from "../../lib/tasks/authority-task-page.server";
import { accessRefusalKey } from "../../lib/access-refusal";
import { ChangeReviewer } from "./change-reviewer";
import type { SplitTaskMode } from "../admin/split-workbench";

type MoveResult = { ok: boolean; taskRefusal?: string };

const buttonPrimary =
  "inline-flex h-10 items-center rounded-lg bg-indigo px-4 font-sans text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-30";
const buttonQuiet =
  "inline-flex h-10 items-center rounded-lg border border-stone-300 bg-white px-4 font-sans text-sm font-semibold text-indigo hover:border-stone-400 hover:bg-stone-50 disabled:cursor-not-allowed disabled:opacity-30";
const field = "mt-1 w-full rounded-md border border-stone-300 px-3 py-2 font-sans text-13 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo";

function Refused({ result }: { result: MoveResult | undefined }) {
  const { t } = useTranslation(["decisions", "queries", "authorities"]);
  if (!result || result.ok) return null;
  const own = ["already_merged", "record_changed", "not_allowed"];
  const known = ["note_required", "invalid_result", "changed", "steward_required"];
  const r = result.taskRefusal ?? "";
  if (r === "no_code_prefix") return <p className="mt-2 font-sans text-13 text-stone-800">{t("authorities:noCodePrefix")}</p>;
  return <p className="mt-2 font-sans text-13 text-stone-800">{own.includes(r) ? t(`decisions:pairTask.refused_${r}`) : t(accessRefusalKey(r) ?? (known.includes(r) ? `queries:error_${r}` : "queries:error_failed"))}</p>;
}

export function SplitTaskBar({ task }: { task: SplitTaskView }) {
  const { t } = useTranslation(["work", "queries", "decisions", "common"]);
  const move = useFetcher<MoveResult>();
  const [note, setNote] = useState("");
  const [releasing, setReleasing] = useState(false);
  const post = (action: string, fields: Record<string, string> = {}) =>
    move.submit({ _action: action, taskId: task.id, writeId: task.writeId, ...fields }, { method: "post" });
  return (
    <div className="mt-6 rounded-lg bg-indigo-wash px-4 py-3 font-sans text-13 text-stone-700">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1">
          <p>
            <span className="font-semibold text-indigo">{t("work:kind.authorities.split")}</span> · {t(`work:state.${task.state}`)}
            {task.assignee ? ` · ${t("queries:assignedTo", { name: task.assignee })}` : ""}
            {task.shared || task.reviewerPool ? ` · ${t("work:card.reviewer_pool")}` : task.reviewer ? ` · ${t("work:card.review_by")} ${task.reviewer}` : ""}
          </p>
          <ChangeReviewer change={task.reviewerChange} />
          {task.may.answer && <p className="mt-1">{task.shared ? t("decisions:pairTask.reviewFirst") : t("decisions:pairTask.reviewFirstWorkspace")}</p>}
        </div>
        {task.may.take && (
          <button type="button" className={buttonPrimary} disabled={move.state !== "idle"} onClick={() => post("task_take")}>
            {t("queries:take")}
          </button>
        )}
        {/* Release is one quiet button; the note it needs is asked for only once you choose it. */}
        {task.may.release && !releasing && (
          <button type="button" className={buttonQuiet} onClick={() => setReleasing(true)}>
            {t("queries:release")}
          </button>
        )}
      </div>
      {task.may.release && releasing && (
        <div className="mt-3 flex max-w-[44rem] flex-wrap items-end gap-2">
          <label className="min-w-0 flex-1 font-medium">
            {t("queries:releaseNoteLabel")}
            <input type="text" value={note} onChange={(e) => setNote(e.target.value)} className={field} autoFocus />
          </label>
          <button type="button" className={buttonQuiet} onClick={() => (setReleasing(false), setNote(""))}>
            {t("common:button.cancel")}
          </button>
          <button type="button" className={buttonPrimary} disabled={move.state !== "idle" || note.trim() === ""} onClick={() => post("task_release", { note })}>
            {t("queries:release")}
          </button>
        </div>
      )}
      {task.notes.length > 0 && (
        <ul className="mt-3 flex flex-col gap-1.5 border-t border-stone-200 pt-2">
          {task.notes.map((n, i) => (
            <li key={i}>
              <span className="text-stone-500">{t(`queries:event_${n.event}`, { name: n.by })}:</span> {n.note}
            </li>
          ))}
        </ul>
      )}
      <Refused result={move.data} />
    </div>
  );
}

export function SplitTaskActions({ task }: { task: SplitTaskView }) {
  const { t } = useTranslation(["queries", "decisions"]);
  const move = useFetcher<MoveResult>();
  const [note, setNote] = useState("");
  if (!task.may.review) return null;
  const post = (action: string, fields: Record<string, string> = {}) =>
    move.submit({ _action: action, taskId: task.id, writeId: task.writeId, ...fields }, { method: "post" });
  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex items-end gap-2">
        <input type="text" value={note} onChange={(e) => setNote(e.target.value)} placeholder={t("queries:sendBackNoteLabel")} className="w-64 rounded-md border border-stone-300 px-3 py-2 font-sans text-13" />
        <button type="button" className={buttonQuiet} disabled={move.state !== "idle" || note.trim() === ""} onClick={() => post("task_send_back", { note })}>
          {t("queries:sendBack")}
        </button>
        {task.may.approve ? (
          <button type="button" className={buttonPrimary} disabled={move.state !== "idle"} onClick={() => post("task_approve")}>
            {t("queries:approve")}
          </button>
        ) : null}
      </div>
      {!task.may.approve && <p className="font-sans text-13 text-stone-700">{t("decisions:pairTask.refused_not_allowed")}</p>}
      <Refused result={move.data} />
    </div>
  );
}

/** The split workbench's `task` for the loader's task. */
export function splitTaskMode(task: SplitTaskView, submitLabel: string): SplitTaskMode {
  return {
    mode: task.may.answer ? "answer" : task.may.review ? "review" : "read",
    initial: task.result ? { nameA: task.result.nameA, nameB: task.result.nameB, reason: task.result.reason, choices: task.result.choices, linkIds: task.result.linkIds } : null,
    hidden: { taskId: task.id, writeId: task.writeId },
    bar: <SplitTaskBar task={task} />,
    actions: <SplitTaskActions task={task} />,
    submitLabel,
  };
}

// @version v0.12.0
