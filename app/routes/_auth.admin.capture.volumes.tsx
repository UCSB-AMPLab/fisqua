/**
 * Digitization — Volumes
 *
 * This page lists every volume the tenant's Captua scanner handed over,
 * one row per reference code, with the handover the capture link would
 * report for it: its openings, when it was handed over, where it stands
 * and the next step. It is for the people who work in capture
 * (`captureAccess(...).worker`): the tenant's digitization admins, its
 * federation's stewards and its federation's staff grants; the tenant
 * must have the digitization capability (a bare 404 otherwise) and
 * anyone else gets a bare 403. The rows come from `loadCaptureVolumes`, scoped to
 * the request's tenant.
 *
 * Two filters, the state and the collection (the level whose settings a
 * volume takes), are the `state` and `collection` search parameters, so
 * a filtered view survives a reload and can be shared. A volume with a
 * result to show stays in the list whatever the filter. The state filter lists the states the
 * module's design draws, and the others (refused, superseded, failed)
 * only while a volume is in one of them. A refused handover is
 * explained by a translated sentence for its rule; a failed run shows
 * the pipeline's error text, labelled as technical output. Under the
 * footnote, a gloss says what an opening is.
 *
 * A volume whose delivery has no review run yet (one registered from a
 * file) shows Prepare review images, and one whose review run failed
 * shows Retry; each posts to the volume's review-run route and, when the
 * run cannot be started, says so under the button, and says when the
 * most review runs allowed at a time (`REVIEW_ACTIVE_RUN_CAP`) are
 * already being prepared. Preparing review
 * images is capture work, so everyone who opens this page gets the
 * buttons (the review-run route checks the same people). A next step links
 * only to what exists. Assigning a reviewer goes to
 * the Capture QC queue, which assigns through the reviewer route.
 * Continuing a review opens the volume in the capture QC viewer. The
 * title of a registered volume links to the volume's own page, which is also
 * the next step of a published one. The steps after capture QC are in
 * `components/capture/volume-actions.tsx`: processing a volume, checking
 * its pages, and publishing it. A steward of the federation, in a
 * workspace with the media pipeline, processes, restricts and publishes
 * volumes, one at a time or several selected together; everyone else
 * sees where each volume stands. Those who may assign capture QC reviews
 * give the page checks too. The volume's runs have no page to link to,
 * so the screen has no Runs column.
 *
 * @version v0.12.0
 */

import { useState } from "react";
import { Link, useFetcher, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { BookOpen } from "lucide-react";
import { tenantContext, userContext } from "../context";
import { hasCapability, requireCapability } from "../lib/tenant";
import { useFormatters } from "../lib/use-formatters";
import { DRAWN_SCREEN_STATES, SCREEN_STATES, refusalKey, shortError, type ScreenState } from "../lib/capture/screens";
import { volumeAddress } from "../lib/capture/volume-page";
import type { CaptureVolumeReviewRow, CaptureVolumeRow } from "../lib/capture/screens.server";
import { CaptureEmptyState, CapturePageHeader, CaptureStateBadge } from "../components/capture/capture-parts";
import {
  hasProcessedStep,
  ProcessedStep,
  PublishDialog,
  RowMenu,
  RowNote,
  SelectionBar,
  useVolumeWork,
} from "../components/capture/volume-actions";
import { REVIEW_ACTIVE_RUN_CAP } from "../lib/pipeline/run-config";
import type { Route } from "./+types/_auth.admin.capture.volumes";
import { pageMeta, heading } from "../lib/page-title";

export function meta(args: Route.MetaArgs) {
  return pageMeta(
    args,
    heading("capture:volumes.title"),
  );
}

export async function loader({ context }: Route.LoaderArgs) {
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "digitization");
  const user = context.get(userContext);
  const { drizzle } = await import("drizzle-orm/d1");
  const { captureAccess, loadCaptureVolumes, loadReviewerCandidates } = await import("~/lib/capture/screens.server");
  const { mayAssignQcReviews } = await import("~/lib/capture/qc-tasks.server");
  const { isMediaPipelineLead } = await import("~/lib/pipeline/access.server");
  const { publishingEnabled } = await import("~/lib/pipeline/publish.server");
  const { kindAvailable } = await import("~/lib/tasks/registry.server");
  const { pageCheckKind } = await import("~/lib/tasks/kinds/page-check.server");
  const env = context.cloudflare.env;
  const db = drizzle(env.DB);
  const access = await captureAccess(db, tenant, user);
  if (!access.worker) throw new Response(null, { status: 403 });
  const publishes = publishingEnabled(env);
  const volumes = (await loadCaptureVolumes(db, tenant.id, Date.now(), env.PIPELINE_SCRIPT_VERSION ?? "")).map((v) =>
    v.state === "ready" && !publishes ? { ...v, publishFrom: "off" as const } : v,
  );
  const assigns = volumes.some((v) => v.checkId !== null) && kindAvailable(tenant, pageCheckKind) && (await mayAssignQcReviews(db, tenant, user));
  return {
    volumes,
    /** Processes, restricts and publishes: the actions of the pipeline's routes check the same. */
    steward: hasCapability(tenant, "media_pipeline") && (await isMediaPipelineLead(db, tenant, user)),
    candidates: assigns ? await loadReviewerCandidates(db, tenant, { volunteers: false }) : null,
  };
}

