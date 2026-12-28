/**
 * People and places linked to entries
 *
 * This module deals with the links between an entry (a document a
 * cataloguer describes in a project, before Fisqua creates its catalogue
 * description) and the people, families, corporate bodies and places it
 * names: the rows of `entry_entities` and `entry_places` (migration
 * 0155). They mirror the description links without relation sides. When
 * Fisqua creates the entry's description, the description creation
 * batch copies them to the description (`../promote/promote.server.ts`).
 *
 *   - `entryLinkAccess` and `canEditEntryLinks` decide who may add,
 *     change and remove an entry's links: whoever may edit the entry in
 *     the project description editor, under the editor's own rule. That
 *     is the task's doer while they hold it, an admin or a project lead,
 *     with the entry in progress (or not yet started, with the task
 *     held), and no description created from it yet. A volunteer must
 *     hold a task that covers the entry for work. Anyone else, a
 *     Reviewer reviewing the entry included, reads the links only. The
 *     access answer carries the guards every write runs first: for a
 *     doer, that the task is still theirs (`TASK_NOT_HELD`); for anyone,
 *     that the entry is still in progress, or not yet started with the
 *     task read still held, and has no description
 *     (`composeEntryDescribed`, `ENTRY_NOT_EDITABLE`). A release, reassignment,
 *     submission, approval or description creation between the check and
 *     the write makes the write fail. Filing a record proposal from the
 *     entry runs the same guards (`../tasks/member-proposal.server.ts`).
 *   - One exception (`mode: "role_fix"`): on an approved entry with no
 *     description yet, an admin or a project lead may change the role of
 *     a link whose role the federation no longer approves, and remove a
 *     link to a record no longer available in the workspace
 *     (`composeLinkRecordHidden`), and nothing else, so the description
 *     creation that refuses the role or the link can go ahead once its
 *     task is resubmitted.
 *   - `composeEntryEntityLink` and `composeEntryPlaceLink` return the
 *     insert of a new link for the caller's batch, after a guard that the
 *     record is still one available in the workspace and has not been merged
 *     away (`ENTRY_LINK_RECORD_GONE`). The role is written as the
 *     federation's approved code or NULL, so a role the list does not
 *     approve at the moment of the write fails the batch on the role
 *     column's NOT NULL constraint (`isRefusedLinkRole`). A new person
 *     link goes after the entry's last one (the highest order plus one).
 *     The project editor's save path and a proposal's approval both use
 *     them; the approval passes its task as `proposalTaskId`.
 *   - `composeEntryLinkUpdate` and `composeEntryLinkRemove` return an
 *     UPDATE or DELETE guarded on the link as the person read it, each
 *     followed by a guard that one row moved (`ENTRY_LINK_CHANGED`), so
 *     a link changed, repointed or removed since the read is refused.
 *     The values as read are every field a person sees, the record
 *     included (`parseEntryLinkAsRead` refuses a token missing any). A
 *     changed role must be the link's own or an approved one. An update
 *     clears the link's `proposal_task_id`: only a link a proposal's
 *     approval wrote and nobody has touched since is left out of the
 *     description creation's fingerprint. Removing such a link moves the
 *     entry's `updated_at`, which a pending creation checks.
 *   - `composeEntryLinkReorder` gives an entry's person links the order
 *     the person asked for, 0 to n-1, in one statement, after a guard
 *     that the order is still the one they saw.
 *   - `readEntryLinks` reads an entry's links with the records' names,
 *     each with its fields as read (`asRead`), which the page sends back
 *     with an edit or a removal. A link to a record not available in
 *     the workspace is left out; `readHiddenEntryLinks` reads those, and
 *     the links to records merged away, each with only its id and an
 *     opaque token, for the page to show unnamed with a removal. The
 *     removal sends the token back, and `hiddenLinkAsRead` gives the
 *     fields it stands for while the link is unchanged.
 *
 *   - `countRecordEntryLinks` counts the entry links to a person or
 *     place in every workspace, which a deletion refuses while any
 *     exist; `readRecordEntryLinks` lists the acting workspace's, with
 *     the entry's title, the role and its volume's code, for the split
 *     page, naming only the entries the person may open.
 *
 * Entries are not published records, so these writes leave no row in
 * the stewardship journal; the description's journal starts with the
 * `link` rows the carry-over writes.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { and, asc, eq, sql, type SQL } from "drizzle-orm";
import { entities, entries, entryEntities, entryPlaces, places, type EntryEntityRow, type EntryPlaceRow } from "../db/schema";
import { roleKeptOrApprovedSql, type LinkRoleList } from "./link-roles.server";
import { composeBatchGuard } from "./batch-guard.server";
import { nextVersionSql } from "./record-version.server";
import { officeOf } from "./link-attributes.server";
import type { AttributionCertainty } from "./validation/enums";
import type { Tenant, User } from "../context";
import type { TaskRow } from "../db/schema";

/** The guard code of an update or removal whose link changed since it was read. */
export const ENTRY_LINK_CHANGED = "entry_link_changed";
/** The guard code of a write on an entry no longer open to editing. */
export const ENTRY_NOT_EDITABLE = "entry_not_editable";
/** The guard code of an admin's or a lead's write whose access was taken away since the check. */
export const ENTRY_ACCESS_GONE = "entry_access_gone";
/** The guard code of a new link to a record merged away or out of sight. */
export const ENTRY_LINK_RECORD_GONE = "entry_link_record_gone";

