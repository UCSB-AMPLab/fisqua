/**
 * Duplicates — the page's data and writes
 *
 * This module deals with what the Duplicates page
 * (`app/routes/_auth.admin.decisions.duplicates.tsx`) reads and writes;
 * the route's loader and action call it, so the page module imports no
 * server code outside them.
 *
 * `duplicatesLoader` reads the list as the route header describes:
 * entity pairs stored by the scheduled recheck, place pairs computed per
 * request, less the pairs kept apart or merged since (`getSeparatePairs`,
 * `ruledPairKeys`). The answered view reads the workspace's closed
 * possible-duplicate tasks that merged a pair or kept it apart, the
 * latest first. With the work system on, each card also carries the
 * pair's open possible-duplicate task (`task`), and, when its latest
 * task was approved "can't tell yet", that task's note (`unsureNote`);
 * the loader says whether the person may make tasks (`tasks.mayMake`)
 * and offers the workspace's open projects, the standing project
 * (named for the workspace) first, with the people of the one asked
 * for (`?peopleFor=`).
 *
 * The open view reads the dismissal stores, the stored pairs and their
 * records first; then the cards' link counts and, with
 * the work system on, the pairs' tasks, the shared records and the open
 * projects go to D1 as one batch. Reads by a list of ids pass the ids as
 * one JSON parameter, with a unary `+` on the scope columns so SQLite
 * looks the ids up by key. A request for another project's people
 * (`?peopleFor=`, from the new-task dialog) reads the people alone,
 * never the list.
 *
 * `duplicatesAction` takes three intents, and none rules a pair: a pair
 * is answered on its task's page.
 *
 *   - `makeTasks`: the pairs ticked on the list become possible-duplicate
 *     tasks in the project chosen, by default the standing project, which
 *     is made then if the workspace has none (`ensureStandingProject`).
 *     They are filed through `fileTasks` in parts of at most fifty, in the
 *     backlog or given to a member, with a reviewer when one is named; a
 *     pair that already has an open task is skipped and named by its two
 *     codes; one whose records the workspace does not see is named only
 *     as not found.
 *   - `takeIt`: one task on the pair, given to the person, in the standing
 *     project, and the answer is a redirect to its page. Whoever may take
 *     work may take it, a staff grant included.
 *   - `fileFromRecord`: from a record's page, a split task on the record
 *     or a possible-duplicate task on it and the record whose code is
 *     given, filed unassigned in the standing project.
 *
 * All three need the work system and refuse otherwise.
 *
 * @version v0.12.0
 */

import { redirect } from "react-router";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { Tenant, User } from "../context";
import type { FederationCapabilities } from "./tenant";
import type { AuthorityRecordType } from "./authority-ownership.server";
import { pairKey as pairKeyOf } from "./authority-duplicates.server";
import { tenantContext, userContext } from "../context";
import { requireCapability, hasCapability } from "./tenant";
import type { CandidateRecord, MatchSignal } from "./authority-duplicates.server";
import type { PairFacts } from "./duplicate-facts";
import type { ProjectPerson } from "./tasks/backlog.server";
import type { TaskActor } from "./tasks/contract";
import type { TaskRow } from "../db/schema";

const NO_TASKS: PairTasks = { enabled: false, mayMake: false, mayTake: false, projects: [], people: null };

/** The route context as the loader and action get it. */
type RouteContext = { get: (key: any) => any; cloudflare: { env: Env } };

/** Cap the rendered queue; the count line reflects the full number. */
const MAX_PAIRS = 50;

/** Answered pairs rendered in the `?status=ruled` view. */
const MAX_RULED = 50;

/** Longest provenance line a pane carries before it is cut. */
const PROVENANCE_CHARS = 140;

export type RecordKind = "entities" | "places";
export type QueueStatus = "open" | "ruled";
export type EntityType = "person" | "family" | "corporate";

/** Narrow the `?type=` param; entities is the default queue. */
export function readKind(value: string | null): RecordKind {
  return value === "places" ? "places" : "entities";
}

