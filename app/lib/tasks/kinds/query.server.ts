/**
 * Task kinds — reading and name-form queries
 *
 * This module deals with the four kinds of task that settle a doubt in
 * the catalogue: how a passage of a field should be read
 * (`records.reading`, `authorities.reading`), and which form of a name
 * belongs in the fields that write it different ways
 * (`records.name-form`, `authorities.name-form`). The area is the kind's
 * module: descriptions are in the records area; people, places and the
 * name as recorded of a description's link to a person in the
 * authorities area (`../../decisions/queries/area.ts`). So the admin of
 * each area assigns its own kinds, through `mayAssign`.
 *
 * `queryKind(area, queryKind)` builds each contract:
 *
 *   - Review comes first. The doer's result is the ruling, in the
 *     ruling schema of the query's kind (`rulingPayloadSchema`), and
 *     `checkResult` refuses one that does not fit the query it rules
 *     (`rulingFitsQuery`: a date ruling without its dates, a name form
 *     applied to a target the query does not have).
 *   - Applying writes nothing to the catalogue. The approved ruling is
 *     the task's result, stored by the envelope; the catalogue is changed
 *     only by a change that cites the task: one an operator runs, or
 *     for a name form a run an administrator starts from the query's
 *     page (`../../queries/apply.server.ts`).
 *   - A record can have many open queries (`oneOpenPerSubject` false),
 *     and volunteers may be given them.
 *   - A release back to the backlog requires a note.
 *   - The subject is the record of the query's first target: a
 *     description, a person or a place, or a link to a person
 *     (`entity-link`, by its `description_entities` id). The query's
 *     targets, evidence and recommendation are its payload, in
 *     `query_tasks`, one row per task (migration 0151).
 *
 * `readSubject` reads the payload from the context it is given (the
 * payload at filing, else the task's `query_tasks` row), and every
 * target's record (`readTargets`). The facts cover each target's record
 * once with `work` access; their scope is `federation` when any target
 * is a shared person or place, so a non-steward's ruling on one goes to
 * the stewards' pool, even a Reviewer's; the task's volume is the
 * first description, or its nearest ancestor, that a module holds
 * something for (`heldSql`), whether or not Cataloguing does; the label is the first target's reference code and field. A
 * subject read with neither payload nor task (a caller that has only
 * the subject) gives the record alone.
 *
 * `mayFile`: anyone with a standing who is not a volunteer may raise a
 * query on a record of their workspace or a person or place their
 * workspace sees; a volunteer only when a task they hold covers every
 * target's record for work (`taskAccess`).
 *
 * Queries filed with the same group key are a group (`groupWhere`, read
 * through `query_tasks_group_idx`): one ruling can be submitted for
 * every open one, each checked against its own query with `group: true`
 * (a name form applied to one of its own targets at least). The group
 * ruling records the tasks it covered on each (`query_tasks.ruled_with`);
 * a submission of the task alone sets that back to NULL (`onSubmit`),
 * and so do an approval that edits the ruling (`onApply`, when the
 * result approved is not the one held), a send-back and a withdrawal.
 * A release needs no hook: a task released was sent back first.
 * An approval as submitted keeps the task in its group.
 *
 * The card names the record and links to the task's page
 * (`/tareas/:taskId`). `labelSubjects` gives many records' reference
 * codes at once, for the board, and `sharedTasks` which queries cover a
 * shared record.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Tenant } from "../../../context";
import { descriptionEntities, descriptions, entities, places, queryTasks, type TaskRow } from "../../../db/schema";
import { heldSql } from "../../held-descriptions.server";
import { BOARD_MODULES } from "../../volume-board";
import { queryAreaOf, type DecisionArea } from "../../decisions/queries/area";
import {
  ENTITY_LINK,
  parseQueryPayload,
  rulingFitsQuery,
  rulingPayloadSchema,
  type NameFormRuling,
  type QueryPayload,
  type ReadingRuling,
} from "../../decisions/queries/schemas";
import { CHUNK, readTargets } from "../../queries/targets.server";
import type { SubjectContext, SubjectFacts, SubjectLabel, SubjectRef, TaskKindContract, CoveredRecord } from "../contract";
import { taskAccess } from "../access.server";
import { ofTenant } from "../by-id";
import { volunteerSwitchedOff } from "../policy";

export type QueryTaskKind = "reading" | "name-form";
export type QueryRuling = ReadingRuling | NameFormRuling;
export type { DecisionArea as QueryArea };

/** The four kinds, by name. */
export const QUERY_TASK_KINDS = ["records.reading", "authorities.reading", "records.name-form", "authorities.name-form"] as const;
export type QueryTaskKindName = (typeof QUERY_TASK_KINDS)[number];

