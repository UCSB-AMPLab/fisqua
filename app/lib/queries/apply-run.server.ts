/**
 * Applying a name-form ruling — the run's writes, and undoing them
 *
 * This module deals with the step bodies of the run that applies an
 * approved name-form ruling (`app/workflows/bulk-apply.ts`), and with
 * those the import revert uses to revert such a run
 * (`../import/revert.server.ts`). The preview and the start of the run
 * are in `./apply.server.ts`.
 *
 * Applying. `loadBulkRun` reads the run and its plan and marks the run
 * running. `applyBatch` takes `BATCH` records of the plan at a time: it
 * reads each target as it stands, leaves out those that can no longer be
 * changed, and writes the rest in one batch.
 *
 *   - A value is written only when it and the version of its record are
 *     those the preview read (their digest is the plan's). A record
 *     changed since, in any field, is left out whole as `changed_since`,
 *     and so is one the plan has in two versions.
 *     Everything the preview checks is checked again.
 *   - The batch opens with guards: the run is running, nobody has an
 *     unsaved draft of its records, and every record is at the version
 *     read, or, for a link, which has no version, still joins the
 *     description and the person read in the same role and holds the name
 *     read. A write in between stops the whole batch, and the records
 *     are read again, up to `TRIES` times; the one that moved is then
 *     left out.
 *   - A record is written as a person's save on its page would write it:
 *     the fields, `updated_by`, the next version and one journal row in
 *     the same batch, and for a link the `unlink` and `link` pair on its
 *     description. The journal row carries the run, the person who
 *     pressed Apply, and the ruling's task in `cited_task_id`. The search
 *     tables are kept by their triggers.
 *   - A step that Cloudflare runs again finds the journal rows the run
 *     already wrote, counts those records as changed and writes nothing
 *     on them.
 *   - An error is final. Every batch, and the write that ends the run,
 *     holds only while the run is running in the Workflow that took it up
 *     (`goesOnSql`), so a Workflow restarted after its run ended in error
 *     changes nothing. The person reverts the run, or applies the ruling
 *     again.
 *
 * `finishBulkRun` writes the report, which lists every target left out
 * by its codes, field and reason, and marks the run complete.
 *
 * Reverting. A run that applied a ruling changes one or more text fields
 * of a record and never creates or deletes one, so it is reverted by
 * value, not by version: `restoreValues` reads `BATCH` of its journal
 * rows at a time, in the order of their ids, and restores the earlier
 * value of each field that still holds the value the run wrote. A field
 * that already has its earlier value is counted apart. A field edited
 * since, or a link that has moved, is kept and listed, even when others of the record are
 * restored; and so are the fields whose earlier text no longer fits in
 * the record's row (`no_room`); a field another edit left alone is restored though the
 * record's version has moved. A shared entity or place is restored only
 * when the person reverting is a steward of the federation. The same
 * body reverts the revert, whose journal rows have the same form.
 *
 * @version v0.12.0
 */
import type { BatchItem } from "drizzle-orm/batch";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, eq, gt, inArray, or, sql, type SQL } from "drizzle-orm";
import { changelog, descriptionEntities, descriptions, entities, places, stewardshipRuns, tenants } from "../../db/schema";
import { authorityScope } from "../authority-ownership.server";
import { composeAuthorityUpdate, composeRecordUnchangedGuard } from "../authority-update.server";
import { composeBatchGuard, isBatchGuardError } from "../batch-guard.server";
import { descriptionsAsReadGuard } from "../description-versions.server";
import { goesOnSql } from "../import/ruling-runs.server";
import { stagingKey, type StagingStore } from "../import/staging.server";
import { composeLinkNameChange } from "../link-writes.server";
import { nextVersion } from "../record-version.server";
import { composeJournalEntry, computeDiff } from "../stewardship.server";
import { bytes, draftedSql, placesByRecord, readDrafted, recordKeyOf, recordOutcomes, ROW_BYTES, seenDigest, type LeftReason, type PlannedTarget, type RulingPlan } from "./apply.server";
import type { QueryTarget } from "../decisions/queries/schemas";
import { fieldKey, readTargets, textBytes } from "./targets.server";

type Db = DrizzleD1Database<any>;

