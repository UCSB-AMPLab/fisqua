/**
 * Task kinds — possible duplicates and splits of authority records
 *
 * This module deals with the two kinds of task that settle whether
 * authority records are one or several: `authorities.duplicate-pair`,
 * whether two people (or two places) are one, and `authorities.split`,
 * dividing one record into two. Both are in the authorities module, so
 * the authorities area's admin assigns them through `mayAssign`, and both
 * need the authorities capability.
 *
 * A possible duplicate's subject is the pair: `entity-pair` or
 * `place-pair`, with the two ids in order joined by `|` (`pairKey`), so
 * one open task per pair is the envelope's `oneOpenPerSubject` and needs
 * no table of the kind's own. The task covers both records for work. Its
 * result is the doer's answer, kept in `tasks.result`:
 *
 *   - "merge": the same person or place. The result names the survivor,
 *     which must be one of the pair, and for people the evidence (facts
 *     and a cited description on each side, `checkMergeEvidence`).
 *     Applying it runs `composePairMerge` in the envelope's batch, with
 *     every guard the list's merge runs, and the task's journal tags.
 *   - "apart": two people. Applying it writes the `separate` op that takes
 *     the pair off the list (`composeKeepBoth`).
 *   - "unsure": can't tell yet. The note says what would settle it;
 *     applying it writes nothing, so the pair stays on the list.
 *
 * The task is the record of the ruling. A merge, or a keep-both, that a guard refuses at approval (a
 * record merged or changed since, a citation removed) is the move's
 * refusal (`TaskHookRefusal`), and the task stays in review. A merge is
 * also refused (`already_ruled`) when the pair was ruled "keep both" after
 * the task was filed, by another task in any workspace of the federation;
 * and an approved "keep both" withdraws the pair's other open tasks in the
 * federation, with the note "Ruled keep both elsewhere".
 *
 * A split's subject is the record (`entity` or `place`); its result is
 * what the split page posts (`SplitInput`), checked against the record at
 * submission (`checkSplitInput`, and `splitLinksKnown`: every link it
 * names must be the record's in the workspace) and applied by
 * `composeSplit`. A record
 * saved since the doer read it refuses the approval (`record_changed`).
 *
 * Both kinds are reviewed first, hold one open task per subject, may be
 * given to volunteers, and need a note to be released. A merge and a
 * split are applied only on the say of an authorities admin or a
 * workspace admin, or of a steward when a record is shared (`mayApply`):
 * a Reviewer's own merge or split without that role goes to review, and
 * such a Reviewer cannot approve one; "apart" and "unsure" follow the
 * envelope's usual rules.
 *
 * `mayFile` is the queries' rule: anyone with a standing who is not a
 * volunteer, on records their workspace sees; a volunteer only on records
 * a task they hold covers for work or review. A subject is startable
 * while its records exist in the workspace's scope unmerged, asked with
 * one bound parameter per subject, so fifty filings stay under D1's limit.
 * Labels are read in chunks, among the records the workspace sees: a
 * pair's are its two codes, and a pair with a record it does not see has
 * none, as one not found. A label says whether the subject is of the
 * federation's shared records (`federation`), so a card names the
 * stewards as reviewers before the task is submitted.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { Tenant } from "../../../context";
import { entities, places, type TaskRow } from "../../../db/schema";
import { authorityScope, type AuthorityRecordType } from "../../authority-ownership.server";
import { composePairMerge, LinkCollisionError, requireGate, taskGate } from "../../pair-merge.server";
import { EntryLinkMergeRefusal } from "../../entry-link-merge.server";
import { ENTRY_LINK_DETAIL } from "../../entry-link-merge-refusal";
import { pairKey } from "../../authority-duplicates.server";
import { composeKeepBoth } from "../../pair-rulings.server";
import { checkMergeEvidence } from "../../merge-evidence.server";
import { checkSplitInput, composeSplit, splitLinksKnown, type SplitInput } from "../../authority-split.server";
import { TaskHookRefusal, type SubjectFacts, type SubjectLabel, type SubjectRef, type TaskActor, type TaskKindContract } from "../contract";
import { taskAccess } from "../access.server";
import { volunteerSwitchedOff } from "../policy";

export const DUPLICATE_PAIR_KIND = "authorities.duplicate-pair";
export const SPLIT_KIND = "authorities.split";

/** Reads by id go in parts of this many ids, as one JSON parameter each. */
const CHUNK = 90;

