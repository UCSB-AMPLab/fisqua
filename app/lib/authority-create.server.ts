/**
 * Entity and place creation, stamped and journalled
 *
 * This module deals with the one way the app makes a new entity or a
 * new place for a person: the new-entity and new-place forms, the new
 * sibling of a split, and an accepted proposal of a ruling all go
 * through it.
 *
 * `composeEntityCreate` and `composePlaceCreate` each return two batch
 * items: the insert, with `createdBy` and `updatedBy` set to the acting
 * user (migration 0137), and the `create` row of the stewardship
 * journal, whose diff is the snapshot of the whole row as it is stored
 * (`createSnapshotDiff`), the same contract
 * as the `delete` snapshot. `storedRowOf` (`stewardship.server.ts`)
 * makes that row before the insert: every column of the table, with the value given, or else the
 * schema's default (`legacyIds` `"[]"`, `knownOnlyFromRelation` false),
 * or else NULL. The insert writes that row, so the snapshot and the
 * stored row cannot differ. The
 * caller puts both in the batch that makes the record, so a refused
 * insert (a code another record of the federation holds, a batch guard
 * that fails) leaves no `create` row. Hand edits carry no run, so
 * `run_id` is NULL; a ruling passes its provenance line as the row's
 * note.
 *
 * The values type leaves out the two stamps, so a caller cannot set
 * them to anyone but the actor. A record a task's split makes names the
 * task and its approver on its `create` row.
 *
 * Every new record cites a description (`../authority-minimum.ts`).
 * `composeEntityCreateWithLink` and `composePlaceCreateWithLink` add,
 * after the record and its `create` row, the link to the cited
 * description with its role and its own journal row: for a person, the
 * name as written there and the office in the link's attributes; for a
 * place, which has no column for the name as written, the name goes
 * into its variants when it differs from the name. A person, family or
 * corporate body without dates of its own gets "fl." dates from the
 * cited description's dates (`flDates`). The link's role is checked as
 * every link write checks it, so a role the federation's list does not
 * approve fails the whole batch, and no record is made without its
 * link. `readCitedDescription` reads the cited description, among the
 * workspaces given, before the batch is composed.
 *
 * A proposal filed from the project description editor cites an entry
 * instead. Its approval names where the link goes (`linkTo`): the entry,
 * or nowhere, for an entry that is gone. Once the entry has become a
 * description before the approval is composed, the approval links that
 * description as for any cited description. For an entry still without
 * one, the batch decides where the link goes as it runs
 * (`composeCitedEntryLink`), since a description can be created from
 * the entry between the read and the batch: one statement writes the
 * entry link, with the proposal's task and no journal row, only while
 * the entry has no description; the other writes the link to the
 * description made from it, with its journal row and the same role
 * check, only once it has one. A guard refuses the approval when the
 * entry is gone by then (`CITED_ENTRY_GONE`), and another when the
 * record is not available in the entry's workspace as the batch runs: owned by
 * another workspace, as a record minted after the federation stopped
 * sharing records is, or merged away (`CITED_ENTRY_RECORD_HIDDEN`). A
 * link to a cited description runs the same guard against the
 * description's workspace.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { and, eq, getTableColumns, inArray, sql, type SQL } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { descriptionEntities, descriptionPlaces, descriptions, entities, entries, entryEntities, entryPlaces, places } from "../db/schema";
import { composeJournalEntry, composeStoredLinkJournal, createSnapshotDiff, storedRowOf } from "./stewardship.server";
import { composeBatchGuard } from "./batch-guard.server";
import { entityLinkInsertOrFail, placeLinkInsertOrFail } from "./link-roles.server";
import { attributesJson } from "./link-attributes.server";
import { flDates, type CitedDescription } from "./authority-minimum";

/** Who makes the record, and when; the note is the journal row's. */
export interface AuthorityCreateJournal {
  userId: string;
  note?: string | null;
  now: number;
  /** The task whose work makes the record, and its approver, for a record a task's split makes. */
  taskId?: string | null;
  reviewedBy?: string | null;
}

export type EntityCreateValues = Omit<typeof entities.$inferInsert, "createdBy" | "updatedBy">;
export type PlaceCreateValues = Omit<typeof places.$inferInsert, "createdBy" | "updatedBy">;

