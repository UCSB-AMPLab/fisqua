/**
 * Pair merge — the merge a possible duplicate's task applies
 *
 * This module deals with the merge of a pair of records answered the
 * same. A possible-duplicate task puts one question: are these two
 * records the same record? `composePairMerge` composes what the answer
 * "yes" writes, and it is deliberately NOT the merge workbench. The
 * workbench is a curation surface — the cataloguer
 * picks which description links travel, decides whether to fold the
 * loser's names in, and carries an optimistic lock because the
 * comparison it renders may be minutes old. This answer is a judgement
 * about identity: once the pair is one record, every link belongs to the
 * survivor and every name the loser answered to is a variant of the
 * survivor's. So this path is unselective by construction — all links,
 * names always folded — and the batch it writes is the workbench's batch
 * with the choices removed.
 *
 * What it composes, in order: the pair mutation gate, the refusal of a
 * record already merged away (409), the repointing of the ruling
 * tenant's links with the workbench's per-link collision handling, the
 * name fold, the loser's mergedInto pointer and provenance line, and the
 * ledger row. The caller sends the statements in ONE `db.batch`, with
 * the task's own move, so a merge and the trail recording it land
 * together or not at all.
 *
 * ## Shared records: only the ruling tenant's links move
 *
 * A record in a federation's shared space can be linked from the
 * descriptions of several tenants. A merge, here or on the workbenches,
 * moves only the links whose description belongs to the tenant ruling
 * it. Every other tenant's links stay on the record merged away, whose
 * `mergedInto` names the survivor; the merge is not refused while they
 * exist. "Every link belongs to the survivor" above means every one of
 * the ruling tenant's links.
 *
 * ## Entry links move whole
 *
 * The loser's links from entries in the project description editor
 * (`entry_entities`, `entry_places`) move to the survivor in the same
 * batch, whatever workspace the entry belongs to. `composePairMerge`
 * reads them first (`planEntryLinkMerge`, `./entry-link-merge.server.ts`),
 * and the merge is refused when a workspace whose entries link the loser
 * has no access to the survivor, or when a link the survivor already has on
 * the same entry in the same role records different details. Otherwise
 * a collision's empty fields are carried onto the kept link before the
 * link merged away is deleted, the rest are repointed, and the ledger
 * row records each collision. An entry is work in progress, and its
 * description, once created, copies them. The merge workbenches use the
 * same planner; a command line merge, which reads no entry links, gets
 * a guard that refuses the batch in either case instead
 * (`composeEntryLinkMergeUnplanned`).
 *
 * ## Two trails, not one — the ledger and the journal
 *
 * `authority_operations` records that a merge HAPPENED: which record
 * absorbed which, on whose say-so, with the moved/dropped link counts.
 * That is the structural event, and it is the ledger's remit alone. It
 * is not, however, a before-image: it cannot tell you what
 * `name_variants` said before the fold, and it cannot put a repointed
 * junction row back. So every mutation in this batch ALSO composes a
 * stewardship journal row (spec §3), in the same batch as the effect it
 * records — the ledger discipline, not the older separate-insert one.
 *
 * A repointed link journals as an `unlink` of the old junction content
 * plus a `link` of the new: the row's id never changes, but the fact it
 * asserts does, and the two kinds are the only vocabulary the journal
 * has for a junction (a `update` row against a junction would be read
 * by a revert as a field write on the record table). Junction rows are
 * journaled AGAINST THE DESCRIPTION, not against the junction's own id:
 * `changelog.record_id` is what the history reader resolves to a page,
 * and a junction id resolves to nothing. The junction's own id travels
 * inside the diff, which is where a revert reads it from.
 *
 * Both record types run through the same implementation: the shape of
 * a merge does not differ between an entity and a place, only the table
 * and the junction column do. Where the tables genuinely diverge, they
 * diverge in the reads and the statements, not in the semantics —
 * `entities` carries a `sources` column for the provenance line and
 * `places` does not, exactly as the two workbench routes have it.
 *
 * ## Reads apart from statements
 *
 * The statements are composed by two synchronous functions that take
 * rows already read: `composeLinkMoves` (the per-link collision rule
 * and its journal rows) and `composeMergeStatements` (the loser's
 * pointer, the name fold, their journal rows and the ledger row).
 * `composePairMerge` reads through the Worker's D1 binding and hands them
 * the rows. A bulk merge run from the command line, which cannot use
 * the binding, reads through wrangler, calls the same two functions and
 * renders their statements to SQL text, so a merge applied that way
 * writes what a merge composed here writes. Such a caller may name entity
 * variants to leave out of the fold (`excludeVariants`).
 *
 * ## Functions travel with the merge
 *
 * An entity merge also carries the loser's `entity_functions` rows to
 * the survivor, in the same batch (`arrivingEntityFunctions`). A row of
 * a function the survivor does not hold moves, its id and every column
 * but `entity_id` kept; a row of a function the survivor holds, or that
 * an earlier row of the loser brought (text compared after trimming,
 * collapsing whitespace and case-folding), fills the held row's empty
 * fields and is deleted, so a function both records held is held once.
 * The caller passes the survivor's rows (`survivorFunctions`) as well
 * as the loser's. Both records take a new `updated_at`,
 * the merge's `now` or one past the version read when the clock has not
 * passed it (`nextVersion`), so a save that read either record before
 * the merge fails its version check after it, and the publish export's
 * change check sees the survivor; and the ledger row names the rows moved in
 * `detail.movedFunctions` and gives each row folded in full, with the row
 * it folded into and the fields it filled, in `detail.foldedFunctions`:
 * what a reversal gives back. The
 * caller reads the loser's rows and passes them (`loserFunctions`);
 * places have none. `composePairMerge` opens its batch with a guard that
 * both entities are still unmerged and hold the version read, and each
 * the number of rows read (`entitiesAsReadGuard`), and follows the merge's statements
 * with a guard that the loser holds no rows
 * (`entityLeftWithoutFunctionsGuard`); an edit that lands in between
 * fails the whole batch, and `diagnose` answers `changed`.
 *
 * ## Repoints that would collide
 *
 * When both sides of one relation are recorded twice across the
 * survivor and the loser, the repoint of a dropped side's partner can
 * give one entity two links to a description in one role naming the
 * same link, which the unique index refuses: the batch would fail whole
 * and say nothing of why. `linkCollisions` finds such pairs from the
 * rows read and what the batch does to them; `planLinkMoves` checks
 * before composing the batch and throws `LinkCollisionError`, which
 * names the description's reference code, the entity's code and the
 * role. `composePairMerge` plans the links before anything is written,
 * so a merge refused for a collision writes nothing. The merge
 * workbench and the command line's merges make the same check.
 *
 * A link counts as naming another only when both are on the same
 * description, one of the ruling tenant's (`sameDescriptionAsNamed`,
 * `linksNaming`): the reads that find the other sides and the collisions
 * see nothing elsewhere, and a refusal names only that tenant's codes.
 * A link elsewhere that names a link the batch deletes still fails the
 * batch's guard, which counts every link naming it, as stale data.
 *
 * ## Evidence for an entity merge
 *
 * A shared name is never evidence that two records are one. An entity
 * merge composed here carries the facts and the cited descriptions the
 * steward gave, checked by `./merge-evidence.server.ts` before the link
 * plan and written into the ledger row's `detail.evidence`; a place
 * merge carries none.
 *
 * `composeLinkMoves`, `composeRepoints` and `composeMergeStatements`
 * take an optional `actedAs` that every journal row they compose
 * carries (`changelog.acted_as`, migration 0127); the command line
 * passes it for a platform admin or the lead's admin, and the app
 * passes none.
 *
 * The survivor's and the loser's updates stamp `updatedBy` with the
 * actor (migration 0137); neither diff carries it, as neither carries
 * `updatedAt`.
 *
 * ## Composed for a task
 *
 * `composePairMerge` composes the whole merge (gate, reads, evidence,
 * link plan, guards, statements) and returns the batch's items with a
 * `diagnose` that says, after a failed batch, which guard stopped it. A
 * duplicate-pair task's `onApply` returns the items for the envelope's
 * own batch, with the task's journal tags (`JournalTags`) on every row:
 * the task is the record of the ruling. The gate is an `AuthorityGate`:
 * a person on a page, or a task's actor.
 *
 * @version v0.12.0
 */