/** Narrow the `?status=` param to the two the queue understands. */
export function readStatus(value: string | null): QueueStatus {
  return value === "ruled" ? "ruled" : "open";
}

/** One record of a flagged pair, as the card's pane reads it. */
export interface PairSide {
  id: string;
  name: string;
  /**
   * Authority code, falling back to the id when a record carries none:
   * the card names the record by this string, so it has to be unique
   * within the pair.
   */
  code: string;
  /** Entities only; places take the place type label instead. */
  entityType: EntityType | null;
  /** First provenance line, already cut; null when none is recorded. */
  provenance: string | null;
  descriptionCount: number;
  /** The record's span of dates, for the overlapping-dates chip; entities only. */
  dates: string | null;
}

export interface PairView {
  /** The pair's key, its two ids sorted (`pairKey`), which is its task's subject id. */
  key: string;
  a: PairSide;
  b: PairSide;
  /** Places: what the scan found for the pair, as the card's chips show it. Empty for entities. */
  signals: MatchSignal[];
  /** Entities: the stored facts that support the pair, with current names. */
  facts?: PairFacts;
  /** Either record is shared across the federation: a task on the pair is reviewed by its stewards. */
  shared?: boolean;
  /** The pair's open possible-duplicate task, shown in place of the card's action. */
  task?: PairTaskLine;
  /** The note of the pair's latest task, when it was approved "can't tell yet". */
  unsureNote?: string;
}

/** A pair's open task, as the card's task line shows it. */
export interface PairTaskLine {
  id: string;
  state: string;
  reviewerPool: string | null;
}

/** What the page offers for making tasks of pairs. */
export interface PairTasks {
  /** The work system is on: tasks can be made of the pairs, and answered. */
  enabled: boolean;
  /** The person may tick pairs and make tasks (they may assign authority work). */
  mayMake: boolean;
  /** The person may take a pair for themself. */
  mayTake: boolean;
  /** The projects the person may file in, the standing project first ("" while it is still to be made). */
  projects: Array<{ id: string; name: string }>;
  /** Who may be given the tasks, and named to review them, in the project asked for. */
  people: { projectId: string; assignees: ProjectPerson[]; reviewers: ProjectPerson[] } | null;
}

/** A pair answered in a closed task, as the answered view reads it. */
export interface RuledPairRow {
  /** The task's id. */
  id: string;
  names: [string, string];
  codes: [string, string];
  answer: "merge" | "apart";
  /** Merges only: the code that survived. */
  survivorCode: string | null;
  note: string | null;
  closedAt: number | null;
}

/**
 * The scan's record shape plus the two columns the card needs and the
 * candidate computation does not: the entity type behind the pane's
 * type label, and the provenance prose behind its evidence line.
 */
type ScanRecord = CandidateRecord & {
  entityType?: EntityType;
  sources?: string | null;
};

/**
 * The pane's evidence line: the first non-empty line of the record's
 * provenance, cut at a word boundary. Places have no `sources` column,
 * so their panes fall through to the "none recorded" line.
 */
function firstProvenanceLine(sources: string | null | undefined): string | null {
  const first = (sources ?? "")
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean);
  if (!first) return null;
  if (first.length <= PROVENANCE_CHARS) return first;
  const cut = first.slice(0, PROVENANCE_CHARS);
  const boundary = cut.lastIndexOf(" ");
  return `${(boundary > 0 ? cut.slice(0, boundary) : cut).trimEnd()}…`;
}

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

