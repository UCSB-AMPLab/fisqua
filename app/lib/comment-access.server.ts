/**
 * Reading a Comment of the Volume Screens — one check for every act on it
 *
 * This module deals with the question the comments API asks before it
 * edits, deletes or resolves a comment: whether the person of the request
 * may read it. A comment is read by whoever has a role on its volume and
 * opens the page or the entry it is on, and by a volunteer only when one
 * of their tasks covers that record.
 *
 * `requireReadableComment` gives the comment and the project the person's
 * role was found in, or throws one 404 with one body, for a comment that
 * does not exist, one of another workspace, one on a decision, a record
 * or a task, and one the person may not read. The routes call it before
 * they read the request's body, so that no answer says whether a comment
 * exists. What the person may do with a comment they read is each route's
 * own check.
 *
 * @version v0.12.0
 */
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, eq } from "drizzle-orm";
import { tenantContext, userContext } from "../context";
import { comments } from "../db/schema";
import { requireEntryAccess, requirePageAccess } from "./permissions.server";
import { requireVolumeRole } from "./project-volumes.server";
import { PROJECT_ROLES } from "./validation/enums";
import { commentRecord, requireVolunteerTaskAccess } from "./volunteer.server";

export async function requireReadableComment(db: DrizzleD1Database<any>, context: { get: (key: any) => any }, commentId: string) {
  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  const notFound = () => Response.json({ error: "not_found" }, { status: 404 });
  const row = await db
    .select({ volumeId: comments.volumeId, pageId: comments.pageId, entryId: comments.entryId, parentId: comments.parentId, authorId: comments.authorId })
    .from(comments)
    .where(and(eq(comments.id, commentId), eq(comments.tenantId, tenant.id)))
    .get();
  if (!row || row.volumeId === null) throw notFound();
  try {
    await requireVolunteerTaskAccess(db, context, await commentRecord(db, tenant.id, commentId));
    const { projectId, memberships } = await requireVolumeRole(db, tenant, user.id, row.volumeId, [...PROJECT_ROLES], user.isAdmin);
    if (row.pageId) await requirePageAccess(db, tenant, row.pageId, user.id, user.isAdmin);
    else if (row.entryId) await requireEntryAccess(db, tenant, row.entryId, user.id, user.isAdmin);
    return { ...row, volumeId: row.volumeId, projectId, memberships };
  } catch (e) {
    throw e instanceof Response ? notFound() : e;
  }
}

// @version v0.12.0
