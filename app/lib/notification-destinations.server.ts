/**
 * Notification destinations — where a digest's link to a ruled proposal goes
 *
 * This module decides the page a `proposal_ruled` digest item links to,
 * for the person the digest is for. A link is given only to a page the
 * person can open, decided by the rules the page itself applies:
 *
 *   - the person as the auth middleware admits them to the proposer's
 *     workspace (`actingUserOn`): their grant, their standing there and
 *     the platform admin's admission;
 *   - the two middlewares of the signed-in layout, which keep a Reader,
 *     a member with no access and a volunteer to their own pages
 *     (`confineMemberAccess`, `confineVolunteer`), asked of the page's
 *     path;
 *   - then the page's own gate: for an entry in the project description
 *     editor, `requireEntryEditorAccess`, the editor loader's rule (a
 *     former doer or reviewer of the entry's done description task
 *     still opens it); for a description, the records area and the
 *     description in the workspace, as its loader asks; for a person or
 *     place, the authorities area and capability and the record in the
 *     workspace's authority scope; for the work page, the work system
 *     (`requireWorkSystem`).
 *
 * The page tried first follows the proposal: a change goes to the
 * record's page; a new record citing a description goes to that
 * description; one citing an entry goes to the entry's page in the
 * editor, under a project holding the entry's volume (one the person is
 * a member of when there is one). A proposal citing an entry never
 * links to a description made from the entry. When that page does not
 * open, the work page (`/mi-trabajo`) is tried, and then the
 * workspace's home (`/`), which sends every person on to a page they
 * can open. A person who does not reach the proposer's workspace is
 * sent to the home of their own workspace while they still reach it
 * (`actingUserOn`); when they reach neither, the notice carries no link
 * (null), and the digest names the ruling as plain text.
 *
 * The answers are kept for the sweep's run per workspace and per path,
 * so a digest with many rulings about one entry asks once.
 *
 * @version v0.12.0
 */

