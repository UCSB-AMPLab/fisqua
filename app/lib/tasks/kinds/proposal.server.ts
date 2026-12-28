/**
 * Task kind — record proposals
 *
 * This module deals with `authorities.proposal`, the one kind for every
 * proposed authority record: a new person, family, corporate body or
 * place, or a change to a shared record's fields, each citing a
 * description. Merges and splits stay with the possible-duplicate and
 * split kinds; topic proposals are not this kind's.
 *
 * A proposal is filed by `../member-proposal.server.ts`, never through
 * the envelope's `fileTask` (`mayFile` refuses everyone): the proposer
 * works in their own workspace and the task lives in the standing
 * project of the federation's lead workspace, reviewed by the
 * federation's stewards. The proposal's own facts are a row of
 * `proposal_tasks` (migration 0153): the proposer's workspace, new or
 * change, the record type, the record, the cited description and the
 * proposal as filed. A new record's subject is the proposal itself
 * (`proposal`, the task's id); a change's is the record (`entity` or
 * `place`).
 *
 * The result is the proposal as it will be applied, or the decision to
 * decline it:
 *
 *   - "new": the record, which must meet the minimum (`recordMinimum`).
 *     Approval creates it with the proposer as `created_by`, in the
 *     shared records when the federation shares them, links the cited
 *     description with the name as written there and the role (and, for
 *     a person, the office), and writes the `create` row with the task
 *     and the approver as reviewer, all in the approval's batch
 *     (`composeEntityCreateWithLink`, `composePlaceCreateWithLink`). A
 *     proposal filed from the project description editor cites an entry
 *     (`cited_entry_id`): approval links the description made from the
 *     entry when there is one, and otherwise the entry itself, the link
 *     carrying the proposal's task (`citedTarget`); "fl." dates come from
 *     the entry's dates. An entry gone by the approval gets no link, and
 *     the proposal's stored row and the task's result say so
 *     (`citedEntryGone`, which the result schema keeps). A
 *     record of the same name and type made since the proposal was filed
 *     refuses the approval (`record_exists`) unless the result says
 *     `confirmNew`. A proposal from another workspace is refused
 *     (`record_not_visible`) when the record would be the lead
 *     workspace's own, before its code is made, and when the federation
 *     stops sharing records with the lead workspace before the batch
 *     runs (`MINT_SHARING_GONE`).
 *   - "change": new values for some of the record's fields, against the
 *     version the proposer read (`baseUpdatedAt`). Approval writes them
 *     through `composeAuthorityUpdate`, credited to the proposer, with
 *     the task and the approver on the `update` row, and only while the
 *     record still holds that version: otherwise the approval is
 *     refused (`record_changed`) and the task stays in review.
 *   - `{decision: "decline", note}`: an approval with changes whose
 *     result declines the proposal. The envelope requires its note, and
 *     the hook writes nothing.
 *
 * A person's office names its vocabulary term (`resolveFunctionTerm`);
 * the term link is derived from the office text, so the journal's
 * `create` and `update` rows record the text and leave the link out.
 *
 * Known limit: the office's term lookup compares names folded (case and
 * accents aside), but the guard inside the batch compares with SQLite's
 * `lower()`, which folds only ASCII letters. Two approvals at once of
 * offices that differ only in accented case make two terms.
 *
 * A steward edits a proposal before approving ("Edit first") by
 * approving with changes; the cited description and the record a change
 * is to cannot be changed (`checkResult`). Only a steward applies a
 * proposal on the shared records; on a workspace's own records, its
 * authorities admin or a workspace admin (`mayApply`).
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod/v4";
import type { Tenant } from "../../../context";
import { entities, entries, places, proposalTasks, type TaskRow } from "../../../db/schema";
import { authorityScope, resolveMintOwner, type AuthorityRecordType } from "../../authority-ownership.server";
import { isPlaceMinimum, recordMinimum } from "../../authority-minimum";
import { CITED_ENTRY_GONE, CITED_ENTRY_RECORD_HIDDEN, readCitedDescription, type CreateWithLinkInput } from "../../authority-create.server";
import { composeAuthorityUpdate, composeRecordUnchangedGuard, RECORD_MOVED } from "../../authority-update.server";
import { composeBatchGuard, isBatchGuardError } from "../../batch-guard.server";
import { composeTermCounts, resolveFunctionTerm, type FunctionTerm } from "../../function-term.server";
import { isRefusedLinkRole } from "../../link-roles.server";
import { nextVersion } from "../../record-version.server";
import { entitySchema } from "../../validation/entity";
import { placeSchema } from "../../validation/place";
import { composeNameStillFree, composeNewRecord, MINT_SHARING_GONE, namesRefusal, readNames } from "../new-record.server";
import { TaskHookRefusal, type SubjectFacts, type SubjectLabel, type SubjectRef, type TaskActor, type TaskKindContract } from "../contract";

export const PROPOSAL_KIND = "authorities.proposal";
export const PROPOSAL_SUBJECT = "proposal";
/** The guard code, and the refusal's detail, when one of the workspaces is no longer in the federation. */
const WORKSPACE_LEFT = "workspace_left";