/** The description statuses in which an entry's links may be edited. */
const EDITABLE_STATUSES = ["unassigned", "in_progress"] as const;

export type EntryLinkKind = "entity" | "place";

/** The approved code itself, or NULL: the role an insert writes. */
function approvedCodeSql(federationId: string, list: LinkRoleList, code: string): SQL {
  return sql`(select "code" from "vocabulary_values" where "federation_id" = ${federationId} and "list" = ${list} and "code" = ${code} and "status" = 'approved')`;
}

// ---------------------------------------------------------------------------
// Who may edit
// ---------------------------------------------------------------------------

type Ctx = { get: (key: any) => any; cloudflare: { env: { DB: D1Database } } };

export type EntryLinkAccess =
  | { ok: false }
  | {
      ok: true;
      /** `edit`: every move; `role_fix`: only a refused role's change on an approved entry (module header). */
      mode: "edit" | "role_fix";
      entry: typeof entries.$inferSelect;
      task: TaskRow | null;
      user: User;
      tenant: Tenant;
      /** The guards every write runs first (module header). */
      guards: BatchItem<"sqlite">[];
    };

/** The guard that the entry is still in a status that allows the access's writes, with no description. */
export function composeEntryEditable(db: DrizzleD1Database<any>, entryId: string, statuses: readonly string[] = EDITABLE_STATUSES): BatchItem<"sqlite"> {
  return composeBatchGuard(
    db,
    sql`EXISTS (SELECT 1 FROM ${entries} WHERE ${entries.id} = ${entryId} AND ${entries.promotedDescriptionId} IS NULL AND ${entries.descriptionStatus} IN (SELECT value FROM json_each(${JSON.stringify(statuses)})))`,
    ENTRY_NOT_EDITABLE,
  );
}

/**
 * The guard that the entry is still described, as `entryLinkAccess`
 * decides it: in progress, or unassigned while its description task (the
 * one read, `heldTaskId`) is still held. No description either.
 */
export function composeEntryDescribed(db: DrizzleD1Database<any>, entryId: string, heldTaskId: string | null): BatchItem<"sqlite"> {
  const held = heldTaskId
    ? sql`OR (${entries.descriptionStatus} = 'unassigned' AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = ${heldTaskId} AND t.state IN ('assigned', 'in_progress', 'sent_back')))`
    : sql``;
  return composeBatchGuard(
    db,
    sql`EXISTS (SELECT 1 FROM ${entries} WHERE ${entries.id} = ${entryId} AND ${entries.promotedDescriptionId} IS NULL AND (${entries.descriptionStatus} = 'in_progress' ${held}))`,
    ENTRY_NOT_EDITABLE,
  );
}

