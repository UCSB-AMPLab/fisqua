/**
 * Volume actions — processing, restricting and publishing from Volumes
 *
 * This module deals with what a steward can do with the volumes of the
 * Volumes screen, and with what the screen says of each. Which volumes
 * can be processed or published is decided in `lib/capture/screens.ts`,
 * and again by the server, whose refusal is shown on the volume's row.
 *
 *   - `useVolumeWork` sends the requests and keeps each volume's result.
 *     Volumes are processed with one request. They are published one
 *     after another, each with a request of its own. No further request
 *     is sent once the person has left the page, which the confirmation
 *     says; the one already sent may still publish its volume.
 *     The list is read again once all have been answered.
 *   - `SelectionBar` is the bar over the table while volumes are
 *     selected: how many, how many of them cannot be published, and the
 *     buttons for those that can be processed and published.
 *   - `ProcessedStep` is a volume's next step once capture QC has
 *     finished: the button, or the wait in words. People who are not
 *     stewards see the words and the link to the page check only.
 *   - `RowNote` says why a selected volume is left out, or what became
 *     of the last request on it.
 *   - `RowMenu` holds the restricted flag, which cannot be changed while
 *     a run holds the volume.
 *   - `PublishDialog` confirms that the volumes become public.
 *
 * @version v0.12.0
 */
import { useEffect, useRef, useState } from "react";
import { Link, useFetcher, useRevalidator } from "react-router";
import { useTranslation } from "react-i18next";
import { MoreHorizontal } from "lucide-react";
import type { TFunction } from "i18next";
import { leftOutReason, mayProcess, mayPublish } from "../../lib/capture/screens";
import type { CaptureVolumeReviewRow, ReviewerCandidates } from "../../lib/capture/screens.server";
import type { ProcessRefusal, ProcessResult } from "../../lib/pipeline/process.server";
import { useFormatters, type BoundFormatters } from "../../lib/use-formatters";
import { DialogCancelButton, DialogConfirmButton, HandlistDialogShell } from "../handlists/handlist-dialog-shell";
import { AssignControl } from "./assign-control";

type Row = CaptureVolumeReviewRow;

/** What became of the last request on a volume. */
export type RowResult =
  | { step: "waiting" }
  | { step: "publishing" }
  | { step: "published" }
  | { step: "processed" }
  | { step: "process"; reason: ProcessRefusal }
  | { step: "publish"; reason: PublishNote; from?: number };

const PUBLISH_NOTES = ["changed", "in_progress", "not_checked", "run_open", "from", "restricted", "settings_changed", "not_set_up", "pages_differ", "other_manifest", "incomplete", "unknown", "failed"] as const;
/** The sentences a refused publication is shown with. */
export type PublishNote = (typeof PUBLISH_NOTES)[number];

/** The sentence for a publish refusal; a code without one of its own is a failure. */
export function publishNoteOf(code: string | undefined): PublishNote {
  switch (code) {
    case "volume_not_found":
    case "volume_state":
    case "already_published":
    case "stale_run":
      return "changed";
    case "publish_in_progress":
      return "in_progress";
    case "review_open":
    case "gate_missing":
    case "pages_not_checked":
      return "not_checked";
    case "run_open":
      return "run_open";
    case "run_spec_live":
      return "from";
    case "restricted_material":
      return "restricted";
    case "settings_changed":
      return "settings_changed";
    case "publish_disabled":
    case "publish_unconfigured":
    case "tenant_destination_unset":
      return "not_set_up";
    case "pages_removed":
    case "pages_reordered":
    case "cataloguing_volume_differs":
      return "pages_differ";
    case "canonical_not_owned":
    case "canonical_conflict":
      return "other_manifest";
    case "publish_incomplete":
      return "incomplete";
    default:
      return "failed";
  }
}

const post = (url: string, body: unknown) =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/**
 * Publishes one volume, and says what became of it. An answer that is
 * not a publication or a refusal, such as the sign-in page, and a
 * request without an answer leave it unknown.
 */
async function publishOne(volumeId: string, runId: string): Promise<RowResult> {
  try {
    const res = await post(`/admin/media/volumes/${volumeId}/publish`, { run_id: runId });
    const body = (await res.json()) as { publication_id?: string; error?: string; spec_url_expires_at?: number };
    if (res.ok) return body.publication_id ? { step: "published" } : { step: "publish", reason: "unknown" };
    return { step: "publish", reason: publishNoteOf(body.error), from: body.spec_url_expires_at };
  } catch {
    return { step: "publish", reason: "unknown" };
  }
}