/** Records written, or journal rows reverted, in one step. */
export const BATCH = 50;
/** How many times a batch stopped by a write in between is read and written again. */
const TRIES = 3;

export class BulkRunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BulkRunError";
  }
}

/** What every step needs. The plan stays in the staging store: a group's can be larger than a step may return. */
export interface BulkRunConfig {
  runId: string;
  /** The Workflow that took the run up; no other goes on with it. */
  instanceId: string;
  tenantId: string;
  federationId: string;
  userId: string;
  taskId: string;
  planKey: string;
  steps: number;
}

/** A target left out, as the report lists it: its codes and field, never its text. */
export interface LeftTarget {
  recordType: string;
  referenceCode: string;
  entityCode?: string;
  field: string;
  reason: LeftReason;
}

export interface BulkCounts {
  /** Records changed. */
  changed: number;
  /** Fields already in the ruled form when the run reached them. */
  done: number;
  /** Fields left out. */
  left: number;
}

/** Text fields of one record to write, by the key the row is read by. */
interface RecordWrite {
  type: "description" | "entity" | "place" | "entity-link";
  id: string;
  /** The version read; null for a link. */
  version: number | null;
  /** What a link joins, as read. */
  on?: { descriptionId: string; entityId: string; role: string };
  before: Record<string, string>;
  after: Record<string, string>;
}

interface WriteJournal {
  runId: string;
  userId: string;
  citedTaskId: string;
}

/** The guards and writes of the records of one batch, the guards first. */
function composeRecordWrites(db: Db, scope: { tenantId: string; federationId: string }, writes: readonly RecordWrite[], journal: WriteJournal): BatchItem<"sqlite">[] {
  const now = Date.now();
  const guards: BatchItem<"sqlite">[] = [];
  const items: BatchItem<"sqlite">[] = [];
  const read = writes.flatMap((w) => (w.type === "description" ? [{ id: w.id, version: w.version! }] : []));
  if (read.length > 0) guards.push(descriptionsAsReadGuard(db, scope.tenantId, read));
  for (const w of writes) {
    if (w.type === "entity-link") {
      items.push(...composeLinkNameChange(db, { linkId: w.id, on: w.on!, read: w.before.nameAsRecorded, name: w.after.nameAsRecorded, journal: { ...journal, now } }));
      continue;
    }
    const version = nextVersion(w.version!, now);
    if (w.type === "description") {
      items.push(
        db
          .update(descriptions)
          .set({ ...w.after, updatedBy: journal.userId, updatedAt: version })
          .where(and(eq(descriptions.tenantId, scope.tenantId), eq(descriptions.id, w.id), eq(descriptions.updatedAt, w.version!))),
        composeJournalEntry(db, { ...journal, recordId: w.id, recordType: "description", kind: "update", diff: computeDiff(w.before, w.after)!, now: version }),
      );
      continue;
    }
    guards.push(composeRecordUnchangedGuard(db, w.type, w.id, w.version!));
    items.push(...composeAuthorityUpdate(db, { ...scope, recordType: w.type, id: w.id, readUpdatedAt: w.version!, before: w.before, fields: w.after, journal: { ...journal, now: version } }));
  }
  return [...guards, ...items];
}

const send = (db: Db, items: BatchItem<"sqlite">[]) => db.batch(items as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);

const NOT_RUNNING = "bulk_run_not_running";
/** The guard of every batch of an application: the run is running, in this Workflow. */
const composeRunning = (db: Db, config: BulkRunConfig) => composeBatchGuard(db, goesOnSql(config.runId, config.instanceId), NOT_RUNNING);
const hasEnded = (runId: string) => new BulkRunError(`run ${runId} has already ended, or another Workflow has it`);

/** The guard that nobody has an unsaved draft of the records about to be written; for a link, of its description. */
const composeNoDrafts = (db: Db, writes: readonly RecordWrite[]) =>
  composeBatchGuard(db, sql`NOT EXISTS (${draftedSql([...new Set(writes.map((w) => (w.on ? `description ${w.on.descriptionId}` : `${w.type} ${w.id}`)))])})`, "bulk_run_draft");

/** The federation of a workspace. */
async function federationOf(db: Db, tenantId: string): Promise<string> {
  const row = await db.select({ federationId: tenants.federationId }).from(tenants).where(eq(tenants.id, tenantId)).get();
  if (!row) throw new BulkRunError(`workspace ${tenantId} not found`);
  return row.federationId;
}

