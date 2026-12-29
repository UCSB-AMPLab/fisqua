/**
 * Digitization — Change the Pages of a Published Volume
 *
 * This action-only resource route takes what a steward does on the page
 * of a published volume: `{ action: "mark", listId, revision, pageKey,
 * change, reason?, note? }` keeps the change asked for on one page, or
 * takes it away when `change` is null; `discard` drops every change
 * marked, and `send` sends them, or processes the volume again when none
 * is marked. The rules are in `lib/pipeline/volume-changes.server.ts`.
 *
 * It needs the digitization capability, a request from the same origin
 * (a bare 403 otherwise) and the standing that processing volumes needs:
 * a bare 404 without the media pipeline, and a bare 403 for anyone who is
 * not a steward of the federation. GET answers 405.
 *
 * @version v0.12.0
 */
import type { Route } from "./+types/_auth.admin.capture.volumes.$volumeId.changes";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { requireSameOrigin } from "../lib/same-origin.server";

export async function action({ request, context, params }: Route.ActionArgs) {
  requireSameOrigin(request, context.cloudflare.env);
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "digitization");
  const user = context.get(userContext);
  const { processDepsFor } = await import("~/lib/pipeline/process.server");
  const { volumeChangesAction } = await import("~/lib/pipeline/volume-changes.server");
  return volumeChangesAction(processDepsFor(context.cloudflare.env), request, params.volumeId, tenant, user);
}

export async function loader() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}

// @version v0.12.0
