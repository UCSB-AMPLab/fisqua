/**
 * Which Tasks Open for a Person
 *
 * This module deals with one question for many tasks at once: whether
 * the page a task's card leads to opens for the person of the request.
 * A person can see a task on their work board and still be refused by
 * its page: a proposal opens only for a steward and its proposer, an
 * entry only for those its description task lets in, and a page whose
 * records are gone answers 404. A list that links its tasks asks here
 * first, and gives the ones that do not open without a link.
 *
 * `openableTasks` takes the cards (`board.server.ts`) and gives the ids
 * of those that open. It decides nothing of its own: each page's rule
 * is a test the page itself applies (`mayOpenAuthorityTask`,
 * `mayOpenProposal`, `mayOpenQueryTask`, `mayOpenPromotion`,
 * `holdsProjectRole`, `editorOpens`, `openQcViewers`,
 * `openPageChecks`), and a follow-up's page opens with its record's.
 * Only what the tests need is read here, for all the tasks of a kind
 * together, so the number of statements grows by one for every ninety
 * entries and not otherwise.
 *
 * A follow-up names a record of an area the person may not work in, so
 * where its page refuses them the name is kept from them with the link:
 * `hideFollowUps` does that to a list of cards, whichever workspaces
 * they are of, and `dropHiddenFollowUps` takes such tasks out of what a
 * person is asked to review. `hideHeadings` does the first for the
 * headings of an index, for someone who may neither open nor take them,
 * and `hideRefused` does both. `unlinkRefused` leaves the names, and takes
 * the link of any card whose page refuses them, in its own workspace.
 *
 * The cards `openableTasks` judges are of the request workspace; one of
 * another workspace does not open. A person confined to the tasks
 * they hold (`isConfinedVolunteer`) is given none, since the pages that
 * ask refuse them, and so is anyone in a workspace without the work
 * system. A card whose address names no volume, because its volume is
 * gone, does not open either.
 *
 * @version v0.12.0
 */
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { grantContext, tenantContext, userContext, type Tenant, type User } from "../../context";
import { entities, entries, headingTasks, places, projects, projectVolumes, proposalTasks, queryTasks, tasks, volumes, type TaskRow } from "../../db/schema";
import { actingUserOn } from "../acting-user.server";
import { openPageChecks, openQcViewers } from "../capture/viewer.server";
import { didDescription, editorOpens } from "../entry-editor-access.server";
import { heldWorkflowRoles } from "../people";
import { holdsProjectRole, subjectAccess } from "../permissions.server";
import { activeProjectMemberships } from "../projects.server";
import { mayOpenPromotion, mayReviewPromotion } from "../promote/page.server";
import { mayOpenQueryTask } from "../queries/page.server";
import type { HistoryRecordType } from "../record-history";
import { loadRecordReaders } from "../record-readers.server";
import { areaOf, recordScope, RECORDS } from "../record-threads.server";
import { canWorkInArea } from "../user-access.server";
import { hasCapability, withFederationCapabilities } from "../tenant";
import { PROJECT_ROLES } from "../validation/enums";
import { isConfinedVolunteer } from "../volunteer.server";
import { loadTaskActor } from "./actor.server";
import { deletedAmong, isClosedTask, mayOpenAuthorityTask, opensToTake } from "./authority-task-page.server";
import type { TaskCardRow } from "./cards";
import { ofTenant, ofWorkspaceOrShared } from "./by-id";
import type { TaskActor } from "./contract";
import { DUPLICATE_PAIR_KIND, pairIds, SPLIT_KIND } from "./kinds/duplicate.server";
import { HEADING_KIND } from "./kinds/heading.server";
import { loadTaskReader } from "./readers.server";
import { isFollowUpKind } from "./kinds/follow-up.server";
import { parseStoredProposal, PROPOSAL_KIND } from "./kinds/proposal.server";
import { isQueryTaskKind, parseStoredPayload } from "./kinds/query.server";
import { ownProposalEntries } from "./member-proposal.server";
import { mayOpenProposal } from "./proposal-page.server";
import { memberForTaskSql } from "./subject-holders.server";
import { currentTasksFor } from "./subject-task.server";
import { CAPTURE_QC_KIND, DESCRIPTION_KIND, OPEN_TASK_STATES, PAGE_CHECK_KIND, PROMOTION_KIND, SEGMENTATION_KIND } from "./types";

