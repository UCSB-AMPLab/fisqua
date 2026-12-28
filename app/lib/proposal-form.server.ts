/**
 * Record proposals from the pages people work on
 *
 * This module deals with what the description editor and the record
 * pages need of record proposals, kept out of the route modules:
 *
 *   - `proposalFromForm` reads the proposal window's fields into a new
 *     record proposal as the kind takes it
 *     (`./tasks/kinds/proposal.server.ts`): the type, the name and, for a
 *     person, surname, given names and office; for a place, its type and
 *     where it is (coordinates and radius, or a written location); the
 *     cited description (`citedFromForm`) with the name as written and
 *     the role. The kind's filing checks it.
 *   - `changeProposalFromForm` reads the "Propose a change" window of a
 *     shared record's page: each field the window offers that differs
 *     from the record as read, the version read, and the cited
 *     description by its reference code among the workspace's own.
 *   - `fileProposalFromRequest` files either through
 *     `fileMemberProposal`, as the request's person in the request's
 *     workspace.
 *   - `resubmitProposalFromRequest` resends a proposal sent back to
 *     its proposer, corrected.
 *   - `pendingProposalsFor` reads the proposals citing a description of
 *     the workspace that wait on someone, new records and changes: in
 *     review (shown with «Por aprobar» and "Waiting for review") or sent
 *     back (shown with the steward's note and "Correct and resend").
 *     `pendingProposalsForEntry` reads those citing an entry, for the
 *     project description editor.
 *
 * From the project description editor the proposal window cites the
 * entry (`citedEntryId`), and the filing is given the request's router
 * context so whoever may edit the entry's links may file it.
 *
 * Who files: a new record from the catalogue editor (records-area
 * work), a change from a record's page (authorities-area work);
 * `requestContext` tells the filing which of the two the person does.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { Tenant, User } from "../context";
import { entities, places, proposalTasks, taskEvents, tasks } from "../db/schema";
import { canWorkInArea } from "./user-access.server";
import { parseDecimal, parseRadiusMetres } from "./radius";
import { citedFromForm } from "./authority-create-form.server";
import { withFederationCapabilities } from "./tenant";
import { CHANGE_FIELDS, proposalLabel, proposalSchema, type Proposal } from "./tasks/kinds/proposal.server";
import { loadTaskActor } from "./tasks/actor.server";
import { fileMemberProposal, resubmitMemberProposal, canSeeOwnProposalOnEntry } from "./tasks/member-proposal.server";
import { canEditEntryLinks, entryEditGuards } from "./entry-links.server";

const text = (formData: FormData, name: string) => ((formData.get(name) as string | null) ?? "").trim();
/**
 * A coordinate or radius field: null when blank; a malformed value is
 * passed on as typed, so the proposal's schema refuses it, never read as
 * a removal or as its leading digits.
 */
