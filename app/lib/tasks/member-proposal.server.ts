/**
 * Task envelope — filing a record proposal across workspaces
 *
 * This module deals with the one exception to "a task moves inside one
 * workspace": a record proposal (`./kinds/proposal.server.ts`) is made
 * by a person in their own workspace and lives in the standing project
 * of the federation's lead workspace, where the federation's stewards
 * review it. The proposer does not need the work system on in their own
 * workspace: they propose from the description editor, follow the
 * proposal on the description, and hear the outcome through the digest.
 *
 * `fileMemberProposal` runs on the proposer's request, with their own
 * workspace and their actor as built for it. It checks, in that
 * workspace:
 *
 *   - the proposer holds a standing there, and the workspace has
 *     authorities on; a new record comes from someone who works in the
 *     records area (the catalogue editor), a change from someone who
 *     works in the authorities area (the record's page);
 *   - the proposal is complete (the minimum for a new record, or a
 *     change to fields a change may touch) and cites a description of
 *     that workspace;
 *   - a change is to a shared record of the federation, still at the
 *     version the proposer read, and leaves a place consistent;
 *   - the proposal, serialized, weighs no more than
 *     `PROPOSAL_MAX_BYTES` (`too_large`).
 *
 * A new record proposed from the project description editor cites an
 * entry instead of a description: it is filed by whoever may edit the
 * entry's links (`entryEditGuards`), a volunteer holding the entry's task
 * included, whatever their areas, and the entry must be of the
 * workspace. The filing batch runs the editor's guards first, so a task
 * reassigned or submitted, or an entry approved, between the check and
 * the batch refuses the filing (`changed`). Its proposer resends it, also
 * once the entry has its description, under one rule shared with the
 * editor's loader (`canSeeOwnProposalOnEntry`): an open or sent-back
 * proposal of theirs cites the entry, they still have a standing in the
 * workspace, and they are a member of a project that holds the entry's
 * volume. Both the filing and the resend need the work system on in the
 * entry's workspace, since the editor is part of it, and the resend's
 * batch asks the rule again, with the work system, for its own task
 * (`composeProposerGuards`). The batch of every filing and every resend
 * also asks that the person still reaches the workspace, with a standing
 * in effect and the area's work, so access taken away between the check
 * and the batch refuses it (`access_changed`); and that the workspace
 * still has authorities on and its federation still shares records with
 * a lead workspace that is live (`kind_unavailable`).
 *
 * The citation's reference code and title are kept in the payload
 * (`citedAs`; for an entry, its title and its volume's reference code),
 * so the record of it outlives the description or the entry.
 *
 * It then reads the lead workspace, which must have the work system and
 * authorities on, and its standing project, made by the program's own
 * user when there is none (`ensureStandingProject`), so the proposer
 * leads nothing there. The task is written in one batch, already in
 * review with the stewards' pool: the task (origin `member_proposal`,
 * naming the proposer's workspace, or `person` for someone of the lead
 * workspace itself; the proposer as origin and as doer), its covered
 * records, its `filed`, `assigned` and `submitted` events, and the
 * proposal's row. The stewards are told it waits for review.
 *
 * A person of the lead workspace whose own work goes in without review
 * (`decideReview`: a steward who is a Reviewer, on the kind's
 * `mayApply`) has their proposal applied at once: the task is written
 * done, with the kind's statements in the same batch
 * (`composeProposalApply`, given the proposal row the batch writes).
 *
 * `resubmitMemberProposal` is the proposer's move on a proposal a
 * steward sent back: from their own workspace, with the proposal as
 * revised and the task version the correction was opened on (an older
 * one is refused `changed`), it returns the task to the stewards' pool
 * in review, guarded on the task's `write_id` as read, and writes the revised proposal to
 * the task's result and the proposal's row.
 *
 * Every other move of a proposal (approving, editing, declining,
 * sending back, withdrawing) is the envelope's, made in the lead
 * workspace.
 *
 * @version v0.12.0
 */

