/**
 * Link writes — the journalled place-link edit and removal, and the
 * entity-link reorder
 *
 * This module deals with the hand writes to a description's links that
 * do not pass through the relation check of `relation-sides.server.ts`:
 * a place link's edit and removal, from the description page and the
 * place page, and the swap of two entity links' order on the
 * description page. Each runs in one batch with its journal rows, read
 * from the stored junction row (`composeStoredLinkJournal`), so the rows
 * agree with what the write did:
 *
 *   - `updatePlaceLink`: an `unlink` row with the link's content before,
 *     under the UPDATE's own condition (the page's scope and the role
 *     check), the UPDATE, and a `link` row with the content after,
 *     written only when the `unlink` row was. Answers whether the link
 *     was updated.
 *   - `deletePlaceLink`: an `unlink` row under the DELETE's condition,
 *     then the DELETE. Answers whether the link was removed.
 *   - `swapEntityLinkSequences`: each of the two links moves to the
 *     other's sequence, each move an `unlink` and a `link` row. The
 *     first move runs only while both links hold the sequences read; the
 *     second only once the first has moved in this batch, which the first
 *     move's `unlink` row records, so the two move together or not at all. A sequence is document order: the swap writes no other
 *     column, and a relation side keeps its relation. Answers whether
 *     both moved.
 *   - `composeLinkRepoint` and `composeLinkDrop` are for the merge and
 *     split workbenches, which move a link from one record to another or
 *     drop it: they return the batch items, for the caller's batch, each
 *     under the condition that the link still points at the record it
 *     leaves. A move is an `unlink` row with the content before, the
 *     UPDATE, and a `link` row with the content after, written only when
 *     the `unlink` row was; a drop is a guard that the link kept in its
 *     place and the dropped link both still hold the key read (else the
 *     batch fails and the merge
 *     answers the conflict; `keptLinksHold` tells that failure apart),
 *     the kept link's attribution certainty raised to the dropped link's
 *     when the dropped link's is less certain (`composeKeptCertainty`),
 *     an `unlink` row and the DELETE.
 *     Each row is read from the stored link at its point in the batch,
 *     so a repoint of the same link earlier in the batch and the move
 *     read as one chain, and a link moved off the record before the
 *     batch is neither moved nor journalled.
 *
 * Hand edits carry no run, so every row's `run_id` is NULL.
 *
 * @version v0.11.0
 */
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { descriptionEntities, descriptionPlaces } from "../db/schema";
import { composeStoredLinkJournal, type LinkJournal, type LinkJunction } from "./stewardship.server";

/** Update one place link where `where` holds, journalled as `unlink` + `link`. */
export async function updatePlaceLink(
  db: DrizzleD1Database<any>,
  linkId: string,
  where: SQL,
  set: Partial<typeof descriptionPlaces.$inferInsert>,
  journal: LinkJournal,
): Promise<boolean> {
  const condition = and(eq(descriptionPlaces.id, linkId), where)!;
  const before = crypto.randomUUID();
  const [, updated] = await db.batch([
    composeStoredLinkJournal(db, { ...journal, junction: "place", where: condition, kind: "unlink", id: before }),
    db.update(descriptionPlaces).set(set).where(condition).returning({ id: descriptionPlaces.id }),
    composeStoredLinkJournal(db, {
      ...journal,
      junction: "place",
      where: eq(descriptionPlaces.id, linkId),
      kind: "link",
      id: crypto.randomUUID(),
      onlyIfJournal: before,
    }),
  ]);
  return updated.length === 1;
}

/** Delete one place link where `where` holds, journalled as `unlink`. */
export async function deletePlaceLink(
  db: DrizzleD1Database<any>,
  linkId: string,
  where: SQL,
  journal: LinkJournal,
): Promise<boolean> {
  const condition = and(eq(descriptionPlaces.id, linkId), where)!;
  const [, deleted] = await db.batch([
    composeStoredLinkJournal(db, { ...journal, junction: "place", where: condition, kind: "unlink", id: crypto.randomUUID() }),
    db.delete(descriptionPlaces).where(condition).returning({ id: descriptionPlaces.id }),
  ]);
  return deleted.length === 1;
}

/** The link `id` holds `sequence`. */
const holds = (id: string, sequence: number): SQL =>
  sql`EXISTS (SELECT 1 FROM description_entities AS held WHERE held.id = ${id} AND held.sequence = ${sequence})`;

