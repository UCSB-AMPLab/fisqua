/**
 * Volunteers — the confinement of their view
 *
 * This module deals with keeping a volunteer (`isVolunteerOnly`,
 * `./volunteer.ts`) to what is theirs.
 *
 * `loadVolunteerFacts` reads, for a person whose standing is Volunteer,
 * what besides their flags keeps them from being only a volunteer: a
 * membership in the request workspace's own federation while that
 * federation is active, and the platform admin flag. A capture QC review
 * given to a volunteer is a task like any other and leaves them
 * confined. The layout loader reads
 * the same facts for the sidebar, so the two classify alike
 * (`classifyVolunteer`).
 *
 * `confineVolunteer` is a middleware that runs on the authenticated
 * layout after `confineMemberAccess`. Anyone who is not only a
 * volunteer passes untouched. A volunteer may reach, by route family
 * alone: My work (`/mi-trabajo`), their settings (`/configuracion`), the
 * volume viewer (`/projects/:id/volumes/:volumeId`), the description
 * editor (`/projects/:id/describe/:entryId`), a task's page
 * (`/tareas/:taskId`, which reads only a query or a possible duplicate
 * given to them), a split task's page (`/admin/entities/:id/split` and
 * `/admin/places/:id/split`, which open only with a split task given to
 * them), the descriptions a possible duplicate's merge cites
 * (`/admin/decisions/evidence`, only for records a task of theirs
 * covers), the record search for linking people and places to an entry
 * (`/admin/entities` and `/admin/places` with `_search=true` and
 * `entryId`, which answers only someone who may edit that entry), and the
 * endpoints those screens call (`/api/entries/save`, `/api/workflow`,
 * `/api/description/save`, `/api/comments`, `/api/qc-flags`,
 * `/api/resegmentation`, and `/api/queries/raise`, which files a query
 * only on a record their own task covers), the endpoint that changes who
 * reviews a task (`/api/tasks/:taskId/reviewer`, which refuses whoever may
 * not assign it), and a capture QC review's
 * screens: the viewer (`/admin/capture/qc/:volumeId`), its tiles, drafts,
 * decisions and moves (`/admin/capture/volumes/:volumeId/` followed by
 * `review-access`, `drafts`, `decisions` or `qc-task`), each of which
 * checks that the volunteer's open review covers the volume's current
 * delivery (`capture-delivery`). The gate names no record: each of those
 * routes, once it has resolved the records it reads or writes from its
 * own inputs, calls `requireVolunteerTaskAccess`, which for a volunteer
 * answers 404 unless one of their tasks covers each record with the
 * access it needs, and does nothing for anyone else
 * (`isConfinedVolunteer` says which). The query page and the raise
 * endpoint check instead what their records are: the page, that the
 * query is the volunteer's own task; the endpoint, through the query
 * kinds' `mayFile`, that a task of theirs covers the record for work.
 * `requireVolunteerCaptureAccess` is that check for a capture QC route,
 * on the volume's current delivery.
 * `commentRecord` resolves the record a comment is about from its row.
 * `volunteerReadableEntryIds` answers `requireVolunteerTaskAccess`'s
 * question on many entries at once, for the pages that list entries a
 * record is linked to.
 *
 * Every other route under the layout answers 404, as a record the
 * person was not given does: the board, a backlog, To review, other
 * people's work, search, handlists, exports, the admin pages. A
 * browser's page navigation to Home (`/` or `/dashboard`) is sent to My
 * work instead, since sign-in lands there.
 *
 * With the workspace's volunteers switch off a volunteer has no access
 * to the work system at all (`volunteerSwitchedOff`): only their
 * settings and `/no-access`, where Home sends them.
 *
 * The rule is one gate here, with a list of route families, rather than
 * a check in each route.
 *
 * @version v0.12.0
 */
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import { and, eq, sql } from "drizzle-orm";
import { redirect, type MiddlewareFunction } from "react-router";
import { grantContext, tenantContext, userContext, type Tenant, type User } from "../context";
import { comments, entries, federationMemberships, federations, users, volumePages } from "../db/schema";
import { isDocumentNavigation } from "./reader.server";
import { taskAccess } from "./tasks/access.server";
import { volunteerSwitchedOff } from "./tasks/policy";
import { DESCRIPTION_KIND } from "./tasks/types";
import { laterDoneSql } from "./tasks/subject-task.server";
import { isVolunteerOnly } from "./volunteer";

