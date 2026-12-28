/**
 * Task envelope — a project's backlog: filing tasks and giving them out
 *
 * This module deals with what a project's Pendientes page and its
 * new-task dialog do. Whoever may assign the project's work (`mayAssign`:
 * its Lead, a workspace admin, the cataloguing area's admin) files tasks
 * and gives backlog tasks to people; every task is filed and every task
 * given through the envelope, one batch each.
 *
 *   - `fileForSubjects` files one task of a kind per subject chosen: the
 *     volume, for segmentation; each entry chosen of one volume, for
 *     description, through the envelope's `fileTasks`, which reads the
 *     whole part in a few statements and writes it in one batch. With a
 *     person chosen it files the tasks assigned to them, each with the
 *     activity row the screens show; without, it files them into the
 *     backlog. A reviewer can be named either way. A subject that
 *     already has an open task, or that is not in a state the kind's
 *     work starts from, is skipped and counted; a refusal that applies
 *     to all of them (a volunteer given a kind they may not do, for
 *     instance) files nothing.
 *   - With `prepare`, the entries of an approved volume that are not
 *     yet in description are made describable first
 *     (`promoteVolumeToDescription`, which refuses while any entry of
 *     the volume has an open description task), with its activity row.
 *     When preparing is refused, the entries it would have prepared are
 *     skipped like any other not startable.
 *   - `assignBacklog` gives each backlog task chosen to one person,
 *     optionally naming a reviewer, by the write the page read it at.
 *     A task taken or changed since is skipped and counted. A task of
 *     any other registered kind (a query, a possible duplicate, a split)
 *     in the backlog is given out the same way,
 *     without the cataloguing screens' activity row, by whoever may
 *     assign its area's work (`mayAssignSome` opens the page to the
 *     records and authorities admins too); one the person may not
 *     assign is skipped and counted.
 *   - `takeFromBacklog` gives one backlog task to the person asking,
 *     for a member who may take work (anyone but a volunteer), a query
 *     among them.
 *   - `projectPeople` lists who can be given the work (members of the
 *     project with a standing in the workspace) and who can be named its
 *     reviewer (members with the Reviewer standing, and the project's
 *     Leads); the two actions accept no one else, and each batch that
 *     gives work asks again that the people named are members
 *     (`person_access_changed`).
 *   - `filePromotionTask` files one description creation task over up
 *     to 200 entries chosen of one volume, given to a person or left in
 *     the backlog, with no reviewer named.
 *   - `dialogVolumes` and `dialogEntries` read what the dialog offers:
 *     the project's volumes, with their status, whether a segmentation
 *     task is open on each and how many entries are ready for
 *     description creation; and one volume's entries, with whether each
 *     is in description yet, whether it has an open description task,
 *     whether it is ready for description creation and whether an open
 *     description creation task covers it.
 *
 * At most `MAX_SUBJECTS_PER_REQUEST` (fifty) subjects or tasks are
 * handled in one request; the dialog and the assign panel send a longer
 * selection in parts.
 *
 * @version v0.12.0
 */

import type { BatchItem } from "drizzle-orm/batch";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Tenant } from "../../context";
import { activityLog, entries, projectMembers, taskRecords, tasks, users, volumes } from "../../db/schema";
import { promoteVolumeToDescription } from "../description.server";
import { volumeInProjectSql } from "../project-volumes.server";
import { loadEffectiveStandings } from "../standings";
import { logActivity } from "../workflow.server";
import { activityRow } from "./assign.server";
import type { TaskActor } from "./contract";
import { assignTask, composeInsertWhere, fileTask, fileTasks, FILE_TASKS_MAX, type EnvelopeContext, type TaskRefusal } from "./envelope.server";
import { MAX_BATCH_SIZE } from "../promote/promote.server";
import { mayAssign, standingReviews } from "./policy";
import { REQUEST_PART } from "./cards";
import { composeMembersHeld } from "./subject-holders.server";
import { openTasksFor } from "./subject-task.server";
import { DESCRIPTION_KIND, OPEN_TASK_STATES, PROMOTION_KIND, SEGMENTATION_KIND, type Standing } from "./types";
import { kindOf } from "./registry.server";

/** The kinds whose tasks the cataloguing screens record in the activity log. */
const isCataloguingKind = (kind: string) => kind === SEGMENTATION_KIND || kind === DESCRIPTION_KIND;

/** Whether the person may assign some of the project's work: its cataloguing, or the records or authorities queries in it. */
export function mayAssignSome(actor: TaskActor, projectId: string): boolean {
  return (["cataloguing", "records", "authorities"] as const).some((module) => mayAssign(actor, { projectId, module }));
}