import { and, eq, inArray, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import {
  descriptionEntities,
  descriptionPlaces,
  descriptions,
  entities,
  places,
  type ChangelogActedAs,
} from "../db/schema";
import type { AuthorityRecordType } from "./authority-ownership.server";
import { isBatchGuardError } from "./batch-guard.server";
import {
  composeEntryLinkMergePlan,
  composeEntryLinkMergeUnplanned,
  ENTRY_LINKS_CHANGED,
  entryLinkMergeLedger,
  planEntryLinkMerge,
  type EntryLinkMergePlan,
} from "./entry-link-merge.server";
import { logAuthorityOperation } from "./authority-operations.server";
import { isAttributionCertainty, lessCertainAttribution, type AttributionCertainty } from "./validation/enums";
import {
  entitiesAsReadGuard,
  entitiesStillAsRead,
  entityLeftWithoutFunctionsGuard,
  arrivingEntityFunctions,
  nextVersion,
  planFunctionArrivals,
  readEntityFunctionRows,
  type EntityAsRead,
  type EntityFunctionRow,
  type FunctionArrivals,
} from "./entity-functions.server";
import {
  checkMergeEvidence,
  evidenceStillLinked,
  evidenceStillLinkedGuard,
  type MergeEvidence,
  type MergeEvidenceInput,
} from "./merge-evidence.server";
import { composeJournalEntry, composeStoredLinkJournal, linkDiff, unlinkDiff } from "./stewardship.server";
import { composeCycleDrops, deferForeignKeys, composeKeptGuard, composeLinkDrop, composeLinkRepoint, composeLinksStillOn, dependencyOrder, isGuardRefusal, keptLinksHold, namingFirst, type KeptLink } from "./link-writes.server";
import { formatIsoDateTime } from "./format";
import { composeWithdrawForEntityLinks, composeWithdrawForRecords } from "./tasks/program-withdraw";
import type { Tenant, User } from "../context";
import type { TaskActor } from "./tasks/contract";
import { provenanceLine } from "./provenance-line";

/**
 * The columns the merge reads from whichever authority table applies.
 * `sources` is always present in the shape and always null for places,
 * whose table has no such column — the provenance line is an entity
 * affordance, and the merge writes it only where there is somewhere to
 * write it.
 */
export interface AuthorityRecordSnapshot {
  id: string;
  displayName: string;
  /** entity_code / place_code, carried into the provenance line. */
  code: string | null;
  nameVariants: string | null;
  mergedInto: string | null;
  sources: string | null;
  /**
   * The record's version as read; entities only. The merge gives the
   * record `nextVersion` of it, past the version read.
   */
  updatedAt?: number;
}

/** Read one record on the tenant's visible scope, as the workbench does. */
async function loadRecord(
  db: DrizzleD1Database<any>,
  tenant: Tenant,
  recordType: AuthorityRecordType,
  id: string,
): Promise<AuthorityRecordSnapshot | undefined> {
  const { authorityScope } = await import("./authority-ownership.server");
  if (recordType === "place") {
    const row = await db
      .select({
        id: places.id,
        displayName: places.displayName,
        code: places.placeCode,
        nameVariants: places.nameVariants,
        mergedInto: places.mergedInto,
      })
      .from(places)
      .where(
        and(
          authorityScope(places, tenant.federationId, tenant.id),
          eq(places.id, id),
        ),
      )
      .get();
    return row ? { ...row, sources: null } : undefined;
  }
  return db
    .select({
      id: entities.id,
      displayName: entities.displayName,
      code: entities.entityCode,
      nameVariants: entities.nameVariants,
      mergedInto: entities.mergedInto,
      sources: entities.sources,
      updatedAt: entities.updatedAt,
    })
    .from(entities)
    .where(
      and(
        authorityScope(entities, tenant.federationId, tenant.id),
        eq(entities.id, id),
      ),
    )
    .get();
}

/**
 * The record `id` was merged into in the end: `merged_into` followed,
 * on the tenant's visible scope, to a record not merged away. A record
 * not merged away is its own; null when the chain loops, or reaches a
 * record missing or outside the scope.
 */
export async function finalSurvivorId(
  db: DrizzleD1Database<any>,
  tenant: Tenant,
  recordType: AuthorityRecordType,
  id: string,
): Promise<string | null> {
  const seen = new Set<string>();
  let current: string | null = id;
  while (current !== null) {
    if (seen.has(current)) return null;
    seen.add(current);
    const record = await loadRecord(db, tenant, recordType, current);
    if (!record) return null;
    if (!record.mergedInto) return record.id;
    current = record.mergedInto;
  }
  return null;
}

/** A stored JSON name-variants array, defensively parsed (workbench rule). */
export function parseVariants(json: string | null): string[] {
  try {
    return JSON.parse(json || "[]");
  } catch {
    return [];
  }
}

export interface LinkPlan {
  statements: any[];
  /** Full content of every conflict-deleted junction row, for the ledger. */
  droppedLinks: unknown[];
  movedLinks: number;
  /** Each dropped entity link and the link kept in its place, to which any link naming the dropped one is repointed. */
  repointed: Array<{ droppedId: string; keptId: string }>;
  /** With `guarded`: each drop's kept link and dropped link as read, for `keptLinksHold`. */
  kept?: KeptLink[];
  /** The plan drops a cycle of links: its batch must open with `deferForeignKeys`. */
  deferForeignKeys?: boolean;
  /** With `guarded`: how many statements at the head of `statements` are drop guards, which must precede any repoint. */
  leadingGuards?: number;
  /** Each kept link whose attribution certainty the plan changes, by id, with its content after. */
  keptAfter?: Map<string, JunctionRow>;
  /**
   * The entity links the plan deletes and the ids of the links read that
   * name one of them, for `incomingReferencesAsReadGuard`; absent when the
   * plan deletes no entity link.
   */
  incoming?: IncomingReferences;
}

/** The links a batch deletes, the links read whose `related_to` names one of them, and the links kept in their place. */
export interface IncomingReferences {
  deletedIds: string[];
  readIds: string[];
  /** The links the repoints name; each must still exist when the batch runs. */
  keptIds: string[];
}

/**
 * What every journal row of a merge carries besides its author: how a
 * command line actor acted, and the task whose work the merge applies
 * with its approver (NULL when review was waived).
 */
export interface JournalTags {
  actedAs?: ChangelogActedAs | null;
  taskId?: string | null;
  reviewedBy?: string | null;
}

/** The tags from the composers' last argument: an `acted_as` value alone, as the command line passes it, or the tags. */
function journalTags(tagged: ChangelogActedAs | null | JournalTags | undefined): Required<JournalTags> {
  if (tagged === null || tagged === undefined || typeof tagged === "string") return { actedAs: tagged ?? null, taskId: null, reviewedBy: null };
  return { actedAs: tagged.actedAs ?? null, taskId: tagged.taskId ?? null, reviewedBy: tagged.reviewedBy ?? null };
}

/** json() of text that is not JSON raises the error that fails the batch. */
const failUnless = (condition: SQL, message: string) =>
  sql<number>`CASE WHEN ${condition} THEN 1 ELSE json(${sql.raw(`'${message}'`)}) END`;

/**
 * The condition that the links naming a deleted link are exactly those
 * read, and that every kept link still exists. Six bound parameters,
 * however many links.
 */
function incomingAsRead(refs: IncomingReferences): SQL {
  const deleted = sql`(SELECT value FROM json_each(${JSON.stringify(refs.deletedIds)}))`;
  return sql`(SELECT count(*) FROM ${descriptionEntities} WHERE ${descriptionEntities.relatedTo} IN ${deleted}) = ${refs.readIds.length}
    AND NOT EXISTS (SELECT 1 FROM ${descriptionEntities} WHERE ${descriptionEntities.relatedTo} IN ${deleted}
      AND ${descriptionEntities.id} NOT IN (SELECT value FROM json_each(${JSON.stringify(refs.readIds)})))
    AND (SELECT count(*) FROM ${descriptionEntities} WHERE ${descriptionEntities.id} IN (SELECT value FROM json_each(${JSON.stringify(refs.keptIds)}))) = ${refs.keptIds.length}`;
}

/**
 * The statement that fails the batch it is in unless the links whose
 * `related_to` names a link the batch deletes are exactly the links read.
 * Put first in a batch that deletes entity links and repoints the links
 * naming them. The foreign key on `related_to` already refuses any write
 * of the batch that would leave a link naming a link that is gone (a
 * link that came to name a deleted link after the read, or a kept link
 * removed since); this guard fails the batch first, on the same change,
 * so the caller can tell it from other failures and answer it as stale
 * data, as `entitiesAsReadGuard` lets it answer an entity changed since
 * it was read.
 */
export function incomingReferencesAsReadGuard(db: DrizzleD1Database<any>, refs: IncomingReferences): BatchItem<"sqlite"> {
  return db
    .select({ incoming: failUnless(incomingAsRead(refs), "the links naming a deleted link changed since they were read") })
    .from(sql`(SELECT 1)`);
}

/** Whether the links naming a deleted link are still exactly those read. */
export async function incomingReferencesStillAsRead(db: DrizzleD1Database<any>, refs: IncomingReferences): Promise<boolean> {
  const row = await db
    .select({ ok: sql<number>`CASE WHEN ${incomingAsRead(refs)} THEN 1 ELSE 0 END` })
    .from(sql`(SELECT 1)`)
    .get();
  return row?.ok === 1;
}

/**
 * A junction row as the merge reads it: the full row, keyed as Drizzle
 * returns it. Places carry `placeId`, entities `entityId`; the rest of
 * the content travels into the journal diffs as it was read.
 */
export type JunctionRow = {
  id: string;
  descriptionId: string;
  role: string | null;
} & Record<string, unknown>;

/**
 * The key the junction table's unique index holds per record. An entity
 * link's index also takes the link it points to (migration 0125), so a
 * document-role link and a relation side with the same role do not
 * collide; a place link has no `relatedTo`.
 */
export function heldKey(link: { descriptionId: string; role: string | null; relatedTo?: unknown }): string {
  const related = typeof link.relatedTo === "string" ? link.relatedTo : "";
  return `${link.descriptionId}|${link.role ?? ""}|${related}`;
}

/**
 * Resolve what happens to EVERY one of the loser's description links —
 * no client selection reaches this surface. Per link, the workbench's
 * rule: a survivor row already holding the same (descriptionId, role,
 * and for an entity link relatedTo) would collide with the junction
 * table's unique index, so the loser's
 * row is captured in full and deleted; otherwise it is repointed.
 *
 * `survivorHolds` maps each held key to the id of the link that holds
 * it. Each dropped entity link is returned in `repointed` with the link
 * kept under the same key; the caller repoints the links that name it
 * with `composeRepoints`, in the same batch (migration 0125). A dropped
 * link with no kept link to repoint to is refused.
 *
 * `current` holds, for a link a repoint earlier in the same batch has
 * changed, its content after that repoint (`composeRepoints`' `after`).
 * Collisions are decided on the links as read; the journal records each
 * link from its current content, so a link's entries form one chain in
 * which each entry's content before is the previous entry's content
 * after, and the last is the row as stored.
 *
 * With `guarded` (the pair merge), a drop runs only while the kept link
 * and the dropped link both still hold the key read (`composeLinkDrop`),
 * Every drop's guard leads the plan's statements (`leadingGuards`), so
 * the caller puts the relation repoints after them: a repoint the merge
 * itself plans changes a kept link's `related_to`. The plan returns the
 * drops as `kept`, so the caller can tell that
 * failure apart and answer it as changed since read; and a move runs
 * only while the link is still the loser's, its `unlink` and `link`
 * rows read from the stored row at their point in the batch
 * (`composeLinkRepoint`), so an edit made since the read (a note, a
 * reorder) is in both and the chain ends at the stored row. `current`
 * is then not used.
 *
 * A dropped link's attribution certainty is not lost: before the dropped
 * link is deleted, the kept link is given the less certain of the two
 * values (`lessCertainAttribution`: null, the source states the link,
 * then `probable`, then `possible`). With `guarded`, `composeLinkDrop`
 * writes that change from the two stored links. Without it (the command
 * line's merges), `keptLinks` holds the kept links' content, by id, as
 * the batch leaves it before this call (the caller layers any repoint or
 * earlier move over the content read), and the UPDATE takes the less
 * certain of the value stored when the batch runs and the dropped
 * link's, so a write made in between is never made more certain. A change is journaled as
 * a repoint is, an `unlink` of the kept link's content before and a
 * `link` of its content after, and the content after is returned in
 * `keptAfter` for a caller that composes further moves onto the same
 * kept link. A dropped link that carries a certainty and whose kept
 * link's content is not given is refused, so no caller drops the value
 * by leaving `keptLinks` out. A moved link keeps its certainty: only
 * the record it names changes.
 *
 * Every statement it plans is followed by the journal row that records
 * it (module header): a dropped link is one `unlink`, a repointed link
 * is an `unlink` of the old content plus a `link` of the new. They ride
 * in the same `statements` array so the caller's single batch commits
 * effect and journal together without having to know which is which.
 */
export function composeLinkMoves(
  db: DrizzleD1Database<any>,
  recordType: AuthorityRecordType,
  survivorId: string,
  links: JunctionRow[],
  survivorHolds: ReadonlyMap<string, string>,
  userId: string,
  now: number,
  current: ReadonlyMap<string, JunctionRow> = new Map(),
  tagged: ChangelogActedAs | null | JournalTags = null,
  guarded: { loserId: string } | null = null,
  keptLinks: ReadonlyMap<string, JunctionRow> = new Map(),
): LinkPlan {
  const { actedAs, taskId, reviewedBy } = journalTags(tagged);
  const statements: any[] = [];
  const droppedLinks: unknown[] = [];
  const repointed: LinkPlan["repointed"] = [];
  const keptAfter = new Map<string, JunctionRow>();
  const kept: KeptLink[] = [];
  const guards: any[] = [];
  // Drops of links that name each other in a cycle go together, last.
  const cyclic = guarded ? dependencyOrder(links).cyclic : new Set<string>();
  const cycleDrops: KeptLink[] = [];
  let movedLinks = 0;
  const junction = recordType === "place" ? descriptionPlaces : descriptionEntities;
  const pointer = recordType === "place" ? "placeId" : "entityId";

  for (const link of links) {
    const snapshot = current.get(link.id) ?? link;
    if (survivorHolds.has(heldKey(link))) {
      const keptId = survivorHolds.get(heldKey(link));
      if (recordType === "entity" && !keptId) {
        throw new Error(`link ${link.id} collides with no kept link to repoint its relation to`);
      }
      droppedLinks.push(link);
      if (guarded) {
        const k: KeptLink = {
          id: keptId!, recordId: survivorId, descriptionId: link.descriptionId, role: link.role,
          relatedTo: recordType === "entity" ? ((link.relatedTo as string | null | undefined) ?? null) : undefined,
          donorId: link.id, donorRecordId: guarded.loserId,
        };
        kept.push(k);
        guards.push(composeKeptGuard(db, recordType, k));
        if (cyclic.has(link.id)) cycleDrops.push(k);
        else statements.push(...composeLinkDrop(db, { junction: recordType, kept: k, withGuard: false }, { userId, now, actedAs, taskId, reviewedBy }));
        if (recordType === "entity") repointed.push({ droppedId: link.id, keptId: keptId! });
        continue;
      }
      const dropped = attributionOf(snapshot);
      if (dropped !== null && keptId) {
        const keptRow = keptAfter.get(keptId) ?? keptLinks.get(keptId);
        if (!keptRow) throw new Error(`link ${link.id} carries an attribution certainty and the content of kept link ${keptId} was not read`);
        const was = attributionOf(keptRow);
        const next = lessCertainAttribution(was, dropped);
        if (next !== was) {
          const after = { ...keptRow, attributionCertainty: next };
          keptAfter.set(keptId, after);
          statements.push(
            keptAttributionUpdate(db, recordType, keptId, dropped),
            composeJournalEntry(db, {
              recordId: keptRow.descriptionId,
              recordType: "description",
              userId,
              actedAs,
              taskId,
              reviewedBy,
              kind: "unlink",
              diff: unlinkDiff(keptRow),
              now,
            }),
            composeJournalEntry(db, {
              recordId: keptRow.descriptionId,
              recordType: "description",
              userId,
              actedAs,
              taskId,
              reviewedBy,
              kind: "link",
              diff: linkDiff(after),
              now,
            }),
          );
        }
      }
      statements.push(
        db.delete(junction).where(eq(junction.id, link.id)),
        composeJournalEntry(db, {
          recordId: link.descriptionId,
          recordType: "description",
          userId,
          actedAs,
          taskId,
          reviewedBy,
          kind: "unlink",
          diff: unlinkDiff(snapshot),
          now,
        }),
      );
      if (recordType === "entity") repointed.push({ droppedId: link.id, keptId: keptId! });
    } else {
      movedLinks += 1;
      if (guarded) {
        statements.push(
          ...composeLinkRepoint(db, { junction: recordType, linkId: link.id, fromId: guarded.loserId, toId: survivorId }, { userId, now, actedAs, taskId, reviewedBy }),
        );
        continue;
      }
      statements.push(
        db
          .update(junction as typeof descriptionPlaces)
          .set({ [pointer]: survivorId } as { placeId: string })
          .where(eq(junction.id, link.id)),
        composeJournalEntry(db, {
          recordId: link.descriptionId,
          recordType: "description",
          userId,
          actedAs,
          taskId,
          reviewedBy,
          kind: "unlink",
          diff: unlinkDiff(snapshot),
          now,
        }),
        composeJournalEntry(db, {
          recordId: link.descriptionId,
          recordType: "description",
          userId,
          actedAs,
          taskId,
          reviewedBy,
          kind: "link",
          diff: linkDiff({ ...snapshot, [pointer]: survivorId }),
          now,
        }),
      );
    }
  }
  if (cycleDrops.length > 0) statements.push(...composeCycleDrops(db, cycleDrops, { userId, now, actedAs, taskId, reviewedBy }));
  // Every link the merge moves is still the loser's as the batch runs: none moves short.
  const moved = guarded ? links.filter((l) => !survivorHolds.has(heldKey(l))).map((l) => l.id) : [];
  if (guarded && moved.length > 0) guards.unshift(composeLinksStillOn(db, recordType, moved, guarded.loserId));
  return {
    statements: [...guards, ...statements],
    droppedLinks,
    movedLinks,
    repointed,
    keptAfter,
    ...(guarded ? { kept, leadingGuards: guards.length } : {}),
    ...(cycleDrops.length > 0 ? { deferForeignKeys: true } : {}),
  };
}

/** A link's stored attribution certainty, or null when it has none or holds no known value. */
function attributionOf(link: Record<string, unknown>): AttributionCertainty | null {
  const v = link.attributionCertainty;
  return isAttributionCertainty(v) ? v : null;
}

/**
 * The less certain of the value `column` stores when the statement runs
 * and `value`: `possible` outright, or `probable` unless `possible` is
 * stored.
 */
function lessCertainThanStoredSql(column: SQLiteColumn, value: AttributionCertainty): SQL {
  if (value === "possible") return sql`'possible'`;
  return sql`CASE WHEN ${column} = 'possible' THEN 'possible' ELSE 'probable' END`;
}

/**
 * The UPDATE that gives a kept link the less certain of its stored
 * attribution certainty and `dropped`, the value of the link a merge
 * drops in its place, as read. `composeLinkMoves` writes it for the
 * command line's merges.
 */
export function keptAttributionUpdate(
  db: DrizzleD1Database<any>,
  recordType: AuthorityRecordType,
  keptId: string,
  dropped: AttributionCertainty,
) {
  const junction = recordType === "place" ? descriptionPlaces : descriptionEntities;
  return db
    .update(junction as typeof descriptionPlaces)
    .set({ attributionCertainty: lessCertainThanStoredSql(junction.attributionCertainty, dropped) as unknown as AttributionCertainty })
    .where(eq(junction.id, keptId));
}

/**
 * Repoint the other side of each dropped relation side. `pointing` holds,
 * for each dropped link id, the links read whose `related_to` names it.
 * A link that is itself dropped is not repointed. Each repoint is an
 * UPDATE that touches the row only while it still names the dropped
 * link, journaled as the merge journals a moved link: an `unlink` of the
 * content before and a `link` of the content after, each read from the
 * stored row at its point in the batch (`composeStoredLinkJournal`), so
 * a column changed since the read (a reorder's `sequence`) is journaled
 * as it was overwritten and as it is left. The `link` row is written
 * only when the `unlink` row was. The statements go before the batch's
 * moves and drops, since the foreign key on `related_to` refuses the
 * delete of a link that is still named.
 *
 * `after` holds each repointed link's content after the repoint as read,
 * for the caller to pass to `composeLinkMoves` (or to the split's
 * journal) so that a later move of the same link journals from it.
 */
export function composeRepoints(
  db: DrizzleD1Database<any>,
  repointed: ReadonlyArray<{ droppedId: string; keptId: string }>,
  pointing: ReadonlyMap<string, readonly JunctionRow[]>,
  dropped: ReadonlySet<string>,
  userId: string,
  now: number,
  tagged: ChangelogActedAs | null | JournalTags = null,
): { statements: any[]; rows: Array<{ id: string; relatedTo: string }>; after: Map<string, JunctionRow> } {
  const { actedAs, taskId, reviewedBy } = journalTags(tagged);
  const statements: any[] = [];
  const rows: Array<{ id: string; relatedTo: string }> = [];
  const after = new Map<string, JunctionRow>();
  for (const { droppedId, keptId } of repointed) {
    for (const p of pointing.get(droppedId) ?? []) {
      if (dropped.has(p.id)) continue;
      after.set(p.id, { ...p, relatedTo: keptId });
      rows.push({ id: p.id, relatedTo: keptId });
      const names = and(eq(descriptionEntities.id, p.id), eq(descriptionEntities.relatedTo, droppedId))!;
      const before = crypto.randomUUID();
      const journal = { userId, now, actedAs, taskId, reviewedBy, junction: "entity" as const };
      statements.push(
        composeStoredLinkJournal(db, { ...journal, where: names, kind: "unlink", id: before }),
        db.update(descriptionEntities).set({ relatedTo: keptId }).where(names),
        composeStoredLinkJournal(db, {
          ...journal,
          where: eq(descriptionEntities.id, p.id),
          kind: "link",
          id: crypto.randomUUID(),
          onlyIfJournal: before,
        }),
      );
    }
  }
  return { statements, rows, after };
}

/** A link as the unique index on `description_entities` reads it. */
export interface IndexedLink {
  id: string;
  descriptionId: string;
  entityId?: unknown;
  role: string | null;
  relatedTo?: unknown;
}

/** Two links a batch would leave under one key of the unique index. */
export interface LinkCollision {
  descriptionId: string;
  /** The entity both links would hold. */
  entityId: string;
  role: string | null;
  /** The link both would name; null for two document-role links. */
  relatedTo: string | null;
  /** The two links, the one read first first. */
  linkIds: [string, string];
}

/**
 * The pairs of links a batch would leave under one key of the unique
 * index `(description_id, entity_id, role, COALESCE(related_to, ''))`.
 *
 * `rows` are the links as read; `change` says what the batch does to
 * them: the entity each moved link takes (`entityOf`), the link each
 * repointed link names (`relatedToOf`), and the links it deletes
 * (`dropped`). A pair is reported only when the batch changes one of
 * its links, since two links as read never share a key. D1 refuses a
 * batch that leaves such a pair, with nothing written and no word of
 * which links; a merge checks first and refuses with this pair named.
 *
 * A repoint collides when both sides of one relation are recorded
 * twice across the survivor and the loser: the loser's side is dropped
 * because the survivor's holds its key, and the other side that named it
 * would come to name the survivor's side, which another link of the same
 * entity and role already names.
 */
export function linkCollisions(
  rows: Iterable<IndexedLink>,
  change: {
    entityOf?: ReadonlyMap<string, string>;
    relatedToOf?: ReadonlyMap<string, string>;
    dropped?: ReadonlySet<string>;
  },
): LinkCollision[] {
  const seen = new Set<string>();
  const byKey = new Map<string, { id: string; changed: boolean }>();
  const out: LinkCollision[] = [];
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    if (change.dropped?.has(row.id)) continue;
    const entityId = change.entityOf?.get(row.id) ?? String(row.entityId ?? "");
    const named = change.relatedToOf?.get(row.id) ?? (typeof row.relatedTo === "string" ? row.relatedTo : null);
    const changed = (change.entityOf?.has(row.id) ?? false) || (change.relatedToOf?.has(row.id) ?? false);
    const key = JSON.stringify([row.descriptionId, entityId, row.role ?? "", named ?? ""]);
    const held = byKey.get(key);
    if (!held) {
      byKey.set(key, { id: row.id, changed });
      continue;
    }
    if (held.changed || changed) {
      out.push({ descriptionId: row.descriptionId, entityId, role: row.role, relatedTo: named, linkIds: [held.id, row.id] });
    }
  }
  return out;
}