type Db = DrizzleD1Database<any>;
type Ctx = { get: (key: any) => any };
interface Reader {
  db: Db;
  tenant: Tenant;
  user: User;
  actor: TaskActor;
}

/** True on a row whose `column` is one of `ids`, which are bound together as one value. */
const among = (column: SQLiteColumn, ids: readonly string[]): SQL => sql`${column} IN (SELECT value FROM json_each(${JSON.stringify([...new Set(ids)])}))`;

/** The authority tasks that open: a pair and a split need their records (a closed pair opens with one deleted), a proposal a stored payload its page can read, and a heading its row. */
async function openAuthorityTasks({ db, tenant, user, actor }: Reader, given: readonly TaskRow[]): Promise<TaskRow[]> {
  if (!hasCapability(tenant, "authorities")) return [];
  const allowed = given.filter((t) => (mayOpenAuthorityTask(user, actor, false, t) || opensToTake(tenant, actor, t)) && (t.kind !== PROPOSAL_KIND || mayOpenProposal(actor, t)));
  const recordsOf = (t: TaskRow): readonly string[] => (t.kind === SPLIT_KIND ? [t.subjectId] : (pairIds(t.subjectId) ?? []));
  const isPlace = (t: TaskRow) => t.subjectType === "place" || t.subjectType === "place-pair";
  const onRecords = allowed.filter((t) => t.kind !== PROPOSAL_KIND && t.kind !== HEADING_KIND);
  const found = new Set<string>();
  const deleted = new Set<string>();
  for (const [table, place] of [[entities, false], [places, true]] as const) {
    const ids = onRecords.filter((t) => isPlace(t) === place).flatMap(recordsOf);
    if (ids.length === 0) continue;
    const rows = await db.select({ id: table.id }).from(table).where(and(ofWorkspaceOrShared(table, tenant), among(table.id, ids))).all();
    for (const r of rows) found.add(r.id);
    // The page of a closed pair opens with a record deleted since.
    const closed = onRecords.filter((t) => isPlace(t) === place && t.kind === DUPLICATE_PAIR_KIND && isClosedTask(t));
    for (const id of await deletedAmong(db, place ? "place" : "entity", [...new Set(closed.flatMap(recordsOf))].filter((id) => !found.has(id)))) deleted.add(id);
  }
  const proposed = allowed.filter((t) => t.kind === PROPOSAL_KIND).map((t) => t.id);
  if (proposed.length > 0) {
    const rows = await db.select({ id: proposalTasks.taskId, payload: proposalTasks.payload }).from(proposalTasks).where(and(ofTenant(proposalTasks.tenantId, tenant.id), among(proposalTasks.taskId, proposed))).all();
    for (const r of rows) if (parseStoredProposal(r.payload) !== null) found.add(r.id);
  }
  const headings = allowed.filter((t) => t.kind === HEADING_KIND).map((t) => t.id);
  if (headings.length > 0) {
    const rows = await db.select({ id: headingTasks.taskId }).from(headingTasks).where(and(ofTenant(headingTasks.tenantId, tenant.id), among(headingTasks.taskId, headings))).all();
    for (const r of rows) found.add(r.id);
  }
  return allowed.filter((t) => {
    if (t.kind === PROPOSAL_KIND || t.kind === HEADING_KIND) return found.has(t.id);
    const ids = recordsOf(t);
    return ids.length > 0 && ids.every((id) => found.has(id) || (deleted.has(id) && t.kind === DUPLICATE_PAIR_KIND && isClosedTask(t)));
  });
}

/** The follow-ups that open: those on a record whose page the person opens. */
async function openFollowUps({ db, tenant, user }: Reader, given: readonly TaskRow[]): Promise<TaskRow[]> {
  const found = new Set<string>();
  for (const type of ["description", "repository", "entity", "place"] as const) {
    const area = areaOf(type);
    const ids = given.filter((t) => t.subjectType === type).map((t) => t.subjectId);
    if (ids.length === 0 || !canWorkInArea(user, area) || (area === "authorities" && !hasCapability(tenant, "authorities"))) continue;
    const { table } = RECORDS[type];
    const rows = await db.select({ id: table.id }).from(table).where(and(recordScope(tenant, type), among(table.id, ids))).all();
    for (const r of rows) found.add(r.id);
  }
  return given.filter((t) => found.has(t.subjectId));
}

