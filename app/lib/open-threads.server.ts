/**
 * Open Threads — reading the workspace's list
 *
 * This module deals with the list of comment threads that nobody has
 * resolved yet (`/comentarios`): one row a thread, by its last comment,
 * newest first, fifty a page. It writes nothing.
 *
 * WHICH THREADS. Those the workspace started, on the types of record
 * whose pages the reader can open: descriptions and repositories for
 * staff who work in records; entities and places for staff who work in
 * authorities, in a workspace with that capability. A federation's
 * steward is also given the threads its other workspaces started on the
 * entities and places it shares. A thread on a record that does not open
 * from this workspace has no row. Volunteers, and whoever opens no type
 * of record, are refused with 403.
 *
 * HOW MUCH IS READ. The open threads are found through their own index
 * (`comment_open_threads_idx`), whose conditions the read repeats as the
 * index has them, and each thread's record by its id. All the open
 * threads are ordered to give a page, since the last comment is a
 * reply's; the resolved ones are never read.
 *
 * @version v0.12.0
 */
import { drizzle } from "drizzle-orm/d1";
import { and, desc, eq, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import type { RouterContextProvider } from "react-router";
import { tenantContext, userContext } from "../context";
import { comments, descriptions, entities, places, repositories, tenants, users } from "../db/schema";
import { authorityScope } from "./authority-ownership.server";
import { isFederationSteward } from "./federation.server";
import { RECORD_PATHS, type HistoryRecordType } from "./record-history";
import type { OpenThreadRow } from "./record-threads";
import { RECORDS } from "./record-threads.server";
import { ofTenant } from "./tasks/by-id";
import { requireWorkSystem } from "./tenant";
import { canWorkInArea } from "./user-access.server";
import { isVolunteerOnly } from "./volunteer";

/** Rows on one page. */
export const THREADS_PAGE = 50;
/** The most characters of the words a thread opens with. */
const OPENING_MAX = 160;

/** The first words of a comment on one line, cut at `OPENING_MAX` characters. */
function openingOf(text: string): string {
  const line = [...text.replace(/\s+/g, " ")];
  return line.length <= OPENING_MAX ? line.join("") : `${line.slice(0, OPENING_MAX).join("").trimEnd()}…`;
}

export async function loadOpenThreads(request: Request, context: Readonly<RouterContextProvider> & { cloudflare: { env: Env } }) {
  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  requireWorkSystem(tenant);
  const types: HistoryRecordType[] = [
    ...(canWorkInArea(user, "records") ? (["description", "repository"] as const) : []),
    ...(canWorkInArea(user, "authorities") && tenant.authoritiesEnabled ? (["entity", "place"] as const) : []),
  ];
  if (isVolunteerOnly(user) || types.length === 0) throw new Response("Forbidden", { status: 403 });

  const db = drizzle(context.cloudflare.env.DB);
  const params = new URL(request.url).searchParams;
  const type = types.find((t) => t === params.get("type")) ?? "";
  const steward = types.includes("entity") && (await isFederationSteward(db, user, tenant));

  const last = sql<number>`COALESCE((SELECT MAX(r.created_at) FROM comments r WHERE r.parent_id = ${comments.id} AND r.deleted_at IS NULL), ${comments.createdAt})`;
  const replies = sql<number>`(SELECT COUNT(*) FROM comments r WHERE r.parent_id = ${comments.id} AND r.deleted_at IS NULL)`;
  /** A thread on a record of the type that opens from here: the join found the record. */
  const onType = (t: HistoryRecordType): SQL => isNotNull(RECORDS[t].table.id);
  const where = and(
    isNull(comments.parentId),
    isNull(comments.resolvedAt),
    isNull(comments.deletedAt),
    sql`(${comments.descriptionId} IS NOT NULL OR ${comments.entityId} IS NOT NULL OR ${comments.placeId} IS NOT NULL OR ${comments.repositoryId} IS NOT NULL)`,
    steward ? eq(tenants.federationId, tenant.federationId) : eq(tenants.id, tenant.id),
    eq(comments.tenantId, tenants.id),
    or(...(type === "" ? types : [type]).map(onType)),
  );
  // CROSS JOIN keeps the order: from each workspace to its open threads, never through every first comment.
  const joined = <Q extends { crossJoin: (table: typeof comments) => any }>(query: Q) =>
    query
      .crossJoin(comments)
      .leftJoin(descriptions, and(eq(descriptions.id, comments.descriptionId), ofTenant(descriptions.tenantId, tenant.id)))
      .leftJoin(repositories, and(eq(repositories.id, comments.repositoryId), ofTenant(repositories.tenantId, tenant.id)))
      .leftJoin(entities, and(eq(entities.id, comments.entityId), authorityScope(entities, tenant.federationId, tenant.id)))
      .leftJoin(places, and(eq(places.id, comments.placeId), authorityScope(places, tenant.federationId, tenant.id)));

  const total = Number((await joined(db.select({ n: sql<number>`COUNT(*)` }).from(tenants)).where(where).get())?.n ?? 0);
  const asked = Math.max(1, Number.parseInt(params.get("page") ?? "", 10) || 1);
  const page = Math.min(asked, Math.max(1, Math.ceil(total / THREADS_PAGE)));

  const found: Array<{ id: string; type: HistoryRecordType; recordId: string; name: string; code: string | null; text: string; author: string | null; tenantId: string | null; workspace: string | null; replies: number; lastAt: number }> = await joined(
    db
      .select({
        id: comments.id,
        type: sql<HistoryRecordType>`CASE WHEN ${descriptions.id} IS NOT NULL THEN 'description' WHEN ${repositories.id} IS NOT NULL THEN 'repository' WHEN ${entities.id} IS NOT NULL THEN 'entity' ELSE 'place' END`,
        recordId: sql<string>`COALESCE(${descriptions.id}, ${repositories.id}, ${entities.id}, ${places.id})`,
        name: sql<string>`COALESCE(${descriptions.title}, ${repositories.name}, ${entities.displayName}, ${places.displayName})`,
        code: sql<string | null>`COALESCE(${descriptions.referenceCode}, ${repositories.code}, ${entities.entityCode}, ${places.placeCode})`,
        text: comments.text,
        author: users.name,
        tenantId: comments.tenantId,
        workspace: tenants.name,
        replies: replies.as("replies"),
        lastAt: last.as("last_at"),
      })
      .from(tenants),
  )
    .leftJoin(users, eq(users.id, comments.authorId))
    .where(where)
    .orderBy(desc(sql`last_at`), desc(comments.id))
    .limit(THREADS_PAGE)
    .offset((page - 1) * THREADS_PAGE)
    .all();

  const rows = found.map(
    (r): OpenThreadRow => ({
      id: r.id,
      type: r.type,
      name: r.name,
      code: r.code,
      href: `/admin/${RECORD_PATHS[r.type]}/${r.recordId}/comments#${r.id}`,
      opening: openingOf(r.text),
      author: r.author?.trim() || null,
      workspace: r.tenantId === tenant.id ? null : r.workspace,
      replies: Number(r.replies),
      lastAt: Number(r.lastAt),
    }),
  );
  return { rows, total, page, pageSize: THREADS_PAGE, types, type };
}

// @version v0.12.0