/**
 * The sentence a refusal of colliding links gives, from the codes of the
 * description and the entity. `subject` names what would make the pair:
 * the merge, unless a caller names another row or rows.
 */
export function linkCollisionMessage(c: { referenceCode: string; entityCode: string; role: string | null }, subject = "the merge"): string {
  return `${subject} would leave ${c.entityCode} with two links to ${c.referenceCode} as ${c.role ?? ""} that name the same link`;
}

/**
 * A merge refused because its batch would leave two links under one key
 * of the unique index (`linkCollisions`). `collision` names the
 * description by its reference code, the entity by its code, and the
 * role, for the page to show.
 */
export class LinkCollisionError extends Error {
  constructor(public readonly collision: { referenceCode: string; entityCode: string; role: string | null }) {
    super(linkCollisionMessage(collision));
    this.name = "LinkCollisionError";
  }
}

/**
 * The refusal for a collision: the description's reference code and the
 * entity's code read. The collision's links are all on one of the
 * tenant's descriptions (the reads that find it are scoped to them); the
 * description is read on the tenant all the same, and a code not found
 * is left blank rather than given as an id.
 */
export async function linkCollisionError(db: DrizzleD1Database<any>, c: LinkCollision, tenantId: string): Promise<LinkCollisionError> {
  const d = await db
    .select({ code: descriptions.referenceCode })
    .from(descriptions)
    .where(and(eq(descriptions.id, c.descriptionId), eq(descriptions.tenantId, tenantId)))
    .get();
  const e = d
    ? await db.select({ code: entities.entityCode }).from(entities).where(eq(entities.id, c.entityId)).get()
    : undefined;
  return new LinkCollisionError({ referenceCode: d?.code ?? "", entityCode: e?.code ?? "", role: c.role });
}

