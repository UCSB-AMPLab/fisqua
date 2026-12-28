/**
 * Changing Who Reviews a Task
 *
 * This module deals with a task that waits for review and names someone
 * who can no longer do it: they lost their standing, the authority the
 * answer asks for, or their place in the project. Only the person named
 * may approve the work, so whoever assigns the project's work needs to
 * see that and to name someone else.
 *
 *   - `reviewerChanges` gives, for the tasks of a page or a list, what
 *     the control "Change reviewer" shows (`ReviewerChange`): who is
 *     named, and whether they can no longer review the task. A task is
 *     left out unless it waits for review, the workspace has its kind
 *     (`kindAvailable`) and the person may assign it (`mayAssign`), and
 *     so is work the federation's stewards review, among it every
 *     proposal.
 *     `reviewerChange` is the same for one task.
 *   - `loadReviewers` and `changeReviewer` are behind the control's own
 *     address (`/api/tasks/:taskId/reviewer`): the people who can review
 *     the task now, and naming one of them, or no one, through the
 *     envelope (`setReviewer`), at the write id the page showed. Naming
 *     the same person again writes nothing. The refusal `cannot` is of
 *     the person chosen, who can no longer review the task;
 *     `not_allowed` is of the person asking.
 *
 * Someone can review a task now when they did not do it, their standing
 * and the kind let them (`ableToReview`), they may have the answer it
 * holds applied (`mayApplyHeld`, by whose matter it is now), and the page or the route where it is
 * approved admits them: a segmentation and a description ask for a
 * member of a project holding the volume, or a workspace admin. Each person is taken as a request of theirs would carry
 * them (`actingUsersOn`), and all are read together, so the number of
 * queries does not grow with the people.
 *
 * Of those, the people offered are the ones whose part it is to review:
 * Reviewers, the project's Leads, the admins of the workspace or of
 * the kind's area, and whoever reviews the kind whoever is named
 * (`mayReviewKind`); and the person named already, whatever their part.
 *
 * @version v0.12.0
 */
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import { asc, eq, sql } from "drizzle-orm";
import type { RouterContextProvider } from "react-router";
import { tenantContext, userContext, type Tenant } from "../../context";
import { federationMemberships, users, workspaceStandings, type TaskRow } from "../../db/schema";
import { actingUsersOn } from "../acting-user.server";
import { listFederationStewardIds } from "../federation.server";
import { platformAdminsAtHome } from "../platform-admin.server";
import { loadEffectiveStandings } from "../standings";
import { requireWorkSystem, withFederationCapabilities, type FederationCapabilities } from "../tenant";
import { loadTaskActor, loadTaskActors } from "./actor.server";
import { activityRow } from "./assign.server";
import { personName, type ReviewerChange } from "./cards";
import type { ReviewScope, TaskActor } from "./contract";
import { readTask, setReviewer } from "./envelope.server";
import { mayApplyHeld, mayAssign, mayClaimUnnamed } from "./policy";
import { kindAvailable, kindOf } from "./registry.server";
import { ableToReview, heldScopes } from "./reviewers.server";
import { DESCRIPTION_KIND, SEGMENTATION_KIND } from "./types";

type Db = DrizzleD1Database<any>;
type Ctx = Readonly<RouterContextProvider> & { cloudflare: { env: Env } };
type Capable = Tenant & FederationCapabilities;

/** The kinds approved in a project's own screens. */
const IN_PROJECT: readonly string[] = [SEGMENTATION_KIND, DESCRIPTION_KIND];

const listed = (ids: readonly string[]) => sql`(SELECT value FROM json_each(${JSON.stringify([...new Set(ids)])}))`;

/** Whether the actor may change who reviews the task (module header). */
function mayChange(tenant: Capable, actor: TaskActor, task: TaskRow): boolean {
  const contract = kindOf(task.kind);
  return (
    contract !== null && kindAvailable(tenant, contract) && task.state === "in_review" && task.reviewerPool === null && !task.stewardRequired && mayAssign(actor, { projectId: task.projectId, module: contract.module })
  );
}

