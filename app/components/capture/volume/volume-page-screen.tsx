/**
 * Volume page — one page of a volume
 *
 * This component is the screen of one page of a volume, at
 * `/admin/capture/volumes/:volumeId/pages/:pageKey`: the original
 * photograph beside the processed page, what can be asked of the page,
 * and what happened to it. Previous and Next go through the pages in the
 * order of the published list.
 *
 * The original is the preview capture QC was made on, turned as it was
 * turned there. A volume without previews shows the processed page alone,
 * with the line the page check has for it.
 *
 * Those who may ask for changes have a new capture, with capture QC's
 * reasons and a note, and either the full image or, on a page whose full
 * image was kept, a new crop. What is chosen is marked at once, except a
 * new capture, which needs its reason first; it is sent from the volume's
 * page, together with the other changes. While a reason or a note is
 * written and not saved, leaving asks first, and so does any choice that
 * would throw them away. When nothing can be asked for, or no new capture
 * because the volume was registered from a file, a sentence says why.
 *
 * @version v0.12.0
 */
import { useEffect, useState } from "react";
import { Link, useBlocker } from "react-router";
import { useTranslation } from "react-i18next";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useReviewAccess } from "../../../lib/capture/use-review-access";
import { offeredChanges, pageAddress, volumeAddress, type VolumePageView } from "../../../lib/capture/volume-page";
import type { PageChange } from "../../../lib/pipeline/volume-changes.server";
import { useFormatters } from "../../../lib/use-formatters";
import { CAPTURE_QC_REASONS, type CaptureQcReason } from "../../../lib/validation/enums";
import { UnsavedChangesDialog } from "../../viewer/unsaved-changes-dialog";
import { ImagePane } from "../viewer/image-pane";
import { FLAG_CODES } from "../viewer/page-check-rail";
import { useVolumeChanges } from "./use-volume-changes";
import { VolumeHistory } from "./volume-history";
import { BUTTON } from "./volume-screen";

const LABELS: Record<PageChange, string> = { recapture: "check.recapture", full_image: "check.keep_full", crop_again: "check.crop_again" };
const HINTS: Record<PageChange, string> = { recapture: "volume.recapture_hint", full_image: "volume.keep_full_hint", crop_again: "volume.crop_again_hint" };

export function VolumePageScreen({ data }: { data: VolumePageView }) {
  const { t } = useTranslation("capture");
  const { formatDate } = useFormatters();
  const { volume, page } = data;
  const previews = useReviewAccess(volume.id, volume.deliveryId ?? "", volume.deliveryId !== null && volume.previews);
  const base = previews.state.status === "ready" ? previews.state.base : null;
  const withOriginal = volume.previews && (previews.state.status === "loading" || base !== null);
  const step = (key: string | null, label: string, icon: "before" | "after") => {
    const inside = (
      <>
        {icon === "before" ? <ChevronLeft className="mr-1 h-4 w-4" aria-hidden="true" /> : null}
        {label}
        {icon === "after" ? <ChevronRight className="ml-1 h-4 w-4" aria-hidden="true" /> : null}
      </>
    );
    return key === null ? <span aria-disabled="true" className={`${BUTTON} opacity-40`}>{inside}</span> : <Link to={pageAddress(volume.id, key)} className={BUTTON}>{inside}</Link>;
  };
  const drawn = { ...page, role: "single" as const };
  return (
    <div className="mx-auto max-w-7xl px-2 py-6">
      <Link to={volumeAddress(volume.id)} className="font-sans text-[13px] text-stone-600 hover:text-indigo">{volume.title}</Link>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <h1 className="min-w-0 flex-1 font-serif text-3xl font-semibold text-stone-700">{t("check.page", { n: page.position })}</h1>
        {step(data.previous, t("check.previous"), "before")}
        {step(data.next, t("check.next"), "after")}
      </div>
      {withOriginal ? null : <p className="mt-3 font-sans text-[13px] text-stone-600">{t("check.no_preview")}</p>}
      <div className="mt-4 flex flex-col overflow-hidden rounded-lg border border-stone-200 bg-stone-100 font-sans lg:flex-row">
        <div className="flex h-[70vh] min-h-96 min-w-0 flex-1">
          {withOriginal ? (
            <ImagePane
              key={`o-${page.pageKey}`}
              title={t("volume.original")}
              hint={t("volume.original_hint")}
              page={drawn}
              turns={page.quarterTurns}
              access={base ? { base, token: previews.token } : null}
            />
          ) : null}
          <ImagePane
            key={`p-${page.pageKey}`}
            title={t("volume.processed")}
            hint={volume.imagesPublishedAt === null ? t("volume.processed_not_published") : t("volume.processed_on", { date: formatDate(volume.imagesPublishedAt) })}
            page={drawn}
            turns={0}
            access={volume.imageBase ? { base: volume.imageBase, token: null } : null}
          />
        </div>
        <aside className="flex shrink-0 flex-col gap-2.5 border-t border-stone-200 bg-white p-5 text-sm text-stone-700 lg:w-80 lg:border-l lg:border-t-0">
          {[...new Set(page.flags.map((c) => ((FLAG_CODES as readonly string[]).includes(c) ? c : "unknown")))].map((code) => (
            <p key={code} className="leading-relaxed">{t(`check.flag.${code}`)}</p>
          ))}
          <Changes key={page.pageKey} data={data} />
          <h2 className="mt-3 font-serif text-xl font-semibold text-indigo">{t("volume.history_title")}</h2>
          <VolumeHistory entries={data.history} ofPage />
        </aside>
      </div>
    </div>
  );
}

