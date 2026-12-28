/**
 * Digitization — Process Volumes
 *
 * This action-only resource route sends captured volumes to be processed.
 * The Volumes screen posts `{ volumeIds }` to it and gets one result for
 * each: the run started, or the reason the volume was left out
 * (`ProcessRefusal`). A direct request to a resource route skips React
 * Router's own Origin check, so the action first requires the request to
 * come from this Worker's own origin (a bare 403 otherwise). A tenant
 * without the digitization capability gets a bare 404, and so does one
 * without the media pipeline; anyone who is not a steward of the
 * federation gets a bare 403. GET answers 405.
 *
 * @version v0.12.0
 */
import type { Route } from "./+types/_auth.admin.capture.volumes.process";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { requireSameOrigin } from "../lib/same-origin.server";

export async function action({ request, context }: Route.ActionArgs) {
  requireSameOrigin(request, context.cloudflare.env);
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "digitization");
  const user = context.get(userContext);
  const { processDepsFor, processVolumesAction } = await import("~/lib/pipeline/process.server");
  return processVolumesAction(processDepsFor(context.cloudflare.env), request, tenant, user);
}

export async function loader() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}

// @version v0.12.0