/** Of the pairs given, those whose person can review the task now, with that person as an actor (module header). */
async function whoCanReview(db: Db, tenant: Capable, pairs: ReadonlyArray<{ task: TaskRow; userId: string }>) {
  const people = [...(await actingUsersOn(db, [...new Set(pairs.map((p) => p.userId))], tenant)).values()];
  const actors = await loadTaskActors(db, tenant, people.map((p) => p.user), [...new Set(pairs.map((p) => p.task.projectId))]);
  const able = new Map<string, Set<string>>();
  const scopes = new Map<string, ReviewScope>();
  for (const kind of new Set(pairs.map((p) => p.task.kind))) {
    able.set(kind, await ableToReview(db, tenant, kindOf(kind)!, [...new Set(pairs.filter((p) => p.task.kind === kind && actors.has(p.userId)).map((p) => p.userId))]));
    const held = new Map(pairs.filter((p) => p.task.kind === kind).map((p) => [p.task.id, p.task]));
    for (const [id, scope] of await heldScopes(db, tenant, kindOf(kind)!, [...held.values()])) scopes.set(id, scope);
  }

  const inProject = pairs.filter((p) => IN_PROJECT.includes(p.task.kind)).map((p) => ({ t: p.task.id, u: p.userId }));
  const members = new Set<string>();
  if (inProject.length > 0) {
    const rows = await db.all<{ task_id: string; user_id: string }>(sql`SELECT DISTINCT t.id AS task_id, pm.user_id AS user_id
      FROM json_each(${JSON.stringify(inProject)}) j
      JOIN tasks t ON t.id = json_extract(j.value, '$.t') AND +t.tenant_id = ${tenant.id}
      LEFT JOIN entries e ON t.kind = ${DESCRIPTION_KIND} AND e.id = t.subject_id
      JOIN project_volumes pv ON pv.volume_id = CASE WHEN t.kind = ${SEGMENTATION_KIND} THEN t.subject_id ELSE e.volume_id END AND +pv.tenant_id = t.tenant_id
      JOIN project_members pm ON pm.project_id = pv.project_id AND pm.user_id = json_extract(j.value, '$.u')`);
    for (const r of rows) members.add(`${r.task_id} ${r.user_id}`);
  }

  return (task: TaskRow, userId: string): TaskActor | null => {
    const actor = actors.get(userId);
    if (!actor || task.assigneeId === userId || !able.get(task.kind)!.has(userId)) return null;
    if (!mayApplyHeld(actor, task, kindOf(task.kind)!, scopes.get(task.id))) return null;
    if (IN_PROJECT.includes(task.kind) && !actor.isWorkspaceAdmin && !members.has(`${task.id} ${userId}`)) return null;
    return actor;
  };
}

/** What "Change reviewer" shows on each of the tasks the actor may change it on, by task id (module header). */
export async function reviewerChanges(db: Db, tenant: Tenant, actor: TaskActor, tasks: readonly TaskRow[]): Promise<Record<string, ReviewerChange>> {
  const given = tasks.filter((t) => mayChange(tenant, actor, t));
  const named = given.filter((t) => t.reviewerId !== null);
  const names = new Map<string, string>();
  let can: Awaited<ReturnType<typeof whoCanReview>> = () => null;
  if (named.length > 0) {
    const ids = named.map((t) => t.reviewerId!);
    for (const u of await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(sql`${users.id} IN ${listed(ids)}`).all()) names.set(u.id, personName(u));
    can = await whoCanReview(db, await withFederationCapabilities(db, tenant), named.map((task) => ({ task, userId: task.reviewerId! })));
  }
  return Object.fromEntries(
    given.map((t) => [
      t.id,
      { taskId: t.id, kind: t.kind, writeId: t.writeId, name: t.reviewerId === null ? null : (names.get(t.reviewerId) ?? ""), cannot: t.reviewerId !== null && can(t, t.reviewerId) === null },
    ]),
  );
}

/** `reviewerChanges` for one task; null when the actor may not change its reviewer, or there is no task. */
export async function reviewerChange(db: Db, tenant: Tenant, actor: TaskActor, task: TaskRow | null): Promise<ReviewerChange | null> {
  return task === null ? null : ((await reviewerChanges(db, tenant, actor, [task]))[task.id] ?? null);
}

