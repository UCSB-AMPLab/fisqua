/**
 * Task kind — headings from a subject index
 *
 * This module deals with `authorities.heading`: a heading that a subject
 * index gives (a person, a corporate body, a family, a place or a
 * topic), for someone to decide what it is in the catalogue. The
 * heading's own facts are a row of `heading_tasks` (migration 0170), and
 * the task's subject is the heading itself (`heading`, the task's id).
 * Only a load files one (`../headings.server.ts`): `mayFile` refuses
 * every person.
 *
 * The result is one of four answers:
 *
 *   - "create": a new person, family, corporate body or place, with the
 *     minimum of every new record (`recordMinimum`), linked to the cited
 *     manuscript, and with the suggested outside matches the doer
 *     ticked, which are saved as links of the record. A record of the
 *     same name and type refuses the answer (`record_exists`) unless it
 *     says `confirmNew`: a load does not look for one, so the check is
 *     of every record and not only of those made since.
 *   - "link": the heading is a record that exists. The cited manuscript
 *     is linked to it with a role. When the index cites none, the doer
 *     may cite a description of the workspace, or none, and then the
 *     answer names the record and no link is made. A link that exists
 *     already, with the same role, is left as it is. The stored result
 *     says which of the three happened (`link`).
 *   - "topic": the heading stays a topic, in the form given. It makes no
 *     record.
 *   - "not_needed", with a reason.
 *
 * The manuscript is the one the index cites: an answer may not cite
 * another when the workspace has it (`checkResult`).
 *
 * Who finishes: an authorities admin or a workspace admin may have their
 * own answer applied (`mayApply`), and they review the others' whoever
 * is named (`mayReviewKind`). A new record that the federation shares
 * goes to its stewards (`resultScopes`); the other three answers change
 * only the workspace's own catalogue, and stay in it.
 *
 * The record and the manuscript an answer names are looked for when it is
 * submitted too, whoever reviews it (`onSubmit`).
 *
 * What the answer rests on is asked again as its batch runs: that the
 * manuscript is there, that the record is there, visible and not merged
 * away, that its link is still absent (or still there), that no record
 * has the name, and that the federation shares its records as it did
 * when the review was decided. A new record's code taken meanwhile fails
 * on its unique index. Each is a refusal, and nothing is written.
 *
 * @version v0.12.0
 */
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod/v4";
import type { Tenant } from "../../../context";
import { descriptionEntities, descriptionPlaces, descriptions, entities, externalAuthorityLinks, HEADING_TYPES, headingTasks, places, type HeadingTaskRow } from "../../../db/schema";
import { CITED_ENTRY_RECORD_HIDDEN, readCitedDescription } from "../../authority-create.server";
import { recordMinimum, isPlaceMinimum } from "../../authority-minimum";
import { resolveMintOwner, type AuthorityRecordType } from "../../authority-ownership.server";
import { composeBatchGuard, isBatchGuardError } from "../../batch-guard.server";
import { entityLinkInsertOrFail, isRefusedLinkRole, placeLinkInsertOrFail } from "../../link-roles.server";
import { ofTenant, ofWorkspaceOrShared } from "../by-id";
import { TaskHookRefusal, type HookContext, type SubjectFacts, type SubjectLabel, type TaskKindContract } from "../contract";
import { composeNameStillFree, composeNewRecord, MINT_SHARING_GONE, namesRefusal, readNames } from "../new-record.server";
import { mayApplyProposal } from "./proposal.server";

export const HEADING_KIND = "authorities.heading";
export const HEADING_SUBJECT = "heading";

const trimmed = (max: number) => z.string().trim().min(1).max(max);
/** An optional text, absent when it is blank or null. */
const optional = (max: number) => z.preprocess((v) => (v === null || (typeof v === "string" && v.trim() === "") ? undefined : v), trimmed(max).optional());