/**
 * The condition, on a `description_entities` row, that the link it names
 * in `related_to` is on the same description: only such a link is a
 * relation side of it.
 */
export const sameDescriptionAsNamed = (): SQL =>
  // Qualified by the table's name: Drizzle leaves a column unqualified in
  // a query on one table, and inside the subquery an unqualified name
  // would name the subquery's row.
  sql`"description_entities"."description_id" = (SELECT named.description_id FROM description_entities AS named
    WHERE named.id = "description_entities"."related_to")`;

/**
 * The links whose `related_to` names one of `ids` on the same
 * description, on the tenant's descriptions only, read in parts within
 * D1's bound-parameter limit.
 */
export async function linksNaming(db: DrizzleD1Database<any>, ids: readonly string[], tenantId: string): Promise<JunctionRow[]> {
  const out: JunctionRow[] = [];
  const tenantDescriptions = db.select({ id: descriptions.id }).from(descriptions).where(eq(descriptions.tenantId, tenantId));
  for (let i = 0; i < ids.length; i += 90) {
    out.push(...((await db
      .select()
      .from(descriptionEntities)
      .where(and(
        inArray(descriptionEntities.relatedTo, ids.slice(i, i + 90)),
        inArray(descriptionEntities.descriptionId, tenantDescriptions),
        sameDescriptionAsNamed(),
      ))
      .all()) as JunctionRow[]));
  }
  return out;
}