/** Whether the person may edit the entry's links now, with what a write needs (module header). */
export async function entryLinkAccess(db: DrizzleD1Database<any>, context: Ctx, entryId: string): Promise<EntryLinkAccess> {
  const { userContext, tenantContext } = await import("../context");
  const { hasCapability } = await import("./tenant");
  const user: User = context.get(userContext);
  const tenant: Tenant = context.get(tenantContext);
  if (!hasCapability(tenant, "work_system") || !hasCapability(tenant, "authorities")) return { ok: false };
  const { requireDescriptionAccess } = await import("./permissions.server");
  const { requireVolunteerTaskAccess } = await import("./volunteer.server");
  const { composeTaskHeld } = await import("./tasks/subject-guard.server");
  try {
    const { entry, memberships, accessLevel, task } = await requireDescriptionAccess(db, tenant, entryId, user);
    if (entry.tenantId !== tenant.id || entry.promotedDescriptionId !== null) return { ok: false };
    const isLead = memberships.some((m) => m.role === "lead");
    // The admin access or the lead membership the write is allowed on, still held as the batch runs.
    const { composeAdminHeld, composeLeadHeld } = await import("./privilege-guards.server");
    const privilege = () =>
      user.isAdmin
        ? composeAdminHeld(db, { userId: user.id }, tenant, ENTRY_ACCESS_GONE)
        : composeLeadHeld(db, { userId: user.id }, tenant, entry.volumeId, ENTRY_ACCESS_GONE);
    // An approved entry: only a refused role's change, by an admin or a lead.
    if (entry.descriptionStatus === "approved") {
      if (!user.isAdmin && !isLead) return { ok: false };
      return { ok: true, mode: "role_fix", entry, task, user, tenant, guards: [privilege(), composeEntryEditable(db, entry.id, ["approved"])] };
    }
    await requireVolunteerTaskAccess(db, context, [{ type: "entry", id: entry.id, needed: "work" }]);
    if (accessLevel !== "edit") return { ok: false };
    const held = task !== null && ["assigned", "in_progress", "sent_back"].includes(task.state);
    const described = entry.descriptionStatus === "in_progress" || (entry.descriptionStatus === "unassigned" && held);
    if (!described) return { ok: false };
    const guards = [composeEntryDescribed(db, entry.id, held ? task!.id : null)];
    if (user.isAdmin || isLead) guards.unshift(privilege());
    else if (task) guards.unshift(composeTaskHeld(db, task, user.id, "edit"));
    return { ok: true, mode: "edit", entry, task, user, tenant, guards };
  } catch (e) {
    if (e instanceof Response) return { ok: false };
    throw e;
  }
}

/** The guards a write on the entry runs first, when the request's person may edit its links; null otherwise. */
export async function entryEditGuards(context: Ctx, entryId: string): Promise<BatchItem<"sqlite">[] | null> {
  const { drizzle } = await import("drizzle-orm/d1");
  const access = await entryLinkAccess(drizzle(context.cloudflare.env.DB), context, entryId);
  return access.ok && access.mode === "edit" ? access.guards : null;
}