/** The fields a change proposal may change, by record type. */
export const CHANGE_FIELDS = {
  entity: ["displayName", "sortName", "surname", "givenName", "honorific", "primaryFunction", "nameVariants", "datesOfExistence", "dateStart", "dateEnd", "history", "notes"],
  place: ["label", "displayName", "placeType", "nameVariants", "latitude", "longitude", "coordinatePrecision", "uncertaintyM", "locationText", "notes"],
} as const;

/** The names a record cannot be without; a change gives them trimmed, and never blank. */
const REQUIRED_NAMES = { entity: ["displayName", "sortName"], place: ["label", "displayName"] } as const;
const requiredName = (max: number) => z.string().trim().min(1, "required").max(max);

const entityChange = entitySchema
  .pick(Object.fromEntries(CHANGE_FIELDS.entity.filter((f) => f !== "nameVariants").map((f) => [f, true])) as any)
  .extend({ displayName: requiredName(500), sortName: requiredName(500) })
  .partial();
const placeChange = placeSchema
  .pick(Object.fromEntries(CHANGE_FIELDS.place.filter((f) => f !== "nameVariants").map((f) => [f, true])) as any)
  .extend({ label: requiredName(255), displayName: requiredName(500) })
  .partial();

/** A change's required names trimmed, before it is checked and stored. */
function trimRequiredNames(changes: unknown, recordType: unknown): unknown {
  if (!changes || typeof changes !== "object" || (recordType !== "entity" && recordType !== "place")) return changes;
  const out: Record<string, unknown> = { ...(changes as Record<string, unknown>) };
  for (const k of REQUIRED_NAMES[recordType]) if (typeof out[k] === "string") out[k] = (out[k] as string).trim();
  return out;
}

/**
 * The cited description or entry as it read when the proposal was filed,
 * kept once it is gone: for an entry, its title and its volume's
 * reference code.
 */
const citedAs = z.object({ referenceCode: z.string().nullable(), title: z.string().nullable() }).optional();

const newProposal = z.object({
  action: z.literal("new"),
  record: recordMinimum,
  /** The steward confirms a new record although one of the same name was made since. */
  confirmNew: z.boolean().optional(),
  citedAs,
});

const changeProposal = z
  .preprocess(
    (raw) => (raw && typeof raw === "object" && "changes" in raw ? { ...raw, changes: trimRequiredNames((raw as any).changes, (raw as any).recordType) } : raw),
    z.object({
    action: z.literal("change"),
    recordType: z.enum(["entity", "place"]),
    recordId: z.string().min(1),
    baseUpdatedAt: z.number().int(),
    changes: z.record(z.string(), z.unknown()),
    cited: z.object({ descriptionId: z.string().trim().min(1), nameAsWritten: z.string().trim().max(500).optional(), role: z.string().trim().optional() }),
    citedAs,
  }),
  )
  .superRefine((p, issue) => {
    const allowed: readonly string[] = CHANGE_FIELDS[p.recordType];
    const keys = Object.keys(p.changes);
    if (keys.length === 0) issue.addIssue({ code: "custom", message: "no change", path: ["changes"] });
    for (const k of keys) if (!allowed.includes(k)) issue.addIssue({ code: "custom", message: "field not changeable", path: ["changes", k] });
    const { nameVariants, ...rest } = p.changes;
    if (nameVariants !== undefined && !(Array.isArray(nameVariants) && nameVariants.every((v) => typeof v === "string"))) {
      issue.addIssue({ code: "custom", message: "variants are a list", path: ["changes", "nameVariants"] });
    }
    const parsed = (p.recordType === "entity" ? entityChange : placeChange).safeParse(rest);
    if (!parsed.success) for (const i of parsed.error.issues) issue.addIssue({ code: "custom", message: i.message, path: ["changes", ...i.path.map(String)] });
  });