import { TASK_NOT_HELD } from "./subject-guard.server";
import { ENTRY_ACCESS_GONE, ENTRY_NOT_EDITABLE } from "../entry-links.server";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Tenant, User } from "../../context";
import { descriptions, entities, entries, federations, places, proposalTasks, taskEvents, taskRecords, tasks, tenants, volumes } from "../../db/schema";
import { hasCapability, type FederationCapabilities } from "../tenant";
import { ACCESS_CHANGED } from "../access-refusal";
import { accessHeldSql, accessRefusal } from "../privilege-guards.server";
import { composeBatchGuard, isBatchGuardError } from "../batch-guard.server";
import { readCitedDescription } from "../authority-create.server";
import { ensureStandingProject } from "../projects.server";
import { ensureProgramUser } from "../program-user.server";
import { PROGRAM_USER_ID } from "../program-user";
import { enqueueTaskNotifications } from "../notifications.server";
import { TaskHookRefusal, type HookContext, type SubjectFacts, type TaskActor } from "./contract";
import { decideReview } from "./policy";
import { ableToReview } from "./reviewers.server";
import type { TaskOutcome } from "./envelope.server";
import { changeFields, composeProposalApply, jsonBytes, placeInconsistency, PROPOSAL_MAX_BYTES, citedRefOf, mayApplyProposal, PROPOSAL_KIND, PROPOSAL_SUBJECT, proposalKind, proposalLabel, proposalSchema, proposalSubject, recordTypeOfProposal, type Proposal, type ProposalResult } from "./kinds/proposal.server";

export interface ProposalContext {
  db: DrizzleD1Database<any>;
  /** The proposer's own workspace. */
  tenant: Tenant & FederationCapabilities;
  actor: TaskActor | null;
  /** Whether the person works in the records area and the authorities area of their workspace. */
  areas: { records: boolean; authorities: boolean };
  /**
   * The guards of an edit of the entry's links in the project description
   * editor (`entryEditGuards`), for a proposal that cites an entry; null
   * when the person may not edit them. Absent, no entry may be cited.
   */
  entryEditGuards?: (entryId: string) => Promise<BatchItem<"sqlite">[] | null>;
  /** Whether the person may open the entry to resend their proposal (`canSeeOwnProposalOnEntry`). */
  mayResendOnEntry?: (entryId: string) => Promise<boolean>;
  now: number;
  /** Runs between the reads and the batch; tests land a concurrent write there. */
  afterRead?: () => Promise<void>;
}

const TASK_CHANGED = "task_changed";
const CITED_GONE = "cited_gone";
const refuse = (reason: string, detail?: string) => ({ ok: false as const, reason: reason as any, ...(detail ? { detail } : {}) });

/** The federation's lead workspace, when it is live and the federation shares its authorities; null otherwise. */
async function sharingLead(db: DrizzleD1Database<any>, federationId: string): Promise<(Tenant & FederationCapabilities) | null> {
  const fed = await db.select({ lead: federations.leadTenantId, shared: federations.sharedAuthoritiesEnabled }).from(federations).where(eq(federations.id, federationId)).get();
  if (!fed || !fed.shared) return null;
  const live = and(eq(tenants.id, fed.lead), eq(tenants.status, "active"), isNull(tenants.disabledAt));
  return ((await db.select().from(tenants).where(live).get()) as Tenant | undefined) ?? null;
}

/** The shared record a change is to, at the version read; the refusal otherwise. */
async function checkChangeTarget(db: DrizzleD1Database<any>, federationId: string, p: Proposal): Promise<string | null> {
  if (p.action !== "change") return null;
  const table = p.recordType === "entity" ? entities : places;
  const rec = (await db
    .select()
    .from(table)
    .where(and(eq(table.id, p.recordId), eq(table.federationId, federationId), isNull(table.tenantId), isNull(table.mergedInto)))
    .get()) as Record<string, unknown> | undefined;
  if (!rec) return "subject_not_found";
  if (rec.updatedAt !== p.baseUpdatedAt) return "record_changed";
  // A place is checked as the change would leave it.
  if (p.recordType === "place" && placeInconsistency({ ...rec, ...changeFields(p.changes, rec) })) return "invalid_result";
  return null;
}

