/**
 * Digitization — Retakes
 *
 * This page lists the openings rejected in capture QC and not yet
 * approved again, one card per volume, with a table of its rejected
 * openings: the opening, the page keys of its images, the reason (with
 * its gloss on hover) and, for an opening with two images, the image to
 * retake, the note, who asked for the retake and when, how
 * long it has been outstanding, and where the retake stands. A legend
 * above the cards names the three states of a retake's way through, in
 * order: requested, until the unit fetches the decisions that carry the
 * rejection; sent to the scanner, once it has; replaced, once a new
 * delivery has brought the opening back with new images and it waits to
 * be reviewed again; and, apart, missing, for an opening rejected
 * earlier that the new delivery does not bring (`retakes.ts`). A card's header says how many of the current
 * delivery's openings are still undecided, and when the unit last
 * received a rejection of the volume.
 *
 * The tenant must have the digitization capability (a bare 404
 * otherwise). Those who work in capture (`captureAccess(...).worker`:
 * the tenant's digitization admins, its federation's stewards and its
 * federation's staff grants) see every volume; a user assigned to review one of the tenant's volumes
 * sees only their own; anyone else gets a bare 403.
 *
 * "Open in viewer" opens a volume still under review in the capture QC
 * viewer. For those who work in capture, each volume and each request
 * links to the volume's own page.
 *
 * Above the volumes, for those who work in capture, a card lists the
 * open retake requests filed when a page flag was resolved as a retake
 * request (`loadRetakeRequests`): the volume, the page, the problem,
 * the note, who asked, when, for how long and how far it has gone. An
 * admin of capture work (`captureAccess(...).manager`) acts on them in a
 * dialog over the list (`retake-dialog.tsx`), which posts to this
 * route's action: sends a request to the scanner, withdraws it, or says
 * which entry an inserted page joins (`retake-requests.server.ts`).
 * The card also lists the new captures asked for in a page check, or
 * from the page of a published volume (`loadCaptureRequests`), which can
 * only be withdrawn. Anyone else sees the list without actions, and the action answers them
 * 403. A refusal answers 409 with its reason.
 *
 * @version v0.12.0
 */

import { useState } from "react";
import { Link, data } from "react-router";
import { useTranslation } from "react-i18next";
import { ArrowRight, Repeat } from "lucide-react";
import { grantContext, impersonationContext, tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { volumeAddress } from "../lib/capture/volume-page";
import { RETAKE_FLOW, type RetakeState } from "../lib/capture/retakes";
import type { RetakeRequestRow, RetakeRequestStatus, RetakeVolume } from "../lib/capture/retakes.server";
import { RetakeDialog, type RetakeCommand, type RetakeDialogMode } from "../components/capture/retake-dialog";
import { problemLabelKey } from "../lib/qc-problems";
import { useFormatters } from "../lib/use-formatters";
import { BADGE_SHAPE } from "../components/workflow/status-badge";
import { CaptureEmptyState, CapturePageHeader } from "../components/capture/capture-parts";
import type { Route } from "./+types/_auth.admin.capture.retakes";
import { pageMeta, heading } from "../lib/page-title";

export function meta(args: Route.MetaArgs) {
  return pageMeta(
    args,
    heading("capture:retakes.title"),
  );
}

export async function loader({ context }: Route.LoaderArgs) {
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "digitization");
  const user = context.get(userContext);
  const { drizzle } = await import("drizzle-orm/d1");
  const { captureAccess } = await import("~/lib/capture/screens.server");
  const { loadRetakes, loadRetakeRequests } = await import("~/lib/capture/retakes.server");
  const { loadCaptureRequests } = await import("~/lib/capture/capture-requests.server");
  const db = drizzle(context.cloudflare.env.DB);
  const access = await captureAccess(db, tenant, user);
  if (!access.worker && !access.reviewer) throw new Response(null, { status: 403 });
  const now = Date.now();
  return {
    volumes: await loadRetakes(db, tenant.id, user, access.worker, now),
    requests: [...(await loadRetakeRequests(db, tenant.id, access.worker, now)), ...(await loadCaptureRequests(db, tenant.id, access.worker, now))],
    canManage: access.manager,
    worker: access.worker,
    command: { target: context.cloudflare.env.PIPELINE_ENVIRONMENT ?? "staging", tenant: tenant.slug, actorEmail: user.email },
  };
}