/** An outside record a load suggests for a heading. */
const candidateSchema = z.object({ scheme: z.enum(["lcnaf", "lcsh", "geonames"]), id: trimmed(200), label: trimmed(500) });
export type HeadingCandidate = z.infer<typeof candidateSchema>;

/** A heading as a load gives it. */
export const headingSchema = z.object({
  heading: trimmed(500),
  proposedType: z.enum(HEADING_TYPES),
  proposedName: optional(500),
  sortName: optional(500),
  proposedRole: optional(100),
  /** The reference code of the manuscript the index cites. */
  evidenceRef: optional(255),
  externalCandidates: z.array(candidateSchema).max(50).optional(),
  uncertain: z.boolean().optional(),
});
export interface HeadingInput {
  heading: string;
  proposedType: (typeof HEADING_TYPES)[number];
  proposedName?: string | null;
  sortName?: string | null;
  proposedRole?: string | null;
  evidenceRef?: string | null;
  externalCandidates?: HeadingCandidate[];
  uncertain?: boolean;
}

const createAnswer = z.object({
  answer: z.literal("create"),
  record: recordMinimum,
  external: z.array(candidateSchema.pick({ scheme: true, id: true })).max(50).optional(),
  /** The doer confirms a new record although one of the same name exists. */
  confirmNew: z.boolean().optional(),
});
const linkAnswer = z.object({
  answer: z.literal("link"),
  recordType: z.enum(["entity", "place"]),
  recordId: trimmed(100),
  cited: z.object({ descriptionId: trimmed(100), role: trimmed(100), nameAsWritten: optional(500) }).optional(),
  /** Written when the answer is applied: whether the manuscript's link was made, was there already, or there was no manuscript. */
  link: z.enum(["made", "present", "none"]).optional(),
});
const topicAnswer = z.object({ answer: z.literal("topic"), name: trimmed(500) });
const notNeededAnswer = z.object({ answer: z.literal("not_needed"), reason: trimmed(2000) });

const resultSchema = z.discriminatedUnion("answer", [createAnswer, linkAnswer, topicAnswer, notNeededAnswer]);
export type HeadingResult = z.infer<typeof resultSchema>;
type CreateAnswer = z.infer<typeof createAnswer>;
type LinkAnswer = z.infer<typeof linkAnswer>;

const CITED_GONE = "heading_cited_gone";
const RECORD_GONE = "heading_record_gone";
const LINK_MOVED = "heading_link_moved";

/** The heading of a task of the workspace, or null. */
export async function readHeadingRow(db: DrizzleD1Database<any>, tenantId: string, taskId: string): Promise<HeadingTaskRow | null> {
  return (await db.select().from(headingTasks).where(and(eq(headingTasks.taskId, taskId), eq(headingTasks.tenantId, tenantId))).get()) ?? null;
}

/** The outside matches a heading's row holds, each one that is whole. */
export function candidatesOf(row: Pick<HeadingTaskRow, "externalCandidates">): HeadingCandidate[] {
  const held: unknown = JSON.parse(row.externalCandidates);
  return (Array.isArray(held) ? held : []).flatMap((c) => {
    const parsed = candidateSchema.safeParse(c);
    return parsed.success ? [parsed.data] : [];
  });
}

const factsOf = (taskId: string, row: Pick<HeadingTaskRow, "heading" | "citedDescriptionId">): SubjectFacts => ({
  ref: { type: HEADING_SUBJECT, id: taskId },
  scope: "workspace",
  volumeDescriptionId: null,
  records: row.citedDescriptionId ? [{ type: "description", id: row.citedDescriptionId, access: "read" }] : [],
  label: row.heading,
});

/** True while a record is there for the workspace: its own or its federation's, and not merged away. */
const recordHere = (tenant: Tenant, type: AuthorityRecordType, id: string): SQL => {
  const table = type === "entity" ? entities : places;
  return sql`EXISTS (SELECT 1 FROM ${table} WHERE ${and(eq(table.id, id), isNull(table.mergedInto), ofWorkspaceOrShared(table, tenant))})`;
};