export async function duplicatesLoader({ request, context }: { request: Request; context: RouteContext }) {
  const { authorityScope } = await import("~/lib/authority-ownership.server");
  const { requireAreaWork } = await import("~/lib/user-access.server");
  const { drizzle } = await import("drizzle-orm/d1");
  const { and, desc, eq, inArray, isNull, sql } = await import("drizzle-orm");
  const {
    entities,
    places,
    descriptionEntities,
    descriptionPlaces,
    descriptions,
    tasks: taskTable,
  } = await import("~/db/schema");
  const { computeDuplicateCandidates, getSeparatePairs } = await import(
    "~/lib/authority-duplicates.server"
  );
  const { readStoredPairs, resolveFacts } = await import(
    "~/lib/duplicate-stored.server"
  );
  const { ruledPairKeys } = await import("~/lib/pair-rulings.server");

  const { ofWorkspaceOrShared } = await import("~/lib/tasks/by-id");

  const user = context.get(userContext);
  requireAreaWork(user, "authorities");
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "authorities");

  const db = drizzle(context.cloudflare.env.DB);
  const url = new URL(request.url);
  const kind = readKind(url.searchParams.get("type"));
  const status = readStatus(url.searchParams.get("status"));
  const recordType = kind === "places" ? "place" : "entity";
  const table = kind === "places" ? places : entities;

  // -- Answered view ----------------------------------------------------
  // An answered pair is not a candidate, so the scan has nothing to say
  // here: the closed tasks that merged a pair or kept it apart are the
  // list. "Can't tell yet" leaves the pair open, so it is not in it.
  if (status === "ruled") {
    const { DUPLICATE_PAIR_KIND, PAIR_SUBJECT_TYPES, pairIds } = await import("./tasks/kinds/duplicate.server");
    const closed = await db
      .select({ id: taskTable.id, subjectId: taskTable.subjectId, result: taskTable.result, closedAt: taskTable.closedAt })
      .from(taskTable)
      .where(
        and(
          eq(taskTable.tenantId, tenant.id),
          eq(taskTable.state, "done"),
          eq(taskTable.kind, DUPLICATE_PAIR_KIND),
          eq(taskTable.subjectType, PAIR_SUBJECT_TYPES[recordType]),
          sql`json_extract(${taskTable.result}, '$.answer') IN ('merge', 'apart')`,
        ),
      )
      .orderBy(desc(taskTable.closedAt), desc(taskTable.id))
      .limit(MAX_RULED)
      .all();
    const matching = closed.flatMap((row) => {
      const pair = pairIds(row.subjectId);
      return pair ? [{ row, pair, held: JSON.parse(row.result!) as { answer: "merge" | "apart"; survivorId?: string; note?: string | null } }] : [];
    });

    // Names and codes for both sides, in one read; the survivor is one of them.
    // Merged-away records are deliberately not excluded — the loser of
    // a merge is exactly what a ruled row has to be able to name.
    const wanted = Array.from(
      new Set(
        matching.flatMap(({ pair }) => pair),
      ),
    );
    const named = new Map<string, { name: string; code: string | null }>();
    if (wanted.length > 0) {
      const records = await db
        .select({
          id: table.id,
          name: table.displayName,
          code: kind === "places" ? places.placeCode : entities.entityCode,
        })
        .from(table as any)
        .where(
          and(
            ofWorkspaceOrShared(table, tenant),
            // One parameter for all the ids: a statement takes at most a hundred.
            sql`${table.id} IN (SELECT value FROM json_each(${JSON.stringify(wanted)}))`,
          ),
        )
        .all();
      for (const r of records) named.set(r.id, { name: r.name, code: r.code });
    }
    const nameOf = (id: string) => {
      const record = named.get(id);
      return record?.name ?? record?.code ?? "";
    };

    const ruled: RuledPairRow[] = matching.map(({ row, pair, held }) => ({
      id: row.id,
      names: [nameOf(pair[0]), nameOf(pair[1])],
      codes: [named.get(pair[0])?.code ?? "", named.get(pair[1])?.code ?? ""],
      answer: held.answer,
      survivorCode: held.answer === "merge" && held.survivorId ? (named.get(held.survivorId)?.code ?? null) : null,
      note: held.note || null,
      closedAt: row.closedAt,
    }));

    const pairs: PairView[] = [];
    return { kind, status, pairs, ruled, totalPairs: 0, truncated: false, tasks: { ...NO_TASKS, enabled: hasCapability(tenant as Tenant & FederationCapabilities, "work_system") } };
  }

  // -- People for the new-task dialog ------------------------------------
  // The dialog asks for the people of another project (`?peopleFor=`)
  // through a fetcher that reads only `tasks.people`, so the list itself
  // is not read again for it.
  const peopleFor = url.searchParams.get("peopleFor");
  if (peopleFor !== null) {
    const tasks = await pairTaskOffer(db, tenant, user, peopleFor);
    return { kind, status, pairs: [] as PairView[], ruled: [] as RuledPairRow[], totalPairs: 0, truncated: false, tasks };
  }

  // -- Open view --------------------------------------------------------
  // Entities read the pairs the scheduled recheck stored, with the facts
  // that support each; places are still computed here from the
  // federation's active records and the shared TGN id.
  const placeRows: ScanRecord[] =
    kind === "places"
      ? await db
          .select({
            id: places.id,
            name: places.displayName,
            code: places.placeCode,
            externalId: places.tgnId,
          })
          .from(places)
          .where(
            and(
              authorityScope(places, tenant.federationId, tenant.id),
              isNull(places.mergedInto),
            ),
          )
          .all()
      : [];

  // The pairs kept apart, by an operation of the authority ledger or by a
  // closed task, and those a closed task merged, in the one set the scan takes (sorted-id pair keys).
  const [separatePairs, ruledKeys] = await Promise.all([
    getSeparatePairs(db, tenant.federationId, recordType),
    ruledPairKeys(db, tenant, recordType),
  ]);
  for (const key of ruledKeys) separatePairs.add(key);

  type Visible = { a: CandidateRecord; b: CandidateRecord; signals: MatchSignal[]; facts?: PairFacts };
  let visible: Visible[];
  let totalPairs: number;
  let truncated = false;
  let rows: ScanRecord[] = placeRows;
  if (kind === "places") {
    const computed = computeDuplicateCandidates(placeRows, separatePairs);
    visible = computed.pairs.slice(0, MAX_PAIRS);
    totalPairs = computed.pairs.length;
    truncated = computed.truncated;
  } else {
    const stored = await readStoredPairs(db, tenant, separatePairs, MAX_PAIRS);
    const resolved = await resolveFacts(db, tenant, stored.pairs.map((p) => p.facts));
    // The first line of the sources is shown, and it can name a record the reader cannot open.
    const { withReadableSources } = await import("./entity-sources.server");
    rows = (await withReadableSources(db, tenant.federationId, [tenant.id], [...stored.records.values()])).map((r) => ({
      id: r.id,
      name: r.name,
      code: r.code,
      dateStart: r.dateStart,
      dateEnd: r.dateEnd,
      dates: r.dates,
      entityType: r.entityType,
      sources: r.sources,
    }));
    visible = stored.pairs.map((p, i) => ({
      a: stored.records.get(p.idA)!,
      b: stored.records.get(p.idB)!,
      signals: [],
      facts: resolved[i],
    }));
    totalPairs = stored.total;
  }

  // Link counts for the records on the visible cards only, over this
  // tenant's descriptions (a merge moves only those); and, with the work system on, the pairs' tasks, which records are
  // shared and the workspace's open projects. These reads are one batch.
  // The ids travel as one JSON parameter, and the tenant column carries a
  // unary `+` so SQLite reads the links by record rather than reading
  // every description of the workspace.
  const visibleIds = Array.from(
    new Set(visible.flatMap((p) => [p.a.id, p.b.id])),
  );
  const visibleKeys = visible.map((p) => pairKeyOf(p.a.id, p.b.id));
  const idList = JSON.stringify(visibleIds);
  const linkRead =
    kind === "places"
      ? db
          .select({ recordId: descriptionPlaces.placeId, count: sql<number>`count(*)` })
          .from(descriptionPlaces)
          .innerJoin(descriptions, eq(descriptionPlaces.descriptionId, descriptions.id))
          .where(and(sql`${descriptionPlaces.placeId} IN (SELECT value FROM json_each(${idList}))`, sql`+${descriptions.tenantId} = ${tenant.id}`))
          .groupBy(descriptionPlaces.placeId)
      : db
          .select({ recordId: descriptionEntities.entityId, count: sql<number>`count(*)` })
          .from(descriptionEntities)
          .innerJoin(descriptions, eq(descriptionEntities.descriptionId, descriptions.id))
          .where(and(sql`${descriptionEntities.entityId} IN (SELECT value FROM json_each(${idList}))`, sql`+${descriptions.tenantId} = ${tenant.id}`))
          .groupBy(descriptionEntities.entityId);
  const taskReads = await pairTaskReads(db, tenant, user, recordType, visibleKeys, visibleIds);
  const linkCounts = new Map<string, number>();
  let taskRows: unknown[] = [];
  if (visible.length > 0) {
    const [counts, ...rest] = (await db.batch([linkRead, ...(taskReads?.queries ?? [])] as any)) as [
      Array<{ recordId: string; count: number }>,
      ...unknown[],
    ];
    for (const c of counts) linkCounts.set(c.recordId, c.count);
    taskRows = rest;
  }

  const detail = new Map(rows.map((r) => [r.id, r] as const));
  const sideOf = (record: CandidateRecord): PairSide => {
    const full = detail.get(record.id);
    const span = [full?.dateStart, full?.dateEnd].filter(Boolean).join("–");
    return {
      id: record.id,
      name: record.name,
      code: record.code ?? record.id,
      entityType: full?.entityType ?? null,
      provenance: firstProvenanceLine(full?.sources),
      descriptionCount: linkCounts.get(record.id) ?? 0,
      dates: full?.dates || span || null,
    };
  };

  const pairs: PairView[] = visible.map((p) => {
    return {
      key: pairKeyOf(p.a.id, p.b.id),
      a: sideOf(p.a),
      b: sideOf(p.b),
      signals: p.signals,
      ...(p.facts ? { facts: p.facts } : {}),
    };
  });

  const ruled: RuledPairRow[] = [];
  const tasks = taskReads ? await taskReads.finish(pairs, taskRows) : NO_TASKS;
  return {
    kind,
    status,
    pairs,
    ruled,
    totalPairs,
    truncated,
    tasks,
  };
}

