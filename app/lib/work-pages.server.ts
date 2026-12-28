/**
 * The common home — what its pages read and do
 *
 * This module deals with the loaders and actions behind the pages of
 * the common home, kept here so the route modules import no server
 * module outside their loaders and actions:
 *
 *   - a project's Pendientes (`/projects/:id/pendientes`): its backlog
 *     tasks as cards, those that wait for review with who reviews them
 *     (for whoever may assign: the work they may assign or open, and a
 *     proposal or a heading only when its page opens for them), how many of its other open tasks the person
 *     sees on the work board, the people the dialog offers, the project's volumes and,
 *     on request (`?entriesOf=`), one volume's entries; and its two
 *     actions, `create` (the new-task dialog; one task per subject, and
 *     for description creation one task over the entries chosen) and
 *     `assign` (a selection of rows), and `take`. Whoever may assign the project's work (its
 *     cataloguing, or the records or authorities queries in it) opens
 *     it to assign; a member of the project who may take work (a
 *     standing other than Volunteer) opens it to take a task; anyone
 *     else gets 403.
 *
 *   - the work board (`/tablero`): the tasks of every workspace the
 *     person reaches with the work system on, in five columns for the
 *     open states, with done and withdrawn tasks on request
 *     (`?closed=1`), filtered by workspace, project, kind and doer.
 *     Volunteers are refused with 403. A workspace where the person
 *     holds the Volunteer standing and does not see every task gives
 *     the board nothing.
 *
 *   - To review (`/por-revisar`): the tasks in review the person may
 *     review (`reviewableBy`), those named to them first, then those
 *     open to them, each list the longest in review first. Each row
 *     links to the record, where the review is done. Volunteers are
 *     refused with 403.
 *   - My work (`/mi-trabajo`): the person's own tasks, grouped by what
 *     comes next (to do: assigned or sent back, with the reviewer's
 *     note and name; in progress; waiting for review), done tasks on
 *     request (`?done=1`), and, for someone who may take work, the
 *     projects of theirs with backlog tasks.
 *
 *   - Home's work line (`loadHomeWork`): the counts beside My work, To
 *     review and the Work board.
 *
 * A follow-up on a comment whose page refuses the reader is listed
 * without its record's name or a link (`hideFollowUps`), and is left out
 * of what they are asked to review. On the board, a card has no link when
 * its page refuses the reader (`unlinkRefused`).
 *
 * Every page checks the work system itself, and reads only the request
 * workspace unless it says otherwise.
 *
 * @version v0.12.0
 */

import { drizzle } from "drizzle-orm/d1";
import type { RouterContextProvider } from "react-router";
import { tenantContext, userContext } from "../context";
import { getProject } from "./projects.server";
import { requireWorkSystem } from "./tenant";
import { loadTaskActor } from "./tasks/actor.server";
import { boardOptions, cardsForTasks, taskCards, taskCounts, visibleSql, type CardScope, type CardFilter } from "./tasks/board.server";
import { idsOf } from "./tasks/by-id";
import { isFollowUpKind } from "./tasks/kinds/follow-up.server";
import { ableToReview } from "./tasks/reviewers.server";
import { dropHiddenFollowUps, hideFollowUps, hideRefused, openableTasks, unlinkRefused } from "./tasks/open.server";
import { reviewableBy, tasksOf } from "./tasks/subject-task.server";
import { reviewerChanges } from "./tasks/reviewer-change.server";
import { projects, taskEvents, tasks, users } from "../db/schema";
import { desc, inArray, sql } from "drizzle-orm";
import { grantContext, impersonationContext } from "../context";
import { OPEN_TASK_STATES } from "./tasks/types";
import type { User } from "../context";
import { HEADING_KIND } from "./tasks/kinds/heading.server";
import { PROPOSAL_KIND } from "./tasks/kinds/proposal.server";
import { kindAvailable, kindOf, TASK_KINDS } from "./tasks/registry.server";
import { isConfinedVolunteer } from "./volunteer.server";
import {
  assignBacklog,
  backlogRefusalStatus,
  mayAssignSome,
  dialogEntries,
  dialogVolumes,
  fileForSubjects,
  filePromotionTask,
  projectPeople,
  takeFromBacklog,
} from "./tasks/backlog.server";
import { mayAssign, mayTake } from "./tasks/policy";
import { and, eq } from "drizzle-orm";
import { projectMembers } from "../db/schema";
import { DESCRIPTION_KIND, PROMOTION_KIND, SEGMENTATION_KIND } from "./tasks/types";
import { reachableWorkspaces, workspaceOrigin, type ReachedWorkspace } from "./tasks/reach.server";

