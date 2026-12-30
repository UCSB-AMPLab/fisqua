/**
 * Task envelope — the reads behind task cards
 *
 * This module deals with reading tasks as the common home shows them:
 * the work board's cards, a project's Pendientes, To review and My work
 * (`./cards.ts` holds the shape). One person sees tasks across every
 * workspace they reach (`./reach.server.ts`), so a read takes a scope:
 * the person and, for each workspace, whether they see every task there
 * (`seesAll`) or only those of the projects they belong to (by the
 * task's project or by a project holding the volume the task covers)
 * and those they do or review. Every statement carries `tenant_id IN`
 * the workspaces of the scope; a workspace the person does not reach
 * is not in it.
 *
 *   - `taskCards` reads the tasks of the scope that pass a filter (states,
 *     kind, project, doer, workspace), oldest in their current state
 *     first (tasks on entries of one volume that entered it at the same
 *     moment, in page order), or most recently closed first, up to a
 *     limit.
 *   - `cardsForTasks` gives cards for tasks another read chose (the
 *     review queue), in the order given.
 *   - `taskCounts` counts the tasks of the scope that pass a filter, by
 *     state.
 *   - `visibleSql` is the scope as an SQL condition on `tasks`, for a
 *     read elsewhere that shows tasks beside other things (the history
 *     of a record, the volume board).
 *   - `boardOptions` lists what the board's filters offer: the projects
 *     and the doers of the scope's open tasks.
 *
 * A read costs a few statements whatever the number of cards: the tasks
 * themselves, with the volume each covers (its `volume` record, else
 * the subject itself when it is a volume), the latest event that moved
 * it into its current state and its project's name; then the people
 * named, the volumes' names and codes, each kind's labels for its subjects in each
 * workspace (`labelSubjects`), and the project each card links through
 * (`loadCardProjects`), per workspace.
 *
 * A task not yet submitted (backlog, assigned, in progress, sent back)
 * whose subject its kind labels as of the federation's shared records
 * (`SubjectLabel.federation`), or that covers one of them besides its
 * subject (`sharedTasks`), shows the stewards' pool as its reviewer,
 * whoever was named, since the envelope sends its review to them at
 * submission. A task in review or closed shows the reviewer,
 * pool or absence of review it really has.
 *
 * The days in the current state count from the latest event whose
 * `to_state` is the task's state and that changed the state: naming a
 * reviewer writes an event from a state to itself, as does giving a
 * sent-back task to someone else, and neither resets the count. A task
 * with no such event counts from its last update.
 *
 * A kind's labels may carry a code, a link, a capture QC review's pass
 * and counts, and the advice line (`SubjectLabel`); the card takes them
 * as given, the link and the code in place of the ones the kind's card
 * and the cataloguing volume would give.
 *
 * A card links to its subject through its kind's card (`card`), on the
 * project `loadCardProjects` chooses (the volume's current home project,
 * `volumes.project_id`, when the person belongs to no holder); on another workspace the link is
 * absolute, on that workspace's address.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, asc, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { projects, tasks, users, volumes, type TaskRow } from "../../db/schema";
import type { PersonRef, TaskCardRow } from "./cards";
import type { SubjectFacts, SubjectLabel } from "./contract";
import { kindOf, TASK_KINDS, type KindRegistry } from "./registry.server";
import { idsOf, ofTenants } from "./by-id";
import { loadCardProjects, memberForTaskSql } from "./subject-holders.server";
import { TASK_STATES, type TaskState } from "./types";

const DAY = 86_400_000;
/** The states of a task not yet submitted, whose card may name the stewards before the envelope sends it to them. */
const BEFORE_SUBMISSION = new Set<string>(["backlog", "assigned", "in_progress", "sent_back"]);
/** At most this many ids are bound in one read. */
const READ_CHUNK = 90;

export interface CardScope {
  userId: string;
  workspaces: ReadonlyArray<{ id: string; slug: string; name: string; origin: string; current: boolean; seesAll: boolean }>;
}

export interface CardFilter {
  states?: readonly TaskState[];
  kind?: string;
  projectId?: string;
  assigneeId?: string;
  workspaceId?: string;
  limit?: number;
  order?: "oldest_in_state" | "latest_closed";
}

interface ReadRow {
  task: TaskRow;
  since: number | null;
  volumeId: string | null;
  projectName: string | null;
}