/** The new entity, stamped, and its `create` row, for the caller's batch. */
export function composeEntityCreate(
  db: DrizzleD1Database<any>,
  values: EntityCreateValues,
  journal: AuthorityCreateJournal,
  /** Columns the `create` row leaves out, being derived (a record proposal's office term link). */
  journalOmit: readonly string[] = [],
): [BatchItem<"sqlite">, BatchItem<"sqlite">] {
  const stamped = storedRowOf(entities, { ...values, createdBy: journal.userId, updatedBy: journal.userId });
  const snapshot = createSnapshotDiff(stamped);
  for (const k of journalOmit) delete (snapshot as Record<string, unknown>)[k];
  return [
    db.insert(entities).values(stamped as typeof entities.$inferInsert),
    composeJournalEntry(db, {
      recordId: values.id,
      recordType: "entity",
      userId: journal.userId,
      kind: "create",
      diff: snapshot,
      note: journal.note ?? null,
      now: journal.now,
      taskId: journal.taskId ?? null,
      reviewedBy: journal.reviewedBy ?? null,
    }),
  ];
}

/** The new place, stamped, and its `create` row, for the caller's batch. */
export function composePlaceCreate(
  db: DrizzleD1Database<any>,
  values: PlaceCreateValues,
  journal: AuthorityCreateJournal,
): [BatchItem<"sqlite">, BatchItem<"sqlite">] {
  const stamped = storedRowOf(places, { ...values, createdBy: journal.userId, updatedBy: journal.userId });
  return [
    db.insert(places).values(stamped as typeof places.$inferInsert),
    composeJournalEntry(db, {
      recordId: values.id,
      recordType: "place",
      userId: journal.userId,
      kind: "create",
      diff: createSnapshotDiff(stamped),
      note: journal.note ?? null,
      now: journal.now,
      taskId: journal.taskId ?? null,
      reviewedBy: journal.reviewedBy ?? null,
    }),
  ];
}

/** The cited description as the create composers need it. */
export interface CitedDescriptionRow {
  id: string;
  tenantId: string;
  referenceCode: string | null;
  title: string | null;
  dateStart: string | null;
  dateEnd: string | null;
}

/** The cited description, when it is of one of `tenantIds`; null otherwise. */
export async function readCitedDescription(db: DrizzleD1Database<any>, descriptionId: string, tenantIds: readonly string[]): Promise<CitedDescriptionRow | null> {
  if (tenantIds.length === 0) return null;
  return (
    (await db
      .select({ id: descriptions.id, tenantId: descriptions.tenantId, referenceCode: descriptions.referenceCode, title: descriptions.title, dateStart: descriptions.dateStart, dateEnd: descriptions.dateEnd })
      .from(descriptions)
      .where(and(eq(descriptions.id, descriptionId), inArray(descriptions.tenantId, [...tenantIds])))
      .get()) ?? null
  );
}

export interface CreateWithLinkInput<V> {
  values: V;
  federationId: string;
  cited: CitedDescription & { office?: string | null };
  /**
   * Where the link goes when it is not the cited description: the cited
   * entry, written as an entry link with the proposal's task
   * (`entry-links.server.ts`), or nowhere, for an entry that is gone.
   */
  linkTo?: { entryId: string; tenantId: string; proposalTaskId: string } | "none";
  /** The cited description's dates, for "fl." dates; null when it has none or they are not wanted. */
  citedDates: { dateStart: string | null; dateEnd: string | null } | null;
  journal: AuthorityCreateJournal;
  /** Columns the `create` row leaves out, being derived. */
  journalOmit?: readonly string[];
}

/** A new entity, its `create` row, and its link to the cited description, for the caller's batch. */
export function composeEntityCreateWithLink(db: DrizzleD1Database<any>, input: CreateWithLinkInput<EntityCreateValues>): BatchItem<"sqlite">[] {
  const fl = !input.values.datesOfExistence && !input.values.dateStart && !input.values.dateEnd && input.citedDates ? flDates(input.citedDates) : null;
  const values = fl ? { ...input.values, ...fl } : input.values;
  return [
    ...composeEntityCreate(db, values, input.journal, input.journalOmit),
    ...(input.linkTo === "none"
      ? []
      : input.linkTo
        ? composeCitedEntryLink(db, "entity", input.federationId, input.linkTo, input.journal, {
            recordId: values.id,
            role: input.cited.role,
            nameAsRecorded: input.cited.nameAsWritten,
            attributes: attributesJson(input.cited.office ?? null),
          })
        : [
            citedDescriptionVisible(db, "entity", input.federationId, citedDescriptionOf(input.cited), values.id),
            ...entityLinkInsertOrFail(
      db,
      input.federationId,
      {
        id: crypto.randomUUID(),
        descriptionId: citedDescriptionOf(input.cited),
        entityId: values.id,
        role: input.cited.role,
        nameAsRecorded: input.cited.nameAsWritten,
        attributes: attributesJson(input.cited.office ?? null),
        createdAt: input.journal.now,
      },
      linkJournal(input.journal),
    ),
          ]),
  ];
}

