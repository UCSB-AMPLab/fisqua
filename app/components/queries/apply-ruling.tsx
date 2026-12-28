/**
 * Applying an approved name form, on the query's page
 *
 * This component deals with what an administrator of the query's area
 * sees under an approved name form. It shows, as the loader says
 * (`ApplyState` in `../../lib/queries/page.server.ts`):
 *
 *   - the last run of the ruling: that Fisqua is changing the records,
 *     read again every few seconds until it ends, how many it changed,
 *     or that it stopped, and how many fields were left out, with a link
 *     to the run's page;
 *   - the button that opens the preview, when a record can still be
 *     changed, or else that none is left, with a link to the reasons, or
 *     that a name is too long to be applied;
 *   - the preview: how many records will be changed, each field with its
 *     text now and after, the fields left out with the reason, and those
 *     already in the form. Each list is given fifty at a time, with its
 *     full count, and every field of it can be reached before the
 *     changes are confirmed. A field that has changed since the preview
 *     was opened is shown as such on a later page. From then on every
 *     field of its record is, on every page, and none is among those
 *     confirmed. The button that applies the ruling covers all the
 *     others and sends back what the preview was opened with, so only
 *     those values are changed.
 *
 * The preview is the page's own address with `?apply=1`. A record's code
 * links to its page, except a link's, whose description belongs to
 * another area.
 *
 * @version v0.12.0
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useFetcher, useLocation, useRevalidator } from "react-router";
import { useTranslation } from "react-i18next";
import type { ApplyState } from "../../lib/queries/page.server";
import type { OutcomeCode, PreviewRow, RulingPreview } from "../../lib/queries/apply.server";
import { SEEN_CHANGED } from "../../lib/queries/passage";
import { BeforeAfter } from "./before-after";

const buttonPrimary =
  "inline-flex h-10 items-center rounded-lg bg-indigo px-4 font-sans text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-30";
const buttonQuiet =
  "inline-flex h-10 items-center rounded-lg border border-stone-300 bg-white px-4 font-sans text-sm font-semibold text-indigo hover:border-stone-400 hover:bg-stone-50 disabled:cursor-not-allowed disabled:opacity-30";
const link = "font-semibold text-indigo hover:underline";
const subheading = "mt-6 font-sans text-sm font-semibold text-stone-700";

const PATHS: Record<string, string> = { description: "descriptions", entity: "entities", place: "places" };

function RowName({ row }: { row: PreviewRow }) {
  const { t } = useTranslation("queries");
  const code = [row.referenceCode, row.entityCode].filter(Boolean).join(" · ");
  const path = PATHS[row.recordType];
  return (
    <span className="font-sans text-13 text-stone-600">
      {path && row.recordId ? (
        <Link to={`/admin/${path}/${row.recordId}`} className={`font-mono ${link}`}>
          {code}
        </Link>
      ) : (
        <span className="font-mono">{code}</span>
      )}{" "}
      · {t(row.labelKey)}
    </span>
  );
}

/** At most this many fields are shown at a time, as the loader gives them. */
const PAGE = 50;

/** Whether a field is no longer as the preview had it when it was opened. */
const hasChanged = (row: PreviewRow, preview: RulingPreview) => row.is !== preview.is[row.at] || row.seen !== preview.seen[row.at];

/** A field of the preview; one that has changed since the preview was opened is shown as such. */
function Field({ row, preview, changed }: { row: PreviewRow; preview: RulingPreview; changed: boolean }) {
  const { t } = useTranslation(["queries", "imports"]);
  const is = preview.is[row.at];
  const reason = changed ? "changed_since" : row.reason;
  if (is === "c" && !changed) {
    return (
      <li>
        <RowName row={row} />
        <BeforeAfter before={row.before!} after={row.after} afterMark={preview.form} />
      </li>
    );
  }
  return (
    <li className="flex flex-wrap gap-x-3">
      <RowName row={row} />
      {reason && <span className="font-sans text-13 text-stone-500">{t(`imports:bulk.reason.${reason}`)}</span>}
    </li>
  );
}