/** At most this many subjects are filed, or tasks given, in one request. */
export const MAX_SUBJECTS_PER_REQUEST = Math.min(FILE_TASKS_MAX, REQUEST_PART);
const READ_CHUNK = 90;

type Kind = typeof SEGMENTATION_KIND | typeof DESCRIPTION_KIND;
type Ctx = EnvelopeContext & { actor: TaskActor };

export type BacklogRefusal = TaskRefusal | "no_standing" | "not_member" | "not_reviewer" | "too_many";

export interface ProjectPerson {
  id: string;
  name: string | null;
  email: string;
  pronouns: "she" | "he" | "they" | null;
  standing: Standing | null;
  lead: boolean;
}

/**
 * Who can be given the project's work, and who can be named its
 * reviewer: its Reviewers and Leads, of those whose standing lets them
 * review (`standingReviews`). A kind whose work not everyone can open
 * narrows both further (`mayDo`).
 */
export async function projectPeople(
  db: DrizzleD1Database<any>,
  tenant: Tenant,
  projectId: string,
): Promise<{ assignees: ProjectPerson[]; reviewers: ProjectPerson[] }> {
  const rows = await db
    .select({ id: users.id, name: users.name, email: users.email, pronouns: users.pronouns, role: projectMembers.role })
    .from(projectMembers)
    .innerJoin(users, eq(users.id, projectMembers.userId))
    .where(eq(projectMembers.projectId, projectId))
    .all();
  const standings = await loadEffectiveStandings(db, tenant, rows.map((r) => r.id));
  const byId = new Map<string, ProjectPerson>();
  for (const r of rows) {
    const held = byId.get(r.id);
    const person: ProjectPerson = held ?? {
      id: r.id,
      name: r.name ?? null,
      email: r.email,
      pronouns: (r.pronouns ?? null) as ProjectPerson["pronouns"],
      standing: standings.get(r.id) ?? null,
      lead: false,
    };
    if (r.role === "lead") person.lead = true;
    byId.set(r.id, person);
  }
  const people = [...byId.values()].sort((a, b) => (a.name ?? a.email).localeCompare(b.name ?? b.email));
  return {
    assignees: people.filter((p) => p.standing !== null),
    reviewers: people.filter((p) => (p.standing === "reviewer" || p.lead) && standingReviews(tenant, p.standing)),
  };
}

/** The project's volumes, as the dialog offers them. */
export async function dialogVolumes(db: DrizzleD1Database<any>, tenantId: string, projectId: string) {
  return db
    .select({
      id: volumes.id,
      name: volumes.name,
      referenceCode: volumes.referenceCode,
      status: volumes.status,
      openSegmentation: sql<number>`EXISTS (SELECT 1 FROM tasks t WHERE t.tenant_id = ${tenantId} AND t.kind = ${SEGMENTATION_KIND} AND t.subject_type = 'volume' AND t.subject_id = "volumes"."id" AND t.state IN ('backlog', 'assigned', 'in_progress', 'in_review', 'sent_back'))`,
      approvedEntries: sql<number>`(SELECT count(*) FROM entries e WHERE e.tenant_id = ${tenantId} AND e.volume_id = "volumes"."id" AND e.type = 'item' AND e.description_status = 'approved' AND e.promoted_description_id IS NULL)`,
    })
    .from(volumes)
    .where(and(eq(volumes.tenantId, tenantId), volumeInProjectSql(projectId)))
    .orderBy(asc(volumes.referenceCode))
    .all()
    .then((rows) => rows.map((r) => ({ ...r, openSegmentation: Number(r.openSegmentation) === 1, approvedEntries: Number(r.approvedEntries) })));
}

/** One volume's entries, as the dialog offers them for description. */
export async function dialogEntries(db: DrizzleD1Database<any>, tenantId: string, projectId: string, volumeId: string) {
  const held = await db
    .select({ id: volumes.id })
    .from(volumes)
    .where(and(eq(volumes.id, volumeId), eq(volumes.tenantId, tenantId), volumeInProjectSql(projectId)))
    .get();
  if (!held) return null;
  const rows = await db
    .select({
      id: entries.id,
      position: entries.position,
      startPage: entries.startPage,
      type: entries.type,
      title: entries.title,
      status: entries.descriptionStatus,
      promotedDescriptionId: entries.promotedDescriptionId,
    })
    .from(entries)
    .where(and(eq(entries.volumeId, volumeId), eq(entries.tenantId, tenantId)))
    .orderBy(asc(entries.startPage), asc(entries.position))
    .all();
  const open = await openTasksFor(db, tenantId, DESCRIPTION_KIND, "entry", rows.map((r) => r.id));
  const inCreation = await entriesInOpenPromotion(db, tenantId, volumeId);
  return rows.map((r) => ({
    id: r.id,
    startPage: r.startPage,
    type: r.type ?? null,
    title: r.title ?? null,
    prepared: r.status !== null,
    openTask: open.has(r.id),
    // Ready for description creation: an approved item without a description.
    approved: r.type === "item" && r.status === "approved" && r.promotedDescriptionId === null,
    openCreation: inCreation.has(r.id),
  }));
}