export async function action({ request, context }: Route.ActionArgs) {
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "digitization");
  const user = context.get(userContext);
  const { drizzle } = await import("drizzle-orm/d1");
  const { captureAccess } = await import("~/lib/capture/screens.server");
  const { placeInsertedPages, sendRetakeRequest, withdrawRetakeRequest } = await import("~/lib/capture/retake-requests.server");
  const { getInstance } = await import("~/middleware/i18next");
  const db = drizzle(context.cloudflare.env.DB);
  if (!(await captureAccess(db, tenant, user)).manager) throw new Response(null, { status: 403 });

  const form = await request.formData();
  const text = (name: string) => String(form.get(name) ?? "").trim();
  const requestId = text("requestId");
  const entryId = text("entryId") || null;
  const deps = { db, now: () => Date.now(), newId: () => crypto.randomUUID() };
  const impersonation = context.get(impersonationContext);
  const actor = {
    id: user.id,
    name: user.name,
    email: user.email,
    tenantId: context.get(grantContext)?.homeTenantId ?? user.tenantId,
    impersonationSessionId: impersonation?.sessionId ?? null,
  };

  const number = (name: string) => (/^\d{1,9}$/.test(text(name)) ? Number(text(name)) : null);
  const pagesRevision = number("pagesRevision");
  let outcome;
  switch (text("_action")) {
    case "send": {
      const gapAfter = /^\d{1,6}$/.test(text("gapAfter")) ? Number(text("gapAfter")) : null;
      // The note a request with none is sent with, in the sender's language:
      // the unit asks for one with a damaged page and with a missing one.
      const t = getInstance(context).t;
      const note =
        text("problem") === "damaged" ? t("capture:retakes.note_damaged") : gapAfter !== null ? t("capture:retakes.note_missing", { n: gapAfter }) : null;
      outcome = await sendRetakeRequest(deps, tenant, actor, { requestId, gapAfter, pagesRevision, entryId, note });
      break;
    }
    case "withdraw":
      outcome = await withdrawRetakeRequest(deps, tenant, actor, { requestId });
      break;
    case "withdraw_capture": {
      const { withdrawCaptureRequest } = await import("~/lib/capture/capture-requests.server");
      outcome = await withdrawCaptureRequest(deps, tenant, actor, { requestId });
      break;
    }
    case "place":
      outcome = await placeInsertedPages(deps, tenant, actor, { requestId, entryId: entryId ?? "", pagesRevision, from: number("from"), through: number("through") });
      break;
    default:
      throw new Response(null, { status: 400 });
  }
  return data(outcome, { status: outcome.ok ? 200 : 409 });
}

/** The state chips' colour pairs: sent back, partial progress, waiting, and gone missing. */
const STATE_STYLES: Record<RetakeState, string> = {
  requested: "bg-madder-tint text-madder-deep",
  sent: "bg-saffron-tint text-saffron-deep",
  replaced: "bg-stone-100 text-stone-600",
  missing: "bg-madder-tint text-madder-deep",
};