/** Links by id, as `composeLinkMoves` takes the kept links' content. */
export function byId(links: ReadonlyArray<Record<string, unknown> & { id: string }>): Map<string, JunctionRow> {
  return new Map(links.map((l) => [l.id, l as JunctionRow]));
}

/** Each link's held key mapped to its id, the first link holding a key keeping it. */
export function heldLinks(links: ReadonlyArray<{ id: string; descriptionId: string; role: string | null; relatedTo?: unknown }>): Map<string, string> {
  const out = new Map<string, string>();
  for (const l of links) if (!out.has(heldKey(l))) out.set(heldKey(l), l.id);
  return out;
}

/**
 * Read the loser's links and the survivor's (descriptionId, role) set —
 * two reads however many links the loser carries; the record with
 * hundreds of links is exactly the one this surface merges — and plan
 * every move.
 *
 * Both reads see only links whose description belongs to the request
 * tenant (`tenantId`). A shared record can carry links from several
 * tenants of its federation; a merge ruled in one tenant moves that
 * tenant's links and leaves every other tenant's where they are, on
 * the record merged away.
 */
async function planLinkMoves(
  db: DrizzleD1Database<any>,
  recordType: AuthorityRecordType,
  survivorId: string,
  loserId: string,
  userId: string,
  now: number,
  tenantId: string,
  tags: JournalTags = {},
): Promise<LinkPlan> {
  const held = (rows: Array<{ id: string; descriptionId: string; role: string | null; relatedTo?: string | null }>) =>
    heldLinks(rows);
  const tenantDescriptions = db
    .select({ id: descriptions.id })
    .from(descriptions)
    .where(eq(descriptions.tenantId, tenantId));

  if (recordType === "place") {
    const [links, survivorLinks] = await Promise.all([
      db
        .select()
        .from(descriptionPlaces)
        .where(
          and(
            eq(descriptionPlaces.placeId, loserId),
            inArray(descriptionPlaces.descriptionId, tenantDescriptions),
          ),
        )
        .all(),
      db
        .select()
        .from(descriptionPlaces)
        .where(
          and(
            eq(descriptionPlaces.placeId, survivorId),
            inArray(descriptionPlaces.descriptionId, tenantDescriptions),
          ),
        )
        .all(),
    ]);
    return composeLinkMoves(
      db, recordType, survivorId, links, held(survivorLinks), userId, now, new Map(), tags, { loserId },
    );
  }

  const [readLinks, survivorLinks] = await Promise.all([
    db
      .select()
      .from(descriptionEntities)
      .where(
        and(
          eq(descriptionEntities.entityId, loserId),
          inArray(descriptionEntities.descriptionId, tenantDescriptions),
        ),
      )
      .all(),
    db
      .select()
      .from(descriptionEntities)
      .where(
        and(
          eq(descriptionEntities.entityId, survivorId),
          inArray(descriptionEntities.descriptionId, tenantDescriptions),
        ),
      )
      .all(),
  ]);
  // In dependency order, so a drop never meets the foreign key on
  // `related_to`, whatever order the database returns the links in.
  const links = namingFirst(readLinks);
  // Collisions are decided first; when a drop is named by other links,
  // those are repointed ahead of everything else and the moves are then
  // composed from the repointed content, so each link journals one chain.
  const decided = composeLinkMoves(
    db, recordType, survivorId, links, held(survivorLinks), userId, now, new Map(), tags, { loserId },
  );
  if (decided.repointed.length === 0) return decided;
  // The links naming the loser's links: the other sides of its relations,
  // on the same description, which is the tenant's. A link elsewhere that
  // names one is no relation side of it; the batch's guard counts every
  // link naming a deleted one, so such a link fails the merge as stale
  // data, and nothing of it is read or shown.
  const pointingRows = await db
    .select()
    .from(descriptionEntities)
    .where(
      and(
        inArray(
          descriptionEntities.relatedTo,
          db
            .select({ id: descriptionEntities.id })
            .from(descriptionEntities)
            .where(
              and(
                eq(descriptionEntities.entityId, loserId),
                inArray(descriptionEntities.descriptionId, tenantDescriptions),
              ),
            ),
        ),
        sameDescriptionAsNamed(),
      ),
    )
    .all();
  const pointing = new Map<string, JunctionRow[]>();
  for (const p of pointingRows) pointing.set(p.relatedTo!, [...(pointing.get(p.relatedTo!) ?? []), p as JunctionRow]);
  const droppedIds = new Set(decided.repointed.map((r) => r.droppedId));
  // The repoints go first: the foreign key on `related_to` refuses the
  // delete of a link that is still named, so each link naming a dropped
  // one must name the kept one before the drop.
  const repoints = composeRepoints(db, decided.repointed, pointing, droppedIds, userId, now, tags);
  // A repoint must not leave two links under one key of the unique index:
  // the links that could share a key with a moved or repointed link are
  // the loser's, the survivor's, and those naming a link the repoints name.
  const keptIds = [...new Set(decided.repointed.map((r) => r.keptId))];
  const collisions = linkCollisions(
    [
      ...survivorLinks.map((l) => ({ ...l, entityId: survivorId })),
      ...links,
      ...pointingRows,
      ...(await linksNaming(db, keptIds, tenantId)),
    ],
    {
      entityOf: new Map(links.filter((l) => !droppedIds.has(l.id)).map((l) => [l.id, survivorId])),
      relatedToOf: new Map(repoints.rows.map((r) => [r.id, r.relatedTo])),
      dropped: droppedIds,
    },
  );
  if (collisions.length > 0) throw await linkCollisionError(db, collisions[0], tenantId);
  const plan = composeLinkMoves(
    db, recordType, survivorId, links, held(survivorLinks), userId, now, repoints.after, tags, { loserId },
  );
  // After the drop guards, which read the links as planned, and before
  // the moves and drops.
  plan.statements.splice(plan.leadingGuards ?? 0, 0, ...repoints.statements);
  // The guard's read set is exactly the links naming a link the batch
  // deletes; links naming a loser link that moves are not in it.
  plan.incoming = {
    deletedIds: [...droppedIds],
    readIds: pointingRows.filter((p) => droppedIds.has(p.relatedTo!)).map((p) => p.id),
    keptIds: [...new Set(plan.repointed.map((r) => r.keptId))],
  };
  return plan;
}