/** The queries that open: those whose stored payload their page can read. */
async function openQueries({ db, tenant, user }: Reader, given: readonly TaskRow[]): Promise<TaskRow[]> {
  const allowed = given.filter((t) => mayOpenQueryTask(user.id, false, t));
  if (allowed.length === 0) return [];
  const rows = await db
    .select({ id: queryTasks.taskId, queryKind: queryTasks.queryKind, payload: queryTasks.payload })
    .from(queryTasks)
    .where(and(ofTenant(queryTasks.tenantId, tenant.id), among(queryTasks.taskId, allowed.map((t) => t.id))))
    .all();
  const readable = new Set(rows.filter((r) => parseStoredPayload(r) !== null).map((r) => r.id));
  return allowed.filter((t) => readable.has(t.id));
}

/** The description creation tasks that open. */
async function openPromotions({ db, tenant, user, actor }: Reader, given: readonly TaskRow[]): Promise<TaskRow[]> {
  if (given.length === 0) return [];
  const rows = await db.select({ id: tasks.id }).from(tasks).where(and(ofTenant(tasks.tenantId, tenant.id), among(tasks.id, given.map((t) => t.id)), memberForTaskSql(user.id))).all();
  const member = new Set(rows.map((r) => r.id));
  return given.filter((t) => mayOpenPromotion(actor, t, mayReviewPromotion(actor, t, member.has(t.id))));
}

/** The volumes and entries whose viewer or editor opens, through the project each card's address names. */
async function openInProjects({ db, tenant, user, actor }: Reader, given: readonly TaskRow[], projectOf: (t: TaskRow) => string | null): Promise<TaskRow[]> {
  if (given.length === 0) return [];
  const entryIds = given.filter((t) => t.kind === DESCRIPTION_KIND).map((t) => t.subjectId);
  const volumeOf = new Map(given.filter((t) => t.kind === SEGMENTATION_KIND).map((t) => [t.id, t.subjectId]));
  if (entryIds.length > 0) {
    const rows = await db.select({ id: entries.id, volumeId: entries.volumeId }).from(entries).where(and(ofTenant(entries.tenantId, tenant.id), among(entries.id, entryIds))).all();
    const byEntry = new Map(rows.map((r) => [r.id, r.volumeId]));
    for (const t of given) if (t.kind === DESCRIPTION_KIND && byEntry.has(t.subjectId)) volumeOf.set(t.id, byEntry.get(t.subjectId)!);
  }
  const held = await db
    .select({ volumeId: projectVolumes.volumeId, projectId: projectVolumes.projectId })
    .from(projectVolumes)
    .innerJoin(volumes, and(eq(volumes.id, projectVolumes.volumeId), eq(volumes.tenantId, tenant.id)))
    .innerJoin(projects, and(eq(projects.id, projectVolumes.projectId), eq(projects.tenantId, tenant.id)))
    .where(and(ofTenant(projectVolumes.tenantId, tenant.id), among(projectVolumes.volumeId, [...volumeOf.values()])))
    .all();
  const memberships = await activeProjectMemberships(db, tenant, user.id);
  const holdersOf = (t: TaskRow) => held.filter((h) => h.volumeId === volumeOf.get(t.id)).map((h) => h.projectId);
  const inProject = given.filter((t) => {
    const projectId = projectOf(t);
    return projectId !== null && holdersOf(t).includes(projectId) && holdsProjectRole(memberships.filter((m) => m.projectId === projectId), PROJECT_ROLES, user.isAdmin);
  });

  // The viewer asks no more; the editor asks what the entry's own task lets the person do.
  const described = inProject.filter((t) => t.kind === DESCRIPTION_KIND).map((t) => t.subjectId);
  if (described.length === 0) return inProject;
  const current = await currentTasksFor(db, tenant.id, DESCRIPTION_KIND, "entry", described);
  const proposed = tenant.authoritiesEnabled && !actor.noStanding ? await ownProposalEntries(db, tenant, user, described) : new Set<string>();
  return inProject.filter((t) => {
    if (t.kind !== DESCRIPTION_KIND || proposed.has(t.subjectId)) return true;
    const holders = holdersOf(t);
    const isLead = heldWorkflowRoles(memberships.filter((m) => holders.includes(m.projectId)), user.standing).includes("lead");
    const latest = current.get(t.subjectId);
    const open = latest && (OPEN_TASK_STATES as readonly string[]).includes(latest.state) ? latest : null;
    return editorOpens({
      isAdmin: user.isAdmin,
      isLead,
      isDoer: open !== null && open.assigneeId === user.id,
      didIt: open === null && didDescription(latest, user.id),
      accessLevel: subjectAccess(tenant, user, actor, open, isLead),
    });
  });
}