/**
 * With the work system on: the reads of each card's open task and "can't
 * tell yet" note, whether its records are shared, and the workspace's
 * open projects, unsent, for the loader's batch; `finish` puts their
 * rows on the cards and says what the person may do with tasks (module
 * header). Without the work system, null.
 */
async function pairTaskReads(
  db: DrizzleD1Database<any>,
  tenant: Tenant,
  user: User,
  recordType: AuthorityRecordType,
  keys: readonly string[],
  ids: readonly string[],
): Promise<{ queries: unknown[]; finish(pairs: PairView[], rows: unknown[]): Promise<PairTasks> } | null> {
  if (!hasCapability(tenant as Tenant & FederationCapabilities, "work_system")) return null;
  const { and, eq, isNull, sql } = await import("drizzle-orm");
  const { entities, places, projects } = await import("../db/schema");
  const { loadTaskActor } = await import("./tasks/actor.server");
  const { currentTasksQuery, keepCurrent } = await import("./tasks/subject-task.server");
  const { DUPLICATE_PAIR_KIND, PAIR_SUBJECT_TYPES } = await import("./tasks/kinds/duplicate.server");

  const actor = await loadTaskActor(db, tenant, user);
  const table = recordType === "place" ? places : entities;
  // The list shows at most MAX_PAIRS pairs, so one read of their tasks binds at most fifty keys.
  const queries = [
    currentTasksQuery(db, tenant.id, DUPLICATE_PAIR_KIND, PAIR_SUBJECT_TYPES[recordType], keys),
    // Which records are shared, the ids as one JSON parameter, looked up by key.
    db.select({ id: table.id }).from(table).where(and(sql`+${table.tenantId} IS NULL`, sql`${table.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`)),
    db.select({ id: projects.id, name: projects.name, settings: projects.settings }).from(projects).where(and(eq(projects.tenantId, tenant.id), isNull(projects.archivedAt))),
  ];
  return {
    queries,
    async finish(pairs, rows) {
      const [taskRows, sharedRows, open] = (pairs.length > 0 ? rows : [[], [], await queries[2].all()]) as [
        TaskRow[],
        Array<{ id: string }>,
        Array<{ id: string; name: string; settings: string | null }>,
      ];
      const current = keepCurrent(new Map(), taskRows);
      const shared = new Set(sharedRows.map((r) => r.id));
      for (const pair of pairs) {
        pair.shared = shared.has(pair.a.id) || shared.has(pair.b.id);
        const t = current.get(pair.key);
        if (!t) continue;
        if (t.state === "done") {
          try {
            const result = t.result ? JSON.parse(t.result) : null;
            if (result?.answer === "unsure" && typeof result.note === "string") pair.unsureNote = result.note;
          } catch {
            // A result that cannot be read shows no note.
          }
        } else {
          pair.task = { id: t.id, state: t.state, reviewerPool: t.reviewerPool };
        }
      }
      return offerFrom(db, tenant, actor, open, null);
    },
  };
}