async function readPlan(store: StagingStore, key: string): Promise<RulingPlan> {
  const bytes = await store.getBytes(key);
  if (!bytes) throw new BulkRunError("the run's list of records is missing from the staging store");
  return JSON.parse(new TextDecoder().decode(bytes)) as RulingPlan;
}

/** The plan's targets by record, in the plan's order. */
const byRecord = (plan: RulingPlan): PlannedTarget[][] => placesByRecord(plan.targets.map((t) => t.target)).map((group) => group.map((i) => plan.targets[i]));

/** Read a bulk run and its plan and mark the run running (module header). */
export async function loadBulkRun(db: Db, store: StagingStore, p: { runId: string; workflowInstanceId: string }): Promise<BulkRunConfig> {
  const run = await db.select().from(stewardshipRuns).where(eq(stewardshipRuns.id, p.runId)).get();
  if (!run) throw new BulkRunError(`run ${p.runId} not found`);
  if (run.kind !== "bulk" || !run.taskId || !run.sourceArtifact) throw new BulkRunError(`run ${p.runId} does not apply a ruling`);
  const steps = Math.ceil(byRecord(await readPlan(store, run.sourceArtifact)).length / BATCH);
  const started = await db
    .update(stewardshipRuns)
    .set({ status: "running", startedAt: run.startedAt ?? Date.now(), workflowInstanceId: p.workflowInstanceId, totalSteps: steps, lastHeartbeatAt: Date.now() })
    .where(
      and(
        eq(stewardshipRuns.id, run.id),
        or(eq(stewardshipRuns.status, "pending"), and(eq(stewardshipRuns.status, "running"), eq(stewardshipRuns.workflowInstanceId, p.workflowInstanceId))),
      ),
    )
    .returning({ id: stewardshipRuns.id });
  if (started.length === 0) throw hasEnded(run.id);
  return { runId: run.id, instanceId: p.workflowInstanceId, tenantId: run.tenantId, federationId: await federationOf(db, run.tenantId), userId: run.userId, taskId: run.taskId, planKey: run.sourceArtifact, steps };
}

/**
 * The records among those of `targets` that the run has already written,
 * by `recordKeyOf`. They are found by what the target names, not by what
 * was read of it, so a record merged since, or a link whose role changed,
 * is still counted as changed when a step is run again.
 */
async function alreadyWritten(db: Db, runId: string, targets: readonly QueryTarget[]): Promise<Set<string>> {
  const ids = targets.flatMap((t) => (t.recordType === "entity-link" ? [] : [t.id]));
  const codes = targets.flatMap((t) => (t.recordType === "entity-link" ? [t.referenceCode] : []));
  const out = new Set<string>();
  if (ids.length > 0) {
    const rows = await db.all<{ type: string; id: string }>(sql`
      SELECT record_type AS type, record_id AS id FROM changelog
      WHERE run_id = ${runId} AND kind = 'update' AND record_id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`);
    for (const r of rows) out.add(JSON.stringify([r.type, r.id]));
  }
  if (codes.length > 0) {
    const rows = await db.all<{ code: string; entity: string; role: string }>(sql`
      SELECT d.reference_code AS code, e.entity_code AS entity, json_extract(c.diff, '$.role') AS role
      FROM changelog c JOIN descriptions d ON d.id = c.record_id JOIN entities e ON e.id = json_extract(c.diff, '$.entityId')
      WHERE c.run_id = ${runId} AND c.kind = 'link' AND d.reference_code IN (SELECT value FROM json_each(${JSON.stringify(codes)}))`);
    for (const r of rows) out.add(JSON.stringify(["entity-link", r.code, r.entity, r.role]));
  }
  return out;
}

