/**
 * Digitization — Capture QC Queue
 *
 * This page lists the volumes waiting for capture review: handed over
 * and registered, with review images being prepared, or in capture QC,
 * and those with retakes requested whose current delivery still has
 * openings undecided, since the unit is asked for the retakes as soon as
 * an opening is rejected while review of the rest goes on. A volume with
 * retakes requested and every opening decided is on Retakes only.
 * Each row shows the volume's reviewer, how many of its current
 * delivery's openings are approved, rejected, excluded (not pages) and
 * undecided, and how
 * long it has waited, counted from when its current delivery was
 * received (the delivery's `received_at`, taken as the manifest is
 * registered), since that is when the openings became reviewable. A
 * volume whose earlier handover a retake replaced is marked as such;
 * when the retake's unchanged openings kept their approvals, the row
 * counts the openings it brought back that are still to review, in
 * place of the openings decided. A first delivery whose decision set has
 * not been sent carries, under the title, the advice to keep the volume
 * at hand.
 *
 * The tenant must have the digitization capability (a bare 404
 * otherwise). Those who work in capture (`captureAccess(...).worker`:
 * the tenant's digitization admins, its federation's stewards and its
 * federation's staff grants) see every waiting volume; those who may
 * assign the reviews (`mayAssignQcReviews`: a workspace admin, a capture
 * admin, a steward, or a Lead of the standing capture project) see them
 * too, and can assign, reassign or take over a review; a user
 * assigned as reviewer on one of the tenant's volumes sees only their
 * own volumes and no assignment control; anyone else gets a bare 403.
 * Assignment posts `{ reviewerId }` as JSON to the existing reviewer
 * route (`/admin/capture/volumes/:volumeId/reviewer`), which checks the
 * same roles and who may be assigned. The candidates are those it
 * accepts: the tenant's own users, as archive staff, and the other
 * members of its federation, under the federation's name.
 *
 * Each row says whether the volume can be reviewed now (`readiness`,
 * from `loadCaptureQueue`): ready to review, preparing review images,
 * review images not prepared yet, or review images failed, read from
 * the current delivery's review images for a volume with retakes
 * requested as for one in capture QC. The loader
 * lists the ready volumes first. Only a ready volume has Open, which
 * leads to it in the capture QC viewer (`/admin/capture/qc/:volumeId`);
 * the others show that review opens when the images are ready.
 * For those who work in capture, the title links to the volume's own page.
 * Preparing and retrying review images are steps on the Volumes page.
 * Assigning a reviewer does not wait for the images.
 *
 * @version v0.12.0
 */

import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { ClipboardCheck } from "lucide-react";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { volumeAddress } from "../lib/capture/volume-page";
import { waitingDays } from "../lib/capture/screens";
import type { CaptureQueueRow, ReviewerCandidates } from "../lib/capture/screens.server";
import { BADGE_SHAPE } from "../components/workflow/status-badge";
import {
  CaptureEmptyState,
  CapturePageHeader,
  DecisionBar,
  QueueReadinessBadge,
} from "../components/capture/capture-parts";
import { AssignControl } from "../components/capture/assign-control";
import type { Route } from "./+types/_auth.admin.capture.qc";
import { pageMeta, heading } from "../lib/page-title";

export function meta(args: Route.MetaArgs) {
  return pageMeta(
    args,
    heading("capture:queue.title"),
  );
}

export async function loader({ context }: Route.LoaderArgs) {
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "digitization");
  const user = context.get(userContext);
  const { drizzle } = await import("drizzle-orm/d1");
  const { captureAccess, federationNameOf, loadCaptureQueue, loadReviewerCandidates } = await import(
    "~/lib/capture/screens.server"
  );
  const db = drizzle(context.cloudflare.env.DB);
  const { mayAssignQcReviews } = await import("~/lib/capture/qc-tasks.server");
  const access = await captureAccess(db, tenant, user);
  const assigner = await mayAssignQcReviews(db, tenant, user);
  if (!access.worker && !access.reviewer && !assigner) throw new Response(null, { status: 403 });
  const now = Date.now();
  const volumes = await loadCaptureQueue(db, tenant.id, user, access.worker || assigner, now);
  const candidates = assigner ? await loadReviewerCandidates(db, tenant) : null;
  const federationName = candidates ? candidates.federationName : await federationNameOf(db, tenant);
  return { volumes, candidates, federationName: federationName ?? "", canAssign: assigner, worker: access.worker, now };
}