export interface MergeComposition {
  recordType: AuthorityRecordType;
  /** The scope predicate both record updates carry. */
  scope: SQL | undefined;
  federationId: string;
  survivor: AuthorityRecordSnapshot;
  loser: AuthorityRecordSnapshot;
  linkPlan: LinkPlan;
  userId: string;
  reason: string | null;
  now: number;
  /**
   * The acting member's IANA time zone (`requestTimeZone(request)`);
   * the provenance line's date is the day of `now` in this zone. A run
   * with no request behind it passes none and gets the default zone in
   * `app/lib/format.ts`.
   */
  timeZone?: string;
  /** Further keys for the ledger row's detail, after the standard ones. */
  detailExtra?: Record<string, unknown>;
  /**
   * The entry links' plan (`planEntryLinkMerge`). Omitted by the command
   * line merges, whose batch then carries the unplanned guard and move.
   */
  entryLinks?: EntryLinkMergePlan;
  /** How a command line actor acted (`changelog.acted_as`); omitted for the app. */
  actedAs?: ChangelogActedAs | null;
  /** The task whose work the merge applies, for every journal row; omitted outside a task. */
  taskId?: string | null;
  /** The task's approver, NULL when its review was waived. */
  reviewedBy?: string | null;
  /**
   * Names left out of the survivor's variants after the fold: a reviewed
   * bulk merge drops transcription slips this way. A task's merge
   * passes none, and every name folds.
   */
  excludeVariants?: ReadonlySet<string>;
  /**
   * The loser's function rows, in entry order, which move to the
   * survivor or fold into its rows. Entities only; omitted, or for a
   * place, nothing moves.
   */
  loserFunctions?: ReadonlyArray<EntityFunctionRow>;
  /** The survivor's function rows, in entry order, as read: what a loser's row may fold into. */
  survivorFunctions?: ReadonlyArray<EntityFunctionRow>;
}

/**
 * The merge itself, from rows already read: the planned link moves,
 * the loser's function rows (entities), the loser's `mergedInto` pointer (and, for an entity, its provenance
 * line), the name fold onto the survivor, a journal row for each, and
 * the ledger row, and the withdrawal of the loser's open tasks (`composeWithdrawForRecords`) — in that order. Returns the statements, the
 * survivor's `name_variants` after the fold and what became of the
 * loser's function rows (`functions`, with the survivor's rows after),
 * which a caller merging several losers into one survivor carries into
 * the next pair.
 */
