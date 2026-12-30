/**
 * Comments API — Collection
 *
 * This API endpoint owns the comment-thread collection. POST creates
 * a new comment thread anchored to an entry or a region; GET lists
 * the threads for the requested entry. Every request is behind the
 * project-role guard so a cataloguer never sees a thread on a project
 * they do not belong to.
 *
 * @version v0.12.0
 */
import { userContext, tenantContext } from "../context";
import { requireCapability } from "../lib/tenant";
import { apiErrorToken } from "../lib/api-error.server";
import { ACCESS_CHANGED } from "../lib/access-refusal";
import { PROJECT_ROLES, type CommentAuthorRole } from "../lib/validation/enums";
import { commentAuthorRole } from "../lib/people";
import type { Route } from "./+types/api.comments";

export async function action({ request, context }: Route.ActionArgs) {
  const { drizzle } = await import("drizzle-orm/d1");
  const { eq } = await import("drizzle-orm");
  const { requireEntryAccess, requirePageAccess } =
    await import("../lib/permissions.server");
  const { requireVolumeRole } = await import("../lib/project-volumes.server");
  const { createComment } = await import("../lib/comments.server");
  const { accessRefusal, composeAccessHeld, volumeHeld } = await import("../lib/privilege-guards.server");
  const { requireVolunteerTaskAccess } = await import("../lib/volunteer.server");
  const { logActivity } = await import("../lib/workflow.server");
  const { qcFlags } = await import("../db/schema");
  const { z } = await import("zod");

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

 const RegionSchema = z.object({
 x: z.number(),
 y: z.number(),
 w: z.number(),
 h: z.number(),
 });

 const CreateCommentSchema = z
 .object({
 volumeId: z.string().min(1),
 parentId: z.string().nullish(),
 text: z.string().min(1),
 entryId: z.string().optional(),
 pageId: z.string().optional(),
 qcFlagId: z.string().optional(),
 region: RegionSchema.optional(),
 })
 .refine(
 (v) =>
 [v.entryId, v.pageId, v.qcFlagId].filter((x) => Boolean(x)).length ===
 1,
 {
 message: "Exactly one of entryId, pageId, or qcFlagId must be set",
 }
 )
 // Check the more specific qcFlag-incompatibility BEFORE the
 // page-anchor rule so that `{region, qcFlagId}` surfaces the
 // meaningful "regions are comments-only on pages" error rather
 // than the generic "region requires pageId" one.
 .refine((v) => !(v.region && v.qcFlagId), {
 message:
 "region cannot be combined with qcFlagId (regions are comments-only on pages)",
 })
 .refine((v) => !(v.region && !v.pageId), {
 message: "region requires pageId (regions are page-anchored)",
 });

 const parsed = CreateCommentSchema.safeParse(body);
 if (!parsed.success) {
 return Response.json(
 { error: parsed.error.issues[0]?.message ?? "Invalid body" },
 { status: 400 }
 );
 }

 const { volumeId, parentId, text, entryId, pageId, qcFlagId, region } =
 parsed.data;

 try {
 let authorRole: CommentAuthorRole | null;
 let projectId: string;

 if (entryId) {
 const { memberships, volume } = await requireEntryAccess(
 db,
 tenant,
 entryId,
 user.id,
 user.isAdmin
 );
 if (volume.id !== volumeId) {
 return Response.json(
 { error: "volumeId does not match entry's volume" },
 { status: 400 }
 );
 }
 await requireVolunteerTaskAccess(db, context, [{ type: "entry", id: entryId, needed: "read" }]);
 authorRole = commentAuthorRole(memberships, user.standing);
 projectId = volume.projectId;
 } else if (pageId) {
 const { volume } = await requirePageAccess(
 db,
 tenant,
 pageId,
 user.id,
 user.isAdmin
 );
 if (volume.id !== volumeId) {
 return Response.json(
 { error: "volumeId does not match page's volume" },
 { status: 400 }
 );
 }
 await requireVolunteerTaskAccess(db, context, [{ type: "volume", id: volume.id, needed: "read" }]);
 // requirePageAccess does not return the member rows; resolve the
      // caller's roles on the volume so comments carry the correct
      // provenance on page-targeted posts too.
      const { memberships } = await requireVolumeRole(
        db,
        tenant,
        user.id,
        volume.id,
        [...PROJECT_ROLES],
        user.isAdmin
      );
 authorRole = commentAuthorRole(memberships, user.standing);
 projectId = volume.projectId;
 } else {
 // qcFlag-targeted post. Resolve flag → volume → projectId server-
 // side; never trust a client-supplied projectId ().
 const [flag] = await db
 .select({ id: qcFlags.id, volumeId: qcFlags.volumeId })
 .from(qcFlags)
 .where(eq(qcFlags.id, qcFlagId!))
 .limit(1)
 .all();
 if (!flag) {
 return Response.json(
 { error: "QC flag not found" },
 { status: 404 }
 );
 }

 if (flag.volumeId !== volumeId) {
        return Response.json(
          { error: "volumeId does not match flag's volume" },
          { status: 400 }
        );
      }

      // 404 when the flag's volume is not in the request tenant or no
      // project of it holds the volume.
      const volumeRole = await requireVolumeRole(
        db,
        tenant,
        user.id,
        flag.volumeId,
        [...PROJECT_ROLES],
        user.isAdmin
      );
      await requireVolunteerTaskAccess(db, context, [{ type: "volume", id: flag.volumeId, needed: "read" }]);
      authorRole = commentAuthorRole(volumeRole.memberships, user.standing);
      projectId = volumeRole.projectId;
 }

 const result = await createComment(db, {
 target: entryId
 ? { kind: "entry", entryId }
 : pageId
 ? { kind: "page", pageId, region: region ?? null }
 : { kind: "qcFlag", qcFlagId: qcFlagId! },
 volumeId,
 parentId: parentId ?? null,
 authorId: user.id,
 authorRole,
 text,
 }, [composeAccessHeld(db, tenant, volumeHeld(user, volumeId, PROJECT_ROLES))]);

 // Log activity. The event literal stays `comment_added`; the detail
 // blob carries whichever target id is set so the Messages feed can
 // render the correct link on replay. Region coords flow through so
 // downstream renderers can highlight the pin when revisited.
 await logActivity(db, user.id, "comment_added", {
 projectId,
 volumeId,
 detail: JSON.stringify({
 ...(entryId ? { entryId } : {}),
 ...(pageId ? { pageId } : {}),
 ...(qcFlagId ? { qcFlagId } : {}),
 ...(region ? { region } : {}),
 commentId: result.id,
 }),
 });

 return Response.json({ ok: true, commentId: result.id });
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

  // the collection DELETE branch was retired in favour of
  // REST-y `DELETE /api/comments/:id` in `api.comments.$id.tsx`. The
  // new endpoint supports soft-delete + cascade-on-root and the
  // author-or-lead gate.

  return Response.json({ error: "Method not allowed" }, { status: 405 });
}

export async function loader({ request, context }: Route.LoaderArgs) {
  if (request.method !== "GET") {
 return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  const { drizzle } = await import("drizzle-orm/d1");
  const { requireEntryAccess, requirePageAccess } = await import(
 "../lib/permissions.server"
  );
  const { getCommentsForEntry, getCommentsForPage } = await import(
 "../lib/comments.server"
  );
  const { requireVolunteerTaskAccess } = await import("../lib/volunteer.server");

  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  const db = drizzle(context.cloudflare.env.DB);

  // Crowdsourcing endpoint: 404 where the tenant does not have the
  // module, matching the member routes that call it.
  requireCapability(tenant, "work_system");

  const url = new URL(request.url);
  const entryId = url.searchParams.get("entryId");
  const pageId = url.searchParams.get("pageId");

  if (Boolean(entryId) === Boolean(pageId)) {
 return Response.json(
 {
 error:
 "Exactly one of entryId or pageId query parameter is required",
 },
 { status: 400 }
 );
  }

  try {
 if (entryId) {
 await requireEntryAccess(db, tenant, entryId, user.id, user.isAdmin);
 await requireVolunteerTaskAccess(db, context, [{ type: "entry", id: entryId, needed: "read" }]);
 const comments = await getCommentsForEntry(db, entryId);
 return Response.json({ comments });
 }

 const { volume } = await requirePageAccess(db, tenant, pageId!, user.id, user.isAdmin);
 await requireVolunteerTaskAccess(db, context, [{ type: "volume", id: volume.id, needed: "read" }]);
 const comments = await getCommentsForPage(db, pageId!);
 return Response.json({ comments });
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