/** The requests, and each volume's last result (module header). */
export function useVolumeWork() {
  const { revalidate } = useRevalidator();
  const [results, setResults] = useState<Record<string, RowResult>>({});
  const [busy, setBusy] = useState(false);
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
    };
  }, []);
  const note = (ids: string[], result: RowResult) => setResults((was) => ({ ...was, ...Object.fromEntries(ids.map((id) => [id, result])) }));

  const processVolumes = async (ids: string[]) => {
    setBusy(true);
    note(ids, { step: "waiting" });
    try {
      const res = await post("/admin/capture/volumes/process", { volumeIds: ids });
      if (!res.ok) throw new Error("refused");
      const { results: answers } = (await res.json()) as { results: ProcessResult[] };
      for (const a of answers) note([a.volumeId], a.ok ? { step: "processed" } : { step: "process", reason: a.reason });
    } catch {
      note(ids, { step: "process", reason: "not_started" });
    }
    setBusy(false);
    void revalidate();
  };

  const publishVolumes = async (volumes: Array<{ id: string; runId: string }>) => {
    setBusy(true);
    note(volumes.map((v) => v.id), { step: "waiting" });
    for (const v of volumes) {
      note([v.id], { step: "publishing" });
      note([v.id], await publishOne(v.id, v.runId));
      if (left.current) return;
    }
    setBusy(false);
    void revalidate();
  };

  return { results, busy, processVolumes, publishVolumes };
}

export type VolumeWork = ReturnType<typeof useVolumeWork>;

const SMALL = "inline-flex h-9 items-center whitespace-nowrap rounded-md border border-stone-200 bg-white px-3 text-[13px] font-semibold text-indigo hover:bg-stone-50 disabled:cursor-not-allowed disabled:opacity-50";

/** A time of today as the hour, any other with its date; the two take different words in Spanish. */
function timed(t: TFunction, key: string, at: number, f: BoundFormatters): string {
  const today = f.formatIsoDateTime(at).slice(0, 10) === f.formatIsoDateTime(f.now ?? Date.now()).slice(0, 10);
  return today ? t(key, { time: f.formatIsoDateTime(at).slice(11, 16) }) : t(`${key}_date`, { time: f.formatDateTime(at) });
}

/** The bar over the table while volumes are selected (module header). */
export function SelectionBar({ selected, work, onPublish }: { selected: Row[]; work: VolumeWork; onPublish: (rows: Row[]) => void }) {
  const { t } = useTranslation("capture");
  if (selected.length === 0) return null;
  const toProcess = selected.filter(mayProcess);
  const toPublish = selected.filter(mayPublish);
  const excluded = toProcess.length > 0 && toPublish.length === 0 ? selected.length - toProcess.length : selected.length - toPublish.length;
  const which = toProcess.length > 0 && toPublish.length === 0 ? "not_processed" : "excluded";
  const excludedKey = `volumes.${selected.length === 1 ? "this" : "some"}_${which}`;
  return (
    <div role="status" className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-t-lg border border-b-0 border-stone-200 bg-indigo-tint px-5 py-3 font-sans text-sm text-indigo">
      <strong className="font-semibold">{t("volumes.selected", { count: selected.length })}</strong>
      {excluded > 0 ? <span>{t(excludedKey, { count: excluded })}</span> : null}
      <span className="flex-1" />
      {toProcess.length > 0 ? (
        <button type="button" disabled={work.busy} onClick={() => void work.processVolumes(toProcess.map((v) => v.volumeId!))} className={SMALL}>
          {t("volumes.process_selected", { count: toProcess.length })}
        </button>
      ) : null}
      {toPublish.length > 0 ? (
        <button
          type="button"
          disabled={work.busy}
          onClick={() => onPublish(toPublish)}
          className="inline-flex h-9 items-center whitespace-nowrap rounded-md bg-indigo px-3 text-[13px] font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t("volumes.publish_selected", { count: toPublish.length })}
        </button>
      ) : null}
    </div>
  );
}

/** Whether a volume's next step is one of `ProcessedStep`'s. */
export const hasProcessedStep = (v: Row): boolean =>
  ["approved", "processing", "pages_to_check", "process_again", "waiting_sample", "ready", "failed"].includes(v.state);

