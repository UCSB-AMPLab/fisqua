/**
 * Capture QC — Move a Volume's Review
 *
 * This action-only resource route moves the capture QC review (the
 * `capture.qc` task) that holds a volume's current delivery, through
 * the task envelope, whose rules decide who may make each move. The
 * JSON body is `{ intent, writeId, note? }`:
 *
 *   - `send`: the doer sends the review to the scanner (the
 *     submission): every opening must be decided, and the drafts become
 *     the set the unit reads in the same batch; the review then waits
 *     for a reviewer, or is done at once where review is waived;
 *   - `approve`: a reviewer approves the review;
 *   - `send_back`: a reviewer returns it to its doer with a note
 *     (required); corrections reach the scanner at the next send.
 *
 * `writeId` is the task's, as the viewer read it, so a move made on an
 * older state is refused (`changed`). A refusal answers
 * `{ ok: false, reason }`; 404 `no_review` when no review holds the
 * delivery. A tenant without the digitization capability or the work
 * system gets a bare 404 first. GET answers 405.
 *
 * A confined volunteer reaches it only while their open capture QC
 * review covers the volume's current delivery
 * (`requireVolunteerCaptureAccess`; 404 otherwise).
 *
 * @version v0.12.0
 */
import type { Route } from "./+types/_auth.admin.capture.volumes.$volumeId.qc-task";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";

export async function action({ request, context, params }: Route.ActionArgs) {
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "digitization");
  requireCapability(tenant, "work_system");
  const user = context.get(userContext);
  const { drizzle } = await import("drizzle-orm/d1");
  const { moveQcTaskAction } = await import("~/lib/capture/qc-task-moves.server");
  const { requireVolunteerCaptureAccess } = await import("~/lib/volunteer.server");
  await requireVolunteerCaptureAccess(drizzle(context.cloudflare.env.DB), context, params.volumeId, "work");
  return moveQcTaskAction(drizzle(context.cloudflare.env.DB), request, params.volumeId, tenant, user, Date.now());
}

export async function loader() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}

// @version v0.12.0