const declineProposal = z.object({ decision: z.literal("decline"), note: z.string().trim().min(1) });

/** What a proposal is filed or resubmitted as. */
export const proposalSchema = z.union([newProposal, changeProposal]);
export type Proposal = z.infer<typeof proposalSchema>;

/** The proposal stored for a task, or null when it cannot be read. */
export function parseStoredProposal(payload: string): Proposal | null {
  try {
    const parsed = proposalSchema.safeParse(JSON.parse(payload));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
export type NewProposal = z.infer<typeof newProposal>;
export type ChangeProposal = z.infer<typeof changeProposal>;

/**
 * A completed new record's result: the proposal as approved, with
 * `citedEntryGone` when the cited entry was deleted before the approval
 * and the record was made without a link (`ctx.amendResult`).
 */
const completedNewProposal = newProposal.extend({ citedEntryGone: z.literal(true).optional() });

const resultSchema = z.union([completedNewProposal, changeProposal, declineProposal]);

export type ProposalResult = z.infer<typeof resultSchema>;

export const isDecline = (r: ProposalResult): r is z.infer<typeof declineProposal> => "decision" in r;

/** The record type a proposal is of. */
export const recordTypeOfProposal = (p: Proposal): AuthorityRecordType => (p.action === "new" ? (isPlaceMinimum(p.record) ? "place" : "entity") : p.recordType);

/** What a proposal cites: a description, or an entry (a new record proposed from the project description editor). */
export type CitedRef = { type: "description" | "entry"; id: string };

/** The description or entry a proposal cites. */
export function citedRefOf(p: Proposal): CitedRef {
  if (p.action === "change") return { type: "description", id: p.cited.descriptionId };
  return p.record.cited.entryId ? { type: "entry", id: p.record.cited.entryId } : { type: "description", id: p.record.cited.descriptionId ?? "" };
}

/** The name a proposal's card shows. */
export function proposalLabel(p: Proposal, current?: string | null): string {
  if (p.action === "new") return p.record.name;
  const c = p.changes as Record<string, unknown>;
  return String(c.displayName ?? c.label ?? current ?? p.recordId);
}

/** The most a proposal, or the journal diff it would write, may weigh once serialized, in bytes. */
export const PROPOSAL_MAX_BYTES = 1_500_000;

/** The size of a value serialized as JSON, in bytes. */
export const jsonBytes = (v: unknown): number => new TextEncoder().encode(JSON.stringify(v)).length;

/**
 * Why a place as it would stand is inconsistent, or null: both
 * coordinates or neither; a radius only beside coordinates and never
 * with an exact precision; a written location only without coordinates.
 */
export function placeInconsistency(p: { latitude?: unknown; longitude?: unknown; coordinatePrecision?: unknown; uncertaintyM?: unknown; locationText?: unknown }): string | null {
  const lat = p.latitude ?? null;
  const lng = p.longitude ?? null;
  if ((lat === null) !== (lng === null)) return "coordinates_paired";
  if (p.uncertaintyM != null && lat === null) return "radius_without_coordinates";
  if (p.coordinatePrecision != null && lat === null) return "precision_without_coordinates";
  if (p.uncertaintyM != null && p.coordinatePrecision === "exact") return "exact_has_no_radius";
  if (p.locationText && lat !== null) return "written_location_with_coordinates";
  return null;
}

/**
 * The column values a change writes. A change that removes a place's
 * coordinates (both end up empty) clears its precision and radius too,
 * which belong to the coordinates.
 */
export function changeFields(changes: Record<string, unknown>, current: Record<string, unknown> = {}): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(changes)) fields[k] = k === "nameVariants" ? JSON.stringify(v) : v === "" ? null : v;
  const touched = "latitude" in fields || "longitude" in fields;
  const lat = "latitude" in fields ? fields.latitude : current.latitude;
  const lng = "longitude" in fields ? fields.longitude : current.longitude;
  if (touched && lat == null && lng == null) {
    fields.coordinatePrecision = null;
    fields.uncertaintyM = null;
  }
  return fields;
}

