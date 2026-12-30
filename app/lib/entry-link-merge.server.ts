/**
 * Entry links through a merge
 *
 * This module deals with the links between entries and the person or
 * place a merge retires (`entry_entities`, `entry_places`, migration
 * 0155). Entries belong to workspaces, and a merge of a shared record
 * moves every workspace's entry links, so the merge has to establish
 * three things before it writes anything:
 *
 *   - the two records differ. A record merged into itself would find
 *     each of its links as its own collision and delete them all, so
 *     `planEntryLinkMerge` and `composeEntryLinkMergeUnplanned` refuse
 *     it (`self_merge`).
 *   - the record it merges into is available in every workspace whose
 *     entries link the record merged away: the survivor is shared, or that
 *     workspace owns it (the rule the editor's
 *     loader and linker apply, `authorityScope`). Otherwise the merge is
 *     refused, with the number of entries affected (`not_visible`).
 *     Both records are in one federation, and so is every workspace that
 *     links them, so the survivor's owner settles it.
 *   - a link the survivor already has on the same entry in the same role
 *     (a collision, which the unique index on entry, record and role
 *     forbids keeping twice) loses nothing. Each field of the link
 *     merged away (the role note, the role as written, and for a person
 *     the name as recorded, the honorific and the attributes) that the
 *     survivor's link leaves empty is carried onto it; the attribution
 *     certainty becomes the less certain of the two, as a description
 *     link's does in a merge (`../pair-merge.server.ts`). Where both
 *     links hold different values in a field, the merge is refused
 *     (`collision`). The refusal names the entry and the role only when
 *     the person acting may open the entry (`EntryLinkMergeReader`);
 *     otherwise it gives the number of such entries.
 *
 * `planEntryLinkMerge` reads the links once, in one string SQLite
 * computes (`linksAsReadSql`), and decides from that string alone; it
 * throws an `EntryLinkMergeRefusal` for any of the three. Its plan
 * carries the string, and `composeEntryLinkMergePlan` writes from the
 * plan in the caller's batch: a guard that the links are still as read
 * and one that every linking workspace still sees the survivor (both
 * `ENTRY_LINKS_CHANGED`), the fields carried onto each kept link, the
 * deletion of each link merged away, and the move of every other link
 * to the survivor, each followed by a guard on the number of rows it
 * wrote. Each link the merge writes loses its
 * `proposal_task_id`, so the description creation's fingerprint covers
 * it again (`../promote/promote.server.ts`); the proposal tasks of a
 * collision's links are kept in the ledger row. `entryLinkMergeLedger`
 * gives the ledger row's detail when the merge touched any entry link
 * (nothing otherwise): the number of links moved and, for each
 * collision, the entry, the role, the two links, the fields carried and
 * the row deleted, as a description link collision is recorded.
 *
 * `composeEntryLinkMergeUnplanned` serves the command line merges, which
 * compose their statements without a read of the entry links. Its guard
 * refuses the batch when any link merged away would collide or would
 * land in a workspace where the survivor is not available
 * (`ENTRY_LINK_MERGE_REFUSED`), and otherwise it moves the links.
 *
 * @version v0.12.0
 */

import type { Tenant } from "../context";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { eq, sql, type SQL } from "drizzle-orm";
import { entryEntities, entryPlaces } from "../db/schema";
import { composeBatchGuard } from "./batch-guard.server";
import type { AuthorityRecordType } from "./authority-ownership.server";

/** The guard code of a merge whose entry links changed since they were read. */
export const ENTRY_LINKS_CHANGED = "entry_links_changed";
/** The guard code of a command line merge refused for its entry links. */
export const ENTRY_LINK_MERGE_REFUSED = "entry_link_merge_refused";

export type EntryLinkMergeRefusalCode = "self_merge" | "not_visible" | "collision";

/** Why a merge cannot move the entry links (module header). */
export class EntryLinkMergeRefusal extends Error {
  constructor(
    public readonly code: EntryLinkMergeRefusalCode,
    public readonly detail: { count?: number; entryTitle?: string | null; role?: string } = {},
  ) {
    super(`Entry links refuse the merge: ${code}`);
    this.name = "EntryLinkMergeRefusal";
  }
}

interface Shape {
  table: "entry_entities" | "entry_places";
  record: "entities" | "places";
  column: "entity_id" | "place_id";
  /** The fields compared and carried in a collision, besides the certainty. */
  fields: readonly string[];
}

