/**
 * Record Words — who may read what the journal says in words
 *
 * This module deals with the notes, the reasons and the run messages that
 * the journal (`changelog`) and the authority ledger hold about a record,
 * and with which of them a reader is given. The record's history
 * (`record-history.server.ts`) and the page of a possible duplicate
 * (`pair-context.server.ts`) both ask here:
 *
 *   - what a task's approval wrote comes from the task, so it is given
 *     only to a reader its page opens for (`openableTasks`), whether or
 *     not the task is on their board;
 *   - what no task wrote can hold what a workspace of the federation
 *     wrote for itself. On a person or place the federation shares, it
 *     is given to a reader of the workspace whose run wrote it and to
 *     stewards; with no run, to stewards alone. On a record the reader's
 *     workspace owns, or when its federation has no other workspace, it
 *     is given to whoever opens the record;
 *   - a run is of the workspace that made it. The message of one that
 *     applied a ruling, or reverted one, names a person or a place, so it
 *     is given only to whoever may open the run.
 *
 * @version v0.12.0
 */
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, eq, inArray, ne } from "drizzle-orm";
import { tenantContext, userContext, type Tenant, type User } from "../context";
import { stewardshipRuns, tasks, tenants } from "../db/schema";
import { isFederationSteward } from "./federation.server";
import { mayOpenRun } from "./import/ruling-runs.server";
import type { HistoryRun } from "./record-history";
import { cardsForTasks, type CardScope } from "./tasks/board.server";
import { ofTenant } from "./tasks/by-id";
import { openableTasks } from "./tasks/open.server";
import { workspaceOrigin } from "./tasks/reach.server";

/** At most this many ids are bound in one read. */
const READ_CHUNK = 90;

export function chunks<T>(list: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += READ_CHUNK) out.push(list.slice(i, i + READ_CHUNK));
  return out;
}

/** The tasks the reader sees in the request workspace, as a card scope; null when they are shown none. */
export function taskScope(tenant: Tenant, user: User, requestUrl: string): CardScope | null {
  const seesAll = user.isAdmin || user.isSuperAdmin || user.isCollabAdmin;
  if (!tenant.workSystemEnabled) return null;
  return {
    userId: user.id,
    workspaces: [{ id: tenant.id, slug: tenant.slug, name: tenant.name, origin: workspaceOrigin(requestUrl, tenant.slug), current: true, seesAll }],
  };
}

/** Whether the workspace's federation has another workspace. */
export async function sharesFederation(db: DrizzleD1Database<any>, tenant: Tenant): Promise<boolean> {
  const other = await db.select({ id: tenants.id }).from(tenants).where(and(eq(tenants.federationId, tenant.federationId), ne(tenants.id, tenant.id))).limit(1).get();
  return other !== undefined;
}

/** Whether the reader is given every note no task wrote, on a record the federation shares. */
export const readsSharedNotes = async (db: DrizzleD1Database<any>, user: User, tenant: Tenant): Promise<boolean> =>
  (await isFederationSteward(db, user, tenant)) || !(await sharesFederation(db, tenant));

/** The runs named, as the reader may know them, and the ids of those of the request workspace. */
export async function readRuns(db: DrizzleD1Database<any>, user: User, tenant: Tenant, runIds: readonly string[]): Promise<{ runs: Map<string, HistoryRun>; here: Set<string> }> {
  const runs = new Map<string, HistoryRun>();
  const here = new Set<string>();
  for (const ids of chunks(runIds)) {
    const found = await db
      .select({ id: stewardshipRuns.id, kind: stewardshipRuns.kind, message: stewardshipRuns.message, tenantId: stewardshipRuns.tenantId, taskKind: tasks.kind })
      .from(stewardshipRuns)
      .leftJoin(tasks, eq(tasks.id, stewardshipRuns.taskId))
      .where(inArray(stewardshipRuns.id, ids))
      .all();
    for (const r of found) {
      const own = r.tenantId === tenant.id;
      if (own) here.add(r.id);
      const opens = own && mayOpenRun(user, tenant, r.taskKind);
      // The message of a ruling's run is the name as the archive writes it.
      const reads = own && (r.taskKind === null || opens);
      const kind = r.kind === "bulk" ? "ruling" : r.taskKind !== null ? "ruling-revert" : r.kind;
      runs.set(r.id, { kind, message: reads ? r.message : null, href: opens ? `/admin/imports/runs/${r.id}` : null });
    }
  }
  return { runs, here };
}

/** Whether the reader is given what an entry says in words, by the task and the run that wrote it. */
export const mayReadWords = (
  known: { openable: ReadonlySet<string>; runsHere: ReadonlySet<string>; readsAllNotes: boolean },
  taskId: string | null,
  runId: string | null,
): boolean => (taskId !== null ? known.openable.has(taskId) : known.readsAllNotes || (runId !== null && known.runsHere.has(runId)));

/** Those of the tasks named whose pages open for the reader. */
export async function openTasksAmong(db: DrizzleD1Database<any>, context: { get: (key: any) => any }, requestUrl: string, taskIds: readonly string[]): Promise<Set<string>> {
  const tenant: Tenant = context.get(tenantContext);
  const scope = taskScope(tenant, context.get(userContext), requestUrl);
  if (!scope || taskIds.length === 0) return new Set();
  const rows = (await Promise.all(chunks(taskIds).map((ids) => db.select().from(tasks).where(and(ofTenant(tasks.tenantId, tenant.id), inArray(tasks.id, ids))).all()))).flat();
  return rows.length === 0 ? new Set() : openableTasks(db, context, await cardsForTasks(db, scope, rows, { now: Date.now() }));
}

// @version v0.12.0
