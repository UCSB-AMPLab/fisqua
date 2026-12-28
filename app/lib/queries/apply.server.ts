/**
 * Applying a name-form ruling — the preview, and starting the run
 *
 * This module deals with what an administrator sees and starts from the
 * page of an approved name-form query: which records the ruling would
 * change, and the run that changes them. The run's own writes are in
 * `./apply-run.server.ts`.
 *
 * What a ruling covers is read as a change file reads it
 * (`./standing.ts`): the targets the ruling applies to, and for a ruling
 * given to a group, those of every query it still covers. Who may apply
 * one is an administrator of the query's area (`mayApplyRuling`).
 *
 * `targetOutcome` says what the ruling does to one target as it stands:
 *
 *   - `change`: the value and what it becomes (`nameFormResult` in
 *     `./passage.ts`, as for a change file);
 *   - `done`: the ruled form is there and no variant is left, which is
 *     no reason to leave it out;
 *   - `left`, with the reason: the record or the link is gone or merged
 *     (`gone`), neither the form nor a variant is in the value
 *     (`no_variant`), the record is shared by the federation and the
 *     person is no steward of it (`shared`), someone has an unsaved
 *     draft of it (`draft`; for a link, of its description), the
 *     variants cannot be replaced safely, since one takes part of the
 *     approved form or a second application would change the text again
 *     (`overlap`), or the text would be longer than the record's form or
 *     a row of the database accepts (`too_long`; `recordOutcomes`).
 *
 * `previewRuling` reads every target, `PAGE` at a time, and gives the
 * full counts, the first `SHOWN` of each kind, and what the form sends
 * back: a digest of the target list (`cover`) and, for each target the
 * ruling would change, a digest of the value and the version of its
 * record (`seen`), so that a record edited in any field since is left out
 * whole. `previewRowsAt` gives the rows of a later page of the same
 * preview, as they stand when they are asked for. A field the person was
 * told had changed since comes back as `SEEN_CHANGED`: the run lists it
 * and does not change it. A group's ruling can cover ten thousand
 * targets; `PAGE` keeps the reads well under D1's queries per invocation
 * and the values of one page at a time in memory. `anythingToChange`
 * stops at the first target the ruling would change.
 *
 * `startRulingRun` starts the run. It refuses when the person may not
 * apply the ruling, when the ruling no longer covers the same targets
 * (`preview_stale`), when there is nothing to change, and when another
 * run of the ruling has not finished (`running`), which the INSERT
 * itself checks, so two people who press Apply together start one run.
 * The plan, that is the targets and the digests of what was read, is
 * kept in the staging store before the run exists, so no run is without
 * one. It holds no text of a record. Whether the person is a steward is
 * decided here and kept in the plan.
 *
 * @version v0.12.0
 */
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import type { Tenant, User } from "../../context";
import { queryTasks, stewardshipRuns, tasks } from "../../db/schema";
import { nameFormTargets, targetKey, type NameFormRuling, type QueryTarget } from "../decisions/queries/schemas";
import { isFederationSteward } from "../federation.server";
import { mayRevertRun, rulingRunActiveSql } from "../import/ruling-runs.server";
import { stagingKey, type StagingStore } from "../import/staging.server";
import { updateDescriptionSchema } from "../validation/description";
import { updateEntitySchema } from "../validation/entity";
import { descriptionEntitySchema } from "../validation/junctions";
import { updatePlaceSchema } from "../validation/place";
import { nameFormResult, SEEN_CHANGED } from "./passage";
import { readStoredRuling, ruledWithOthers, standingProblem, type StoredQueryTask } from "./standing";
import { fieldKey, fieldLabelKey, readTargets, type TargetRead } from "./targets.server";

type Db = DrizzleD1Database<any>;

/** Targets read at a time. */
export const PAGE = 500;
/** At most this many targets of each kind are listed in a preview. */
export const SHOWN = 50;
/** At most this many task ids are bound in one read. */
const TASK_CHUNK = 90;

/** What the ruling writes, and the targets it covers, without the values read when the query was filed. */
export interface RulingCover {
  form: string;
  variants: string[];
  targets: QueryTarget[];
}

export type LeftReason = "gone" | "no_variant" | "shared" | "draft" | "too_long" | "overlap" | "changed_since";
export type TargetOutcome = { is: "change"; before: string; after: string } | { is: "done" } | { is: "left"; reason: LeftReason };

