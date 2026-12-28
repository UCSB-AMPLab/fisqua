/**
 * Digitization — Finish a Page Check, or Approve It
 *
 * This action-only resource route ends a volume's page check, from
 * `{ checkId, revision, confirmed }`, and answers with its outcome. The person
 * the check's task is given to uses it, or a steward. From
 * `{ checkId, approve }`, with the write id of a finished check's task,
 * it approves that task for whoever may review it. The rules are in
 * `lib/pipeline/page-check.server.ts`. It needs the digitization
 * capability and a request from the same origin. GET answers 405.
 *
 * @version v0.12.0
 */
import type { Route } from "./+types/_auth.admin.capture.volumes.$volumeId.page-check";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { requireSameOrigin } from "../lib/same-origin.server";

export async function action({ request, context, params }: Route.ActionArgs) {
  requireSameOrigin(request, context.cloudflare.env);
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "digitization");
  const user = context.get(userContext);
  const { drizzle } = await import("drizzle-orm/d1");
  const { finishCheckAction } = await import("~/lib/pipeline/page-check.server");
  const deps = { db: drizzle(context.cloudflare.env.DB), now: () => Date.now(), newId: () => crypto.randomUUID() };
  return finishCheckAction(deps, request, params.volumeId, tenant, user);
}

export async function loader() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}

// @version v0.12.0