/** The proposer's checks, in their own workspace (module header); the refusal, or the parsed proposal. */
async function checkProposer(
  c: ProposalContext,
  raw: unknown,
  resubmitting = false,
): Promise<{ ok: false; reason: any; detail?: string } | { ok: true; proposal: Proposal; actor: TaskActor; lead: Tenant & FederationCapabilities; guards: BatchItem<"sqlite">[] }> {
  const actor = c.actor;
  if (!actor || actor.noStanding) return refuse("not_allowed");
  if (!hasCapability(c.tenant, "authorities")) return refuse("kind_unavailable");
  const parsed = proposalSchema.safeParse(raw);
  if (!parsed.success) return refuse("invalid_result");
  const ref = citedRefOf(parsed.data);
  let citedAs: { referenceCode: string | null; title: string | null };
  let guards: BatchItem<"sqlite">[] = [];
  if (ref.type === "entry") {
    // The project description editor is part of the work system, which the entry's workspace must have on.
    if (!hasCapability(c.tenant, "work_system")) return refuse("kind_unavailable");
    // A new record proposed from the project description editor: whoever
    // may edit the entry's links files it, under the editor's guards. Its
    // proposer corrects and resends it, also once the entry has become a
    // description, while they may still open the entry.
    if (resubmitting) {
      if (!c.mayResendOnEntry || !(await c.mayResendOnEntry(ref.id))) return refuse("not_allowed");
    } else {
      const found = c.entryEditGuards ? await c.entryEditGuards(ref.id) : null;
      if (!found) return refuse("not_allowed");
      guards = found;
    }
    const entry = await readCitedEntry(c.db, ref.id, c.tenant.id);
    if (!entry) return refuse("subject_not_found");
    citedAs = { referenceCode: entry.referenceCode, title: entry.title };
  } else {
    // New records come from the catalogue editor (the records area), changes from a record's page (the authorities area).
    if (!(parsed.data.action === "new" ? c.areas.records : c.areas.authorities)) return refuse("not_allowed");
    const cited = await readCitedDescription(c.db, ref.id, [c.tenant.id]);
    if (!cited) return refuse("subject_not_found");
    citedAs = { referenceCode: cited.referenceCode, title: cited.title };
  }
  // The citation as it reads now, kept in the proposal should the description or entry be deleted later.
  const proposal = { ...parsed.data, citedAs } as Proposal;
  // Weighed as it will be stored, with its citation.
  if (jsonBytes(proposal) > PROPOSAL_MAX_BYTES) return refuse("too_large");
  const lead = await sharingLead(c.db, c.tenant.federationId);
  if (!lead || !hasCapability(lead, "work_system") || !hasCapability(lead, "authorities")) return refuse("kind_unavailable");
  const target = await checkChangeTarget(c.db, c.tenant.federationId, proposal);
  if (target) return refuse(target);
  return { ok: true, proposal, actor, lead, guards };
}

/**
 * Whether the person may open the entry, read-only, for their own
 * proposal citing it: one of theirs, open or sent back, cites it, they
 * still have a standing in the workspace, and they are a member of a
 * project that holds the entry's volume (module header). The editor's
 * loader and the resend share it.
 */
export async function canSeeOwnProposalOnEntry(db: DrizzleD1Database<any>, tenant: Tenant, user: User, entryId: string, actor?: TaskActor): Promise<boolean> {
  if (!(await ownProposalEntries(db, tenant, user, [entryId])).has(entryId)) return false;
  if (actor) return !actor.noStanding;
  const { loadTaskActor } = await import("./actor.server");
  return !(await loadTaskActor(db, tenant, user)).noStanding;
}

