/**
 * PairTaskDialog — the new-task dialog for possible duplicates
 *
 * This component is the new-task dialog as the Possible duplicates tab
 * opens it, with the pairs the admin ticked filled in. The kind is fixed
 * (a possible duplicate), the pairs are listed by name and codes, and the
 * admin chooses the project (the workspace's standing project by
 * default), who to give the tasks to (no one leaves them in the backlog)
 * and who reviews them. When every chosen pair is of shared records, the
 * reviewer row is fixed to the federation's stewards, with one line
 * saying why: the envelope sends such work to them at submission, so a
 * reviewer named here would be replaced.
 *
 * The people shown are the chosen project's: the page loads them again
 * (`?peopleFor=`) when the admin picks another project, and the standing
 * project, before it is made, has none. The dialog posts the pairs in
 * parts of at most fifty, one after the other, and reports what was
 * filed and which pairs were skipped for having an open task. The page
 * closes it as soon as the last part's answer is back, without waiting
 * for React Router to read the list again.
 *
 * @version v0.12.0
 */

import { useEffect, useRef, useState } from "react";
import { useFetcher } from "react-router";
import { useTranslation } from "react-i18next";
import { DialogCancelButton, DialogConfirmButton, HandlistDialogShell } from "../handlists/handlist-dialog-shell";
import { PeoplePicker, type PickablePerson } from "./people-picker";
import { freshAnswer, inParts } from "../../lib/tasks/cards";

export interface DialogPair {
  key: string;
  name: string;
  codes: string;
  shared: boolean;
}

export interface PairFiled {
  ok: boolean;
  filed: number;
  /** Each pair skipped, by its two codes; null for a pair not found. */
  skipped: (string | null)[];
  reason?: string;
}

export function PairTaskDialog({
  recordKind,
  pairs,
  projects,
  people,
  onClose,
  onDone,
}: {
  recordKind: "entities" | "places";
  pairs: readonly DialogPair[];
  projects: ReadonlyArray<{ id: string; name: string }>;
  people: { projectId: string; assignees: readonly PickablePerson[]; reviewers: readonly PickablePerson[] } | null;
  onClose: () => void;
  onDone: (result: PairFiled) => void;
}) {
  const { t } = useTranslation(["work", "decisions", "common"]);
  const [projectId, setProjectId] = useState(projects[0]?.id ?? "");
  const [assigneeId, setAssigneeId] = useState("");
  const [reviewerId, setReviewerId] = useState("");
  const peopleFetcher = useFetcher<{ tasks?: { people: typeof people } }>();
  const submit = useFetcher<PairFiled>();
  const queue = useRef<string[][]>([]);
  const total = useRef<PairFiled>({ ok: true, filed: 0, skipped: [] });
  const allShared = pairs.length > 0 && pairs.every((p) => p.shared);

  useEffect(() => {
    setAssigneeId("");
    setReviewerId("");
    if (projectId && projectId !== people?.projectId) peopleFetcher.load(`?type=${recordKind}&peopleFor=${encodeURIComponent(projectId)}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  const fetched = peopleFetcher.data?.tasks?.people;
  const shown = fetched && fetched.projectId === projectId ? fetched : people && people.projectId === projectId ? people : null;
  const busy = submit.state !== "idle";

  const fields = (keys: string[]) => {
    const form = new FormData();
    form.set("_action", "makeTasks");
    form.set("recordKind", recordKind);
    if (projectId) form.set("projectId", projectId);
    for (const k of keys) form.append("pair", k);
    if (assigneeId) form.set("assigneeId", assigneeId);
    if (reviewerId && !allShared) form.set("reviewerId", reviewerId);
    return form;
  };

  // Sends the parts one after the other, adding up what each filed. Each
  // answer is taken as soon as it is back, while React Router still reads
  // the list again, so the page closes the window without waiting for that read.
  const taken = useRef<PairFiled | undefined>(undefined);
  useEffect(() => {
    const d = freshAnswer(submit.state, submit.data, taken.current);
    if (!d) return;
    taken.current = d;
    total.current = { ok: d.ok, filed: total.current.filed + (d.filed ?? 0), skipped: [...total.current.skipped, ...(d.skipped ?? [])], reason: d.reason };
    const next = queue.current.shift();
    if (d.ok && next) {
      submit.submit(fields(next), { method: "post" });
      return;
    }
    queue.current = [];
    onDone(total.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [submit.state, submit.data]);

  const create = () => {
    total.current = { ok: true, filed: 0, skipped: [] };
    const parts = inParts(pairs.map((p) => p.key));
    queue.current = parts.slice(1);
    submit.submit(fields(parts[0] ?? []), { method: "post" });
  };

  const label = "font-sans text-xs font-semibold uppercase tracking-[0.06em] text-stone-500";
  return (
    <HandlistDialogShell
      provenance={t("work:kind.authorities.duplicate-pair")}
      title={t("work:new.title")}
      titleId="pair-task-title"
      onDismiss={onClose}
      footer={
        <>
          <DialogCancelButton label={t("common:button.cancel")} onClick={onClose} />
          <DialogConfirmButton label={t("work:new.create", { count: pairs.length })} disabled={busy || pairs.length === 0} onClick={create} />
        </>
      }
    >
      <p className={`mt-4 ${label}`}>{t("work:new.kind")}</p>
      <p className="mt-1 font-sans text-15 font-semibold text-indigo">{t("work:kind.authorities.duplicate-pair")}</p>

      <p className={`mt-4 ${label}`}>{t("work:new.pairs")}</p>
      <ul className="mt-1 max-h-56 overflow-y-auto rounded-md border border-stone-200">
        {pairs.map((p) => (
          <li key={p.key} className="border-b border-stone-200 px-3.5 py-2.5 last:border-b-0">
            <span className="block font-serif text-base font-semibold text-indigo">{p.name}</span>
            <span className="mt-0.5 block font-mono text-xs text-stone-600">{p.codes}</span>
          </li>
        ))}
      </ul>

      <label className="mt-4 block">
        <span className={label}>{t("work:new.project")}</span>
        <select
          value={projectId}
          onChange={(e) => setProjectId(e.target.value)}
          className="mt-1 block w-full rounded-md border border-stone-300 px-2 py-1.5 font-sans text-sm text-stone-800 focus:border-indigo focus:ring-indigo"
        >
          {projects.map((p) => (
            <option key={p.id || "standing"} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>

      <PeoplePicker
        name="assigneeId"
        legend={t("work:new.assign_to")}
        noneLabel={t("work:new.leave_in_backlog")}
        people={shown?.assignees ?? []}
        value={assigneeId}
        onChange={setAssigneeId}
      />
      {allShared ? (
        <div className="mt-4">
          <p className={label}>{t("work:new.reviewer")}</p>
          <p className="mt-1 flex h-[42px] items-center rounded-md border border-stone-200 bg-stone-50 px-3 font-sans text-sm font-semibold text-indigo">
            {t("work:new.stewards")}
          </p>
          <p className="mt-1.5 font-sans text-13 leading-[1.45] text-stone-600">{t("work:new.stewardsWhy")}</p>
        </div>
      ) : (
        <PeoplePicker
          name="reviewerId"
          legend={t("work:new.reviewer")}
          noneLabel={t("work:new.no_reviewer")}
          people={(shown?.reviewers ?? []).filter((p) => p.id !== assigneeId)}
          value={reviewerId}
          onChange={setReviewerId}
          showLead
        />
      )}

      <p className="mt-4 font-sans text-sm text-stone-700">{t("work:new.summary", { count: pairs.length })}</p>
    </HandlistDialogShell>
  );
}

// @version v0.12.0