export default function CaptureQcQueuePage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation("capture");
  const { volumes, candidates, federationName, canAssign, worker, now } = loaderData;

  return (
    <div className="mx-auto max-w-6xl px-2 py-6">
      <CapturePageHeader title={t("queue.title")} intro={t("queue.intro", { federation: federationName })} />

      {volumes.length === 0 ? (
        <CaptureEmptyState icon={ClipboardCheck} title={t("queue.empty_title")} body={t("volumes.empty_body")} />
      ) : (
        <>
          <div className="mt-6 overflow-x-auto rounded-lg border border-stone-200 bg-white">
            <table className="w-full min-w-[960px] text-left font-sans text-sm">
              <thead>
                <tr className="border-b border-stone-200 bg-stone-50 text-xs font-semibold text-stone-600">
                  <th scope="col" className="px-4 py-3">{t("columns.reference_code")}</th>
                  <th scope="col" className="px-4 py-3">{t("columns.title")}</th>
                  <th scope="col" className="px-4 py-3">{t("columns.state")}</th>
                  <th scope="col" className="px-4 py-3">{t("columns.reviewer")}</th>
                  <th scope="col" className="w-[260px] px-4 py-3">{t("columns.progress")}</th>
                  <th scope="col" className="px-4 py-3">{t("columns.waiting")}</th>
                  <th scope="col" className="px-4 py-3">
                    <span className="sr-only">{t("columns.actions")}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {volumes.map((v) => (
                  <QueueRow key={v.referenceCode} row={v} candidates={candidates} canAssign={canAssign} worker={worker} now={now} />
                ))}
              </tbody>
            </table>
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 font-sans text-xs text-stone-600">
            <Legend swatch="bg-verdigris" label={t("queue.legend_approved")} />
            <Legend swatch="bg-madder" label={t("queue.legend_rejected")} />
            <Legend swatch="bg-stone-500" label={t("queue.legend_excluded")} />
            <Legend swatch="bg-stone-200" label={t("queue.legend_undecided")} />
          </div>
        </>
      )}
    </div>
  );
}

function Legend({ swatch, label }: { swatch: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className={`inline-block h-2 w-2 rounded-full ${swatch}`} aria-hidden="true" />
      {label}
    </span>
  );
}

function QueueRow({
  row,
  candidates,
  canAssign,
  worker,
  now,
}: {
  row: CaptureQueueRow;
  candidates: ReviewerCandidates | null;
  canAssign: boolean;
  worker: boolean;
  now: number;
}) {
  const { t } = useTranslation("capture");
  const ready = row.readiness === "ready";
  return (
    <tr className="border-b border-stone-100 last:border-b-0">
      <td className="px-4 py-3 font-mono text-[13px] text-indigo">{row.referenceCode}</td>
      <td className="px-4 py-3 font-serif text-[15px] text-stone-700">
        {worker && row.volumeId ? (
          <Link to={volumeAddress(row.volumeId)} className="hover:text-indigo hover:underline">{row.title ?? row.referenceCode}</Link>
        ) : (
          row.title
        )}
        {row.adviceLine ? <p className="mt-1 font-sans text-xs leading-snug text-saffron-deep">{t("advice")}</p> : null}
      </td>
      <td className="whitespace-nowrap px-4 py-3">
        <QueueReadinessBadge readiness={row.readiness} />
      </td>
      <td className="px-4 py-3">
        {row.reviewer ? (
          <span className="text-stone-700">{row.reviewer.name}</span>
        ) : (
          <span className="italic text-stone-500">{t("queue.not_assigned")}</span>
        )}
      </td>
      <td className="px-4 py-3">
        {row.hasEarlierDelivery ? (
          <span className={`${BADGE_SHAPE} mb-1.5 bg-saffron-tint text-saffron-deep`}>{t("queue.retakes_received")}</span>
        ) : null}
        <DecisionBar approved={row.approved} rejected={row.rejected} excluded={row.excluded} total={row.openings} />
        <p className="mt-1 text-xs text-stone-600">
          {row.reviewAgain !== null
            ? t("queue.review_again", { count: row.reviewAgain })
            : t("queue.decided", { decided: row.decided, total: row.openings })}
        </p>
      </td>
      <td className="whitespace-nowrap px-4 py-3 text-stone-700">
        {t("queue.waiting_days", { count: waitingDays(row.handedOverAt, now) })}
      </td>
      <td className="px-4 py-3">
        <div className="flex items-center justify-end gap-3">
          {canAssign && candidates && row.volumeId ? (
            <AssignControl action={`/admin/capture/volumes/${row.volumeId}/reviewer`} current={row.reviewer?.id ?? null} candidates={candidates} />
          ) : null}
          {ready && row.volumeId ? (
            <Link
              to={`/admin/capture/qc/${row.volumeId}`}
              className="rounded-md bg-indigo px-4 py-2 text-sm font-semibold text-parchment hover:bg-indigo-deep"
            >
              {t("queue.open")}
            </Link>
          ) : null}
          {!ready ? (
            <span className="max-w-[24ch] text-right text-xs text-stone-500">{t("next.review_opens")}</span>
          ) : null}
        </div>
      </td>
    </tr>
  );
}

// @version v0.12.0