/** Apply the ruling to the records of step `index` (module header). */
export async function applyBatch(db: Db, store: StagingStore, config: BulkRunConfig, index: number): Promise<BulkCounts & { leftOut: LeftTarget[] }> {
  const plan = await readPlan(store, config.planKey);
  const groups = byRecord(plan).slice(index * BATCH, (index + 1) * BATCH);
  const planned = groups.flat();
  const scope = { id: config.tenantId, federationId: config.federationId };
  for (let attempt = 1; ; attempt++) {
    const reads = await readTargets(db, scope, planned.map((p) => p.target));
    const drafted = await readDrafted(db, reads);
    const written = await alreadyWritten(db, config.runId, planned.map((p) => p.target));
    const counts: BulkCounts & { leftOut: LeftTarget[] } = { changed: 0, done: 0, left: 0, leftOut: [] };
    const writes: RecordWrite[] = [];
    let at = 0;
    for (const group of groups) {
      const own = reads.slice(at, (at += group.length));
      const first = own.find((r) => r.ok);
      // A record is written whole or not at all, so nothing of it was left out.
      if (written.has(recordKeyOf(group[0].target))) {
        counts.changed += 1;
        continue;
      }
      const outcomes = recordOutcomes(group.map((g) => g.target), own, plan, { steward: plan.steward, drafted });
      const digests = await Promise.all(own.map(seenDigest));
      const stale = own.some((r, i) => r.ok && digests[i] !== group[i].seen);
      const before: Record<string, string> = {};
      const after: Record<string, string> = {};
      for (const [i, { target }] of group.entries()) {
        const outcome = outcomes[i];
        if (outcome.is === "done") counts.done += 1;
        else if (outcome.is === "change" && !stale) {
          const key = fieldKey(target)!;
          before[key] = outcome.before;
          after[key] = outcome.after;
        } else {
          counts.left += 1;
          counts.leftOut.push({
            recordType: target.recordType,
            referenceCode: target.referenceCode,
            ...(target.recordType === "entity-link" ? { entityCode: target.entityCode } : {}),
            field: target.field,
            reason: outcome.is === "left" && (!stale || outcome.reason === "gone") ? outcome.reason : "changed_since",
          });
        }
      }
      if (first?.ok && Object.keys(after).length > 0) {
        const [{ target }] = group;
        writes.push({
          type: first.record.type,
          id: first.record.id,
          version: first.version,
          ...(target.recordType === "entity-link" ? { on: { descriptionId: first.descriptionId!, entityId: first.entityId!, role: target.role } } : {}),
          before,
          after,
        });
        counts.changed += 1;
      }
    }
    if (writes.length === 0) return counts;
    try {
      const items = composeRecordWrites(db, config, writes, { runId: config.runId, userId: config.userId, citedTaskId: config.taskId });
      await send(db, [composeRunning(db, config), composeNoDrafts(db, writes), ...items]);
      return counts;
    } catch (err) {
      if (isBatchGuardError(err, NOT_RUNNING)) throw hasEnded(config.runId);
      if (attempt >= TRIES) throw err;
    }
  }
}

/** Write the run's report and mark it complete, while it is running. Repeated once it is complete, it does nothing. */
export async function finishBulkRun(db: Db, store: StagingStore, config: BulkRunConfig, counts: BulkCounts, leftOut: readonly LeftTarget[]): Promise<void> {
  const run = await db.select({ status: stewardshipRuns.status }).from(stewardshipRuns).where(eq(stewardshipRuns.id, config.runId)).get();
  if (run?.status === "complete") return;
  const reportKey = stagingKey.bulkReport(config.tenantId, config.runId);
  const report = { kind: "bulk" as const, runId: config.runId, taskId: config.taskId, generatedAt: Date.now(), counts, leftOut };
  await store.put(reportKey, JSON.stringify(report, null, 2), { contentType: "application/json; charset=utf-8" });
  const finished = await db
    .update(stewardshipRuns)
    .set({ status: "complete", completedAt: Date.now(), recordCounts: JSON.stringify(counts), reportArtifact: reportKey, currentStep: "finalize", currentStepCompletedAt: Date.now(), lastHeartbeatAt: Date.now() })
    .where(and(eq(stewardshipRuns.id, config.runId), goesOnSql(config.runId, config.instanceId)))
    .returning({ id: stewardshipRuns.id });
  if (finished.length === 0) throw hasEnded(config.runId);
}

// ---------------------------------------------------------------------------
// Reverting
// ---------------------------------------------------------------------------

/** A record or field a revert kept, as its report lists it. */
export interface KeptRecord {
  recordType: string;
  referenceCode: string | null;
  entityCode?: string | null;
  field: string;
  reason: "edited" | "gone" | "shared" | "no_room";
}

