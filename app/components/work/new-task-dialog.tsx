/**
 * Work — the new-task dialog of a project's backlog
 *
 * This component is the one dialog that files tasks for a project and
 * can give them to someone. Whoever may assign the project's work picks
 * the kind of task, then its subject:
 *
 *   - for segmentation, a volume not yet segmented with no open
 *     segmentation task;
 *   - for description, an approved volume, then one or more of its
 *     entries (with "Select all"). Entries that already have an open
 *     task are tagged and counted as skipped. When some chosen entries
 *     are not in description yet, "Prepare these entries for
 *     description" is offered, ticked, and the dialog prepares them and
 *     files their tasks in one action;
 *   - for description creation, a volume with approved entries, then up
 *     to 200 of its approved entries without a description. Entries an
 *     open description creation task covers are tagged and cannot be
 *     chosen. One task is filed over the entries chosen, in one request,
 *     and no reviewer is named: records admins and workspace admins
 *     approve it.
 *
 * The person is optional ("No one yet" leaves the tasks in the backlog),
 * and so is the reviewer, chosen from the Reviewer standing and the
 * project's Leads. The summary says how many tasks will be made and how
 * many entries are skipped. A selection longer than the server takes in
 * one request is sent in parts, one after the other, and the counts are
 * added up before the dialog reports them to the page.
 *
 * The page can open it on description creation with a volume chosen
 * (`promote`), for whoever comes from Create descriptions.
 *
 * The entries are read on demand from the page's own loader
 * (`?entriesOf=`).
 *
 * @version v0.12.0
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useFetcher } from "react-router";
import { useTranslation } from "react-i18next";
import { DialogCancelButton, DialogConfirmButton, HandlistDialogShell } from "../handlists/handlist-dialog-shell";
import { PeoplePicker, type PickablePerson } from "./people-picker";
import { recordText } from "./task-list-row";
import { inParts } from "../../lib/tasks/cards";

const SEGMENTATION = "cataloguing.segmentation";
const DESCRIPTION = "cataloguing.description";
const PROMOTION = "cataloguing.promotion";
/** At most this many entries go in one description creation task. */
const PROMOTION_MAX = 200;
type Kind = typeof SEGMENTATION | typeof DESCRIPTION | typeof PROMOTION;

export interface DialogVolume {
  id: string;
  name: string;
  referenceCode: string;
  status: string;
  openSegmentation: boolean;
  /** Entries ready for description creation. */
  approvedEntries: number;
}

interface DialogEntry {
  id: string;
  startPage: number;
  type: string | null;
  title: string | null;
  prepared: boolean;
  openTask: boolean;
  approved: boolean;
  openCreation: boolean;
}

export interface FiledResult {
  ok: boolean;
  filed: number;
  skipped: number;
  reason?: string;
}

