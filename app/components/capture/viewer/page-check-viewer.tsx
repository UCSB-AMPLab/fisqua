/**
 * Page check — the processed pages of a volume beside the originals
 *
 * This component is the check someone makes of a processed volume before
 * it is published, on the capture QC viewer's address with
 * `?view=check`. It has two views, kept in the search parameters:
 *
 *   - Flagged: the pages Fisqua flagged, one at a time (`page`), with the
 *     original capture on the left, the processed page beside it and the
 *     answers on the right (`page-check-rail.tsx`).
 *   - All pages (`show=all`): a sheet of thumbnails of every page to look
 *     at. After a volume is processed again that is only the pages that
 *     changed, and the sheet says how many did not. A page opened from
 *     the sheet can be answered like a flagged one.
 *
 * Each answer is sent as it is given, with the check's revision; the
 * server refuses it when another person has answered since, and the
 * check is then read again. When no answer comes from the server, as
 * with a lost connection, nothing is read again, since a failed read
 * would replace the page and what was written on it: it stays on screen
 * to be sent again. While an answer is being saved the page on
 * screen stays; one that was refused, or is still being written, is kept
 * under its page and named above until it is saved or discarded, and
 * leaving for another page or for the capture review at this address,
 * or closing the tab, asks first
 * (`useBlocker` and the shared unsaved-changes dialog). The
 * check can be finished once none is left, every flag on a page that is
 * not in the volume, named above, has been closed, every flagged page has an
 * answer and the person confirms having looked at every page. Going back
 * to the sheet returns to the page that was open. A finished check, one a newer run replaced, and one given to
 * another person are shown without answers to choose. While a finished
 * check waits for review, whoever may review it approves it here; the
 * volume moved on when the check was finished, so nothing in it changes,
 * and the check cannot be sent back. An earlier check of the volume is
 * shown with its pages' flags and answers and without images, with a line
 * saying so. Until the check is finished, a line says when the runner did
 * not find the fold in the volume, which no flag on a page says.
 *
 * The original is the preview the capture review was made on, read with
 * the review tiles' token and turned as that review turned it. Without
 * previews the processed page is shown alone, with a line saying so.
 * The processed pages are public at the workspace's image address as
 * soon as they are made.
 *
 * @version v0.12.0
 */
import { useEffect, useRef, useState } from "react";
import { Link, useBlocker, useRevalidator, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { ArrowLeft, ChevronLeft, ChevronRight, Flag } from "lucide-react";
import { blocksNavigation, type PageCheckAnswer, type PageCheckPage, type PageCheckView } from "../../../lib/capture/viewer";
import { useReviewAccess } from "../../../lib/capture/use-review-access";
import { answerKey, PageCheckRail, type PageDraft } from "./page-check-rail";
import { ReviewImage } from "./review-image";
import { ChangeReviewer } from "../../work/change-reviewer";
import { UnsavedChangesDialog } from "../../viewer/unsaved-changes-dialog";

const REFUSALS = [
  "not_yours", "finished", "superseded", "changed", "note_required", "reason_required", "unknown_page", "unanswered", "not_confirmed", "flags_pending", "run_open", "notes_too_long", "opening_notes_too_long",
];
const PRIMARY = "h-9 rounded-md bg-indigo px-4 text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-50";
const STEP = "inline-flex h-9 items-center gap-1 rounded-md border border-stone-200 bg-white px-3 text-[13px] font-semibold text-indigo hover:bg-stone-50 disabled:opacity-40";

/** The size of the box an image is drawn in, once the page is on screen. */
function usePaneSize() {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 400, height: 560 });
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) setSize({ width: Math.floor(width), height: Math.floor(height) });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return { ref, size };
}