export interface VolunteerFacts {
  hasFederationMembership: boolean;
  isPlatformAdmin: boolean;
}

const NO_FACTS: VolunteerFacts = { hasFederationMembership: false, isPlatformAdmin: false };

/** What besides their flags keeps a Volunteer-standing person from being only a volunteer (module header). */
export async function loadVolunteerFacts(
  db: DrizzleD1Database<any>,
  tenant: Pick<Tenant, "id" | "digitizationEnabled" | "federationId">,
  user: Pick<User, "id" | "standing">,
): Promise<VolunteerFacts> {
  if (user.standing !== "volunteer") return NO_FACTS;
  const [membership, row] = await Promise.all([
    // Only a membership in the request workspace's own federation, while
    // that federation is active.
    db
      .select({ id: federationMemberships.id })
      .from(federationMemberships)
      .innerJoin(federations, eq(federations.id, federationMemberships.federationId))
      .where(and(eq(federationMemberships.userId, user.id), eq(federationMemberships.federationId, tenant.federationId), eq(federations.status, "active")))
      .limit(1)
      .all(),
    db.select({ isPlatformAdmin: users.isPlatformAdmin }).from(users).where(eq(users.id, user.id)).get(),
  ]);
  return { hasFederationMembership: membership.length > 0, isPlatformAdmin: row?.isPlatformAdmin === true };
}

/** Whether the person is only a volunteer, from their flags and the facts read for them. */
export async function classifyVolunteer(
  db: DrizzleD1Database<any>,
  tenant: Pick<Tenant, "id" | "digitizationEnabled" | "federationId">,
  user: User,
  held: { hasGrant: boolean },
): Promise<boolean> {
  if (held.hasGrant || !isVolunteerOnly(user)) return false;
  return isVolunteerOnly({ ...user, ...(await loadVolunteerFacts(db, tenant, user)) });
}

/** Those of the people who are only volunteers, by id, as `classifyVolunteer` says of each, in at most one query. */
export async function volunteersAmong(
  db: DrizzleD1Database<any>,
  tenant: Pick<Tenant, "federationId">,
  people: ReadonlyArray<{ user: User; grant: unknown }>,
): Promise<Set<string>> {
  const ids = people.filter((p) => p.grant === null && isVolunteerOnly(p.user)).map((p) => p.user.id);
  if (ids.length === 0) return new Set();
  const members = await db
    .select({ id: federationMemberships.userId })
    .from(federationMemberships)
    .innerJoin(federations, eq(federations.id, federationMemberships.federationId))
    .where(
      and(sql`${federationMemberships.userId} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`, eq(federationMemberships.federationId, tenant.federationId), eq(federations.status, "active")),
    )
    .all();
  const more = new Set(members.map((m) => m.id));
  return new Set(ids.filter((id) => !more.has(id)));
}

const OPEN = ["/configuracion"];
const WORK = ["/mi-trabajo", "/api/entries/save", "/api/workflow", "/api/description/save", "/api/comments", "/api/qc-flags", "/api/resegmentation", "/api/queries/raise"];
const VOLUME = /^\/projects\/[^/]+\/volumes\/[^/]+\/?$/;
const ENTRY = /^\/projects\/[^/]+\/describe\/[^/]+\/?$/;
const TASK = /^\/tareas\/[^/]+\/?$/;
// Who reviews a task; the handler admits only whoever may assign it, as a project's Lead may whatever their standing.
const REVIEWER = /^\/api\/tasks\/[^/]+\/reviewer\/?$/;
// A split task's page, and the descriptions a pair task's merge cites; each handler admits only a task's holder or reviewer.
const SPLIT = /^\/admin\/(entities|places)\/[^/]+\/split\/?$/;
const EVIDENCE = "/admin/decisions/evidence";
// The record search for linking a person or place to an entry; the search admits only someone who may edit the entry.
const ENTRY_SEARCH = /^\/admin\/(entities|places)\/?$/;
// A capture QC review's viewer and the routes it calls; each handler admits only a review covering the volume's delivery.
const CAPTURE_QC = /^\/admin\/capture\/(qc\/[^/]+|volumes\/[^/]+\/(review-access|drafts|decisions|qc-task))\/?$/;