export const PAIR_SUBJECT_TYPES = { entity: "entity-pair", place: "place-pair" } as const;
const recordTypeOfPair = (type: string): AuthorityRecordType | null => (type === "entity-pair" ? "entity" : type === "place-pair" ? "place" : null);
const recordTypeOf = (type: string): AuthorityRecordType | null => (type === "entity" || type === "place" ? type : null);

/** The two ids of a pair subject, or null when the id is not a pair. */
export function pairIds(id: string): [string, string] | null {
  const parts = id.split("|");
  if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0] === parts[1]) return null;
  return [parts[0], parts[1]];
}

/** A pair's subject: its type by record type, its id the two ids in order. */
export const pairSubject = (recordType: AuthorityRecordType, a: string, b: string): SubjectRef => ({ type: PAIR_SUBJECT_TYPES[recordType], id: pairKey(a, b) });

interface RecordRow {
  id: string;
  code: string | null;
  name: string;
  tenantId: string | null;
  mergedInto: string | null;
}

/** The records of `ids` in the workspace's scope, by id, in parts. */
async function readRecords(db: DrizzleD1Database<any>, tenant: Tenant, recordType: AuthorityRecordType, ids: readonly string[]): Promise<Map<string, RecordRow>> {
  const out = new Map<string, RecordRow>();
  const all = [...new Set(ids)];
  for (let i = 0; i < all.length; i += CHUNK) {
    const part = JSON.stringify(all.slice(i, i + CHUNK));
    const rows =
      recordType === "entity"
        ? await db
            .select({ id: entities.id, code: entities.entityCode, name: entities.displayName, tenantId: entities.tenantId, mergedInto: entities.mergedInto })
            .from(entities)
            .where(and(authorityScope(entities, tenant.federationId, tenant.id), sql`${entities.id} IN (SELECT value FROM json_each(${part}))`))
            .all()
        : await db
            .select({ id: places.id, code: places.placeCode, name: places.label, tenantId: places.tenantId, mergedInto: places.mergedInto })
            .from(places)
            .where(and(authorityScope(places, tenant.federationId, tenant.id), sql`${places.id} IN (SELECT value FROM json_each(${part}))`))
            .all();
    for (const r of rows) out.set(r.id, r);
  }
  return out;
}

function pairFacts(ref: SubjectRef, recordType: AuthorityRecordType, x: RecordRow | undefined, y: RecordRow | undefined): SubjectFacts | null {
  if (!x || !y || x.mergedInto || y.mergedInto) return null;
  return {
    ref,
    scope: x.tenantId === null || y.tenantId === null ? "federation" : "workspace",
    volumeDescriptionId: null,
    records: [
      { type: recordType, id: x.id, access: "work" },
      { type: recordType, id: y.id, access: "work" },
    ],
    label: `${x.code ?? x.name} · ${y.code ?? y.name}`,
  };
}

/**
 * SQL true while every record of `ids` exists unmerged in the scope of
 * `tenantId`, with one bound parameter: the ids and the workspace as one
 * JSON value.
 */
function allUnmergedSql(recordType: AuthorityRecordType, tenantId: string, ids: readonly string[]): SQL {
  const table = recordType === "entity" ? sql.raw("entities") : sql.raw("places");
  const j = JSON.stringify({ ids, t: tenantId });
  return sql`(SELECT count(*) FROM ${table} r, (SELECT ${j} AS j) p
    WHERE r.id IN (SELECT value FROM json_each(p.j, '$.ids')) AND r.merged_into IS NULL
      AND (r.tenant_id IS NULL OR r.tenant_id = json_extract(p.j, '$.t'))
      AND r.federation_id = (SELECT federation_id FROM tenants WHERE id = json_extract(p.j, '$.t'))) = ${sql.raw(String(ids.length))}`;
}

/** Who settles authority records on their own say: an authorities admin or workspace admin, or a steward for a shared record. */
export function maySettle(actor: TaskActor, facts: SubjectFacts): boolean {
  if (facts.scope === "federation") return actor.isSteward;
  return actor.isWorkspaceAdmin || actor.areaAdmin.has("authorities");
}

async function mayFileOn(actor: TaskActor, facts: SubjectFacts, db: DrizzleD1Database<any>, tenant: Tenant & Parameters<typeof volunteerSwitchedOff>[0]): Promise<boolean> {
  if (actor.noStanding) return false;
  if (actor.standing !== "volunteer") return true;
  if (volunteerSwitchedOff(tenant, actor)) return false;
  for (const r of facts.records) {
    const level = await taskAccess(db, tenant, actor, { type: r.type, id: r.id });
    if (level !== "work" && level !== "review") return false;
  }
  return true;
}