/** The proposal row of a task in the workspace, or null. */
export async function readProposalRow(db: DrizzleD1Database<any>, tenantId: string, taskId: string) {
  return (await db.select().from(proposalTasks).where(and(eq(proposalTasks.taskId, taskId), eq(proposalTasks.tenantId, tenantId))).get()) ?? null;
}

const tableOf = (t: AuthorityRecordType) => (t === "entity" ? entities : places);

/** Who applies a proposal on their own say: a steward on shared records, the authorities admin or a workspace admin otherwise. */
export function mayApplyProposal(actor: TaskActor, facts: Pick<SubjectFacts, "scope">): boolean {
  if (facts.scope === "federation") return actor.isSteward;
  return actor.isWorkspaceAdmin || actor.areaAdmin.has("authorities");
}

/** The facts of a proposal, from its row and, for a change, its record. */
export async function proposalFacts(db: DrizzleD1Database<any>, tenant: Tenant, row: NonNullable<Awaited<ReturnType<typeof readProposalRow>>>): Promise<SubjectFacts | null> {
  const proposal = proposalSchema.safeParse(JSON.parse(row.payload));
  if (!proposal.success) return null;
  const read = row.citedDescriptionId
    ? [{ type: "description", id: row.citedDescriptionId, access: "read" as const }]
    : row.citedEntryId
      ? [{ type: "entry", id: row.citedEntryId, access: "read" as const }]
      : [];
  if (row.kind === "new") {
    const owner = await resolveMintOwner(db, tenant);
    return {
      ref: { type: PROPOSAL_SUBJECT, id: row.taskId },
      scope: owner === null ? "federation" : "workspace",
      volumeDescriptionId: null,
      records: read,
      label: proposalLabel(proposal.data),
    };
  }
  const table = tableOf(row.recordType);
  const rec = await db
    .select({ id: table.id, tenantId: table.tenantId, mergedInto: table.mergedInto, name: table.displayName })
    .from(table)
    .where(and(eq(table.id, row.recordId!), authorityScope(table, tenant.federationId, tenant.id)))
    .get();
  if (!rec || rec.mergedInto) return null;
  return {
    ref: { type: row.recordType, id: rec.id },
    scope: rec.tenantId === null ? "federation" : "workspace",
    volumeDescriptionId: null,
    records: [{ type: row.recordType, id: rec.id, access: "work" }, ...read],
    label: proposalLabel(proposal.data, rec.name),
  };
}

type ProposalRow = NonNullable<Awaited<ReturnType<typeof readProposalRow>>>;