export function composeMergeStatements(
  db: DrizzleD1Database<any>,
  c: MergeComposition,
): { statements: any[]; survivorVariants: string; functions: FunctionArrivals } {
  const { recordType, scope, survivor, loser, linkPlan, userId, reason, now } = c;
  const actedAs = c.actedAs ?? null;
  const taskId = c.taskId ?? null;
  const reviewedBy = c.reviewedBy ?? null;
  // Each record's new version is past the one read, whatever the clock.
  const versionOf = (r: AuthorityRecordSnapshot) =>
    r.updatedAt === undefined ? now : nextVersion(r.updatedAt, now);
  const loserVersion = versionOf(loser);
  const survivorVersion = versionOf(survivor);

  // Names fold unconditionally: the pair is one record, so every form
  // the loser answered to is a form of the survivor.
  const survivorVariants = JSON.stringify(
    Array.from(
      new Set([
        ...parseVariants(survivor.nameVariants),
        loser.displayName,
        ...parseVariants(loser.nameVariants),
      ]),
    ).filter((name) => !c.excludeVariants?.has(name)),
  );

  const day = formatIsoDateTime(now, c.timeZone).slice(0, 10);
  const sourceNote = provenanceLine("Merged into", survivor.displayName, survivor.code, day);

  const table = recordType === "place" ? places : entities;
  // Places have no `sources` column, so the provenance line is written
  // only where there is somewhere to write it — computed once here so
  // the update and the journal row that records it cannot drift.
  const loserSources = loser.sources
    ? `${loser.sources}\n${sourceNote}`
    : sourceNote;
  const loserUpdate =
    recordType === "place"
      ? db
          .update(places)
          .set({ mergedInto: survivor.id, updatedBy: userId, updatedAt: loserVersion })
          .where(and(scope, eq(places.id, loser.id)))
      : db
          .update(entities)
          .set({
            mergedInto: survivor.id,
            sources: loserSources,
            updatedBy: userId,
            updatedAt: loserVersion,
          })
          .where(and(scope, eq(entities.id, loser.id)));

  // `updated_at` is deliberately absent from both diffs: it is a clock
  // stamp, not editorial content, and a revert that wrote an old
  // timestamp back would defeat the conflict test that reads it.
  // `updated_by` is absent too: it is attribution, not content.
  const loserDiff: Record<string, { old: unknown; new: unknown }> = {
    mergedInto: { old: loser.mergedInto, new: survivor.id },
    ...(recordType === "place"
      ? {}
      : { sources: { old: loser.sources, new: loserSources } }),
  };

  // A loser's row of a function the survivor holds folds into it.
  const functions = planFunctionArrivals(
    recordType === "entity" ? (c.survivorFunctions ?? []) : [],
    recordType === "entity" ? (c.loserFunctions ?? []) : [],
  );
  const movedFunctions = functions.moved;

  const statements: any[] = [
    // The open queries on the loser's description links go first, while the links still name it.
    ...(recordType === "entity" ? composeWithdrawForEntityLinks(db, { entityId: loser.id, now }) : []),
    ...linkPlan.statements,
    ...(c.entryLinks ? composeEntryLinkMergePlan(db, c.entryLinks) : composeEntryLinkMergeUnplanned(db, recordType, loser.id, survivor.id)),
    ...arrivingEntityFunctions(db, loser.id, survivor.id, functions, scope, now),
    loserUpdate,
    composeJournalEntry(db, {
      recordId: loser.id,
      recordType,
      userId,
      actedAs,
      taskId,
      reviewedBy,
      kind: "update",
      diff: loserDiff,
      note: reason,
      now,
    }),
    db
      .update(table as any)
      .set({ nameVariants: survivorVariants, updatedBy: userId, updatedAt: survivorVersion })
      .where(and(scope, eq(table.id, survivor.id))),
    composeJournalEntry(db, {
      recordId: survivor.id,
      recordType,
      userId,
      actedAs,
      taskId,
      reviewedBy,
      kind: "update",
      diff: {
        nameVariants: { old: survivor.nameVariants, new: survivorVariants },
      },
      note: reason,
      now,
    }),
    logAuthorityOperation(db, {
      federationId: c.federationId,
      recordType,
      operation: "merge",
      sourceId: loser.id,
      targetId: survivor.id,
      userId,
      // `addVariants` and `leftBehind` are constants on this surface —
      // names always fold, and none of the ruling tenant's links is left
      // behind — but they are written anyway so every merge ledger row
      // reads the same, whichever surface produced it. `leftBehind`
      // counts the ruling tenant's links only: other tenants' links on a
      // shared record stay on the record merged away (module header) and
      // are not counted.
      detail: {
        reason,
        movedLinks: linkPlan.movedLinks,
        droppedLinks: linkPlan.droppedLinks,
        addVariants: true,
        leftBehind: 0,
        ...(recordType === "entity" ? { movedFunctions, foldedFunctions: functions.folded } : {}),
        ...(c.entryLinks ? entryLinkMergeLedger(c.entryLinks) : {}),
        ...(c.detailExtra ?? {}),
      },
      now,
    }),
    // The loser's open possible-duplicate, split and query tasks go with it.
    ...composeWithdrawForRecords(db, { recordType, ids: [loser.id], gone: "merged", now }),
  ];
  return { statements, survivorVariants, functions };
}

/**
 * Who changes the records a composer writes, as the composer checks it
 * before reading anything else. A person acting on a page (`user`) passes
 * the authority mutation gate as every authority write does
 * (`requireAuthorityMutation`): their own workspace's records need the
 * authorities area, shared ones a steward. A task's move (`task`) has
 * already been through the envelope, whose review rules decide who may
 * apply the work; the composer still refuses another workspace's record,
 * and a shared record to anyone but a steward.
 */
export type AuthorityGate = { kind: "user"; user: User } | { kind: "task"; actor: TaskActor };

export const userGate = (user: User): AuthorityGate => ({ kind: "user", user });
export const taskGate = (actor: TaskActor): AuthorityGate => ({ kind: "task", actor });

const gateUserId = (gate: AuthorityGate) => (gate.kind === "user" ? gate.user.id : gate.actor.userId);

/**
 * Checks `gate` against the records a write touches. A refusal is thrown
 * as the gate throws it for a person (a 404 for another workspace's
 * record, a 403 otherwise), and as a 404 or 403 `Response` for a task, so
 * every caller reads one shape.
 */
export async function requireGate(
  db: DrizzleD1Database<any>,
  gate: AuthorityGate,
  tenant: Tenant,
  recordType: AuthorityRecordType,
  ids: readonly string[],
): Promise<void> {
  const { requireAuthorityMutation } = await import("./authority-ownership.server");
  if (gate.kind === "user") {
    await requireAuthorityMutation(db, gate.user, tenant, recordType, ids);
    return;
  }
  const table = recordType === "place" ? places : entities;
  const rows = await db
    .select({ id: table.id, tenantId: table.tenantId })
    .from(table)
    .where(and(eq(table.federationId, tenant.federationId), inArray(table.id, [...ids])))
    .all();
  if (rows.length !== new Set(ids).size || rows.some((r) => r.tenantId !== null && r.tenantId !== tenant.id)) {
    throw new Response("Not found", { status: 404 });
  }
  if (rows.some((r) => r.tenantId === null) && !gate.actor.isSteward) throw new Response("Forbidden", { status: 403 });
}

/** The task a merge or split applies, for its journal rows: the doer as their author, the task and its approver. */
export interface TaskJournalTags {
  taskId: string;
  userId: string;
  reviewedBy: string | null;
}

/** Why a composed merge's batch failed, as `diagnose` reads it after the failure. */
export type MergeConflict = "evidence_stale" | "changed" | "ruled";

export interface PairMergeComposition {
  /** The statements, guards first, for one `db.batch`. */
  items: BatchItem<"sqlite">[];
  /** After a failed batch: which guard stopped it, or null when none did and the error stands. */
  diagnose(err: unknown): Promise<MergeConflict | null>;
  movedLinks: number;
  droppedLinks: number;
}

/**
 * Composes the merge of a duplicate pair, for a batch the caller sends:
 * a task's `onApply` returns its items for the envelope's batch. It runs
 * the gate, reads the records (a record already merged is a 409), checks
 * an entity merge's evidence (a refusal is a 400 whose body is the
 * `EvidenceError`), plans the links (a collision throws
 * `LinkCollisionError`), and opens the batch with its guards (evidence
 * still linked, entities as read, incoming references as read, the loser
 * left without function rows).
 *
 * `journal` names the task: every journal row carries its id and
 * approver, and the doer is their author. With `filedAt` (when the task
 * was filed), the batch also refuses a pair ruled "keep both" since
 * then, by another task in any workspace of the federation, and
 * `diagnose` says `ruled`.
 */
