/**
 * Volume page — what happened, one entry after another
 *
 * This component puts the entries of a volume's history, or of one of its
 * pages, into sentences, with their time and the person when one is
 * stored. An entry of processing says in words what the settings did.
 * `ofPage` chooses the sentences about one page.
 *
 * @version v0.12.0
 */
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { HistoryEntry } from "../../../lib/capture/volume-page";
import { problemLabelKey } from "../../../lib/qc-problems";
import { useFormatters } from "../../../lib/use-formatters";

/** An entry's sentence, and what is said under it. */
export function entryText(t: TFunction, e: HistoryEntry, ofPage: boolean): { title: string; details: string[]; note: string | null } {
  const h = (key: string, values: Record<string, unknown> = {}) => t(`volume.history.${key}`, values);
  const say = (title: string, details: Array<string | null> = [], note: string | null = null) => ({ title, details: details.filter((d): d is string => d !== null), note });
  switch (e.kind) {
    case "delivered":
      return say(ofPage ? h("photographed") : h(e.again ? "delivered_again" : "delivered", { count: e.openings }));
    case "capture_qc":
      return say(h("capture_qc", { done: e.approved + e.rejected + e.excluded, total: e.openings }), [h("qc_counts", { approved: e.approved, rejected: e.rejected, excluded: e.excluded })]);
    case "processed": {
      if (e.status !== "done") return say(h(e.status === "running" ? "processing" : "process_failed"));
      // A page kept whole was not cropped, whatever the settings of the volume.
      const settings = e.settings.filter((s) => !(ofPage && e.whole > 0 && (s === "crop" || s === "crop_black")));
      const whole = e.whole === 0 ? null : ofPage ? h("page_whole") : h("whole", { count: e.whole });
      return say(ofPage ? h("page_processed") : h("processed", { count: e.pages }), [...settings.map((s) => t(`volume.setting.${s}`)), whole]);
    }
    case "checked":
      if (e.outcome === "accepted" && e.person === null) return say(h("checked_unchanged"));
      return say(h(`checked_${e.outcome}`), [e.answered > 0 ? h("answered", { count: e.answered }) : null]);
    case "changes_sent":
      return say(e.pages === 0 ? h("sent_newer") : h(e.outcome === "recapture" ? "sent_recapture" : "sent_process_again", { count: e.pages }));
    case "answered":
      return say(h(`${e.asked ? "asked" : "answer"}.${e.answer}`), [e.reason ? h("reason", { reason: t(`reason.${e.reason}`) }) : null], e.note);
    case "capture_asked": {
      const why = e.reason ? t(`reason.${e.reason}`) : e.problem ? t(problemLabelKey(e.problem)) : null;
      return say(ofPage || e.position === null ? h("capture_asked") : h("capture_asked_page", { n: e.position }), [why === null ? null : h("reason", { reason: why })], e.note);
    }
    case "capture_withdrawn":
      return say(ofPage || e.position === null ? h("capture_withdrawn") : h("capture_withdrawn_page", { n: e.position }));
    case "published":
      return say(h("published"));
  }
}

const peopleOf = (e: HistoryEntry) => (e.kind === "capture_qc" ? e.people.join(", ") : e.person);

export function VolumeHistory({ entries, ofPage = false }: { entries: HistoryEntry[]; ofPage?: boolean }) {
  const { t } = useTranslation("capture");
  const { formatDate, formatDateTime } = useFormatters();
  if (entries.length === 0) return <p className="font-sans text-sm text-stone-600">{t("volume.history_empty")}</p>;
  return (
    <ol className={ofPage ? "flex flex-col gap-3 font-sans text-[13px]" : "rounded-lg border border-stone-200 bg-white font-sans text-sm"}>
      {entries.map((e, i) => {
        const { title, details, note } = entryText(t, e, ofPage);
        const people = peopleOf(e);
        return (
          <li key={i} className={ofPage ? "" : "grid grid-cols-[190px_1fr] gap-4 border-b border-stone-100 px-5 py-3.5 last:border-b-0"}>
            <time dateTime={new Date(e.at).toISOString()} className={ofPage ? "block text-stone-600" : "text-[13px] tabular-nums text-stone-600"}>
              {ofPage ? formatDate(e.at) : formatDateTime(e.at)}
            </time>
            <div>
              <p className="font-semibold text-stone-700">{title}</p>
              {details.length > 0 ? <p className="mt-0.5 text-[13px] text-stone-600">{details.join(" ")}</p> : null}
              {note ? <p className="mt-0.5 whitespace-pre-line break-words text-[13px] text-stone-600">{note}</p> : null}
              {people ? <p className="mt-0.5 text-[13px] text-stone-600">{people}</p> : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

// @version v0.12.0