/** The statements that create a proposed record, its link and its journal rows. */
async function composeNew(db: DrizzleD1Database<any>, ctx: Parameters<TaskKindContract<ProposalResult>["onApply"]>[1], row: ProposalRow, result: NewProposal): Promise<BatchItem<"sqlite">[]> {
  const record = result.record;
  const target = await citedTarget(db, row, result, ctx.task.id);
  const names = result.confirmNew ? null : await readNames(db, ctx.tenant, record, ctx.task.createdAt);
  if (names?.taken) throw new TaskHookRefusal("record_exists");
  const owner = await resolveMintOwner(db, ctx.tenant);
  // A record the lead workspace would own is not available in another
  // workspace's entry or description: refused before anything else is read.
  if (owner !== null && row.proposerTenantId !== ctx.tenant.id) throw new TaskHookRefusal("not_allowed", "record_not_visible");
  // A shared record, as planned, only while the federation still shares
  // records with this lead workspace when the batch runs.
  const sharing =
    owner === null
      ? [
          composeBatchGuard(
            db,
            sql`EXISTS (SELECT 1 FROM federations WHERE id = ${ctx.tenant.federationId} AND shared_authorities_enabled = 1 AND lead_tenant_id = ${ctx.tenant.id})`,
            MINT_SHARING_GONE,
          ),
          // Both workspaces are still in the federation the record would be shared in.
          composeBatchGuard(
            db,
            sql`(SELECT COUNT(*) FROM tenants WHERE id IN (${ctx.tenant.id}, ${row.proposerTenantId}) AND federation_id = ${ctx.tenant.federationId}) = ${ctx.tenant.id === row.proposerTenantId ? 1 : 2}`,
            WORKSPACE_LEFT,
          ),
        ]
      : [];
  // Checked again as the batch runs, so two approvals of one name at once make one record.
  const guard = names ? [composeNameStillFree(db, ctx.tenant, record, ctx.task.createdAt, names)] : [];
  const made = await composeNewRecord(db, {
    tenant: ctx.tenant,
    owner,
    record,
    linkTo: target.linkTo,
    citedDates: target.dates,
    journal: { userId: ctx.task.originUserId ?? ctx.journal.userId, now: ctx.now, taskId: ctx.task.id, reviewedBy: ctx.journal.reviewedBy, note: ctx.note },
  });
  // The completed task's result says whether the link was left out for an entry gone, whatever an edited result claimed.
  ctx.amendResult({ citedEntryGone: target.linkTo === "none" ? true : undefined });
  ctx.whenRefused(async (err) => {
    const named = await namesRefusal(db, ctx.tenant, record, ctx.task.createdAt, err);
    if (named) return named;
    if (isBatchGuardError(err, WORKSPACE_LEFT)) return new TaskHookRefusal("not_allowed", WORKSPACE_LEFT);
    if (isRefusedLinkRole(err)) return new TaskHookRefusal("evidence_refused", "role");
    if (target.entryId && isBatchGuardError(err, CITED_ENTRY_GONE)) return new TaskHookRefusal("subject_not_found", "cited_entry");
    if (isBatchGuardError(err, CITED_ENTRY_RECORD_HIDDEN) || isBatchGuardError(err, MINT_SHARING_GONE)) return new TaskHookRefusal("not_allowed", "record_not_visible");
    if (target.entryId && /FOREIGN KEY constraint failed/.test(String(err) + String((err as { cause?: unknown })?.cause ?? ""))) return new TaskHookRefusal("subject_not_found", "cited_entry");
    if (/UNIQUE constraint failed/.test(String(err))) return new TaskHookRefusal("record_changed", "code");
    return null;
  });
  return [
    ...sharing,
    ...guard,
    ...made.items,
    db.update(proposalTasks).set({ recordId: made.id }).where(eq(proposalTasks.taskId, ctx.task.id)),
    // An entry gone before the approval leaves the record without its
    // link, and the proposal's row says so (a closed task's result is final).
    ...(target.linkTo === "none" ? [db.update(proposalTasks).set({ payload: sql`json_set(${proposalTasks.payload}, '$.citedEntryGone', json('true'))` }).where(eq(proposalTasks.taskId, ctx.task.id))] : []),
  ];
}

/**
 * Where an approved new record's link goes, and the dates for its "fl."
 * dates: the cited description; for a cited entry, the entry with the
 * proposal's task, which the batch links, or the description made from
 * it once there is one (`composeCitedEntryLink`); nowhere for an entry
 * that is gone. A cited description that is
 * gone refuses the approval.
 */
async function citedTarget(
  db: DrizzleD1Database<any>,
  row: ProposalRow,
  result: NewProposal,
  taskId: string,
): Promise<{ linkTo: CreateWithLinkInput<unknown>["linkTo"]; dates: { dateStart: string | null; dateEnd: string | null } | null; entryId: string | null }> {
  const entryId = result.record.cited.entryId ?? null;
  if (!entryId) {
    const d = row.citedDescriptionId ? await readCitedDescription(db, row.citedDescriptionId, [row.proposerTenantId]) : null;
    if (!d) throw new TaskHookRefusal("subject_not_found", "cited_description");
    return { linkTo: undefined, dates: d, entryId: null };
  }
  const entry = row.citedEntryId
    ? await db
        .select({ id: entries.id, tenantId: entries.tenantId, promoted: entries.promotedDescriptionId, dateStart: entries.dateStart, dateEnd: entries.dateEnd })
        .from(entries)
        .where(and(eq(entries.id, row.citedEntryId), eq(entries.tenantId, row.proposerTenantId)))
        .get()
    : undefined;
  if (!entry) return { linkTo: "none", dates: null, entryId };
  // An entry that has become a description stays on the entry's composer, which links the
  // description made from it, with the same guard that the record is available there.
  return { linkTo: { entryId: entry.id, tenantId: entry.tenantId, proposalTaskId: taskId }, dates: entry, entryId };
}