const num = (formData: FormData, name: string): number | string | null => {
  const v = text(formData, name);
  if (v === "") return null;
  if (name === "uncertaintyM") {
    const r = parseRadiusMetres(v);
    return r.kind === "ok" ? r.metres : v;
  }
  return parseDecimal(v) ?? v;
};
const list = (formData: FormData, name: string): string[] => {
  try {
    const v = JSON.parse(text(formData, name) || "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
  } catch {
    return [];
  }
};

/** The proposal window's fields as a new record proposal (module header). */
export async function proposalFromForm(db: DrizzleD1Database<any>, tenantId: string, formData: FormData): Promise<unknown> {
  // From the project description editor the window cites the entry being described.
  const entryId = text(formData, "citedEntryId");
  const cited = entryId
    ? { entryId, nameAsWritten: text(formData, "citedNameAsWritten"), role: text(formData, "citedRole") }
    : (await citedFromForm(db, tenantId, formData)).cited;
  const type = text(formData, "recordType");
  const base = { name: text(formData, "name"), variants: list(formData, "nameVariants"), cited };
  if (type === "place") {
    const unknown = formData.get("coordinatesUnknown") === "1";
    return {
      action: "new",
      record: {
        type: "place",
        ...base,
        placeType: text(formData, "placeType") || undefined,
        coordinatesUnknown: unknown,
        latitude: unknown ? null : num(formData, "latitude"),
        longitude: unknown ? null : num(formData, "longitude"),
        precision: unknown ? null : text(formData, "coordinatePrecision") || null,
        uncertaintyM: unknown ? null : num(formData, "uncertaintyM"),
        locationText: unknown ? text(formData, "locationText") || null : null,
      },
    };
  }
  return {
    action: "new",
    record: {
      type,
      ...base,
      sortName: text(formData, "sortName") || undefined,
      surname: text(formData, "surname") || undefined,
      givenName: text(formData, "givenName") || undefined,
      office: text(formData, "office") || undefined,
    },
  };
}

/** The "Propose a change" window's fields as a change proposal (module header). */
export async function changeProposalFromForm(
  db: DrizzleD1Database<any>,
  tenantId: string,
  recordType: "entity" | "place",
  record: Record<string, unknown>,
  formData: FormData,
): Promise<unknown> {
  const { cited } = await citedFromForm(db, tenantId, formData);
  const changes: Record<string, unknown> = {};
  for (const field of CHANGE_FIELDS[recordType]) {
    if (!formData.has(field)) continue;
    if (field === "nameVariants") {
      const next = list(formData, field);
      if (JSON.stringify(next) !== (record.nameVariants ?? "[]")) changes[field] = next;
      continue;
    }
    const numeric = field === "latitude" || field === "longitude" || field === "uncertaintyM";
    const value = numeric ? num(formData, field) : text(formData, field) || null;
    if ((value ?? null) !== (record[field] ?? null)) changes[field] = value;
  }
  return { action: "change", recordType, recordId: record.id, baseUpdatedAt: Number(text(formData, "baseUpdatedAt")), changes, cited };
}

/**
 * The proposal filing context of the request's person, in the request's
 * workspace; with the request's router context, an entry may be cited by
 * whoever may edit its links (`entryEditGuards`, whose guards the filing
 * batch runs), and its proposer may resend a proposal citing an entry
 * they may still open (`canSeeOwnProposalOnEntry`).
 */
async function requestContext(db: DrizzleD1Database<any>, tenant: Tenant, user: User, routerContext?: EntryContext) {
  const t = await withFederationCapabilities(db, tenant);
  const actor = await loadTaskActor(db, t, user);
  return {
    db,
    tenant: t,
    actor,
    areas: { records: canWorkInArea(user, "records"), authorities: canWorkInArea(user, "authorities") },
    entryEditGuards: routerContext ? (entryId: string) => entryEditGuards(routerContext, entryId) : undefined,
    mayResendOnEntry: (entryId: string) => canSeeOwnProposalOnEntry(db, t, user, entryId, actor),
    now: Date.now(),
  };
}

type EntryContext = Parameters<typeof canEditEntryLinks>[0];

/** Files a proposal as the request's person, in the request's workspace. */
export async function fileProposalFromRequest(db: DrizzleD1Database<any>, tenant: Tenant, user: User, proposal: unknown, note: string, routerContext?: EntryContext) {
  return fileMemberProposal(await requestContext(db, tenant, user, routerContext), { proposal, note });
}

/** Resends a proposal sent back to the request's person, corrected. */
export async function resubmitProposalFromRequest(db: DrizzleD1Database<any>, tenant: Tenant, user: User, taskId: string, expectedWriteId: string, proposal: unknown, note: string, routerContext?: EntryContext) {
  return resubmitMemberProposal(await requestContext(db, tenant, user, routerContext), { taskId, proposal, note, expectedWriteId });
}

export interface PendingProposal {
  taskId: string;
  kind: "new" | "change";
  recordType: "entity" | "place";
  /** The proposed name, or for a change the record's name. */
  name: string;
  state: "in_review" | "sent_back";
  /** The steward's note, for a proposal sent back. */
  note: string | null;
  proposerId: string | null;
  /** The proposal as it stands, to prefill its correction. */
  proposal: Proposal;
  /** The task version shown, which a correction carries back. */
  writeId: string;
  /** The stored citation, which a correction keeps: the description and how it read when filed. */
  cited: { id: string; label: string } | null;
}

/**
 * The proposals citing the description that wait on someone (module
 * header): new records and changes, in review or sent back, a sent-back
 * one with the steward's note.
 */
export async function pendingProposalsFor(db: DrizzleD1Database<any>, tenantId: string, descriptionId: string): Promise<PendingProposal[]> {
  const rows = await db
    .select({ taskId: proposalTasks.taskId, kind: proposalTasks.kind, recordType: proposalTasks.recordType, recordId: proposalTasks.recordId, payload: proposalTasks.payload, state: tasks.state, proposerId: tasks.originUserId, writeId: tasks.writeId, citedId: proposalTasks.citedDescriptionId })
    .from(proposalTasks)
    .innerJoin(tasks, eq(tasks.id, proposalTasks.taskId))
    .where(and(eq(proposalTasks.proposerTenantId, tenantId), eq(proposalTasks.citedDescriptionId, descriptionId), inArray(tasks.state, ["in_review", "sent_back"])))
    .all();
  return pendingRows(db, rows);
}

/**
 * The new-record proposals citing an entry of the workspace that wait on
 * someone, in review or sent back, for the project description editor,
 * where they stay listed after the entry has become a description.
 */
export async function pendingProposalsForEntry(db: DrizzleD1Database<any>, tenantId: string, entryId: string): Promise<PendingProposal[]> {
  const rows = await db
    .select({ taskId: proposalTasks.taskId, kind: proposalTasks.kind, recordType: proposalTasks.recordType, recordId: proposalTasks.recordId, payload: proposalTasks.payload, state: tasks.state, proposerId: tasks.originUserId, writeId: tasks.writeId, citedId: proposalTasks.citedEntryId })
    .from(proposalTasks)
    .innerJoin(tasks, eq(tasks.id, proposalTasks.taskId))
    .where(and(eq(proposalTasks.proposerTenantId, tenantId), eq(proposalTasks.citedEntryId, entryId), inArray(tasks.state, ["in_review", "sent_back"])))
    .all();
  return pendingRows(db, rows);
}

/**
 * The change proposals of the workspace's people on a record that wait
 * on someone, in review or sent back, for the record's own page, where a
 * proposer who works in the authorities area corrects and resends one.
 */
export async function pendingChangesFor(db: DrizzleD1Database<any>, tenantId: string, recordType: "entity" | "place", recordId: string): Promise<PendingProposal[]> {
  const rows = await db
    .select({ taskId: proposalTasks.taskId, kind: proposalTasks.kind, recordType: proposalTasks.recordType, recordId: proposalTasks.recordId, payload: proposalTasks.payload, state: tasks.state, proposerId: tasks.originUserId, writeId: tasks.writeId, citedId: proposalTasks.citedDescriptionId })
    .from(proposalTasks)
    .innerJoin(tasks, eq(tasks.id, proposalTasks.taskId))
    .where(and(eq(proposalTasks.proposerTenantId, tenantId), eq(proposalTasks.recordType, recordType), eq(proposalTasks.recordId, recordId), eq(proposalTasks.kind, "change"), inArray(tasks.state, ["in_review", "sent_back"])))
    .all();
  return pendingRows(db, rows);
}

async function pendingRows(
  db: DrizzleD1Database<any>,
  rows: Array<{ taskId: string; kind: "new" | "change"; recordType: "entity" | "place"; recordId: string | null; payload: string; state: string; proposerId: string | null; writeId: string; citedId: string | null }>,
): Promise<PendingProposal[]> {
  const out: PendingProposal[] = [];
  for (const r of rows) {
    const p = proposalSchema.safeParse(JSON.parse(r.payload));
    if (!p.success) continue;
    let note: string | null = null;
    if (r.state === "sent_back") {
      note =
        (await db
          .select({ note: taskEvents.note })
          .from(taskEvents)
          .where(and(eq(taskEvents.taskId, r.taskId), eq(taskEvents.event, "sent_back")))
          .orderBy(desc(taskEvents.createdAt))
          .get())?.note ?? null;
    }
    const current = p.data.action === "change" && r.recordId ? await recordForChange(db, r.recordType, r.recordId) : null;
    out.push({
      taskId: r.taskId,
      kind: r.kind,
      recordType: r.recordType,
      name: proposalLabel(p.data, (current?.displayName as string | undefined) ?? null),
      state: r.state as "in_review" | "sent_back",
      note,
      proposerId: r.proposerId,
      proposal: p.data,
      writeId: r.writeId,
      cited: r.citedId ? { id: r.citedId, label: [p.data.citedAs?.referenceCode, p.data.citedAs?.title].filter(Boolean).join(" · ") } : null,
    });
  }
  return out;
}

/** The record a change is proposed to, as read in the workspace's scope, or null. */
export async function recordForChange(db: DrizzleD1Database<any>, recordType: "entity" | "place", id: string) {
  const table = recordType === "entity" ? entities : places;
  return ((await db.select().from(table).where(eq(table.id, id)).get()) as Record<string, unknown> | undefined) ?? null;
}

// @version v0.12.0