const SHAPES: Record<AuthorityRecordType, Shape> = {
  entity: { table: "entry_entities", record: "entities", column: "entity_id", fields: ["role_note", "role_raw", "name_as_recorded", "honorific", "attributes"] },
  place: { table: "entry_places", record: "places", column: "place_id", fields: ["role_note", "role_raw"] },
};

const raw = (s: string) => sql.raw(s);

/** Whether a field's value counts as empty. */
function isEmpty(field: string, value: unknown): boolean {
  return value == null || value === "" || (field === "attributes" && value === "{}");
}

const CERTAINTY_RANK: Record<string, number> = { probable: 1, possible: 2 };
const lessCertain = (a: string | null, b: string | null) => ((CERTAINTY_RANK[b ?? ""] ?? 0) > (CERTAINTY_RANK[a ?? ""] ?? 0) ? b : a);

/** The columns of each link the merge reads, in the as-read string's order. */
function columnsOf(shape: Shape): string[] {
  return ["id", "tenant_id", "entry_id", shape.column, "role", ...shape.fields, "attribution_certainty", "proposal_task_id", ...(shape.table === "entry_entities" ? ["sequence"] : []), "created_at"];
}

/** Every link to either record that the merge reads, in one string SQLite builds the same way each time. */
function linksAsReadSql(shape: Shape, loserId: string, survivorId: string): SQL {
  const cols = columnsOf(shape);
  return sql`(SELECT json_group_array(json_array(${raw(cols.join(", "))})) FROM (SELECT * FROM ${raw(shape.table)}
    WHERE ${raw(shape.column)} = ${loserId}
       OR (${raw(shape.column)} = ${survivorId} AND entry_id IN (SELECT entry_id FROM ${raw(shape.table)} WHERE ${raw(shape.column)} = ${loserId}))
    ORDER BY id))`;
}

/**
 * Whether the survivor is available in the workspace of the link row `alias`: the
 * survivor is shared, or that workspace owns it, and it is not merged
 * away. A merge joins two records of one federation, and a workspace
 * links only records of its own federation, so the federation needs no
 * check of its own.
 */
function survivorVisibleSql(shape: Shape, alias: string, survivorId: string): SQL {
  return sql`EXISTS (SELECT 1 FROM ${raw(shape.record)} r
    WHERE r.id = ${survivorId} AND r.merged_into IS NULL AND (r.tenant_id IS NULL OR r.tenant_id = ${raw(`${alias}.tenant_id`)}))`;
}

export interface EntryLinkCollision {
  entryId: string;
  role: string;
  keptId: string;
  droppedId: string;
  /** The fields carried from the dropped link onto the kept one. */
  filled: string[];
  /** The kept link's certainty after the merge, when it changed. */
  certainty?: { from: string | null; to: string | null };
  /** The dropped row as read. */
  dropped: Record<string, unknown>;
  /** The proposal tasks either link carried. */
  proposalTaskIds: string[];
}

export interface EntryLinkMergePlan {
  recordType: AuthorityRecordType;
  loserId: string;
  survivorId: string;
  asRead: string;
  /** The links that move to the survivor. */
  moved: number;
  collisions: EntryLinkCollision[];
}

type LinkRow = Record<string, unknown> & { id: string; tenant_id: string; entry_id: string; role: string; attribution_certainty: string | null; proposal_task_id: string | null };

/**
 * The person acting on the merge, so that a refusal names an entry only
 * when that person may read it: an entry of the acting workspace, in a
 * project the person belongs to (or any, for an admin). Without one, a
 * refusal names no entry.
 */
export interface EntryLinkMergeReader {
  tenant: Tenant;
  user: { id: string; isAdmin: boolean };
  /** Whether the reader is a confined volunteer, who reads only the entries their tasks cover (`volunteerReadableEntryIds`). */
  confined: boolean;
}

/** The entries of `links` the reader may read (`EntryLinkMergeReader`), in grouped reads. */
async function readable(db: DrizzleD1Database<any>, reader: EntryLinkMergeReader | undefined, links: readonly LinkRow[]): Promise<Set<string>> {
  if (!reader) return new Set();
  const own = links.filter((l) => l.tenant_id === reader.tenant.id).map((l) => l.entry_id);
  const { readableEntryIds } = await import("./permissions.server");
  const open = await readableEntryIds(db, reader.tenant, reader.user.id, reader.user.isAdmin, own);
  const { confineReadableEntries } = await import("./volunteer.server");
  return confineReadableEntries(db, { tenant: reader.tenant, userId: reader.user.id, confined: reader.confined }, open);
}