/** The entries of `entryIds` that an open or sent-back proposal of the person cites, in volumes a project of theirs holds. */
export async function ownProposalEntries(db: DrizzleD1Database<any>, tenant: Tenant, user: User, entryIds: readonly string[]): Promise<Set<string>> {
  const rows = await db.all<{ id: string }>(sql`SELECT e.id AS id FROM entries e
      WHERE e.id IN (SELECT value FROM json_each(${JSON.stringify(entryIds)})) AND e.tenant_id = ${tenant.id}
        AND EXISTS (SELECT 1 FROM proposal_tasks p JOIN tasks t ON t.id = p.task_id
          WHERE p.cited_entry_id = e.id AND p.proposer_tenant_id = ${tenant.id} AND t.origin_user_id = ${user.id}
            AND t.state IN ('assigned', 'in_progress', 'in_review', 'sent_back'))
        AND EXISTS (SELECT 1 FROM project_volumes pv JOIN project_members pm ON pm.project_id = pv.project_id
          WHERE pv.volume_id = e.volume_id AND pm.user_id = ${user.id})`);
  return new Set(rows.map((r) => r.id));
}

/** The guard code of a filing or a resend whose workspace or federation no longer takes proposals. */
const PROPOSALS_CLOSED = "proposals_closed";

/**
 * The guards of a filing and of a resend, as the batch runs, by the
 * rules the checks used:
 *
 *   - the person still reaches the workspace, with a standing in effect,
 *     and, for a proposal citing a description, still works in its area:
 *     records for a new record, authorities for a change
 *     (`accessHeldSql`); whoever has their own proposal applied as it
 *     is filed (`applies`) is still a Reviewer and a steward of the
 *     federation, which `decideReview` asked;
 *   - for the resend of a proposal citing an entry (`resend`), this task
 *     is the person's, from this workspace, and still cites the entry,
 *     and the person is still a member of a project holding the entry's
 *     volume (`canSeeOwnProposalOnEntry`); a filing that cites an entry
 *     has the editor's guards instead;
 *   - the workspace, still in the federation, has authorities on, and
 *     the work system for a proposal citing an entry; the federation is
 *     active and still shares records with the lead workspace the
 *     proposal is filed in; and that lead workspace is live, with
 *     authorities and the work system on, as the preflight asked
 *     (`sharingLead`).
 *
 * The first two refuse as `access_changed`, the last as
 * `kind_unavailable`.
 */
function composeProposerGuards(
  db: DrizzleD1Database<any>,
  tenant: Tenant,
  input: { leadTenantId: string; userId: string; area: "records" | "authorities" | null; asRequester?: boolean; applies?: boolean; resend?: { taskId: string; entryId: string } },
): BatchItem<"sqlite">[] {
  const { id: t, federationId: f } = tenant;
  const { userId: u, area, resend } = input;
  // Any standing will do: `volunteer` is the one that allows least.
  const held = accessHeldSql(tenant, { userId: u, asRequester: input.asRequester, standing: input.applies ? "reviewer" : "volunteer", steward: input.applies, worksIn: area ?? undefined });
  const onEntry = resend
    ? sql`AND EXISTS (SELECT 1 FROM proposal_tasks p JOIN tasks k ON k.id = p.task_id
          WHERE p.task_id = ${resend.taskId} AND p.cited_entry_id = ${resend.entryId} AND p.proposer_tenant_id = ${t} AND k.origin_user_id = ${u})
        AND EXISTS (SELECT 1 FROM entries e JOIN project_volumes pv ON pv.volume_id = e.volume_id JOIN project_members pm ON pm.project_id = pv.project_id
          WHERE e.id = ${resend.entryId} AND e.tenant_id = ${t} AND pm.user_id = ${u})`
    : sql``;
  const open = sql`EXISTS (SELECT 1 FROM tenants WHERE id = ${t} AND federation_id = ${f} AND authorities_enabled = 1${area === null ? sql` AND crowdsourcing_enabled = 1` : sql``})
    AND EXISTS (SELECT 1 FROM federations WHERE id = ${f} AND status = 'active' AND shared_authorities_enabled = 1 AND lead_tenant_id = ${input.leadTenantId})
    AND EXISTS (SELECT 1 FROM tenants WHERE id = ${input.leadTenantId} AND federation_id = ${f} AND status = 'active' AND disabled_at IS NULL
      AND authorities_enabled = 1 AND crowdsourcing_enabled = 1)`;
  // What closes proposals to everyone is said first; it is no change to the person's access.
  return [composeBatchGuard(db, open, PROPOSALS_CLOSED), composeBatchGuard(db, sql`${held} ${onEntry}`, ACCESS_CHANGED)];
}

