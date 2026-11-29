/**
 * Comments API — Resolve
 *
 * This API endpoint accepts a POST that marks one comment thread as
 * resolved. Scoped to project leads and reviewers; it writes the
 * resolve timestamp and resolver id onto
 * the thread row so the audit trail survives.
 *
 * @version v0.10.0
 */
import { userContext, tenantContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { apiErrorToken } from "../lib/api-error.server";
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
  const { eq } = await import("drizzle-orm");
  const { requireEntryAccess, requirePageAccess } =
 await import("../lib/permissions.server");
  const { resolveComment } = await import("../lib/comments.server");
  const { logActivity } = await import("../lib/workflow.server");
  const { z } = await import("zod");
  const { comments } = await import("../db/schema");
  const { requireVolumeRole } = await import("../lib/project-volumes.server");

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

  const ResolveSchema = z.object({ resolved: z.boolean() }).strict();
  const parsed = ResolveSchema.safeParse(body);
  if (!parsed.success) {
 return Response.json(
 { error: parsed.error.issues[0]?.message ?? "Invalid body" },
 { status: 400 },
 );
  }
  const { resolved } = parsed.data;

  // Resolve project context from the comment's volume so we can run the
  // role gate before the state mutation.
  const [row] = await db
 .select({
 volumeId: comments.volumeId,
 pageId: comments.pageId,
 entryId: comments.entryId,
 })
 .from(comments)
 .where(eq(comments.id, commentId))
 .limit(1)
 .all();
  if (!row) {
 return Response.json({ error: "Comment not found" }, { status: 404 });
  }

  // Decision comments (volume_id NULL) are ruled through the queue —
  // this volume-side route cannot even authorise them (no volume, no
  // project role), so they are indistinguishable from absent.
  if (row.volumeId === null) {
 return Response.json({ error: "Comment not found" }, { status: 404 });
  }

  try {
    const requiredRoles = resolved
      ? ["lead", "reviewer", "cataloguer"]
      : ["lead"];
    // A role in any project that holds the volume applies; the activity
    // row names the holding project the role was found in.
    const { projectId: volumeProjectId } = await requireVolumeRole(
      db,
      tenant,
      user.id,
      row.volumeId,
      requiredRoles,
      user.isAdmin,
    );
    const volume = { projectId: volumeProjectId };

 if (row.pageId) {
 await requirePageAccess(db, tenant, row.pageId, user.id, user.isAdmin);
 } else if (row.entryId) {
 await requireEntryAccess(db, tenant, row.entryId, user.id, user.isAdmin);
 }

 const result = await resolveComment(db, commentId, user.id, resolved);

 if (result.changed) {
 await logActivity(
 db,
 user.id,
 resolved ? "comment_resolved" : "comment_unresolved",
 {
 projectId: volume.projectId,
 volumeId: row.volumeId,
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
 if (err instanceof Response) {
 return Response.json({ error: apiErrorToken(err.status) }, { status: err.status });
 }
  // Server internals never reach the client: the 500 carries the
 // same stable token the catch helper uses for unknown statuses.
 return Response.json({ error: "generic" }, { status: 500 });
  }
}

// @version v0.10.0
