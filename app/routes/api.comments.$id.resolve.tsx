/**
 * Comments API — Resolve
 *
 * This API endpoint accepts a POST that marks one comment thread as
 * resolved. Scoped to project leads and reviewers; it writes the
 * resolve timestamp and resolver id onto
 * the thread row so the audit trail survives. A comment the person may
 * not read has the answer of one that does not exist, given before the
 * request's body is read (`requireReadableComment`).
 *
 * @version v0.12.0
 */
import { userContext, tenantContext } from "../context";
import { PROJECT_ROLES } from "../lib/validation/enums";
import { requireCapability } from "../lib/tenant";
import { apiErrorToken } from "../lib/api-error.server";
import { ACCESS_CHANGED } from "../lib/access-refusal";
import type { Route } from "./+types/api.comments.$id.resolve";

export async function action({ request, context, params }: Route.ActionArgs) {
  if (request.method !== "POST") {
 return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  const commentId = params.id;
  if (!commentId) {
 return Response.json({ error: "Missing comment id" }, { status: 400 });
  }

  const { drizzle } = await import("drizzle-orm/d1");
  const { resolveComment } = await import("../lib/comments.server");
  const { accessRefusal, composeAccessHeld, volumeHeld } = await import("../lib/privilege-guards.server");
  const { logActivity } = await import("../lib/workflow.server");
  const { z } = await import("zod");
  const { requireReadableComment } = await import("../lib/comment-access.server");
  const { requireVolumeRole } = await import("../lib/project-volumes.server");

  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  const db = drizzle(context.cloudflare.env.DB);

  // Crowdsourcing endpoint: 404 where the tenant does not have the
  // module, matching the member routes that call it.
  requireCapability(tenant, "work_system");

  const { volumeId } = await requireReadableComment(db, context, commentId);

  let body: any;
  try {
 body = await request.json();
  } catch {
 return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const ResolveSchema = z.object({ resolved: z.boolean() }).strict();
  const parsed = ResolveSchema.safeParse(body);
  if (!parsed.success) {
 return Response.json(
 { error: parsed.error.issues[0]?.message ?? "Invalid body" },
 { status: 400 },
 );
  }
  const { resolved } = parsed.data;

  try {
    const requiredRoles = resolved ? [...PROJECT_ROLES] : ["lead"];
    // A role in any project that holds the volume applies; the activity
    // row names the holding project the role was found in.
    const { projectId: volumeProjectId } = await requireVolumeRole(
      db,
      tenant,
      user.id,
      volumeId,
      requiredRoles,
      user.isAdmin,
    );
    const volume = { projectId: volumeProjectId };

 const result = await resolveComment(db, commentId, user.id, resolved, [composeAccessHeld(db, tenant, volumeHeld(user, volumeId, requiredRoles))]);

 if (result.changed) {
 await logActivity(
 db,
 user.id,
 resolved ? "comment_resolved" : "comment_unresolved",
 {
 projectId: volume.projectId,
 volumeId,
 detail: JSON.stringify({
 commentId,
 pageId: result.pageId,
 entryId: result.entryId,
 }),
 },
 );
 }

 return Response.json({ ok: true, changed: result.changed });
  } catch (err) {
 if (accessRefusal(err)) return Response.json({ error: ACCESS_CHANGED }, { status: 403 });
 if (err instanceof Response) {
 return Response.json({ error: apiErrorToken(err.status) }, { status: err.status });
 }
  // Server internals never reach the client: the 500 carries the
 // same stable token the catch helper uses for unknown statuses.
 return Response.json({ error: "generic" }, { status: 500 });
  }
}

// @version v0.12.0