/** Reads the entry links a merge moves and decides what becomes of each (module header). */
export async function planEntryLinkMerge(
  db: DrizzleD1Database<any>,
  recordType: AuthorityRecordType,
  loserId: string,
  survivorId: string,
  reader?: EntryLinkMergeReader,
): Promise<EntryLinkMergePlan> {
  if (loserId === survivorId) throw new EntryLinkMergeRefusal("self_merge");
  const shape = SHAPES[recordType];
  // One read: the decisions, the guard and the ledger all come from the same rows.
  const asRead = (await db.get<{ v: string }>(sql`SELECT ${linksAsReadSql(shape, loserId, survivorId)} AS v`))?.v ?? "[]";
  const cols = columnsOf(shape);
  const rows: LinkRow[] = (JSON.parse(asRead) as unknown[][]).map((values) => Object.fromEntries(cols.map((c, i) => [c, values[i]])) as LinkRow);
  const losing = rows.filter((r) => r[shape.column] === loserId);
  const keeping = rows.filter((r) => r[shape.column] === survivorId);
  if (losing.length > 0) {
    const survivor = await db.get<{ tenant_id: string | null; merged_into: string | null }>(sql`SELECT tenant_id, merged_into FROM ${raw(shape.record)} WHERE id = ${survivorId}`);
    const sees = (tenantId: string) => !!survivor && survivor.merged_into === null && (survivor.tenant_id === null || survivor.tenant_id === tenantId);
    const hidden = new Set(losing.filter((l) => !sees(l.tenant_id)).map((l) => l.entry_id));
    if (hidden.size > 0) throw new EntryLinkMergeRefusal("not_visible", { count: hidden.size });
  }
  const keptBy = new Map(keeping.map((k) => [`${k.entry_id}\u0000${k.role}`, k]));
  const collisions: EntryLinkCollision[] = [];
  const conflicting: LinkRow[] = [];
  for (const lose of losing) {
    const kept = keptBy.get(`${lose.entry_id}\u0000${lose.role}`);
    if (!kept) continue;
    const filled: string[] = [];
    let conflict = false;
    for (const field of shape.fields) {
      const a = kept[field];
      const b = lose[field];
      if (isEmpty(field, b) || a === b) continue;
      if (isEmpty(field, a)) filled.push(field);
      else conflict = true;
    }
    if (conflict) {
      conflicting.push(lose);
      continue;
    }
    const to = lessCertain(kept.attribution_certainty, lose.attribution_certainty);
    collisions.push({
      entryId: lose.entry_id,
      role: lose.role,
      keptId: kept.id,
      droppedId: lose.id,
      filled,
      ...(to !== kept.attribution_certainty ? { certainty: { from: kept.attribution_certainty, to } } : {}),
      dropped: lose,
      proposalTaskIds: [kept.proposal_task_id, lose.proposal_task_id].filter((t): t is string => !!t),
    });
  }
  if (conflicting.length > 0) {
    // The first entry the reader may read is named; otherwise only how many entries, in other workspaces or projects.
    const open = await readable(db, reader, conflicting);
    const named = conflicting.find((l) => l.tenant_id === reader?.tenant.id && open.has(l.entry_id));
    if (named) {
      const entry = await db.get<{ title: string | null }>(sql`SELECT title FROM entries WHERE id = ${named.entry_id}`);
      throw new EntryLinkMergeRefusal("collision", { entryTitle: entry?.title ?? null, role: named.role });
    }
    throw new EntryLinkMergeRefusal("collision", { count: new Set(conflicting.map((l) => l.entry_id)).size });
  }
  return { recordType, loserId, survivorId, asRead, moved: losing.length - collisions.length, collisions };
}