const under = (pathname: string, base: string) => pathname === base || pathname.startsWith(`${base}/`);

const RANK = { none: 0, read: 1, work: 2, review: 3 } as const;

/** Whether the request's person is confined as a volunteer, as `requireVolunteerTaskAccess` decides. */
export async function isConfinedVolunteer(db: DrizzleD1Database<any>, context: { get: (key: any) => any }): Promise<boolean> {
  const user: User = context.get(userContext);
  if (!isVolunteerOnly(user)) return false;
  let hasGrant = false;
  try {
    hasGrant = context.get(grantContext) !== null;
  } catch {
    hasGrant = false;
  }
  return classifyVolunteer(db, context.get(tenantContext), user, { hasGrant });
}

/** A record a handler reads or writes, and the access a volunteer needs on it through their tasks. */
export interface VolunteerRecord {
  type: "volume" | "entry" | "entity" | "place" | "capture-delivery";
  id: string;
  needed: "read" | "work";
}

/**
 * For a volunteer, throws 404 unless one of their tasks gives the
 * access each record needs (`taskAccess`); does nothing for anyone else.
 * An entry is covered by a task on the entry itself, or, for work on
 * its outline, by the segmentation task on its volume (`work`). Each
 * handler calls it on the records it has resolved from its own inputs,
 * before it reads or writes them.
 */
export async function requireVolunteerTaskAccess(
  db: DrizzleD1Database<any>,
  context: { get: (key: any) => any },
  records: readonly VolunteerRecord[],
): Promise<void> {
  const user: User = context.get(userContext);
  if (!isVolunteerOnly(user)) return;
  const tenant: Tenant = context.get(tenantContext);
  let hasGrant = false;
  try {
    hasGrant = context.get(grantContext) !== null;
  } catch {
    hasGrant = false;
  }
  if (!(await classifyVolunteer(db, tenant, user, { hasGrant }))) return;
  const person = { userId: user.id, standing: "volunteer" as const };
  for (const r of records) {
    let level = await taskAccess(db, tenant, person, { type: r.type, id: r.id });
    if (r.type === "entry" && RANK[level] < RANK[r.needed]) {
      const e = await db.select({ v: entries.volumeId }).from(entries).where(and(eq(entries.id, r.id), eq(entries.tenantId, tenant.id))).get();
      if (e && (await taskAccess(db, tenant, person, { type: "volume", id: e.v })) === "work") level = "work";
    }
    if (RANK[level] < RANK[r.needed]) throw new Response("Not Found", { status: 404 });
  }
}

/**
 * For a volunteer, throws 404 unless their open capture QC review covers
 * the current delivery of the volume `volumeId` with the access needed;
 * does nothing for anyone else. The capture QC routes a volunteer may
 * reach call it before they read or write.
 */
export async function requireVolunteerCaptureAccess(
  db: DrizzleD1Database<any>,
  context: { get: (key: any) => any },
  volumeId: string,
  needed: "read" | "work",
): Promise<void> {
  if (!(await isConfinedVolunteer(db, context))) return;
  const tenant: Tenant = context.get(tenantContext);
  const delivery = await db.get<{ id: string }>(
    sql`SELECT id FROM capture_deliveries WHERE tenant_id = ${tenant.id} AND pipeline_volume_id = ${volumeId} AND state = 'registered'`,
  );
  if (!delivery) throw new Response("Not Found", { status: 404 });
  await requireVolunteerTaskAccess(db, context, [{ type: "capture-delivery", id: delivery.id, needed }]);
}