/** Whether the request's person may edit the entry's links, every move (module header). */
export async function canEditEntryLinks(context: Ctx, entryId: string): Promise<boolean> {
  const { drizzle } = await import("drizzle-orm/d1");
  const access = await entryLinkAccess(drizzle(context.cloudflare.env.DB), context, entryId);
  return access.ok && access.mode === "edit";
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export interface EntryEntityLinkInput {
  federationId: string;
  tenantId: string;
  entryId: string;
  entityId: string;
  role: string;
  roleNote?: string | null;
  roleRaw?: string | null;
  nameAsRecorded?: string | null;
  honorific?: string | null;
  attributes?: string;
  attributionCertainty?: AttributionCertainty | null;
  sequence?: number;
  proposalTaskId?: string | null;
  createdAt: number;
  id?: string;
}

export interface EntryPlaceLinkInput {
  federationId: string;
  tenantId: string;
  entryId: string;
  placeId: string;
  role: string;
  roleNote?: string | null;
  roleRaw?: string | null;
  attributionCertainty?: AttributionCertainty | null;
  proposalTaskId?: string | null;
  createdAt: number;
  id?: string;
}

/** The guard that a record a new link names is still one available in the workspace, not merged away. */
function composeRecordLinkable(db: DrizzleD1Database<any>, kind: EntryLinkKind, recordId: string, federationId: string, tenantId: string): BatchItem<"sqlite"> {
  const table = kind === "entity" ? entities : places;
  return composeBatchGuard(
    db,
    sql`EXISTS (SELECT 1 FROM ${table} WHERE ${table.id} = ${recordId} AND ${table.mergedInto} IS NULL AND ${table.federationId} = ${federationId}
      AND (${table.tenantId} IS NULL OR ${table.tenantId} = ${tenantId}))`,
    ENTRY_LINK_RECORD_GONE,
  );
}

/** A new entry–person link for the caller's batch; a role the list does not approve fails the batch. */
export function composeEntryEntityLink(db: DrizzleD1Database<any>, input: EntryEntityLinkInput): BatchItem<"sqlite">[] {
  const nextSequence = sql`(SELECT COALESCE(MAX(${entryEntities.sequence}) + 1, 0) FROM ${entryEntities} WHERE ${entryEntities.entryId} = ${input.entryId})`;
  return [
    composeRecordLinkable(db, "entity", input.entityId, input.federationId, input.tenantId),
    db.insert(entryEntities).values({
      id: input.id ?? crypto.randomUUID(),
      tenantId: input.tenantId,
      entryId: input.entryId,
      entityId: input.entityId,
      role: approvedCodeSql(input.federationId, "entity_role", input.role) as unknown as EntryEntityRow["role"],
      roleNote: input.roleNote ?? null,
      roleRaw: input.roleRaw ?? null,
      sequence: (input.sequence ?? nextSequence) as unknown as number,
      honorific: input.honorific ?? null,
      nameAsRecorded: input.nameAsRecorded ?? null,
      attributes: input.attributes ?? "{}",
      attributionCertainty: input.attributionCertainty ?? null,
      proposalTaskId: input.proposalTaskId ?? null,
      createdAt: input.createdAt,
    }),
  ];
}

/** A new entry–place link for the caller's batch; a role the list does not approve fails the batch. */
export function composeEntryPlaceLink(db: DrizzleD1Database<any>, input: EntryPlaceLinkInput): BatchItem<"sqlite">[] {
  return [
    composeRecordLinkable(db, "place", input.placeId, input.federationId, input.tenantId),
    db.insert(entryPlaces).values({
      id: input.id ?? crypto.randomUUID(),
      tenantId: input.tenantId,
      entryId: input.entryId,
      placeId: input.placeId,
      role: approvedCodeSql(input.federationId, "place_role", input.role) as unknown as EntryPlaceRow["role"],
      roleNote: input.roleNote ?? null,
      roleRaw: input.roleRaw ?? null,
      attributionCertainty: input.attributionCertainty ?? null,
      proposalTaskId: input.proposalTaskId ?? null,
      createdAt: input.createdAt,
    }),
  ];
}

/** The fields of a link a person may change, as read and as written. */
export const ENTITY_LINK_FIELDS = ["role", "roleNote", "sequence", "honorific", "nameAsRecorded", "attributes", "attributionCertainty"] as const;
export const PLACE_LINK_FIELDS = ["role", "roleNote", "attributionCertainty"] as const;
export type EntryLinkFields = Partial<Record<(typeof ENTITY_LINK_FIELDS)[number] | "entityId" | "placeId", string | number | null>>;

const tableOf = (kind: EntryLinkKind) => (kind === "entity" ? entryEntities : entryPlaces);
const fieldsOf = (kind: EntryLinkKind): readonly string[] => (kind === "entity" ? ENTITY_LINK_FIELDS : PLACE_LINK_FIELDS);
/** Every field the values as read carry: the record and the fields a person sees. */
const asReadFieldsOf = (kind: EntryLinkKind): readonly string[] => [kind === "entity" ? "entityId" : "placeId", ...fieldsOf(kind)];

/** The values as read, posted as JSON; null when malformed or missing any field (module header). */
export function parseEntryLinkAsRead(kind: EntryLinkKind, raw: unknown): EntryLinkFields | null {
  if (typeof raw !== "string") return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  for (const f of asReadFieldsOf(kind)) {
    if (!(f in v)) return null;
    const x = v[f];
    if (x !== null && typeof x !== "string" && typeof x !== "number") return null;
  }
  if (typeof v[kind === "entity" ? "entityId" : "placeId"] !== "string" || typeof v.role !== "string") return null;
  return v as EntryLinkFields;
}

/** The link's own row, on its entry, at every value read. */
function asReadSql(kind: EntryLinkKind, linkId: string, entryId: string, asRead: EntryLinkFields): SQL {
  const table = tableOf(kind) as any;
  const parts: SQL[] = [eq(table.id, linkId), eq(table.entryId, entryId)];
  for (const f of asReadFieldsOf(kind)) parts.push(sql`${table[f]} IS ${(asRead as Record<string, unknown>)[f] ?? null}`);
  return and(...parts)!;
}

/** An update of a link, guarded on the link as read, and the guard that it moved (module header). */
export function composeEntryLinkUpdate(
  db: DrizzleD1Database<any>,
  input: { federationId: string; kind: EntryLinkKind; linkId: string; entryId: string; asRead: EntryLinkFields; changes: EntryLinkFields },
): BatchItem<"sqlite">[] {
  const table = tableOf(input.kind) as any;
  // A person's change takes the link out of the fingerprint exemption (module header).
  const set: Record<string, unknown> = { proposalTaskId: null };
  for (const f of fieldsOf(input.kind)) if (f in input.changes) set[f] = (input.changes as Record<string, unknown>)[f] ?? null;
  const where: SQL[] = [asReadSql(input.kind, input.linkId, input.entryId, input.asRead)];
  if (typeof input.changes.role === "string") {
    where.push(roleKeptOrApprovedSql(table.role, input.federationId, input.kind === "entity" ? "entity_role" : "place_role", input.changes.role));
  }
  return [db.update(table).set(set).where(and(...where)), composeBatchGuard(db, sql`changes() = 1`, ENTRY_LINK_CHANGED)];
}

/** An entry's person links in the order asked for, guarded on the order seen (module header). */
export function composeEntryLinkReorder(db: DrizzleD1Database<any>, input: { entryId: string; tenantId: string; seen: readonly string[]; order: readonly string[] }): BatchItem<"sqlite">[] {
  const seen = JSON.stringify(input.seen);
  const order = JSON.stringify(input.order);
  return [
    composeBatchGuard(
      db,
      sql`(SELECT json_group_array(id) FROM (SELECT ${entryEntities.id} AS id FROM ${entryEntities} WHERE ${entryEntities.entryId} = ${input.entryId} AND ${entryEntities.tenantId} = ${input.tenantId}
        ORDER BY ${entryEntities.sequence}, ${entryEntities.createdAt}, ${entryEntities.id})) = ${seen}`,
      ENTRY_LINK_CHANGED,
    ),
    db
      .update(entryEntities)
      .set({ sequence: sql`(SELECT CAST(o.key AS INTEGER) FROM json_each(${order}) o WHERE o.value = ${entryEntities.id})` as unknown as number, proposalTaskId: null })
      .where(and(eq(entryEntities.entryId, input.entryId), sql`${entryEntities.id} IN (SELECT value FROM json_each(${order}))`)),
  ];
}

/** The removal of a link, guarded on the link as read, and the guard that it went (module header). */
export function composeEntryLinkRemove(db: DrizzleD1Database<any>, input: { kind: EntryLinkKind; linkId: string; entryId: string; asRead: EntryLinkFields }): BatchItem<"sqlite">[] {
  const table = tableOf(input.kind) as any;
  const asRead = asReadSql(input.kind, input.linkId, input.entryId, input.asRead);
  return [
    // A link a proposal approval wrote is outside the fingerprint: its removal moves the entry's version instead.
    db
      .update(entries)
      .set({ updatedAt: nextVersionSql(entries.updatedAt) })
      .where(and(eq(entries.id, input.entryId), sql`EXISTS (SELECT 1 FROM ${table} WHERE ${asRead} AND ${table.proposalTaskId} IS NOT NULL)`)),
    db.delete(table).where(asRead),
    composeBatchGuard(db, sql`changes() = 1`, ENTRY_LINK_CHANGED),
  ];
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export interface EntryEntityLink {
  id: string;
  entryId: string;
  entityId: string;
  role: string;
  roleNote: string | null;
  sequence: number;
  honorific: string | null;
  nameAsRecorded: string | null;
  attributes: string;
  /** The office in the link's attributes. */
  function: string | null;
  attributionCertainty: string | null;
  proposalTaskId: string | null;
  createdAt: number;
  entityDisplayName: string;
  entityCode: string | null;
  /** The link's fields as read, JSON, which an edit or a removal sends back. */
  asRead: string;
}

export interface EntryPlaceLink {
  id: string;
  entryId: string;
  placeId: string;
  role: string;
  roleNote: string | null;
  attributionCertainty: string | null;
  proposalTaskId: string | null;
  createdAt: number;
  placeLabel: string;
  placeDisplayName: string;
  placeCode: string | null;
  /** The link's fields as read, JSON, which an edit or a removal sends back. */
  asRead: string;
}

/** An entry's links to records available in the workspace, with the records' names, in order. */
export async function readEntryLinks(
  db: DrizzleD1Database<any>,
  tenant: { id: string; federationId: string },
  entryId: string,
): Promise<{ entities: EntryEntityLink[]; places: EntryPlaceLink[] }> {
  const { authorityScope } = await import("./authority-ownership.server");
  const tenantId = tenant.id;
  const people = await db
    .select({
      id: entryEntities.id,
      entryId: entryEntities.entryId,
      entityId: entryEntities.entityId,
      role: entryEntities.role,
      roleNote: entryEntities.roleNote,
      sequence: entryEntities.sequence,
      honorific: entryEntities.honorific,
      nameAsRecorded: entryEntities.nameAsRecorded,
      attributes: entryEntities.attributes,
      attributionCertainty: entryEntities.attributionCertainty,
      proposalTaskId: entryEntities.proposalTaskId,
      createdAt: entryEntities.createdAt,
      entityDisplayName: entities.displayName,
      entityCode: entities.entityCode,
    })
    .from(entryEntities)
    .innerJoin(entities, eq(entities.id, entryEntities.entityId))
    .where(and(eq(entryEntities.entryId, entryId), eq(entryEntities.tenantId, tenantId), authorityScope(entities, tenant.federationId, tenantId)))
    .orderBy(asc(entryEntities.sequence), asc(entryEntities.createdAt), asc(entryEntities.id))
    .all();
  const placeRows = await db
    .select({
      id: entryPlaces.id,
      entryId: entryPlaces.entryId,
      placeId: entryPlaces.placeId,
      role: entryPlaces.role,
      roleNote: entryPlaces.roleNote,
      attributionCertainty: entryPlaces.attributionCertainty,
      proposalTaskId: entryPlaces.proposalTaskId,
      createdAt: entryPlaces.createdAt,
      placeLabel: places.label,
      placeDisplayName: places.displayName,
      placeCode: places.placeCode,
    })
    .from(entryPlaces)
    .innerJoin(places, eq(places.id, entryPlaces.placeId))
    .where(and(eq(entryPlaces.entryId, entryId), eq(entryPlaces.tenantId, tenantId), authorityScope(places, tenant.federationId, tenantId)))
    .orderBy(asc(entryPlaces.createdAt), asc(entryPlaces.id))
    .all();
  return {
    entities: people.map((p) => ({
      ...p,
      function: officeOf(p.attributes),
      asRead: JSON.stringify({
        entityId: p.entityId,
        role: p.role,
        roleNote: p.roleNote,
        sequence: p.sequence,
        honorific: p.honorific,
        nameAsRecorded: p.nameAsRecorded,
        attributes: p.attributes,
        attributionCertainty: p.attributionCertainty,
      }),
    })),
    places: placeRows.map((p) => ({ ...p, asRead: JSON.stringify({ placeId: p.placeId, role: p.role, roleNote: p.roleNote, attributionCertainty: p.attributionCertainty }) })),
  };
}

/** A link to a record no longer available in the workspace: only its id and an opaque token, no name. */
export interface HiddenEntryLink {
  id: string;
  /** An opaque token of the link as read (`hidden:` and a digest), which a removal sends back. */
  asRead: string;
}

/** The prefix of a hidden link's token. */
const HIDDEN_TOKEN = "hidden:";

/** The token of a link as read: a SHA-256 digest of its id and fields, which names nothing. */
async function hiddenLinkToken(id: string, fields: EntryLinkFields): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([id, fields]))));
  return HIDDEN_TOKEN + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Whether a posted token is a hidden link's. */
