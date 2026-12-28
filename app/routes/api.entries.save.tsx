/**
 * Entries Save API
 *
 * This API endpoint is the persistence path for the segmentation
 * viewer's outline. Action-only — no loader, no component. The
 * cataloguing workspace POSTs here on debounced autosave.
 *
 * The save looks up the target volume, runs the project-role guard
 * (`requireVolumeRole`) and the volume-access guard
 * (`loadSubjectAccess`, over the volume's open segmentation task), so
 * only a workspace admin, a lead of a project holding the volume, the
 * task's doer while they hold it, or the person reviewing it can change
 * the entries. It then delegates to `saveEntries`, which writes the
 * outline whole or not at all. When the access comes from the task, the
 * save first checks that the task is still the person's to change, so a
 * release, reassignment or submission after the check makes the save
 * fail (409, `task_changed`) and write nothing. A save that would
 * delete an entry an open record proposal cites is refused (409,
 * `entry_cited`, with the names the proposals propose).
 *
 * The request names the `pagesRevision` of the volume the outline was
 * drawn on (0 when it names none). When a retake has changed the
 * volume's pages since, the save is refused (409, `pages_changed`),
 * because its page numbers are the old ones.
 *
 * The first save on an unstarted volume moves it to `in_progress` and
 * logs that move. A save by the task's doer while the task is assigned
 * or sent back also starts the task (`startTask`); after a send-back
 * it clears the reviewer's edit markers (`modifiedBy`) on the volume's
 * entries, since the doer has taken the volume back. The answer says
 * whether the save moved the work (`moved`), so the viewer can reload
 * the volume's status and task and offer "Submit for review" at once.
 *
 * @version v0.12.0
 */

