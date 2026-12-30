/**
 * Page check — the answers for one page
 *
 * This component is the column on the right of the page check: why
 * Fisqua flagged the page, in a sentence for each of the runner's codes
 * (a general one for a code it does not know), and the four answers. The
 * page is fine and keeping the full image are saved when they are
 * chosen; on a page whose full image was kept before, cropping it again
 * takes the place of keeping it. A new capture needs a reason, with a
 * note when the reason is another, and accepting a defect needs a note,
 * so those two open a small form with its own Save. The page check keeps
 * what is written there (`draft`), so that it is still there after the
 * person has looked at another page; Discard leaves the saved answer,
 * which is shown above the form meanwhile, since another person may have
 * given it after this one began to write.
 *
 * On a volume registered from a file (`fromFile`) a new capture is not
 * offered, and a sentence says why. One asked for before stays in view,
 * disabled, until another answer takes its place or it is removed.
 *
 * Without `onAnswer` the answers are read-only, for a check that has
 * ended or belongs to another person. The answer given is then marked as
 * it was given, also where it has since changed whether the page's full
 * image is kept. What this person was writing when the check ended is
 * shown below, as not saved.
 *
 * @version v0.12.0
 */
import { useTranslation } from "react-i18next";
import type { PageCheckAnswer, PageCheckPage } from "../../../lib/capture/viewer";
import { CAPTURE_QC_REASONS, type CaptureQcReason, type PageAnswer } from "../../../lib/validation/enums";

/** The runner's codes that have a sentence of their own. */
export const FLAG_CODES = [
  "fold_cut_withheld", "fold_cut_degenerate", "undersized_vs_volume", "undersized_input", "seam_lines_vetoed",
  "cuts_vetoed", "wider_than_prior", "no_page_mask", "mask_lost", "render_review",
] as const;

const NAMES: Record<PageAnswer, string> = { fine: "check.fine", full_image: "check.keep_full", crop_again: "check.crop_again", recapture: "check.recapture", defect: "check.defect" };
const HINTS: Partial<Record<PageAnswer, string>> = { full_image: "check.keep_full_hint", crop_again: "check.crop_again_hint", recapture: "check.recapture_hint" };
export const answerKey = (answer: PageAnswer) => NAMES[answer];

/** An answer being written in the form, not saved yet. */
export interface PageDraft {
  answer: "recapture" | "defect";
  reason: CaptureQcReason | "";
  note: string;
}