/** The area a proposal is made in: none for one citing an entry, records for a new record, authorities for a change. */
const areaOfProposal = (p: Proposal) => (citedRefOf(p).type === "entry" ? null : p.action === "new" ? ("records" as const) : ("authorities" as const));

/** The refusal of a guard of `composeProposerGuards`, or null. */
function proposerRefusal(e: unknown): ReturnType<typeof refuse> | null {
  if (isBatchGuardError(e, PROPOSALS_CLOSED)) return refuse("kind_unavailable");
  return accessRefusal(e) ? refuse(ACCESS_CHANGED) : null;
}

const hasNote = (n: string | null | undefined): n is string => typeof n === "string" && n.trim().length > 0;

/** The cited entry of the workspace, with its title and its volume's reference code; null when it is not there. */
export async function readCitedEntry(db: DrizzleD1Database<any>, entryId: string, tenantId: string): Promise<{ id: string; title: string | null; referenceCode: string | null } | null> {
  return (
    (await db
      .select({ id: entries.id, title: entries.title, referenceCode: volumes.referenceCode })
      .from(entries)
      .innerJoin(volumes, eq(volumes.id, entries.volumeId))
      .where(and(eq(entries.id, entryId), eq(entries.tenantId, tenantId)))
      .get()) ?? null
  );
}