/** What the person may do with tasks, and the people of the project asked for, read on their own (`?peopleFor=`). */
async function pairTaskOffer(db: DrizzleD1Database<any>, tenant: Tenant, user: User, peopleFor: string): Promise<PairTasks> {
  if (!hasCapability(tenant as Tenant & FederationCapabilities, "work_system")) return NO_TASKS;
  const { and, eq, isNull } = await import("drizzle-orm");
  const { projects } = await import("../db/schema");
  const { loadTaskActor } = await import("./tasks/actor.server");
  const actor = await loadTaskActor(db, tenant, user);
  const open = await db.select({ id: projects.id, name: projects.name, settings: projects.settings }).from(projects).where(and(eq(projects.tenantId, tenant.id), isNull(projects.archivedAt))).all();
  return offerFrom(db, tenant, actor, open, peopleFor);
}

/**
 * The projects the person may file in, the standing project first,
 * whether they may make and take tasks, and the people of the project
 * asked for (`peopleFor`, else the standing project).
 */
async function offerFrom(
  db: DrizzleD1Database<any>,
  tenant: Tenant,
  actor: TaskActor,
  open: ReadonlyArray<{ id: string; name: string; settings: string | null }>,
  peopleFor: string | null,
): Promise<PairTasks> {
  const { mayAssign, mayTake } = await import("./tasks/policy");
  const { projectPeople } = await import("./tasks/backlog.server");
  const { standingMarkOf, standingProjectName, STANDING_AUTHORITIES } = await import("./projects.server");
  const standing = open.find((p) => standingMarkOf(p.settings) === STANDING_AUTHORITIES) ?? null;
  const mine = open.filter((p) => p !== standing && mayAssign(actor, { projectId: p.id, module: "authorities" })).map((p) => ({ id: p.id, name: p.name }));
  const mayMake = actor.isWorkspaceAdmin || actor.areaAdmin.has("authorities") || (standing !== null && actor.leadOf.has(standing.id));
  const projectList = [{ id: standing?.id ?? "", name: standing?.name ?? standingProjectName(tenant) }, ...mine];
  const asked = peopleFor !== null ? projectList.find((p) => p.id === peopleFor && p.id !== "") : standing ? { id: standing.id } : undefined;
  const people = mayMake && asked ? { projectId: asked.id, ...(await projectPeople(db, tenant, asked.id)) } : null;
  return { enabled: true, mayMake, mayTake: !actor.noStanding && mayTake(actor), projects: mayMake ? projectList : [], people };
}