/** The plan's writes, for the merge's batch (module header). */
export function composeEntryLinkMergePlan(db: DrizzleD1Database<any>, plan: EntryLinkMergePlan): BatchItem<"sqlite">[] {
  if (plan.loserId === plan.survivorId) throw new EntryLinkMergeRefusal("self_merge");
  const shape = SHAPES[plan.recordType];
  const table: any = plan.recordType === "entity" ? entryEntities : entryPlaces;
  const recordColumn = plan.recordType === "entity" ? entryEntities.entityId : entryPlaces.placeId;
  const statements: BatchItem<"sqlite">[] = [
    composeBatchGuard(db, sql`${linksAsReadSql(shape, plan.loserId, plan.survivorId)} = ${plan.asRead}`, ENTRY_LINKS_CHANGED),
    // Every workspace whose entries link the loser still sees the survivor, as the batch runs.
    composeBatchGuard(
      db,
      sql`NOT EXISTS (SELECT 1 FROM ${raw(shape.table)} x WHERE x.${raw(shape.column)} = ${plan.loserId} AND NOT ${survivorVisibleSql(shape, "x", plan.survivorId)})`,
      ENTRY_LINKS_CHANGED,
    ),
  ];
  if (plan.collisions.length > 0) {
    const pairs = JSON.stringify(plan.collisions.map((c) => ({ k: c.keptId, d: c.droppedId })));
    const ids = JSON.stringify(plan.collisions.map((c) => c.keptId));
    const dropped = JSON.stringify(plan.collisions.map((c) => c.droppedId));
    // The dropped link's value of a column, for the kept link being updated.
    const fromDropped = (column: string) =>
      sql`(SELECT d.${raw(column)} FROM ${raw(shape.table)} d WHERE d.id = (SELECT json_extract(p.value, '$.d') FROM json_each(${pairs}) p WHERE json_extract(p.value, '$.k') = ${raw(`"${shape.table}"."id"`)}))`;
    const set: Record<string, SQL | null> = { proposalTaskId: null };
    const camel = (c: string) => c.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());
    for (const field of shape.fields) {
      const empty = field === "attributes" ? sql`${raw(field)} IS NULL OR ${raw(field)} IN ('', '{}')` : sql`${raw(field)} IS NULL OR ${raw(field)} = ''`;
      set[camel(field)] = sql`CASE WHEN ${empty} THEN COALESCE(${fromDropped(field)}, ${raw(field)}) ELSE ${raw(field)} END`;
    }
    const rank = (v: SQL) => sql`CASE ${v} WHEN 'possible' THEN 2 WHEN 'probable' THEN 1 ELSE 0 END`;
    set.attributionCertainty = sql`CASE WHEN ${rank(fromDropped("attribution_certainty"))} > ${rank(raw("attribution_certainty"))} THEN ${fromDropped("attribution_certainty")} ELSE attribution_certainty END`;
    statements.push(
      db.update(table).set(set).where(sql`${table.id} IN (SELECT value FROM json_each(${ids}))`),
      composeBatchGuard(db, sql`changes() = ${plan.collisions.length}`, ENTRY_LINKS_CHANGED),
      db.delete(table).where(sql`${table.id} IN (SELECT value FROM json_each(${dropped}))`),
      composeBatchGuard(db, sql`changes() = ${plan.collisions.length}`, ENTRY_LINKS_CHANGED),
    );
  }
  statements.push(
    db.update(table).set({ [plan.recordType === "entity" ? "entityId" : "placeId"]: plan.survivorId, proposalTaskId: null }).where(eq(recordColumn, plan.loserId)),
    composeBatchGuard(db, sql`changes() = ${plan.moved}`, ENTRY_LINKS_CHANGED),
  );
  return statements;
}

/** The ledger row's account of the entry links, nothing when the merge touched none (module header). */
export function entryLinkMergeLedger(plan: EntryLinkMergePlan): { movedEntryLinks?: number; entryLinkCollisions?: EntryLinkCollision[] } {
  if (plan.moved === 0 && plan.collisions.length === 0) return {};
  return { movedEntryLinks: plan.moved, entryLinkCollisions: plan.collisions };
}

/** A command line merge's entry link statements, without a read (module header). */
export function composeEntryLinkMergeUnplanned(db: DrizzleD1Database<any>, recordType: AuthorityRecordType, loserId: string, survivorId: string): BatchItem<"sqlite">[] {
  if (loserId === survivorId) throw new EntryLinkMergeRefusal("self_merge");
  const shape = SHAPES[recordType];
  const table: any = recordType === "entity" ? entryEntities : entryPlaces;
  const recordColumn = recordType === "entity" ? entryEntities.entityId : entryPlaces.placeId;
  return [
    composeBatchGuard(
      db,
      sql`NOT EXISTS (SELECT 1 FROM ${raw(shape.table)} x WHERE x.${raw(shape.column)} = ${loserId}
            AND (NOT ${survivorVisibleSql(shape, "x", survivorId)}
                 OR EXISTS (SELECT 1 FROM ${raw(shape.table)} k WHERE k.entry_id = x.entry_id AND k.role = x.role AND k.${raw(shape.column)} = ${survivorId})))`,
      ENTRY_LINK_MERGE_REFUSED,
    ),
    db.update(table).set({ [recordType === "entity" ? "entityId" : "placeId"]: survivorId, proposalTaskId: null }).where(eq(recordColumn, loserId)),
  ];
}

// @version v0.12.0
