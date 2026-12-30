/**
 * Capture QC Viewer — The Review Bar
 *
 * This component draws, under the viewer's top bar, the capture QC
 * review that holds the volume's current delivery (`ViewerReview`): its
 * state, whose it is ("Assigned to you" for the doer), and the line that
 * nothing goes to the scanner during the review. The doer's "Finish the
 * review" opens the summary: the openings approved, rejected for retake,
 * excluded and undecided, a link to review the rejections (the viewer's
 * Rejected filter), the note on how the set goes to the scanner, and
 * "Send to the scanner", which is enabled once no opening is undecided
 * and every change is saved. A reviewer, while the review is in review,
 * approves it or sends it back with a note. Each move posts JSON to
 * `/admin/capture/volumes/:volumeId/qc-task` with the task's write id
 * (the latest the drafts route answered, else the page's), and the page
 * reads the volume again after it; a refusal is shown by its reason.
 * Before Send, the bar has the decision queue send what still waits
 * (`settle`), and sends nothing while a change stays unsaved.
 *
 * @version v0.12.0
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useRevalidator } from "react-router";
import type { ViewerReview } from "../../../lib/capture/viewer";
import { accessRefusalKey } from "../../../lib/access-refusal";
import { ChangeReviewer } from "../../work/change-reviewer";

export interface QcReviewBarProps {
  volumeId: string;
  review: ViewerReview;
  counts: { approved: number; rejected: number; excluded: number; undecided: number };
  /** Every change is saved: nothing waits in the decision queue. */
  saved: boolean;
  /** Sends what waits in the decision queue; true when nothing is left unsaved. */
  settle?: () => Promise<boolean>;
  onShowRejected: () => void;
}

/** The refusals the bar explains by name; any other reads as "other". */
const REFUSALS = ["not_done", "changed", "run_started", "delivery_changed", "drafts_changed", "too_large"];

const BUTTON = "h-7 rounded px-3 font-semibold disabled:cursor-not-allowed disabled:opacity-40";

export function QcReviewBar({ volumeId, review, counts, saved, settle, onShowRejected }: QcReviewBarProps) {
  const { t } = useTranslation(["capture", "work", "workflow"]);
  const revalidator = useRevalidator();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [sendingBack, setSendingBack] = useState(false);

  async function move(intent: "send" | "approve" | "send_back") {
    setBusy(true);
    setRefused(null);
    try {
      // A change still waiting in the queue, a request's removal among
      // them, is sent before the review; while one stays unsaved, nothing
      // is sent.
      if (intent === "send" && settle && !(await settle())) return;
      const res = await fetch(`/admin/capture/volumes/${encodeURIComponent(volumeId)}/qc-task`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ intent, writeId: review.writeId, ...(intent === "send_back" ? { note } : {}) }),
      });
      const body = (await res.json().catch(() => null)) as { ok?: boolean; reason?: string } | null;
      if (!res.ok || !body?.ok) setRefused(body?.reason ?? "refused");
      else {
        setOpen(false);
        setSendingBack(false);
      }
    } catch {
      setRefused("network");
    } finally {
      setBusy(false);
      revalidator.revalidate();
    }
  }

  const drafting = review.isDoer && review.state !== "in_review";
  const who = review.isDoer ? t("capture:assignedToYou") : (review.assignee?.name ?? t("work:card.not_assigned"));

  return (
    <section aria-label={t("work:kind.capture.qc")} className="shrink-0 border-b border-stone-200 bg-parchment px-3 py-2 font-sans text-xs text-stone-700">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-semibold">{t(`work:state.${review.state}`)}</span>
        <span>{who}</span>
        {drafting ? <span className="text-stone-500">{t("capture:duringPass")}</span> : null}
        <span className="flex-1" />
        {drafting ? (
          <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className={`${BUTTON} bg-indigo text-parchment hover:bg-indigo-deep`}>
            {t("capture:finish")}
          </button>
        ) : null}
        {review.mayReview ? (
          <>
            <button type="button" disabled={busy} onClick={() => void move("approve")} className={`${BUTTON} bg-indigo text-parchment hover:bg-indigo-deep`}>
              {t("workflow:action.approve")}
            </button>
            <button type="button" disabled={busy} onClick={() => setSendingBack((v) => !v)} aria-expanded={sendingBack} className={`${BUTTON} border border-stone-200 bg-white text-indigo hover:bg-stone-50`}>
              {t("capture:sendBack")}
            </button>
          </>
        ) : null}
      </div>

      <ChangeReviewer change={review.reviewerChange} showReviewer />

      {sendingBack ? (
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1">
            <span className="font-semibold">{t("capture:sendBackNote")}</span>
            <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={2000} className="w-96 rounded border border-stone-200 p-1 text-xs" />
          </label>
          <button type="button" disabled={busy || note.trim().length === 0} onClick={() => void move("send_back")} className={`${BUTTON} bg-indigo text-parchment hover:bg-indigo-deep`}>
            {t("capture:sendBack")}
          </button>
        </div>
      ) : null}

      {open && drafting ? (
        <div className="mt-2 rounded-md border border-stone-200 bg-white p-3">
          <h2 className="font-serif text-[15px] text-stone-800">{t("capture:sumTitle")}</h2>
          <dl className="mt-2 grid grid-cols-[auto_auto] gap-x-4 gap-y-1">
            <dt>{t("capture:approved")}</dt>
            <dd className="tabular-nums">{counts.approved}</dd>
            <dt>{t("capture:rejected")}</dt>
            <dd className="tabular-nums">{counts.rejected}</dd>
            <dt>{t("capture:excluded")}</dt>
            <dd className="tabular-nums">{counts.excluded}</dd>
            <dt>{t("capture:undecided")}</dt>
            <dd className="tabular-nums">{counts.undecided}</dd>
          </dl>
          {counts.rejected > 0 ? (
            <button type="button" onClick={onShowRejected} className="mt-2 font-semibold text-indigo underline">
              {t("capture:reviewRejections", { count: counts.rejected })}
            </button>
          ) : null}
          <p className="mt-2 text-stone-600">{t("capture:sendNote")}</p>
          <button
            type="button"
            disabled={busy || counts.undecided > 0 || !saved}
            onClick={() => void move("send")}
            className={`${BUTTON} mt-2 bg-indigo text-parchment hover:bg-indigo-deep`}
          >
            {t("capture:send")}
          </button>
        </div>
      ) : null}

      {refused ? (
        <p role="alert" className="mt-2 rounded-md bg-saffron-tint px-3 py-2 text-saffron-deep">
          {t(accessRefusalKey(refused) ?? `capture:viewer.review_refused.${REFUSALS.includes(refused) ? refused : "other"}`)}
        </p>
      ) : null}
    </section>
  );
}

// @version v0.12.0