type Ctx = Readonly<RouterContextProvider> & { cloudflare: { env: Env } };

/** The current workspace alone, as a card scope. */
export function hereScope(request: Request, tenant: { id: string; slug: string; name: string }, userId: string, seesAll: boolean): CardScope {
  return {
    userId,
    workspaces: [{ id: tenant.id, slug: tenant.slug, name: tenant.name, origin: workspaceOrigin(request.url, tenant.slug), current: true, seesAll }],
  };
}

/**
 * The project and the person, for its backlog: whoever may assign the
 * project's work opens it to assign; a member of the project who may
 * take work (a standing other than Volunteer) opens it to take. 404
 * without the project, 403 for anyone else.
 */
async function requireBacklogReader(context: Ctx, projectId: string) {
  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  requireWorkSystem(tenant);
  const db = drizzle(context.cloudflare.env.DB);
  const project = await getProject(db, tenant.id, projectId);
  if (!project) throw new Response("Not Found", { status: 404 });
  const actor = await loadTaskActor(db, tenant, user);
  const assigner = mayAssignSome(actor, projectId);
  if (!assigner) {
    const member = await db
      .select({ id: projectMembers.id })
      .from(projectMembers)
      .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, user.id)))
      .get();
    if (!member || actor.noStanding || !mayTake(actor)) throw new Response("Forbidden", { status: 403 });
  }
  return { db, user, tenant, project, actor, assigner };
}

export async function loadPendientes(request: Request, context: Ctx, projectId: string) {
  const { db, user, tenant, project, actor, assigner } = await requireBacklogReader(context, projectId);
  const url = new URL(request.url);
  const entriesOf = url.searchParams.get("entriesOf");
  if (entriesOf) {
    const list = await dialogEntries(db, tenant.id, project.id, entriesOf);
    if (!list) throw new Response("Not Found", { status: 404 });
    if (!assigner) throw new Response("Forbidden", { status: 403 });
    return { kind: "entries" as const, entries: list };
  }
  const scope = hereScope(request, tenant, user.id, true);
  const now = Date.now();
  const [cards, counts, people, vols] = await Promise.all([
    taskCards(db, scope, { projectId: project.id, states: ["backlog"], limit: 500 }, { now }),
    taskCounts(db, scope, { projectId: project.id }),
    projectPeople(db, tenant, project.id),
    dialogVolumes(db, tenant.id, project.id),
  ]);
  const backlog = await hideRefused(db, context, cards);
  // For each kind here whose work not everyone can do, those of the project who can.
  const openTo: Record<string, string[]> = {};
  const ids = people.assignees.map((p) => p.id);
  const volunteers = new Set(people.assignees.filter((p) => p.standing === "volunteer").map((p) => p.id));
  for (const kind of new Set(backlog.map((c) => c.task.kind))) {
    const contract = kindOf(kind);
    if (contract?.mayDo) openTo[kind] = [...(await contract.mayDo(db, tenant, ids))];
    // A volunteer does no work of a kind closed to them.
    if (contract?.closedToVolunteers) openTo[kind] = (openTo[kind] ?? ids).filter((id) => !volunteers.has(id));
  }
  // Those the envelope would take as the reviewer of each kind here; who does the work is another list.
  const reviewersOf: Record<string, string[]> = {};
  if (assigner) {
    for (const kind of new Set(backlog.map((c) => c.task.kind))) {
      const contract = kindOf(kind);
      if (contract) reviewersOf[kind] = [...(await ableToReview(db, tenant, contract, people.reviewers.map((p) => p.id)))];
    }
  }
  // Whoever assigns the project's work also sees what waits for review in it, the longest first, to change who reviews it.
  const inReview = assigner ? await tasksOf(db, tenant.id, { projectId: project.id, states: ["in_review"] }) : [];
  const inReviewCards = await cardsForTasks(db, scope, inReview, { now });
  // A card names the record and who did the work, so it is listed only when the person may assign that work or its page opens for them; a proposal or a heading, only when its page does; and work of a kind the workspace does not have, never.
  const open = await openableTasks(db, context, inReviewCards);
  const shown = new Set(
    inReview
      .filter((t) => {
        const contract = kindOf(t.kind);
        if (contract === null || !kindAvailable(tenant, contract)) return false;
        return open.has(t.id) || (t.kind !== PROPOSAL_KIND && t.kind !== HEADING_KIND && mayAssign(actor, { projectId: t.projectId, module: contract.module }));
      })
      .map((t) => t.id),
  );
  const waiting = (await hideFollowUps(db, context, inReviewCards.filter((c) => shown.has(c.task.id)))).sort((a, b) => b.daysInState - a.daysInState);
  // The board gives a person who does not see all of the workspace's tasks fewer than this page, which lists the project's to whoever may assign them.
  const onBoard = await db
    .select({ n: sql<number>`COUNT(*)` })
    .from(tasks)
    .where(
      and(
        visibleSql(hereScope(request, tenant, user.id, user.isAdmin || user.isSuperAdmin || user.isCollabAdmin))!,
        eq(tasks.projectId, project.id),
        inArray(tasks.state, OPEN_TASK_STATES.filter((s) => s !== "backlog")),
        sql`${tasks.id} NOT IN (${idsOf(waiting.map((c) => c.task.id))})`,
      ),
    )
    .get();
  return {
    kind: "page" as const,
    mayAssign: assigner,
    project: { id: project.id, name: project.name },
    backlog,
    backlogTotal: counts.backlog,
    waiting,
    /** By task id, those of `waiting` whose reviewer the person may change. */
    reviewerChanges: await reviewerChanges(db, tenant, actor, inReview.filter((t) => shown.has(t.id))),
    onBoard: Number(onBoard?.n ?? 0),
    assignees: people.assignees,
    reviewers: people.reviewers,
    openTo,
    reviewersOf,
    volumes: vols,
  };
}

