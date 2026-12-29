/**
 * Volume page — one volume, its pages and its history
 *
 * This component is the page of a volume Fisqua processes, at
 * `/admin/capture/volumes/:volumeId`. Its header says two different
 * things that are both called published: whether the volume's images are,
 * and whether its description is. A strip shows where each step of the
 * work stands.
 *
 * What comes under it depends on the volume. While it is published, the
 * changes marked on its pages and not sent are named, with the buttons
 * that discard and send them for those who may, and a volume processed
 * with older settings, or an older version of the program that processes
 * images, can be processed again. In any other state a line says what is
 * happening, with a link to the screen where the next step is done, or
 * what is waited for while the check of its pages is not ready;
 * changes left from before are kept and can only be discarded. Sending
 * and discarding are confirmed first.
 *
 * The two tabs, and the filter of the pages, are the search parameters
 * `tab` and `show`. The pages are thumbnails of the processed images,
 * numbered as in the published list, and each links to its own screen.
 *
 * @version v0.12.0
 */
import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { Flag } from "lucide-react";
import { chosen, PAGE_FILTERS, pageAddress, VOLUME_TABS, whereNext, type HistoryEntry, type PageFilter, type VolumeView } from "../../../lib/capture/volume-page";
import { useFormatters } from "../../../lib/use-formatters";
import { DialogCancelButton, DialogConfirmButton, HandlistDialogShell } from "../../handlists/handlist-dialog-shell";
import { BADGE_SHAPE } from "../../workflow/status-badge";
import { CaptureStateBadge } from "../capture-parts";
import { useVolumeChanges, type VolumeChanges } from "./use-volume-changes";
import { VolumeHistory } from "./volume-history";

export const BUTTON = "inline-flex h-10 items-center justify-center whitespace-nowrap rounded-lg border border-stone-300 bg-white px-3.5 font-sans text-sm font-semibold text-indigo hover:bg-stone-50 disabled:cursor-not-allowed disabled:opacity-50";
const PRIMARY = "inline-flex h-10 items-center justify-center whitespace-nowrap rounded-lg bg-indigo px-3.5 font-sans text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-50";
/** The most pages the line of changes names. */
const NAMED = 8;

export function VolumeScreen({ volume, history }: { volume: VolumeView; history: HistoryEntry[] | null }) {
  const { t } = useTranslation("capture");
  const [params] = useSearchParams();
  const tab = chosen(VOLUME_TABS, params.get("tab"));
  const { description } = volume;
  return (
    <div className="mx-auto max-w-6xl px-2 py-6">
      <Link to="/admin/capture/volumes" className="font-sans text-[13px] text-stone-600 hover:text-indigo">{t("volume.list")}</Link>
      <header className="mt-2 flex flex-wrap items-end gap-x-4 gap-y-3">
        <div className="min-w-0 flex-1 basis-80">
          <p className="font-mono text-[13px] text-indigo wrap-anywhere">{volume.referenceCode}</p>
          <h1 className="font-serif text-3xl font-semibold text-stone-700">{volume.title}</h1>
        </div>
        {description.mayOpen ? <Link to={`/admin/descriptions/${description.id}`} className={BUTTON}>{t("volume.open_description")}</Link> : null}
        {description.publicPage ? (
          <a href={description.publicPage.url} target="_blank" rel="noreferrer" className={BUTTON}>{t("volume.see_public", { site: description.publicPage.site })}</a>
        ) : null}
      </header>
      <Published volume={volume} />
      <Strip volume={volume} />
      <Standing volume={volume} />
      <nav aria-label={volume.title} className="mt-6 flex gap-6 border-b border-stone-200 font-sans text-sm font-semibold">
        {VOLUME_TABS.map((name) => (
          <Link
            key={name}
            to={name === "pages" ? "?" : `?tab=${name}`}
            aria-current={tab === name ? "page" : undefined}
            className={`-mb-px border-b-2 px-0.5 py-2.5 ${tab === name ? "border-indigo text-indigo" : "border-transparent text-stone-600 hover:text-indigo"}`}
          >
            {t(`volume.tab.${name}`)}
            {name === "pages" ? <span className="tabular-nums"> {volume.pages.length}</span> : null}
          </Link>
        ))}
      </nav>
      <div className="mt-4">{tab === "history" ? <VolumeHistory entries={history ?? []} /> : <Sheet volume={volume} />}</div>
    </div>
  );
}