/** A new place, its `create` row, and its link to the cited description, for the caller's batch. */
export function composePlaceCreateWithLink(db: DrizzleD1Database<any>, input: CreateWithLinkInput<PlaceCreateValues>): BatchItem<"sqlite">[] {
  const written = input.cited.nameAsWritten.trim();
  let values = input.values;
  if (written && written !== values.label && written !== values.displayName) {
    const held: string[] = (() => {
      try {
        const parsed = JSON.parse(values.nameVariants ?? "[]");
        return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
      } catch {
        return [];
      }
    })();
    if (!held.includes(written)) values = { ...values, nameVariants: JSON.stringify([...held, written]) };
  }
  return [
    ...composePlaceCreate(db, values, input.journal),
    ...(input.linkTo === "none"
      ? []
      : input.linkTo
        ? composeCitedEntryLink(db, "place", input.federationId, input.linkTo, input.journal, { recordId: values.id, role: input.cited.role })
        : [
            citedDescriptionVisible(db, "place", input.federationId, citedDescriptionOf(input.cited), values.id),
            ...placeLinkInsertOrFail(
              db,
              input.federationId,
              { id: crypto.randomUUID(), descriptionId: citedDescriptionOf(input.cited), placeId: values.id, role: input.cited.role, createdAt: input.journal.now },
              linkJournal(input.journal),
            ),
          ]),
  ];
}

/** The guard code of an approval whose cited entry is gone when the batch runs. */
export const CITED_ENTRY_GONE = "cited_entry_gone";
/** The guard code of an approval whose new record would not be available in the cited entry's workspace. */
export const CITED_ENTRY_RECORD_HIDDEN = "cited_entry_record_hidden";

/**
 * The guard that the new record is available in the cited description's
 * workspace as the batch runs: shared, or that workspace's own, and not
 * merged away (`CITED_ENTRY_RECORD_HIDDEN`, as for an entry).
 */
function citedDescriptionVisible(db: DrizzleD1Database<any>, kind: "entity" | "place", federationId: string, descriptionId: string, recordId: string): BatchItem<"sqlite"> {
  const records = kind === "entity" ? "entities" : "places";
  return composeBatchGuard(
    db,
    sql`EXISTS (SELECT 1 FROM ${sql.raw(records)} r JOIN ${descriptions} d ON d.id = ${descriptionId}
      WHERE r.id = ${recordId} AND r.merged_into IS NULL AND r.federation_id = ${federationId} AND (r.tenant_id IS NULL OR r.tenant_id = d.tenant_id))`,
    CITED_ENTRY_RECORD_HIDDEN,
  );
}

/** Every column of `table`, in its column order, as `insert().select()` names them; throws on a column with no value. */
function inColumnOrder(table: SQLiteTable, values: Record<string, SQL>): SQL {
  return sql.join(
    Object.keys(getTableColumns(table)).map((key) => {
      const v = values[key];
      if (!v) throw new Error(`No value for ${key}`);
      return v;
    }),
    sql`, `,
  );
}

/** The approved code itself, or NULL, so a role the list does not approve fails the insert (NOT NULL). */
const approvedCode = (federationId: string, list: string, code: string) =>
  sql`(SELECT code FROM vocabulary_values WHERE federation_id = ${federationId} AND list = ${list} AND code = ${code} AND status = 'approved')`;

/**
 * The link of an approved proposal citing an entry, decided as the batch
 * runs (module header): the entry link while the entry has no
 * description, else the link to the description made from it, with its
 * journal row.
 */
