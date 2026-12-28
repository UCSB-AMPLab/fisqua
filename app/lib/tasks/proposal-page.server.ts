/**
 * Task pages — a record proposal, as the steward reviews it
 *
 * This module deals with the loader and action of a record proposal's
 * page (`/tareas/:taskId`, dispatched by `./authority-task-page.server.ts`),
 * where the federation's stewards review what a member proposed.
 *
 * `loadProposalTask` reads, for a steward (or the proposer, when they
 * are of the lead workspace; anyone else gets 404, whatever area they
 * work in, since the page shows another workspace's description):
 *
 *   - the proposal as it stands (filed, resubmitted or edited), whether
 *     it is a new record or a change, and the proposer and their
 *     workspace;
 *   - the cited description, read across the federation's workspaces,
 *     since it is the member's; or, for a proposal filed from the project
 *     description editor, the cited entry, with its volume's reference
 *     code, and whether an approval found it gone;
 *   - for a new record, the existing records of the federation's shared
 *     space (and the lead's own) whose name holds the proposed name, of
 *     the same kind, and descriptions of the federation's workspaces
 *     whose title holds it; for a change, the record as it stands, with
 *     each changed field before and after, and whether the record has
 *     moved since the proposer read it;
 *   - the notes the moves carried, and what the person may do: approve,
 *     edit before approving, send back or decline, which are a steward's
 *     on shared records (`mayApplyProposal`).
 *
 * `proposalTaskAction` runs one move through the envelope by `intent`:
 * `approve`, `edit` (the edited proposal and a required note; a result
 * that is not JSON is refused `invalid_result`), `decline`
 * (an approval with changes whose result declines the proposal, with a
 * required note), and `send_back` (a required note). A refusal answers
 * `{ ok: false, reason }`.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { ACCESS_REFUSAL_STATUS } from "../access-refusal";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { RouterContextProvider } from "react-router";
import type { Tenant } from "../../context";
import { descriptions, entities, entries, places, projects, proposalTasks, taskEvents, tenants, volumes, type TaskRow } from "../../db/schema";
import type { TaskActor } from "./contract";
import { authorityScope } from "../authority-ownership.server";
import { approveTask, sendBackTask, type EnvelopeContext, type TaskOutcome } from "./envelope.server";
import { TASK_KINDS } from "./registry.server";
import { isDecline, mayApplyProposal, parseStoredProposal, PROPOSAL_KIND, type ProposalResult } from "./kinds/proposal.server";
import { requireAuthorityTask, canReviewTask } from "./authority-task-page.server";

type Ctx = Readonly<RouterContextProvider> & { cloudflare: { env: Env } };

const NOTE_EVENTS = ["submitted", "sent_back", "approved", "edited"] as const;
const LIKE_LIMIT = 8;

const STATUS: Record<string, number> = {
  changed: 409,
  ...ACCESS_REFUSAL_STATUS,
  not_allowed: 403,
  steward_required: 403,
  note_required: 400,
  invalid_result: 400,
  subject_not_found: 404,
  record_changed: 409,
  record_exists: 409,
  too_large: 413,
  evidence_refused: 409,
};

/** A name's LIKE pattern, its wildcards escaped. */
const likeOf = (name: string) => `%${name.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Existing records whose name holds the proposed name, of its kind, in the workspace's scope; with `sortNames`, a person's or body's sort form is searched too. */
export async function similarRecords(db: DrizzleD1Database<any>, tenant: Tenant, recordType: "entity" | "place", name: string, entityType: string | null, opts: { sortNames?: boolean } = {}) {
  if (recordType === "place") {
    return db
      .select({ id: places.id, code: places.placeCode, name: places.label, type: places.placeType })
      .from(places)
      .where(and(authorityScope(places, tenant.federationId, tenant.id), isNull(places.mergedInto), sql`${places.label} LIKE ${likeOf(name)} ESCAPE '\\'`))
      .limit(LIKE_LIMIT)
      .all();
  }
  return db
    .select({ id: entities.id, code: entities.entityCode, name: entities.displayName, type: entities.entityType })
    .from(entities)
    .where(
      and(
        authorityScope(entities, tenant.federationId, tenant.id),
        isNull(entities.mergedInto),
        entityType ? eq(entities.entityType, entityType as any) : sql`1`,
        opts.sortNames
          ? sql`(${entities.displayName} LIKE ${likeOf(name)} ESCAPE '\\' OR ${entities.sortName} LIKE ${likeOf(name)} ESCAPE '\\')`
          : sql`${entities.displayName} LIKE ${likeOf(name)} ESCAPE '\\'`,
      ),
    )
    .limit(LIKE_LIMIT)
    .all();
}

/** Descriptions of the federation's workspaces whose title holds the name. */
async function mentioningDescriptions(db: DrizzleD1Database<any>, federationId: string, name: string, exceptId: string) {
  return db
    .select({ id: descriptions.id, referenceCode: descriptions.referenceCode, title: descriptions.title, workspace: tenants.name })
    .from(descriptions)
    .innerJoin(tenants, eq(tenants.id, descriptions.tenantId))
    .where(and(eq(tenants.federationId, federationId), sql`${descriptions.id} <> ${exceptId}`, sql`${descriptions.title} LIKE ${likeOf(name)} ESCAPE '\\'`))
    .limit(LIKE_LIMIT)
    .all();
}

/**
 * Whether the person opens a proposal, of those who open an authority
 * task: a steward, or its proposer when they are of the lead workspace.
 * Nobody else, whatever area they work in, so the member's cited
 * description stays with the stewards.
 */
export const mayOpenProposal = (actor: TaskActor, task: Pick<TaskRow, "originUserId">) => actor.isSteward || task.originUserId === actor.userId;

/** The task of a proposal the person may open; 404 for anyone else. */
async function requireProposalReader(context: Ctx, taskId: string) {
  const held = await requireAuthorityTask(context, taskId, PROPOSAL_KIND);
  if (!mayOpenProposal(held.actor, held.task)) throw new Response("Not Found", { status: 404 });
  return held;
}

export async function loadProposalTask(context: Ctx, taskId: string) {
  const { db, tenant, task, actor } = await requireProposalReader(context, taskId);
  const row = await db.select().from(proposalTasks).where(and(eq(proposalTasks.taskId, task.id), eq(proposalTasks.tenantId, tenant.id))).get();
  const filed = row ? parseStoredProposal(row.payload) : null;
  if (!row || !filed) throw new Response("Not Found", { status: 404 });
  const held = task.result ? (JSON.parse(task.result) as ProposalResult) : null;
  const proposal = held && !isDecline(held) ? held : filed;
  const declined = held && isDecline(held) ? held.note : null;

  const proposer = await db.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, row.proposerTenantId)).get();
  const cited = row.citedDescriptionId ? await db
    .select({ id: descriptions.id, referenceCode: descriptions.referenceCode, title: descriptions.title, dateExpression: descriptions.dateExpression, scopeContent: descriptions.scopeContent })
    .from(descriptions)
    .innerJoin(tenants, eq(tenants.id, descriptions.tenantId))
    .where(and(eq(descriptions.id, row.citedDescriptionId), eq(tenants.federationId, tenant.federationId)))
    .get() : null;
  // A cited entry, read across the federation's workspaces as a cited
  // description is: its title, dates and scope, and its volume's
  // reference code. Stewards do not open the member's project, so it is
  // shown without a link.
  const citedEntry = row.citedEntryId ? await db
    .select({ referenceCode: volumes.referenceCode, title: entries.title, dateExpression: entries.dateExpression, scopeContent: entries.scopeContent })
    .from(entries)
    .innerJoin(volumes, eq(volumes.id, entries.volumeId))
    .innerJoin(tenants, eq(tenants.id, entries.tenantId))
    .where(and(eq(entries.id, row.citedEntryId), eq(tenants.federationId, tenant.federationId)))
    .get() : null;
  // A description or entry deleted since the proposal was closed: its code and title as cited.
  const citedAs = (filed as { citedAs?: { referenceCode: string | null; title: string | null } }).citedAs ?? null;

  let similar: Awaited<ReturnType<typeof similarRecords>> = [];
  let mentions: Awaited<ReturnType<typeof mentioningDescriptions>> = [];
  let change: { current: Record<string, unknown>; fields: Array<{ field: string; before: unknown; after: unknown }>; moved: boolean } | null = null;
  if (proposal.action === "new") {
    const name = proposal.record.name;
    similar = await similarRecords(db, tenant, row.recordType, name, proposal.record.type === "place" ? null : proposal.record.type);
    mentions = await mentioningDescriptions(db, tenant.federationId, name, row.citedDescriptionId ?? "");
  } else {
    const table = row.recordType === "entity" ? entities : places;
    const current = (await db.select().from(table).where(and(eq(table.id, proposal.recordId), authorityScope(table, tenant.federationId, tenant.id))).get()) as Record<string, unknown> | undefined;
    if (current) {
      const asShown = (field: string, v: unknown) => {
        if (field !== "nameVariants") return v ?? null;
        try {
          return typeof v === "string" ? JSON.parse(v) : (v ?? []);
        } catch {
          return [];
        }
      };
      change = {
        current: { id: current.id, code: current.entityCode ?? current.placeCode ?? null, name: current.displayName },
        fields: Object.entries(proposal.changes).map(([field, after]) => ({ field, before: asShown(field, current[field]), after })),
        moved: current.updatedAt !== proposal.baseUpdatedAt,
      };
    }
  }

  const project = await db.select({ id: projects.id, name: projects.name }).from(projects).where(eq(projects.id, task.projectId)).get();
  const events = await db
    .select({ event: taskEvents.event, note: taskEvents.note, actorUserId: taskEvents.actorUserId, actorLabel: taskEvents.actorLabel, createdAt: taskEvents.createdAt })
    .from(taskEvents)
    .where(and(eq(taskEvents.taskId, task.id), inArray(taskEvents.event, [...NOTE_EVENTS])))
    .orderBy(asc(taskEvents.createdAt))
    .all();
  const { actorNames } = await import("../queries/page.server");
  const people = await actorNames(db, [task.originUserId, task.reviewerId, ...events.map((e) => e.actorUserId)]);
  const reviewing = canReviewTask(actor, task);
  const scope = { scope: (task.stewardRequired ? "federation" : "workspace") as "federation" | "workspace" };

  const { readRolePickers } = await import("../vocabulary.server");
  const roles = await readRolePickers(db, tenant.federationId, context as any);

  return {
    page: "proposal" as const,
    task: { id: task.id, state: task.state, writeId: task.writeId, createdAt: task.createdAt, reviewOutcome: task.reviewOutcome },
    project: project ?? null,
    kind: row.kind,
    recordType: row.recordType,
    recordId: row.recordId,
    proposal,
    declined,
    proposer: task.originUserId ? (people.get(task.originUserId) ?? null) : null,
    fromWorkspace: proposer?.name ?? null,
    reviewer: task.reviewerId ? (people.get(task.reviewerId) ?? null) : null,
    cited: cited ?? (citedEntry ? { id: null, ...citedEntry } : null) ?? (citedAs ? { id: null, referenceCode: citedAs.referenceCode, title: citedAs.title, dateExpression: null, scopeContent: null } : null),
    // Whether the proposal cites an entry (filed from the project description editor).
    citesEntry: proposal.action === "new" && Boolean(proposal.record.cited.entryId),
    // An approval found the cited entry gone and wrote no link.
    citedEntryGone: (JSON.parse(row.payload) as { citedEntryGone?: boolean }).citedEntryGone === true,
    similar,
    mentions,
    change,
    roles,
    maptilerKey: context.cloudflare.env.MAPTILER_KEY ?? null,
    notes: events
      .filter((e) => e.note)
      .map((e) => ({ event: e.event, note: e.note!, by: e.actorUserId ? (people.get(e.actorUserId) ?? "") : (e.actorLabel ?? ""), at: e.createdAt })),
    may: { review: reviewing, approve: reviewing && mayApplyProposal(actor, scope) },
  };
}

export type ProposalTaskPage = Awaited<ReturnType<typeof loadProposalTask>>;

const answer = (out: TaskOutcome<object>) =>
  out.ok ? Response.json({ ok: true }) : Response.json({ ok: false, reason: out.reason, ...(out.detail ? { detail: out.detail } : {}) }, { status: STATUS[out.reason] ?? 400 });

function parseJson(raw: FormDataEntryValue | null): unknown {
  if (typeof raw !== "string") return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export async function proposalTaskAction(request: Request, context: Ctx, taskId: string): Promise<Response> {
  const { db, tenant, task, actor } = await requireProposalReader(context, taskId);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  const writeId = String(form.get("writeId") ?? "");
  const note = typeof form.get("note") === "string" ? String(form.get("note")).trim() : "";
  const c: EnvelopeContext = { db, tenant, actor, now: Date.now(), kinds: TASK_KINDS };
  switch (intent) {
    case "approve":
      return answer(await approveTask(c, { taskId: task.id, note: note || undefined, expectedWriteId: writeId }));
    case "edit": {
      // An edit whose result cannot be read approves nothing.
      const edited = parseJson(form.get("result"));
      if (edited === undefined) return answer({ ok: false, reason: "invalid_result" });
      return answer(await approveTask(c, { taskId: task.id, editedResult: edited, note, expectedWriteId: writeId }));
    }
    case "decline":
      return answer(await approveTask(c, { taskId: task.id, editedResult: { decision: "decline", note }, note, expectedWriteId: writeId }));
    case "send_back":
      return answer(await sendBackTask(c, { taskId: task.id, note, expectedWriteId: writeId }));
    default:
      return Response.json({ ok: false, reason: "unknown_intent" }, { status: 400 });
  }
}

// @version v0.12.0