/** The fields of one kind, `PAGE` at a time: the first come with the preview, the others are read when they are asked for. */
function Fields({
  preview,
  is,
  list,
  label,
  changed,
  onChanged,
}: {
  preview: RulingPreview;
  is: OutcomeCode;
  list: { total: number; rows: PreviewRow[] };
  label: string;
  changed: ReadonlySet<number>;
  onChanged: (rows: PreviewRow[]) => void;
}) {
  const { t } = useTranslation(["queries", "common"]);
  const { pathname } = useLocation();
  const fetcher = useFetcher<{ apply: ApplyState | null }>();
  const [page, setPage] = useState(0);
  const places = useMemo(() => [...preview.is].flatMap((x, i) => (x === is ? [i] : [])), [preview.is, is]);
  const open = (n: number) => {
    setPage(n);
    if (n > 0) fetcher.load(`${pathname}?${new URLSearchParams({ apply: "1", cover: preview.cover, at: places.slice(n * PAGE, (n + 1) * PAGE).join(",") })}`);
  };
  const later = fetcher.data?.apply?.rows;
  useEffect(() => {
    const rows = (later ?? []).filter((row) => hasChanged(row, preview));
    if (rows.length > 0) onChanged(rows);
  }, [later, preview, onChanged]);
  const waiting = page > 0 && fetcher.state !== "idle";
  const rows = page === 0 ? list.rows : waiting ? [] : (later ?? null);
  return (
    <>
      <ul aria-busy={waiting} className={`mt-3 flex flex-col ${is === "c" ? "gap-3" : "gap-1.5"}`}>
        {rows?.map((row) => <Field key={row.at} row={row} preview={preview} changed={changed.has(preview.of[row.at]) || hasChanged(row, preview)} />)}
      </ul>
      {rows === null && (
        <p role="alert" className="mt-3 font-sans text-sm text-stone-800">
          {t(fetcher.data?.apply?.active ? "error_running" : "error_preview_stale")}
        </p>
      )}
      {list.total > PAGE && (
        <nav aria-label={label} className="mt-3 flex flex-wrap items-center gap-2">
          <button type="button" className={buttonQuiet} disabled={page === 0 || waiting} onClick={() => open(page - 1)}>
            {t("common:pagination.previous_page")}
          </button>
          <button type="button" className={buttonQuiet} disabled={(page + 1) * PAGE >= list.total || waiting} onClick={() => open(page + 1)}>
            {t("common:pagination.next_page")}
          </button>
          <span className="font-sans text-13 text-stone-500" aria-live="polite">
            {t("applyRange", { from: page * PAGE + 1, to: Math.min((page + 1) * PAGE, list.total), total: list.total })}
          </span>
        </nav>
      )}
    </>
  );
}