export function PageCheckRail({
  page,
  fromFile,
  busy,
  refused,
  draft,
  onDraft,
  onDiscard,
  onAnswer,
}: {
  page: PageCheckPage;
  /** The volume was registered from a file, so there is no scanner to ask for a new capture. */
  fromFile: boolean;
  busy: boolean;
  /** The sentence of the last refusal. */
  refused: string | null;
  draft: PageDraft | null;
  onDraft: (draft: PageDraft) => void;
  /** Leaves the draft, or the answer that was refused. */
  onDiscard: () => void;
  onAnswer: ((answer: PageCheckAnswer | null) => void) | null;
}) {
  const { t } = useTranslation("capture");
  const given = page.answer;
  const { answer: drafting, reason, note } = draft ?? { answer: null, reason: given?.reason ?? ("" as const), note: given?.note ?? "" };
  const offered: PageAnswer = page.fullImage ? "crop_again" : "full_image";
  const other = given && (given.answer === "full_image" || given.answer === "crop_again") && given.answer !== offered ? given.answer : null;
  const edges = other === null ? [offered] : onAnswer ? [offered, other] : [other];
  const answers: PageAnswer[] = ["fine", ...edges, ...(fromFile && given?.answer !== "recapture" ? [] : (["recapture"] as const)), "defect"];
  const flags = [...new Set(page.flags.map((c) => ((FLAG_CODES as readonly string[]).includes(c) ? c : "unknown")))];
  const needsNote = drafting === "defect" || reason === "other";
  const complete = (drafting === "defect" || reason !== "") && (!needsNote || note.trim() !== "");

  const choose = (answer: PageAnswer) => {
    if (answer === "recapture" || answer === "defect") {
      onDraft({ answer, reason, note });
      return;
    }
    onAnswer?.({ answer, reason: null, note: null });
  };

  return (
    <aside className="flex w-[336px] shrink-0 flex-col gap-2.5 overflow-y-auto border-l border-stone-200 bg-white p-5 font-sans text-sm text-stone-700">
      <h2 className="font-serif text-xl font-semibold text-indigo">{t("check.page", { n: page.position })}</h2>
      {flags.map((code) => (
        <p key={code} className="leading-relaxed">{t(`check.flag.${code}`)}</p>
      ))}
      {answers.map((answer) => {
        const pressed = (onAnswer === null || drafting === null ? given?.answer : drafting) === answer;
        const withheld = fromFile && answer === "recapture";
        const hint = withheld ? undefined : HINTS[answer];
        return (
          <button
            key={answer}
            type="button"
            aria-pressed={pressed}
            disabled={busy || onAnswer === null || withheld}
            onClick={() => choose(answer)}
            className={`min-h-11 rounded-lg px-3.5 py-2.5 text-left font-semibold leading-snug text-indigo focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo disabled:cursor-not-allowed ${
              pressed ? "border-2 border-indigo bg-indigo-tint" : "border border-stone-300 bg-white hover:bg-stone-50 disabled:opacity-50"
            }`}
          >
            {t(NAMES[answer])}
            {hint ? <span className="mt-1 block text-[13px] font-normal text-stone-700">{t(hint)}</span> : null}
          </button>
        );
      })}
      {fromFile && onAnswer ? <p className="leading-relaxed">{t("volume.refused.registered_from_file")}</p> : null}
      {drafting && given && onAnswer ? (
        <div data-saved="" className="rounded-lg bg-stone-50 p-3 text-[13px] leading-relaxed">
          <span className="block text-stone-600">{t("check.saved_answer")}</span>
          <strong className="block font-semibold">{t(NAMES[given.answer])}</strong>
          {given.reason ? <span className="block">{t(`reason.${given.reason}`)}</span> : null}
          {given.note}
        </div>
      ) : null}
      {draft && drafting && onAnswer ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!complete) return;
            onAnswer({ answer: drafting, reason: drafting === "recapture" ? (reason as CaptureQcReason) : null, note: note.trim() || null });
          }}
          className="flex flex-col gap-2 rounded-lg border border-stone-200 p-3"
        >
          {drafting === "recapture" ? (
            <label className="flex flex-col gap-1 text-[13px] font-semibold">
              {t("check.reason")}
              <select
                value={reason}
                disabled={busy}
                onChange={(e) => onDraft({ ...draft, reason: e.target.value as CaptureQcReason })}
                className="h-9 rounded-md border border-stone-300 bg-white px-2 font-normal"
              >
                <option value="">{t("check.choose_reason")}</option>
                {CAPTURE_QC_REASONS.map((r) => (
                  <option key={r} value={r}>{t(`reason.${r}`)}</option>
                ))}
              </select>
            </label>
          ) : null}
          <label className="flex flex-col gap-1 text-[13px] font-semibold">
            {t(needsNote ? "check.note" : "check.note_optional")}
            <textarea
              value={note}
              maxLength={2000}
              rows={3}
              disabled={busy}
              onChange={(e) => onDraft({ ...draft, note: e.target.value })}
              className="rounded-md border border-stone-300 px-2 py-1.5 font-normal"
            />
          </label>
          <button
            type="submit"
            disabled={busy || !complete}
            className="h-9 self-start rounded-md bg-indigo px-4 font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t("check.save")}
          </button>
        </form>
      ) : given && (given.reason || given.note) ? (
        <p className="rounded-lg bg-stone-50 p-3 text-[13px] leading-relaxed">
          {given.reason ? <strong className="block font-semibold">{t(`reason.${given.reason}`)}</strong> : null}
          {given.note}
        </p>
      ) : null}
      {draft && drafting && onAnswer === null ? (
        <div data-draft="" className="rounded-lg border border-stone-200 p-3 text-[13px] leading-relaxed">
          <span className="block text-madder-deep">{t("check.unsaved", { n: page.position })}</span>
          <strong className="block font-semibold">{t(NAMES[drafting])}</strong>
          {drafting === "recapture" && reason ? <span className="block">{t(`reason.${reason}`)}</span> : null}
          {note}
        </div>
      ) : null}
      {onAnswer && (drafting || refused) ? (
        <button type="button" disabled={busy} onClick={onDiscard} className="self-start text-[13px] font-semibold text-indigo hover:underline disabled:opacity-50">
          {t("check.discard")}
        </button>
      ) : given && onAnswer ? (
        <button type="button" disabled={busy} onClick={() => onAnswer(null)} className="self-start text-[13px] font-semibold text-indigo hover:underline disabled:opacity-50">
          {t("check.clear")}
        </button>
      ) : null}
      {refused ? <p role="alert" className="text-[13px] text-madder-deep">{refused}</p> : null}
    </aside>
  );
}

// @version v0.12.0