export async function pendientesAction(request: Request, context: Ctx, projectId: string): Promise<Response> {
  const { db, tenant, project, actor, assigner } = await requireBacklogReader(context, projectId);
  const form = await request.formData();
  const intent = form.get("_action");
  const text = (key: string) => {
    const v = form.get(key);
    return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
  };
  const c = { db, tenant, actor, now: Date.now() };
  if (intent === "take") {
    const taskId = text("taskId");
    if (!taskId) return Response.json({ ok: false, reason: "invalid" }, { status: 400 });
    const out = await takeFromBacklog(c, { projectId: project.id, taskId });
    return Response.json(out, { status: out.ok ? 200 : backlogRefusalStatus(out.reason) });
  }
  if (!assigner) return Response.json({ ok: false, reason: "not_allowed" }, { status: 403 });
  if (intent === "create") {
    const kind = text("kind");
    const volumeId = text("volumeId");
    // Pendientes makes the cataloguing kinds, on a volume and its entries; other kinds are made where their records are.
    if (!kind || kindOf(kind)?.module !== "cataloguing" || !volumeId) {
      return Response.json({ ok: false, reason: "invalid" }, { status: 400 });
    }
    if (kind === PROMOTION_KIND) {
      // One task over the entries chosen, never one per entry.
      const out = await filePromotionTask(c, {
        projectId: project.id,
        volumeId,
        entryIds: form.getAll("entryId").filter((v): v is string => typeof v === "string"),
        assigneeId: text("assigneeId"),
      });
      return Response.json(out, { status: out.ok ? 200 : backlogRefusalStatus(out.reason) });
    }
    const out = await fileForSubjects(c, {
      kind: kind as typeof SEGMENTATION_KIND | typeof DESCRIPTION_KIND,
      projectId: project.id,
      volumeId,
      entryIds: form.getAll("entryId").filter((v): v is string => typeof v === "string"),
      assigneeId: text("assigneeId"),
      reviewerId: text("reviewerId"),
      prepare: text("prepare") === "1",
    });
    return Response.json(out, { status: out.ok ? 200 : backlogRefusalStatus(out.reason) });
  }
  if (intent === "assign") {
    const assigneeId = text("assigneeId");
    if (!assigneeId) return Response.json({ ok: false, reason: "invalid" }, { status: 400 });
    const out = await assignBacklog(c, {
      projectId: project.id,
      taskIds: form.getAll("taskId").filter((v): v is string => typeof v === "string"),
      assigneeId,
      reviewerId: text("reviewerId"),
    });
    return Response.json(out, { status: out.ok ? 200 : backlogRefusalStatus(out.reason) });
  }
  return Response.json({ ok: false, reason: "invalid" }, { status: 400 });
}

