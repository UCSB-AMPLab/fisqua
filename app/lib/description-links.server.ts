/**
 * Links between related descriptions — writes and reads
 *
 * This module deals with the links that relate one description to
 * another in the same workspace (`description_links`, migration 0157).
 * There is one kind of link, "related", and it holds both ways: a pair
 * is stored once, the lower id first, and both descriptions read the
 * same row. The description editor's intents and the delete paths go
 * through here:
 *
 *   - `orderPair` puts two ids in the stored order.
 *   - `addDescriptionLink` adds a link from the description edited to
 *     another, in one batch: the INSERT, guarded in SQL on both
 *     descriptions being in the workspace, and the `link` row of the
 *     journal against the description edited, read from the stored pair
 *     row, so it is written only when the INSERT was. A link to the
 *     description itself is refused before any write (`self`); a
 *     description missing or of another workspace is `not_found`,
 *     whether found so before the batch or inside it; a pair already
 *     stored, from either side, is `duplicate`, which the unique index
 *     decides, so two people adding the same pair at once get one row
 *     and one refusal.
 *   - `removeDescriptionLink` removes a link from either of its
 *     descriptions: the `unlink` row against the description edited,
 *     read from the stored row under the DELETE's own condition (the
 *     link, the workspace and that description on one side), then the
 *     DELETE. A link not there is `not_linked`.
 *   - `readDescriptionLinks` gives the other side of every pair a
 *     description is on, with its reference code and title, sorted by
 *     reference code.
 *   - `searchLinkableDescriptions` is the editor's search for a
 *     description to link: as the record pages' description search, by
 *     title or reference code with at least two characters, 20 at most,
 *     leaving out the description itself and those already linked.
 *   - `composeDescriptionLinkUnlinks` gives a delete's batch one
 *     `unlink` row per pair the deleted description is on, against it,
 *     to be placed before the DELETE whose cascade removes the pairs,
 *     under the delete's own condition (`guard`), so a delete that does
 *     not land journals nothing.
 *
 * No link write moves either description's version (`updated_at`), so
 * an editor open on the other description is not refused by a link
 * made from this one. Hand edits carry no run.
 *
 * @version v0.12.0
 */