export interface RestoreInput {
  runId: string;
  targetRunId: string;
  tenantId: string;
  userId: string;
  taskId: string;
  /** Whether the person reverting is a steward of the federation. */
  steward: boolean;
}

/** The rows of a run that `restoreValues` reverts: one per record or link it changed. */
const revertedRows = (targetRunId: string): SQL => and(eq(changelog.runId, targetRunId), inArray(changelog.kind, ["update", "link"]))!;

/** How many records a run changed. */
export async function countChanged(db: Db, runId: string): Promise<number> {
  const row = await db.select({ n: sql<number>`count(*)` }).from(changelog).where(revertedRows(runId)).get();
  return Number(row?.n ?? 0);
}

type Row = Record<string, unknown>;
const columnOf = (key: string) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const parse = (json: string): Record<string, any> => JSON.parse(json) as Record<string, any>;

/**
 * Restore the earlier values of the next `BATCH` records the target run
 * changed, after the journal row `after` (module header). `guard` opens
 * the batch. Gives the cursor of the next call, null at the end.
 */
export async function restoreValues(
  db: Db,
  p: RestoreInput,
  after: string | null,
  guard: () => BatchItem<"sqlite">,
): Promise<{ restored: number; already: number; kept: KeptRecord[]; next: string | null }> {
  const federationId = await federationOf(db, p.tenantId);
  const journal = await db
    .select({ id: changelog.id, recordId: changelog.recordId, recordType: changelog.recordType, kind: changelog.kind, diff: changelog.diff })
    .from(changelog)
    .where(and(revertedRows(p.targetRunId), after === null ? undefined : gt(changelog.id, after)))
    .orderBy(changelog.id)
    .limit(BATCH)
    .all();
  const next = journal.length === BATCH ? journal[journal.length - 1].id : null;

  // What each row wrote, and what stood before it. A link's earlier name is in the `unlink` row of its pair.
  const linkIds = journal.flatMap((j) => (j.kind === "link" ? [String(parse(j.diff).id)] : []));
  const earlier = new Map<string, string | null>();
  if (linkIds.length > 0) {
    const onDescriptions = JSON.stringify(journal.flatMap((j) => (j.kind === "link" ? [j.recordId] : [])));
    const unlinks = await db
      .select({ diff: changelog.diff })
      .from(changelog)
      .where(and(eq(changelog.runId, p.targetRunId), eq(changelog.kind, "unlink"), sql`${changelog.recordId} IN (SELECT value FROM json_each(${onDescriptions}))`))
      .all();
    for (const u of unlinks) earlier.set(String(parse(u.diff).id), (parse(u.diff).nameAsRecorded as string | null) ?? null);
  }
  const ids = (type: string) => journal.flatMap((j) => (j.kind === "update" && j.recordType === type ? [j.recordId] : []));

  for (let attempt = 1; ; attempt++) {
    const live = new Map<string, Row>();
    const keep = (type: string, rows: Row[]) => rows.forEach((r) => live.set(`${type} ${r.id}`, r));
    if (ids("description").length > 0) keep("description", await db.select().from(descriptions).where(and(eq(descriptions.tenantId, p.tenantId), inArray(descriptions.id, ids("description")))).all());
    if (ids("entity").length > 0) keep("entity", await db.select().from(entities).where(and(authorityScope(entities, federationId, p.tenantId), inArray(entities.id, ids("entity")))).all());
    if (ids("place").length > 0) keep("place", await db.select().from(places).where(and(authorityScope(places, federationId, p.tenantId), inArray(places.id, ids("place")))).all());
    if (linkIds.length > 0) {
      keep(
        "entity-link",
        await db
          .select({ id: descriptionEntities.id, descriptionId: descriptionEntities.descriptionId, entityId: descriptionEntities.entityId, role: descriptionEntities.role, nameAsRecorded: descriptionEntities.nameAsRecorded, referenceCode: descriptions.referenceCode, entityCode: entities.entityCode })
          .from(descriptionEntities)
          .innerJoin(descriptions, eq(descriptions.id, descriptionEntities.descriptionId))
          .innerJoin(entities, eq(entities.id, descriptionEntities.entityId))
          .where(and(eq(descriptions.tenantId, p.tenantId), inArray(descriptionEntities.id, linkIds)))
          .all(),
      );
    }
    // The fields of each record this revert has already restored, when the step is run again.
    const mine = new Map(
      (
        await db
          .select({ recordType: changelog.recordType, recordId: changelog.recordId, kind: changelog.kind, diff: changelog.diff })
          .from(changelog)
          .where(and(eq(changelog.runId, p.runId), sql`${changelog.recordId} IN (SELECT value FROM json_each(${JSON.stringify(journal.map((j) => j.recordId))}))`))
          .all()
      ).map((r): [string, string[]] => (r.kind === "update" ? [`${r.recordType} ${r.recordId}`, Object.keys(parse(r.diff))] : [`entity-link ${parse(r.diff).id}`, ["nameAsRecorded"]])),
    );

    let restored = 0;
    let already = 0;
    const kept: KeptRecord[] = [];
    const writes: RecordWrite[] = [];
    for (const j of journal) {
      const diff = parse(j.diff);
      const type = j.kind === "link" ? ("entity-link" as const) : (j.recordType as "description" | "entity" | "place");
      const id = j.kind === "link" ? String(diff.id) : j.recordId;
      const wrote: Record<string, { old?: unknown; new?: unknown }> =
        j.kind === "link" ? { nameAsRecorded: { old: earlier.get(id) ?? null, new: diff.nameAsRecorded } } : diff;
      const row = live.get(`${type} ${id}`);
      const code = row ? String((type === "entity" ? row.entityCode : type === "place" ? row.placeCode : row.referenceCode) ?? "") || null : null;
      const says = (field: string, reason: KeptRecord["reason"]) =>
        kept.push({ recordType: type, referenceCode: code, ...(type === "entity-link" ? { entityCode: (row?.entityCode as string | null) ?? null } : {}), field: columnOf(field), reason });
      const write: RecordWrite = { type, id, version: type === "entity-link" ? null : ((row?.updatedAt as number) ?? null), before: {}, after: {} };
      if (type === "entity-link") write.on = { descriptionId: j.recordId, entityId: String(diff.entityId), role: String(diff.role) };
      const moved = !!row && !!write.on && (row.descriptionId !== write.on.descriptionId || row.entityId !== write.on.entityId || row.role !== write.on.role);
      const before = mine.get(`${type} ${id}`);
      for (const [field, value] of Object.entries(wrote)) {
        if (before?.includes(field)) continue;
        if (!row || (type !== "description" && type !== "entity-link" && row.mergedInto)) says(field, "gone");
        else if (moved) says(field, "edited");
        // Someone put the earlier value back, or a revert that stopped did.
        else if ((row[field] ?? null) === (value.old ?? null)) already += 1;
        else if ((row[field] ?? null) !== (value.new ?? null)) says(field, "edited");
        else if ((type === "entity" || type === "place") && row.tenantId === null && !p.steward) says(field, "shared");
        else {
          write.before[field] = row[field] as string;
          write.after[field] = value.old as string;
        }
      }
      // The other fields can have grown since the run: what no longer fits in the row stays as it is.
      if (row && type !== "entity-link") {
        const grows = (field: string) => bytes(String(write.after[field] ?? "")) - bytes(String(write.before[field] ?? ""));
        let size = textBytes(row);
        // The least growth first, so that what shrinks makes room and one long text keeps no other out.
        for (const [field, by] of Object.keys(write.after).map((f) => [f, grows(f)] as const).sort((a, b) => a[1] - b[1])) {
          if (by <= 0 || size + by <= ROW_BYTES) size += by;
          else {
            says(field, "no_room");
            delete write.after[field];
            delete write.before[field];
          }
        }
      }
      if (before) restored += 1;
      else if (Object.keys(write.after).length > 0) {
        writes.push(write);
        restored += 1;
      }
    }
    if (writes.length === 0) return { restored, already, kept, next };
    try {
      await send(db, [guard(), ...composeRecordWrites(db, { tenantId: p.tenantId, federationId }, writes, { runId: p.runId, userId: p.userId, citedTaskId: p.taskId })]);
      return { restored, already, kept, next };
    } catch (err) {
      if (attempt >= TRIES) throw err;
    }
  }
}

// @version v0.12.0