/** A module's refusal, thrown by a composer as a `Response`, as the task's refusal. */
async function hookRefusal(e: unknown): Promise<TaskHookRefusal> {
  if (e instanceof LinkCollisionError) return new TaskHookRefusal("link_collision", e.message);
  // Entry links that would land where they cannot be seen, or disagree in a collision.
  if (e instanceof EntryLinkMergeRefusal) return new TaskHookRefusal("link_collision", `${ENTRY_LINK_DETAIL}${JSON.stringify({ code: e.code, ...e.detail })}`);
  if (e instanceof Response) {
    const text = await e.text().catch(() => "");
    if (e.status === 404) return new TaskHookRefusal("subject_not_found");
    if (e.status === 403) return new TaskHookRefusal("not_allowed");
    if (e.status === 400) return new TaskHookRefusal("evidence_refused", text);
    if (e.status === 409 && text === "Already merged") return new TaskHookRefusal("already_merged");
    return new TaskHookRefusal("record_changed", text || undefined);
  }
  throw e;
}

const evidenceSchema = z.object({
  facts: z.array(z.string()),
  cited: z.array(z.object({ entityId: z.string(), descriptionId: z.string() })),
});

const pairResultSchema = z
  .object({
    answer: z.enum(["merge", "apart", "unsure"]),
    survivorId: z.string().optional(),
    evidence: evidenceSchema.optional(),
    note: z.string().default(""),
  })
  .superRefine((r, issue) => {
    if (r.answer === "merge" && !r.survivorId) issue.addIssue({ code: "custom", message: "a merge names its survivor", path: ["survivorId"] });
    if (r.answer === "unsure" && r.note.trim() === "") issue.addIssue({ code: "custom", message: "say what would settle it", path: ["note"] });
  });

export type PairResult = z.infer<typeof pairResultSchema>;

async function readPair(db: DrizzleD1Database<any>, tenant: Tenant, ref: SubjectRef): Promise<SubjectFacts | null> {
  const recordType = recordTypeOfPair(ref.type);
  const ids = pairIds(ref.id);
  if (!recordType || !ids) return null;
  const rows = await readRecords(db, tenant, recordType, ids);
  return pairFacts(ref, recordType, rows.get(ids[0]), rows.get(ids[1]));
}

/**
 * Each record's code (else its name), by id, among people and places,
 * read in parts. A board asks for labels by subject id alone, which does
 * not say whether a pair is of people or of places, so both are read.
 */
async function recordCodes(db: DrizzleD1Database<any>, tenantId: string, ids: readonly string[]): Promise<Map<string, { code: string; name: string; shared: boolean }>> {
  const out = new Map<string, { code: string; name: string; shared: boolean }>();
  const all = [...new Set(ids)];
  // Only the records the workspace sees: its own and its federation's shared ones.
  const inScope = (table: typeof entities | typeof places) =>
    sql`(${table.tenantId} IS NULL OR ${table.tenantId} = ${tenantId}) AND ${table.federationId} = (SELECT federation_id FROM tenants WHERE id = ${tenantId})`;
  for (let i = 0; i < all.length; i += CHUNK) {
    const part = JSON.stringify(all.slice(i, i + CHUNK));
    for (const r of await db.select({ id: entities.id, code: entities.entityCode, name: entities.displayName, tenantId: entities.tenantId }).from(entities).where(and(sql`${entities.id} IN (SELECT value FROM json_each(${part}))`, inScope(entities))).all()) {
      out.set(r.id, { code: r.code ?? r.name, name: r.name, shared: r.tenantId === null });
    }
    for (const r of await db.select({ id: places.id, code: places.placeCode, name: places.label, tenantId: places.tenantId }).from(places).where(and(sql`${places.id} IN (SELECT value FROM json_each(${part}))`, inScope(places))).all()) {
      out.set(r.id, { code: r.code ?? r.name, name: r.name, shared: r.tenantId === null });
    }
  }
  return out;
}