/** Whether the person may apply a ruling of a task of this kind: an administrator of its area. */
export const mayApplyRuling = (user: User, tenant: Tenant, taskKind: string): boolean => mayRevertRun(user, tenant, taskKind);

async function readTaskRows(db: Db, tenantId: string, ids: readonly string[]): Promise<StoredQueryTask[]> {
  const out: StoredQueryTask[] = [];
  for (let i = 0; i < ids.length; i += TASK_CHUNK) {
    out.push(
      ...(await db
        .select({
          id: tasks.id,
          tenantId: tasks.tenantId,
          taskKind: tasks.kind,
          state: tasks.state,
          reviewOutcome: tasks.reviewOutcome,
          result: tasks.result,
          queryKind: queryTasks.queryKind,
          payload: queryTasks.payload,
          ruledWith: queryTasks.ruledWith,
        })
        .from(tasks)
        .leftJoin(queryTasks, eq(queryTasks.taskId, tasks.id))
        .where(and(eq(tasks.tenantId, tenantId), inArray(tasks.id, ids.slice(i, i + TASK_CHUNK))))
        .all()),
    );
  }
  return out;
}

/** What the approved name-form ruling of a task covers; null when the task has none that can be carried out. */
export async function readRulingCover(db: Db, tenantId: string, taskId: string): Promise<RulingCover | null> {
  const [task] = await readTaskRows(db, tenantId, [taskId]);
  if (!task || task.queryKind !== "name-form") return null;
  const read = readStoredRuling(task, await readTaskRows(db, tenantId, ruledWithOthers(task)));
  if (standingProblem(taskId, read) !== null) return null;
  const ruling = read.rulingPayload as NameFormRuling;
  return { form: ruling.form, variants: ruling.variants, targets: nameFormTargets(read.payload!, ruling) };
}

/** A name longer than this is not applied to the records. */
export const NAME_MAX = 500;

/** Whether the approved form or one of the variants is longer than `NAME_MAX` characters: asked before any text is read. */
export const isNameTooLong = (cover: Pick<RulingCover, "form" | "variants">): boolean => [cover.form, ...cover.variants].some((n) => [...n].length > NAME_MAX);

/** Whether the record's own form accepts the text in this field. */
function accepts(target: QueryTarget, after: string): boolean {
  const key = fieldKey(target)!;
  // The forms take the variants as a list, whose items have no length of their own.
  if (key === "nameVariants") return true;
  if (target.recordType === "entity-link") return descriptionEntitySchema.shape.nameAsRecorded.safeParse(after).success;
  const shape: Record<string, { safeParse: (v: unknown) => { success: boolean } }> = (
    target.recordType === "description" ? updateDescriptionSchema : target.recordType === "entity" ? updateEntitySchema : updatePlaceSchema
  ).shape;
  return shape[key]?.safeParse(after).success ?? true;
}

/** What the ruling does to one target as it was read (module header). */
export function targetOutcome(
  target: QueryTarget,
  read: TargetRead,
  ruling: Pick<RulingCover, "form" | "variants">,
  who: { steward: boolean; drafted: ReadonlySet<string> },
): TargetOutcome {
  if (!read.ok) return { is: "left", reason: "gone" };
  const { value: after, holds, settled, tooLong } = nameFormResult(target.field, read.value, ruling);
  if (settled && !tooLong && after === read.value) return holds ? { is: "done" } : { is: "left", reason: "no_variant" };
  if (read.shared && !who.steward) return { is: "left", reason: "shared" };
  if (!settled) return { is: "left", reason: "overlap" };
  if (who.drafted.has(draftKey(read))) return { is: "left", reason: "draft" };
  if (tooLong || !accepts(target, after)) return { is: "left", reason: "too_long" };
  return { is: "change", before: read.value, after };
}

const draftKey = (read: Extract<TargetRead, { ok: true }>) =>
  read.descriptionId !== null ? `description ${read.descriptionId}` : `${read.record.type} ${read.record.id}`;

/**
 * The records among those read that someone has an unsaved draft of, as
 * `targetOutcome` asks for them. A record the federation shares is asked
 * about in every workspace: the ids were read in the person's own scope,
 * and only that there is a draft is told.
 */
