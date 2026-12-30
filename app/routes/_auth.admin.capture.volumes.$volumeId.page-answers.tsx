/**
 * Digitization — Answer One Page of a Check
 *
 * This action-only resource route keeps the answer a reviewer gives one page of a
 * volume's page check, or clears it, from
 * `{ checkId, pageKey, revision, answer, reason?, note? }`. It answers
 * with the check's new revision. The person
 * the check's task is given to uses it, or a steward; the rules are in
 * `lib/pipeline/page-check.server.ts`. It needs the digitization
 * capability and a request from the same origin. GET answers 405.
 *
 * @version v0.12.0
 */
import type { Route } from "./+types/_auth.admin.capture.volumes.$volumeId.page-answers";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { requireSameOrigin } from "../lib/same-origin.server";

export async function action({ request, context, params }: Route.ActionArgs) {
  requireSameOrigin(request, context.cloudflare.env);
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "digitization");
  const user = context.get(userContext);
  const { drizzle } = await import("drizzle-orm/d1");
  const { pageAnswersAction } = await import("~/lib/pipeline/page-check.server");
  const deps = { db: drizzle(context.cloudflare.env.DB), now: () => Date.now(), newId: () => crypto.randomUUID() };
  return pageAnswersAction(deps, request, params.volumeId, tenant, user);
}

export async function loader() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}

// @version v0.12.0