import { userContext, tenantContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { PROJECT_ROLES } from "../lib/validation/enums";
import type { Route } from "./+types/api.entries.save";

export async function action({ request, context }: Route.ActionArgs) {
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  const { drizzle } = await import("drizzle-orm/d1");
  const { eq, and, isNotNull } = await import("drizzle-orm");
  const { loadSubjectAccess } = await import("../lib/permissions.server");
  const { requireVolumeRole } = await import("../lib/project-volumes.server");
  const { composePagesUnchangedGuard, PAGES_CHANGED, PagesChangedError, saveEntries } = await import("../lib/entries.server");
  const { logActivity } = await import("../lib/workflow.server");
  const { volumes, entries } = await import("../db/schema");
  const { SEGMENTATION_KIND } = await import("../lib/tasks/kinds/segmentation.server");
  const { startTask } = await import("../lib/tasks/envelope.server");

  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  const db = drizzle(context.cloudflare.env.DB);

  // Crowdsourcing endpoint: 404 where the tenant does not have the
  // module, matching the member routes that call it.
  requireCapability(tenant, "work_system");

  const formData = await request.formData();
  const volumeId = formData.get("volumeId") as string;
  const entriesJson = formData.get("entries") as string;

  // The page list the outline was drawn on; a screen opened before it was sent has seen no change of pages.
  const pagesRevision = Number(formData.get("pagesRevision") ?? 0);

  if (!volumeId || !entriesJson) {
    return Response.json(
      { error: "volumeId and entries are required" },
      { status: 400 }
    );
  }

  const volumeRow = await db
    .select({ status: volumes.status })
    .from(volumes)
    .where(and(eq(volumes.id, volumeId), eq(volumes.tenantId, tenant.id)))
    .get();

  if (!volumeRow) {
    return Response.json({ error: "Volume not found" }, { status: 404 });
  }
  // A volunteer saves only the outline of a volume their task covers.
  const { requireVolunteerTaskAccess } = await import("../lib/volunteer.server");
  await requireVolunteerTaskAccess(db, context, [{ type: "volume", id: volumeId, needed: "work" }]);

  // A member of any project that holds the volume may reach it; what
  // they may do follows the volume's task.
  const { projectId, memberships } = await requireVolumeRole(
    db,
    tenant,
    user.id,
    volumeId,
    [...PROJECT_ROLES],
    user.isAdmin
  );
  const isLead = memberships.some((m) => m.role === "lead");
  const { accessLevel, actor, task } = await loadSubjectAccess(
    db, tenant, user, SEGMENTATION_KIND, { type: "volume", id: volumeId }, isLead,
  );

  if (accessLevel === "readonly") {
    return Response.json(
      { error: "You do not have edit access to this volume" },
      { status: 403 }
    );
  }

  let parsedEntries;
  try {
    parsedEntries = JSON.parse(entriesJson);
  } catch {
    return Response.json({ error: "Invalid entries JSON" }, { status: 400 });
  }

  // When the access comes from the task, the save first
  // checks that the task is still the person's to change.
  const { composeTaskHeld, TASK_NOT_HELD } = await import("../lib/tasks/subject-guard.server");
  const { isBatchGuardError } = await import("../lib/batch-guard.server");
  const viaTask = !user.isAdmin && !isLead && task !== null;
  const guards = [
    ...(viaTask ? [composeTaskHeld(db, task, user.id, accessLevel === "review" ? "review" : "edit")] : []),
    composePagesUnchangedGuard(db, tenant.id, volumeId, pagesRevision),
  ];
  try {
    await saveEntries(db, volumeId, parsedEntries, guards);
  } catch (e) {
    if (e instanceof PagesChangedError) {
      return Response.json({ error: PAGES_CHANGED }, { status: 409 });
    }
    if (isBatchGuardError(e, TASK_NOT_HELD)) {
      return Response.json({ error: "task_changed" }, { status: 409 });
    }
    // An entry an open record proposal cites stays: the save is refused, naming the proposals.
    const { EntryCitedError, ENTRY_CITED, openCitingProposals } = await import("../lib/entry-citations.server");
    if (e instanceof EntryCitedError) {
      return Response.json({ error: ENTRY_CITED, names: e.names }, { status: 409 });
    }
    if (isBatchGuardError(e, ENTRY_CITED)) {
      const { sql } = await import("drizzle-orm");
      const names = await openCitingProposals(db, sql`SELECT id FROM entries WHERE volume_id = ${volumeId}`);
      return Response.json({ error: ENTRY_CITED, names }, { status: 409 });
    }
    // Server internals never reach the client: a stable token, never
    // exception prose.
    return Response.json({ error: "invalid" }, { status: 400 });
  }

  // Whether this save moved the work: the volume out of unstarted, or
  // the task into progress. The viewer reloads what it shows when it
  // did, so the doer sees "Submit for review" without a reload.
  let moved = false;
  // Auto-transition: an unstarted volume is in progress once saved.
  // The conditional UPDATE settles a race between two first saves.
  if (volumeRow.status === "unstarted") {
    moved = true;
    await db
      .update(volumes)
      .set({ status: "in_progress", updatedAt: Date.now() })
      .where(and(eq(volumes.id, volumeId), eq(volumes.status, "unstarted")));
    await logActivity(db, user.id, "status_changed", {
      projectId,
      volumeId,
      detail: JSON.stringify({ from: "unstarted", to: "in_progress", auto: true }),
    });
  }

  // The doer's save starts their task; after a send-back it takes the
  // volume back, clearing the reviewer's edit markers.
  if (task && task.assigneeId === user.id && (task.state === "assigned" || task.state === "sent_back")) {
    const started = await startTask(
      { db, tenant, actor, now: Date.now() },
      { taskId: task.id, expectedWriteId: task.writeId },
    );
    if (started.ok) moved = true;
    if (started.ok && task.state === "sent_back") {
      await db
        .update(entries)
        .set({ modifiedBy: null, updatedAt: Date.now() })
        .where(and(eq(entries.volumeId, volumeId), isNotNull(entries.modifiedBy)));
    }
  }

  return Response.json({ success: true, moved });
}

// @version v0.12.0