export default function RetakesPage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("capture");
  const { volumes, requests, canManage, worker, command } = loaderData;

  return (
    <div className="mx-auto max-w-6xl px-2 py-6">
      <CapturePageHeader title={t("retakes.title")} intro={t("retakes.intro")} />

      {requests.length > 0 ? <RequestsCard requests={requests} canManage={canManage} command={command} /> : null}

      {volumes.length === 0 && requests.length === 0 ? (
        <CaptureEmptyState icon={Repeat} title={t("retakes.empty_title")} body={t("retakes.empty_body")} />
      ) : volumes.length === 0 ? null : (
        <>
          <ol aria-label={t("retakes.legend_label")} className="mt-5 flex flex-wrap items-center gap-2 font-sans">
            {RETAKE_FLOW.map((state, i) => (
              <li key={state} className="flex items-center gap-2">
                {i > 0 ? <ArrowRight className="h-4 w-4 text-stone-400" aria-hidden="true" /> : null}
                <RetakeStateBadge state={state} />
              </li>
            ))}
            <li className="ml-3">
              <RetakeStateBadge state="missing" />
            </li>
          </ol>
          {volumes.map((v) => (
            <VolumeCard key={v.volumeId} volume={v} worker={worker} />
          ))}
        </>
      )}
    </div>
  );
}

/** The label of each state of a request; a request that cannot be met reads as open, with why below it. */
const REQUEST_STATE_KEYS: Record<RetakeRequestStatus, string> = {
  waiting: "retakes.request_state_open",
  not_processed: "retakes.request_state_open",
  not_retakable: "retakes.request_state_open",
  queued: "retakes.request_state_queued",
  sent: "retakes.request_state_sent",
  review: "retakes.request_state_review",
  processing: "retakes.request_state_processing",
  needs_entry: "retakes.request_state_choose",
};

const REQUEST_HINT_KEYS: Partial<Record<RetakeRequestStatus, string>> = {
  not_processed: "retakes.not_processed",
  not_retakable: "retakes.cannot_retake",
  needs_entry: "retakes.moved_entry",
};

const ROW_BUTTON = "inline-flex min-h-8 items-center justify-center whitespace-nowrap rounded-lg border px-2.5 text-[13px] font-semibold";
const ROW_BUTTON_QUIET = `${ROW_BUTTON} border-stone-300 bg-white text-indigo hover:bg-stone-50`;
const ROW_BUTTON_PRIMARY = `${ROW_BUTTON} border-indigo bg-indigo text-parchment hover:bg-indigo-deep`;

/**
 * What an admin can do with a request: once its new image is in review or
 * processed, nothing. One a page check asked for is open until its image
 * is replaced, and until then it can be withdrawn.
 */
function actionsOf(r: RetakeRequestRow): RetakeDialogMode[] {
  if (r.checkedPage !== undefined) return ["withdraw"];
  switch (r.status) {
    case "waiting":
      return ["withdraw", "send"];
    case "needs_entry":
      // With no entry beside the page there is none to choose, so the request can only be closed.
      return r.choices?.gaps.some((g) => g.entries.length > 0) ? ["place"] : ["withdraw"];
    case "review":
    case "processing":
      return [];
    default:
      return ["withdraw"];
  }
}

const ACTION_KEYS: Record<RetakeDialogMode, string> = {
  send: "retakes.meet",
  withdraw: "retakes.withdraw",
  place: "retakes.choose_entry",
};