import { and, eq, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { RouterContextProvider } from "react-router";
import { grantContext, impersonationContext, tenantContext, userContext } from "../context";
import { descriptions, entities, places, users } from "../db/schema";
import { actingUserOn, type ActingUser } from "./acting-user.server";
import { authorityScope } from "./authority-ownership.server";
import { requireEntryEditorAccess } from "./entry-editor-access.server";
import { confineMemberAccess } from "./reader.server";
import { requireCapability, requireWorkSystem } from "./tenant";
import { requireAreaWork } from "./user-access.server";
import { confineVolunteer } from "./volunteer.server";

/** A ruled proposal's row, as its link needs it. */
export interface RulingTarget {
  /** The proposer's workspace. */
  tenantId: string;
  kind: string;
  recordType: string;
  recordId: string | null;
  cited: string | null;
  citedEntry: string | null;
}

/** A page on a workspace's host. */
export interface Destination {
  slug: string;
  path: string;
}

type Gate = (ctx: RouterContextProvider, a: ActingUser) => Promise<void>;

/** The destinations of one recipient's rulings, with the answers kept between calls (module header). */
export function rulingDestinations(db: DrizzleD1Database<any>, recipientId: string) {
  const client = (db as { $client?: unknown }).$client;
  const acting = new Map<string, Promise<ActingUser | null>>();
  const opened = new Map<string, Promise<boolean>>();
  let home: Promise<ActingUser | null> | null = null;

  const actingOn = (tenantId: string) => {
    if (!acting.has(tenantId)) acting.set(tenantId, actingUserOn(db, recipientId, tenantId));
    return acting.get(tenantId)!;
  };

  const contextFor = (a: ActingUser) => {
    const ctx = new RouterContextProvider();
    ctx.set(userContext, a.user);
    ctx.set(tenantContext, a.tenant);
    ctx.set(grantContext, a.grant ? { role: a.grant.role, federationId: a.grant.federationId, homeTenantId: a.grant.homeTenantId } : null);
    ctx.set(impersonationContext, null);
    (ctx as any).cloudflare = { env: { DB: client } };
    return ctx;
  };

  /** Whether the person opens `path`: the layout's middlewares, then the page's gate. */
  const opens = (a: ActingUser, path: string, gate: Gate) => {
    const key = `${a.tenant.id}\x00${path}`;
    if (!opened.has(key)) {
      opened.set(
        key,
        (async () => {
          const ctx = contextFor(a);
          const request = new Request(`https://${a.tenant.slug}.fisqua.invalid${path}`, { headers: { Accept: "text/html" } });
          const next = async () => new Response(null);
          try {
            await confineMemberAccess({ request, context: ctx, params: {} } as any, next);
            await confineVolunteer({ request, context: ctx, params: {} } as any, next);
            await gate(ctx, a);
            return true;
          } catch (e) {
            if (e instanceof Response) return false;
            throw e;
          }
        })(),
      );
    }
    return opened.get(key)!;
  };

  const editorProject = async (entryId: string): Promise<string | null> => {
    const row = await db.get<{ project_id: string } | undefined>(sql`
      SELECT pv.project_id FROM entries e
        JOIN project_volumes pv ON pv.volume_id = e.volume_id
        JOIN projects p ON p.id = pv.project_id AND p.tenant_id = e.tenant_id
      WHERE e.id = ${entryId}
      ORDER BY EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = pv.project_id AND pm.user_id = ${recipientId}) DESC, pv.added_at
      LIMIT 1`);
    return row?.project_id ?? null;
  };

  const gates = {
    editor: (projectId: string, entryId: string): Gate => async (ctx) => {
      await requireEntryEditorAccess(db, ctx, { projectId, entryId });
    },
    description: (id: string): Gate => async (_ctx, a) => {
      requireAreaWork(a.user, "records");
      const row = await db.select({ id: descriptions.id }).from(descriptions).where(and(eq(descriptions.tenantId, a.tenant.id), eq(descriptions.id, id))).get();
      if (!row) throw new Response("Not found", { status: 404 });
    },
    record: (type: "place" | "entity", id: string): Gate => async (_ctx, a) => {
      requireAreaWork(a.user, "authorities");
      requireCapability(a.tenant, "authorities");
      const table = type === "place" ? places : entities;
      const row = await db.select({ id: table.id }).from(table).where(and(authorityScope(table, a.tenant.federationId, a.tenant.id), eq(table.id, id))).get();
      if (!row) throw new Response("Not found", { status: 404 });
    },
    myWork: (): Gate => async (_ctx, a) => {
      requireWorkSystem(a.tenant as any);
    },
  };

  return {
    /** Where the person's link to this ruling goes (module header). */
    async ruling(target: RulingTarget): Promise<Destination | null> {
      const a = await actingOn(target.tenantId);
      if (!a) {
        home ??= db
          .select({ tenantId: users.tenantId })
          .from(users)
          .where(eq(users.id, recipientId))
          .get()
          .then((r) => (r ? actingOn(r.tenantId) : null));
        const reached = await home;
        return reached ? { slug: reached.tenant.slug, path: "/" } : null;
      }
      const candidates: Array<[string, Gate]> = [];
      if (target.kind === "change" && target.recordId) {
        const type = target.recordType === "place" ? "place" : "entity";
        candidates.push([`/admin/${type === "place" ? "places" : "entities"}/${target.recordId}`, gates.record(type, target.recordId)]);
      } else if (target.cited) {
        candidates.push([`/admin/descriptions/${target.cited}`, gates.description(target.cited)]);
      } else if (target.citedEntry) {
        const projectId = await editorProject(target.citedEntry);
        if (projectId) candidates.push([`/projects/${projectId}/describe/${target.citedEntry}`, gates.editor(projectId, target.citedEntry)]);
      }
      candidates.push(["/mi-trabajo", gates.myWork()]);
      for (const [path, gate] of candidates) {
        if (await opens(a, path, gate)) return { slug: a.tenant.slug, path };
      }
      return { slug: a.tenant.slug, path: "/" };
    },
  };
}

// @version v0.12.0