/** The people offered as the task's reviewer, by name (module header). */
async function reviewersOf(db: Db, tenant: Capable, task: TaskRow) {
  const contract = kindOf(task.kind)!;
  const stewards = await listFederationStewardIds(db, tenant.federationId, tenant.id);
  const platform = await platformAdminsAtHome(db, tenant.id);
  const rows = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      pronouns: users.pronouns,
      lead: sql<number>`users.id IN (SELECT pm.user_id FROM project_members pm WHERE pm.project_id = ${task.projectId} AND pm.role = 'lead')`,
      admin: sql<number>`${users.isAdmin} OR ${users.isSuperAdmin} OR ${users.isCollabAdmin} OR ${users.isRecordsAdmin} OR ${users.isAuthoritiesAdmin} OR ${users.isDigitizationAdmin}`,
    })
    .from(users)
    .where(
      sql`${users.id} IN (SELECT ${workspaceStandings.userId} FROM ${workspaceStandings} WHERE ${workspaceStandings.tenantId} = ${tenant.id}
        UNION SELECT ${federationMemberships.userId} FROM ${federationMemberships} WHERE ${federationMemberships.federationId} = ${tenant.federationId}
        UNION SELECT value FROM json_each(${JSON.stringify([...stewards, ...platform, ...(task.reviewerId ? [task.reviewerId] : [])])}))`,
    )
    .orderBy(asc(users.name), asc(users.email))
    .all();
  const standings = await loadEffectiveStandings(db, tenant, rows.map((r) => r.id));
  // Only those who may turn out to be offered are read further.
  const likely = rows.filter((r) => r.id === task.reviewerId || standings.get(r.id) === "reviewer" || Number(r.lead) === 1 || Number(r.admin) === 1 || stewards.includes(r.id));
  const can = await whoCanReview(db, tenant, likely.map((r) => ({ task, userId: r.id })));
  return likely.flatMap((r) => {
    const actor = can(task, r.id);
    if (!actor) return [];
    const theirs = mayClaimUnnamed(actor, task.projectId) || actor.isWorkspaceAdmin || actor.areaAdmin.has(contract.module) || contract.mayReviewKind?.(actor);
    if (!theirs && r.id !== task.reviewerId) return [];
    return [{ id: r.id, name: r.name, email: r.email, pronouns: r.pronouns, standing: standings.get(r.id) ?? null, lead: Number(r.lead) === 1 }];
  });
}

/** What the request is on; `may` says whether its person may change the task's reviewer. 404 with no such task. */
async function readChange(context: Ctx, taskId: string) {
  const db = drizzle(context.cloudflare.env.DB);
  const tenant = await withFederationCapabilities(db, context.get(tenantContext));
  requireWorkSystem(tenant);
  const task = await readTask(db, tenant.id, taskId);
  if (!task) throw new Response("Not Found", { status: 404 });
  const actor = await loadTaskActor(db, tenant, context.get(userContext));
  return { db, tenant, task, actor, may: mayChange(tenant, actor, task) };
}

/** The refusal, answered and not thrown, so the window says it in place of the page. */
const refuse = (reason: string) => Response.json({ ok: false, reason, people: [], reviewerId: null }, { status: reason === "changed" || reason === "person_access_changed" ? 409 : 403 });

export async function loadReviewers(context: Ctx, taskId: string): Promise<Response> {
  const { db, tenant, task, may } = await readChange(context, taskId);
  if (!may) return refuse("not_allowed");
  return Response.json({ ok: true, people: await reviewersOf(db, tenant, task), reviewerId: task.reviewerId });
}

export async function changeReviewer(request: Request, context: Ctx, taskId: string): Promise<Response> {
  const { db, tenant, task, actor, may } = await readChange(context, taskId);
  if (!may) return refuse("not_allowed");
  const form = await request.formData();
  const reviewerId = String(form.get("reviewerId") ?? "") || null;
  const expectedWriteId = String(form.get("writeId") ?? "");
  if (task.writeId !== expectedWriteId) return refuse("changed");
  if (reviewerId === task.reviewerId) return Response.json({ ok: true });
  if (reviewerId !== null && !(await reviewersOf(db, tenant, task)).some((p) => p.id === reviewerId)) return refuse("cannot");
  const c = { db, tenant, actor, now: Date.now() };
  const { kind, projectId, subjectId } = task;
  // A segmentation's and a description's reviewer is in the project's activity too.
  const also = kind === SEGMENTATION_KIND || kind === DESCRIPTION_KIND ? await activityRow(db, c, { kind, projectId, subjectId }, { reviewerId }) : [];
  const out = await setReviewer(c, { taskId, reviewerId, expectedWriteId, also });
  if (out.ok) return Response.json({ ok: true });
  // The person asking was let through above, so the envelope refuses the one they chose.
  return refuse(reviewerId !== null && out.reason === "not_allowed" ? "cannot" : out.reason);
}

// @version v0.12.0