export async function composePairMerge(
  db: DrizzleD1Database<any>,
  input: {
    tenant: Tenant;
    gate: AuthorityGate;
    recordType: AuthorityRecordType;
    survivorId: string;
    loserId: string;
    reason: string | null;
    evidence?: MergeEvidenceInput;
    now: number;
    timeZone?: string;
    journal?: TaskJournalTags;
    /**
     * When the task applying the merge was filed: a "keep both" of the
     * pair recorded since (by another task, in this workspace or another
     * of the federation) refuses the merge (`ruled`).
     */
    filedAt?: number;
  },
): Promise<PairMergeComposition> {
  const { authorityScope } = await import("./authority-ownership.server");
  const { tenant, gate, recordType, survivorId, loserId, reason, now } = input;

  // A record cannot be its own duplicate, and letting the ids coincide
  // would classify every link as a self-collision and delete the lot.
  if (survivorId === loserId) {
    throw new Response("Cannot merge a record into itself", { status: 400 });
  }

  // A merge rewrites BOTH sides, so the pair rule applies exactly as it
  // does on the workbench: free-and-clear only when this tenant owns
  // the survivor and the loser alike.
  await requireGate(db, gate, tenant, recordType, [survivorId, loserId]);

  const survivor = await loadRecord(db, tenant, recordType, survivorId);
  const loser = await loadRecord(db, tenant, recordType, loserId);
  if (!survivor || !loser) {
    throw new Response("Not found", { status: 404 });
  }
  if (survivor.mergedInto || loser.mergedInto) {
    throw new Response("Already merged", { status: 409 });
  }

  // An entity merge needs its evidence: a fact and a cited description
  // on each side, linked as read. A place merge takes none.
  let evidence: MergeEvidence | null = null;
  if (recordType === "entity") {
    const checked = await checkMergeEvidence(db, tenant.id, loserId, survivorId, input.evidence ?? { facts: [], cited: [] });
    if (!checked.ok) throw new Response(checked.error, { status: 400 });
    evidence = checked.evidence;
  }

  const userId = input.journal?.userId ?? gateUserId(gate);
  const tags: JournalTags = input.journal ? { taskId: input.journal.taskId, reviewedBy: input.journal.reviewedBy } : {};

  // The link plan reads only, and refuses a collision before anything is
  // written.
  const linkPlan = await planLinkMoves(db, recordType, survivorId, loserId, userId, now, tenant.id, tags);
  // The entry links read too; a refusal (`EntryLinkMergeRefusal`) also comes before anything is written.
  const entryLinks = await planEntryLinkMerge(db, recordType, loserId, survivorId, {
    tenant,
    user: gate.kind === "user" ? gate.user : { id: gate.actor.userId, isAdmin: gate.actor.isWorkspaceAdmin },
    // A page's person is never a confined volunteer, who reaches no
    // page that merges (`confineVolunteer`); a task's actor with a
    // volunteer's standing reads as one.
    confined: gate.kind === "user" ? false : gate.actor.standing === "volunteer" && !gate.actor.isWorkspaceAdmin,
  });

  // A task's merge: no "keep both" of the pair recorded since the task was filed.
  const notKeptApart =
    input.filedAt === undefined
      ? null
      : sql`NOT EXISTS (SELECT 1 FROM authority_operations o WHERE o.federation_id = ${tenant.federationId} AND o.record_type = ${recordType}
          AND o.operation = 'separate' AND ((o.source_id = ${survivorId} AND o.target_id = ${loserId}) OR (o.source_id = ${loserId} AND o.target_id = ${survivorId}))
          AND o.created_at >= ${input.filedAt})`;

  const loserFunctions =
    recordType === "entity" ? await readEntityFunctionRows(db, loserId) : [];
  const survivorFunctions =
    recordType === "entity" ? await readEntityFunctionRows(db, survivorId) : [];

  const table = recordType === "place" ? places : entities;
  const { statements } = composeMergeStatements(db, {
    recordType,
    scope: authorityScope(table, tenant.federationId, tenant.id),
    federationId: tenant.federationId,
    survivor,
    loser,
    linkPlan,
    userId,
    reason,
    now,
    timeZone: input.timeZone,
    loserFunctions,
    survivorFunctions,
    entryLinks,
    taskId: tags.taskId,
    reviewedBy: tags.reviewedBy,
    ...(evidence || input.journal
      ? { detailExtra: { ...(evidence ? { evidence } : {}), ...(input.journal ? { taskId: input.journal.taskId } : {}) } }
      : {}),
  });

  // An entity merge runs only while both records are as read: the
  // loser's rows are the ones the move names (module header).
  const asRead: EntityAsRead[] =
    recordType === "entity"
      ? [
          { id: loserId, version: loser.updatedAt!, unmerged: true, functionIds: loserFunctions.map((r) => r.id) },
          { id: survivorId, version: survivor.updatedAt!, unmerged: true, functionIds: survivorFunctions.map((r) => r.id) },
        ]
      : [];
  // A place has no version guard of its own: it is merged only while both places are unmerged.
  const placesUnmerged = sql`(SELECT count(*) FROM ${places} WHERE ${places.id} IN (${survivorId}, ${loserId}) AND ${places.mergedInto} IS NULL) = 2`;

  const incoming = linkPlan.incoming;
  const items: any[] = [
    // A cycle of dropped links is deleted whole, its foreign keys checked at the commit.
    ...(linkPlan.deferForeignKeys ? [deferForeignKeys(db)] : []),
    // The cited links are as read: one removed since fails the merge whole.
    ...(evidence ? [evidenceStillLinkedGuard(db, tenant.id, evidence)] : []),
    ...(notKeptApart ? [db.select({ keptApart: failUnless(notKeptApart, "the pair was ruled keep both since the task was filed") }).from(sql`(SELECT 1)`)] : []),
    ...(asRead.length > 0 ? [entitiesAsReadGuard(db, asRead)] : []),
    ...(recordType === "place"
      ? [db.select({ unmerged: failUnless(placesUnmerged, "a place of the pair was merged since it was read") }).from(sql`(SELECT 1)`)]
      : []),
    ...(incoming ? [incomingReferencesAsReadGuard(db, incoming)] : []),
    ...statements,
    ...(asRead.length > 0 ? [entityLeftWithoutFunctionsGuard(db, loserId)] : []),
  ];

  const placesStillUnmerged = async () =>
    (await db.select({ ok: sql<number>`CASE WHEN ${placesUnmerged} THEN 1 ELSE 0 END` }).from(sql`(SELECT 1)`).get())?.ok === 1;

  return {
    items,
    movedLinks: linkPlan.movedLinks,
    droppedLinks: linkPlan.droppedLinks.length,
    async diagnose(err) {
      if (notKeptApart && (await db.select({ ok: sql<number>`CASE WHEN ${notKeptApart} THEN 1 ELSE 0 END` }).from(sql`(SELECT 1)`).get())?.ok !== 1) return "ruled";
      if (evidence && !(await evidenceStillLinked(db, tenant.id, evidence))) return "evidence_stale";
      if (
        (asRead.length > 0 && !(await entitiesStillAsRead(db, asRead))) ||
        (recordType === "place" && !(await placesStillUnmerged())) ||
        (incoming && !(await incomingReferencesStillAsRead(db, incoming))) ||
        (linkPlan.kept && !(await keptLinksHold(db, recordType, linkPlan.kept)))
      ) {
        return "changed";
      }
      // A guard refused the batch: whatever the re-reads find now, it is
      // answered as changed since read, never with the raw error.
      if (isGuardRefusal(err) || isBatchGuardError(err, ENTRY_LINKS_CHANGED)) return "changed";
      return null;
    },
  };
}

// @version v0.12.0