/** Swap the sequences of two entity links, as read, in one batch with their journal rows. */
export async function swapEntityLinkSequences(
  db: DrizzleD1Database<any>,
  a: { id: string; sequence: number },
  b: { id: string; sequence: number },
  journal: LinkJournal,
): Promise<boolean> {
  // a moves while both hold the sequences read; b moves only once a has
  // moved, which a's `unlink` row of this batch records. A holding b's
  // sequence is not enough: another edit may have put it there.
  const aBefore = crypto.randomUUID();
  const bBefore = crypto.randomUUID();
  const aMoves = and(eq(descriptionEntities.id, a.id), eq(descriptionEntities.sequence, a.sequence), holds(b.id, b.sequence))!;
  const bMoves = and(
    eq(descriptionEntities.id, b.id),
    eq(descriptionEntities.sequence, b.sequence),
    holds(a.id, b.sequence),
    sql`EXISTS (SELECT 1 FROM changelog WHERE id = ${aBefore})`,
  )!;
  const entity = { ...journal, junction: "entity" as const };
  const results = await db.batch([
    composeStoredLinkJournal(db, { ...entity, where: aMoves, kind: "unlink", id: aBefore }),
    db.update(descriptionEntities).set({ sequence: b.sequence }).where(aMoves).returning({ id: descriptionEntities.id }),
    composeStoredLinkJournal(db, { ...entity, where: eq(descriptionEntities.id, a.id), kind: "link", id: crypto.randomUUID(), onlyIfJournal: aBefore }),
    composeStoredLinkJournal(db, { ...entity, where: bMoves, kind: "unlink", id: bBefore }),
    db.update(descriptionEntities).set({ sequence: a.sequence }).where(bMoves).returning({ id: descriptionEntities.id }),
    composeStoredLinkJournal(db, { ...entity, where: eq(descriptionEntities.id, b.id), kind: "link", id: crypto.randomUUID(), onlyIfJournal: bBefore }),
  ]);
  return results[1].length === 1 && results[4].length === 1;
}

/** The link `linkId` of `junction` points at `recordId`. */
function pointsAt(junction: LinkJunction, linkId: string, recordId: string): SQL {
  return junction === "entity"
    ? and(eq(descriptionEntities.id, linkId), eq(descriptionEntities.entityId, recordId))!
    : and(eq(descriptionPlaces.id, linkId), eq(descriptionPlaces.placeId, recordId))!;
}

/** Move one link from `fromId` to `toId`, journalled as `unlink` + `link`, for the caller's batch. */
export function composeLinkRepoint(
  db: DrizzleD1Database<any>,
  l: { junction: LinkJunction; linkId: string; fromId: string; toId: string },
  journal: LinkJournal,
): BatchItem<"sqlite">[] {
  const where = pointsAt(l.junction, l.linkId, l.fromId);
  const before = crypto.randomUUID();
  const update =
    l.junction === "entity"
      ? db.update(descriptionEntities).set({ entityId: l.toId }).where(where)
      : db.update(descriptionPlaces).set({ placeId: l.toId }).where(where);
  const byId = l.junction === "entity" ? eq(descriptionEntities.id, l.linkId) : eq(descriptionPlaces.id, l.linkId);
  return [
    composeStoredLinkJournal(db, { ...journal, junction: l.junction, where, kind: "unlink", id: before }),
    update,
    composeStoredLinkJournal(db, {
      ...journal,
      junction: l.junction,
      where: byId,
      kind: "link",
      id: crypto.randomUUID(),
      onlyIfJournal: before,
    }),
  ];
}

/**
 * The link a collision drop keeps in place of the one it drops: its id,
 * the record it points at, and the key it holds under the unique index,
 * as read.
 */
export interface KeptLink {
  id: string;
  recordId: string;
  descriptionId: string;
  role: string | null;
  /** An entity link's `related_to`; a place link has none. */
  relatedTo?: string | null;
  /** The link dropped for it, and the record that link points at, as read. */
  donorId: string;
  donorRecordId: string;
}

/** A link `id` pointing at `recordId` holds the collision key of `k`. */
function holdsKey(junction: LinkJunction, alias: string, id: string, recordId: string, k: KeptLink): SQL {
  const a = sql.raw(alias);
  return junction === "entity"
    ? sql`EXISTS (SELECT 1 FROM description_entities AS ${a} WHERE ${a}.id = ${id} AND ${a}.entity_id = ${recordId} AND ${a}.description_id = ${k.descriptionId} AND ${a}.role IS ${k.role} AND ${a}.related_to IS ${k.relatedTo ?? null})`
    : sql`EXISTS (SELECT 1 FROM description_places AS ${a} WHERE ${a}.id = ${id} AND ${a}.place_id = ${recordId} AND ${a}.description_id = ${k.descriptionId} AND ${a}.role IS ${k.role})`;
}