function isScreenState(value: string | null): value is ScreenState {
  return value !== null && (SCREEN_STATES as readonly string[]).includes(value);
}

export default function CaptureVolumesPage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("capture");
  const { formatDate } = useFormatters();
  const { volumes, steward, candidates } = loaderData;
  const [params, setParams] = useSearchParams();
  const work = useVolumeWork();
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [publishing, setPublishing] = useState<CaptureVolumeReviewRow[] | null>(null);
  const raw = params.get("state");
  const state = isScreenState(raw) ? raw : null;
  const collection = params.get("collection");

  const present = new Set(volumes.map((v) => v.state));
  const states = SCREEN_STATES.filter((s) => DRAWN_SCREEN_STATES.includes(s) || present.has(s) || s === state);
  const collections = [...new Map(volumes.flatMap((v) => (v.collection ? [[v.collection.id, v.collection.title] as const] : [])))].sort((a, b) =>
    a[1].localeCompare(b[1]),
  );
  const resultOf = (v: CaptureVolumeRow) => (v.volumeId === null ? undefined : work.results[v.volumeId]);
  const shown = volumes.filter(
    (v) =>
      resultOf(v) !== undefined ||
      ((state === null || v.state === state) &&
        (collection === null || (collection === NO_COLLECTION ? !v.collection : v.collection?.id === collection))),
  );
  const pickable = shown.filter((v) => v.volumeId !== null);
  const selected = pickable.filter((v) => picked.has(v.volumeId!));

  const choose = (key: "state" | "collection", value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true, preventScrollReset: true });
  };
  const pick = (ids: string[], on: boolean) =>
    setPicked((was) => {
      const next = new Set(was);
      for (const id of ids) if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  return (
    <div className="mx-auto max-w-6xl px-2 py-6">
      <CapturePageHeader title={t("volumes.title")} intro={t("volumes.intro")} />

      {volumes.length === 0 ? (
        <CaptureEmptyState icon={BookOpen} title={t("volumes.empty_title")} body={t("volumes.empty_body")} />
      ) : (
        <>
          <div className="mt-6 flex flex-wrap items-center justify-end gap-3 font-sans text-[13px] text-stone-700">
            <Filter
              label={t("volumes.state")}
              value={state ?? ""}
              onChange={(v) => choose("state", v)}
              options={[["", t("volumes.filter_all")], ...states.map((s) => [s, t(`state.${s}`)] as const)]}
            />
            <Filter
              label={t("volumes.collection")}
              value={collection ?? ""}
              onChange={(v) => choose("collection", v)}
              options={[["", t("volumes.collection_all")], ...collections, [NO_COLLECTION, t("collections.none")]]}
            />
          </div>

          {steward ? <SelectionBar selected={selected} work={work} onPublish={setPublishing} /> : null}
          {shown.length === 0 ? (
            <p className="mt-6 font-sans text-sm text-stone-500">{t(state && !collection ? "volumes.empty_filter" : "volumes.empty_filters")}</p>
          ) : (
            <div className={`overflow-x-auto border border-stone-200 bg-white ${steward && selected.length > 0 ? "rounded-b-lg" : "mt-4 rounded-lg"}`}>
              <table className="w-full min-w-[880px] text-left font-sans text-sm">
                <thead>
                  <tr className="border-b border-stone-200 bg-stone-50 text-xs font-semibold text-stone-600">
                    {steward ? (
                      <th scope="col" className="w-12 px-3 py-3">
                        <input
                          type="checkbox"
                          aria-label={t("volumes.select_all")}
                          checked={pickable.length > 0 && selected.length === pickable.length}
                          onChange={(e) => pick(pickable.map((v) => v.volumeId!), e.target.checked)}
                          className={CHECKBOX}
                        />
                      </th>
                    ) : null}
                    <th scope="col" className="px-3 py-3">{t("columns.reference_code")}</th>
                    <th scope="col" className="px-3 py-3">{t("columns.title")}</th>
                    {/* State stands before the columns that the held next step can cover. */}
                    <th scope="col" className="px-3 py-3">{t("columns.state")}</th>
                    <th scope="col" className="px-3 py-3 text-right">{t("columns.openings")}</th>
                    <th scope="col" className="px-3 py-3">{t("columns.handed_over")}</th>
                    {/* The next step and the menu stay in view where the table is wider than its frame. */}
                    <th scope="col" className={`sticky border-l border-stone-200 bg-stone-50 px-3 py-3 ${steward ? "right-12" : "right-0"}`}>{t("columns.next_step")}</th>
                    {steward ? (
                      <th scope="col" className="sticky right-0 w-12 min-w-12 bg-stone-50 px-1.5 py-3">
                        <span className="sr-only">{t("columns.actions")}</span>
                      </th>
                    ) : null}
                  </tr>
                </thead>
                <tbody>
                  {shown.map((v) => {
                    const chosen = v.volumeId !== null && picked.has(v.volumeId);
                    return (
                      <tr key={v.referenceCode} className="border-b border-stone-100 last:border-b-0">
                        {steward ? (
                          <td className="px-3 py-3">
                            {v.volumeId !== null ? (
                              <input
                                type="checkbox"
                                aria-label={t("volumes.select_one", { code: v.referenceCode })}
                                checked={chosen}
                                onChange={(e) => pick([v.volumeId!], e.target.checked)}
                                className={CHECKBOX}
                              />
                            ) : null}
                          </td>
                        ) : null}
                        <td className="px-3 py-3 font-mono text-[13px] text-indigo">
                          {/* A long code breaks here: a wider table would put the date under the held next step. */}
                          <span className="block min-w-28 wrap-anywhere">{v.referenceCode}</span>
                        </td>
                        <td className="px-3 py-3 font-serif text-[15px] text-stone-700">
                          {v.volumeId ? (
                            <Link to={volumeAddress(v.volumeId)} className="hover:text-indigo hover:underline">{v.title ?? v.referenceCode}</Link>
                          ) : (
                            v.title
                          )}
                        </td>
                        <td className="px-3 py-3">
                          <CaptureStateBadge state={v.state} rejected={v.rejected} />
                          <ProblemLine problem={v.problem} />
                          <RowNote row={v} selected={steward && chosen} result={resultOf(v)} />
                        </td>
                        <td className="px-3 py-3 text-right tabular-nums text-stone-700">{v.openings}</td>
                        <td className="whitespace-nowrap px-3 py-3 text-stone-700">{formatDate(v.handedOverAt)}</td>
                        <td className={`sticky border-l border-stone-200 bg-white px-3 py-3 ${steward ? "right-12" : "right-0"}`}>
                          {hasProcessedStep(v) ? (
                            <ProcessedStep row={v} steward={steward} candidates={candidates} work={work} onPublish={setPublishing} />
                          ) : (
                            <NextStepCell row={v} />
                          )}
                        </td>
                        {steward ? (
                          <td className="sticky right-0 w-12 min-w-12 bg-white px-1.5 py-3 has-[[role=menu]]:z-20">
                            {v.volumeId !== null && v.state !== "published" && v.state !== "processing" ? <RowMenu row={v} /> : null}
                          </td>
                        ) : null}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <p className="mt-4 font-sans text-xs text-stone-500">{t("volumes.footnote")}</p>
          <p className="mt-1 font-sans text-xs text-stone-500">{t("volumes.opening_gloss")}</p>
        </>
      )}
      {publishing ? (
        <PublishDialog
          rows={publishing}
          onCancel={() => setPublishing(null)}
          onConfirm={() => {
            setPublishing(null);
            void work.publishVolumes(publishing.map((v) => ({ id: v.volumeId!, runId: v.runId! })));
          }}
        />
      ) : null}
    </div>
  );
}

/** The collection filter's value for the volumes whose collection has no settings. */
const NO_COLLECTION = "none";

const CHECKBOX = "h-[18px] w-[18px] rounded border-stone-400 text-indigo focus:ring-indigo";

function Filter({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: ReadonlyArray<readonly [string, string]>;
  onChange: (value: string) => void;
}) {
  return (
    <label className="inline-flex items-center gap-2">
      {label}
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="h-10 rounded-lg border border-stone-300 bg-white px-3 text-[13px] text-stone-700 focus:border-indigo focus:ring-1 focus:ring-indigo"
      >
        {options.map(([id, text]) => (
          <option key={id} value={id}>
            {text}
          </option>
        ))}
      </select>
    </label>
  );
}

/**
 * Why a volume stopped. A refusal reads as a translated sentence for its
 * rule. A pipeline error is the runner's own text, in English, so it is
 * folded under a technical label and set in monospace, cut to
 * `PIPELINE_ERROR_CHARS` with the whole text in its title. Its scroll
 * margin is the greatest width of the two columns held at the right edge,
 * which would otherwise cover the label when it takes the focus.
 */
function ProblemLine({ problem }: { problem: CaptureVolumeRow["problem"] }) {
  const { t } = useTranslation("capture");
  if (!problem) return null;
  if (problem.kind === "refusal") {
    return <p className="mt-1 max-w-[32ch] text-xs text-madder-deep">{t(refusalKey(problem.rule))}</p>;
  }
  return (
    <details className="mt-1 max-w-[32ch] text-xs text-madder-deep">
      <summary className="scroll-mr-[32rem] cursor-pointer font-semibold">{t("state.pipeline_error")}</summary>
      <code title={problem.message} className="break-words font-mono text-[11px]">
        {shortError(problem.message)}
      </code>
    </details>
  );
}

function NextStepCell({ row }: { row: CaptureVolumeRow }) {
  const { t } = useTranslation("capture");
  switch (row.nextStep) {
    case "assign_reviewer":
      return (
        <Link to="/admin/capture/qc" className="font-semibold text-indigo hover:underline">
          {t("next.assign_reviewer")}
        </Link>
      );
    case "continue_review":
      return row.volumeId ? (
        <Link to={`/admin/capture/qc/${row.volumeId}`} className="font-semibold text-indigo hover:underline">
          {t("next.continue_review")}
        </Link>
      ) : null;
    case "open_volume":
      return row.volumeId ? (
        <Link to={volumeAddress(row.volumeId)} className="font-semibold text-indigo hover:underline">
          {t("next.open_volume")}
        </Link>
      ) : null;
    case "prepare_review":
    case "retry_review":
      return row.volumeId ? <ReviewRunButton volumeId={row.volumeId} step={row.nextStep} /> : null;
    case "review_opens":
    case "retakes_came_back":
    case "waiting_for_scanner":
    case "running":
      return <span className="text-stone-500">{t(`next.${row.nextStep}`)}</span>;
    default:
      return null;
  }
}

/**
 * Prepare or Retry: posts to the volume's review-run route. While the
 * request is out the button is disabled; an answer other than a started
 * run shows a sentence under it: that the most review runs at a time are
 * already being prepared, for a start the cap refused; that the earlier
 * images are still being deleted; and the start-failed sentence for any
 * other. A started run shows on
 * the next load as Preparing review images.
 */
function ReviewRunButton({ volumeId, step }: { volumeId: string; step: "prepare_review" | "retry_review" }) {
  const { t } = useTranslation("capture");
  const fetcher = useFetcher<{ runId?: string; error?: string; reason?: string }>();
  const busy = fetcher.state !== "idle";
  const failed = fetcher.state === "idle" && fetcher.data !== undefined && !fetcher.data.runId;
  const noteId = `review-run-${volumeId}`;
  return (
    <>
      <button
        type="button"
        disabled={busy}
        aria-describedby={failed ? noteId : undefined}
        onClick={() => fetcher.submit(null, { method: "post", action: `/admin/capture/volumes/${volumeId}/review-run` })}
        className="font-semibold text-indigo hover:underline disabled:cursor-wait disabled:opacity-50"
      >
        {t(`next.${step}`)}
      </button>
      {failed ? (
        <p id={noteId} role="status" className="mt-0.5 max-w-[32ch] text-xs text-madder-deep">
          {fetcher.data?.error === "review_capacity_full"
            ? t("review_run.capacity_full", { cap: REVIEW_ACTIVE_RUN_CAP })
            : t(fetcher.data?.reason === "previews_being_deleted" ? "review_run.being_deleted" : "review_run.start_failed")}
        </p>
      ) : null}
    </>
  );
}

// @version v0.12.0
