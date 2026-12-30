/**
 * RetakeDialog — acting on a retake request
 *
 * This dialog opens over the Retakes list for one request filed from a
 * page flag, in one of three modes:
 *
 *   - `send` asks for the new image. For a replacement it says what the
 *     operator captures. For a missing page it shows the pages of the
 *     flagged opening with the page on each side, a button at each gap a
 *     page can go in, and then the entries at the gap chosen, one of
 *     which the page joins. A gap with one entry takes it; a volume with
 *     no entry there takes none;
 *   - `place` names the pages already inserted and asks which entry they
 *     join;
 *   - `withdraw` confirms closing the request, the one place madder is
 *     used.
 *
 * It posts to the Retakes action and closes once the action has
 * answered; a refusal is shown in it. A gap, and the entry an inserted
 * page joins, are posted with the volume's pages revision as it was when
 * the dialog opened, so a choice made before the pages moved, or before
 * another page was placed, is refused. The inserted pages shown are
 * posted too, since an edit of the outline can change which come next
 * without moving the pages. A volume no Captua unit handed
 * over has nothing to send to, so in place of sending, the dialog shows
 * the command an operator runs to register the new image, with the
 * request, the page or gap and the entry filled in.
 *
 * Escape and Cancel close it. Focus moves into the dialog when it opens
 * and back to the button that opened it when it closes.
 *
 * @version v0.12.0
 */
import { useEffect, useRef, useState } from "react";
import { useFetcher } from "react-router";
import { useTranslation } from "react-i18next";
import type { RetakeRefusal } from "../../lib/capture/retake-requests.server";
import type { RetakeRequestRow } from "../../lib/capture/retakes.server";

export type RetakeDialogMode = "send" | "withdraw" | "place";

/** What the command line needs to know of this workspace and person. */
export interface RetakeCommand {
  target: string;
  tenant: string;
  actorEmail: string;
}

type Answer = { ok: true } | { ok: false; reason: RetakeRefusal };

const BUTTON = "inline-flex h-11 items-center rounded-lg px-4.5 text-15 font-semibold disabled:cursor-not-allowed disabled:opacity-30";
const TITLE_ID = "retake-dialog-title";

/** The refusals with a line of their own; the rest ask to reload the page. The notes can be too long for a send or for a withdrawal. */
export function refusalKey(reason: RetakeRefusal, mode: RetakeDialogMode = "send"): string {
  if (reason === "scanner_too_old") return "viewer.request_refused.contract_too_old";
  if (reason === "run_open") return "viewer.request_refused.run_started";
  if (reason === "cataloguing_volume_differs") return "retakes.manifest_differs";
  if (reason === "notes_too_long" || reason === "opening_notes_too_long") return `retakes.${mode === "withdraw" ? "withdraw_" : ""}${reason}`;
  return "viewer.request_refused.other";
}