const sinceSql = sql<number | null>`(SELECT MAX(e.created_at) FROM task_events e WHERE e.task_id = ${tasks.id} AND e.to_state = ${tasks.state} AND (e.from_state IS NULL OR e.from_state <> e.to_state))`;
const volumeSql = sql<string | null>`COALESCE((SELECT r.record_id FROM task_records r WHERE r.task_id = ${tasks.id} AND r.record_type = 'volume' LIMIT 1), CASE WHEN ${tasks.subjectType} = 'volume' THEN ${tasks.subjectId} END)`;

/** Where an entry starts in its volume, on a task whose subject is one; null on any other. */
const pageSql = sql<number | null>`(SELECT o.start_page + o.start_y FROM entries o WHERE ${tasks.subjectType} = 'entry' AND o.id = ${tasks.subjectId})`;

/** True on a `tasks` row the scope's person may see; null when the scope gives them none. */
export function visibleSql(scope: CardScope, workspaceId?: string): SQL | null {
  const reached = scope.workspaces.filter((w) => workspaceId === undefined || w.id === workspaceId);
  if (reached.length === 0) return null;
  // The workspaces are one bound value each way, so the condition costs the same however many there are.
  const ofAny = (ids: string[]) => (ids.length === 1 ? eq(tasks.tenantId, ids[0]) : inArray(tasks.tenantId, sql`(${idsOf(ids)})`));
  const whole = reached.filter((w) => w.seesAll).map((w) => w.id);
  const own = reached.filter((w) => !w.seesAll).map((w) => w.id);
  const ownSql = and(
    own.length > 0 ? ofAny(own) : undefined,
    or(
      eq(tasks.assigneeId, scope.userId),
      eq(tasks.reviewerId, scope.userId),
      sql`EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = ${tasks.projectId} AND pm.user_id = ${scope.userId})`,
      memberForTaskSql(scope.userId),
    ),
  )!;
  if (own.length === 0) return ofAny(whole);
  return whole.length === 0 ? ownSql : or(ofAny(whole), ownSql)!;
}

function filterSql(f: CardFilter): SQL[] {
  const where: SQL[] = [];
  if (f.states !== undefined) where.push(inArray(tasks.state, [...f.states]));
  if (f.kind !== undefined) where.push(eq(tasks.kind, f.kind));
  if (f.projectId !== undefined) where.push(eq(tasks.projectId, f.projectId));
  if (f.assigneeId !== undefined) where.push(eq(tasks.assigneeId, f.assigneeId));
  return where;
}

async function readRows(db: DrizzleD1Database<any>, where: SQL, order: CardFilter["order"], limit: number | undefined): Promise<ReadRow[]> {
  const q = db
    .select({ task: tasks, since: sinceSql, volumeId: volumeSql, projectName: projects.name })
    .from(tasks)
    .leftJoin(projects, eq(projects.id, tasks.projectId))
    .where(where)
    .orderBy(
      ...(order === "latest_closed"
        ? [desc(sql`COALESCE(${tasks.closedAt}, ${tasks.updatedAt})`), asc(tasks.id)]
        : [asc(sql`COALESCE(${sinceSql}, ${tasks.updatedAt})`), asc(volumeSql), asc(pageSql), asc(tasks.id)]),
    );
  const rows = limit !== undefined ? await q.limit(limit).all() : await q.all();
  return rows.map((r) => ({ task: r.task, since: r.since === null ? null : Number(r.since), volumeId: r.volumeId, projectName: r.projectName ?? null }));
}

/** The tasks of the scope that pass the filter, as cards (module header). */
export async function taskCards(
  db: DrizzleD1Database<any>,
  scope: CardScope,
  filter: CardFilter,
  opts: { now: number; kinds?: KindRegistry },
): Promise<TaskCardRow[]> {
  const visible = visibleSql(scope, filter.workspaceId);
  if (!visible) return [];
  const rows = await readRows(db, and(visible, ...filterSql(filter))!, filter.order, filter.limit);
  return decorate(db, scope, rows, opts);
}