// ---------------------------------------------------------------------------
// Action
// ---------------------------------------------------------------------------

export async function duplicatesAction({ request, context }: { request: Request; context: RouteContext }) {
  const { requireAreaWork } = await import("~/lib/user-access.server");
  const { drizzle } = await import("drizzle-orm/d1");

  const user = context.get(userContext);
  requireAreaWork(user, "authorities");
  const tenant = context.get(tenantContext);
  requireCapability(tenant, "authorities");
  const db = drizzle(context.cloudflare.env.DB);

  const formData = await request.formData();
  const intent = formData.get("_action");
  if (intent === "makeTasks" || intent === "takeIt") {
    return pairTasksAction(request, db, tenant, user, intent, formData);
  }
  if (intent === "fileFromRecord") {
    return fileFromRecord(db, tenant, user, formData);
  }
  return { ok: false as const, reason: "invalid" };
}

/** What making tasks of pairs answers. */
export type MakeTasksResult =
  | { ok: true; filed: number; skipped: (string | null)[] }
  | { ok: false; reason: string };

/**
 * Files the pairs chosen (`makeTasks`) or the one taken (`takeIt`) as
 * possible-duplicate tasks (module header). Refuses without the work
 * system.
 */
async function pairTasksAction(
  request: Request,
  db: DrizzleD1Database<any>,
  tenant: Tenant,
  user: User,
  intent: "makeTasks" | "takeIt",
  form: FormData,
): Promise<MakeTasksResult | Response> {
  const t = tenant as Tenant & FederationCapabilities;
  if (!hasCapability(t, "work_system")) return { ok: false, reason: "capability_off" };
  const { fileTask, fileTasks, FILE_TASKS_MAX } = await import("./tasks/envelope.server");
  const { loadTaskActor } = await import("./tasks/actor.server");
  const { DUPLICATE_PAIR_KIND, PAIR_SUBJECT_TYPES, pairIds } = await import("./tasks/kinds/duplicate.server");
  const { ensureStandingProject } = await import("./projects.server");
  const { projectPeople } = await import("./tasks/backlog.server");
  const { TASK_KINDS } = await import("./tasks/registry.server");

  const submittedKind = form.get("recordKind");
  const recordType: AuthorityRecordType = readKind(typeof submittedKind === "string" ? submittedKind : new URL(request.url).searchParams.get("type")) === "places" ? "place" : "entity";
  const keys = [...new Set(form.getAll("pair").filter((v): v is string => typeof v === "string" && pairIds(v) !== null))].map((k) => {
    const [x, y] = pairIds(k)!;
    return pairKeyOf(x, y);
  });
  if (keys.length === 0) return { ok: false, reason: "invalid" };
  const actor = await loadTaskActor(db, tenant, user);
  const c = { db, tenant: t, actor, now: Date.now(), kinds: TASK_KINDS };
  const subjects = keys.map((id) => ({ type: PAIR_SUBJECT_TYPES[recordType], id }));

  if (intent === "takeIt") {
    if (keys.length !== 1) return { ok: false, reason: "invalid" };
    const project = await ensureStandingProject(db, tenant, user.id);
    const out = await fileTask(c, { kind: DUPLICATE_PAIR_KIND, projectId: project.id, subject: subjects[0], origin: { kind: "person" }, assignTo: { userId: actor.userId, standing: actor.standing } });
    if (!out.ok) return { ok: false, reason: out.reason };
    return redirect(`/tareas/${out.taskId}`);
  }

  if (subjects.length > FILE_TASKS_MAX) return { ok: false, reason: "too_many" };
  const text = (key: string) => {
    const v = form.get(key);
    return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
  };
  const projectId = text("projectId") ?? (await ensureStandingProject(db, tenant, user.id)).id;
  const assigneeId = text("assigneeId");
  const reviewerId = text("reviewerId");
  let assignTo: { userId: string; standing: NonNullable<User["standing"]> } | undefined;
  if (assigneeId || reviewerId) {
    const { assignees, reviewers } = await projectPeople(db, tenant, projectId);
    const person = assigneeId ? assignees.find((p) => p.id === assigneeId) : undefined;
    if (assigneeId && !person) return { ok: false, reason: "not_member" };
    if (reviewerId && !reviewers.some((p) => p.id === reviewerId)) return { ok: false, reason: "not_reviewer" };
    if (person) assignTo = { userId: person.id, standing: person.standing! };
  }
  const out = await fileTasks(c, {
    kind: DUPLICATE_PAIR_KIND,
    projectId,
    subjects,
    origin: { kind: "person" },
    ...(assignTo ? { assignTo } : {}),
    ...(reviewerId ? { reviewerId } : {}),
  });
  if (!out.ok) return { ok: false, reason: out.reason };
  // A pair skipped is named by its two codes.
  const contract = TASK_KINDS.get(DUPLICATE_PAIR_KIND)!;
  const labels = out.skipped.length > 0 ? await contract.labelSubjects!(db, tenant.id, out.skipped) : new Map();
  // A pair the workspace does not see is named only as not found (null), never by its ids or another workspace's codes.
  return { ok: true, filed: out.filed.length, skipped: out.skipped.map((k) => labels.get(k)?.label ?? null) };
}

