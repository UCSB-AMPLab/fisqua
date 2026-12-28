/**
 * Digitization — Capture QC Viewer
 *
 * This page is the capture QC viewer for one volume, at
 * `/admin/capture/qc/:volumeId`: the openings of the volume's current
 * Captua handover, laid out for review, where a reviewer approves each
 * one or rejects it for retake and corrects the rotation of its images.
 * The queue's Open, the Volumes screen's Continue review and the
 * Retakes screen's Open in viewer lead here.
 *
 * The tenant must have the digitization capability (a bare 404
 * otherwise). The loader reads the volume through
 * `loadCaptureQcVolume`, which answers a bare 404 for a volume that is
 * not the tenant's or has no current delivery, and a bare 403 unless
 * the user is one of the tenant's digitization admins, a steward of its federation,
 * the volume's assigned reviewer or the doer of the capture QC review
 * that holds its delivery. The page has no action: the viewer posts its
 * decisions to the decisions route as JSON (`useDecisionQueue`), or,
 * while a review holds the delivery, its doer's to the drafts route, and
 * moves the review through `/admin/capture/volumes/:volumeId/qc-task`.
 *
 * With `?view=check` the page shows instead the check of the volume's
 * processed pages (`loadPageCheck`, `page-check-viewer.tsx`), and a
 * volume without one is a 404; `check` asks for a finished one by its
 * id. Its answers go to the page-answers and
 * page-check routes. Going from one view to the other reads the page
 * again.
 *
 * The page's search parameters (`opening`, `view`, `show`, `page`) change as
 * the reviewer works, and none of them changes what the loader reads,
 * so a change of search parameters alone does not reload it
 * (`shouldRevalidate`); the viewer's own revalidation, when another
 * write has moved the decision set on, does. The auth layout gives the viewer the full
 * height of the window and the sidebar's narrow rail, as it does the
 * segmentation viewer.
 *
 * A confined volunteer reaches it only while their open capture QC
 * review covers the volume's current delivery
 * (`requireVolunteerCaptureAccess`; 404 otherwise).
 *
 * @version v0.12.0
 */

import type { ShouldRevalidateFunctionArgs } from "react-router";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { CaptureQcViewer } from "../components/capture/viewer/capture-qc-viewer";
import { PageCheckViewer } from "../components/capture/viewer/page-check-viewer";
import type { Route } from "./+types/_auth.admin.capture.qc.$volumeId";
import { pageMeta, heading } from "../lib/page-title";
import { showsPages } from "../lib/capture/viewer";

export function meta(args: Route.MetaArgs) {
  const data = args.data;
  return pageMeta(
    args,
    data && ("pageCheck" in data ? data.pageCheck : data).volume?.referenceCode,
    heading(data && "pageCheck" in data ? "capture:state.pages_to_check" : "capture:queue.title"),
  );
}

export async function loader({ context, params, request }: Route.LoaderArgs) {
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "digitization");
  const user = context.get(userContext);
  const { drizzle } = await import("drizzle-orm/d1");
  const { loadCaptureQcVolume, loadPageCheck } = await import("~/lib/capture/viewer.server");
  // A volunteer opens only a volume whose open review is theirs.
  const { requireVolunteerCaptureAccess } = await import("~/lib/volunteer.server");
  await requireVolunteerCaptureAccess(drizzle(context.cloudflare.env.DB), context, params.volumeId, "read");
  const url = new URL(request.url);
  if (showsPages(url.search)) {
    const pageCheck = await loadPageCheck(drizzle(context.cloudflare.env.DB), tenant, user, params.volumeId, Date.now(), url.searchParams.get("check"));
    if (!pageCheck) throw new Response(null, { status: 404 });
    return { pageCheck };
  }
  return loadCaptureQcVolume(drizzle(context.cloudflare.env.DB), tenant, user, params.volumeId, Date.now());
}

export function shouldRevalidate({ currentUrl, nextUrl, formMethod, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs) {
  // Only the search parameters changed; a revalidation of the same
  // address (after another write moved the decision set on) still runs.
  if (!formMethod && currentUrl.pathname === nextUrl.pathname && currentUrl.search !== nextUrl.search) {
    return showsPages(currentUrl.search) !== showsPages(nextUrl.search) || currentUrl.searchParams.get("check") !== nextUrl.searchParams.get("check");
  }
  return defaultShouldRevalidate;
}

export default function CaptureQcViewerPage({ loaderData }: Route.ComponentProps) {
  if ("pageCheck" in loaderData) return <PageCheckViewer key={loaderData.pageCheck.check.id} data={loaderData.pageCheck} />;
  return <CaptureQcViewer key={loaderData.delivery.manifestId} data={loaderData} />;
}

// @version v0.12.0