/** The open retake requests filed from page flags, one row each. */
function RequestsCard({ requests, canManage, command }: { requests: RetakeRequestRow[]; canManage: boolean; command: RetakeCommand }) {
  const { t } = useTranslation("capture");
  const { formatDate } = useFormatters();
  const checked = requests.some((r) => r.checkedPage !== undefined);
  const intro = t(checked ? "retakes.requests_intro_all" : "retakes.requests_intro");
  const [open, setOpen] = useState<{ request: RetakeRequestRow; mode: RetakeDialogMode } | null>(null);
  return (
    <section aria-labelledby="retakes-requests" className="mt-6 overflow-hidden rounded-lg border border-stone-200 bg-white">
      <header className="border-b border-stone-200 px-5 py-4">
        <h2 id="retakes-requests" className="font-sans text-sm font-semibold text-indigo">
          {t(checked ? "retakes.requests_title_all" : "retakes.requests_title")}
        </h2>
        <p className="mt-1 font-serif text-[15px] text-stone-700">{canManage ? `${intro} ${t("retakes.requests_intro_manage")}` : intro}</p>
      </header>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[1080px] text-left font-sans text-sm">
          <thead>
            <tr className="border-b border-stone-200 bg-stone-50 text-xs font-semibold text-stone-600">
              <th scope="col" className="px-4 py-3">{t("retakes.requests_volume")}</th>
              <th scope="col" className="px-4 py-3">{t("retakes.requests_page")}</th>
              <th scope="col" className="px-4 py-3">{t("columns.state")}</th>
              <th scope="col" className="px-4 py-3">{t("retakes.requests_problem")}</th>
              <th scope="col" className="px-4 py-3">{t("columns.note")}</th>
              <th scope="col" className="px-4 py-3">{t("columns.asked_by")}</th>
              <th scope="col" className="px-4 py-3">{t("columns.asked")}</th>
              <th scope="col" className="px-4 py-3">{t("columns.outstanding")}</th>
              {canManage ? (
                <th scope="col" className="sticky right-0 border-l border-stone-200 bg-stone-50 px-4 py-3">
                  <span className="sr-only">{t("columns.actions")}</span>
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {requests.map((r) => (
              <tr key={r.id} className="border-b border-stone-100 align-top last:border-b-0">
                <th scope="row" className="px-4 py-3 text-left font-normal">
                  <span className="block font-mono text-xs text-indigo">{r.referenceCode}</span>
                  {r.pipelineVolumeId ? (
                    <Link to={volumeAddress(r.pipelineVolumeId)} className="block text-stone-700 hover:text-indigo hover:underline">{r.volumeName}</Link>
                  ) : (
                    <span className="block text-stone-700">{r.volumeName}</span>
                  )}
                </th>
                <td className="whitespace-nowrap px-4 py-3 text-stone-700">{r.pagePosition === null ? r.checkedPage : t("retakes.requests_page_n", { n: r.pagePosition })}</td>
                <td className="px-4 py-3">
                  <span className={`${BADGE_SHAPE} ${r.status === "needs_entry" ? "bg-saffron-tint text-saffron-deep" : "bg-stone-100 text-stone-600"}`}>
                    {t(REQUEST_STATE_KEYS[r.status])}
                  </span>
                  {REQUEST_HINT_KEYS[r.status] ? (
                    <p className="mt-1.5 max-w-[34ch] text-[13px] text-stone-600">
                      {t(REQUEST_HINT_KEYS[r.status] as string)}
                      {canManage && r.status === "not_retakable" ? ` ${t("retakes.cannot_retake_manage")}` : null}
                    </p>
                  ) : null}
                </td>
                <td className="px-4 py-3 font-semibold text-indigo">{t(problemLabelKey(r.problem))}</td>
                <td className="max-w-[28ch] px-4 py-3 text-stone-600">{r.note}</td>
                <td className="px-4 py-3 text-stone-700">{r.askedBy}</td>
                <td className="whitespace-nowrap px-4 py-3 text-stone-700">{formatDate(r.askedAt)}</td>
                <td className="whitespace-nowrap px-4 py-3 text-stone-700">{t("queue.waiting_days", { count: r.outstandingDays })}</td>
                {canManage ? (
                  <td className="sticky right-0 border-l border-stone-200 bg-white px-4 py-3">
                    <div className="flex flex-wrap justify-end gap-2">
                      {actionsOf(r).map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => setOpen({ request: r, mode })}
                          className={mode === "withdraw" ? ROW_BUTTON_QUIET : ROW_BUTTON_PRIMARY}
                        >
                          {t(ACTION_KEYS[mode])}
                        </button>
                      ))}
                    </div>
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {open ? <RetakeDialog key={`${open.request.id} ${open.mode}`} request={open.request} mode={open.mode} command={command} onClose={() => setOpen(null)} /> : null}
    </section>
  );
}

function RetakeStateBadge({ state }: { state: RetakeState }) {
  const { t } = useTranslation("capture");
  return <span className={`${BADGE_SHAPE} ${STATE_STYLES[state]}`}>{t(`retakes.state_${state}`)}</span>;
}

function VolumeCard({ volume, worker }: { volume: RetakeVolume; worker: boolean }) {
  const { t } = useTranslation("capture");
  const { formatDate, formatDateTime } = useFormatters();
  const headingId = `retakes-${volume.volumeId}`;

  return (
    <section aria-labelledby={headingId} className="mt-6 overflow-hidden rounded-lg border border-stone-200 bg-white">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-stone-200 px-5 py-4">
        <div>
          <h2 id={headingId} className="font-mono text-sm text-indigo">
            {volume.referenceCode}
          </h2>
          <p className="mt-1 font-serif text-[15px] text-stone-700">
            {volume.title ? `${volume.title} · ` : null}
            {t("retakes.to_retake", { count: volume.rows.length })}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-1 font-sans text-[13px] text-stone-600">
          {volume.sentAt !== null ? (
            <span>{t("retakes.sent_to_scanner", { date: formatDateTime(volume.sentAt) })}</span>
          ) : null}
          {volume.undecided > 0 ? (
            <>
              <span>{t("retakes.review_in_progress", { count: volume.undecided })}</span>
              <Link
                to={`/admin/capture/qc/${volume.volumeId}`}
                className="rounded-md border border-stone-200 bg-white px-4 py-2 text-sm font-semibold text-indigo hover:bg-stone-50"
              >
                {t("retakes.open_in_viewer")}
              </Link>
            </>
          ) : null}
          {worker ? (
            <Link to={volumeAddress(volume.volumeId)} className="font-semibold text-indigo hover:underline">{t("volume.open")}</Link>
          ) : null}
        </div>
      </header>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[960px] text-left font-sans text-sm">
          <thead>
            <tr className="border-b border-stone-200 bg-stone-50 text-xs font-semibold text-stone-600">
              <th scope="col" className="px-4 py-3">{t("columns.opening")}</th>
              <th scope="col" className="px-4 py-3">{t("columns.page_keys")}</th>
              <th scope="col" className="px-4 py-3">{t("columns.reason")}</th>
              <th scope="col" className="px-4 py-3">{t("columns.note")}</th>
              <th scope="col" className="px-4 py-3">{t("columns.asked_by")}</th>
              <th scope="col" className="px-4 py-3">{t("columns.asked")}</th>
              <th scope="col" className="px-4 py-3">{t("columns.outstanding")}</th>
              <th scope="col" className="px-4 py-3">{t("columns.state")}</th>
            </tr>
          </thead>
          <tbody>
            {volume.rows.map((r) => (
              <tr key={r.captuaRecordId} className="border-b border-stone-100 align-top last:border-b-0">
                <th scope="row" className="whitespace-nowrap px-4 py-3 text-left font-semibold text-stone-700">
                  {t("retakes.opening", { sequence: r.sequence })}
                </th>
                <td className="px-4 py-3 font-mono text-xs text-indigo-soft">
                  {r.pageKeys.map((k) => (
                    <span key={k} className="block">
                      {k}
                    </span>
                  ))}
                </td>
                <td className="px-4 py-3 font-semibold text-madder-deep">
                  {r.reason ? <span title={t(`reason_gloss.${r.reason}`)}>{t(`reason.${r.reason}`)}</span> : null}
                  {r.missingPage ? <span>{t("missing")}</span> : null}
                  {(r.reason || r.missingPage) && r.side ? " · " : null}
                  {r.side ? <span className="font-normal">{t(`side.${r.side}`)}</span> : null}
                </td>
                <td className="max-w-[24ch] px-4 py-3 text-stone-600">{r.note}</td>
                <td className="px-4 py-3 text-stone-700">{r.askedBy}</td>
                <td className="whitespace-nowrap px-4 py-3 text-stone-700">{formatDate(r.askedAt)}</td>
                <td className="whitespace-nowrap px-4 py-3 text-stone-700">
                  {t("queue.waiting_days", { count: r.outstandingDays })}
                </td>
                <td className="whitespace-nowrap px-4 py-3">
                  <RetakeStateBadge state={r.state} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// @version v0.12.0