/**
 * The kept link and the link dropped for it both still hold the
 * collision key read (description, role and, for an entity link, the
 * link it names), each pointing at its record: the drop is still the
 * collision it was planned as.
 */
function keptHolds(junction: LinkJunction, k: KeptLink): SQL {
  return sql`(${holdsKey(junction, "kept", k.id, k.recordId, k)} AND ${holdsKey(junction, "donor", k.donorId, k.donorRecordId, k)})`;
}

/** Whether each drop of `kept` is still the collision read, to tell a failed drop guard from any other failure. */
export async function keptLinksHold(db: DrizzleD1Database<any>, junction: LinkJunction, kept: KeptLink[]): Promise<boolean> {
  for (const k of kept) {
    const row = await db.select({ ok: sql<number>`CASE WHEN ${keptHolds(junction, k)} THEN 1 ELSE 0 END` }).from(sql`(SELECT 1)`).get();
    if (row?.ok !== 1) return false;
  }
  return true;
}

/**
 * Drop the link `kept.donorId`, which points at `kept.donorRecordId`,
 * because `kept` holds its key, journalled as `unlink`, for the caller's
 * batch. The items open with a guard that fails the batch unless both
 * links still hold the key read (`json()` of text that is not JSON
 * raises): a drop whose kept link was removed, or whose own link no
 * longer collides (its role changed), would lose a relationship, so the
 * merge is refused instead.
 */
export function composeLinkDrop(
  db: DrizzleD1Database<any>,
  l: { junction: LinkJunction; kept: KeptLink; withGuard?: boolean },
  journal: LinkJournal,
): BatchItem<"sqlite">[] {
  const where = pointsAt(l.junction, l.kept.donorId, l.kept.donorRecordId);
  const guard = l.withGuard === false ? [] : [composeKeptGuard(db, l.junction, l.kept)];
  const certainty = composeKeptCertainty(db, l.junction, l.kept, journal);
  if (l.junction === "entity") {
    return [
      ...guard,
      ...certainty,
      composeStoredLinkJournal(db, { ...journal, junction: "entity", where, kind: "unlink" }),
      db.delete(descriptionEntities).where(where),
    ];
  }
  return [
    ...guard,
    ...certainty,
    composeStoredLinkJournal(db, { ...journal, junction: "place", where, kind: "unlink" }),
    db.delete(descriptionPlaces).where(where),
  ];
}

/** An attribution certainty's rank: NULL (the source states the link) 0, `probable` 1, `possible` 2. */
const certaintyRank = (value: SQL): SQL => sql`(CASE ${value} WHEN 'possible' THEN 2 WHEN 'probable' THEN 1 ELSE 0 END)`;

/**
 * The items, for the caller's batch before the drop, that give `kept`
 * the attribution certainty of the link dropped for it when that one is
 * less certain (migration 0143): an `unlink` row with the kept link's
 * content before, the UPDATE, and a `link` row with its content after,
 * written only when the `unlink` row was. Both values are read from the
 * stored rows at that point in the batch, and the three items do nothing
 * when the kept link is already as uncertain or more.
 */
export function composeKeptCertainty(
  db: DrizzleD1Database<any>,
  junction: LinkJunction,
  kept: KeptLink,
  journal: LinkJournal,
): BatchItem<"sqlite">[] {
  const table = junction === "entity" ? descriptionEntities : descriptionPlaces;
  const donor =
    junction === "entity"
      ? sql`(SELECT donor.attribution_certainty FROM description_entities AS donor WHERE donor.id = ${kept.donorId} AND donor.entity_id = ${kept.donorRecordId})`
      : sql`(SELECT donor.attribution_certainty FROM description_places AS donor WHERE donor.id = ${kept.donorId} AND donor.place_id = ${kept.donorRecordId})`;
  const raises = and(eq(table.id, kept.id), sql`${certaintyRank(donor)} > ${certaintyRank(sql`${table.attributionCertainty}`)}`)!;
  const before = crypto.randomUUID();
  return [
    composeStoredLinkJournal(db, { ...journal, junction, where: raises, kind: "unlink", id: before }),
    junction === "entity"
      ? db.update(descriptionEntities).set({ attributionCertainty: donor as never }).where(raises)
      : db.update(descriptionPlaces).set({ attributionCertainty: donor as never }).where(raises),
    composeStoredLinkJournal(db, { ...journal, junction, where: eq(table.id, kept.id), kind: "link", id: crypto.randomUUID(), onlyIfJournal: before }),
  ];
}