export async function readDrafted(db: Db, reads: readonly TargetRead[]): Promise<Set<string>> {
  const keys = [...new Set(reads.flatMap((r) => (r.ok ? [draftKey(r)] : [])))];
  if (keys.length === 0) return new Set();
  return new Set((await db.all<{ key: string }>(draftedSql(keys))).map((r) => r.key));
}

/** The keys, each a record's type and id with a space between, of the records someone has an unsaved draft of. */
export const draftedSql = (keys: readonly string[]) => sql`
    SELECT wanted.value AS key FROM json_each(${JSON.stringify(keys)}) wanted
    WHERE EXISTS (
      SELECT 1 FROM drafts d
      WHERE d.record_id = substr(wanted.value, instr(wanted.value, ' ') + 1)
        AND d.record_type = substr(wanted.value, 1, instr(wanted.value, ' ') - 1)
    )`;

/** The digest of a text, short enough to send one for every target. */
export async function digest(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...bytes.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The digest of a target as read: its value and the version of its record, and for a link what it joins. */
export const seenDigest = async (read: TargetRead): Promise<string> =>
  read.ok ? digest(JSON.stringify([read.value, read.version, read.record.id, read.descriptionId, read.entityId])) : "";

const coverDigest = (cover: RulingCover) => digest(JSON.stringify([cover.form, cover.variants, cover.targets.map(targetKey)]));

/** The record a target is of: several fields of one record are written together. */
export const recordKeyOf = (t: QueryTarget): string =>
  t.recordType === "entity-link" ? JSON.stringify([t.recordType, t.referenceCode, t.entityCode, t.role]) : JSON.stringify([t.recordType, t.id]);

/** D1's limit on a row, with room for the row's other columns and for the frame of the journal's entry. */
export const ROW_BYTES = 2_000_000 - 100_000;
/** The bytes a text takes. */
export const bytes = (text: string) => new TextEncoder().encode(text).length;

/**
 * What the ruling does to the targets of one record, as they were read
 * together: `targetOutcome` for each, and when the texts to be changed
 * would not fit in the record's row, or in its journal row, which holds
 * every one of them before and after, or for a link its whole row, none
 * of them is changed.
 */
export function recordOutcomes(targets: readonly QueryTarget[], reads: readonly TargetRead[], ruling: Pick<RulingCover, "form" | "variants">, who: Parameters<typeof targetOutcome>[3]): TargetOutcome[] {
  const out = targets.map((t, i) => targetOutcome(t, reads[i], ruling, who));
  let row = 0;
  let journal = 0;
  for (const [i, o] of out.entries()) {
    const read = reads[i];
    if (o.is !== "change" || !read.ok) continue;
    row = (row || read.rowBytes) + bytes(o.after) - bytes(o.before);
    journal += (read.journalBytes ?? 0) + bytes(JSON.stringify(o.before)) + bytes(JSON.stringify(o.after));
  }
  return row <= ROW_BYTES && journal <= ROW_BYTES ? out : out.map((o) => (o.is === "change" ? { is: "left", reason: "too_long" } : o));
}

/** The places of the targets of each record, by the record's first one. */
export function placesByRecord(targets: readonly QueryTarget[]): number[][] {
  const groups = new Map<string, number[]>();
  for (const [i, t] of targets.entries()) {
    const key = recordKeyOf(t);
    const group = groups.get(key);
    if (group) group.push(i);
    else groups.set(key, [i]);
  }
  return [...groups.values()];
}

/**
 * Every target with its outcome and its place, record by record, about
 * `PAGE` at a time. All the targets of a record are read together, so a
 * preview never holds two versions of it.
 */
async function* outcomes(db: Db, tenant: Tenant, cover: RulingCover, steward: boolean): AsyncGenerator<Outcome[]> {
  const records = placesByRecord(cover.targets);
  while (records.length > 0) {
    const groups: number[][] = [];
    for (let n = 0; records.length > 0 && (n === 0 || n + records[0].length <= PAGE); ) {
      n += records[0].length;
      groups.push(records.shift()!);
    }
    const places = groups.flat();
    const reads = await readTargets(db, tenant, places.map((i) => cover.targets[i]));
    const drafted = await readDrafted(db, reads);
    let from = 0;
    yield groups.flatMap((group) => {
      const own = reads.slice(from, (from += group.length));
      const targets = group.map((i) => cover.targets[i]);
      return recordOutcomes(targets, own, cover, { steward, drafted }).map((outcome, n) => ({ at: group[n], target: targets[n], read: own[n], outcome }));
    });
  }
}

/** Whether the ruling would still change a record. */
export async function anythingToChange(db: Db, tenant: Tenant, user: User, cover: RulingCover): Promise<boolean> {
  const steward = await isFederationSteward(db, user, tenant);
  for await (const page of outcomes(db, tenant, cover, steward)) if (page.some((p) => p.outcome.is === "change")) return true;
  return false;
}

/** What a target is in a preview, in one letter: to be changed, already in the form, or left out. */
export type OutcomeCode = "c" | "d" | "l";
const CODE = { change: "c", done: "d", left: "l" } as const;

/** A target as a preview lists it. */
export interface PreviewRow {
  /** Its place among the ruling's targets. */
  at: number;
  is: OutcomeCode;
  recordType: QueryTarget["recordType"];
  recordId: string | null;
  referenceCode: string;
  entityCode: string | null;
  labelKey: string;
  before: string | null;
  after: string | null;
  reason: LeftReason | null;
  /** As in `RulingPreview.seen`. */
  seen: string;
}

export interface RulingPreview {
  form: string;
  /** How many records would be changed, and how many fields of theirs. */
  records: number;
  change: { total: number; rows: PreviewRow[] };
  done: { total: number; rows: PreviewRow[] };
  left: { total: number; rows: PreviewRow[] };
  cover: string;
  /** For each target, in order, its `OutcomeCode`. */
  is: string;
  /** For each target, in order, the digest of what was read (`seenDigest`), or empty when it is not to be changed. */
  seen: string[];
  /** For each target, in order, the number of its record among those of the ruling. */
  of: number[];
}

type Outcome = { at: number; target: QueryTarget; read: TargetRead; outcome: TargetOutcome };

async function previewRow({ at, target, read, outcome }: Outcome): Promise<PreviewRow> {
  return {
    at,
    is: CODE[outcome.is],
    recordType: target.recordType,
    recordId: read.ok ? (read.descriptionId ?? read.record.id) : null,
    referenceCode: target.referenceCode,
    entityCode: target.recordType === "entity-link" ? target.entityCode : null,
    labelKey: fieldLabelKey(target),
    before: outcome.is === "change" ? outcome.before : null,
    after: outcome.is === "change" ? outcome.after : null,
    reason: outcome.is === "left" ? outcome.reason : null,
    seen: outcome.is === "change" ? await seenDigest(read) : "",
  };
}

/** What applying the ruling would do now (module header). */
export async function previewRuling(db: Db, tenant: Tenant, user: User, cover: RulingCover): Promise<RulingPreview> {
  if (isNameTooLong(cover)) throw new Error(`a name of the ruling is longer than ${NAME_MAX} characters`);
  const steward = await isFederationSteward(db, user, tenant);
  const lists = { change: { total: 0, rows: [] as PreviewRow[] }, done: { total: 0, rows: [] as PreviewRow[] }, left: { total: 0, rows: [] as PreviewRow[] } };
  const records = new Set<string>();
  const seen: string[] = cover.targets.map(() => "");
  const is: OutcomeCode[] = cover.targets.map(() => "l");
  // The records are not read in the order of the targets, which is the order of the lists.
  const cut = (rows: PreviewRow[]) => rows.sort((a, b) => a.at - b.at).splice(SHOWN);
  for await (const page of outcomes(db, tenant, cover, steward)) {
    for (const o of page) {
      const list = lists[o.outcome.is];
      const row = await previewRow(o);
      list.total += 1;
      if (o.outcome.is === "change") records.add(recordKeyOf(o.target));
      seen[row.at] = row.seen;
      is[row.at] = row.is;
      list.rows.push(row);
      if (list.rows.length >= 2 * SHOWN) cut(list.rows);
    }
  }
  for (const list of Object.values(lists)) cut(list.rows);
  const of: number[] = [];
  for (const [n, places] of placesByRecord(cover.targets).entries()) for (const at of places) of[at] = n;
  return { form: cover.form, records: records.size, ...lists, cover: await coverDigest(cover), is: is.join(""), seen, of };
}

/**
 * The rows of a preview at the places `at`, `SHOWN` at most, as they
 * stand now; null when `digestShown` is not the digest of the targets the
 * ruling covers.
 */
export async function previewRowsAt(db: Db, tenant: Tenant, user: User, cover: RulingCover, digestShown: string, at: readonly number[]): Promise<PreviewRow[] | null> {
  if (digestShown !== (await coverDigest(cover))) return null;
  const places = [...new Set(at)].filter((i) => Number.isInteger(i) && i >= 0 && i < cover.targets.length).slice(0, SHOWN);
  const steward = await isFederationSteward(db, user, tenant);
  // The other fields of the same records count too: they are changed together.
  const records = new Set(places.map((i) => recordKeyOf(cover.targets[i])));
  const read = [...cover.targets.keys()].filter((i) => records.has(recordKeyOf(cover.targets[i])));
  const rows = new Map<number, PreviewRow>();
  for await (const page of outcomes(db, tenant, { ...cover, targets: read.map((i) => cover.targets[i]) }, steward)) {
    for (const o of page) if (places.includes(read[o.at])) rows.set(read[o.at], await previewRow({ ...o, at: read[o.at] }));
  }
  return places.map((i) => rows.get(i)!);
}

/** A target of a run's plan: what names it, and the digest of what the preview read (`seenDigest`), or `SEEN_CHANGED`. */
export interface PlannedTarget {
  target: QueryTarget;
  seen: string;
}

/** What a run was asked to do, as the staging store keeps it. */
export interface RulingPlan {
  form: string;
  variants: string[];
  /** Whether the person who pressed Apply is a steward of the federation. */
  steward: boolean;
  targets: PlannedTarget[];
}

export type StartRefusal = "not_allowed" | "no_ruling" | "name_too_long" | "preview_stale" | "nothing_to_change" | "running";

/** Start the run that applies the ruling of task `taskId`, for the values the preview showed (module header). */
export async function startRulingRun(
  db: Db,
  store: StagingStore,
  p: { tenant: Tenant; user: User; taskId: string; taskKind: string; cover: string; seen: unknown; now?: number },
): Promise<{ ok: true; runId: string } | { ok: false; reason: StartRefusal }> {
  if (!mayApplyRuling(p.user, p.tenant, p.taskKind)) return { ok: false, reason: "not_allowed" };
  const cover = await readRulingCover(db, p.tenant.id, p.taskId);
  if (!cover) return { ok: false, reason: "no_ruling" };
  if (isNameTooLong(cover)) return { ok: false, reason: "name_too_long" };
  const seen = p.seen;
  if (p.cover !== (await coverDigest(cover)) || !Array.isArray(seen) || seen.length !== cover.targets.length) return { ok: false, reason: "preview_stale" };
  const targets = cover.targets.flatMap((t, i): PlannedTarget[] =>
    typeof seen[i] === "string" && seen[i] !== "" ? [{ target: { ...t, currentValue: "", priorValue: undefined, passage: undefined }, seen: seen[i] }] : [],
  );
  if (targets.every((t) => t.seen === SEEN_CHANGED)) return { ok: false, reason: "nothing_to_change" };

  const runId = crypto.randomUUID();
  const planKey = stagingKey.bulkPlan(p.tenant.id, runId);
  const plan: RulingPlan = { form: cover.form, variants: cover.variants, steward: await isFederationSteward(db, p.user, p.tenant), targets };
  await store.put(planKey, JSON.stringify(plan), { contentType: "application/json; charset=utf-8" });

  // One statement: the run is written only while no other run of the ruling is pending or running.
  const minted = await db
    .insert(stewardshipRuns)
    .select(
      sql`SELECT ${sql.join(
        runColumns({
          id: runId,
          tenant_id: p.tenant.id,
          kind: "bulk",
          message: cover.form,
          user_id: p.user.id,
          status: "pending",
          source_artifact: planKey,
          steps_completed: 0,
          total_steps: 0,
          created_at: p.now ?? Date.now(),
          task_id: p.taskId,
        }),
        sql`, `,
      )} WHERE NOT ${rulingRunActiveSql(sql`${p.taskId}`)}`,
    )
    .returning({ id: stewardshipRuns.id });
  if (minted.length === 0) {
    await store.delete(planKey);
    return { ok: false, reason: "running" };
  }
  return { ok: true, runId };
}

/** A value for every column of a run, in the table's order; NULL for those not given. */
function runColumns(values: Record<string, string | number>) {
  return Object.values(getTableColumns(stewardshipRuns)).map((c) => sql`${values[c.name] ?? null}`);
}

// @version v0.12.0