export const isQueryTaskKind = (kind: string): kind is QueryTaskKindName => (QUERY_TASK_KINDS as readonly string[]).includes(kind);

/** The area and kind of query a task kind's name gives. */
export function splitQueryKind(kind: QueryTaskKindName): { area: DecisionArea; queryKind: QueryTaskKind } {
  const [area, queryKind] = kind.split(".") as [DecisionArea, QueryTaskKind];
  return { area, queryKind };
}

export const SUBJECT_TYPES: Record<DecisionArea, readonly string[]> = {
  records: ["description"],
  authorities: ["entity", "place", ENTITY_LINK],
};

/** The payload a query task was filed with; null when there is none in the tenant. */
export async function readQueryPayload(db: DrizzleD1Database<any>, tenantId: string, taskId: string): Promise<QueryPayload | null> {
  const row = await db
    .select({ payload: queryTasks.payload, queryKind: queryTasks.queryKind })
    .from(queryTasks)
    .where(and(eq(queryTasks.taskId, taskId), eq(queryTasks.tenantId, tenantId)))
    .get();
  return row ? parseStoredPayload(row) : null;
}

/** The description that is the volume of `descriptionId`: itself or its nearest ancestor that a module holds something for (`heldSql`); null when none. */
export async function volumeOf(db: DrizzleD1Database<any>, tenantId: string, descriptionId: string): Promise<string | null> {
  const row = await db.get<{ id: string }>(sql`
    WITH RECURSIVE up(id, parent_id, depth) AS (
      SELECT id, parent_id, 0 FROM descriptions WHERE id = ${descriptionId} AND tenant_id = ${tenantId}
      UNION ALL
      SELECT d.id, d.parent_id, up.depth + 1 FROM descriptions d JOIN up ON d.id = up.parent_id
      WHERE d.tenant_id = ${tenantId} AND up.depth < 30
    ), held(id) AS (${sql.join(BOARD_MODULES.map((m) => heldSql(m, tenantId, sql`SELECT id FROM up`)), sql` UNION `)})
    SELECT up.id AS id FROM up JOIN held ON held.id = up.id
    ORDER BY up.depth LIMIT 1`);
  // A driver that gives rows as arrays (the command line's reader) gives the id first.
  const id = Array.isArray(row) ? row[0] : row?.id;
  return typeof id === "string" ? id : null;
}

/** The payload stored for a query, or null when the kind's schema does not read it. */
export function parseStoredPayload(row: { queryKind: string; payload: string }): QueryPayload | null {
  let stored: unknown;
  try {
    stored = JSON.parse(row.payload);
  } catch {
    return null;
  }
  const parsed = parseQueryPayload(row.queryKind as Parameters<typeof parseQueryPayload>[0], stored);
  return parsed.ok ? parsed.value : null;
}

/** The record a subject names, with its label, when read without a payload. */
async function bareFacts(db: DrizzleD1Database<any>, tenant: Tenant, ref: SubjectRef): Promise<SubjectFacts | null> {
  const labels = await labelRecords(db, tenant.id, [ref.id]);
  const label = labels.get(ref.id);
  if (!label) return null;
  return { ref, scope: "workspace", volumeDescriptionId: null, records: [{ type: ref.type, id: ref.id, access: "work" }], label: label.label ?? "" };
}

/**
 * The reference codes of records by id, among descriptions, people,
 * places and links to people the tenant sees. A person or place the
 * federation shares is marked, since work on it is reviewed by the
 * federation's stewards.
 */
