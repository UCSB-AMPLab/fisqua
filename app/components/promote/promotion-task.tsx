/**
 * Create descriptions — the task's parts of the page
 *
 * This module deals with what the Create descriptions page shows for a
 * description creation task, and the parts both of its forms share.
 *
 *   - `PromotionTaskBar` sits at the top of a task's page: the kind, the
 *     task's state, who holds it and who approves it (a named reviewer,
 *     else records admins and workspace admins), and the notes the moves
 *     carried; for whoever may, it offers Take, and Release as one quiet
 *     button that asks for its note only once it is chosen.
 *   - `PromotionReview` is what the reviewer, and anyone else who opens
 *     the task outside its doer's hands, reads: the descriptions to be
 *     created under the parent description, each with its pages, title,
 *     new reference code and the number of fields carried over. A
 *     reviewer who may apply the work approves it, changes codes and
 *     approves with a note, or sends it back with a note; a reviewer who
 *     may not is told who approves.
 *   - `PendingManifests` counts the stored manifests still to be written
 *     (a task's, or the workspace's), with a button to create the missing
 *     ones for whoever may; a destination other than the one they were
 *     built for is refused, and said so.
 *   - `PromoteRefused` says why the server refused a move; a refusal of
 *     one entry (too large, or with no pages) names it.
 *
 * Every move is posted to the page's own action as an `_action`.
 *
 * @version v0.12.0
 */

import { useState } from "react";
import { useFetcher } from "react-router";
import { ChangeReviewer } from "../work/change-reviewer";
import { useTranslation } from "react-i18next";
import type { PromotionTaskView } from "../../lib/promote/page.server";
import { accessRefusalKey } from "../../lib/access-refusal";

export type MoveAnswer = { ok: boolean; moved?: string; reason?: string; detail?: string | null; manifestsWritten?: number; manifestsPending?: number; result?: unknown; errorDetail?: Record<string, string | number> };

/** Mapped fields per entry, the twelve an entry carries over. */
const TOTAL_MAPPED_FIELDS = 12;

const buttonPrimary =
  "inline-flex h-10 items-center rounded-lg bg-indigo px-4 font-sans text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-30";
const buttonQuiet =
  "inline-flex h-10 items-center rounded-lg border border-stone-300 bg-white px-4 font-sans text-sm font-semibold text-indigo hover:border-stone-400 hover:bg-stone-50 disabled:cursor-not-allowed disabled:opacity-30";
const field = "mt-1 w-full rounded-md border border-stone-300 px-3 py-2 font-sans text-13 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo";

/** The page's refusals with a message of their own; the moves every kind shares use the queries' messages. */
const OWN = ["record_changed", "tenant_destination_unset", "destination_changed", "invalid_result", "approved_elsewhere", "submitted_elsewhere"];
const SHARED = ["note_required", "changed", "not_allowed"];
/** Refusals of one entry (`invalid_result` with `<problem>:<entryId>`), with a message naming it. */
const ENTRY_PROBLEMS = ["entry_too_large", "no_pages", "role_refused", "link_not_visible"];

export function PromoteRefused({ answer, titleOf }: { answer: MoveAnswer | undefined; titleOf?: (entryId: string) => string }) {
  const { t } = useTranslation(["promote", "queries"]);
  if (!answer || answer.ok) return null;
  const r = answer.reason ?? "";
  // `<problem>:<entryId>[:<roles>]`, one part per entry joined by `|`.
  const detail = answer.detail ?? "";
  const cut = detail.indexOf(":");
  const problem = cut < 0 ? detail : detail.slice(0, cut);
  const parts = cut < 0 ? [] : detail.slice(cut + 1).split("|").filter(Boolean);
  const text =
    r === "invalid_result" && ENTRY_PROBLEMS.includes(problem) && parts.length > 0
      ? parts
          .map((part) => {
            const [entryId, roles] = part.split(":");
            return t(`promote:error.${problem}`, { title: titleOf?.(entryId) ?? entryId, roles: roles ?? "" });
          })
          .join(" ")
      : OWN.includes(r)
        ? t(`promote:error.${r}`, answer.errorDetail)
        : SHARED.includes(r)
          ? t(`queries:error_${r}`)
          : t(accessRefusalKey(r) ?? "promote:error.generic");
  return <p className="mt-2 font-sans text-13 text-stone-800">{text}</p>;
}