export function PageCheckViewer({ data }: { data: PageCheckView }) {
  const { t } = useTranslation(["capture", "viewer", "work", "workflow"]);
  const { revalidate } = useRevalidator();
  const [params, setParams] = useSearchParams();
  const { check, volume } = data;
  const [revision, setRevision] = useState(check.revision);
  const [answers, setAnswers] = useState<Record<string, PageCheckAnswer | null>>({});
  const [busy, setBusy] = useState(false);
  /** Why the finish, or the approval, was refused, as the text's key. */
  const [refused, setRefused] = useState<string | null>(null);
  /** By page: what is being written, and why the last answer was refused. */
  const [drafts, setDrafts] = useState<Record<string, PageDraft | undefined>>({});
  const [refusals, setRefusals] = useState<Record<string, string | undefined>>({});
  const [confirmed, setConfirmed] = useState(false);
  // The check read again: what the server holds replaces what was kept here.
  useEffect(() => {
    setRevision(check.revision);
    setAnswers({});
  }, [data, check.revision]);

  const pages = data.pages.map((p) => (p.pageKey in answers ? { ...p, answer: answers[p.pageKey] } : p));
  const toLook = pages.filter((p) => p.mustLook);
  const flagged = toLook.filter((p) => p.flags.length > 0);
  const answered = flagged.filter((p) => p.answer !== null).length;
  const showAll = params.get("show") === "all" || (params.get("show") === null && flagged.length === 0);
  const list = showAll ? toLook : flagged;
  const asked = list.find((p) => String(p.position) === params.get("page")) ?? null;
  const current = asked ?? (showAll ? null : flagged.find((p) => p.answer === null) ?? flagged[0] ?? null);
  // Without `page` in the address, the flagged page on screen stays there once it is answered.
  const held = useRef<string | null>(null);
  const shown = !showAll && !asked ? flagged.find((p) => p.pageKey === held.current) ?? current : current;
  held.current = shown?.pageKey ?? null;
  const at = shown ? list.findIndex((p) => p.pageKey === shown.pageKey) : -1;
  const canAnswer = check.mayAnswer && !check.finished && !check.superseded;
  const unsaved = canAnswer ? pages.filter((p) => drafts[p.pageKey] !== undefined || refusals[p.pageKey] !== undefined) : [];
  const outside = check.finished || check.superseded ? [] : data.outside.filter((o) => !o.closed && !answers[o.pageKey]);
  const complete = answered === flagged.length && outside.length === 0 && !check.flagsPending;

  // Leaving asks first while an answer is written, refused or being saved.
  const leaving = busy || unsaved.length > 0;
  const blocker = useBlocker(({ currentLocation, nextLocation }) => blocksNavigation(leaving, currentLocation, nextLocation));
  useEffect(() => {
    if (!leaving || typeof window === "undefined") return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [leaving]);

  const previews = useReviewAccess(volume.id, data.deliveryId ?? "", data.deliveryId !== null && data.previews);
  const previewBase = previews.state.status === "ready" ? previews.state.base : null;
  const withOriginal = data.previews && (previews.state.status === "loading" || previewBase !== null);

  const go = (next: { show?: string | null; page?: number | null }) => {
    const p = new URLSearchParams(params);
    for (const [key, value] of Object.entries(next)) {
      if (value === null || value === undefined) p.delete(key);
      else p.set(key, String(value));
    }
    setParams(p, { replace: true, preventScrollReset: true });
  };

  /** What the server answered, or null when it gave no answer of its own: no connection, or an error page. */
  const send = async (path: string, body: object): Promise<{ ok: boolean; reason?: string; revision?: number } | null> => {
    try {
      const res = await fetch(`/admin/capture/volumes/${encodeURIComponent(volume.id)}/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ checkId: check.id, ...body }),
      });
      const out = (await res.json()) as { ok: boolean; reason?: string; revision?: number } | null;
      return typeof out?.ok === "boolean" ? out : null;
    } catch {
      return null;
    }
  };
  const say = (reason: string | undefined) => (reason && REFUSALS.includes(reason) ? reason : "failed");

  const settle = (pageKey: string) => {
    setDrafts((was) => ({ ...was, [pageKey]: undefined }));
    setRefusals((was) => ({ ...was, [pageKey]: undefined }));
  };

  const answer = async (page: Pick<PageCheckPage, "pageKey">, given: PageCheckAnswer | null) => {
    setBusy(true);
    setRefusals((was) => ({ ...was, [page.pageKey]: undefined }));
    const out = await send("page-answers", { revision, pageKey: page.pageKey, answer: given?.answer ?? null, reason: given?.reason ?? null, note: given?.note ?? null });
    setBusy(false);
    if (out?.ok) {
      setRevision(out.revision ?? revision + 1);
      setAnswers((was) => ({ ...was, [page.pageKey]: given }));
      settle(page.pageKey);
      return;
    }
    setRefusals((was) => ({ ...was, [page.pageKey]: say(out?.reason) }));
    if (out !== null) void revalidate();
  };

  const finish = async () => {
    setBusy(true);
    setRefused(null);
    const out = await send("page-check", { revision, confirmed: true });
    setBusy(false);
    if (out === null) {
      setRefused("check.refused.failed");
      return;
    }
    if (!out.ok) {
      setRefused(`check.refused.${say(out.reason)}`);
      setConfirmed(false);
    }
    void revalidate();
  };

  const approve = async () => {
    setBusy(true);
    setRefused(null);
    const out = await send("page-check", { approve: data.approve });
    setBusy(false);
    if (out === null) {
      setRefused("check.refused.failed");
      return;
    }
    if (!out.ok) setRefused(`viewer.review_refused.${out.reason === "changed" ? "changed" : "other"}`);
    void revalidate();
  };

  const finishButton = canAnswer ? (
    <button type="button" disabled={busy || !complete || !confirmed || unsaved.length > 0} onClick={() => void finish()} className={PRIMARY}>
      {t("check.finish")}
    </button>
  ) : null;
  const approval = data.approve ? (
    <>
      <span className="text-[13px] font-semibold text-stone-700">{t("work:state.in_review")}</span>
      <button type="button" disabled={busy} onClick={() => void approve()} className={PRIMARY}>
        {t("workflow:action.approve")}
      </button>
    </>
  ) : null;
  const status = check.finished
    ? t(`check.ended.${check.outcome}`)
    : check.superseded
      ? t("check.refused.superseded")
      : check.flagsPending
        ? t("check.refused.flags_pending")
        : !check.mayAnswer
          ? t("check.refused.not_yours")
          : null;
  // Back on the sheet, the page that was open has the focus and is in view.
  const sheet = useRef<HTMLUListElement>(null);
  const opened = useRef<string | null>(null);
  const onSheet = showAll && !shown;
  if (showAll && shown) opened.current = shown.pageKey;
  useEffect(() => {
    if (!onSheet || opened.current === null) return;
    const el = Array.from(sheet.current?.querySelectorAll<HTMLElement>("[data-page]") ?? []).find((b) => b.dataset.page === opened.current);
    opened.current = null;
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: "center" });
  }, [onSheet]);
  const nameOf = (p: PageCheckPage) =>
    [t("check.open_page", { n: p.position }), p.flags.length > 0 ? t("check.flag_mark") : null, p.answer ? t(answerKey(p.answer.answer)) : null].filter(Boolean).join(", ");
  const segment = (on: boolean) => `h-9 px-3.5 text-[13px] font-semibold disabled:opacity-50 ${on ? "bg-indigo-tint text-indigo" : "bg-white text-stone-700 hover:bg-stone-50"}`;

  return (
    <div className="flex h-full min-w-0 flex-col bg-white font-sans">
      <header className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-stone-200 px-5 py-3 text-sm">
        <Link to={data.worker ? "/admin/capture/volumes" : "/"} aria-label={t(data.worker ? "check.back" : "check.back_home")} className="text-stone-500 hover:text-indigo">
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        </Link>
        <span className="font-mono text-[13px] text-indigo">{volume.referenceCode}</span>
        <h1 className="min-w-0 truncate font-serif text-base text-stone-700">{volume.title}</h1>
        <span className="flex-1" />
        <div className="flex overflow-hidden rounded-lg border border-stone-300">
          <button type="button" aria-pressed={!showAll} disabled={busy} onClick={() => go({ show: "flagged", page: null })} className={segment(!showAll)}>
            {t("check.flagged")} {flagged.length}
          </button>
          <button type="button" aria-pressed={showAll} disabled={busy} onClick={() => go({ show: "all", page: null })} className={segment(showAll)}>
            {t("check.all")} {toLook.length}
          </button>
        </div>
        {flagged.length > 0 ? <span className="text-[13px] text-stone-600">{t("check.answered", { done: answered, total: flagged.length })}</span> : null}
        {finishButton}
        {approval}
      </header>
      {status ? <p role="status" className="border-b border-stone-200 bg-stone-50 px-5 py-2.5 text-sm text-stone-700">{status}</p> : null}
      {check.earlier ? <p className="border-b border-stone-200 px-5 py-2.5 text-sm text-stone-700">{t("check.earlier")}</p> : null}
      {check.foldNotFound && !check.finished ? <p role="status" className="border-b border-stone-200 bg-saffron-tint px-5 py-2.5 text-sm text-stone-700">{t("check.fold_not_found")}</p> : null}
      <ChangeReviewer change={data.reviewerChange} showReviewer className="border-b border-stone-200 px-5 py-2.5" />
      {refused !== null ? <p role="alert" className="border-b border-stone-200 px-5 py-2.5 text-sm text-madder-deep">{t(refused)}</p> : null}
      {outside.map((o) => (
        <div key={o.pageKey} role="status" className="flex flex-wrap items-center gap-3 border-b border-stone-200 bg-saffron-tint px-5 py-2.5 text-sm text-stone-700">
          <span className="break-all">{t("check.outside", { page: o.pageKey })}</span>
          {canAnswer ? (
            <button type="button" disabled={busy} onClick={() => void answer(o, { answer: "fine", reason: null, note: null })} className="font-semibold text-indigo hover:underline disabled:opacity-50">
              {t("check.close_flag")}
            </button>
          ) : null}
          {refusals[o.pageKey] ? <span role="alert" className="text-madder-deep">{t(`check.refused.${refusals[o.pageKey]}`)}</span> : null}
        </div>
      ))}
      {unsaved.filter((p) => p.pageKey !== shown?.pageKey).map((p) => (
        <p key={p.pageKey} role="status" className="flex flex-wrap items-center gap-3 border-b border-stone-200 px-5 py-2 text-sm text-madder-deep">
          {t("check.unsaved", { n: p.position })}
          <button
            type="button"
            disabled={busy}
            onClick={() => go({ show: !showAll && flagged.includes(p) ? "flagged" : "all", page: p.position })}
            className="font-semibold text-indigo hover:underline disabled:opacity-50"
          >
            {t("check.open_page", { n: p.position })}
          </button>
        </p>
      ))}
      {canAnswer && !check.flagsPending ? (
        // Hidden, not removed, once the check can be finished: the button beside the tick would move as it is ticked.
        <p className={`border-b border-stone-200 px-5 py-2 text-[13px] text-stone-600 ${complete && confirmed ? "invisible" : ""}`}>{t("check.finish_needs")}</p>
      ) : null}

      {shown ? (
        <div className="flex min-h-0 flex-1 bg-stone-100">
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex items-center gap-2 px-4 pt-3">
              {showAll ? (
                <button type="button" disabled={busy} onClick={() => go({ page: null })} className={STEP}>{t("check.back_to_sheet")}</button>
              ) : null}
              <span className="flex-1" />
              <button type="button" disabled={busy || at <= 0} onClick={() => go({ page: list[at - 1].position })} className={STEP}>
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                {t("check.previous")}
              </button>
              <button type="button" disabled={busy || at >= list.length - 1} onClick={() => go({ page: list[at + 1].position })} className={STEP}>
                {t("check.next")}
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            {withOriginal || check.earlier ? null : <p className="px-4 pt-3 text-[13px] text-stone-600">{t("check.no_preview")}</p>}
            <div className="flex min-h-0 flex-1">
              {withOriginal ? (
                <Pane
                  key={`o-${shown.pageKey}`}
                  title={t("check.original")}
                  page={shown}
                  turns={shown.quarterTurns}
                  access={previewBase ? { base: previewBase, token: previews.token } : null}
                />
              ) : null}
              {check.earlier ? null : (
                <Pane
                  key={`p-${shown.pageKey}`}
                  title={t("check.processed")}
                  page={shown}
                  turns={0}
                  access={data.imageBase ? { base: data.imageBase, token: null } : null}
                />
              )}
            </div>
          </div>
          <PageCheckRail
            key={shown.pageKey}
            page={shown}
            busy={busy}
            refused={refusals[shown.pageKey] ? t(`check.refused.${refusals[shown.pageKey]}`) : null}
            draft={drafts[shown.pageKey] ?? null}
            onDraft={(draft) => setDrafts((was) => ({ ...was, [shown.pageKey]: draft }))}
            onDiscard={() => settle(shown.pageKey)}
            onAnswer={canAnswer ? (given) => void answer(shown, given) : null}
          />
        </div>
      ) : showAll ? (
        <div className="min-h-0 flex-1 overflow-y-auto bg-stone-100 px-5 py-4">
          {check.finished ? null : <p className="text-sm text-stone-700">{t("check.sheet_help")}</p>}
          {data.unchanged > 0 ? <p className="mt-1 text-sm text-stone-700">{t("check.unchanged", { count: data.unchanged })}</p> : null}
          <ul ref={sheet} aria-label={t("check.all")} className="mt-4 grid grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-3">
            {toLook.map((p) => (
              <li key={p.pageKey}>
                <button
                  type="button"
                  data-page={p.pageKey}
                  aria-label={nameOf(p)}
                  onClick={() => go({ show: "all", page: p.position })}
                  className="block w-full rounded-md border border-stone-200 bg-white p-2 text-left hover:border-indigo focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo"
                >
                  {check.earlier ? null : (
                    <span className="flex h-40 items-center justify-center bg-stone-50">
                      {data.imageBase ? (
                        <img
                          src={`${data.imageBase}${encodeURIComponent(p.pageKey)}/full/200,/0/default.jpg`}
                          alt=""
                          loading="lazy"
                          decoding="async"
                          className="max-h-40 max-w-full object-contain"
                        />
                      ) : null}
                    </span>
                  )}
                  <span className="mt-1.5 flex items-center gap-1.5 text-xs text-stone-700">
                    <span className="font-semibold tabular-nums">{p.position}</span>
                    {p.flags.length > 0 ? (
                      <span className="inline-flex items-center gap-1 text-saffron-deep">
                        <Flag className="h-3 w-3" aria-hidden="true" />
                        {t("check.flag_mark")}
                      </span>
                    ) : null}
                  </span>
                  {p.answer ? <span className="mt-0.5 block text-xs text-stone-600">{t(answerKey(p.answer.answer))}</span> : null}
                </button>
              </li>
            ))}
          </ul>
          {canAnswer ? (
            <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-stone-200 pt-4">
              <label className="flex items-center gap-2.5 text-sm text-stone-700">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(e) => setConfirmed(e.target.checked)}
                  className="h-[18px] w-[18px] rounded border-stone-400 text-indigo focus:ring-indigo"
                />
                {t("check.confirm")}
              </label>
              {finishButton}
            </div>
          ) : null}
        </div>
      ) : (
        <p className="px-5 py-8 text-sm text-stone-600">{t("check.no_flags")}</p>
      )}

      <UnsavedChangesDialog
        open={blocker.state === "blocked"}
        titleLabel={t("viewer:save_status.unsaved_dialog_title")}
        bodyLabel={t("viewer:save_status.unsaved_dialog_body")}
        stayLabel={t("viewer:save_status.unsaved_dialog_stay")}
        leaveLabel={t("viewer:save_status.unsaved_dialog_leave")}
        onStay={() => blocker.reset?.()}
        onLeave={() => blocker.proceed?.()}
      />
    </div>
  );
}

function Pane({
  title,
  page,
  turns,
  access,
}: {
  title: string;
  page: PageCheckPage;
  turns: number;
  access: { base: string; token: (() => string | null) | null } | null;
}) {
  const { ref, size } = usePaneSize();
  const { t } = useTranslation("capture");
  return (
    <figure className="flex min-w-0 flex-1 flex-col p-4">
      <figcaption className="mb-2.5 text-center text-[13px] font-semibold text-stone-700">{title}</figcaption>
      <div ref={ref} className="flex min-h-0 flex-1 items-center justify-center overflow-hidden">
        <ReviewImage
          image={{ captureId: page.pageKey, role: page.role, pageKey: page.pageKey }}
          n={page.position}
          label={`${title}, ${t("check.page", { n: page.position })}`}
          width={size.width}
          height={size.height}
          quarterTurns={turns}
          access={access}
        />
      </div>
    </figure>
  );
}

// @version v0.12.0