export const duplicatePairKind: TaskKindContract<PairResult> = {
  kind: DUPLICATE_PAIR_KIND,
  labelKey: "work:kind.authorities.duplicate-pair",
  module: "authorities",
  requires: ["authorities"],
  subjectTypes: Object.values(PAIR_SUBJECT_TYPES),
  review: "first",
  oneOpenPerSubject: true,
  volunteers: true,
  releaseNote: "required",
  result: pairResultSchema as unknown as z.ZodType<PairResult>,

  mayFile(actor, facts, { db, tenant }) {
    return mayFileOn(actor, facts, db, tenant);
  },

  mayApply(actor, facts, result) {
    return result.answer === "merge" ? maySettle(actor, facts) : true;
  },

  readSubject(db, tenant, ref) {
    return readPair(db, tenant, ref);
  },

  async readSubjects(db, tenant, refs) {
    const out = new Map<string, SubjectFacts>();
    for (const recordType of ["entity", "place"] as const) {
      const mine = refs.filter((r) => r.type === PAIR_SUBJECT_TYPES[recordType]);
      if (mine.length === 0) continue;
      const rows = await readRecords(db, tenant, recordType, mine.flatMap((r) => pairIds(r.id) ?? []));
      for (const r of mine) {
        const p = pairIds(r.id);
        const f = p ? pairFacts(r, recordType, rows.get(p[0]), rows.get(p[1])) : null;
        if (f) out.set(r.id, f);
      }
    }
    return out;
  },

  startableSql(tenantId, ref) {
    const recordType = recordTypeOfPair(ref.type);
    const ids = pairIds(ref.id);
    if (!recordType || !ids) return sql`0`;
    return allUnmergedSql(recordType, tenantId, ids);
  },

  async checkResult(db, task: TaskRow, result) {
    const ids = pairIds(task.subjectId);
    const recordType = recordTypeOfPair(task.subjectType);
    if (!ids || !recordType) return ["the task's subject is not a pair"];
    if (result.answer !== "merge") return [];
    if (!result.survivorId || !ids.includes(result.survivorId)) return ["the survivor is not one of the pair"];
    if (recordType === "place") return [];
    const loserId = ids[0] === result.survivorId ? ids[1] : ids[0];
    const checked = await checkMergeEvidence(db, task.tenantId, loserId, result.survivorId, result.evidence ?? { facts: [], cited: [] });
    return checked.ok ? [] : [checked.error];
  },

  async onApply(db, ctx) {
    const result = ctx.result!;
    const recordType = recordTypeOfPair(ctx.task.subjectType)!;
    const [x, y] = pairIds(ctx.task.subjectId)!;
    const note = result.note.trim() === "" ? null : result.note.trim();
    if (result.answer === "unsure") return [];
    try {
      if (result.answer === "apart") {
        await requireGate(db, taskGate(ctx.actor), ctx.tenant, recordType, [x, y]);
        const keep = composeKeepBoth(db, { tenant: ctx.tenant, recordType, idA: x, idB: y, reason: note, userId: ctx.journal.userId, taskId: ctx.task.id, now: ctx.now });
        ctx.whenRefused(async (err) => ((await keep.diagnose(err)) ? new TaskHookRefusal("record_changed") : null));
        return keep.items;
      }
      const survivorId = result.survivorId!;
      const merge = await composePairMerge(db, {
        tenant: ctx.tenant,
        gate: taskGate(ctx.actor),
        recordType,
        survivorId,
        loserId: survivorId === x ? y : x,
        reason: note,
        evidence: result.evidence,
        now: ctx.now,
        journal: ctx.journal,
        filedAt: ctx.task.createdAt,
      });
      ctx.whenRefused(async (err) => {
        const conflict = await merge.diagnose(err);
        if (conflict === "ruled") return new TaskHookRefusal("already_ruled");
        if (conflict === "evidence_stale") return new TaskHookRefusal("evidence_refused", "evidence_stale");
        return conflict === "changed" ? new TaskHookRefusal("record_changed") : null;
      });
      return merge.items;
    } catch (e) {
      throw await hookRefusal(e);
    }
  },

  async labelSubjects(db, tenantId, keys) {
    const codes = await recordCodes(db, tenantId, keys.flatMap((k) => pairIds(k) ?? []));
    const out = new Map<string, SubjectLabel>();
    // A pair is labelled only when the workspace sees both records; any other is absent, as not found.
    for (const k of keys) {
      const p = pairIds(k);
      const x = p ? codes.get(p[0]) : undefined;
      const y = p ? codes.get(p[1]) : undefined;
      // A pair with a shared record is federation work, as `pairFacts` scopes it.
      if (x && y) out.set(k, { label: `${x.code} · ${y.code}`, federation: x.shared || y.shared });
    }
    return out;
  },

  card(facts, task) {
    return { titleKey: "work:kind.authorities.duplicate-pair", params: { label: facts.label }, href: `/tareas/${task.id}` };
  },
};