/** The workspaces the person reaches with the work system on, where they are more than a volunteer. */
async function workScope(request: Request, context: Ctx): Promise<{ user: User; reached: ReachedWorkspace[]; scope: CardScope }> {
  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  const db = drizzle(context.cloudflare.env.DB);
  const reached = (
    await reachableWorkspaces(db, user, tenant, {
      requestUrl: request.url,
      impersonating: context.get(impersonationContext) !== null,
      hostSuffix: context.cloudflare.env.PUBLIC_HOST_SUFFIX,
    })
  ).filter((w) => w.workSystemEnabled && (w.seesAll || w.standing !== "volunteer"));
  // The request workspace is always in reach, even where no row lists it (an impersonation).
  if (!reached.some((w) => w.current)) {
    reached.unshift({
      id: tenant.id,
      slug: tenant.slug,
      name: tenant.name,
      workSystemEnabled: true,
      origin: workspaceOrigin(request.url, tenant.slug, context.cloudflare.env.PUBLIC_HOST_SUFFIX),
      current: true,
      via: "home",
      viaGrant: context.get(grantContext) !== null,
      seesAll: user.isAdmin || user.isSuperAdmin || user.isCollabAdmin,
      standing: user.standing,
    });
  }
  return { user, reached, scope: { userId: user.id, workspaces: reached } };
}

export async function loadToReview(request: Request, context: Ctx) {
  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  requireWorkSystem(tenant);
  const db = drizzle(context.cloudflare.env.DB);
  if (await isConfinedVolunteer(db, context)) throw new Response("Forbidden", { status: 403 });
  const actor = await loadTaskActor(db, tenant, user);
  const rows = await dropHiddenFollowUps(db, context, await reviewableBy(db, tenant, actor));
  const cards = await cardsForTasks(db, hereScope(request, tenant, user.id, true), rows, { now: Date.now() });
  cards.sort((a, b) => b.daysInState - a.daysInState || a.task.id.localeCompare(b.task.id));
  return {
    named: cards.filter((c) => c.task.reviewerId === user.id),
    open: cards.filter((c) => c.task.reviewerId !== user.id),
  };
}

const DONE_LIMIT = 50;
/** At most this many ids are bound in one read. */
const READ_CHUNK = 90;

export async function loadMyWork(request: Request, context: Ctx) {
  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  requireWorkSystem(tenant);
  const db = drizzle(context.cloudflare.env.DB);
  const scope = hereScope(request, tenant, user.id, false);
  const now = Date.now();
  const showDone = new URL(request.url).searchParams.get("done") === "1";
  const [held, closed] = await Promise.all([
    taskCards(db, scope, { assigneeId: user.id, states: ["assigned", "sent_back", "in_progress", "in_review"] }, { now }),
    showDone ? taskCards(db, scope, { assigneeId: user.id, states: ["done"], limit: DONE_LIMIT, order: "latest_closed" }, { now }) : Promise.resolve(null),
  ]);

  const open = await hideRefused(db, context, held);
  const done = closed && (await hideRefused(db, context, closed));

  // The note and the reviewer of each sent-back task's latest send-back, except of a heading whose page refuses them.
  const sentBackIds = open.filter((c) => c.task.state === "sent_back" && !(c.task.kind === HEADING_KIND && c.record.hidden)).map((c) => c.task.id);
  const sentBack: Record<string, { note: string; by: string | null }> = {};
  for (let i = 0; i < sentBackIds.length; i += READ_CHUNK) {
    const rows = await db
      .select({ taskId: taskEvents.taskId, note: taskEvents.note, name: users.name, email: users.email })
      .from(taskEvents)
      .leftJoin(users, eq(users.id, taskEvents.actorUserId))
      .where(and(inArray(taskEvents.taskId, sentBackIds.slice(i, i + READ_CHUNK)), eq(taskEvents.event, "sent_back")))
      .orderBy(desc(taskEvents.createdAt))
      .all();
    for (const r of rows) {
      if (sentBack[r.taskId] || !r.note) continue;
      sentBack[r.taskId] = { note: r.note, by: r.name?.trim() || r.email || null };
    }
  }

  // Projects of theirs with backlog tasks, for someone who may take work.
  let toTake: Array<{ projectId: string; name: string; count: number }> = [];
  if (user.standing !== null && user.standing !== "volunteer") {
    toTake = (
      await db
        .select({ projectId: tasks.projectId, name: projects.name, count: sql<number>`COUNT(*)` })
        .from(tasks)
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .innerJoin(projectMembers, and(eq(projectMembers.projectId, tasks.projectId), eq(projectMembers.userId, user.id)))
        .where(and(eq(tasks.tenantId, tenant.id), eq(tasks.state, "backlog")))
        .groupBy(tasks.projectId, projects.name)
        .orderBy(projects.name)
        .all()
    ).map((r) => ({ projectId: r.projectId, name: r.name, count: Number(r.count) }));
  }

  return {
    toDo: open.filter((c) => c.task.state === "assigned" || c.task.state === "sent_back"),
    inProgress: open.filter((c) => c.task.state === "in_progress"),
    waiting: open.filter((c) => c.task.state === "in_review"),
    done,
    sentBack,
    toTake,
  };
}