import { and, eq, ne, or, sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { descriptionLinks, descriptions, type ChangelogActedAs } from "../db/schema";
import { composeStoredDescriptionLinkJournal } from "./stewardship.server";

export type DescriptionLinkRefusal = "self" | "duplicate" | "not_found" | "not_linked";

/** The two ids in the stored order, the lower first. */
export function orderPair(x: string, y: string): [string, string] {
  return x < y ? [x, y] : [y, x];
}

const isUniqueViolation = (e: unknown): boolean =>
  /UNIQUE constraint/.test(String(e)) || /UNIQUE constraint/.test(String((e as { cause?: unknown })?.cause));

/** Both descriptions are in the workspace, at this point of the batch. */
const bothInTenant = (tenantId: string, a: string, b: string) =>
  sql`(SELECT COUNT(*) FROM ${descriptions} WHERE ${descriptions.tenantId} = ${tenantId} AND ${descriptions.id} IN (${a}, ${b})) = 2`;

/** Add a link from `fromId` to `toId`, journalled against `fromId`. */
export async function addDescriptionLink(
  db: DrizzleD1Database<any>,
  args: { tenantId: string; fromId: string; toId: string; userId: string; now: number },
): Promise<{ ok: true; linkId: string } | { ok: false; error: DescriptionLinkRefusal }> {
  const { tenantId, fromId, toId, userId, now } = args;
  if (fromId === toId) return { ok: false, error: "self" };
  const found = await db
    .select({ id: descriptions.id })
    .from(descriptions)
    .where(and(eq(descriptions.tenantId, tenantId), or(eq(descriptions.id, fromId), eq(descriptions.id, toId))))
    .all();
  if (found.length !== 2) return { ok: false, error: "not_found" };
  const [a, b] = orderPair(fromId, toId);
  const linkId = crypto.randomUUID();
  try {
    const [inserted] = await db.batch([
      db
        .insert(descriptionLinks)
        .select(sql`SELECT ${linkId}, ${tenantId}, ${a}, ${b}, ${userId}, ${now} WHERE ${bothInTenant(tenantId, a, b)}`)
        .returning({ id: descriptionLinks.id }),
      composeStoredDescriptionLinkJournal(db, { where: eq(descriptionLinks.id, linkId), recordId: fromId, kind: "link", userId, now, id: crypto.randomUUID() }),
    ]);
    if (inserted.length !== 1) return { ok: false, error: "not_found" };
  } catch (e) {
    if (isUniqueViolation(e)) return { ok: false, error: "duplicate" };
    throw e;
  }
  return { ok: true, linkId };
}

/** Remove the link `linkId` from `fromId`, one of its descriptions, journalled against `fromId`. */
export async function removeDescriptionLink(
  db: DrizzleD1Database<any>,
  args: { tenantId: string; fromId: string; linkId: string; userId: string; now: number },
): Promise<{ ok: true } | { ok: false; error: "not_linked" }> {
  const { tenantId, fromId, linkId, userId, now } = args;
  const condition = and(
    eq(descriptionLinks.id, linkId),
    eq(descriptionLinks.tenantId, tenantId),
    or(eq(descriptionLinks.descriptionAId, fromId), eq(descriptionLinks.descriptionBId, fromId)),
  )!;
  const [, deleted] = await db.batch([
    composeStoredDescriptionLinkJournal(db, { where: condition, recordId: fromId, kind: "unlink", userId, now, id: crypto.randomUUID() }),
    db.delete(descriptionLinks).where(condition).returning({ id: descriptionLinks.id }),
  ]);
  return deleted.length === 1 ? { ok: true } : { ok: false, error: "not_linked" };
}

export interface RelatedDescription {
  linkId: string;
  id: string;
  referenceCode: string;
  title: string;
}

/** The other side of every pair `descriptionId` is on, sorted by reference code. */
export async function readDescriptionLinks(db: DrizzleD1Database<any>, tenantId: string, descriptionId: string): Promise<RelatedDescription[]> {
  const fields = { linkId: descriptionLinks.id, id: descriptions.id, referenceCode: descriptions.referenceCode, title: descriptions.title };
  const [asA, asB] = await Promise.all([
    db
      .select(fields)
      .from(descriptionLinks)
      .innerJoin(descriptions, and(eq(descriptions.id, descriptionLinks.descriptionBId), eq(descriptions.tenantId, tenantId)))
      .where(and(eq(descriptionLinks.tenantId, tenantId), eq(descriptionLinks.descriptionAId, descriptionId)))
      .all(),
    db
      .select(fields)
      .from(descriptionLinks)
      .innerJoin(descriptions, and(eq(descriptions.id, descriptionLinks.descriptionAId), eq(descriptions.tenantId, tenantId)))
      .where(and(eq(descriptionLinks.tenantId, tenantId), eq(descriptionLinks.descriptionBId, descriptionId)))
      .all(),
  ]);
  return [...asA, ...asB].sort((x, y) => (x.referenceCode < y.referenceCode ? -1 : x.referenceCode > y.referenceCode ? 1 : 0));
}

export interface LinkableDescription {
  id: string;
  referenceCode: string;
  title: string;
  descriptionLevel: string;
}

/** Descriptions of the workspace matching `q` that `descriptionId` could be linked to. */
export async function searchLinkableDescriptions(
  db: DrizzleD1Database<any>,
  tenantId: string,
  descriptionId: string,
  q: string,
): Promise<LinkableDescription[]> {
  const term = q.trim();
  if (term.length < 2) return [];
  const like = `%${term}%`;
  return db
    .select({ id: descriptions.id, referenceCode: descriptions.referenceCode, title: descriptions.title, descriptionLevel: descriptions.descriptionLevel })
    .from(descriptions)
    .where(
      and(
        eq(descriptions.tenantId, tenantId),
        ne(descriptions.id, descriptionId),
        sql`(${descriptions.title} LIKE ${like} OR ${descriptions.referenceCode} LIKE ${like})`,
        sql`NOT EXISTS (SELECT 1 FROM ${descriptionLinks} WHERE ${descriptionLinks.tenantId} = ${tenantId} AND ((${descriptionLinks.descriptionAId} = ${descriptionId} AND ${descriptionLinks.descriptionBId} = ${descriptions.id}) OR (${descriptionLinks.descriptionBId} = ${descriptionId} AND ${descriptionLinks.descriptionAId} = ${descriptions.id})))`,
      ),
    )
    .limit(20)
    .all();
}

/** One `unlink` row per pair `descriptionId` is on, against it, for a delete's batch. */
export function composeDescriptionLinkUnlinks(
  db: DrizzleD1Database<any>,
  where: { descriptionId: string; tenantId: string; guard?: SQL },
  journal: { userId: string; now: number; actedAs?: ChangelogActedAs | null; runId?: string | null },
): BatchItem<"sqlite"> {
  return composeStoredDescriptionLinkJournal(db, {
    where: and(
      eq(descriptionLinks.tenantId, where.tenantId),
      or(eq(descriptionLinks.descriptionAId, where.descriptionId), eq(descriptionLinks.descriptionBId, where.descriptionId)),
      where.guard,
    )!,
    recordId: where.descriptionId,
    kind: "unlink",
    userId: journal.userId,
    now: journal.now,
    actedAs: journal.actedAs ?? null,
    runId: journal.runId ?? null,
  });
}

// @version v0.12.0