/** Whether the images are published, and whether the description is. */
function Published({ volume }: { volume: VolumeView }) {
  const { t } = useTranslation("capture");
  const { formatDate } = useFormatters();
  return (
    <p className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 font-sans text-sm text-stone-700">
      {volume.state && volume.state !== "published" ? <CaptureStateBadge state={volume.state} /> : null}
      <span className={`${BADGE_SHAPE} ${volume.imagesPublishedAt === null ? "bg-stone-100 text-stone-600" : "bg-sage-tint text-sage-deep"}`}>
        {volume.imagesPublishedAt === null ? t("volume.images_not_published") : t("volume.images_published", { date: formatDate(volume.imagesPublishedAt) })}
      </span>
      <span>{t(volume.description.published ? "volume.description_published" : "volume.description_not_published")}</span>
    </p>
  );
}

/** Where each step of the work stands. */
function Strip({ volume }: { volume: VolumeView }) {
  const { t } = useTranslation("capture");
  const { formatDate } = useFormatters();
  const { captured, captureQc, processed, checked } = volume.facts;
  const qc = () => {
    if (captureQc === null) return null;
    if (captureQc.done) {
      const date = formatDate(captureQc.at);
      return captureQc.excluded > 0 ? t("volume.qc_excluded", { date, count: captureQc.excluded }) : t("volume.qc_all", { date });
    }
    if (captureQc.rejected > 0) return t("volume.qc_rejected", { count: captureQc.rejected });
    return t("volume.qc_open", { done: captureQc.approved + captureQc.excluded, total: captureQc.openings });
  };
  const steps: Array<[string, string | null]> = [
    ["captured", captured && t("volume.photographs", { date: formatDate(captured.at), count: captured.photographs })],
    ["capture_qc", qc()],
    ["processed", processed && t("volume.pages", { date: formatDate(processed.at), count: processed.pages })],
    ["checked", checked && (checked.answered > 0 ? t("volume.answered", { date: formatDate(checked.at), count: checked.answered }) : formatDate(checked.at))],
    ["published", volume.imagesPublishedAt === null ? null : formatDate(volume.imagesPublishedAt)],
  ];
  return (
    <dl className="mt-5 grid grid-cols-2 overflow-hidden rounded-lg border border-stone-200 bg-white font-sans text-sm sm:grid-cols-3 lg:grid-cols-5">
      {steps.map(([name, text]) => (
        <div key={name} className="border-b border-r border-stone-200 px-4 py-3.5 lg:border-b-0 lg:last:border-r-0">
          <dt className="font-semibold text-stone-700">{t(`volume.step.${name}`)}</dt>
          <dd className="text-[13px] text-stone-600">{text ?? t("volume.not_yet")}</dd>
        </div>
      ))}
    </dl>
  );
}

