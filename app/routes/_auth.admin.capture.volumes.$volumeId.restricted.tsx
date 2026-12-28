/**
 * Digitization — Restrict a Volume
 *
 * This action-only resource route sets or clears a volume's restricted
 * flag, from `{ restricted }`. A restricted volume is neither processed
 * nor published. A published volume and one a run holds are refused with
 * a 409 and the reason. The gates are those of the processing route: the
 * request's origin, the digitization and media pipeline capabilities,
 * and stewardship. GET answers 405.
 *
 * @version v0.12.0
 */
import type { Route } from "./+types/_auth.admin.capture.volumes.$volumeId.restricted";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { requireSameOrigin } from "../lib/same-origin.server";

export async function action({ request, context, params }: Route.ActionArgs) {
  requireSameOrigin(request, context.cloudflare.env);
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "digitization");
  const user = context.get(userContext);
  const { processDepsFor, setRestrictedAction } = await import("~/lib/pipeline/process.server");
  return setRestrictedAction(processDepsFor(context.cloudflare.env), request, params.volumeId, tenant, user);
}

export async function loader() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}

// @version v0.12.0