/** The next step of a volume that has passed capture QC (module header). */
export function ProcessedStep({
  row,
  steward,
  candidates,
  work,
  onPublish,
}: {
  row: Row;
  steward: boolean;
  /** Who a page check can be given to, for a person who may give it. */
  candidates: ReviewerCandidates | null;
  work: VolumeWork;
  onPublish: (rows: Row[]) => void;
}) {
  const { t } = useTranslation("capture");
  const f = useFormatters();
  const muted = (text: string) => <span className="text-[13px] text-stone-500">{text}</span>;
  if (row.restricted) return muted(t("volumes.restricted_note"));
  switch (row.state) {
    case "approved":
    case "failed":
    case "process_again":
      if (row.collection === null) return muted(t("collections.none"));
      if (row.held) return muted(t("volumes.why.run_open"));
      if (!steward || !mayProcess(row)) return null;
      return (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" disabled={work.busy} onClick={() => void work.processVolumes([row.volumeId!])} className={SMALL}>
            {t(row.state === "approved" ? "next.process" : row.state === "failed" ? "next.retry_review" : "next.process_again")}
          </button>
          {row.sampleOnly ? muted(t("next.sample_only")) : null}
        </div>
      );
    case "processing":
      return muted(row.startedAt ? timed(t, "next.since", row.startedAt, f) : t("next.running"));
    case "pages_to_check":
      if (row.checkWait !== null) return muted(t(row.checkWait === "flags" ? "check.refused.flags_pending" : "volumes.why.check_waiting"));
      return (
        <div className="flex flex-wrap items-center gap-2">
          {row.flagged > 0 ? muted(t("next.flagged", { flagged: row.flagged, total: row.pages })) : null}
          {row.checker ? <span className="text-[13px] text-stone-700">{row.checker.name}</span> : null}
          {candidates && row.volumeId && row.checkId ? (
            <AssignControl action={`/admin/capture/volumes/${row.volumeId}/page-check-person`} current={row.checker?.id ?? null} candidates={candidates} />
          ) : null}
          {row.checkId ? (
            <Link to={`/admin/capture/qc/${row.volumeId}?view=check`} className={SMALL}>
              {t("next.open")}
            </Link>
          ) : null}
        </div>
      );
    case "ready":
      if (row.publishFrom === "off") return muted(t("volumes.why.not_set_up"));
      if (row.publishFrom === "run_open") return muted(t("volumes.why.run_open"));
      if (typeof row.publishFrom === "number") return muted(timed(t, "next.publish_from", row.publishFrom, f));
      return steward && mayPublish(row) ? (
        <button type="button" disabled={work.busy} onClick={() => onPublish([row])} className={SMALL}>
          {t("next.publish")}
        </button>
      ) : null;
    default:
      return null;
  }
}

/** Why a selected volume is left out, or what became of the last request on it. */
export function RowNote({ row, selected, result }: { row: Row; selected: boolean; result: RowResult | undefined }) {
  const { t } = useTranslation("capture");
  const f = useFormatters();
  let text: string | null = null;
  let refused = false;
  if (result?.step === "waiting") text = t("volumes.result.waiting");
  else if (result?.step === "publishing" || result?.step === "published" || result?.step === "processed") text = t(`volumes.result.${result.step}`);
  else if (result?.step === "process" || result?.step === "publish") {
    refused = true;
    text =
      result.step === "process"
        ? t(`volumes.process_refused.${result.reason}`)
        : result.reason === "from"
          ? result.from
            ? timed(t, "next.publish_from", result.from, f)
            : t("volumes.publish_refused.failed")
          : t(`volumes.publish_refused.${result.reason}`);
  } else if (selected) {
    const why = leftOutReason(row);
    text = why === null ? null : t(`volumes.why.${why}`);
  }
  if (text === null) return null;
  return (
    <p role={refused ? "alert" : undefined} className={`mt-1 max-w-[36ch] text-xs ${refused ? "text-madder-deep" : "text-stone-600"}`}>
      {text}
    </p>
  );
}

type MenuPlace = { top?: number; bottom?: number; right: number; maxHeight: number };

/** The space between a menu and its button, and between a menu and the window's edge. */
const MENU_GAP = 4;
/** The room a row's menu needs with its longest message, in pixels. */
const MENU_ROOM = 200;
/** The width of a row's menu, `w-64`, in pixels. */
const MENU_WIDTH = 256;

/** The place of a menu for a button at `at`: under it, or above it when there is more room there. */
export function menuPlace(at: { top: number; bottom: number; right: number }, view: { clientWidth: number; clientHeight: number }): MenuPlace {
  const right = Math.max(MENU_GAP, Math.min(view.clientWidth - at.right, view.clientWidth - MENU_WIDTH - MENU_GAP));
  const below = view.clientHeight - at.bottom - 2 * MENU_GAP;
  const above = at.top - 2 * MENU_GAP;
  return below >= MENU_ROOM || below >= above
    ? { top: at.bottom + MENU_GAP, right, maxHeight: below }
    : { bottom: view.clientHeight - at.top + MENU_GAP, right, maxHeight: above };
}