/**
 * The statements that write an approved change, guarded on the version
 * the proposer read: the stored proposal's, whatever an edited result
 * says, since only a resubmission sets a new baseline. A place is checked
 * as it would stand; a changed office points the record at its term.
 */
async function composeChange(db: DrizzleD1Database<any>, ctx: Parameters<TaskKindContract<ProposalResult>["onApply"]>[1], row: ProposalRow, result: ChangeProposal): Promise<BatchItem<"sqlite">[]> {
  const stored = proposalSchema.safeParse(JSON.parse(row.payload));
  const base = stored.success && stored.data.action === "change" ? stored.data.baseUpdatedAt : result.baseUpdatedAt;
  const table = tableOf(result.recordType);
  const rec = (await db
    .select()
    .from(table)
    .where(and(eq(table.id, result.recordId), authorityScope(table, ctx.tenant.federationId, ctx.tenant.id)))
    .get()) as Record<string, unknown> | undefined;
  if (!rec || rec.mergedInto) throw new TaskHookRefusal("subject_not_found");
  if (rec.updatedAt !== base) throw new TaskHookRefusal("record_changed");
  const fields = changeFields(result.changes, rec);
  if (result.recordType === "place" && placeInconsistency({ ...rec, ...fields })) throw new TaskHookRefusal("invalid_result", placeInconsistency({ ...rec, ...fields })!);
  const author = ctx.task.originUserId ?? ctx.journal.userId;
  let term: FunctionTerm = { id: null, insert: null, idSql: null };
  // What the journal compares: the fields, without the office's term
  // link, which is derived from the office text the row records.
  const diffAfter = { ...fields };
  if (result.recordType === "entity" && "primaryFunction" in fields) {
    term = await resolveFunctionTerm(db, ctx.tenant.federationId, fields.primaryFunction as string | null, author, ctx.now);
    fields.primaryFunctionId = term.insert ? term.idSql : term.id;
  }
  const diffSize = jsonBytes(Object.fromEntries(Object.keys(diffAfter).map((k) => [k, { old: rec[k], new: diffAfter[k] }])));
  if (diffSize > PROPOSAL_MAX_BYTES) throw new TaskHookRefusal("too_large");
  ctx.whenRefused(async (err) => (isBatchGuardError(err, RECORD_MOVED) ? new TaskHookRefusal("record_changed") : null));
  return [
    composeRecordUnchangedGuard(db, result.recordType, result.recordId, base),
    ...(term.insert ? [term.insert] : []),
    ...composeAuthorityUpdate(db, {
      recordType: result.recordType,
      federationId: ctx.tenant.federationId,
      tenantId: ctx.tenant.id,
      id: result.recordId,
      readUpdatedAt: base,
      before: rec,
      fields,
      diffAfter,
      journal: { userId: author, now: nextVersion(base, ctx.now), taskId: ctx.task.id, reviewedBy: ctx.journal.reviewedBy, note: ctx.note },
    }),
    ...(result.recordType === "entity" && "primaryFunctionId" in fields ? composeTermCounts(db, ctx.tenant.federationId, [rec.primaryFunctionId as string | null, term.insert ? term.idSql : term.id], ctx.now) : []),
  ];
}

/**
 * The statements that apply a proposal's result, given its row: none for
 * a decline. A steward's own proposal is applied as it is filed, with the
 * row the filing batch is about to write.
 */
export async function composeProposalApply(db: DrizzleD1Database<any>, ctx: Parameters<TaskKindContract<ProposalResult>["onApply"]>[1], row: ProposalRow): Promise<BatchItem<"sqlite">[]> {
  const result = ctx.result!;
  if (isDecline(result)) return [];
  if (jsonBytes(result) > PROPOSAL_MAX_BYTES) throw new TaskHookRefusal("too_large");
  return result.action === "new" ? composeNew(db, ctx, row, result) : composeChange(db, ctx, row, result);
}