/** What can be asked of the page, and what was (module header). */
function Changes({ data }: { data: VolumePageView }) {
  const { t } = useTranslation(["capture", "viewer"]);
  const { volume, page } = data;
  const { changes } = volume;
  const mark = changes.marks.find((m) => m.pageKey === page.pageKey) ?? null;
  const work = useVolumeChanges(volume.id, changes);
  /** The reason and note being written, or null when the form is closed. */
  const [draft, setDraft] = useState<{ reason: CaptureQcReason | ""; note: string } | null>(null);
  /** What was chosen while a reason or a note was written, until the person says whether to throw them away. */
  const [instead, setInstead] = useState<{ go: () => void } | null>(null);
  const open = changes.may && changes.refusal === null;
  const written = draft !== null && (draft.reason !== (mark?.reason ?? "") || draft.note !== (mark?.note ?? ""));
  const blocker = useBlocker(({ currentLocation, nextLocation }) => written && currentLocation.pathname !== nextLocation.pathname);
  useEffect(() => {
    if (!written) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [written]);

  if (!changes.may && mark === null) return null;
  const needsNote = draft?.reason === "other";
  const complete = draft !== null && draft.reason !== "" && (!needsNote || draft.note.trim() !== "");
  const ask = async (change: PageChange | null, more: { reason?: CaptureQcReason; note?: string | null } = {}) => {
    if (await work.send({ action: "mark", pageKey: page.pageKey, change, ...more })) setDraft(null);
  };
  /** Does what throws the draft away, once the person has agreed when something is written in it. */
  const orKeep = (go: () => void) => (written ? setInstead({ go }) : go());
  const why = !changes.may || changes.refusal === null ? null : changes.refusal === "not_published" && changes.marks.length > 0 ? "volume.kept" : `volume.refused.${changes.refusal}`;

  return (
    <>
      {changes.may ? <h2 className="font-serif text-xl font-semibold text-indigo">{t("volume.change_page")}</h2> : null}
      {why ? <p className="leading-relaxed">{t(why)}</p> : null}
      {open && changes.fromFile ? <p className="leading-relaxed">{t("volume.refused.registered_from_file")}</p> : null}
      {open
        ? offeredChanges(page, changes).map((change) => {
            const pressed = draft !== null ? change === "recapture" : mark?.change === change;
            return (
              <button
                key={change}
                type="button"
                aria-pressed={pressed}
                disabled={work.busy}
                onClick={() => {
                  work.clear();
                  if (change === "recapture") setDraft((was) => was ?? { reason: mark?.reason ?? "", note: mark?.note ?? "" });
                  else orKeep(() => (mark?.change === change ? setDraft(null) : void ask(change)));
                }}
                className={`min-h-11 rounded-lg px-3.5 py-2.5 text-left font-semibold leading-snug text-indigo focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo disabled:cursor-not-allowed disabled:opacity-50 ${
                  pressed ? "border-2 border-indigo bg-indigo-tint" : "border border-stone-300 bg-white hover:bg-stone-50"
                }`}
              >
                {t(LABELS[change])}
                <span className="mt-1 block text-[13px] font-normal text-stone-700">{t(HINTS[change])}</span>
              </button>
            );
          })
        : null}
      {open && draft ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (complete) void ask("recapture", { reason: draft.reason as CaptureQcReason, note: draft.note.trim() || null });
          }}
          className="flex flex-col gap-2 rounded-lg border border-stone-200 p-3"
        >
          <label className="flex flex-col gap-1 text-[13px] font-semibold">
            {t("check.reason")}
            <select
              value={draft.reason}
              disabled={work.busy}
              onChange={(e) => setDraft({ ...draft, reason: e.target.value as CaptureQcReason })}
              className="h-9 rounded-md border border-stone-300 bg-white px-2 font-normal"
            >
              <option value="">{t("check.choose_reason")}</option>
              {CAPTURE_QC_REASONS.map((r) => (
                <option key={r} value={r}>{t(`reason.${r}`)}</option>
              ))}
            </select>
          </label>
          {draft.reason ? <p className="text-[13px] text-stone-600">{t(`reason_gloss.${draft.reason}`)}</p> : null}
          <label className="flex flex-col gap-1 text-[13px] font-semibold">
            {t(needsNote ? "check.note" : "check.note_optional")}
            <textarea
              value={draft.note}
              maxLength={2000}
              rows={3}
              disabled={work.busy}
              onChange={(e) => setDraft({ ...draft, note: e.target.value })}
              className="rounded-md border border-stone-300 px-2 py-1.5 font-normal"
            />
          </label>
          <div className="flex items-center gap-4">
            <button type="submit" disabled={work.busy || !complete} className="h-9 rounded-md bg-indigo px-4 font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-50">
              {t("check.save")}
            </button>
            <button type="button" disabled={work.busy} onClick={() => orKeep(() => setDraft(null))} className="text-[13px] font-semibold text-indigo hover:underline">{t("cancel")}</button>
          </div>
        </form>
      ) : null}
      {mark ? (
        <div className="rounded-lg border border-saffron bg-saffron-tint/40 p-3 text-[13px] leading-relaxed" data-mark="">
          <span className="block text-stone-600">{t("volume.not_sent")}</span>
          <strong className="block font-semibold">{t(`volume.mark.${mark.change}`)}</strong>
          {mark.reason ? <span className="block">{t(`reason.${mark.reason}`)}</span> : null}
          {mark.note ? <span className="block whitespace-pre-line break-words">{mark.note}</span> : null}
          {open ? (
            <>
              <Link to={volumeAddress(volume.id)} className="mt-1 block font-semibold text-indigo hover:underline">{t("volume.sent_together")}</Link>
              <button type="button" disabled={work.busy} onClick={() => orKeep(() => void ask(null))} className="mt-1 font-semibold text-indigo hover:underline disabled:opacity-50">{t("volume.remove_change")}</button>
            </>
          ) : null}
        </div>
      ) : null}
      {work.refused ? <p role="alert" className="text-[13px] text-madder-deep">{t(work.refused)}</p> : null}
      <UnsavedChangesDialog
        open={blocker.state === "blocked"}
        titleLabel={t("viewer:save_status.unsaved_dialog_title")}
        bodyLabel={t("viewer:save_status.unsaved_dialog_body")}
        stayLabel={t("viewer:save_status.unsaved_dialog_stay")}
        leaveLabel={t("viewer:save_status.unsaved_dialog_leave")}
        onStay={() => blocker.reset?.()}
        onLeave={() => blocker.proceed?.()}
      />
      <UnsavedChangesDialog
        open={instead !== null}
        titleLabel={t("viewer:save_status.unsaved_dialog_title")}
        bodyLabel={t("volume.draft.body")}
        stayLabel={t("volume.draft.keep")}
        leaveLabel={t("volume.draft.discard")}
        onStay={() => setInstead(null)}
        onLeave={() => {
          setInstead(null);
          instead?.go();
        }}
      />
    </>
  );
}

// @version v0.12.0
