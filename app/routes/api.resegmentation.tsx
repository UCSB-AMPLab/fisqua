/**
 * Resegmentation Flags API
 *
 * This API endpoint is the back-end for the resegmentation-request
 * workflow — the affordance a cataloguer uses to ask a lead to
 * redraw the boundaries of one or more entries in a volume. POST
 * creates a new flag (problem type, affected entries, optional free
 * text description) anchored to a volume; PATCH resolves an open
 * flag once the lead has acted on it; GET lists open flags for a
 * volume so the segmentation viewer can surface them in the
 * outline.
 *
 * Every mutation is gated by `requireEntryAccess` so only members of
 * the project the entry belongs to can raise or resolve a flag, and
 * each transition writes to the activity log so the lead's
 * dashboard reflects the request without a separate write path.
 *
 * POST refuses (400) unless the entry belongs to the volume named and
 * both to the request's workspace, before a flag is written or the
 * volume's description paused.
 *
 * PATCH takes only a flag id, which proves nothing about the caller,
 * so it resolves the flag to its entry and runs the same guard the
 * other branches run: the guard is reached from the identifier the
 * request supplies.
 *
 * PATCH refuses (404) a flag whose entry is not of the flag's volume, or
 * that is not of the request's workspace, before resolving it.
 *
 * For a volunteer, each branch also checks, on the entry or volume it
 * has resolved, that one of their tasks covers it
 * (`requireVolunteerTaskAccess`).
 *
 * @version v0.12.0
 */