export async function labelRecords(db: DrizzleD1Database<any>, tenantId: string, ids: readonly string[]): Promise<Map<string, SubjectLabel>> {
  const out = new Map<string, SubjectLabel>();
  const all = [...new Set(ids)];
  const visible = (table: typeof entities | typeof places) =>
    and(sql`+${table.federationId} = (SELECT federation_id FROM tenants WHERE id = ${tenantId})`, or(isNull(table.tenantId), ofTenant(table.tenantId, tenantId)));
  for (let i = 0; i < all.length; i += CHUNK) {
    const part = all.slice(i, i + CHUNK);
    for (const r of await db.select({ id: descriptions.id, code: descriptions.referenceCode }).from(descriptions).where(and(ofTenant(descriptions.tenantId, tenantId), inArray(descriptions.id, part))).all()) {
      out.set(r.id, { label: r.code });
    }
    const rest = part.filter((id) => !out.has(id));
    if (rest.length === 0) continue;
    for (const r of await db.select({ id: entities.id, code: entities.entityCode, name: entities.displayName, owner: entities.tenantId }).from(entities).where(and(visible(entities), inArray(entities.id, rest))).all()) {
      out.set(r.id, { label: r.code ? `${r.code} · ${r.name}` : r.name, ...(r.owner === null ? { federation: true } : {}) });
    }
    for (const r of await db.select({ id: places.id, code: places.placeCode, name: places.label, owner: places.tenantId }).from(places).where(and(visible(places), inArray(places.id, rest))).all()) {
      out.set(r.id, { label: r.code ? `${r.code} · ${r.name}` : r.name, ...(r.owner === null ? { federation: true } : {}) });
    }
    const links = rest.filter((id) => !out.has(id));
    if (links.length === 0) continue;
    for (const r of await db
      .select({ id: descriptionEntities.id, code: descriptions.referenceCode, name: descriptionEntities.nameAsRecorded })
      .from(descriptionEntities)
      .innerJoin(descriptions, eq(descriptions.id, descriptionEntities.descriptionId))
      .where(and(ofTenant(descriptions.tenantId, tenantId), inArray(descriptionEntities.id, links)))
      .all()) {
      out.set(r.id, { label: r.name ? `${r.code} · ${r.name}` : r.code });
    }
  }
  return out;
}

/** The facts of a query's subject from its payload, or null when a target cannot be found or the payload does not fit the kind. */
export async function queryFacts(
  db: DrizzleD1Database<any>,
  tenant: Tenant,
  area: DecisionArea,
  queryKind: QueryTaskKind,
  ref: SubjectRef,
  payload: QueryPayload,
): Promise<SubjectFacts | null> {
  const inArea = queryAreaOf(queryKind, payload.targets);
  if (!inArea.ok || inArea.area !== area) return null;
  const reads = await readTargets(db, tenant, payload.targets);
  const records: CoveredRecord[] = [];
  const seen = new Set<string>();
  let shared = false;
  for (const r of reads) {
    if (!r.ok) return null;
    shared ||= r.shared;
    const key = `${r.record.type} ${r.record.id}`;
    if (!seen.has(key)) {
      seen.add(key);
      records.push({ type: r.record.type, id: r.record.id, access: "work", descriptionId: r.record.type === "entity-link" ? r.descriptionId : null });
    }
  }
  const first = reads[0] as Extract<(typeof reads)[number], { ok: true }>;
  if (first.record.type !== ref.type || first.record.id !== ref.id) return null;
  const target = payload.targets[0];
  return {
    ref,
    scope: shared ? "federation" : "workspace",
    volumeDescriptionId: area === "records" ? await volumeOf(db, tenant.id, first.record.id) : null,
    records,
    label: `${first.referenceCode} · ${target.field}`,
  };
}

/** The statement that takes a task out of the group ruling it was ruled with. */
const leaveGroup = (db: DrizzleD1Database<any>, taskId: string) => db.update(queryTasks).set({ ruledWith: null }).where(eq(queryTasks.taskId, taskId));