export const proposalKind: TaskKindContract<ProposalResult> = {
  kind: PROPOSAL_KIND,
  labelKey: "work:kind.authorities.proposal",
  module: "authorities",
  requires: ["authorities"],
  subjectTypes: [PROPOSAL_SUBJECT, "entity", "place"],
  review: "first",
  oneOpenPerSubject: false,
  volunteers: true,
  releaseNote: "required",
  result: resultSchema as unknown as z.ZodType<ProposalResult>,

  // Filed only by `fileMemberProposal`, across workspaces; never through `fileTask`.
  mayFile() {
    return false;
  },

  mayApply(actor, facts) {
    return mayApplyProposal(actor, facts);
  },

  async readSubject(db, tenant, ref, context) {
    const taskId = context?.task?.id ?? (ref.type === PROPOSAL_SUBJECT ? ref.id : null);
    if (!taskId) return null;
    const row = await readProposalRow(db, tenant.id, taskId);
    return row ? proposalFacts(db, tenant, row) : null;
  },

  async checkResult(db, task: TaskRow, result) {
    if (isDecline(result)) return [];
    const row = await readProposalRow(db, task.tenantId, task.id);
    if (!row) return ["the proposal cannot be read"];
    const problems: string[] = [];
    const cited = citedRefOf(result);
    if (row.citedDescriptionId && (cited.type !== "description" || cited.id !== row.citedDescriptionId)) problems.push("the cited description cannot change");
    if (row.citedEntryId && (cited.type !== "entry" || cited.id !== row.citedEntryId)) problems.push("the cited entry cannot change");
    if (!row.citedDescriptionId && !row.citedEntryId && cited.type === "entry" && row.kind === "new") {
      const filed = proposalSchema.safeParse(JSON.parse(row.payload));
      if (filed.success && (citedRefOf(filed.data).type !== "entry" || citedRefOf(filed.data).id !== cited.id)) problems.push("the cited entry cannot change");
    }
    if (result.action !== row.kind) problems.push("a proposal stays new or a change");
    if (recordTypeOfProposal(result) !== row.recordType) problems.push("the record type cannot change");
    if (result.action === "change" && result.recordId !== row.recordId) problems.push("the record cannot change");
    return problems;
  },

  async onApply(db, ctx) {
    if (isDecline(ctx.result!)) return [];
    const row = await readProposalRow(db, ctx.tenant.id, ctx.task.id);
    if (!row) throw new TaskHookRefusal("subject_not_found");
    return composeProposalApply(db, ctx, row);
  },

  async labelSubjects(db, tenantId, ids) {
    const out = new Map<string, SubjectLabel>();
    if (ids.length === 0) return out;
    const part = JSON.stringify([...new Set(ids)].slice(0, 500));
    const rows = await db
      .select({ taskId: proposalTasks.taskId, payload: proposalTasks.payload, kind: proposalTasks.kind })
      .from(proposalTasks)
      .where(and(eq(proposalTasks.tenantId, tenantId), sql`${proposalTasks.taskId} IN (SELECT value FROM json_each(${part}))`))
      .all();
    for (const r of rows) {
      const p = proposalSchema.safeParse(JSON.parse(r.payload));
      if (p.success) out.set(r.taskId, { label: proposalLabel(p.data), federation: true });
    }
    for (const table of [entities, places] as const) {
      const recs = await db
        .select({ id: table.id, name: table.displayName, tenantId: table.tenantId })
        .from(table)
        .where(
          sql`${table.id} IN (SELECT value FROM json_each(${part})) AND (${table.tenantId} IS NULL OR ${table.tenantId} = ${tenantId})
            AND +${table.federationId} = (SELECT federation_id FROM tenants WHERE id = ${tenantId})`,
        )
        .all();
      for (const r of recs) out.set(r.id, { label: r.name, federation: r.tenantId === null });
    }
    return out;
  },

  card(facts, task) {
    return { titleKey: "work:kind.authorities.proposal", params: { label: facts.label }, href: `/tareas/${task.id}` };
  },
};

/** The ref a proposal's task is filed on: the proposal itself for a new record, the record for a change. */
export const proposalSubject = (p: Proposal, taskId: string): SubjectRef => (p.action === "new" ? { type: PROPOSAL_SUBJECT, id: taskId } : { type: p.recordType, id: p.recordId });

// @version v0.12.0