/**
 * The entries of `entryIds` a confined volunteer may open in the
 * entry editor, in grouped reads (one per 500 entries). Both of the
 * editor's checks apply (`requireEntryEditorAccess`):
 *
 *   - task coverage (`requireVolunteerTaskAccess`): a task of theirs on
 *     the entry gives `read` or more, or the segmentation task they hold
 *     on its volume gives `work`;
 *   - description access: they are the assignee of the entry's open
 *     description task, or its named reviewer while it is in review and
 *     needs no steward; with no open description task, they did or
 *     reviewed its latest done one (`isLaterDone`, as the editor decides
 *     it); or an open or sent-back proposal of
 *     theirs from this workspace cites the entry, authorities are on,
 *     and they are a member of a project holding its volume
 *     (`canSeeOwnProposalOnEntry`).
 *
 * A confined volunteer is never an admin or a lead, and holds a
 * standing, so the editor's other paths do not apply. Null for a reader
 * who is not confined (`isConfinedVolunteer` decides it for a request),
 * to whom the confinement does not apply; empty while the volunteers
 * switch is off (`volunteerSwitchedOff`).
 */
export async function volunteerReadableEntryIds(
  db: DrizzleD1Database<any>,
  reader: { tenant: Tenant; userId: string; confined: boolean },
  entryIds: readonly string[],
): Promise<Set<string> | null> {
  if (!reader.confined) return null;
  const { tenant, userId } = reader;
  const out = new Set<string>();
  if (volunteerSwitchedOff(tenant, { standing: "volunteer" })) return out;
  const ids = [...new Set(entryIds)];
  const open = sql`d.tenant_id = ${tenant.id} AND d.kind = ${DESCRIPTION_KIND} AND d.subject_type = 'entry' AND d.subject_id = e.id`;
  // Whether the workspace has authorities on is read with the rest, not from the request's workspace.
  const proposer = sql`(EXISTS (SELECT 1 FROM tenants a WHERE a.id = ${tenant.id} AND a.authorities_enabled = 1)
        AND EXISTS (SELECT 1 FROM proposal_tasks p JOIN tasks t ON t.id = p.task_id
          WHERE p.cited_entry_id = e.id AND p.proposer_tenant_id = ${tenant.id} AND t.origin_user_id = ${userId}
            AND t.state IN ('assigned', 'in_progress', 'in_review', 'sent_back'))
        AND EXISTS (SELECT 1 FROM project_volumes pv JOIN project_members pm ON pm.project_id = pv.project_id
          WHERE pv.volume_id = e.volume_id AND pm.user_id = ${userId}))`;
  const describable = sql`(EXISTS (SELECT 1 FROM tasks d WHERE ${open} AND d.state IN ('backlog', 'assigned', 'in_progress', 'in_review', 'sent_back')
        AND (d.assignee_id = ${userId} OR (d.state = 'in_review' AND d.reviewer_id = ${userId} AND d.steward_required = 0)))
      OR (NOT EXISTS (SELECT 1 FROM tasks d WHERE ${open} AND d.state IN ('backlog', 'assigned', 'in_progress', 'in_review', 'sent_back'))
        AND EXISTS (SELECT 1 FROM tasks d WHERE ${open} AND d.state = 'done' AND (d.assignee_id = ${userId} OR d.reviewer_id = ${userId})
          AND NOT EXISTS (SELECT 1 FROM tasks n WHERE n.tenant_id = d.tenant_id AND n.kind = d.kind AND n.subject_type = 'entry' AND n.subject_id = e.id
            AND n.state = 'done' AND ${laterDoneSql("n", "d")})))
      OR ${proposer})`;
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = JSON.stringify(ids.slice(i, i + 500));
    const rows = await db.all<{ id: string }>(sql`SELECT DISTINCT e.id AS id FROM entries e
      JOIN task_records r ON (r.record_type = 'entry' AND r.record_id = e.id) OR (r.record_type = 'volume' AND r.record_id = e.volume_id)
      JOIN tasks k ON k.id = r.task_id AND k.tenant_id = ${tenant.id}
      WHERE e.id IN (SELECT value FROM json_each(${chunk})) AND e.tenant_id = ${tenant.id}
        AND ((r.record_type = 'entry' AND ((k.assignee_id = ${userId} AND k.state IN ('assigned', 'in_progress', 'sent_back', 'in_review'))
              OR (k.reviewer_id = ${userId} AND k.state = 'in_review')))
          OR (r.record_type = 'volume' AND r.access = 'work' AND k.assignee_id = ${userId} AND k.state IN ('assigned', 'in_progress', 'sent_back')))
        AND ${describable}`);
    for (const r of rows) out.add(r.id);
  }
  return out;
}