/** True while the description is linked to the record with the role. */
const linkHere = (type: AuthorityRecordType, recordId: string, descriptionId: string, role: string): SQL =>
  type === "entity"
    ? sql`EXISTS (SELECT 1 FROM ${descriptionEntities} WHERE ${and(eq(descriptionEntities.descriptionId, descriptionId), eq(descriptionEntities.entityId, recordId), eq(descriptionEntities.role, role as never), isNull(descriptionEntities.relatedTo))})`
    : sql`EXISTS (SELECT 1 FROM ${descriptionPlaces} WHERE ${and(eq(descriptionPlaces.descriptionId, descriptionId), eq(descriptionPlaces.placeId, recordId), eq(descriptionPlaces.role, role as never))})`;

const ask = async (db: DrizzleD1Database<any>, condition: SQL): Promise<boolean> => Number((await db.get<{ ok: number }>(sql`SELECT ${condition} AS ok`))?.ok) === 1;

/** The guard that the cited description is still the workspace's. */
const citedHere = (db: DrizzleD1Database<any>, tenant: Tenant, id: string) =>
  composeBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${descriptions} WHERE ${and(eq(descriptions.id, id), ofTenant(descriptions.tenantId, tenant.id))})`, CITED_GONE);

type Ctx = HookContext<HeadingResult>;

/** Names the record of the answer on the heading's row. */
const nameRecord = (db: DrizzleD1Database<any>, ctx: Ctx, recordType: AuthorityRecordType, recordId: string) =>
  db.update(headingTasks).set({ recordType, recordId }).where(eq(headingTasks.taskId, ctx.task.id));

async function composeCreate(db: DrizzleD1Database<any>, ctx: Ctx, row: HeadingTaskRow, result: CreateAnswer): Promise<BatchItem<"sqlite">[]> {
  const { record } = result;
  const { tenant } = ctx;
  const cited = await readCitedDescription(db, record.cited.descriptionId ?? "", [tenant.id]);
  if (!cited) throw new TaskHookRefusal("subject_not_found", "cited_description");
  // Every record of the name is looked for, however old, with its accents folded.
  const names = result.confirmNew ? null : await readNames(db, tenant, record, 0);
  if (names?.taken) throw new TaskHookRefusal("record_exists");
  if (names) ctx.whenRefused(async (err) => namesRefusal(db, tenant, record, 0, err));
  // The owner the review was decided for (`resultScopes`); the guard below refuses it once the sharing has changed.
  const owner = ctx.facts.scope === "federation" ? null : tenant.id;
  const recordType = isPlaceMinimum(record) ? "place" : "entity";
  const made = await composeNewRecord(db, {
    tenant,
    owner,
    record,
    linkTo: undefined,
    citedDates: cited,
    journal: { userId: ctx.journal.userId, now: ctx.now, taskId: ctx.task.id, reviewedBy: ctx.journal.reviewedBy, note: ctx.note },
  });
  const ticked = candidatesOf(row).filter((c) => result.external?.some((e) => e.scheme === c.scheme && e.id === c.id));
  return [
    citedHere(db, tenant, cited.id),
    composeBatchGuard(
      db,
      sql`${owner === null ? sql`` : sql`NOT `}EXISTS (SELECT 1 FROM federations WHERE id = ${tenant.federationId} AND shared_authorities_enabled = 1)`,
      MINT_SHARING_GONE,
    ),
    ...(names ? [composeNameStillFree(db, tenant, record, 0, names)] : []),
    ...made.items,
    ...ticked.map((c) =>
      db
        .insert(externalAuthorityLinks)
        .values({
          id: crypto.randomUUID(),
          federationId: tenant.federationId,
          recordType,
          recordId: made.id,
          scheme: c.scheme,
          externalId: c.id,
          matchedLabel: c.label,
          matchedBy: "reconciled-confirmed",
          decisionId: null,
          status: "active",
          createdAt: ctx.now,
          updatedAt: ctx.now,
        })
        .onConflictDoNothing(),
    ),
    nameRecord(db, ctx, recordType, made.id),
  ];
}

/** Refuses an answer that names a record or a manuscript that is not there, when it is submitted and as its batch runs. */
async function composeNamed(db: DrizzleD1Database<any>, ctx: Ctx): Promise<BatchItem<"sqlite">[]> {
  const result = ctx.result!;
  if (result.answer === "topic" || result.answer === "not_needed") return [];
  const items: BatchItem<"sqlite">[] = [];
  if (result.answer === "link") {
    const here = recordHere(ctx.tenant, result.recordType, result.recordId);
    if (!(await ask(db, here))) throw new TaskHookRefusal("record_changed", "record");
    items.push(composeBatchGuard(db, here, RECORD_GONE));
  }
  const cited = result.answer === "create" ? result.record.cited.descriptionId : result.cited?.descriptionId;
  if (cited) items.push(citedHere(db, ctx.tenant, cited));
  return items;
}

async function composeLink(db: DrizzleD1Database<any>, ctx: Ctx, result: LinkAnswer): Promise<BatchItem<"sqlite">[]> {
  const { tenant } = ctx;
  const { recordType, recordId, cited } = result;
  if (!(await ask(db, recordHere(tenant, recordType, recordId)))) throw new TaskHookRefusal("record_changed", "record");
  const items: BatchItem<"sqlite">[] = [composeBatchGuard(db, recordHere(tenant, recordType, recordId), RECORD_GONE)];
  if (!cited) {
    ctx.amendResult({ link: "none" });
    return [...items, nameRecord(db, ctx, recordType, recordId)];
  }
  if (!(await readCitedDescription(db, cited.descriptionId, [tenant.id]))) throw new TaskHookRefusal("subject_not_found", "cited_description");
  const present = linkHere(recordType, recordId, cited.descriptionId, cited.role);
  const held = await ask(db, present);
  ctx.amendResult({ link: held ? "present" : "made" });
  items.push(citedHere(db, tenant, cited.descriptionId), composeBatchGuard(db, held ? present : sql`NOT ${present}`, LINK_MOVED));
  if (!held) {
    const link = { id: crypto.randomUUID(), descriptionId: cited.descriptionId, role: cited.role, createdAt: ctx.now };
    const journal = { userId: ctx.journal.userId, now: ctx.now, note: ctx.note, taskId: ctx.task.id, reviewedBy: ctx.journal.reviewedBy };
    items.push(
      ...(recordType === "entity"
        ? entityLinkInsertOrFail(db, tenant.federationId, { ...link, entityId: recordId, nameAsRecorded: cited.nameAsWritten ?? null }, journal)
        : placeLinkInsertOrFail(db, tenant.federationId, { ...link, placeId: recordId }, journal)),
    );
  }
  return [...items, nameRecord(db, ctx, recordType, recordId)];
}

/** The refusal a failed batch stands for, or null when it is none of the kind's own. */
async function refusalOf(err: unknown): Promise<TaskHookRefusal | null> {
  if (isBatchGuardError(err, CITED_GONE)) return new TaskHookRefusal("subject_not_found", "cited_description");
  if (isBatchGuardError(err, RECORD_GONE)) return new TaskHookRefusal("record_changed", "record");
  if (isBatchGuardError(err, LINK_MOVED)) return new TaskHookRefusal("record_changed", "link");
  if (isBatchGuardError(err, MINT_SHARING_GONE) || isBatchGuardError(err, CITED_ENTRY_RECORD_HIDDEN)) return new TaskHookRefusal("record_changed", "sharing");
  if (isRefusedLinkRole(err)) return new TaskHookRefusal("evidence_refused", "role");
  if (/UNIQUE constraint failed/.test(String(err))) return new TaskHookRefusal("record_changed", "code");
  return null;
}

export const headingKind: TaskKindContract<HeadingResult> = {
  kind: HEADING_KIND,
  labelKey: "work:kind.authorities.heading",
  module: "authorities",
  requires: ["authorities"],
  subjectTypes: [HEADING_SUBJECT],
  review: "first",
  oneOpenPerSubject: true,
  volunteers: false,
  closedToVolunteers: true,
  releaseNote: "required",
  result: resultSchema as unknown as z.ZodType<HeadingResult> as never,

  // A load files headings, and a program is always let (`../policy.ts`).
  mayFile() {
    return false;
  },

  mayApply(actor, facts) {
    return mayApplyProposal(actor, facts);
  },

  mayReviewKind(actor) {
    return actor.isWorkspaceAdmin || actor.areaAdmin.has("authorities");
  },

  async resultScopes(db, tenant, results) {
    const shares = results.some((r) => r.answer === "create") && (await resolveMintOwner(db, tenant)) === null;
    return results.map((r) => (shares && r.answer === "create" ? "federation" : "workspace"));
  },

  async readSubject(db, tenant, ref, context) {
    if (ref.type !== HEADING_SUBJECT) return null;
    const row = (context?.payload as Pick<HeadingTaskRow, "heading" | "citedDescriptionId"> | undefined) ?? (await readHeadingRow(db, tenant.id, ref.id));
    return row ? factsOf(ref.id, row) : null;
  },

  async checkResult(db, task, result) {
    if (result.answer === "topic" || result.answer === "not_needed") return [];
    const row = await readHeadingRow(db, task.tenantId, task.id);
    if (!row) return ["the heading cannot be read"];
    const problems: string[] = [];
    const cited = result.answer === "create" ? result.record.cited : result.cited;
    if (result.answer === "create") {
      if (result.record.cited.entryId) problems.push("a heading cites a description");
      const known = candidatesOf(row);
      if (result.external?.some((e) => !known.some((c) => c.scheme === e.scheme && c.id === e.id))) problems.push("an outside match is not one of the heading's");
    }
    if (row.citedDescriptionId) {
      if (cited?.descriptionId !== row.citedDescriptionId) problems.push("the manuscript is the one the index cites");
    } else if (cited?.descriptionId && !(await readCitedDescription(db, cited.descriptionId, [task.tenantId]))) {
      problems.push("the manuscript is not of the workspace");
    }
    return problems;
  },

  async onSubmit(db, ctx) {
    ctx.whenRefused(refusalOf);
    return composeNamed(db, ctx);
  },

  async onApply(db, ctx) {
    const result = ctx.result!;
    if (result.answer === "topic" || result.answer === "not_needed") return [];
    const row = await readHeadingRow(db, ctx.tenant.id, ctx.task.id);
    if (!row) throw new TaskHookRefusal("subject_not_found");
    ctx.whenRefused(refusalOf);
    return result.answer === "create" ? composeCreate(db, ctx, row, result) : composeLink(db, ctx, result);
  },

  async labelSubjects(db, tenantId, ids) {
    const rows = await db
      .select({ id: headingTasks.taskId, label: headingTasks.heading, code: headingTasks.citedRef })
      .from(headingTasks)
      .where(and(ofTenant(headingTasks.tenantId, tenantId), sql`${headingTasks.taskId} IN (SELECT value FROM json_each(${JSON.stringify([...new Set(ids)])}))`))
      .all();
    return new Map<string, SubjectLabel>(rows.map((r) => [r.id, { label: r.label, code: r.code }]));
  },

  card(facts, task) {
    return { titleKey: "work:kind.authorities.heading", params: { label: facts.label }, href: `/tareas/${task.id}` };
  },
};

// @version v0.12.0