import { userContext, tenantContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { apiErrorToken } from "../lib/api-error.server";
import { PROJECT_ROLES } from "../lib/validation/enums";
import type { Route } from "./+types/api.resegmentation";

export async function action({ request, context }: Route.ActionArgs) {
  const { drizzle } = await import("drizzle-orm/d1");
  const { eq } = await import("drizzle-orm");
  const { requireEntryAccess } = await import("../lib/permissions.server");
  const { createResegmentationFlag, resolveResegmentationFlag } = await import(
    "../lib/resegmentation.server"
  );
  const { logActivity } = await import("../lib/workflow.server");
  const { resegmentationFlags } = await import("../db/schema");

  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  const db = drizzle(context.cloudflare.env.DB);

  // Crowdsourcing endpoint: 404 where the tenant does not have the
  // module, matching the member routes that call it.
  requireCapability(tenant, "work_system");

  if (request.method === "POST") {
    let body: any;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const { volumeId, entryId, problemType, affectedEntryIds, description } =
      body;

    if (!volumeId || !entryId || !problemType || !description) {
      return Response.json(
        {
          error:
            "volumeId, entryId, problemType, and description are required",
        },
        { status: 400 }
      );
    }

    try {
      // Verify entry access
      const { entry, volume } = await requireEntryAccess(
        db,
        tenant,
        entryId,
        user.id,
        user.isAdmin
      );
      // The entry must be of the volume named, and both of this
      // workspace, before a flag is written or description paused.
      if (volume.id !== volumeId || entry.tenantId !== tenant.id || volume.tenantId !== tenant.id) {
        return Response.json({ error: "volumeId does not match entry's volume" }, { status: 400 });
      }
      const { requireVolunteerTaskAccess } = await import("../lib/volunteer.server");
      await requireVolunteerTaskAccess(db, context, [{ type: "entry", id: entryId, needed: "read" }]);

      const result = await createResegmentationFlag(db, {
        volumeId,
        entryId,
        reportedBy: user.id,
        problemType,
        affectedEntryIds: affectedEntryIds ?? "[]",
        description,
      });

      // Log activity
      await logActivity(db, user.id, "resegmentation_flagged", {
        projectId: volume.projectId,
        volumeId,
        detail: JSON.stringify({
          entryId,
          flagId: result.id,
          problemType,
        }),
      });

      return Response.json({ ok: true, flagId: result.id });
    } catch (err) {
      if (err instanceof Response) {
        return Response.json(
          { error: apiErrorToken(err.status) },
          { status: err.status }
        );
      }
            // Server internals never reach the client: the 500 carries the
      // same stable token the catch helper uses for unknown statuses.
      return Response.json({ error: "generic" }, { status: 500 });
    }
  }

  if (request.method === "PATCH") {
    let body: any;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const { flagId } = body;

    if (!flagId) {
      return Response.json(
        { error: "flagId is required" },
        { status: 400 }
      );
    }

    try {
      // The flag id arrives from the request body, so it proves nothing
      // about who may resolve it. Resolve the flag to its entry first
      // and let requireEntryAccess run the tenant assert and the
      // membership check on the owning project — without this, any
      // authenticated user could resolve any flag in any tenant.
      const [flag] = await db
        .select({ entryId: resegmentationFlags.entryId, volumeId: resegmentationFlags.volumeId, tenantId: resegmentationFlags.tenantId })
        .from(resegmentationFlags)
        .where(eq(resegmentationFlags.id, flagId))
        .limit(1)
        .all();

      if (!flag || flag.tenantId !== tenant.id) {
        throw new Response("Not Found", { status: 404 });
      }

      // The flag's entry must be of the flag's volume, and both of this
      // workspace, before anything is resolved or unpaused.
      const { entry, volume } = await requireEntryAccess(db, tenant, flag.entryId, user.id, user.isAdmin);
      if (entry.tenantId !== tenant.id || entry.volumeId !== flag.volumeId || volume.tenantId !== tenant.id) {
        throw new Response("Not Found", { status: 404 });
      }
      const { requireVolunteerTaskAccess } = await import("../lib/volunteer.server");
      await requireVolunteerTaskAccess(db, context, [
        { type: "volume", id: flag.volumeId, needed: "read" },
        { type: "entry", id: flag.entryId, needed: "read" },
      ]);

      await resolveResegmentationFlag(db, flagId, user.id);
      return Response.json({ ok: true });
    } catch (err) {
      if (err instanceof Response) {
        return Response.json(
          { error: apiErrorToken(err.status) },
          { status: err.status }
        );
      }
            // Server internals never reach the client: the 500 carries the
      // same stable token the catch helper uses for unknown statuses.
      return Response.json({ error: "generic" }, { status: 500 });
    }
  }

  return Response.json({ error: "Method not allowed" }, { status: 405 });
}

export async function loader({ request, context }: Route.LoaderArgs) {
  if (request.method !== "GET") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  const { drizzle } = await import("drizzle-orm/d1");
  const { eq } = await import("drizzle-orm");
  const { requireVolumeRole } = await import("../lib/project-volumes.server");
  const { getOpenFlags } = await import("../lib/resegmentation.server");

  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  const db = drizzle(context.cloudflare.env.DB);

  // Crowdsourcing endpoint: 404 where the tenant does not have the
  // module, matching the member routes that call it.
  requireCapability(tenant, "work_system");

  const url = new URL(request.url);
  const volumeId = url.searchParams.get("volumeId");

  if (!volumeId) {
    return Response.json(
      { error: "volumeId query parameter is required" },
      { status: 400 }
    );
  }

  try {
    // Verify volume access
    await requireVolumeRole(
      db,
      tenant,
      user.id,
      volumeId,
      [...PROJECT_ROLES],
      user.isAdmin
    );
    const { requireVolunteerTaskAccess } = await import("../lib/volunteer.server");
    await requireVolunteerTaskAccess(db, context, [{ type: "volume", id: volumeId, needed: "read" }]);

    const flags = await getOpenFlags(db, volumeId);
    const isPaused = flags.length > 0;

    return Response.json({ flags, isPaused });
  } catch (err) {
    if (err instanceof Response) {
      return Response.json(
        { error: apiErrorToken(err.status) },
        { status: err.status }
      );
    }
        // Server internals never reach the client: the 500 carries the
    // same stable token the catch helper uses for unknown statuses.
    return Response.json({ error: "generic" }, { status: 500 });
  }
}

// @version v0.12.0