/** What is happening to the volume, and what waits to be sent (module header). */
function Standing({ volume }: { volume: VolumeView }) {
  const { t } = useTranslation("capture");
  const { formatDate } = useFormatters();
  const { changes } = volume;
  const work = useVolumeChanges(volume.id, changes);
  const [asking, setAsking] = useState<"discard" | "send" | null>(null);
  const next = whereNext(volume.id, volume.state, volume.checkWait);
  const count = changes.marks.length;
  const sendable = changes.may && changes.refusal === null;
  // Why nothing can be asked for: the state's own line says it when there is one, and a kept list has its sentence.
  const why = changes.refusal === null ? null : count > 0 ? (changes.refusal === "not_published" ? "volume.kept" : `volume.refused.${changes.refusal}`) : next || !changes.may ? null : `volume.refused.${changes.refusal}`;
  const positions = new Map(volume.pages.map((p) => [p.pageKey, p.position]));
  const marks = [...changes.marks].sort((a, b) => (positions.get(a.pageKey) ?? Infinity) - (positions.get(b.pageKey) ?? Infinity));
  const outdated = sendable && count === 0 && changes.outdated;

  return (
    <>
      {next ? (
        <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-stone-200 bg-stone-50 px-5 py-3.5 font-sans text-sm text-stone-700">
          <div className="min-w-0 flex-1 basis-80">
            <p className="font-semibold">{t(next.text)}</p>
            {"wait" in next ? <p className="text-[13px]">{t(next.wait)}</p> : null}
            {volume.imagesPublishedAt !== null ? <p className="text-[13px] text-stone-600">{t("volume.readers_keep", { date: formatDate(volume.imagesPublishedAt) })}</p> : null}
          </div>
          {"to" in next ? <Link to={next.to} className={BUTTON}>{t(next.link)}</Link> : null}
        </div>
      ) : null}
      {work.notStarted ? (
        <p role="alert" className="mt-3 font-sans text-sm text-madder-deep">{t("volume.not_started")} {t(work.notStarted)}</p>
      ) : null}
      {count > 0 ? (
        <section className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-3 rounded-lg border border-saffron bg-saffron-tint/40 px-5 py-3.5 font-sans text-sm text-stone-700">
          <div className="min-w-0 flex-1 basis-80">
            <h2 className="font-semibold">{t("volume.pending", { count })}</h2>
            <p className="text-[13px] wrap-anywhere">
              {marks
                .slice(0, NAMED)
                .map((m) =>
                  positions.has(m.pageKey)
                    ? t("volume.pending_item", { n: positions.get(m.pageKey), change: t(`volume.mark.${m.change}`).toLowerCase() })
                    : t("volume.pending_gone", { page: m.pageKey }),
                )
                .join(" ")}
              {marks.length > NAMED ? ` ${t("volume.pending_more", { n: marks.length - NAMED })}` : null}
            </p>
            <p className="mt-1 text-[13px]">{t(why ?? "volume.pending_readers")}</p>
          </div>
          {changes.may ? (
            <>
              <button type="button" disabled={work.busy} onClick={() => setAsking("discard")} className={BUTTON}>{t("volume.discard")}</button>
              {sendable ? <button type="button" disabled={work.busy} onClick={() => setAsking("send")} className={PRIMARY}>{t("volume.send")}</button> : null}
            </>
          ) : null}
        </section>
      ) : why ? (
        <p className="mt-5 font-sans text-sm text-stone-700">{t(why)}</p>
      ) : null}
      {outdated ? (
        <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-stone-200 bg-white px-5 py-3.5 font-sans text-sm text-stone-700">
          <p className="min-w-0 flex-1 basis-80">{t("volume.outdated")}</p>
          <button type="button" disabled={work.busy} onClick={() => setAsking("send")} className={BUTTON}>{t("volume.process_again")}</button>
        </div>
      ) : null}
      {work.refused ? <p role="alert" className="mt-3 font-sans text-sm text-madder-deep">{t(work.refused)}</p> : null}
      {asking ? <Confirm volume={volume} asking={asking} work={work} onClose={() => setAsking(null)} /> : null}
    </>
  );
}

/** Confirms what is about to be sent or discarded. */
function Confirm({ volume, asking, work, onClose }: { volume: VolumeView; asking: "discard" | "send"; work: VolumeChanges; onClose: () => void }) {
  const { t } = useTranslation("capture");
  const { marks } = volume.changes;
  const count = marks.length;
  const captures = marks.some((m) => m.change === "recapture");
  const lines =
    asking === "discard"
      ? ["volume.discard_body"]
      : captures
        ? ["volume.send_capture", ...(marks.some((m) => m.change !== "recapture") ? ["volume.send_later"] : []), "volume.pending_readers"]
        : ["volume.send_process", "volume.pending_readers"];
  const title = asking === "discard" ? t("volume.discard_title", { count }) : count === 0 ? t("volume.process_title") : t("volume.send_title", { count });
  return (
    <HandlistDialogShell
      provenance={volume.referenceCode}
      title={title}
      titleId="volume-changes-title"
      onDismiss={onClose}
      footer={
        <>
          <DialogCancelButton label={t("cancel")} onClick={onClose} />
          <DialogConfirmButton
            label={t(asking === "discard" ? "volume.discard" : count === 0 ? "volume.process_again" : "volume.send")}
            disabled={work.busy}
            onClick={() => {
              onClose();
              void work.send({ action: asking });
            }}
          />
        </>
      }
    >
      {lines.map((key) => (
        <p key={key} className="mt-3 text-sm leading-relaxed text-stone-700">{t(key)}</p>
      ))}
    </HandlistDialogShell>
  );
}

