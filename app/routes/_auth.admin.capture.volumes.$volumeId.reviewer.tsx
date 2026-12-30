/**
 * Capture QC — Assign the Reviewer
 *
 * This action-only resource route assigns, reassigns or releases the
 * capture QC review (the `capture.qc` task) of one pipeline volume's
 * current delivery. It has no page of its own; the Capture QC queue
 * posts to it. The route hands the request to `assignQcReviewAction`
 * (`qc-tasks.server.ts`), which lets through only those who work in
 * capture (anyone else gets a bare 403), reads `{ "reviewerId": ... }`
 * (null releases the review to the backlog), files the review given to
 * the person when the delivery has none, and answers with the person
 * now holding it, or with a refusal code. A tenant without the
 * digitization capability gets a bare 404 first. GET answers 405.
 *
 * @version v0.12.0
 */
import type { Route } from "./+types/_auth.admin.capture.volumes.$volumeId.reviewer";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";

export async function action({ request, context, params }: Route.ActionArgs) {
  const tenant = context.get(tenantContext);
  // The digitization capability gates the interface: with it off these
  // actions answer a bare 404, as the screens do. The Captua link's own
  // endpoints (manifests, status, and the unit's decisions read) are not
  // gated by it, so a unit keeps working whatever the interface shows.
  requireCapability(tenant, "digitization");
  const user = context.get(userContext);
  const { drizzle } = await import("drizzle-orm/d1");
  const { assignQcReviewAction } = await import("~/lib/capture/qc-tasks.server");
  return assignQcReviewAction(drizzle(context.cloudflare.env.DB), request, params.volumeId, tenant, user, Date.now());
}

export async function loader() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}

// @version v0.12.0