function Preview({ preview: latest }: { preview: RulingPreview }) {
  const { t } = useTranslation("queries");
  const fetcher = useFetcher<{ ok: boolean; reason?: string }>();
  const busy = fetcher.state !== "idle";
  // The preview as it was opened, whatever is read again meanwhile: the
  // button sends back what the person has seen. A refusal opens it anew.
  const [{ preview, opened }, setShown] = useState({ preview: latest, opened: 0 });
  // The records, by number, of which a later page has shown a field changed. A record is changed whole or not at all, so none of its fields is confirmed.
  const [changed, setChanged] = useState<ReadonlySet<number>>(new Set());
  const onChanged = useCallback((rows: PreviewRow[]) => setChanged((was) => new Set([...was, ...rows.map((row) => preview.of[row.at])])), [preview]);
  const sent = useRef(false);
  useEffect(() => {
    if (busy || !sent.current) return;
    sent.current = false;
    setShown((s) => ({ preview: latest, opened: s.opened + 1 }));
    setChanged(new Set());
  }, [busy, latest]);
  const { change, left, done } = preview;
  const known = ["not_allowed", "running", "preview_stale", "nothing_to_change", "no_ruling", "not_started", "name_too_long"];
  const isOut = (at: number) => preview.is[at] === "c" && changed.has(preview.of[at]);
  const records = preview.records - new Set(preview.of.filter((_, at) => isOut(at))).size;
  const changes = t("applyRecords", { count: records });
  const leftOut = t("applyLeftHeading", { count: left.total });
  const already = t("applyDoneHeading", { count: done.total });
  return (
    <div>
      <div key={opened}>
        {change.total > 0 ? (
          <>
            <p className="font-sans text-sm font-semibold text-stone-800">{changes}</p>
            <Fields preview={preview} is="c" list={change} label={changes} changed={changed} onChanged={onChanged} />
          </>
        ) : (
          <p className="font-sans text-sm text-stone-700">{t("applyNothingLeft")}</p>
        )}
        {left.total > 0 && (
          <>
            <h3 className={subheading}>{leftOut}</h3>
            <Fields preview={preview} is="l" list={left} label={leftOut} changed={changed} onChanged={onChanged} />
          </>
        )}
        {done.total > 0 && (
          <>
            <h3 className={subheading}>{already}</h3>
            <Fields preview={preview} is="d" list={done} label={already} changed={changed} onChanged={onChanged} />
          </>
        )}
      </div>
      {change.total > 0 && <p className="mt-5 max-w-xl font-sans text-13 text-stone-600">{t("applyEditedMeanwhile")}</p>}
      <div className="mt-4 flex flex-wrap gap-2">
        {change.total > 0 && (
          <button
            type="button"
            className={buttonPrimary}
            disabled={busy || records === 0}
            onClick={() => {
              sent.current = true;
              fetcher.submit({ intent: "apply", cover: preview.cover, seen: JSON.stringify(preview.seen.map((digest, at) => (isOut(at) ? SEEN_CHANGED : digest))) }, { method: "post" });
            }}
          >
            {t("applyConfirm", { count: records })}
          </button>
        )}
        <Link to="?" preventScrollReset className={buttonQuiet}>
          {t("cancel")}
        </Link>
      </div>
      {fetcher.data && !fetcher.data.ok && (
        <p role="alert" className="mt-3 font-sans text-sm text-stone-800">
          {t(known.includes(fetcher.data.reason ?? "") ? `error_${fetcher.data.reason}` : "error_failed")}
        </p>
      )}
    </div>
  );
}

function LastRun({ apply }: { apply: ApplyState }) {
  const { t } = useTranslation("queries");
  const run = apply.run;
  if (!run) return null;
  const unfinished = run.status === "pending" || run.status === "running";
  return (
    <p className="font-sans text-sm text-stone-700" aria-live="polite">
      {unfinished ? (
        <>
          {t("applyRunning")} {run.totalSteps > 0 && `${t("applyProgress", { done: run.stepsCompleted, total: run.totalSteps })}.`}
        </>
      ) : run.status === "error" ? (
        t("applyStopped")
      ) : (
        t("applyFinished", { count: run.changed })
      )}{" "}
      {!unfinished && apply.active && `${t("applyReverting")} `}
      {!unfinished && run.left > 0 && `${t("applyLeftHeading", { count: run.left })}. `}
      {run.reverted && `${t("applyReverted")} `}
      <Link to={`/admin/imports/runs/${run.id}`} className={link}>
        {t("applyOpenRun")}
      </Link>
    </p>
  );
}

export function ApplyRuling({ apply }: { apply: ApplyState }) {
  const { t } = useTranslation("queries");
  const revalidator = useRevalidator();
  useEffect(() => {
    if (!apply.active) return;
    const id = setInterval(() => revalidator.revalidate(), 4000);
    return () => clearInterval(id);
  }, [apply.active, revalidator]);

  return (
    <div className="flex flex-col gap-4">
      <LastRun apply={apply} />
      {apply.preview ? (
        <Preview preview={apply.preview} />
      ) : (
        <>
          {apply.offered && (
            <div>
              <p className="font-sans text-sm text-stone-700">{t("applyIntro")}</p>
              <Link to="?apply=1" preventScrollReset className={`${buttonPrimary} mt-3`}>
                {t("applyOpen")}
              </Link>
            </div>
          )}
          {apply.nameTooLong && <p className="font-sans text-sm text-stone-700">{t("error_name_too_long")}</p>}
          {apply.nothingLeft && (
            <p className="font-sans text-sm text-stone-600">
              {t("applyNothingLeft")}{" "}
              <Link to="?apply=1" preventScrollReset className={link}>
                {t("applySeeLeft")}
              </Link>
            </p>
          )}
        </>
      )}
    </div>
  );
}

// @version v0.12.0
