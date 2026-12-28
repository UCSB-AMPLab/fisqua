/**
 * Volume Workflow API
 *
 * This API endpoint moves a volume's segmentation task. Action-only —
 * no loader, no component. POST accepts a form body carrying
 * `volumeId`, `projectId`, `intent` and, for a send-back, `note`:
 *
 *   - `start`: the doer starts work on an assigned or sent-back task;
 *   - `submit`: the doer submits the segmentation; it goes to review,
 *     or is approved at once when the doer is a Reviewer;
 *   - `approve`: a reviewer approves the volume;
 *   - `send_back`: a reviewer returns the same task to its doer, with
 *     a note (required).
 *
 * Each intent is a move of the volume's open segmentation task through
 * the task envelope (`app/lib/tasks/envelope.server.ts`), whose rules
 * decide who may make it: only the task's doer starts and submits, and
 * only someone who may review it approves or sends it back. The
 * segmentation kind's hooks move the volume's status and write the
 * activity rows in the same batch. A refusal comes back as
 * `{ ok: false, error, reason }`, with the envelope's reason.
 *
 * A lead's direct status override lives on the volume's manage page,
 * not here.
 *
 * @version v0.12.0
 */

import { userContext, tenantContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { apiErrorToken } from "../lib/api-error.server";
import { PROJECT_ROLES } from "../lib/validation/enums";
import type { TaskRefusal } from "../lib/tasks/envelope.server";
import type { Route } from "./+types/api.workflow";

const INTENTS = ["start", "submit", "approve", "send_back"] as const;
type Intent = (typeof INTENTS)[number];

/** The HTTP status a refusal of the envelope answers with. */
function refusalStatus(reason: TaskRefusal): number {
  switch (reason) {
    case "access_changed":
    case "not_allowed":
    case "self_review":
    case "steward_required":
    case "volunteers_off":
    case "not_for_volunteers":
      return 403;
    case "changed":
    case "person_access_changed":
    case "subject_has_task":
      return 409;
    case "subject_not_found":
    case "project_not_found":
      return 404;
    default:
      return 400;
  }
}

export async function action({ request, context }: Route.ActionArgs) {
  if (request.method !== "POST") {
    return Response.json({ ok: false, error: "Method not allowed" }, { status: 405 });
  }

  const { drizzle } = await import("drizzle-orm/d1");
  const { eq, and } = await import("drizzle-orm");
  const { requireProjectRole } = await import("../lib/permissions.server");
  const { volumes } = await import("../db/schema");
  const { volumeInProjectSql } = await import("../lib/project-volumes.server");
  const { loadTaskActor } = await import("../lib/tasks/actor.server");
  const { openTaskFor } = await import("../lib/tasks/subject-task.server");
  const { SEGMENTATION_KIND } = await import("../lib/tasks/kinds/segmentation.server");
  const { approveTask, sendBackTask, startTask, submitTask } = await import("../lib/tasks/envelope.server");

  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  const db = drizzle(context.cloudflare.env.DB);

  // Crowdsourcing endpoint: 404 where the tenant does not have the
  // module, matching the member routes that call it.
  requireCapability(tenant, "work_system");

  const formData = await request.formData();
  const volumeId = formData.get("volumeId") as string;
  const projectId = formData.get("projectId") as string;
  const intent = formData.get("intent") as Intent | null;
  const note = ((formData.get("note") as string | null) ?? "").trim();

  if (!volumeId || !projectId || !intent || !(INTENTS as readonly string[]).includes(intent)) {
    return Response.json(
      { ok: false, error: "volumeId, projectId, and intent are required" },
      { status: 400 }
    );
  }

  // The person must belong to the project named (or be an admin).
  await requireProjectRole(db, tenant.id, user.id, projectId, [...PROJECT_ROLES], user.isAdmin);

  // Both identifiers arrive in the request body, so nothing so far
  // ties them together: without this check a member of any project could
  // send their own projectId plus a foreign volumeId.
  const [linkedVolume] = await db
    .select({ id: volumes.id })
    .from(volumes)
    .where(and(eq(volumes.id, volumeId), eq(volumes.tenantId, tenant.id), volumeInProjectSql(projectId)))
    .limit(1)
    .all();

  if (!linkedVolume) {
    return Response.json({ ok: false, error: "Volume not found" }, { status: 404 });
  }
  // A volunteer moves only the task of a volume their task covers.
  const { requireVolunteerTaskAccess } = await import("../lib/volunteer.server");
  await requireVolunteerTaskAccess(db, context, [{ type: "volume", id: volumeId, needed: "work" }]);

  const task = await openTaskFor(db, tenant.id, SEGMENTATION_KIND, { type: "volume", id: volumeId });
  if (!task) {
    return Response.json({ ok: false, error: apiErrorToken(404), reason: "no_task" }, { status: 404 });
  }

  const c = { db, tenant, actor: await loadTaskActor(db, tenant, user), now: Date.now() };
  const ref = { taskId: task.id, expectedWriteId: task.writeId };
  const out =
    intent === "start"
      ? await startTask(c, ref)
      : intent === "submit"
        ? await submitTask(c, ref)
        : intent === "approve"
          ? await approveTask(c, ref)
          : await sendBackTask(c, { ...ref, note });

  if (!out.ok) {
    const status = refusalStatus(out.reason);
    return Response.json({ ok: false, error: apiErrorToken(status), reason: out.reason }, { status });
  }
  return Response.json({ ok: true });
}

// @version v0.12.0