export function isHiddenLinkToken(raw: unknown): raw is string {
  return typeof raw === "string" && raw.startsWith(HIDDEN_TOKEN);
}

/**
 * An entry's links to records that the workspace cannot carry into a
 * description: owned by another workspace, in another federation, or
 * merged away. Each with its fields as stored.
 */
async function readHiddenRows(
  db: DrizzleD1Database<any>,
  tenant: { id: string; federationId: string },
  entryId: string,
): Promise<{ entities: { id: string; fields: EntryLinkFields }[]; places: { id: string; fields: EntryLinkFields }[] }> {
  const t = tenant.id;
  const f = tenant.federationId;
  const people = await db.all<Record<string, unknown>>(sql`
    SELECT x.id, x.entity_id, x.role, x.role_note, x.sequence, x.honorific, x.name_as_recorded, x.attributes, x.attribution_certainty
    FROM entry_entities x JOIN entities r ON r.id = x.entity_id
    WHERE x.entry_id = ${entryId} AND x.tenant_id = ${t}
      AND (r.merged_into IS NOT NULL OR NOT (r.federation_id = ${f} AND (r.tenant_id IS NULL OR r.tenant_id = ${t})))
    ORDER BY x.sequence, x.created_at, x.id`);
  const placeRows = await db.all<Record<string, unknown>>(sql`
    SELECT x.id, x.place_id, x.role, x.role_note, x.attribution_certainty
    FROM entry_places x JOIN places r ON r.id = x.place_id
    WHERE x.entry_id = ${entryId} AND x.tenant_id = ${t}
      AND (r.merged_into IS NOT NULL OR NOT (r.federation_id = ${f} AND (r.tenant_id IS NULL OR r.tenant_id = ${t})))
    ORDER BY x.created_at, x.id`);
  const v = (row: Record<string, unknown>, key: string) => (row[key] ?? null) as string | number | null;
  return {
    entities: people.map((p) => ({
      id: String(p.id),
      fields: {
        entityId: v(p, "entity_id"),
        role: v(p, "role"),
        roleNote: v(p, "role_note"),
        sequence: v(p, "sequence"),
        honorific: v(p, "honorific"),
        nameAsRecorded: v(p, "name_as_recorded"),
        attributes: v(p, "attributes"),
        attributionCertainty: v(p, "attribution_certainty"),
      },
    })),
    places: placeRows.map((p) => ({
      id: String(p.id),
      fields: { placeId: v(p, "place_id"), role: v(p, "role"), roleNote: v(p, "role_note"), attributionCertainty: v(p, "attribution_certainty") },
    })),
  };
}

