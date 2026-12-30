/**
 * Digitization — Give a Page Check to a Person
 *
 * This action-only resource route gives the check of a processed volume's
 * pages to a person, from `{ reviewerId }`, or releases it for null.
 * Volumes posts to it. The rules are in
 * `lib/pipeline/page-check-person.server.ts`. It needs the digitization
 * capability and a request from the same origin. GET answers 405.
 *
 * @version v0.12.0
 */
import type { Route } from "./+types/_auth.admin.capture.volumes.$volumeId.page-check-person";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { requireSameOrigin } from "../lib/same-origin.server";

export async function action({ request, context, params }: Route.ActionArgs) {
  requireSameOrigin(request, context.cloudflare.env);
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "digitization");
  const user = context.get(userContext);
  const { drizzle } = await import("drizzle-orm/d1");
  const { assignPageCheckAction } = await import("~/lib/pipeline/page-check-person.server");
  return assignPageCheckAction(drizzle(context.cloudflare.env.DB), request, params.volumeId, tenant, user, Date.now());
}

export async function loader() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}

// @version v0.12.0