/**
 * The row's menu, which sets and clears the restricted flag. It is placed
 * on the window, not in the table: the table's frame scrolls sideways and
 * would cut off a menu opened from the last row. It opens above its
 * button when there is little room below, and is never taller than the
 * room it has. Scrolling the page or the table closes it, and so does
 * moving the focus out of it; Escape returns the focus to its button.
 */
export function RowMenu({ row }: { row: Row }) {
  const { t } = useTranslation("capture");
  const fetcher = useFetcher<{ ok: boolean; reason?: string }>();
  /** Where the open menu goes, from the window's edges; null when it is closed. */
  const [place, setPlace] = useState<MenuPlace | null>(null);
  const open = place !== null;
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const inside = (e: Event) => root.current?.contains(e.target as Node) === true;
    // A press or the focus anywhere else closes the menu. The focus is heard where it goes, not where it
    // leaves: the menu's item loses it to nothing when it is disabled while it is sent.
    const elsewhere = (e: Event) => {
      if (!inside(e)) setPlace(null);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setPlace(null);
      trigger.current?.focus();
    };
    const leave = () => setPlace(null);
    document.addEventListener("mousedown", elsewhere);
    document.addEventListener("focusin", elsewhere);
    document.addEventListener("keydown", escape);
    // Scroll events of the table's frame do not bubble; they are heard on the way down. A menu with too
    // little room scrolls inside itself, which leaves it open.
    document.addEventListener("scroll", elsewhere, true);
    window.addEventListener("resize", leave);
    return () => {
      document.removeEventListener("mousedown", elsewhere);
      document.removeEventListener("focusin", elsewhere);
      document.removeEventListener("keydown", escape);
      document.removeEventListener("scroll", elsewhere, true);
      window.removeEventListener("resize", leave);
    };
  }, [open]);
  const refused = fetcher.state === "idle" && fetcher.data !== undefined && fetcher.data?.ok !== true;
  return (
    <div ref={root} className="relative">
      <button
        ref={trigger}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("volumes.menu", { code: row.referenceCode })}
        onClick={(e) => setPlace(open ? null : menuPlace(e.currentTarget.getBoundingClientRect(), document.documentElement))}
        className="flex h-9 w-9 items-center justify-center rounded-md text-stone-500 hover:bg-stone-100 hover:text-stone-700"
      >
        <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
      </button>
      {place ? (
        <div role="menu" style={place} className="fixed z-20 w-64 overflow-y-auto rounded-lg border border-stone-200 bg-white p-2 shadow-lg">
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={row.restricted}
            disabled={fetcher.state !== "idle" || row.held}
            onClick={() =>
              void fetcher.submit(
                { restricted: !row.restricted },
                { method: "post", action: `/admin/capture/volumes/${row.volumeId}/restricted`, encType: "application/json" },
              )
            }
            className="flex w-full items-start gap-2 rounded px-2 py-1.5 text-left font-sans text-sm text-indigo hover:bg-stone-50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span aria-hidden="true" className={`mt-0.5 h-4 w-4 shrink-0 rounded border ${row.restricted ? "border-indigo bg-indigo" : "border-stone-400 bg-white"}`} />
            {t("volumes.restricted")}
          </button>
          {row.held ? <p className="px-2 py-1 text-xs text-stone-600">{t("volumes.why.run_open")}</p> : null}
          {refused ? (
            <p role="alert" className="px-2 py-1 text-xs text-madder-deep">
              {t(fetcher.data?.reason === "running" ? "volumes.process_refused.running" : "volumes.publish_refused.changed")}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Confirms that the volumes become public. */
export function PublishDialog({ rows, onCancel, onConfirm }: { rows: Row[]; onCancel: () => void; onConfirm: () => void }) {
  const { t } = useTranslation("capture");
  const count = rows.length;
  return (
    <HandlistDialogShell
      provenance={count === 1 ? rows[0].referenceCode : t("volumes.selected", { count })}
      title={t("volumes.publish_title", { count })}
      titleId="publish-volumes-title"
      onDismiss={onCancel}
      footer={
        <>
          <DialogCancelButton label={t("cancel")} onClick={onCancel} />
          <DialogConfirmButton label={t("volumes.publish_selected", { count })} onClick={onConfirm} />
        </>
      }
    >
      <p className="mt-3 text-sm leading-relaxed text-stone-700">{t("volumes.publish_body", { count })}</p>
      {count > 1 ? <p className="mt-2 text-sm leading-relaxed text-stone-700">{t("volumes.publish_keep_open")}</p> : null}
    </HandlistDialogShell>
  );
}

// @version v0.12.0