export function NewTaskDialog({
  projectName,
  volumes,
  assignees,
  reviewers,
  promote,
  onClose,
  onDone,
}: {
  projectName: string;
  volumes: readonly DialogVolume[];
  assignees: readonly PickablePerson[];
  reviewers: readonly PickablePerson[];
  /** Opens on description creation, with this volume chosen when it can be. */
  promote?: string | null;
  onClose: () => void;
  onDone: (result: FiledResult) => void;
}) {
  const { t } = useTranslation(["work", "common", "viewer", "promote"]);
  const [kind, setKind] = useState<Kind>(promote ? PROMOTION : SEGMENTATION);
  const [volumeId, setVolumeId] = useState(() => volumes.find((v) => v.id === promote && v.approvedEntries > 0)?.id ?? "");
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [prepare, setPrepare] = useState(true);
  const [assigneeId, setAssigneeId] = useState("");
  const [reviewerId, setReviewerId] = useState("");
  const entriesFetcher = useFetcher<{ kind: "entries"; entries: DialogEntry[] }>();
  const submit = useFetcher<FiledResult>();
  const queue = useRef<string[][]>([]);
  const total = useRef<FiledResult>({ ok: true, filed: 0, skipped: 0 });

  const offered = useMemo(
    () =>
      volumes.filter((v) =>
        kind === SEGMENTATION
          ? (v.status === "unstarted" || v.status === "in_progress") && !v.openSegmentation
          : kind === PROMOTION
            ? v.approvedEntries > 0
            : v.status === "approved",
      ),
    [volumes, kind],
  );

  useEffect(() => {
    setChosen(new Set());
    if (kind !== SEGMENTATION && volumeId) entriesFetcher.load(`?entriesOf=${encodeURIComponent(volumeId)}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [volumeId, kind]);

  const loaded = kind !== SEGMENTATION && volumeId && entriesFetcher.data?.kind === "entries" ? entriesFetcher.data.entries : [];
  // Description creation offers the approved entries only; one an open task covers is shown, and cannot be chosen.
  const entries = kind === PROMOTION ? loaded.filter((e) => e.approved) : loaded;
  const choosable = kind === PROMOTION ? entries.filter((e) => !e.openCreation) : entries;
  const chosenEntries = entries.filter((e) => chosen.has(e.id));
  const skip = kind === PROMOTION ? 0 : chosenEntries.filter((e) => e.openTask).length;
  const tooMany = kind === PROMOTION && chosenEntries.length > PROMOTION_MAX;
  const toCreate = kind === SEGMENTATION ? (volumeId ? 1 : 0) : kind === PROMOTION ? (chosenEntries.length > 0 && !tooMany ? 1 : 0) : chosenEntries.length - skip;
  const needsPrep = kind === DESCRIPTION && chosenEntries.some((e) => !e.prepared && !e.openTask);
  const busy = submit.state !== "idle";

  const fields = (entryIds: string[]) => {
    const form = new FormData();
    form.set("_action", "create");
    form.set("kind", kind);
    form.set("volumeId", volumeId);
    for (const id of entryIds) form.append("entryId", id);
    if (assigneeId) form.set("assigneeId", assigneeId);
    if (reviewerId && kind !== PROMOTION) form.set("reviewerId", reviewerId);
    if (needsPrep && prepare) form.set("prepare", "1");
    return form;
  };

  // Sends the parts one after the other, adding up what each filed.
  useEffect(() => {
    if (submit.state !== "idle" || !submit.data) return;
    const d = submit.data;
    total.current = { ok: d.ok, filed: total.current.filed + (d.filed ?? 0), skipped: total.current.skipped + (d.skipped ?? 0), reason: d.reason };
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
    total.current = { ok: true, filed: 0, skipped: 0 };
    if (kind === SEGMENTATION) {
      queue.current = [];
      submit.submit(fields([]), { method: "post" });
      return;
    }
    if (kind === PROMOTION) {
      // One task over every entry chosen, in one request.
      queue.current = [];
      submit.submit(fields(chosenEntries.map((e) => e.id)), { method: "post" });
      return;
    }
    const parts = inParts(chosenEntries.map((e) => e.id));
    queue.current = parts.slice(1);
    submit.submit(fields(parts[0] ?? []), { method: "post" });
  };

  const allChosen = choosable.length > 0 && chosen.size === choosable.length;
  const chip = (value: Kind) => (
    <button
      type="button"
      key={value}
      aria-pressed={kind === value}
      onClick={() => {
        if (value === kind) return;
        setKind(value);
        setVolumeId("");
      }}
      className={`rounded-full px-3 py-1 font-sans text-sm font-medium ${
        kind === value ? "bg-indigo text-parchment" : "bg-white text-stone-700 ring-1 ring-inset ring-stone-300 hover:bg-stone-50"
      }`}
    >
      {t(`work:kind.${value}`)}
    </button>
  );

  return (
    <HandlistDialogShell
      provenance={projectName}
      title={t("work:new.title")}
      titleId="new-task-title"
      onDismiss={onClose}
      footer={
        <>
          <DialogCancelButton label={t("common:button.cancel")} onClick={onClose} />
          <DialogConfirmButton
            label={t("work:new.create", { count: toCreate })}
            disabled={busy || toCreate === 0}
            onClick={create}
          />
        </>
      }
    >
      <fieldset className="mt-4">
        <legend className="font-sans text-xs font-semibold uppercase tracking-[0.06em] text-stone-500">{t("work:new.kind")}</legend>
        <div className="mt-1 flex flex-wrap gap-2">{([SEGMENTATION, DESCRIPTION, PROMOTION] as const).map((k) => chip(k))}</div>
      </fieldset>

      <label className="mt-4 block">
        <span className="font-sans text-xs font-semibold uppercase tracking-[0.06em] text-stone-500">{t("work:new.volume")}</span>
        {offered.length === 0 ? (
          <p className="mt-1 font-sans text-sm text-stone-500">{t("work:new.no_volumes")}</p>
        ) : (
          <select
            value={volumeId}
            onChange={(e) => setVolumeId(e.target.value)}
            className="mt-1 block w-full rounded-md border border-stone-300 px-2 py-1.5 font-sans text-sm text-stone-800 focus:border-indigo focus:ring-indigo"
          >
            <option value="">{t("work:new.pick_volume")}</option>
            {offered.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name} · {v.referenceCode}
              </option>
            ))}
          </select>
        )}
      </label>

      {kind !== SEGMENTATION && volumeId && (
        <div className="mt-4">
          <div className="flex items-center justify-between">
            <span className="font-sans text-xs font-semibold uppercase tracking-[0.06em] text-stone-500">
              {t("work:new.entries")}
              {chosen.size > 0 && (
                <span className="ml-2 font-mono normal-case tracking-normal">
                  {kind === PROMOTION ? t("promote:entriesChosen", { count: chosen.size }) : t("work:new.chosen", { count: chosen.size })}
                </span>
              )}
            </span>
            {entries.length > 0 && (
              <label className="flex items-center gap-1.5 font-sans text-sm text-stone-700">
                <input
                  type="checkbox"
                  checked={allChosen}
                  onChange={(e) => setChosen(e.target.checked ? new Set(choosable.map((x) => x.id)) : new Set())}
                  className="h-4 w-4 rounded border-stone-300 text-indigo focus:ring-indigo"
                />
                {t("work:new.select_all")}
              </label>
            )}
          </div>
          {entriesFetcher.state !== "idle" ? (
            <p className="mt-1 font-sans text-sm text-stone-500">{t("work:new.loading")}</p>
          ) : (
            <ul className="mt-1 max-h-56 overflow-y-auto rounded-md border border-stone-200">
              {entries.map((e) => (
                <li key={e.id} className="border-b border-stone-100 last:border-b-0">
                  <label className="flex cursor-pointer items-center gap-2 px-2 py-1.5 hover:bg-stone-50">
                    <input
                      type="checkbox"
                      checked={chosen.has(e.id)}
                      disabled={kind === PROMOTION && e.openCreation}
                      onChange={(ev) => {
                        const next = new Set(chosen);
                        if (ev.target.checked) next.add(e.id);
                        else next.delete(e.id);
                        setChosen(next);
                      }}
                      className="h-4 w-4 rounded border-stone-300 text-indigo focus:ring-indigo"
                    />
                    <span className="min-w-0 flex-1 truncate font-serif text-sm text-indigo">
                      {recordText(t, { record: { label: e.title, type: e.type, page: e.startPage } })}
                    </span>
                    {(kind === PROMOTION ? e.openCreation : e.openTask) && (
                      <span className="rounded-full bg-stone-100 px-2 py-px font-sans text-[10px] font-semibold uppercase tracking-[0.06em] text-stone-600">
                        {t("work:new.open_task")}
                      </span>
                    )}
                  </label>
                </li>
              ))}
            </ul>
          )}
          {kind === PROMOTION && (
            <p className={`mt-2 font-sans text-xs ${tooMany ? "font-semibold text-stone-800" : "text-stone-500"}`}>{t("promote:cap")}</p>
          )}
          {needsPrep && (
            <label className="mt-3 flex items-start gap-2 rounded-md bg-indigo-wash px-3 py-2">
              <input
                type="checkbox"
                checked={prepare}
                onChange={(e) => setPrepare(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-stone-300 text-indigo focus:ring-indigo"
              />
              <span className="font-sans text-sm text-stone-800">
                {t("work:new.prepare")}
                <span className="block text-xs text-stone-500">{t("work:new.prepare_hint")}</span>
              </span>
            </label>
          )}
        </div>
      )}

      <PeoplePicker
        name="assigneeId"
        legend={t("work:new.assign_to")}
        noneLabel={t("work:new.leave_in_backlog")}
        people={kind === PROMOTION ? assignees.filter((p) => p.standing !== "volunteer") : assignees}
        value={assigneeId}
        onChange={setAssigneeId}
      />
      {kind === PROMOTION ? (
        <p className="mt-4 font-sans text-sm text-stone-700">{t("promote:approvers")}</p>
      ) : (
        <PeoplePicker
          name="reviewerId"
          legend={t("work:new.reviewer")}
          noneLabel={t("work:new.no_reviewer")}
          people={reviewers.filter((p) => p.id !== assigneeId)}
          value={reviewerId}
          onChange={setReviewerId}
          showLead
          note={reviewers.some((p) => p.standing === "reviewer") ? null : t("work:new.no_reviewer_standing")}
        />
      )}

      {kind === PROMOTION && toCreate > 0 && <p className="mt-4 font-sans text-sm font-semibold text-indigo">{t("promote:promoteThese")}</p>}
      {kind !== PROMOTION && toCreate + skip > 0 && (
        <p className="mt-4 font-sans text-sm text-stone-700">
          {t("work:new.summary", { count: toCreate })}
          {skip > 0 && <> {t("work:new.summary_skip", { count: skip })}</>}
        </p>
      )}
    </HandlistDialogShell>
  );
}

// @version v0.12.0