/**
 * An entry's links to records the workspace cannot carry into a
 * description (`readHiddenRows`), each with only its id and an opaque
 * token: no name, no field, no record id. The page shows them, unnamed,
 * to whoever may remove them, and leaves them out of the named list
 * (module header).
 */
export async function readHiddenEntryLinks(
  db: DrizzleD1Database<any>,
  tenant: { id: string; federationId: string },
  entryId: string,
): Promise<{ entities: HiddenEntryLink[]; places: HiddenEntryLink[] }> {
  const rows = await readHiddenRows(db, tenant, entryId);
  const tokens = async (list: { id: string; fields: EntryLinkFields }[]) =>
    Promise.all(list.map(async (r) => ({ id: r.id, asRead: await hiddenLinkToken(r.id, r.fields) })));
  return { entities: await tokens(rows.entities), places: await tokens(rows.places) };
}

/**
 * The fields of a hidden link whose token the page sent back, as stored
 * now; null when the link is no longer hidden or has changed since the
 * token was made. The removal guards on these fields in its batch.
 */
export async function hiddenLinkAsRead(
  db: DrizzleD1Database<any>,
  tenant: { id: string; federationId: string },
  kind: EntryLinkKind,
  entryId: string,
  linkId: string,
  token: string,
): Promise<EntryLinkFields | null> {
  const rows = await readHiddenRows(db, tenant, entryId);
  const row = (kind === "entity" ? rows.entities : rows.places).find((r) => r.id === linkId);
  if (!row) return null;
  return (await hiddenLinkToken(row.id, row.fields)) === token ? row.fields : null;
}