/** The entries of a volume an open description creation task covers. */
async function entriesInOpenPromotion(db: DrizzleD1Database<any>, tenantId: string, volumeId: string): Promise<Set<string>> {
  const rows = await db
    .select({ id: taskRecords.recordId })
    .from(taskRecords)
    .innerJoin(tasks, eq(tasks.id, taskRecords.taskId))
    .where(
      and(
        eq(tasks.tenantId, tenantId),
        eq(tasks.kind, PROMOTION_KIND),
        eq(tasks.subjectType, "volume"),
        eq(tasks.subjectId, volumeId),
        inArray(tasks.state, [...OPEN_TASK_STATES]),
        eq(taskRecords.recordType, "entry"),
      ),
    )
    .all();
  return new Set(rows.map((r) => r.id));
}

async function checkPeople(
  c: Ctx,
  projectId: string,
  people: { assigneeId: string | null; reviewerId: string | null },
): Promise<{ ok: true; assignee: { userId: string; standing: Standing } | null } | { ok: false; reason: BacklogRefusal }> {
  const { assignees, reviewers } = await projectPeople(c.db, c.tenant, projectId);
  let assignee: { userId: string; standing: Standing } | null = null;
  if (people.assigneeId !== null) {
    const p = assignees.find((x) => x.id === people.assigneeId);
    if (!p) return { ok: false, reason: (await isMember(c, projectId, people.assigneeId)) ? "no_standing" : "not_member" };
    assignee = { userId: p.id, standing: p.standing! };
  }
  if (people.reviewerId !== null && !reviewers.some((x) => x.id === people.reviewerId)) {
    return { ok: false, reason: (await isMember(c, projectId, people.reviewerId)) ? "not_reviewer" : "not_member" };
  }
  return { ok: true, assignee };
}

async function isMember(c: Ctx, projectId: string, userId: string): Promise<boolean> {
  const row = await c.db
    .select({ id: projectMembers.id })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, userId)))
    .get();
  return row !== undefined;
}

export type FileOutcome =
  | { ok: true; filed: number; skipped: number; prepared: boolean }
  | { ok: false; reason: BacklogRefusal; filed: number; skipped: number };