export function PromotionTaskBar({ data }: { data: PromotionTaskView }) {
  const { t } = useTranslation(["work", "queries", "promote", "common"]);
  const { task } = data;
  const move = useFetcher<MoveAnswer>();
  const [note, setNote] = useState("");
  const [releasing, setReleasing] = useState(false);
  const post = (action: string, fields: Record<string, string> = {}) =>
    move.submit({ _action: action, taskId: task.id, writeId: task.writeId, ...fields }, { method: "post" });
  return (
    <div className="rounded-lg bg-indigo-wash px-4 py-3 font-sans text-13 text-stone-700">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1">
          <p>
            <span className="font-semibold text-indigo">{t("work:kind.cataloguing.promotion")}</span> · {t(`work:state.${task.state}`)}
            {task.may.answer ? ` · ${t("queries:assignedToYou")}` : task.assignee ? ` · ${t("queries:assignedTo", { name: task.assignee })}` : ""}
            {task.state === "in_review" && task.submittedBy ? ` · ${t("queries:event_submitted", { name: task.submittedBy })}` : ""}
            {task.reviewer ? ` · ${t("promote:reviewer", { name: task.reviewer })}` : ` · ${t("promote:approvers")}`}
          </p>
          <ChangeReviewer change={task.reviewerChange} />
        </div>
        {task.may.take && (
          <button type="button" className={buttonPrimary} disabled={move.state !== "idle"} onClick={() => post("task_take")}>
            {t("queries:take")}
          </button>
        )}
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
      <PromoteRefused answer={move.data} />
    </div>
  );
}