export function queryKind(area: DecisionArea, kindOfQuery: QueryTaskKind): TaskKindContract<QueryRuling> {
  const kind = `${area}.${kindOfQuery}`;
  const contract: TaskKindContract<QueryRuling> = {
    kind,
    labelKey: `work:kind.${area}.${kindOfQuery}`,
    module: area,
    requires: area === "authorities" ? ["authorities"] : [],
    subjectTypes: SUBJECT_TYPES[area],
    review: "first",
    oneOpenPerSubject: false,
    volunteers: true,
    releaseNote: "required",
    result: rulingPayloadSchema(kindOfQuery) as unknown as TaskKindContract<QueryRuling>["result"],

    async mayFile(actor, facts, { db, tenant }) {
      if (actor.noStanding) return false;
      if (actor.standing !== "volunteer") return true;
      if (volunteerSwitchedOff(tenant, actor)) return false;
      for (const r of facts.records) {
        const level = await taskAccess(db, tenant, actor, { type: r.type, id: r.id });
        if (level !== "work" && level !== "review") return false;
      }
      return true;
    },

    async readSubject(db, tenant, ref, context?: SubjectContext) {
      let payload: QueryPayload | null = null;
      if (context?.payload !== undefined) {
        const parsed = parseQueryPayload(kindOfQuery, context.payload);
        if (!parsed.ok) return null;
        payload = parsed.value;
      } else if (context?.task) {
        payload = await readQueryPayload(db, tenant.id, context.task.id);
        if (!payload) return null;
      }
      if (!payload) return bareFacts(db, tenant, ref);
      return queryFacts(db, tenant, area, kindOfQuery, ref, payload);
    },

    async checkResult(db, task: TaskRow, result, opts = {}) {
      const payload = await readQueryPayload(db, task.tenantId, task.id);
      if (!payload) return ["the query's payload cannot be read"];
      return rulingFitsQuery(kindOfQuery, payload, result, opts);
    },

    groupWhere(tenantId, groupKey) {
      return sql`EXISTS (SELECT 1 FROM query_tasks q WHERE q.task_id = tasks.id AND q.tenant_id = ${tenantId} AND q.area = ${area} AND q.query_kind = ${kindOfQuery} AND q.group_key = ${groupKey})`;
    },

    async onSubmit(db, ctx) {
      // A ruling of this task alone: it no longer stands for a group.
      return [leaveGroup(db, ctx.task.id)];
    },

    recordGroupRuling(db, taskIds) {
      return [db.update(queryTasks).set({ ruledWith: JSON.stringify(taskIds) }).where(inArray(queryTasks.taskId, [...taskIds]))];
    },

    async onApply(db, ctx) {
      // The approved ruling is the task's result; the catalogue changes
      // only through a change that cites the task. A ruling edited at
      // approval is this task's alone: it leaves the group it was ruled with.
      const held = ctx.task.result === null ? null : JSON.stringify(JSON.parse(ctx.task.result));
      return held === JSON.stringify(ctx.result) ? [] : [leaveGroup(db, ctx.task.id)];
    },

    async onSendBack(db, ctx) {
      return [leaveGroup(db, ctx.task.id)];
    },

    async onWithdraw(db, ctx) {
      return [leaveGroup(db, ctx.task.id)];
    },

    labelSubjects(db, tenantId, ids) {
      return labelRecords(db, tenantId, ids);
    },

    // A query on several records is the stewards' when any of them is shared in the workspace's federation, as `queryFacts` says at submission.
    async sharedTasks(db, tenantId, taskIds) {
      const rows = await db.all<{ id: string }>(sql`SELECT DISTINCT r.task_id AS id FROM task_records r
        JOIN tasks t ON t.id = r.task_id AND +t.tenant_id = ${tenantId}
        JOIN tenants w ON w.id = ${tenantId}
        LEFT JOIN entities e ON r.record_type = 'entity' AND e.id = r.record_id AND +e.federation_id = w.federation_id
        LEFT JOIN places p ON r.record_type = 'place' AND p.id = r.record_id AND +p.federation_id = w.federation_id
        WHERE r.task_id IN (SELECT value FROM json_each(${JSON.stringify(taskIds)}))
          AND ((e.id IS NOT NULL AND e.tenant_id IS NULL) OR (p.id IS NOT NULL AND p.tenant_id IS NULL))`);
      return new Set(rows.map((r) => r.id));
    },

    card(facts, task) {
      return { titleKey: `work:kind.${area}.${kindOfQuery}`, params: { label: facts.label }, href: `/tareas/${task.id}` };
    },
  };
  return contract;
}

export const recordsReadingKind = queryKind("records", "reading");
export const authoritiesReadingKind = queryKind("authorities", "reading");
export const recordsNameFormKind = queryKind("records", "name-form");
export const authoritiesNameFormKind = queryKind("authorities", "name-form");

// @version v0.12.0