/** Cards for tasks chosen by another read, in the order given; tasks outside the scope's workspaces are dropped. */
export async function cardsForTasks(
  db: DrizzleD1Database<any>,
  scope: CardScope,
  chosen: readonly Pick<TaskRow, "id" | "tenantId">[],
  opts: { now: number; kinds?: KindRegistry },
): Promise<TaskCardRow[]> {
  const inScope = new Set(scope.workspaces.map((w) => w.id));
  const ids = [...new Set(chosen.filter((t) => inScope.has(t.tenantId)).map((t) => t.id))];
  const rows: ReadRow[] = [];
  for (let i = 0; i < ids.length; i += READ_CHUNK) {
    rows.push(...(await readRows(db, and(ofTenants(tasks.tenantId, [...inScope]), inArray(tasks.id, ids.slice(i, i + READ_CHUNK)))!, undefined, undefined)));
  }
  const order = new Map(ids.map((id, i) => [id, i]));
  rows.sort((a, b) => order.get(a.task.id)! - order.get(b.task.id)!);
  return decorate(db, scope, rows, opts);
}

/** How many tasks of the scope pass the filter, by state. */
export async function taskCounts(db: DrizzleD1Database<any>, scope: CardScope, filter: Omit<CardFilter, "limit" | "order">): Promise<Record<TaskState, number>> {
  const out = Object.fromEntries(TASK_STATES.map((s) => [s, 0])) as Record<TaskState, number>;
  const visible = visibleSql(scope, filter.workspaceId);
  if (!visible) return out;
  const rows = await db
    .select({ state: tasks.state, n: sql<number>`COUNT(*)` })
    .from(tasks)
    .where(and(visible, ...filterSql(filter)))
    .groupBy(tasks.state)
    .all();
  for (const r of rows) out[r.state as TaskState] = Number(r.n);
  return out;
}

/**
 * What the board's filters offer: the projects and the doers of the
 * scope's open tasks, and the workspaces of the scope that hold any.
 */
