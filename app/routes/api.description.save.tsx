/**
 * Description Save API
 *
 * This API endpoint is the workflow spine for the entry description
 * editor. Action-only — no loader, no component. The editor POSTs a
 * JSON body whose `action` selects one of four operations: autosave
 * (no `action`), submit, approve, and send back (with a `comment`).
 *
 * The guard is `requireDescriptionAccess`, which reads the entry's open
 * description task: autosave needs edit access (an admin, a lead, or
 * the task's doer while they hold it). Submitting, approving and
 * sending back are moves of that task through the task envelope
 * (`app/lib/tasks/envelope.server.ts`), whose rules decide who may make
 * them: only the doer submits, and only someone who may review the
 * task approves or sends it back. The description kind's hooks move
 * the entry's status and write the activity rows in the same batch.
 *
 *   - A submission with a required field empty comes back as 422 with
 *     the fields missing, as the editor shows them.
 *   - A send-back's note is also left on the entry as a comment, so the
 *     doer reads it in the editor's thread.
 *   - An autosave is one batch: a guard first that the person still has
 *     the access it was allowed on, on the volume (`volumeHeld`; 403
 *     `access_changed` otherwise); when the access comes from the task, a
 *     guard that the task is still the person's to change (a
 *     release, reassignment or submission since the check makes it fail
 *     with 409 `task_changed`), the fields, and the entry's first move
 *     to `in_progress` with its activity row. An admin's or a lead's
 *     save moves the entry too while someone holds its task, so that
 *     the doer can submit it as it is. Whether someone does, and that
 *     the entry has not started, are asked again in the batch, and the
 *     activity row is written only when the entry moved. Only the doer's save then starts
 *     their task when it is assigned or sent back.
 *
 * A refusal of the envelope comes back as `{ error, reason }`.
 *
 * @version v0.12.0
 */

import { userContext, tenantContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { ACCESS_CHANGED } from "../lib/access-refusal";
import { commentAuthorRole } from "../lib/people";
import type { TaskRefusal } from "../lib/tasks/envelope.server";
import { PROJECT_ROLES } from "../lib/validation/enums";
import type { Route } from "./+types/api.description.save";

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
      return 409;
    default:
      return 400;
  }
}

