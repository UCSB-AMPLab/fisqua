/**
 * Comments API — Single Thread
 *
 * This API endpoint owns the per-thread operations on a single
 * comment. PATCH edits the body or anchor of a comment the caller
 * owns; DELETE removes the comment when the caller owns it or when
 * they are the project lead, with the replies of a root in the request's
 * workspace. GET fetches the thread with denormalised author display
 * names.
 *
 * A comment the person may not read has the answer of one that does not
 * exist, given before the request's body is read
 * (`requireReadableComment`).
 *
 * A volunteer acts only on a comment about a record their tasks cover,
 * and deletes a thread only when every reply it would take is about
 * such a record too (403 otherwise, and nothing is deleted); then only
 * the replies checked are deleted, with the root, in one batch.
 *
 * @version v0.12.0
 */
import { userContext, tenantContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { apiErrorToken } from "../lib/api-error.server";
import { ACCESS_CHANGED } from "../lib/access-refusal";
import { PROJECT_ROLES } from "../lib/validation/enums";
import type { Route } from "./+types/api.comments.$id";

export async function action({ request, context, params }: Route.ActionArgs) {
  if (request.method !== "PATCH" && request.method !== "DELETE") {
 return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  const commentId = params.id;
  if (!commentId) {
 return Response.json({ error: "Missing comment id" }, { status: 400 });
  }

  const { drizzle } = await import("drizzle-orm/d1");
  const { updateCommentRegion, updateCommentBody, softDeleteComment } =
 await import("../lib/comments.server");
  const { accessRefusal, composeAccessHeld, volumeHeld } = await import("../lib/privilege-guards.server");
  const { logActivity } = await import("../lib/workflow.server");
  const { z } = await import("zod");
  const { comments } = await import("../db/schema");
  const { requireReadableComment } = await import("../lib/comment-access.server");

  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  const db = drizzle(context.cloudflare.env.DB);

  // Crowdsourcing endpoint: 404 where the tenant does not have the
  // module, matching the member routes that call it.
  requireCapability(tenant, "work_system");

  const { commentRecord, isConfinedVolunteer, requireVolunteerTaskAccess } = await import("../lib/volunteer.server");
  const { projectId, volumeId, pageId, entryId, parentId, authorId, memberships } = await requireReadableComment(db, context, commentId);
  // The access each write is allowed on, asked again with it.
  const held = (roles: readonly string[]) => [composeAccessHeld(db, tenant, volumeHeld(user, volumeId, roles))];

  if (request.method === "DELETE") {
 try {
 const isAuthor = authorId === user.id;
 const isLead =
 memberships.some((m) => m.role === "lead") || user.isAdmin;

 let checkedReplies: string[] | undefined;
 // A volunteer deletes a thread only when every reply it would take
 // with it is about a record their tasks cover; otherwise nothing.
 if (parentId === null) {
 const { and: andOp, eq: eqOp, isNull: isNullOp } = await import("drizzle-orm");
 const replies = await db
 .select({ id: comments.id })
 .from(comments)
 .where(andOp(eqOp(comments.parentId, commentId), eqOp(comments.tenantId, tenant.id), isNullOp(comments.deletedAt)))
 .all();
 const records = (await Promise.all(replies.map((r) => commentRecord(db, tenant.id, r.id)))).flat();
 try {
 await requireVolunteerTaskAccess(db, context, records);
 } catch (e) {
 if (e instanceof Response && e.status === 404) {
 return Response.json({ error: apiErrorToken(403) }, { status: 403 });
 }
 throw e;
 }
 // A volunteer's deletion takes only the replies just checked.
 if (await isConfinedVolunteer(db, context)) checkedReplies = replies.map((r) => r.id);
 }

 const result = await softDeleteComment(db, commentId, user.id, isLead, tenant.id, checkedReplies, held(isAuthor ? PROJECT_ROLES : ["lead"]));

 await logActivity(db, user.id, "comment_deleted", {
 projectId,
 volumeId,
 detail: JSON.stringify({
 commentId,
 cascadedCount: result.cascadedCount,
 pageId: result.pageId,
 entryId: result.entryId,
 parentId: result.parentId,
 }),
 });

 return Response.json({
 ok: true,
 cascadedCount: result.cascadedCount,
 });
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

  // PATCH body: either a coord-move (task #15) OR a body edit (task #13),
  // never both in one request. Client arms dispatch on which fields are
  // present; the z.union enforces strict separation and rejects mixed
  // payloads with a clean 400.
  let body: any;
  try {
 body = await request.json();
  } catch {
 return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const UpdateCommentBodySchema = z
 .object({ body: z.string().min(1).max(2000) })
 .strict();

  const UpdateCommentRegionSchema = z
 .object({
 regionX: z.number().min(0).max(1),
 regionY: z.number().min(0).max(1),
 regionW: z.number().min(0).max(1).optional(),
 regionH: z.number().min(0).max(1).optional(),
 })
 .strict()
 .refine(
 (v) => (v.regionW === undefined) === (v.regionH === undefined),
 { message: "regionW and regionH must both be set or both omitted" },
 )
 .refine(
 (v) => v.regionW === undefined || v.regionX + v.regionW <= 1,
 { message: "region extends past the image's right edge" },
 )
 .refine(
 (v) => v.regionH === undefined || v.regionY + v.regionH <= 1,
 { message: "region extends past the image's bottom edge" },
 );

  const PatchCommentSchema = z.union([
 UpdateCommentBodySchema,
 UpdateCommentRegionSchema,
  ]);

  const parsed = PatchCommentSchema.safeParse(body);
  if (!parsed.success) {
 return Response.json(
 { error: parsed.error.issues[0]?.message ?? "Invalid body" },
 { status: 400 },
 );
  }

  try {
 // Body-edit arm (task #13 /).
 if ("body" in parsed.data) {
 const { oldLength, newLength, changed } =
 await updateCommentBody(db, commentId, user.id, parsed.data.body, held(PROJECT_ROLES));

 // Only log an activity row when the body actually changed; no-op
 // saves should not spam the feed.
 if (changed) {
 await logActivity(db, user.id, "comment_edited", {
 projectId,
 volumeId,
 detail: JSON.stringify({
 commentId,
 pageId,
 entryId,
 oldLength,
 newLength,
 editedAt: Date.now(),
 }),
 });
 }

 return Response.json({ ok: true, changed });
 }

 // Coord-edit arm (task #15 /).
 const { previousRegion } =
 await updateCommentRegion(db, commentId, user.id, parsed.data, held(PROJECT_ROLES));

 await logActivity(db, user.id, "comment_region_moved", {
 projectId,
 volumeId,
 detail: JSON.stringify({
 commentId,
 pageId,
 entryId,
 previousRegion,
 newRegion: parsed.data,
 }),
 });

 return Response.json({ ok: true });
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