/**
 * The counts of Home's work line: the person's open tasks, the tasks in
 * review they may review, and the open tasks they can see on the board
 * in this workspace. A volunteer has no To review and no board.
 */
export async function loadHomeWork(request: Request, context: Ctx) {
  const user = context.get(userContext);
  const tenant = context.get(tenantContext);
  const db = drizzle(context.cloudflare.env.DB);
  const mine = await taskCounts(db, hereScope(request, tenant, user.id, false), { assigneeId: user.id });
  const myWork = mine.assigned + mine.in_progress + mine.in_review + mine.sent_back;
  if (await isConfinedVolunteer(db, context)) return { myWork, toReview: null, board: null };
  const actor = await loadTaskActor(db, tenant, user);
  const [review, board] = await Promise.all([
    reviewableBy(db, tenant, actor),
    taskCounts(db, hereScope(request, tenant, user.id, user.isAdmin || user.isSuperAdmin || user.isCollabAdmin), {}),
  ]);
  return {
    myWork,
    toReview: (await dropHiddenFollowUps(db, context, review)).length,
    board: OPEN_TASK_STATES.reduce((n, s) => n + board[s], 0),
  };
}

const BOARD_COLUMN_LIMIT = 100;
const BOARD_CLOSED_LIMIT = 50;

export async function loadBoard(request: Request, context: Ctx) {
  const tenant = context.get(tenantContext);
  requireWorkSystem(tenant);
  const db = drizzle(context.cloudflare.env.DB);
  if (await isConfinedVolunteer(db, context)) throw new Response("Forbidden", { status: 403 });
  const { reached, scope } = await workScope(request, context);
  const url = new URL(request.url);
  const param = (k: string) => url.searchParams.get(k) || undefined;
  const workspaceId = reached.some((w) => w.id === param("workspace")) ? param("workspace") : undefined;
  const kind = TASK_KINDS.has(param("kind") ?? "") ? param("kind") : undefined;
  const filter: CardFilter = { workspaceId, kind, projectId: param("project"), assigneeId: param("person") };
  const closed = url.searchParams.get("closed") === "1";
  const now = Date.now();
  const [counts, options, ...columns] = await Promise.all([
    taskCounts(db, scope, filter),
    boardOptions(db, scope),
    ...OPEN_TASK_STATES.map((state) => taskCards(db, scope, { ...filter, states: [state], limit: BOARD_COLUMN_LIMIT }, { now })),
  ]);
  // One pass over the columns, whichever has the card.
  const shown = new Map((await unlinkRefused(db, context, await hideRefused(db, context, columns.flat()))).map((c) => [c.task.id, c]));
  const closedCards = closed
    ? await unlinkRefused(db, context, await hideRefused(db, context, await taskCards(db, scope, { ...filter, states: ["done", "withdrawn"], limit: BOARD_CLOSED_LIMIT, order: "latest_closed" }, { now })))
    : null;
  return {
    workspaces: reached.length > 1 ? reached.map((w) => ({ id: w.id, name: w.name })) : null,
    filter: { workspace: workspaceId ?? "", project: filter.projectId ?? "", kind: kind ?? "", person: filter.assigneeId ?? "", closed },
    // The two follow-ups have one name, so the filter, which lists both, says which is which.
    kinds: [...TASK_KINDS.values()].map((k) => ({ kind: k.kind, labelKey: isFollowUpKind(k.kind) ? `work:kindFilter.${k.kind}` : k.labelKey })),
    options,
    columns: OPEN_TASK_STATES.map((state, i) => ({ state, count: counts[state], cards: columns[i].map((c) => shown.get(c.task.id)!) })),
    closed: closedCards ? { count: counts.done + counts.withdrawn, cards: closedCards } : null,
  };
}

// @version v0.12.0