/** Files one task per subject chosen (module header). */
export async function fileForSubjects(
  c: Ctx,
  input: { kind: Kind; projectId: string; volumeId: string; entryIds: readonly string[]; assigneeId: string | null; reviewerId: string | null; prepare: boolean },
): Promise<FileOutcome> {
  const none = { filed: 0, skipped: 0 };
  if (!mayAssign(c.actor, { projectId: input.projectId, module: "cataloguing" })) return { ok: false, reason: "not_allowed", ...none };
  const volume = await c.db
    .select({ id: volumes.id, status: volumes.status })
    .from(volumes)
    .where(and(eq(volumes.id, input.volumeId), eq(volumes.tenantId, c.tenant.id), volumeInProjectSql(input.projectId)))
    .get();
  if (!volume) return { ok: false, reason: "subject_not_found", ...none };

  let subjects: string[];
  let unprepared = new Set<string>();
  if (input.kind === SEGMENTATION_KIND) {
    subjects = [volume.id];
  } else {
    const wanted = [...new Set(input.entryIds)];
    if (wanted.length === 0) return { ok: false, reason: "subject_not_found", ...none };
    if (wanted.length > MAX_SUBJECTS_PER_REQUEST) return { ok: false, reason: "too_many", ...none };
    const found = await c.db
      .select({ id: entries.id, status: entries.descriptionStatus })
      .from(entries)
      .where(and(eq(entries.volumeId, volume.id), eq(entries.tenantId, c.tenant.id), inArray(entries.id, wanted)))
      .all();
    if (found.length !== wanted.length) return { ok: false, reason: "subject_not_found", ...none };
    subjects = wanted;
    unprepared = new Set(found.filter((e) => e.status === null).map((e) => e.id));
  }

  let assignee: { userId: string; standing: Standing } | null = null;
  if (input.assigneeId !== null || input.reviewerId !== null) {
    const people = await checkPeople(c, input.projectId, input);
    if (!people.ok) return { ok: false, reason: people.reason, ...none };
    assignee = people.assignee;
  }

  let prepared = false;
  if (input.prepare && unprepared.size > 0 && volume.status === "approved") {
    try {
      await promoteVolumeToDescription(c.db, volume.id);
      await logActivity(c.db, c.actor.userId, "description_status_changed", {
        projectId: input.projectId,
        volumeId: volume.id,
        detail: JSON.stringify({ action: "promote_to_description" }),
      });
      prepared = true;
    } catch (e) {
      // Refused while an entry of the volume has an open task: the
      // entries it would have prepared are skipped below.
      if (!(e instanceof Response)) throw e;
    }
  }

  const subjectType = input.kind === SEGMENTATION_KIND ? "volume" : "entry";
  const roleKey = input.kind === SEGMENTATION_KIND ? "cataloguerId" : "describerId";
  const out = await fileTasks(c, {
    kind: input.kind,
    projectId: input.projectId,
    subjects: subjects.map((id) => ({ type: subjectType, id })),
    origin: { kind: "person" },
    assignTo: assignee ?? undefined,
    reviewerId: input.reviewerId ?? undefined,
    alsoFor: (ref, filed) => {
      const also: BatchItem<"sqlite">[] = composeMembersHeld(c.db, c.tenant.id, { projectId: input.projectId }, [input.assigneeId, input.reviewerId]);
      if (!assignee) return also;
      // The activity row the screens show, written with each task given.
      const given = { [roleKey]: assignee.userId, reviewerId: input.reviewerId };
      also.push(
        composeInsertWhere(
          c.db,
          activityLog,
          {
            id: crypto.randomUUID(),
            tenantId: c.tenant.id,
            userId: c.actor.userId,
            event: input.kind === SEGMENTATION_KIND ? "assignment_changed" : "description_assignment_changed",
            projectId: input.projectId,
            volumeId: volume.id,
            detail: JSON.stringify(input.kind === SEGMENTATION_KIND ? given : { entryId: ref.id, ...given }),
            createdAt: c.now,
          },
          filed,
        ),
      );
      return also;
    },
  });
  if (!out.ok) return { ok: false, reason: out.reason, ...none };
  return { ok: true, filed: out.filed.length, skipped: out.skipped.length, prepared };
}

/**
 * Files one description creation task over the entries chosen of one
 * volume of the project (at most `MAX_BATCH_SIZE`), given to the person
 * chosen or left in the backlog. No reviewer is named: records admins
 * and workspace admins review it. A set with an entry that is not an
 * approved item without a description, or that another open task of the
 * kind covers, files nothing (`subject_state`).
 */
export async function filePromotionTask(
  c: Ctx,
  input: { projectId: string; volumeId: string; entryIds: readonly string[]; assigneeId: string | null },
): Promise<FileOutcome> {
  const none = { filed: 0, skipped: 0 };
  if (!mayAssign(c.actor, { projectId: input.projectId, module: "cataloguing" })) return { ok: false, reason: "not_allowed", ...none };
  const volume = await c.db
    .select({ id: volumes.id })
    .from(volumes)
    .where(and(eq(volumes.id, input.volumeId), eq(volumes.tenantId, c.tenant.id), volumeInProjectSql(input.projectId)))
    .get();
  if (!volume) return { ok: false, reason: "subject_not_found", ...none };
  const wanted = [...new Set(input.entryIds)];
  if (wanted.length === 0) return { ok: false, reason: "subject_not_found", ...none };
  if (wanted.length > MAX_BATCH_SIZE) return { ok: false, reason: "too_many", ...none };
  let assignee: { userId: string; standing: Standing } | null = null;
  if (input.assigneeId !== null) {
    const people = await checkPeople(c, input.projectId, { assigneeId: input.assigneeId, reviewerId: null });
    if (!people.ok) return { ok: false, reason: people.reason, ...none };
    assignee = people.assignee;
  }
  const out = await fileTask(c, {
    kind: PROMOTION_KIND,
    projectId: input.projectId,
    subject: { type: "volume", id: volume.id },
    origin: { kind: "person" },
    assignTo: assignee ?? undefined,
    payload: { entryIds: wanted },
    also: composeMembersHeld(c.db, c.tenant.id, { projectId: input.projectId }, [input.assigneeId]),
  });
  if (!out.ok) return { ok: false, reason: out.reason, ...none };
  return { ok: true, filed: 1, skipped: 0, prepared: false };
}