export function PromotionReview({ data }: { data: PromotionTaskView }) {
  const { t } = useTranslation(["promote", "queries"]);
  const { task, entries, parent } = data;
  const move = useFetcher<MoveAnswer>();
  const [note, setNote] = useState("");
  const [editing, setEditing] = useState(false);
  const held = task.result?.entries ?? [];
  const [codes, setCodes] = useState<Record<string, string>>(Object.fromEntries(held.map((e) => [e.id, e.referenceCode])));
  if (!task.result) return null;
  const byId = new Map(entries.map((e) => [e.id, e]));
  const post = (action: string, fields: Record<string, string> = {}) =>
    move.submit({ _action: action, taskId: task.id, writeId: task.writeId, ...fields }, { method: "post" });
  const pages = (e: { startPage: number; endPage: number } | undefined) => (e ? (e.endPage !== e.startPage ? `${e.startPage}–${e.endPage}` : String(e.startPage)) : "");
  return (
    <section className="rounded-lg border border-stone-200 bg-white p-6">
      <h2 className="font-display text-2xl font-semibold text-indigo">{t("promote:summary.heading")}</h2>
      {parent && (
        <p className="mt-1.5 font-sans text-sm text-stone-800">
          {t("promote:parentLabel")} <span className="font-serif font-semibold text-indigo">{parent.title}</span>{" "}
          <span className="font-mono text-xs text-stone-600">{parent.referenceCode}</span>
        </p>
      )}
      <p className="mt-1 font-sans text-xs text-stone-600">{t("promote:stageDone")}</p>
      <div className="mt-4 overflow-x-auto">
        <table className="w-full font-sans text-sm text-stone-800">
          <thead>
            <tr className="border-b border-stone-200 text-left text-xs font-semibold text-stone-600">
              <th className="px-2.5 py-2">{t("promote:table.col.pages")}</th>
              <th className="px-2.5 py-2">{t("promote:table.col.title")}</th>
              <th className="px-2.5 py-2">{t("promote:colNewCode")}</th>
              <th className="px-2.5 py-2">{t("promote:colFields")}</th>
            </tr>
          </thead>
          <tbody>
            {held.map((h) => {
              const e = byId.get(h.id);
              return (
                <tr key={h.id} className="border-b border-stone-100">
                  <td className="px-2.5 py-2 font-mono text-13">{pages(e)}</td>
                  <td className="px-2.5 py-2 font-serif text-indigo">{e?.title ?? ""}</td>
                  <td className="px-2.5 py-2 font-mono text-13">
                    {editing ? (
                      <input
                        type="text"
                        aria-label={t("promote:colNewCode")}
                        value={codes[h.id] ?? ""}
                        onChange={(ev) => setCodes((c) => ({ ...c, [h.id]: ev.target.value }))}
                        className="w-48 rounded border border-stone-300 px-2 py-1 font-mono text-13 focus:border-indigo focus:outline-none"
                      />
                    ) : (
                      h.referenceCode
                    )}
                  </td>
                  <td className="px-2.5 py-2 font-mono text-13">
                    {e?.fieldCount ?? 0}/{TOTAL_MAPPED_FIELDS}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {task.may.review && (
        <div className="mt-4 border-t border-stone-200 pt-4">
          {task.may.approve ? <p className="font-sans text-13 text-stone-600">{t("promote:approveLine")}</p> : <p className="font-sans text-13 text-stone-700">{t("promote:approvers")}</p>}
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <label className="min-w-0 flex-1 font-sans text-13 font-medium text-stone-700">
              {editing ? t("promote:editNoteLabel") : t("queries:sendBackNoteLabel")}
              <input type="text" value={note} onChange={(e) => setNote(e.target.value)} className={field} />
            </label>
            {!editing && (
              <button type="button" className={buttonQuiet} disabled={move.state !== "idle" || note.trim() === ""} onClick={() => post("task_send_back", { note })}>
                {t("queries:sendBack")}
              </button>
            )}
            {task.may.approve && !editing && (
              <button type="button" className={buttonQuiet} onClick={() => setEditing(true)}>
                {t("queries:editApprove")}
              </button>
            )}
            {task.may.approve && editing && (
              <button
                type="button"
                className={buttonPrimary}
                disabled={move.state !== "idle" || note.trim() === ""}
                onClick={() => post("task_edit_approve", { note, entries: JSON.stringify(held.map((h) => ({ id: h.id, referenceCode: codes[h.id] ?? "" }))) })}
              >
                {t("queries:editApprove")}
              </button>
            )}
            {task.may.approve && !editing && (
              <button type="button" className={buttonPrimary} disabled={move.state !== "idle"} onClick={() => post("task_approve")}>
                {t("queries:approve")}
              </button>
            )}
          </div>
        </div>
      )}
      <PromoteRefused answer={move.data} titleOf={(id) => byId.get(id)?.title ?? id} />
    </section>
  );
}

/**
 * The entries with a link whose role the federation no longer approves,
 * each with those roles: the description cannot be created until the
 * role is changed on the entry.
 */
export function RefusedLinkRoles({ entries }: { entries: PromotionTaskView["entries"] }) {
  const { t, i18n } = useTranslation("promote");
  const listed = entries.filter((e) => e.refusedRoles.length > 0);
  if (listed.length === 0) return null;
  const label = (r: PromotionTaskView["entries"][number]["refusedRoles"][number]) => (i18n.language.startsWith("es") ? (r.es ?? r.en) : (r.en ?? r.es)) ?? r.code;
  return (
    <section className="rounded-lg border border-stone-200 bg-white p-4">
      <h2 className="font-sans text-sm font-semibold text-stone-800">{t("promote:refusedRoles.heading")}</h2>
      <p className="mt-1 font-sans text-13 text-stone-600">{t("promote:refusedRoles.line")}</p>
      <ul className="mt-2 space-y-1 font-sans text-13 text-stone-800">
        {listed.map((e) => (
          <li key={e.id}>
            <span className="font-serif text-indigo">{e.title ?? ""}</span>: {e.refusedRoles.map(label).join(", ")}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function PendingManifests({ count, taskId, mayRetry }: { count: number; taskId?: string; mayRetry: boolean }) {
  const { t } = useTranslation("promote");
  const retry = useFetcher<MoveAnswer>();
  if (count === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-saffron bg-saffron-tint px-4 py-3">
      {/* A task's are its volume's descriptions; without a task they are the workspace's. */}
      <p className="mr-auto font-sans text-sm text-saffron-deep">{t(taskId ? "manifestsPending" : "manifestsPendingWorkspace", { count })}</p>
      {mayRetry && (
        <button
          type="button"
          className={buttonQuiet}
          disabled={retry.state !== "idle"}
          onClick={() => retry.submit({ _action: "retry_manifests", ...(taskId ? { taskId } : {}) }, { method: "post" })}
        >
          {t("retryManifests")}
        </button>
      )}
      <PromoteRefused answer={retry.data} />
    </div>
  );
}

// @version v0.12.0