export async function boardOptions(db: DrizzleD1Database<any>, scope: CardScope) {
  const visible = visibleSql(scope);
  if (!visible) return { projects: [], people: [] };
  const open = inArray(tasks.state, ["backlog", "assigned", "in_progress", "in_review", "sent_back"]);
  const [projectRows, peopleRows] = await Promise.all([
    db
      .select({ id: tasks.projectId, tenantId: tasks.tenantId, name: projects.name })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(and(visible, open))
      .groupBy(tasks.projectId, tasks.tenantId, projects.name)
      .orderBy(asc(projects.name))
      .all(),
    db
      .select({ id: users.id, name: users.name, email: users.email })
      .from(tasks)
      .innerJoin(users, eq(users.id, tasks.assigneeId))
      .where(and(visible, open))
      .groupBy(users.id, users.name, users.email)
      .all(),
  ]);
  return {
    projects: projectRows.map((r) => ({ id: r.id, tenantId: r.tenantId, name: r.name })),
    people: peopleRows
      .map((r) => ({ id: r.id, name: r.name?.trim() || r.email }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

async function decorate(
  db: DrizzleD1Database<any>,
  scope: CardScope,
  rows: ReadRow[],
  opts: { now: number; kinds?: KindRegistry },
): Promise<TaskCardRow[]> {
  if (rows.length === 0) return [];
  const kinds = opts.kinds ?? TASK_KINDS;

  const personIds = [...new Set(rows.flatMap((r) => [r.task.assigneeId, r.task.reviewerId]).filter((id): id is string => !!id))];
  const people = new Map<string, PersonRef>();
  for (let i = 0; i < personIds.length; i += READ_CHUNK) {
    const found = await db
      .select({ id: users.id, name: users.name, email: users.email, pronouns: users.pronouns })
      .from(users)
      .where(inArray(users.id, personIds.slice(i, i + READ_CHUNK)))
      .all();
    for (const p of found) people.set(p.id, { id: p.id, name: p.name ?? null, email: p.email, pronouns: (p.pronouns ?? null) as PersonRef["pronouns"] });
  }

  const volumeIds = [...new Set(rows.map((r) => r.volumeId).filter((id): id is string => !!id))];
  const codes = new Map<string, { code: string; name: string; home: string }>();
  for (let i = 0; i < volumeIds.length; i += READ_CHUNK) {
    const found = await db
      .select({ id: volumes.id, code: volumes.referenceCode, name: volumes.name, home: volumes.projectId })
      .from(volumes)
      .where(and(ofTenants(volumes.tenantId, scope.workspaces.map((w) => w.id)), inArray(volumes.id, volumeIds.slice(i, i + READ_CHUNK))))
      .all();
    for (const v of found) codes.set(v.id, { code: v.code, name: v.name, home: v.home });
  }

  // Labels: one read per kind per workspace.
  const labels = new Map<string, SubjectLabel>();
  const shared = new Set<string>();
  const groups = new Map<string, { tenantId: string; kind: string; ids: string[] }>();
  for (const r of rows) {
    const key = `${r.task.tenantId} ${r.task.kind}`;
    const g = groups.get(key) ?? { tenantId: r.task.tenantId, kind: r.task.kind, ids: [] };
    g.ids.push(r.task.subjectId);
    groups.set(key, g);
  }
  for (const g of groups.values()) {
    const contract = kindOf(g.kind, kinds);
    if (!contract?.labelSubjects) continue;
    const found = await contract.labelSubjects(db, g.tenantId, g.ids);
    for (const [id, label] of found) labels.set(`${g.tenantId} ${g.kind} ${id}`, label);
    if (!contract.sharedTasks) continue;
    const waiting = rows.filter((r) => r.task.tenantId === g.tenantId && r.task.kind === g.kind && BEFORE_SUBMISSION.has(r.task.state)).map((r) => r.task.id);
    if (waiting.length > 0) for (const id of await contract.sharedTasks(db, g.tenantId, waiting)) shared.add(id);
  }

  // The project each card links through, per workspace.
  const cardProject = new Map<string, Awaited<ReturnType<typeof loadCardProjects>>>();
  for (const w of scope.workspaces) {
    const inW = rows.filter((r) => r.task.tenantId === w.id);
    if (inW.length === 0) continue;
    const vols = [...new Set(inW.map((r) => r.volumeId).filter((id): id is string => !!id))];
    cardProject.set(w.id, await loadCardProjects(db, w.id, scope.userId, vols));
  }

  const workspaceOf = new Map(scope.workspaces.map((w) => [w.id, w]));
  return rows.map((r): TaskCardRow => {
    const t = r.task;
    const w = workspaceOf.get(t.tenantId)!;
    const contract = kindOf(t.kind, kinds);
    const label = labels.get(`${t.tenantId} ${t.kind} ${t.subjectId}`);
    let href: string | null = null;
    if (contract) {
      const pick = cardProject.get(t.tenantId);
      // With no holding project the person belongs to, the card links
      // through the volume's current home project.
      const home = r.volumeId ? (codes.get(r.volumeId)?.home ?? t.projectId) : t.projectId;
      const projectId = r.volumeId && pick ? pick(r.volumeId, t.projectId, home) : t.projectId;
      const facts: SubjectFacts = { ref: { type: t.subjectType, id: t.subjectId }, scope: "workspace", volumeDescriptionId: null, records: [], label: label?.label ?? "" };
      const path = label?.href !== undefined ? label.href : contract.card(facts, { ...t, projectId }).href;
      href = path === null ? null : w.current ? path : `${w.origin}${path}`;
    }
    const since = r.since ?? t.updatedAt;
    return {
      task: {
        id: t.id,
        tenantId: t.tenantId,
        projectId: t.projectId,
        kind: t.kind,
        subjectType: t.subjectType,
        subjectId: t.subjectId,
        state: t.state,
        assigneeId: t.assigneeId,
        reviewerId: t.reviewerId,
        reviewerPool: t.reviewerPool,
        writeId: t.writeId,
        closedAt: t.closedAt,
      },
      workspace: { id: w.id, slug: w.slug, name: w.name },
      kindLabelKey: contract?.labelKey ?? t.kind,
      record: { label: label?.label ?? null, type: label?.type ?? null, page: label?.page ?? null },
      volumeCode: r.volumeId ? (codes.get(r.volumeId)?.code ?? null) : (label?.code ?? null),
      volumeName: r.volumeId ? (codes.get(r.volumeId)?.name ?? null) : null,
      volumeId: r.volumeId,
      projectName: r.projectName,
      assignee: t.assigneeId ? (people.get(t.assigneeId) ?? null) : null,
      // Work on shared records goes to the stewards' pool at submission; the card names them before then.
      // A task in review or closed shows the review it really has.
      reviewer: t.reviewerPool || ((label?.federation || shared.has(t.id)) && BEFORE_SUBMISSION.has(t.state)) ? "pool" : t.reviewerId ? (people.get(t.reviewerId) ?? null) : null,
      daysInState: Math.max(0, Math.floor((opts.now - since) / DAY)),
      href,
      ...(label?.capture ? { capture: label.capture, adviceLine: label.advice === true } : {}),
    };
  });
}

// @version v0.12.0
