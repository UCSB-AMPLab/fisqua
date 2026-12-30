/**
 * Capture QC — Record a Review's Drafts
 *
 * This action-only resource route records the drafts of the capture QC
 * review that holds a volume's current delivery: the decisions its doer
 * makes in the viewer while the review lasts, which the unit never
 * reads until the review is sent to the scanner. The body is the
 * decisions route's JSON. `recordDraftsAction` (`qc-drafts.server.ts`)
 * lets through only the review's doer while it is assigned, in progress
 * or sent back (a bare 403 otherwise, 409 `no_review` with no review),
 * checks the body as the decisions route does, writes the drafts in one
 * guarded batch, and starts an assigned or sent-back review, answering
 * `{ drafts, moved }`. A tenant without the digitization capability or
 * the work system gets a bare 404 first. GET answers 405.
 *
 * A confined volunteer reaches it only while their open capture QC
 * review covers the volume's current delivery
 * (`requireVolunteerCaptureAccess`; 404 otherwise).
 *
 * @version v0.12.0
 */
import type { Route } from "./+types/_auth.admin.capture.volumes.$volumeId.drafts";
import { tenantContext, userContext } from "../context";
import { requireCapability } from "../lib/tenant";

export async function action({ request, context, params }: Route.ActionArgs) {
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "digitization");
  requireCapability(tenant, "work_system");
  const user = context.get(userContext);
  const { drizzle } = await import("drizzle-orm/d1");
  const { recordDraftsAction } = await import("~/lib/capture/qc-drafts.server");
  const { startTask } = await import("~/lib/tasks/envelope.server");
  const { loadTaskActor } = await import("~/lib/tasks/actor.server");
  const db = drizzle(context.cloudflare.env.DB);
  const { requireVolunteerCaptureAccess } = await import("~/lib/volunteer.server");
  await requireVolunteerCaptureAccess(db, context, params.volumeId, "work");
  return recordDraftsAction(
    { db, now: () => Date.now(), newId: () => crypto.randomUUID() },
    request,
    params.volumeId,
    tenant,
    user,
    async (task) => {
      const out = await startTask(
        { db, tenant, actor: await loadTaskActor(db, tenant, user), now: Date.now() },
        { taskId: task.id, expectedWriteId: task.writeId },
      );
      return out.ok;
    },
  );
}

export async function loader() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}

// @version v0.12.0