export async function action({ request, context }: Route.ActionArgs) {
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  const { drizzle } = await import("drizzle-orm/d1");
  const { and, eq, sql } = await import("drizzle-orm");
  const { requireDescriptionAccess } = await import("../lib/permissions.server");
  const { composeSaveDescription, descriptionErrors } = await import("../lib/description.server");
  const { composeTaskHeld, TASK_NOT_HELD } = await import("../lib/tasks/subject-guard.server");
  const { accessRefusal, composeAccessHeld, volumeHeld } = await import("../lib/privilege-guards.server");
  const { isBatchGuardError } = await import("../lib/batch-guard.server");
  const { createComment } = await import("../lib/comments.server");
  const { composeActivityIfMoved } = await import("../lib/workflow.server");
  const { entries } = await import("../db/schema");
  const { approveTask, sendBackTask, startTask, submitTask } = await import("../lib/tasks/envelope.server");
  const { apiErrorToken } = await import("../lib/api-error.server");

  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  const db = drizzle(context.cloudflare.env.DB);

  // Crowdsourcing endpoint: 404 where the tenant does not have the
  // module, matching the member routes that call it.
  requireCapability(tenant, "work_system");

  let body: any;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const { entryId, fields, action: actionType, comment } = body;

  if (!entryId) {
    return Response.json({ error: "entryId is required" }, { status: 400 });
  }

  try {
    const { memberships, volume, entry, accessLevel, actor, task } = await requireDescriptionAccess(db, tenant, entryId, user);
    // A volunteer saves and submits only an entry their task covers.
    const { requireVolunteerTaskAccess } = await import("../lib/volunteer.server");
    await requireVolunteerTaskAccess(db, context, [{ type: "entry", id: entry.id, needed: "work" }]);
    const c = { db, tenant, actor, now: Date.now() };
    const refused = (reason: TaskRefusal) => {
      const status = refusalStatus(reason);
      return Response.json({ error: apiErrorToken(status), reason }, { status });
    };

    if (actionType === "submit" || actionType === "approve" || actionType === "send_back") {
      if (!task) return Response.json({ error: apiErrorToken(404), reason: "no_task" }, { status: 404 });
      const ref = { taskId: task.id, expectedWriteId: task.writeId };

      if (actionType === "submit") {
        const validationErrors = descriptionErrors(entry);
        if (validationErrors.length > 0) {
          return Response.json({ error: "Validation failed", validationErrors }, { status: 422 });
        }
        const out = await submitTask(c, ref);
        return out.ok ? Response.json({ ok: true }) : refused(out.reason);
      }

      if (actionType === "approve") {
        const out = await approveTask(c, ref);
        return out.ok ? Response.json({ ok: true }) : refused(out.reason);
      }

      const note = typeof comment === "string" ? comment.trim() : "";
      if (!note) {
        return Response.json({ error: "comment is required for send_back action" }, { status: 400 });
      }
      const out = await sendBackTask(c, { ...ref, note });
      if (!out.ok) return refused(out.reason);
      await createComment(db, {
        target: { kind: "entry", entryId },
        volumeId: entry.volumeId,
        parentId: null,
        authorId: user.id,
        authorRole: commentAuthorRole(memberships, user.standing),
        text: note,
      });
      return Response.json({ ok: true });
    }

    // Default: autosave (no status change but the first).
    if (!fields) {
      return Response.json({ error: "fields object is required for autosave" }, { status: 400 });
    }
    if (accessLevel !== "edit") throw new Response("Forbidden", { status: 403 });

    // One batch: the save, the entry's first move to in progress while
    // someone holds its task, whoever edits it, so that they can submit
    // it, and, when the access comes from the task, a guard
    // first that the task is still the person's to change.
    const isDoer = task !== null && task.assigneeId === user.id;
    const isLead = memberships.some((m) => m.role === "lead");
    const now = Date.now();
    const statements: any[] = [];
    if (!user.isAdmin && !isLead && task) statements.push(composeTaskHeld(db, task, user.id, "edit"));
    const update = composeSaveDescription(db, entryId, fields, now);
    if (update) statements.push(update);
    if (task && ["assigned", "in_progress", "sent_back"].includes(task.state) && entry.descriptionStatus === "unassigned") {
      statements.push(
        db
          .update(entries)
          .set({ descriptionStatus: "in_progress", updatedAt: now })
          .where(
            and(
              eq(entries.id, entryId),
              eq(entries.descriptionStatus, "unassigned"),
              sql`EXISTS (SELECT 1 FROM tasks WHERE id = ${task.id} AND state IN ('assigned', 'in_progress', 'sent_back'))`,
            ),
          ),
        // Right after the move, which `changes()` reads.
        composeActivityIfMoved(db, {
          tenantId: tenant.id,
          userId: user.id,
          event: "description_status_changed",
          projectId: task.projectId,
          volumeId: volume.id,
          detail: { entryId, from: "unassigned", to: "in_progress", auto: true },
          now,
        }),
      );
    }
    if (statements.length > 0) {
      const held = volumeHeld(user, volume.id, isLead ? ["lead"] : PROJECT_ROLES);
      try {
        await db.batch([composeAccessHeld(db, tenant, held), ...statements]);
      } catch (e) {
        if (accessRefusal(e)) return Response.json({ error: ACCESS_CHANGED }, { status: 403 });
        if (isBatchGuardError(e, TASK_NOT_HELD)) return Response.json({ error: "task_changed" }, { status: 409 });
        throw e;
      }
    }
    if (isDoer && (task!.state === "assigned" || task!.state === "sent_back")) {
      await startTask(c, { taskId: task!.id, expectedWriteId: task!.writeId });
    }
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof Response) {
      return Response.json({ error: apiErrorToken(err.status) }, { status: err.status });
    }
    // Server internals never reach the client: the 500 carries the
    // same stable token the catch helper uses for unknown statuses.
    return Response.json({ error: "generic" }, { status: 500 });
  }
}

// @version v0.12.0
