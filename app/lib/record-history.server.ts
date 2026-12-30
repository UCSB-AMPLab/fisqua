/**
 * Record History — reading everything that has happened to a record
 *
 * This module deals with the history of one record as its page shows it,
 * fifty entries at a time. `loadRecordHistory` joins four sources, all
 * indexed by record:
 *
 *   - the journal (`changelog`): the changes of the record's fields, its
 *     creation, and the links added to it or removed;
 *   - the authority ledger (`authority_operations`), for entities and
 *     places: merges, splits, separations and deletions;
 *   - the tasks that cover the record (`task_records`), each placed at
 *     the time it was filed, with the state it is in now;
 *   - the comment threads on the record (`threadEvents`), each when it
 *     was started and, while it is resolved, when it was. Nothing it says
 *     is given, and a deleted thread has no entry.
 *
 * Entries are ordered by time and then by id, newest first. The cursor
 * of a page is the time and id of its last entry, and it is applied to
 * each source before the four are joined, each read for one entry more
 * than a page holds: so a page that ends among entries of one moment
 * loses none of them and repeats none.
 *
 * What the reader may see is decided here, whatever the page that calls
 * this has already checked about the record itself. Who is given the
 * words of a note, a reason or a run is asked of `record-words.server.ts`:
 *
 *   - tasks are those of the request workspace the reader sees on the
 *     work board (`visibleSql`), and none in a workspace without the
 *     work system. A change caused by a task the reader may not see is
 *     listed without the task's name.
 *   - a task is linked only when its own page opens for the reader
 *     (`openableTasks`). What a task's approval wrote as the note of a
 *     change, or as the reason of an operation, comes from the task, so
 *     it is given only to a reader the page opens for, whether or not
 *     the task is on their board.
 *   - a note or a reason no task caused can hold what a workspace of the
 *     federation wrote for itself. On a person or place the federation
 *     shares, it is given to a reader of the workspace that wrote it and
 *     to stewards. A row says which workspace wrote it only through its
 *     run, so one with no run is given to stewards alone. On a record
 *     the reader's workspace owns, or when its federation has no other
 *     workspace, it is given to whoever opens the record.
 *   - an operation that carried out a task has the task's name, and its
 *     doer and reviewer, when the reader sees the task, and otherwise
 *     the person the ledger names.
 *   - a closed task's reviewer is named only when they approved the
 *     work, as it was or edited: one it was given to and who never
 *     reviewed it is not. An open task names the reviewer it waits for.
 *   - a person or place can be shared by the workspaces of a federation,
 *     so its rows can name records, runs and tasks of another one. Every
 *     record an entry names is looked up in the reader's own scope (the
 *     workspace's descriptions and repositories; the shared entities and
 *     places and the workspace's own), and a run in the workspace: what
 *     is not found is given without a name or an id. A run is linked for
 *     whoever may open it, and the message of one that applied a ruling,
 *     or reverted one, is given to them alone: it names a person or a
 *     place.
 *   - a thread is listed for whoever reads it (`threadAccess`), which
 *     on a shared person or place is the staff of its workspace and the
 *     stewards, and for no one in a workspace without the work system,
 *     where it has no page.
 *   - people are named by their name alone, never by their email, since
 *     they may belong to another workspace.
 *
 * A link between a description and a person or place is journaled on the
 * description, and is listed in the history of both: the person's or the
 * place's finds it through an index on the id inside the row
 * (`linksTo`). On a record a federation shares, only the links of the
 * request workspace's descriptions are listed, as the record's own page
 * lists them; one of a description since deleted is then left out, since
 * nothing says whose it was. The links a merge or a split moved are not
 * listed one by one: they share its moment, and its entry counts them.
 *
 * The version stamps a write carries (`HIDDEN_FIELDS`) are not shown as
 * changes. A creation or deletion is given without the record's fields.
 *
 * A field's value is text as it is stored, unless the field is one of
 * those listed here with a structure of its own: the ids of records, the
 * columns that hold a list, the lines a merge or a split adds to an
 * entity's sources (`provenanceOf`), and the rows a change file folds
 * together. The
 * records inside them are looked up like any other. An id that names
 * nothing a person knows, and any structure not listed, is given as
 * changed, without its content.
 *
 * @version v0.12.0
 */
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { alias } from "drizzle-orm/sqlite-core";
import { and, desc, eq, exists, inArray, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { tenantContext, userContext, type Tenant, type User } from "../context";
import { authorityOperations, changelog, descriptions, entities, places, repositories, stewardshipRuns, taskRecords, tasks, tenants, users, vocabularyTerms, type TaskRow } from "../db/schema";
import { authorityScope } from "./authority-ownership.server";
import { getOperationHistory } from "./authority-workbench.server";
import { cardsForTasks, visibleSql } from "./tasks/board.server";
import { openableTasks } from "./tasks/open.server";
import { ofTenant } from "./tasks/by-id";
import type { TaskCardRow } from "./tasks/cards";
import { canWorkInArea } from "./user-access.server";
import { provenanceOf } from "./provenance-line";
import { chunks, mayReadWords, readRuns, readsSharedNotes, sharesFederation, taskScope } from "./record-words.server";
import { threadAccess, threadEvents } from "./record-threads.server";
import { RECORD_PATHS, type FieldChange, type HistoryEntry, type HistoryRecordType, type HistoryRun, type HistoryTask, type HistoryValue, type NamedRecord, type RecordHistoryPage } from "./record-history";

/** Entries on one page. */
export const HISTORY_PAGE = 50;
/** The stamps of a write, which are not changes of the record. */
const HIDDEN_FIELDS = new Set(["createdAt", "createdBy", "updatedAt", "updatedBy"]);

/** The fields whose value is the id of another record, and that record's type. */
const RECORD_FIELDS: Record<HistoryRecordType, Record<string, HistoryRecordType>> = {
  description: { parentId: "description", rootDescriptionId: "description", repositoryId: "repository" },
  repository: {},
  entity: { mergedInto: "entity" },
  place: { mergedInto: "place", parentId: "place" },
};

/** The columns that hold a list, as JSON text. */
const LIST_FIELDS: Record<HistoryRecordType, readonly string[]> = {
  description: ["genre", "legacyIds"],
  repository: ["otherNames"],
  entity: ["nameVariants", "legacyIds"],
  place: ["nameVariants", "legacyIds"],
};
/** The ids given by other registries, which are text a person entered. Every other id is the database's own. */
const EXTERNAL_IDS = new Set(["wikidataId", "viafId", "dbeId", "tgnId", "hgisId", "whgId"]);
const isInternal = (field: string) => field === "pathCache" || (/Id$/.test(field) && !EXTERNAL_IDS.has(field));

interface Cursor {
  at: number;
  id: string;
}

/** The cursor in `?before=`, or null when there is none or it cannot be read. */
export function parseCursor(raw: string | null): Cursor | null {
  const found = /^(\d{1,16})_(.+)$/.exec(raw ?? "");
  return found ? { at: Number(found[1]), id: found[2] } : null;
}

const beforeSql = (at: SQLiteColumn, id: SQLiteColumn, before: Cursor | null): SQL | undefined =>
  before ? sql`${at} <= ${before.at} AND (${at} < ${before.at} OR ${id} < ${before.id})` : undefined;

function parsed(text: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const EMPTY: HistoryValue = { is: "empty" };
const CHANGED: HistoryValue = { is: "changed" };
const asText = (text: string): HistoryValue => (text === "" ? EMPTY : { is: "text", text });
const isPlain = (v: unknown) => typeof v === "string" || typeof v === "number" || typeof v === "boolean";
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** The items of a column that holds a list, a former code after the name of its registry; null when it is text that is no list, or has an item of another shape. */
function listItems(v: unknown): string[] | null {
  let list = v;
  if (typeof v === "string") {
    try {
      list = JSON.parse(v);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(list)) return null;
  const items = list.map((item) => (isPlain(item) ? String(item) : isObject(item) && isPlain(item.provider) && isPlain(item.id) ? `${item.provider}: ${item.id}` : null));
  return items.includes(null) ? null : (items as string[]);
}

/** A value of a column that holds a list, as text. Text that is no list is given as stored. */
function listValue(v: unknown): HistoryValue {
  const items = listItems(v);
  if (items) return asText(items.join("; "));
  if (typeof v !== "string") return CHANGED;
  try {
    return Array.isArray(JSON.parse(v)) ? CHANGED : asText(v);
  } catch {
    return asText(v);
  }
}

/** The items of `list` that `other` lacks; an item held twice counts twice. */
function lacking(list: readonly string[], other: readonly string[]): string[] {
  const left = [...other];
  return list.filter((item) => {
    const at = left.indexOf(item);
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
}

/** The text of a function row, without its ids. */
const functionValue = (row: Record<string, unknown>): HistoryValue =>
  asText(Object.entries(row).filter(([key, v]) => key !== "id" && !/Id$/.test(key) && isPlain(v) && v !== "").map(([, v]) => String(v)).join("; "));

/** The records rows were folded into, each once. */
const foldedRecords = (v: unknown): string[] => (Array.isArray(v) ? [...new Set(v.flatMap((r) => (isObject(r) && typeof r.record === "string" ? [r.record] : [])))] : []);

/** The record a link row names besides the one whose history this is, by its type and id. */
function linkedRecord(diff: Record<string, unknown>, own: { type: HistoryRecordType; id: string }): { type: HistoryRecordType; id: string } | null {
  const id = (key: string) => (typeof diff[key] === "string" ? (diff[key] as string) : null);
  const a = id("descriptionAId");
  const b = id("descriptionBId");
  if (a !== null && b !== null) return { type: "description", id: a === own.id ? b : a };
  const [entityId, placeId, descriptionId] = [id("entityId"), id("placeId"), id("descriptionId")];
  if (entityId !== null && !(own.type === "entity" && entityId === own.id)) return { type: "entity", id: entityId };
  if (placeId !== null && !(own.type === "place" && placeId === own.id)) return { type: "place", id: placeId };
  return descriptionId === null ? null : { type: "description", id: descriptionId };
}

/** Collects the records entries point at, by id or by code, then names those in the reader's scope. */
function recordNames(db: DrizzleD1Database<any>, tenant: Tenant, user: User) {
  const wanted: Record<HistoryRecordType, Set<string>> = { description: new Set(), repository: new Set(), entity: new Set(), place: new Set() };
  const wantedCodes = { entity: new Set<string>(), place: new Set<string>() };
  const names = new Map<string, NamedRecord>();
  const unknown: NamedRecord = { name: null, code: null, href: null };
  const mayOpen = {
    records: canWorkInArea(user, "records"),
    authorities: canWorkInArea(user, "authorities") && tenant.authoritiesEnabled,
  };
  const keep = (type: HistoryRecordType, r: { id: string; name: string; code: string | null }) => {
    const open = type === "entity" || type === "place" ? mayOpen.authorities : mayOpen.records;
    const record = { name: r.name, code: r.code, href: open ? `/admin/${RECORD_PATHS[type]}/${r.id}` : null };
    names.set(`${type} ${r.id}`, record);
    if (r.code !== null) names.set(`${type} code ${r.code}`, record);
  };
  return {
    want: (type: HistoryRecordType, id: string) => void wanted[type].add(id),
    wantCode: (type: "entity" | "place", code: string) => void wantedCodes[type].add(code),
    async read() {
      for (const ids of chunks([...wanted.description])) {
        const found = await db.select({ id: descriptions.id, name: descriptions.title, code: descriptions.referenceCode }).from(descriptions)
          .where(and(eq(descriptions.tenantId, tenant.id), inArray(descriptions.id, ids))).all();
        for (const r of found) keep("description", r);
      }
      for (const ids of chunks([...wanted.repository])) {
        const found = await db.select({ id: repositories.id, name: repositories.name, code: repositories.code }).from(repositories)
          .where(and(eq(repositories.tenantId, tenant.id), inArray(repositories.id, ids))).all();
        for (const r of found) keep("repository", r);
      }
      for (const ids of chunks([...wanted.entity])) {
        const found = await db.select({ id: entities.id, name: entities.displayName, code: entities.entityCode }).from(entities)
          .where(and(authorityScope(entities, tenant.federationId, tenant.id), inArray(entities.id, ids))).all();
        for (const r of found) keep("entity", r);
      }
      for (const ids of chunks([...wanted.place])) {
        const found = await db.select({ id: places.id, name: places.displayName, code: places.placeCode }).from(places)
          .where(and(authorityScope(places, tenant.federationId, tenant.id), inArray(places.id, ids))).all();
        for (const r of found) keep("place", r);
      }
      for (const codes of chunks([...wantedCodes.entity])) {
        const found = await db.select({ id: entities.id, name: entities.displayName, code: entities.entityCode }).from(entities)
          .where(and(authorityScope(entities, tenant.federationId, tenant.id), inArray(entities.entityCode, codes))).all();
        for (const r of found) keep("entity", r);
      }
      for (const codes of chunks([...wantedCodes.place])) {
        const found = await db.select({ id: places.id, name: places.displayName, code: places.placeCode }).from(places)
          .where(and(authorityScope(places, tenant.federationId, tenant.id), inArray(places.placeCode, codes))).all();
        for (const r of found) keep("place", r);
      }
    },
    of: (type: HistoryRecordType, id: string | null): NamedRecord => (id !== null && names.get(`${type} ${id}`)) || unknown,
    byCode: (type: HistoryRecordType, code: string | null): NamedRecord => (code !== null && names.get(`${type} code ${code}`)) || unknown,
  };
}

/** The codes of the records that the merges and splits in an entity's sources name. */
const codesIn = (text: string): string[] => (provenanceOf(text) ?? []).flatMap((part) => (typeof part !== "string" && part.code !== null ? [part.code] : []));

/** The text of an entity's sources, with the records its merges and splits name looked up. */
function sourcesValue(text: string, byCode: (code: string | null) => NamedRecord): HistoryValue {
  const parts = provenanceOf(text)?.map((p) => (typeof p === "string" ? p : byCode(p.code)));
  if (!parts) return CHANGED;
  if (parts.length === 1) return asText(text);
  return { is: "parts", parts: parts.filter((p) => p !== "") };
}

/** The sources of entities as they stand, given by the rules of the history, for a page that shows them outside it. */
export async function readableSources(db: DrizzleD1Database<any>, tenant: Tenant, user: User, texts: readonly string[]): Promise<HistoryValue[]> {
  const names = recordNames(db, tenant, user);
  for (const text of texts) for (const code of codesIn(text)) names.wantCode("entity", code);
  await names.read();
  return texts.map((text) => sourcesValue(text, (code) => names.byCode("entity", code)));
}

/**
 * The sources of an entity as its own page gives them. A record the
 * reader's workspace owns, or one of a federation with no other
 * workspace, has them whole, as does any text whose records the reader
 * can open. Otherwise `whole` is false and `value` is the text without
 * those records' names, which a form must not be given: saved, it would
 * replace the text.
 */
export async function sourcesOnPage(db: DrizzleD1Database<any>, tenant: Tenant, user: User, entity: { tenantId: string | null; sources: string | null }): Promise<{ whole: true } | { whole: false; value: HistoryValue }> {
  if (!entity.sources || entity.tenantId === tenant.id || provenanceOf(entity.sources)?.length === 1 || !(await sharesFederation(db, tenant))) return { whole: true };
  const [value] = await readableSources(db, tenant, user, [entity.sources]);
  const named = value.is === "parts" && value.parts.every((p) => typeof p === "string" || p.name !== null);
  return named ? { whole: true } : { whole: false, value };
}

/** The workspace that owns an entity or a place; null when the federation shares it. */
async function ownerOf(db: DrizzleD1Database<any>, tenant: Tenant, recordType: "entity" | "place", id: string): Promise<string | null> {
  const table = recordType === "entity" ? entities : places;
  const row = await db.select({ tenantId: table.tenantId }).from(table).where(and(eq(table.id, id), authorityScope(table, tenant.federationId, tenant.id))).get();
  return row?.tenantId ?? null;
}

/** The person or place a `link` or `unlink` row names, as the index `changelog_linked_record_idx` has it (migration 0177). */
const linkedRecordSql = sql`CASE WHEN json_valid(${changelog.diff}) THEN COALESCE(json_extract(${changelog.diff}, '$.entityId'), json_extract(${changelog.diff}, '$.placeId')) END`;

/**
 * The links of a person or place, which are journaled on the description
 * (module header). In a federation of several workspaces they are those of
 * the reader's own descriptions, also for a record the reader's workspace
 * owns: others can have linked it while it was shared.
 */
function linksTo(db: DrizzleD1Database<any>, tenant: Tenant, recordType: "entity" | "place", recordId: string, federated: boolean): SQL {
  const ofWorkspace = exists(db.select({ one: sql`1` }).from(descriptions).where(and(eq(descriptions.id, changelog.recordId), eq(descriptions.tenantId, tenant.id))));
  const ownOperation = db
    .select({ at: authorityOperations.createdAt })
    .from(authorityOperations)
    .where(and(eq(authorityOperations.recordType, recordType), inArray(authorityOperations.operation, ["merge", "split"]), or(eq(authorityOperations.sourceId, recordId), eq(authorityOperations.targetId, recordId))));
  return and(
    sql`${linkedRecordSql} = ${recordId}`,
    sql`${changelog.kind} IN ('link', 'unlink')`,
    eq(changelog.recordType, "description"),
    federated ? ofWorkspace : undefined,
    notInArray(changelog.createdAt, ownOperation),
  )!;
}

/** Whether the task's reviewer approved its work, as it was or edited. */
const wasApproved = (t: TaskRow): boolean => t.state === "done" && Boolean(t.reviewRequired) && (t.reviewOutcome === "approved" || t.reviewOutcome === "edited");

/** One page of the record's history (module header). The caller has checked that the reader may open the record. */
export async function loadRecordHistory(
  db: DrizzleD1Database<any>,
  args: { context: { get: (key: any) => any }; request: Request; recordType: HistoryRecordType; recordId: string; now?: number },
): Promise<RecordHistoryPage> {
  const { context, recordType, recordId } = args;
  const user: User = context.get(userContext);
  const tenant: Tenant = context.get(tenantContext);
  const before = parseCursor(new URL(args.request.url).searchParams.get("before"));
  const limit = HISTORY_PAGE + 1;
  const scope = taskScope(tenant, user, args.request.url);
  const visible = scope ? visibleSql(scope) : null;
  const ownedHere = recordType === "description" || recordType === "repository" || (await ownerOf(db, tenant, recordType, recordId)) === tenant.id;
  const readsAllNotes = ownedHere || (await readsSharedNotes(db, user, tenant));
  const doer = alias(users, "doer");
  const approver = alias(users, "approver");

  // The two reads of the journal take the same columns: what was done to the record, and the links of a person or place.
  const journaled = (where: SQL | undefined) => db
    .select({
      id: changelog.id,
      at: changelog.createdAt,
      kind: changelog.kind,
      note: changelog.note,
      runId: changelog.runId,
      // A change file's row names the query task it carries out apart from a task's own work.
      taskId: sql<string | null>`COALESCE(${changelog.taskId}, ${changelog.citedTaskId})`,
      // The whole record is in the row of a creation or a deletion, and is not shown.
      diff: sql<string>`CASE WHEN ${changelog.kind} IN ('create', 'delete') THEN '{}' ELSE ${changelog.diff} END`,
      person: doer.name,
      reviewer: approver.name,
    })
    .from(changelog)
    .leftJoin(doer, eq(doer.id, changelog.userId))
    .leftJoin(approver, eq(approver.id, changelog.reviewedBy))
    .where(and(where, beforeSql(changelog.createdAt, changelog.id, before)))
    .orderBy(desc(changelog.createdAt), desc(changelog.id))
    .limit(limit)
    .all();
  const changes = await journaled(and(eq(changelog.recordId, recordId), eq(changelog.recordType, recordType)));
  if (recordType === "entity" || recordType === "place") {
    changes.push(...(await journaled(linksTo(db, tenant, recordType, recordId, await sharesFederation(db, tenant)))));
  }

  const operations =
    recordType === "entity" || recordType === "place"
      ? await getOperationHistory(db, { federationId: tenant.federationId, recordType, recordId, before, limit })
      : [];

  const covering: TaskRow[] = visible
    ? (
        await db
          .select({ task: tasks })
          .from(taskRecords)
          .innerJoin(tasks, eq(tasks.id, taskRecords.taskId))
          .where(and(eq(taskRecords.recordType, recordType), eq(taskRecords.recordId, recordId), eq(tasks.tenantId, tenant.id), visible, beforeSql(tasks.createdAt, tasks.id, before)))
          .orderBy(desc(tasks.createdAt), desc(tasks.id))
          .limit(limit)
          .all()
      ).map((r) => r.task)
    : [];

  const threads = tenant.workSystemEnabled ? await threadEvents(db, await threadAccess(db, user, tenant, { type: recordType, id: recordId }), before, limit) : [];

  type Source =
    | { from: "change"; id: string; at: number; row: (typeof changes)[number] }
    | { from: "operation"; id: string; at: number; row: (typeof operations)[number] }
    | { from: "task"; id: string; at: number; row: TaskRow }
    | { from: "thread"; id: string; at: number; row: (typeof threads)[number] };
  const joined: Source[] = [
    ...changes.map((row): Source => ({ from: "change", id: row.id, at: row.at, row })),
    ...operations.map((row): Source => ({ from: "operation", id: row.id, at: row.createdAt, row })),
    ...covering.map((row): Source => ({ from: "task", id: row.id, at: row.createdAt, row })),
    ...threads.map((row): Source => ({ from: "thread", id: row.id, at: row.at, row })),
  ].sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  const page = joined.slice(0, HISTORY_PAGE);
  const last = page[page.length - 1];

  // The tasks to name: those listed, and those that caused a listed change or operation.
  const listed = page.flatMap((s) => (s.from === "task" ? [s.row] : []));
  const known = new Set(listed.map((t) => t.id));
  const causes = [...new Set(page.flatMap((s) => ((s.from === "change" || s.from === "operation") && s.row.taskId !== null && !known.has(s.row.taskId) ? [s.row.taskId] : [])))];
  const named: TaskRow[] = [...listed];
  if (visible) {
    for (const ids of chunks(causes)) {
      const found = await db.select({ task: tasks, seen: sql<number>`(${visible})` }).from(tasks).where(and(ofTenant(tasks.tenantId, tenant.id), inArray(tasks.id, ids))).all();
      for (const r of found) {
        named.push(r.task);
        if (Number(r.seen) === 1) known.add(r.task.id);
      }
    }
  }
  // Whether a page opens does not depend on the board, so it is asked of every cause; only the tasks on the reader's board are named.
  const cards = new Map<string, TaskCardRow>(
    scope && named.length > 0 ? (await cardsForTasks(db, scope, named, { now: args.now ?? Date.now() })).map((c) => [c.task.id, c]) : [],
  );
  const rowOf = new Map(named.map((t) => [t.id, t]));
  const openable = await openableTasks(db, context, [...cards.values()]);
  const taskOf = (id: string | null): HistoryTask | null => {
    const card = id === null || !known.has(id) ? undefined : cards.get(id);
    return card ? { kindLabelKey: card.kindLabelKey, href: openable.has(card.task.id) ? card.href : null } : null;
  };

  // The runs of this workspace.
  const { runs, here: runsHere } = await readRuns(db, user, tenant, [...new Set(page.flatMap((s) => (s.from === "change" && s.row.runId !== null ? [s.row.runId] : [])))]);
  /** What an entry says in words, when the reader is given it (`record-words.server.ts`). */
  const wordsOf = (text: string | null, taskId: string | null, runId: string | null) => (mayReadWords({ openable, runsHere, readsAllNotes }, taskId, runId) ? text : null);
  const runOf = (id: string | null): HistoryRun | null => (id === null ? null : (runs.get(id) ?? { kind: null, message: null, href: null }));

  // The records the entries point at, named together.
  const names = recordNames(db, tenant, user);
  const own = { type: recordType, id: recordId };
  const termIds = new Set<string>();
  const pointsAt = RECORD_FIELDS[recordType];
  const diffs = new Map(page.flatMap((s) => (s.from === "change" ? [[s.id, parsed(s.row.diff)] as const] : [])));
  for (const s of page) {
    if (s.from === "operation" && s.row.counterpartId !== null) names.want(recordType, s.row.counterpartId);
    if (s.from !== "change") continue;
    const diff = diffs.get(s.id)!;
    if (s.row.kind === "link" || s.row.kind === "unlink") {
      const other = linkedRecord(diff, own);
      if (other) names.want(other.type, other.id);
      continue;
    }
    for (const [field, change] of Object.entries(diff)) {
      if (!isObject(change)) continue;
      for (const v of [change.old, change.new]) {
        if (pointsAt[field] && typeof v === "string" && v !== "") names.want(pointsAt[field], v);
        if (field === "foldedInto") for (const id of foldedRecords(v)) names.want(recordType, id);
        if (field === "sources" && (recordType === "entity" || recordType === "place") && typeof v === "string") for (const code of codesIn(v)) names.wantCode(recordType, code);
        if (field === "primaryFunctionId" && typeof v === "string") termIds.add(v);
      }
    }
  }
  await names.read();
  const terms = new Map<string, string>();
  for (const ids of chunks([...termIds])) {
    const found = await db.select({ id: vocabularyTerms.id, name: vocabularyTerms.canonical }).from(vocabularyTerms)
      .where(and(eq(vocabularyTerms.federationId, tenant.federationId), inArray(vocabularyTerms.id, ids))).all();
    for (const r of found) terms.set(r.id, r.name);
  }

  const valueOf = (field: string, v: unknown): HistoryValue => {
    if (v === null || v === undefined || v === "") return EMPTY;
    if (pointsAt[field]) return typeof v === "string" ? { is: "record", record: names.of(pointsAt[field], v) } : CHANGED;
    if (LIST_FIELDS[recordType].includes(field)) return listValue(v);
    if (field === "foldedInto" && Array.isArray(v)) return { is: "records", records: foldedRecords(v).map((id) => names.of(recordType, id)) };
    if (field === "functionFields" && isObject(v)) return functionValue(v);
    if (field === "primaryFunctionId" && typeof v === "string" && terms.has(v)) return asText(terms.get(v)!);
    if (isInternal(field) || !isPlain(v)) return CHANGED;
    if (typeof v === "boolean") return { is: "flag", value: v };
    return field === "sources" && typeof v === "string" ? sourcesValue(v, (code) => names.byCode(recordType, code)) : asText(String(v));
  };
  /** The items of a field that holds a list: a column of one, or a person's functions, one per line. */
  const itemsOf = (field: string, v: unknown): string[] | null =>
    LIST_FIELDS[recordType].includes(field) ? listItems(v) : recordType === "entity" && field === "functions" && typeof v === "string" ? v.split("\n").filter((line) => line.trim() !== "") : null;
  const fieldsOf = (diff: Record<string, unknown>): FieldChange[] =>
    Object.entries(diff)
      .filter(([field, change]) => !HIDDEN_FIELDS.has(field) && change !== null && typeof change === "object")
      .map(([field, change]) => {
        const { old, new: next } = change as { old?: unknown; new?: unknown };
        const [before, after] = [valueOf(field, old), valueOf(field, next)];
        if (before.is === "changed" || after.is === "changed") return { field, before: CHANGED, after: CHANGED };
        const [was, is] = [itemsOf(field, old), itemsOf(field, next)];
        if (!was?.length || !is?.length) return { field, before, after };
        const items = { removed: lacking(was, is), added: lacking(is, was) };
        // The same items in another order: only the whole values show it.
        return items.removed.length + items.added.length === 0 ? { field, before, after } : { field, before, after, items };
      });
  const personOf = (name: string | null | undefined) => name?.trim() || null;

  const entries = page.map((s): HistoryEntry => {
    const base = { id: s.id, at: s.at };
    if (s.from === "operation") {
      const { operation, direction, counterpartId, reason, movedLinks, droppedLinks, leftBehind, userName, taskId } = s.row;
      const task = taskId === null || !known.has(taskId) ? undefined : cards.get(taskId);
      const person = personOf(task?.assignee?.name) ?? personOf(userName);
      const row = task && rowOf.get(task.task.id);
      const reviewer = task && row && task.reviewer !== "pool" && wasApproved(row) ? personOf(task.reviewer?.name) : null;
      return { ...base, type: "operation", person, reviewer, operation, direction, record: names.of(recordType, counterpartId), reason: wordsOf(reason, taskId, null), movedLinks, droppedLinks, leftBehind, task: taskOf(taskId) };
    }
    if (s.from === "task") {
      const card = cards.get(s.id)!;
      const shown = s.row.closedAt === null || wasApproved(s.row);
      return {
        ...base,
        type: "task",
        person: personOf(card.assignee?.name),
        reviewer: !shown || card.reviewer === "pool" ? null : personOf(card.reviewer?.name),
        reviewedByStewards: shown && card.reviewer === "pool",
        state: card.task.state,
        task: taskOf(s.id)!,
      };
    }
    if (s.from === "thread") {
      return { ...base, type: "thread", action: s.row.action, person: personOf(s.row.person), reviewer: null, href: `/admin/${RECORD_PATHS[recordType]}/${recordId}/comments#${s.row.threadId}` };
    }
    const { kind, note, runId, taskId, person, reviewer } = s.row;
    const diff = diffs.get(s.id)!;
    const shared = { ...base, person: personOf(person), reviewer: personOf(reviewer), note: wordsOf(note, taskId, runId), run: runOf(runId), task: taskOf(taskId) };
    if (kind === "link" || kind === "unlink") {
      const other = linkedRecord(diff, own);
      return { ...shared, type: "link", action: kind, role: typeof diff.role === "string" ? diff.role : null, record: other ? names.of(other.type, other.id) : names.of("description", null) };
    }
    return { ...shared, type: "change", action: kind, fields: fieldsOf(diff) };
  });

  return { entries, earlier: joined.length > HISTORY_PAGE && last ? `${last.at}_${last.id}` : null, latest: before === null };
}

// @version v0.12.0