/**
 * Files a task from a record's page (module header): `kind` "split" on
 * the record, or "pair" on the record and the one `otherCode` names, in
 * the workspace's scope. Who may file is the kind's rule.
 */
async function fileFromRecord(db: DrizzleD1Database<any>, tenant: Tenant, user: User, form: FormData): Promise<{ ok: true; taskId: string } | { ok: false; reason: string }> {
  const t = tenant as Tenant & FederationCapabilities;
  if (!hasCapability(t, "work_system")) return { ok: false, reason: "capability_off" };
  const { and, eq } = await import("drizzle-orm");
  const { entities, places } = await import("../db/schema");
  const { authorityScope } = await import("./authority-ownership.server");
  const { fileTask } = await import("./tasks/envelope.server");
  const { loadTaskActor } = await import("./tasks/actor.server");
  const { DUPLICATE_PAIR_KIND, PAIR_SUBJECT_TYPES, SPLIT_KIND } = await import("./tasks/kinds/duplicate.server");
  const { ensureStandingProject } = await import("./projects.server");
  const { TASK_KINDS } = await import("./tasks/registry.server");
  const recordType: AuthorityRecordType = form.get("recordKind") === "places" ? "place" : "entity";
  const recordId = String(form.get("recordId") ?? "");
  const kind = form.get("kind");
  if (!recordId || (kind !== "split" && kind !== "pair")) return { ok: false, reason: "invalid" };
  const actor = await loadTaskActor(db, tenant, user);
  const project = await ensureStandingProject(db, tenant, user.id);
  const c = { db, tenant: t, actor, now: Date.now(), kinds: TASK_KINDS };
  let subject: { type: string; id: string };
  if (kind === "split") {
    subject = { type: recordType, id: recordId };
  } else {
    const code = String(form.get("otherCode") ?? "").trim();
    const table = recordType === "place" ? places : entities;
    const codeColumn = recordType === "place" ? places.placeCode : entities.entityCode;
    const other = code ? await db.select({ id: table.id }).from(table).where(and(authorityScope(table, tenant.federationId, tenant.id), eq(codeColumn, code))).get() : undefined;
    if (!other || other.id === recordId) return { ok: false, reason: "no_such_record" };
    subject = { type: PAIR_SUBJECT_TYPES[recordType], id: pairKeyOf(recordId, other.id) };
  }
  const out = await fileTask(c, { kind: kind === "split" ? SPLIT_KIND : DUPLICATE_PAIR_KIND, projectId: project.id, subject, origin: { kind: "person" } });
  return out.ok ? { ok: true, taskId: out.taskId } : { ok: false, reason: out.reason };
}

// @version v0.12.0