/**
 * The guard that the link names a record the workspace cannot carry into
 * a description: merged away, owned by another workspace, or in another
 * federation (`hiddenLinkEntries` in `../promote/promote.server.ts`).
 */
export function composeLinkRecordHidden(db: DrizzleD1Database<any>, input: { kind: EntryLinkKind; linkId: string; tenantId: string; federationId: string }, code: string): BatchItem<"sqlite"> {
  const link = sql.raw(input.kind === "entity" ? "entry_entities" : "entry_places");
  const records = sql.raw(input.kind === "entity" ? "entities" : "places");
  const column = sql.raw(input.kind === "entity" ? "entity_id" : "place_id");
  return composeBatchGuard(
    db,
    sql`EXISTS (SELECT 1 FROM ${link} x JOIN ${records} r ON r.id = x.${column} WHERE x.id = ${input.linkId}
      AND (r.merged_into IS NOT NULL OR r.federation_id <> ${input.federationId} OR (r.tenant_id IS NOT NULL AND r.tenant_id <> ${input.tenantId})))`,
    code,
  );
}

/** How many entry links, in any workspace, name the record. */
export async function countRecordEntryLinks(db: DrizzleD1Database<any>, kind: EntryLinkKind, recordId: string): Promise<number> {
  const row =
    kind === "entity"
      ? await db.select({ n: sql<number>`count(*)` }).from(entryEntities).where(eq(entryEntities.entityId, recordId)).get()
      : await db.select({ n: sql<number>`count(*)` }).from(entryPlaces).where(eq(entryPlaces.placeId, recordId)).get();
  return Number(row?.n ?? 0);
}