export type AssignBacklogOutcome =
  | { ok: true; assigned: number; skipped: number }
  | { ok: false; reason: BacklogRefusal; assigned: number; skipped: number };

/** Gives each backlog task chosen to one person (module header). */
export async function assignBacklog(
  c: Ctx,
  input: { projectId: string; taskIds: readonly string[]; assigneeId: string; reviewerId: string | null },
): Promise<AssignBacklogOutcome> {
  const none = { assigned: 0, skipped: 0 };
  if (!mayAssignSome(c.actor, input.projectId)) return { ok: false, reason: "not_allowed", ...none };
  const ids = [...new Set(input.taskIds)];
  if (ids.length > MAX_SUBJECTS_PER_REQUEST) return { ok: false, reason: "too_many", ...none };
  const people = await checkPeople(c, input.projectId, input);
  if (!people.ok) return { ok: false, reason: people.reason, ...none };
  const rows: (typeof tasks.$inferSelect)[] = [];
  for (let i = 0; i < ids.length; i += READ_CHUNK) {
    rows.push(
      ...(await c.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.tenantId, c.tenant.id), eq(tasks.projectId, input.projectId), inArray(tasks.id, ids.slice(i, i + READ_CHUNK))))
        .all()),
    );
  }
  let assigned = 0;
  let skipped = ids.length - rows.length;
  for (const t of rows) {
    // Only the cataloguing kinds have an activity row of the cataloguing screens; another kind's area admin may assign it.
    const query = !isCataloguingKind(t.kind);
    if (t.state !== "backlog" || !kindOf(t.kind)) {
      skipped += 1;
      continue;
    }
    const roleKey = t.kind === SEGMENTATION_KIND ? "cataloguerId" : "describerId";
    const out = await assignTask(c, {
      taskId: t.id,
      to: people.assignee!,
      reviewerId: input.reviewerId ?? undefined,
      expectedWriteId: t.writeId,
      also: [
        ...composeMembersHeld(c.db, c.tenant.id, { projectId: input.projectId }, [input.assigneeId, input.reviewerId]),
        ...(query ? [] : await activityRow(c.db, c, { kind: t.kind as Parameters<typeof activityRow>[2]["kind"], projectId: input.projectId, subjectId: t.subjectId }, { [roleKey]: input.assigneeId, reviewerId: input.reviewerId })),
      ],
    });
    if (out.ok) assigned += 1;
    else if (out.reason === "changed" || (query && out.reason === "not_allowed")) skipped += 1;
    else return { ok: false, reason: out.reason, assigned, skipped };
  }
  return { ok: true, assigned, skipped };
}

/**
 * The person takes one backlog task of the project for themself
 * (`assignTask` to themself, which the envelope allows from the backlog
 * to anyone but a volunteer), with the activity row the screens show.
 */
export async function takeFromBacklog(c: Ctx, input: { projectId: string; taskId: string }): Promise<{ ok: true } | { ok: false; reason: BacklogRefusal }> {
  const t = await c.db
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, input.taskId), eq(tasks.tenantId, c.tenant.id), eq(tasks.projectId, input.projectId)))
    .get();
  const query = !!t && !isCataloguingKind(t.kind);
  if (!t || !kindOf(t.kind)) return { ok: false, reason: "subject_not_found" };
  if (t.state !== "backlog") return { ok: false, reason: "changed" };
  const roleKey = t.kind === SEGMENTATION_KIND ? "cataloguerId" : "describerId";
  const out = await assignTask(c, {
    taskId: t.id,
    to: { userId: c.actor.userId, standing: c.actor.standing },
    expectedWriteId: t.writeId,
    also: query ? [] : await activityRow(c.db, c, { kind: t.kind as Parameters<typeof activityRow>[2]["kind"], projectId: input.projectId, subjectId: t.subjectId }, { [roleKey]: c.actor.userId }),
  });
  return out.ok ? { ok: true } : { ok: false, reason: out.reason };
}

/** The HTTP status a refusal answers with. */
export function backlogRefusalStatus(reason: BacklogRefusal): number {
  switch (reason) {
    case "access_changed":
    case "not_allowed":
    case "steward_required":
    case "volunteers_off":
    case "not_for_volunteers":
      return 403;
    case "changed":
    case "person_access_changed":
    case "subject_has_task":
      return 409;
    case "subject_not_found":
    case "project_not_found":
      return 404;
    default:
      return 400;
  }
}

// @version v0.12.0