/** Files a record proposal in the lead workspace (module header). */
export async function fileMemberProposal(c: ProposalContext, input: { proposal: unknown; note?: string | null }): Promise<TaskOutcome<{ taskId: string; applied: boolean }>> {
  const checked = await checkProposer(c, input.proposal);
  if (!checked.ok) return checked;
  const { proposal, actor, lead, guards } = checked;
  const db = c.db;
  const now = c.now;
  const note = hasNote(input.note) ? input.note.trim() : null;
  const fromLead = actor.tenantId === lead.id && c.tenant.id === lead.id;

  await ensureProgramUser(db);
  const project = await ensureStandingProject(db, lead, PROGRAM_USER_ID);

  const id = crypto.randomUUID();
  const subject = proposalSubject(proposal, id);
  const recordType = recordTypeOfProposal(proposal);
  const cited = citedRefOf(proposal);
  const stored = JSON.stringify(proposal);
  const facts: SubjectFacts = {
    ref: subject,
    scope: "federation",
    volumeDescriptionId: null,
    records: [
      ...(proposal.action === "change" ? [{ type: recordType, id: proposal.recordId, access: "work" as const }] : []),
      { type: cited.type, id: cited.id, access: "read" as const },
    ],
    label: proposalLabel(proposal),
  };
  // A person of the lead whose own work goes in without review has it applied now.
  const review = fromLead ? decideReview(actor, facts.scope, mayApplyProposal(actor, facts)) : { required: true, pool: "federation_stewards" as const };

  const taskRow = {
    id,
    tenantId: lead.id,
    projectId: project.id,
    kind: PROPOSAL_KIND,
    subjectType: subject.type,
    subjectId: subject.id,
    volumeDescriptionId: null,
    originKind: fromLead ? ("person" as const) : ("member_proposal" as const),
    originUserId: actor.userId,
    originLabel: null,
    originRef: fromLead ? null : c.tenant.id,
    assigneeId: actor.userId,
    assignedBy: actor.userId,
    assignedAt: now,
    reviewerId: null,
    reviewerPool: review.required ? ("federation_stewards" as const) : null,
    reviewRequired: review.required,
    reviewOutcome: null,
    stewardRequired: review.required,
    state: review.required ? ("in_review" as const) : ("done" as const),
    result: stored,
    writeId: crypto.randomUUID(),
    createdAt: now,
    updatedAt: now,
    closedAt: review.required ? null : now,
  };
  const event = (e: { event: "filed" | "assigned" | "submitted"; from: string | null; to: string; named?: string | null; note?: string | null; result?: string | null }) =>
    db.insert(taskEvents).values({
      id: crypto.randomUUID(),
      taskId: id,
      event: e.event,
      actorUserId: actor.userId,
      actorLabel: null,
      namedUserId: e.named ?? null,
      fromState: e.from as any,
      toState: e.to as any,
      note: e.note ?? null,
      result: e.result ?? null,
      createdAt: now,
    });

  const proposalRow = {
    taskId: id,
    tenantId: lead.id,
    proposerTenantId: c.tenant.id,
    kind: proposal.action,
    recordType,
    recordId: proposal.action === "change" ? proposal.recordId : null,
    payload: stored,
    citedDescriptionId: cited.type === "description" ? cited.id : null,
    citedEntryId: cited.type === "entry" ? cited.id : null,
    createdAt: now,
  };
  const statements: BatchItem<"sqlite">[] = [
    ...composeProposerGuards(db, c.tenant, { leadTenantId: lead.id, userId: actor.userId, area: areaOfProposal(proposal), asRequester: true, applies: !review.required }),
    // The editor's guards, for a proposal citing an entry (module header).
    ...guards,
    // The cited description or entry is asked again as the batch runs: one deleted since the read refuses the filing.
    cited.type === "entry"
      ? composeBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${entries} WHERE ${entries.id} = ${cited.id} AND ${entries.tenantId} = ${c.tenant.id})`, CITED_GONE)
      : composeBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${descriptions} WHERE ${descriptions.id} = ${cited.id} AND ${descriptions.tenantId} = ${c.tenant.id})`, CITED_GONE),
    db.insert(tasks).values(taskRow),
    ...facts.records.map((r) => db.insert(taskRecords).values({ taskId: id, recordType: r.type, recordId: r.id, access: r.access })),
    event({ event: "filed", from: null, to: "backlog" }),
    event({ event: "assigned", from: "backlog", to: "assigned", named: actor.userId }),
    event({ event: "submitted", from: "assigned", to: taskRow.state, note, result: stored }),
    db.insert(proposalTasks).values(proposalRow),
  ];

  const diagnoses: Array<(err: unknown) => Promise<TaskHookRefusal | null>> = [];
  if (!review.required) {
    const ctx: HookContext<ProposalResult> = {
      task: { ...taskRow, reviewRequired: false } as any,
      tenant: lead,
      facts,
      result: proposal,
      actor,
      journal: { taskId: id, userId: actor.userId, reviewedBy: null, now },
      note,
      now,
      whenRefused: (d) => {
        diagnoses.push(d);
      },
      // A filing applied at once cites what the filing's own guards keep in place, so applying it finds nothing to add.
      amendResult: () => {},
    };
    try {
      // The row is not written yet: the composer is given it, so filing and applying are one batch.
      statements.push(...(await composeProposalApply(db, ctx, proposalRow)));
    } catch (e) {
      if (e instanceof TaskHookRefusal) return refuse(e.reason, e.detail);
      throw e;
    }
  }

  await c.afterRead?.();
  try {
    await db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  } catch (e) {
    const refused = proposerRefusal(e);
    if (refused) return refused;
    if (isBatchGuardError(e, CITED_GONE)) return refuse("subject_not_found");
    if (isBatchGuardError(e, TASK_NOT_HELD) || isBatchGuardError(e, ENTRY_NOT_EDITABLE)) return refuse("changed");
    if (isBatchGuardError(e, ENTRY_ACCESS_GONE)) return refuse(ACCESS_CHANGED);
    for (const d of diagnoses) {
      const found = await d(e);
      if (found) return refuse(found.reason, found.detail);
    }
    throw e;
  }
  if (review.required) await enqueueTaskNotifications(db, { kind: "task_in_review", taskId: id, actorUserId: actor.userId, to: { reviewerPool: "federation_stewards", able: (ids) => ableToReview(db, lead, proposalKind, ids) }, now });
  return { ok: true, taskId: id, applied: !review.required };
}