/**
 * The guard of one collision drop alone (`composeLinkDrop`), for a batch
 * that also repoints relations: it goes before the repoints, so it reads
 * the links as the plan read them, and the drop then goes with
 * `withGuard: false`. A repoint the merge itself plans can change a kept
 * link's `related_to`, which a guard placed after it would take for a
 * concurrent change.
 */
export function composeKeptGuard(db: DrizzleD1Database<any>, junction: LinkJunction, kept: KeptLink): BatchItem<"sqlite"> {
  return db
    .select({ kept: sql<number>`CASE WHEN ${keptHolds(junction, kept)} THEN 1 ELSE json('the link kept in place of a dropped one changed since it was read') END` })
    .from(sql`(SELECT 1)`);
}

/**
 * `links` in dependency order: a link that names another of them (its
 * `related_to`) before the link it names, and otherwise in the order
 * given. The foreign key on `related_to` refuses dropping a link while
 * another still names it, so a merge drops in this order. A loop of
 * names is taken as it stands.
 */
export function namingFirst<T extends { id: string; relatedTo?: unknown }>(links: readonly T[]): T[] {
  return dependencyOrder(links).ordered;
}

/**
 * `links` in dependency order (`namingFirst`), and the ids of those that
 * name each other in a cycle. Each link names at most one other, so the
 * links left once every link no other names has been taken are exactly
 * the cycles; they come last.
 */
export function dependencyOrder<T extends { id: string; relatedTo?: unknown }>(links: readonly T[]): { ordered: T[]; cyclic: Set<string> } {
  const pending = [...links];
  const ordered: T[] = [];
  const cyclic = new Set<string>();
  while (pending.length > 0) {
    const namedByOther = (l: T) => pending.some((o) => o !== l && o.relatedTo === l.id);
    const free = pending.filter((l) => !namedByOther(l));
    if (free.length === 0) for (const l of pending) cyclic.add(l.id);
    const take = free.length > 0 ? free : [...pending];
    for (const l of take) {
      ordered.push(l);
      pending.splice(pending.indexOf(l), 1);
    }
  }
  return { ordered, cyclic };
}

/**
 * The drops of entity links that name each other in a cycle, for the
 * caller's batch after their guards: none can be deleted first while
 * another still names it. Each link's `unlink` row is written first,
 * read from the link as stored, so it records the real before-image;
 * then the links are deleted together, only while each still points at
 * the record it leaves. Before them, each kept link takes its dropped
 * link's attribution certainty when that one is less certain
 * (`composeKeptCertainty`). The batch must open with `deferForeignKeys`, so
 * the foreign key on `related_to` is checked when the batch commits,
 * once every member of the cycle is gone, not at each delete.
 */
export function composeCycleDrops(db: DrizzleD1Database<any>, kept: readonly KeptLink[], journal: LinkJournal): BatchItem<"sqlite">[] {
  if (kept.length === 0) return [];
  const ids = sql`(SELECT value FROM json_each(${JSON.stringify(kept.map((k) => k.donorId))}))`;
  const records = sql`(SELECT value FROM json_each(${JSON.stringify(kept.map((k) => k.donorRecordId))}))`;
  const dropped = sql`${descriptionEntities.id} IN ${ids} AND ${descriptionEntities.entityId} IN ${records}`;
  return [
    ...kept.flatMap((k) => composeKeptCertainty(db, "entity", k, journal)),
    composeStoredLinkJournal(db, { ...journal, junction: "entity", where: dropped, kind: "unlink" }),
    db.delete(descriptionEntities).where(dropped),
  ];
}

/**
 * `PRAGMA defer_foreign_keys = ON`, the first statement of a batch that
 * drops a cycle of links (`composeCycleDrops`): D1 runs a batch as one
 * transaction, and the pragma moves its foreign-key checks to the
 * commit (migration 0071's header). It lasts for that transaction only.
 */
export function deferForeignKeys(db: DrizzleD1Database<any>): BatchItem<"sqlite"> {
  return db.run(sql.raw("PRAGMA defer_foreign_keys = ON")) as unknown as BatchItem<"sqlite">;
}

/**
 * Whether `err` is a batch refused by one of the guards that fail by
 * `json()` of text that is not JSON. A caller that finds nothing else
 * changed answers such a refusal as changed since read, never with the
 * raw error.
 */
export function isGuardRefusal(err: unknown): boolean {
  const text = (e: unknown): string => (e instanceof Error ? `${e.message} ${text((e as { cause?: unknown }).cause)}` : String(e ?? ""));
  return /malformed JSON/i.test(text(err));
}

// @version v0.11.0