const quoted = (value: string) => (/^[\w@.:/+-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`);

/** The command that registers the new image of a request (module header). Pure. */
export function retakeCommandOf(request: RetakeRequestRow, command: RetakeCommand, gapAfter: number | null, entryId: string | null): string {
  const keyAt = (position: number) => request.choices?.pages.find((p) => p.position === position)?.pageKey ?? "";
  const place =
    request.kind === "insert"
      ? `--after ${gapAfter === 0 ? "start" : quoted(keyAt(gapAfter ?? 0))}${entryId ? ` --entry ${quoted(entryId)}` : ""}`
      : `--replaces ${quoted(keyAt(request.pagePosition ?? 0))}`;
  return [
    `npx tsx scripts/fisqua.ts capture retake --target ${quoted(command.target)} --tenant ${quoted(command.tenant)}`,
    `--actor-email ${quoted(command.actorEmail)} --request ${quoted(request.id)}`,
    `--file <image> --key <object key> ${place}`,
  ].join(" \\\n  ");
}

export function RetakeDialog({
  request,
  mode,
  command,
  onClose,
}: {
  request: RetakeRequestRow;
  mode: RetakeDialogMode;
  command: RetakeCommand;
  onClose: () => void;
}) {
  const { t } = useTranslation("capture");
  const fetcher = useFetcher<Answer>();
  const box = useRef<HTMLDivElement>(null);
  const pages = request.choices?.pages ?? [];
  const gaps = request.choices?.gaps ?? [];
  const only = (after: number | null) => {
    const entries = gaps.find((g) => g.after === after)?.entries ?? [];
    return entries.length === 1 ? entries[0].id : "";
  };
  // The pages, and the inserted ones being placed, as they were when the dialog opened: the list is read again behind it.
  const [pagesRevision] = useState(request.pagesRevision);
  const [shownRun] = useState(mode === "place" ? gaps[0] : undefined);
  const placed = shownRun?.after ?? null;
  const [gapAfter, setGapAfter] = useState<number | null>(placed);
  const [entryId, setEntryId] = useState(only(placed));
  const [commandShown, setCommandShown] = useState(false);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    box.current?.focus?.();
    return () => {
      if (opener?.isConnected) opener.focus?.();
    };
  }, []);

  const answer = fetcher.state === "idle" ? fetcher.data : undefined;
  useEffect(() => {
    if (answer?.ok) onClose();
    // `onClose` is the opener's own setter, made anew on each of its renders.
  }, [answer]);

  const inserting = mode === "send" && request.kind === "insert";
  const entries = gaps.find((g) => g.after === gapAfter)?.entries ?? [];
  const incomplete = (inserting && gapAfter === null) || ((inserting || mode === "place") && entries.length > 0 && entryId === "");
  const byCommand = mode === "send" && !request.captua;

  const submit = () => {
    const body: Record<string, string> = { _action: request.checkedPage === undefined ? mode : "withdraw_capture", requestId: request.id, problem: request.problem };
    if (inserting && gapAfter !== null) body.gapAfter = String(gapAfter);
    if (shownRun?.through !== undefined) {
      body.from = String(shownRun.after + 1);
      body.through = String(shownRun.through);
    }
    if (body.gapAfter !== undefined || mode === "place") body.pagesRevision = String(pagesRevision);
    if (entryId) body.entryId = entryId;
    fetcher.submit(body, { method: "post", action: "/admin/capture/retakes" });
  };

  const title =
    mode === "withdraw"
      ? t("retakes.withdraw_title")
      : mode === "place"
        ? t("retakes.joins")
        : inserting
          ? t("retakes.insert_title")
          : t("retakes.replace_title", { n: request.pagePosition });

  const gapButton = (after: number, label: string) =>
    gaps.some((g) => g.after === after) ? (
      <button
        type="button"
        aria-pressed={gapAfter === after}
        aria-label={label}
        onClick={() => {
          setGapAfter(after);
          setEntryId(only(after));
          setCommandShown(false);
        }}
        className={`h-[148px] w-[92px] rounded p-1.5 text-xs font-semibold leading-snug ${
          gapAfter === after ? "border-2 border-indigo bg-indigo-tint text-indigo" : "border border-dashed border-stone-400 text-stone-600 hover:border-indigo"
        }`}
      >
        {gapAfter === after ? t("retakes.missing_here") : label}
      </button>
    ) : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(20,32,58,0.42)] p-4 font-sans"
      role="dialog"
      aria-modal="true"
      aria-labelledby={TITLE_ID}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <div
        ref={box}
        tabIndex={-1}
        className="max-h-[90vh] w-full max-w-[36rem] overflow-y-auto rounded-lg border border-stone-200 bg-white p-6 shadow-lg focus:outline-none"
      >
        <p className="font-mono text-11 font-medium text-stone-600">
          {request.referenceCode} · {request.pagePosition === null ? request.checkedPage : t("retakes.requests_page_n", { n: request.pagePosition })}
        </p>
        <h2 id={TITLE_ID} className="mt-1 font-serif text-xl font-semibold leading-snug text-indigo">
          {title}
        </h2>

        {mode === "withdraw" ? (
          <p className="mt-3 text-sm leading-relaxed text-stone-700">
            {t("retakes.withdraw_body")}
            {request.status === "sent" ? ` ${t("retakes.withdraw_body_sent")}` : null}
          </p>
        ) : null}
        {mode === "place" ? <p className="mt-3 text-sm leading-relaxed text-stone-700">{t("retakes.moved_entry")}</p> : null}
        {mode === "place" && shownRun?.through !== undefined ? (
          <p className="mt-2 text-sm font-semibold text-stone-800">
            {shownRun.through === shownRun.after + 1
              ? t("retakes.inserted_page", { n: shownRun.through })
              : t("retakes.inserted_pages", { from: shownRun.after + 1, to: shownRun.through })}
          </p>
        ) : null}
        {mode === "send" && !inserting ? <p className="mt-3 text-sm leading-relaxed text-stone-700">{t("retakes.replace_body")}</p> : null}

        {inserting ? (
          <div className="mt-4 flex items-end justify-center gap-1.5 overflow-x-auto">
            {pages.map((p, i) => (
              <div key={p.position} className="flex items-end gap-1.5">
                {i === 0 ? gapButton(p.position - 1, t("retakes.insert_before", { n: p.position })) : null}
                <figure className="flex w-[92px] flex-col gap-1.5 text-center text-xs text-stone-700">
                  {p.position === request.pagePosition ? <span className="font-semibold text-indigo">{t("retakes.flagged")}</span> : null}
                  <img
                    src={`${p.imageUrl}/full/200,/0/default.jpg`}
                    alt=""
                    className={`h-[124px] w-full rounded-sm bg-stone-100 object-contain ${
                      p.position === request.pagePosition ? "border-2 border-indigo" : "border border-stone-300"
                    }`}
                  />
                  <figcaption>{t("retakes.requests_page_n", { n: p.position })}</figcaption>
                </figure>
                {gapButton(
                  p.position,
                  p.position < (request.pagePosition ?? 0) ? t("retakes.insert_before", { n: p.position + 1 }) : t("retakes.insert_after", { n: p.position }),
                )}
              </div>
            ))}
          </div>
        ) : null}

        {(inserting || mode === "place") && entries.length > 0 ? (
          <div className="mt-4">
            <label htmlFor="retake-dialog-entry" className={mode === "place" ? "sr-only" : "block text-[13px] font-semibold text-stone-800"}>
              {t("retakes.joins")}
            </label>
            <select
              id="retake-dialog-entry"
              value={entryId}
              onChange={(e) => {
                setEntryId(e.target.value);
                setCommandShown(false);
              }}
              className="mt-1.5 h-[42px] w-full rounded-md border border-stone-400 bg-white px-3 text-sm focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo"
            >
              <option value="">{t("retakes.choose_entry")}</option>
              {entries.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.title?.trim() || t("retakes.untitled_entry", { n: e.startPage })}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        {inserting ? <p className="mt-4 text-sm leading-relaxed text-stone-700">{t("retakes.after_insert")}</p> : null}

        {commandShown ? (
          <div className="mt-4">
            <p className="text-sm leading-relaxed text-stone-700">{t("retakes.command_hint")}</p>
            <pre className="mt-2 overflow-x-auto rounded-md border border-stone-200 bg-stone-50 p-3 font-mono text-xs leading-relaxed text-indigo">
              {retakeCommandOf(request, command, gapAfter, entryId || null)}
            </pre>
          </div>
        ) : null}

        {answer && !answer.ok ? (
          <p role="alert" className="mt-4 rounded-md bg-saffron-tint px-3 py-2 text-sm text-saffron-deep">
            {t(refusalKey(answer.reason, mode))}
          </p>
        ) : null}

        <div className="mt-5 flex items-center justify-end gap-2.5">
          <button type="button" onClick={onClose} className={`${BUTTON} border border-stone-300 bg-white text-indigo hover:border-stone-400 hover:bg-stone-50`}>
            {t("cancel")}
          </button>
          {byCommand && commandShown ? null : (
            <button
              type="button"
              disabled={incomplete || fetcher.state !== "idle"}
              onClick={byCommand ? () => setCommandShown(true) : submit}
              className={`${BUTTON} ${mode === "withdraw" ? "bg-madder text-white hover:bg-madder-deep" : "bg-indigo text-parchment hover:bg-indigo-deep"}`}
            >
              {mode === "withdraw"
                ? t("retakes.withdraw")
                : mode === "place"
                  ? t("retakes.choose_entry")
                  : byCommand
                    ? t("retakes.show_command")
                    : t("retakes.send")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// @version v0.12.0