/** Drops from `open` the entries a confined reader's tasks do not cover (`volunteerReadableEntryIds`). */
export async function confineReadableEntries(
  db: DrizzleD1Database<any>,
  reader: { tenant: Tenant; userId: string; confined: boolean },
  open: Set<string>,
): Promise<Set<string>> {
  const covered = await volunteerReadableEntryIds(db, reader, [...open]);
  if (covered) for (const id of [...open]) if (!covered.has(id)) open.delete(id);
  return open;
}

/**
 * The record a comment is about, from its own row: its entry, else the
 * volume of its page or its volume. A comment with no volume is on a
 * decision, a record or a task, which the comments API never changes: a
 * 404 for everyone, as for one that does not exist.
 */
export async function commentRecord(db: DrizzleD1Database<any>, tenantId: string, commentId: string, needed: "read" | "work" = "read"): Promise<VolunteerRecord[]> {
  const row = await db.select({ entryId: comments.entryId, pageId: comments.pageId, volumeId: comments.volumeId }).from(comments).where(eq(comments.id, commentId)).get();
  if (!row) return [];
  if (row.volumeId === null) throw Response.json({ error: "Comment not found" }, { status: 404 });
  if (row.entryId) return [{ type: "entry", id: row.entryId, needed }];
  if (row.pageId) {
    const page = await db.select({ v: volumePages.volumeId }).from(volumePages).where(and(eq(volumePages.id, row.pageId), eq(volumePages.tenantId, tenantId))).get();
    if (page) return [{ type: "volume", id: page.v, needed }];
  }
  return [{ type: "volume", id: row.volumeId, needed }];
}

export const confineVolunteer: MiddlewareFunction = async ({ request, context }) => {
  const user = context.get(userContext);
  if (!isVolunteerOnly(user)) return;
  const tenant = context.get(tenantContext);
  const db = drizzle((context as any).cloudflare.env.DB);
  if (!(await classifyVolunteer(db, tenant, user, { hasGrant: context.get(grantContext) !== null }))) return;
  const url = new URL(request.url);
  const pathname = url.pathname;
  const off = volunteerSwitchedOff(tenant, { standing: "volunteer" });

  if (OPEN.some((b) => under(pathname, b))) return;
  if (off && under(pathname, "/no-access")) return;
  // The families a volunteer may reach; each handler checks their tasks
  // on the records it resolves (`requireVolunteerTaskAccess`).
  if (!off && (WORK.some((b) => under(pathname, b)) || VOLUME.test(pathname) || ENTRY.test(pathname) || TASK.test(pathname) || REVIEWER.test(pathname) || SPLIT.test(pathname) || CAPTURE_QC.test(pathname) || pathname === EVIDENCE)) return;
  if (!off && ENTRY_SEARCH.test(pathname) && url.searchParams.get("_search") === "true" && url.searchParams.get("entryId")) return;
  if ((pathname === "/" || under(pathname, "/dashboard")) && isDocumentNavigation(request)) throw redirect(off ? "/no-access" : "/mi-trabajo");
  throw new Response("Not Found", { status: 404 });
};

// @version v0.12.0