/** The proposer resubmits a proposal sent back to them, from their own workspace (module header). */
export async function resubmitMemberProposal(
  c: ProposalContext,
  input: { taskId: string; proposal: unknown; note?: string | null; /** The task version the correction was opened on. */ expectedWriteId: string },
): Promise<TaskOutcome> {
  const checked = await checkProposer(c, input.proposal, true);
  if (!checked.ok) return checked;
  const { proposal, actor, lead } = checked;
  const db = c.db;
  const task = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, input.taskId), eq(tasks.tenantId, lead.id), eq(tasks.kind, PROPOSAL_KIND), eq(tasks.originUserId, actor.userId)))
    .get();
  if (!task) return refuse("not_allowed");
  // A correction opened on an earlier version (an earlier send-back) is stale.
  if (task.state !== "sent_back" || task.writeId !== input.expectedWriteId) return refuse("changed");
  const problems = await proposalKind.checkResult!(db, task, proposal);
  if (problems.length > 0) return refuse("invalid_result");
  const stored = JSON.stringify(proposal);
  const note = hasNote(input.note) ? input.note.trim() : null;
  const fresh = crypto.randomUUID();
  const cited = citedRefOf(proposal);
  const accessGuards = composeProposerGuards(db, c.tenant, {
    leadTenantId: lead.id,
    userId: actor.userId,
    area: areaOfProposal(proposal),
    resend: cited.type === "entry" ? { taskId: task.id, entryId: cited.id } : undefined,
  });
  await c.afterRead?.();
  try {
    await db.batch([
      ...(accessGuards as [BatchItem<"sqlite">]),
      db
        .update(tasks)
        .set({ state: "in_review", reviewOutcome: null, reviewRequired: true, reviewerId: null, reviewerPool: "federation_stewards", stewardRequired: true, result: stored, writeId: fresh, updatedAt: c.now })
        .where(and(eq(tasks.id, task.id), eq(tasks.writeId, task.writeId), eq(tasks.state, "sent_back"))),
      composeBatchGuard(db, sql`EXISTS (SELECT 1 FROM tasks WHERE id = ${task.id} AND write_id = ${fresh})`, TASK_CHANGED),
      db.insert(taskEvents).values({
        id: crypto.randomUUID(),
        taskId: task.id,
        event: "submitted",
        actorUserId: actor.userId,
        actorLabel: null,
        namedUserId: null,
        fromState: "sent_back",
        toState: "in_review",
        note,
        result: stored,
        createdAt: c.now,
      }),
      db.update(proposalTasks).set({ payload: stored }).where(eq(proposalTasks.taskId, task.id)),
    ]);
  } catch (e) {
    if (isBatchGuardError(e, TASK_CHANGED)) return refuse("changed");
    const refused = proposerRefusal(e);
    if (refused) return refused;
    throw e;
  }
  await enqueueTaskNotifications(db, { kind: "task_in_review", taskId: task.id, actorUserId: actor.userId, to: { reviewerPool: "federation_stewards", able: (ids) => ableToReview(db, lead, proposalKind, ids) }, now: c.now });
  return { ok: true };
}

/** Re-exported for the pages that show a proposal's subject. */
export { PROPOSAL_SUBJECT };

// @version v0.12.0