/** The ids of the tasks whose pages open for the person of the request (module header). */
export async function openableTasks(db: Db, context: Ctx, cards: ReadonlyArray<{ task: Pick<TaskRow, "id">; href: string | null }>): Promise<Set<string>> {
  const out = new Set<string>();
  const linked = new Map(cards.flatMap((c) => (c.href === null ? [] : [[c.task.id, new URL(c.href, "https://here.invalid").pathname] as const])));
  if (linked.size === 0) return out;
  const user: User = context.get(userContext);
  const own: Tenant = context.get(tenantContext);
  if (!hasCapability(own, "work_system") || (await isConfinedVolunteer(db, context))) return out;
  const tenant = await withFederationCapabilities(db, own);
  const rows = await db.select().from(tasks).where(and(ofTenant(tasks.tenantId, tenant.id), among(tasks.id, [...linked.keys()]))).all();
  const reader: Reader = { db, tenant, user, actor: await loadTaskActor(db, tenant, user, { projectIds: rows.map((t) => t.projectId) }) };
  const of = (...kinds: string[]) => rows.filter((t) => kinds.includes(t.kind));

  const open = [
    ...(await openAuthorityTasks(reader, of(DUPLICATE_PAIR_KIND, SPLIT_KIND, PROPOSAL_KIND, HEADING_KIND))),
    ...(await openQueries(reader, rows.filter((t) => isQueryTaskKind(t.kind)))),
    ...(await openFollowUps(reader, rows.filter((t) => isFollowUpKind(t.kind)))),
    ...(await openPromotions(reader, of(PROMOTION_KIND))),
    ...(await openInProjects(reader, of(SEGMENTATION_KIND, DESCRIPTION_KIND), (t) => /^\/projects\/([^/]+)\//.exec(linked.get(t.id)!)?.[1] ?? null)),
  ];
  for (const t of open) out.add(t.id);

  // A capture task's address names its pipeline volume.
  if (hasCapability(tenant, "digitization")) {
    const volumeOf = (t: TaskRow) => {
      const found = /^\/admin\/capture\/qc\/([^/]+)$/.exec(linked.get(t.id)!);
      return found ? decodeURIComponent(found[1]) : null;
    };
    const reviews = of(CAPTURE_QC_KIND).flatMap((t) => {
      const volumeId = volumeOf(t);
      return volumeId === null ? [] : [{ id: t.id, volumeId }];
    });
    if (reviews.length > 0) {
      const opens = await openQcViewers(db, tenant, user, reviews.map((g) => g.volumeId));
      for (const g of reviews) if (opens.has(g.volumeId)) out.add(g.id);
    }
    // A page check's address names the check too, the subject of its task.
    const checks = of(PAGE_CHECK_KIND).filter((t) => volumeOf(t) !== null);
    if (checks.length > 0) {
      const opens = await openPageChecks(db, tenant, user, checks.map((t) => t.subjectId));
      for (const t of checks) if (opens.has(t.subjectId)) out.add(t.id);
    }
  }
  return out;
}

/** The card with neither its record's name nor a link. */
export const withoutRecord = (card: TaskCardRow): TaskCardRow => ({ ...card, href: null, record: { label: null, type: null, page: null, hidden: true } });

/**
 * The cards, with those of the follow-ups whose page refuses the person
 * given `withoutRecord`. A card of another workspace is judged by the
 * person's stored rows there (`loadRecordReaders`), and by whether that
 * workspace still sees the record, which its label tells.
 */
export async function hideFollowUps(db: Db, context: Ctx, cards: readonly TaskCardRow[]): Promise<TaskCardRow[]> {
  const given = cards.filter((c) => isFollowUpKind(c.task.kind));
  if (given.length === 0) return [...cards];
  const userId = (context.get(userContext) as User).id;
  const here = (context.get(tenantContext) as Tenant).id;
  const open = await openableTasks(db, context, given);
  const elsewhere = given.filter((c) => c.task.tenantId !== here);
  const opens = await loadRecordReaders(db, [userId], elsewhere.map((c) => c.task.tenantId));
  for (const c of elsewhere) {
    if (c.record.label !== null && opens(userId, c.task.tenantId, areaOf(c.task.subjectType as HistoryRecordType))) open.add(c.task.id);
  }
  return cards.map((c) => (isFollowUpKind(c.task.kind) && !open.has(c.task.id) ? withoutRecord(c) : c));
}

/**
 * The cards, with the headings whose page refuses the person given
 * without their name and the code they cite. A card of another workspace
 * is judged as a request of theirs there would be (`loadTaskReader`).
 */
export async function hideHeadings(db: Db, context: Ctx, cards: readonly TaskCardRow[]): Promise<TaskCardRow[]> {
  const given = cards.filter((c) => c.task.kind === HEADING_KIND);
  if (given.length === 0) return [...cards];
  const userId = (context.get(userContext) as User).id;
  const here = (context.get(tenantContext) as Tenant).id;
  const open = await openableTasks(db, context, given.filter((c) => c.task.tenantId === here));
  for (const tenantId of new Set(given.map((c) => c.task.tenantId))) {
    if (tenantId === here) continue;
    const reader = await loadTaskReader(db, userId, tenantId);
    const ids = given.filter((c) => c.task.tenantId === tenantId).map((c) => c.task.id);
    for (const t of await db.select().from(tasks).where(and(ofTenant(tasks.tenantId, tenantId), among(tasks.id, ids))).all()) {
      if ((await reader.opens(t)) || (await reader.opensToTake(t))) open.add(t.id);
    }
  }
  return cards.map((c) => (c.task.kind === HEADING_KIND && !open.has(c.task.id) ? { ...withoutRecord(c), volumeCode: null } : c));
}

/** The cards, with what the page of a follow-up or of a heading refuses the person left out (`hideFollowUps`, `hideHeadings`). */
export const hideRefused = async (db: Db, context: Ctx, cards: readonly TaskCardRow[]): Promise<TaskCardRow[]> => hideHeadings(db, context, await hideFollowUps(db, context, cards));

/**
 * The cards, with those whose page refuses the person given without a
 * link. A card of another workspace is judged as a request of theirs
 * there would be (`actingUserOn`), whoever does or reviews its task.
 */
export async function unlinkRefused(db: Db, context: Ctx, cards: readonly TaskCardRow[]): Promise<TaskCardRow[]> {
  const here = (context.get(tenantContext) as Tenant).id;
  const userId = (context.get(userContext) as User).id;
  const linked = cards.filter((c) => c.href !== null);
  const open = await openableTasks(db, context, linked.filter((c) => c.task.tenantId === here));
  const elsewhere = linked.filter((c) => c.task.tenantId !== here);
  for (const tenantId of new Set(elsewhere.map((c) => c.task.tenantId))) {
    const acting = await actingUserOn(db, userId, tenantId);
    if (!acting) continue;
    const there = new Map<unknown, unknown>([[userContext, acting.user], [tenantContext, acting.tenant], [grantContext, acting.grant]]);
    for (const id of await openableTasks(db, { get: (key) => there.get(key) }, elsewhere.filter((c) => c.task.tenantId === tenantId))) open.add(id);
  }
  return cards.map((c) => (open.has(c.task.id) ? c : { ...c, href: null }));
}

/** The tasks of the request workspace, without the follow-ups whose page refuses the person. */
export async function dropHiddenFollowUps(db: Db, context: Ctx, rows: readonly TaskRow[]): Promise<TaskRow[]> {
  const open = await openableTasks(db, context, rows.filter((t) => isFollowUpKind(t.kind)).map((t) => ({ task: t, href: `/tareas/${t.id}` })));
  return rows.filter((t) => !isFollowUpKind(t.kind) || open.has(t.id));
}

// @version v0.12.0