/** One entry link to a record, as the split page lists it. */
/**
 * A link on the split page. A link on an entry the person may not open
 * is listed unnamed (`hidden`), with no title, role or volume code.
 */
export type RecordEntryLink =
  | { id: string; role: string; entryTitle: string | null; volumeCode: string; hidden?: undefined }
  | { id: string; role: null; entryTitle: null; volumeCode: null; hidden: true };

/** How many of the acting workspace's entry links to a record the split page lists at a time. */
export const RECORD_ENTRY_LINKS_PAGE = 100;

/**
 * One page of the acting workspace's entry links to the record, by
 * volume, entry and link, from `offset`, and how many there are in all.
 * A link is named (entry title, role, volume code) only when the person
 * may open its entry (`readableEntryIds`, one grouped read per page) and,
 * for a confined volunteer (`confined`, from `isConfinedVolunteer`), a
 * task of theirs covers it (`volunteerReadableEntryIds`); any other is
 * listed unnamed.
 */
export async function readRecordEntryLinks(
  db: DrizzleD1Database<any>,
  reader: { tenant: Tenant; user: { id: string; isAdmin: boolean }; confined: boolean },
  kind: EntryLinkKind,
  recordId: string,
  offset = 0,
): Promise<{ links: RecordEntryLink[]; total: number; offset: number; pageSize: number }> {
  const tenantId = reader.tenant.id;
  const table = sql.raw(kind === "entity" ? "entry_entities" : "entry_places");
  const column = sql.raw(kind === "entity" ? "entity_id" : "place_id");
  const from = Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
  const rows = await db.all<{ id: string; role: string; entryId: string; entryTitle: string | null; volumeCode: string }>(
    sql`SELECT x.id AS id, x.role AS role, x.entry_id AS entryId, e.title AS entryTitle, v.reference_code AS volumeCode
        FROM ${table} x JOIN entries e ON e.id = x.entry_id JOIN volumes v ON v.id = e.volume_id
        WHERE x.tenant_id = ${tenantId} AND x.${column} = ${recordId}
        ORDER BY v.reference_code, e.position, x.id LIMIT ${RECORD_ENTRY_LINKS_PAGE} OFFSET ${from}`,
  );
  const { readableEntryIds } = await import("./permissions.server");
  const open = await readableEntryIds(db, reader.tenant, reader.user.id, reader.user.isAdmin, rows.map((r) => r.entryId));
  // A confined volunteer, besides, reads only the entries their tasks cover, as the editor admits them.
  const { confineReadableEntries } = await import("./volunteer.server");
  await confineReadableEntries(db, { tenant: reader.tenant, userId: reader.user.id, confined: reader.confined }, open);
  const links: RecordEntryLink[] = rows.map((r) =>
    open.has(r.entryId)
      ? { id: r.id, role: r.role, entryTitle: r.entryTitle, volumeCode: r.volumeCode }
      : { id: r.id, role: null, entryTitle: null, volumeCode: null, hidden: true },
  );
  const count = await db.get<{ n: number }>(sql`SELECT count(*) AS n FROM ${table} x WHERE x.tenant_id = ${tenantId} AND x.${column} = ${recordId}`);
  return { links, total: Number(count?.n ?? 0), offset: from, pageSize: RECORD_ENTRY_LINKS_PAGE };
}

// @version v0.12.0