function composeCitedEntryLink(
  db: DrizzleD1Database<any>,
  kind: "entity" | "place",
  federationId: string,
  to: { entryId: string; tenantId: string; proposalTaskId: string },
  journal: AuthorityCreateJournal,
  link: { recordId: string; role: string; nameAsRecorded?: string | null; attributes?: string },
): BatchItem<"sqlite">[] {
  const list = kind === "entity" ? "entity_role" : "place_role";
  const role = approvedCode(federationId, list, link.role);
  const entryLinkId = crypto.randomUUID();
  const descriptionLinkId = crypto.randomUUID();
  const now = journal.now;
  const unpromoted = sql`FROM ${entries} WHERE ${entries.id} = ${to.entryId} AND ${entries.promotedDescriptionId} IS NULL`;
  const promoted = sql`FROM ${entries} WHERE ${entries.id} = ${to.entryId} AND ${entries.promotedDescriptionId} IS NOT NULL`;
  const gone = composeBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${entries} WHERE ${entries.id} = ${to.entryId})`, CITED_ENTRY_GONE);
  // The entry's workspace sees the record as the batch runs: shared, or its own, and not merged away.
  const records = kind === "entity" ? "entities" : "places";
  const visible = composeBatchGuard(
    db,
    sql`EXISTS (SELECT 1 FROM ${sql.raw(records)} r JOIN ${entries} e ON e.id = ${to.entryId}
      WHERE r.id = ${link.recordId} AND r.merged_into IS NULL AND r.federation_id = ${federationId} AND (r.tenant_id IS NULL OR r.tenant_id = e.tenant_id))`,
    CITED_ENTRY_RECORD_HIDDEN,
  );
  const linkJ = { userId: journal.userId, now, note: journal.note ?? null, taskId: journal.taskId ?? null, reviewedBy: journal.reviewedBy ?? null };
  if (kind === "entity") {
    const entryValues = inColumnOrder(entryEntities, {
      id: sql`${entryLinkId}`,
      tenantId: sql`${to.tenantId}`,
      entryId: sql`${to.entryId}`,
      entityId: sql`${link.recordId}`,
      role,
      roleNote: sql`NULL`,
      roleRaw: sql`NULL`,
      // After the entry's other people, as the editor adds one.
      sequence: sql`(SELECT COALESCE(MAX(${entryEntities.sequence}) + 1, 0) FROM ${entryEntities} WHERE ${entryEntities.entryId} = ${to.entryId})`,
      honorific: sql`NULL`,
      nameAsRecorded: sql`${link.nameAsRecorded ?? null}`,
      attributes: sql`${link.attributes ?? "{}"}`,
      attributionCertainty: sql`NULL`,
      proposalTaskId: sql`${to.proposalTaskId}`,
      createdAt: sql`${now}`,
    });
    const descriptionValues = inColumnOrder(descriptionEntities, {
      id: sql`${descriptionLinkId}`,
      descriptionId: sql`${entries.promotedDescriptionId}`,
      entityId: sql`${link.recordId}`,
      role,
      roleNote: sql`NULL`,
      roleRaw: sql`NULL`,
      sequence: sql`(SELECT COALESCE(MAX(de.sequence) + 1, 0) FROM description_entities de WHERE de.description_id = ${entries.promotedDescriptionId})`,
      honorific: sql`NULL`,
      nameAsRecorded: sql`${link.nameAsRecorded ?? null}`,
      attributes: sql`${link.attributes ?? "{}"}`,
      attributionCertainty: sql`NULL`,
      relatedTo: sql`NULL`,
      relationCertainty: sql`NULL`,
      createdAt: sql`${now}`,
    });
    return [
      gone,
      visible,
      db.insert(entryEntities).select(sql`SELECT ${entryValues} ${unpromoted}`),
      db.insert(descriptionEntities).select(sql`SELECT ${descriptionValues} ${promoted}`),
      composeStoredLinkJournal(db, { ...linkJ, junction: "entity", where: eq(descriptionEntities.id, descriptionLinkId), kind: "link" }),
    ];
  }
  const entryValues = inColumnOrder(entryPlaces, {
    id: sql`${entryLinkId}`,
    tenantId: sql`${to.tenantId}`,
    entryId: sql`${to.entryId}`,
    placeId: sql`${link.recordId}`,
    role,
    roleNote: sql`NULL`,
    roleRaw: sql`NULL`,
    attributionCertainty: sql`NULL`,
    proposalTaskId: sql`${to.proposalTaskId}`,
    createdAt: sql`${now}`,
  });
  const descriptionValues = inColumnOrder(descriptionPlaces, {
    id: sql`${descriptionLinkId}`,
    descriptionId: sql`${entries.promotedDescriptionId}`,
    placeId: sql`${link.recordId}`,
    role,
    roleNote: sql`NULL`,
    roleRaw: sql`NULL`,
    createdAt: sql`${now}`,
    attributionCertainty: sql`NULL`,
  });
  return [
    gone,
    visible,
    db.insert(entryPlaces).select(sql`SELECT ${entryValues} ${unpromoted}`),
    db.insert(descriptionPlaces).select(sql`SELECT ${descriptionValues} ${promoted}`),
    composeStoredLinkJournal(db, { ...linkJ, junction: "place", where: eq(descriptionPlaces.id, descriptionLinkId), kind: "link" }),
  ];
}

/** The cited description's id; a citation of an entry has none, and its caller names where the link goes. */
function citedDescriptionOf(cited: CitedDescription): string {
  if (!cited.descriptionId) throw new Error("a link to the cited description needs a cited description");
  return cited.descriptionId;
}

const linkJournal = (j: AuthorityCreateJournal) => ({ userId: j.userId, now: j.now, note: j.note ?? null, taskId: j.taskId ?? null, reviewedBy: j.reviewedBy ?? null });

// @version v0.12.0