/** The pages, as thumbnails (module header). */
function Sheet({ volume }: { volume: VolumeView }) {
  const { t } = useTranslation("capture");
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [wanted, setWanted] = useState("");
  const [missing, setMissing] = useState<string | null>(null);
  const marks = new Map(volume.changes.marks.map((m) => [m.pageKey, m.change]));
  const of: Record<PageFilter, VolumeView["pages"]> = {
    all: volume.pages,
    flagged: volume.pages.filter((p) => p.flags.length > 0),
    changes: volume.pages.filter((p) => marks.has(p.pageKey)),
  };
  const show = chosen(PAGE_FILTERS, params.get("show"));
  if (volume.pages.length === 0) return <p className="font-sans text-sm text-stone-600">{t("volume.no_pages")}</p>;
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 font-sans text-[13px]">
        {PAGE_FILTERS.map((name) => (
          <Link
            key={name}
            to={name === "all" ? "?" : `?show=${name}`}
            replace
            preventScrollReset
            aria-current={show === name ? "true" : undefined}
            className={`inline-flex h-8 items-center gap-1 rounded-lg border border-stone-300 px-2.5 font-semibold text-indigo ${show === name ? "bg-indigo-tint" : "bg-white hover:bg-stone-50"}`}
          >
            {t(`volume.filter.${name}`)} <span className="tabular-nums">{of[name].length}</span>
          </Link>
        ))}
        <span className="flex-1" />
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const page = volume.pages.find((p) => String(p.position) === wanted.trim());
            setMissing(page ? null : wanted.trim());
            if (page) void navigate(pageAddress(volume.id, page.pageKey));
          }}
          className="flex items-center gap-2 text-stone-600"
        >
          <label className="flex items-center gap-2">
            {t("volume.go_to_page")}
            <input
              type="text"
              inputMode="numeric"
              value={wanted}
              onChange={(e) => setWanted(e.target.value)}
              className="h-8 w-16 rounded-lg border border-stone-300 bg-white px-2 text-[13px] tabular-nums text-stone-700 focus:border-indigo focus:ring-1 focus:ring-indigo"
            />
          </label>
          <button type="submit" disabled={wanted.trim() === ""} className="h-8 rounded-lg border border-stone-300 bg-white px-2.5 font-semibold text-indigo hover:bg-stone-50 disabled:opacity-50">{t("volume.go_button")}</button>
        </form>
      </div>
      {missing ? <p role="alert" className="mt-2 text-right font-sans text-[13px] text-madder-deep">{t("volume.no_such_page", { n: missing })}</p> : null}
      {of[show].length === 0 ? (
        <p className="mt-6 font-sans text-sm text-stone-600">{t(show === "flagged" ? "check.no_flags" : "volume.no_changes")}</p>
      ) : (
        <ul className="mt-4 grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-3">
          {of[show].map((p) => {
            const change = marks.get(p.pageKey);
            const flagged = p.flags.length > 0;
            const name = [t("check.open_page", { n: p.position }), flagged ? t("check.flag_mark") : null, change ? t(`volume.mark.${change}`) : null].filter(Boolean).join(", ");
            return (
              <li key={p.pageKey}>
                <Link
                  to={pageAddress(volume.id, p.pageKey)}
                  aria-label={name}
                  className={`block rounded-md bg-white font-sans hover:border-indigo focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo ${change ? "border-2 border-saffron p-[7px]" : "border border-stone-200 p-2"}`}
                >
                  <span className="flex h-48 items-center justify-center bg-stone-50">
                    {volume.imageBase ? (
                      <img src={`${volume.imageBase}${encodeURIComponent(p.pageKey)}/full/200,/0/default.jpg`} alt="" loading="lazy" decoding="async" className="max-h-48 max-w-full object-contain" />
                    ) : null}
                  </span>
                  <span className="mt-1.5 flex min-h-7 flex-wrap items-center justify-between gap-1 text-xs">
                    <span className="font-semibold tabular-nums text-stone-700">{p.position}</span>
                    {flagged ? (
                      <span className="inline-flex items-center gap-1 text-saffron-deep">
                        <Flag className="h-3 w-3" aria-hidden="true" />
                        {t("check.flag_mark")}
                      </span>
                    ) : null}
                    {change ? <span className={`${BADGE_SHAPE} bg-saffron-tint text-saffron-deep`}>{t(`volume.mark.${change}`)}</span> : null}
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

// @version v0.12.0