const splitResultSchema = z.object({
  reason: z.string(),
  nameA: z.string(),
  nameB: z.string(),
  choices: z.record(z.string(), z.enum(["original", "both", "new"])),
  linkIds: z.array(z.string()),
  entryLinkIds: z.array(z.string()).optional(),
  updatedAt: z.number().nullable().optional(),
});

export type SplitResult = z.infer<typeof splitResultSchema>;

async function readOne(db: DrizzleD1Database<any>, tenant: Tenant, ref: SubjectRef): Promise<SubjectFacts | null> {
  const recordType = recordTypeOf(ref.type);
  if (!recordType) return null;
  const row = (await readRecords(db, tenant, recordType, [ref.id])).get(ref.id);
  if (!row || row.mergedInto) return null;
  return {
    ref,
    scope: row.tenantId === null ? "federation" : "workspace",
    volumeDescriptionId: null,
    records: [{ type: recordType, id: row.id, access: "work" }],
    label: row.code ? `${row.code} · ${row.name}` : row.name,
  };
}

export const splitKind: TaskKindContract<SplitResult> = {
  kind: SPLIT_KIND,
  labelKey: "work:kind.authorities.split",
  module: "authorities",
  requires: ["authorities"],
  subjectTypes: ["entity", "place"],
  review: "first",
  oneOpenPerSubject: true,
  volunteers: true,
  releaseNote: "required",
  result: splitResultSchema,

  mayFile(actor, facts, { db, tenant }) {
    return mayFileOn(actor, facts, db, tenant);
  },

  mayApply(actor, facts) {
    return maySettle(actor, facts);
  },

  readSubject(db, tenant, ref) {
    return readOne(db, tenant, ref);
  },

  startableSql(tenantId, ref) {
    const recordType = recordTypeOf(ref.type);
    if (!recordType) return sql`0`;
    return allUnmergedSql(recordType, tenantId, [ref.id]);
  },

  async checkResult(db, task: TaskRow, result) {
    const recordType = recordTypeOf(task.subjectType);
    if (!recordType) return ["the task's subject is not a record"];
    const table = recordType === "entity" ? entities : places;
    const row = await db.select({ nameVariants: table.nameVariants }).from(table).where(eq(table.id, task.subjectId)).get();
    if (!row) return ["the record cannot be read"];
    const refusal = checkSplitInput(recordType, row.nameVariants, result as SplitInput);
    if (refusal) return [refusal.error];
    // Every link named must be the record's in the task's workspace, before anyone reviews it.
    return (await splitLinksKnown(db, task.tenantId, recordType, task.subjectId, result as SplitInput)) ? [] : ["unknown_links"];
  },

  async onApply(db, ctx) {
    const recordType = recordTypeOf(ctx.task.subjectType)!;
    let split: Awaited<ReturnType<typeof composeSplit>>;
    try {
      split = await composeSplit(db, {
        tenant: ctx.tenant,
        gate: taskGate(ctx.actor),
        recordType,
        sourceId: ctx.task.subjectId,
        input: { ...ctx.result!, force: false },
        now: ctx.now,
        journal: ctx.journal,
      });
    } catch (e) {
      throw await hookRefusal(e);
    }
    if (!split.ok && split.error === "no_code_prefix") throw new TaskHookRefusal("no_code_prefix");
    if (!split.ok) throw new TaskHookRefusal(split.error === "generic" ? "subject_not_found" : "record_changed", split.error);
    const done = split;
    ctx.whenRefused(async (err) => ((await done.diagnose(err)) ? new TaskHookRefusal("record_changed", "conflict") : null));
    return split.items;
  },

  async labelSubjects(db, tenantId, ids) {
    const codes = await recordCodes(db, tenantId, ids);
    const out = new Map<string, SubjectLabel>();
    for (const [id, r] of codes) out.set(id, { label: r.code === r.name ? r.name : `${r.code} · ${r.name}`, federation: r.shared });
    return out;
  },

  card(facts, task) {
    return { titleKey: "work:kind.authorities.split", params: { label: facts.label }, href: `/tareas/${task.id}` };
  },
};

/** Whether `kind` is one of this module's two kinds. */
export const isAuthorityRecordKind = (kind: string) => kind === DUPLICATE_PAIR_KIND || kind === SPLIT_KIND;

// @version v0.12.0
