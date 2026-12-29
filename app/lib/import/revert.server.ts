/**
 * Import revert — the compensating write side of the stewardship record
 *
 * This module owns the step bodies the ImportRevertWorkflow drives
 * (stewardship record spec §4). It INVERTS a target run's journal: for
 * each `changelog` row the target wrote, it applies the compensating
 * write and journals that write under the REVERT run in the same
 * `db.batch` — so a revert is itself a fully-journaled run, and reverting
 * a revert re-applies the original import (the chain stays self-consistent).
 *
 * As with `commit.server.ts`, the Workflow is a THIN entrypoint: it
 * sequences `step.do(...)` calls over the exported functions here, each
 * running in its own Worker invocation. Keeping the bodies here makes
 * them unit-testable against the test D1 harness without the Workflows
 * runtime.
 *
 * ## Reverse order — derived from journal PAYLOADS, not timestamps
 *
 * Journal rows within one commit batch share `created_at` and carry
 * random-UUID ids, so there is NO reliable intra-run total order from
 * either column. The reverse walk therefore
 * derives a deterministic structural order from the row payloads, not
 * from the clock:
 *
 *   1. Rows are grouped by `record_id` and partitioned by the inversion
 *      each record needs, which the row `kind` fixes uniquely (an import
 *      creates OR updates a given row, never both; a revert deletes OR
 *      re-inserts OR restores it):
 *        - `create` rows  → the record was CREATED → invert by DELETE.
 *        - `delete` rows  → the record was DELETED (target was a revert)
 *                           → invert by RE-INSERT from the snapshot.
 *        - `update` rows  → the record was UPDATED → invert by RESTORING
 *                           the recorded `old` values (childCount cache
 *                           reconciliations are ordinary update rows and
 *                           restore uniformly with everything else).
 *   2. Execution order across the partitions:
 *        a. RESTORES first — independent field writes on surviving rows;
 *           no ordering constraint among them.
 *        b. DELETES next, ordered by snapshot `depth` DESC (children
 *           before parents) so a created subtree deletes leaf-first.
 *        c. RE-INSERTS next, ordered by snapshot `depth` ASC (parents
 *           before children) so a re-created subtree lands root-first.
 *        d. CONTAINER RECONCILIATION last: recompute `childCount` for the
 *           affected surviving containers to the actual DB count (the
 *           commit's recompute machinery, symmetric), journaled as update
 *           rows. In the clean case restore already left the count
 *           correct and this no-ops; when a child was kept (skip), it
 *           corrects the divergence honestly.
 *
 * ## Edited-since test — compare against the run's LAST touch of the row
 *
 * A row the run touched carries `updated_at` equal to the version of the
 * LAST write the run made to it, which that write's journal row carries
 * as its `created_at` (an import may write a row twice — a field update, then a
 * childCount reconciliation). The edited-since test therefore compares
 * the row's current `updated_at` against the MAXIMUM `created_at` among
 * the target run's journal rows for that record (its `runTouchTime`). If
 * `current.updated_at > runTouchTime` the row was edited AFTER the run —
 * by hand, another run, an authority op, or any write that moved its
 * version, such as an OCR ingest — so it is SKIPPED and counted (never
 * forced, never merged; spec §4). Equality means untouched-since: revert
 * proceeds. A compensating write moves `updated_at` past the version it
 * read (`nextVersion`), and its journal row carries the new version,
 * which is exactly what makes a second pass treat the row as "edited
 * since" — the idempotency that keeps a retry from double-writing. Each
 * restore and delete batch, and each container slice, opens with a guard
 * that its rows are still at the versions read (`descriptionsAsReadGuard`);
 * a write in between fails the batch, and the step runs again from a
 * fresh read. A re-inserted row takes a version past its deleted version
 * and the clock. A parent written in an earlier batch of the same import,
 * then bumped by a later batch's change to a child's level, is kept by a
 * revert as edited.
 *
 * ## Former reference codes
 *
 * A delete frees its row's reference code and a re-insert takes it
 * again, which changes the published former codes of any description
 * recording that code under `former-reference-code`. The revert does not
 * move those descriptions' versions: a version move would put a row the
 * target run wrote past its journal row, and the edited-since test would
 * then keep a row it should revert. The incremental publish's
 * fingerprint covers those descriptions instead.
 *
 * ## Deletes: children before parents, foreign children keep a container
 *
 * A created row is deleted only when it has NO surviving children the run
 * did not itself remove. Because deletes run leaf-first, by the time a
 * container is reached its own run-created descendants are already gone
 * (prior batches) or queued in the same batch. Any child STILL present
 * that is not itself being deleted in this batch is foreign (created
 * outside the run) or a run-child that was itself skipped — either way
 * the container cannot be deleted, so it is SKIPPED and counted
 * (`skippedForeignChildren`). The skip cascades: a kept child keeps its
 * ancestors.
 *
 * ## Descriptions with an open comment thread
 *
 * A created description on which someone has an open comment thread is
 * kept too, and counted (`skippedOpenThread`), with its ancestors: the
 * delete would take the thread with it. A resolved thread goes with its
 * description. The batch asks again (`openThreadSql`), so a thread
 * started after the read fails it, and the step runs again and keeps the
 * description. One with an open query (`openQuerySql`) is kept in the
 * same way, and counted apart (`skippedOpenQuery`), as is one with a
 * linked preservation object (`linkedObjectSql`,
 * `skippedPreservationObject`), whose link the delete would clear.
 *
 * ## Descriptions that are volumes in cataloguing
 *
 * A description a cataloguing volume is anchored to
 * (`volumes.description_id`, RESTRICT) is not deleted by a revert: the
 * volume has to leave its projects first, as the description page asks.
 * `anchoredDescriptionsOfRun` lists the reference codes of the target's
 * created descriptions that are such volumes; the run page shows them
 * before the revert is asked for, the revert action refuses on them, and
 * `loadRevertConfig` refuses on them before any write, for a revert
 * minted another way, after it holds the target again (a restarted
 * revert retakes it, or is refused when another revert holds it). That
 * check, made before the first restore, stays true for every batch after
 * it, because while the revert holds its target no volume can be anchored
 * to those descriptions (`./revert-lock.server.ts`). So no restore commits
 * while a delete would be refused. A Workflow restarted from a later step
 * runs that step from its cached plan, without `loadRevertConfig`, so
 * every mutating step opens with `resumeRevertStep` (the run holds its
 * target and is marked running again, and the check for volumes is made
 * again), and every batch a step writes opens with the guard that the run
 * holds its target and is running (`composeRevertHoldsGuard`). The
 * foreign key is the backstop. A
 * revert refused before it has written anything lets its target go
 * (`failRevertRun`), so that a later revert can run; one that fails after
 * some writes keeps it, so that nothing acts on a half-reverted run until
 * someone deals with it.
 *
 * ## The journal is composed in the SAME db.batch as the mutation
 *
 * Every compensating mutation is paired with a `composeJournalEntry`
 * BatchItem in the enclosing scope and submitted in one `db.batch` (the
 * ledger discipline, spec §3; the journal-coverage scanner polices the
 * pairing). A DELETE journals a `delete` row with the full pre-image
 * snapshot (so a future revert can re-create the row); a RESTORE journals
 * an `update` row with the reverse diff; a RE-INSERT journals a `create`
 * row with the new-row snapshot. Deletes of descriptions exist ONLY on
 * this compensating path (spec §4 — the ruled exception to the
 * imports-never-delete rule). A deleted row's links to related
 * descriptions (`description_links`), which go with it by cascade, are
 * each journalled as an `unlink` row under the revert run, just before
 * the delete; a revert of the revert does not restore them.
 *
 * ## A run that applied a ruling
 *
 * A `bulk` run, and the revert of one, hold the query task whose ruling
 * they apply or undo (`task_id`). They change text fields of
 * descriptions, entities, places and links, and create and delete
 * nothing, so none of the partitions above is planned for them. The
 * journal is read fifty rows at a time instead (`processValueBatch`),
 * and each field is restored by its value: where it still holds what the
 * run wrote, the earlier value is written back, whatever else was edited
 * since; where it has the earlier value again, that is counted; where it
 * has another, it is kept, counted as edited and listed in the
 * report (`restoreValues` in `../queries/apply-run.server.ts`, which
 * makes the writes). The revert run takes the target's task, and is not
 * minted while another run of the same ruling is pending or running
 * (`./ruling-runs.server.ts`). A revert that stops lets its target go
 * whatever it wrote (`failRulingRun`) and is never taken up again:
 * another revert does the rest. A run that applied a ruling and ended in
 * error can be reverted like a completed one once it has changed
 * something.
 *
 * @version v0.12.0
 */

import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { changelog, descriptions, stewardshipRuns, volumes } from "../../db/schema";
import { openThreadSql } from "../record-threads.server";
import { openQuerySql } from "../tasks/open-query";
import { linkedObjectSql } from "../preservation/linked-object";
import { nextVersion } from "../record-version.server";
import { composeBatchGuard, isBatchGuardError } from "../batch-guard.server";
import { composeTasksLetGo } from "../description-delete.server";
import { composeDescriptionLinkUnlinks } from "../description-links.server";
import { descriptionsAsReadGuard, parentsVersionFollow, type DescriptionAsRead } from "../description-versions.server";
import {
  assertRunMessage,
  composeJournalEntry,
  createSnapshotDiff,
  deleteSnapshotDiff,
  computeDiff,
} from "../stewardship.server";
import type { StagingStore } from "./staging.server";
import { stagingKey } from "./staging.server";
import { DISCARDED, failRulingRun, goesOnSql, notDiscardedSql, rulingRunActiveSql } from "./ruling-runs.server";
import { BATCH as VALUE_BATCH, countChanged, restoreValues, type KeptRecord } from "../queries/apply-run.server";

/** The guard code of a revert whose target another revert holds, or that was discarded. */
const TARGET_HELD = "revert_target_held";
/** The guard code of a revert step whose run no longer holds its target, or is not running. */
const REVERT_NOT_HELD = "revert_not_held";

/** This revert holds its target and is running, and for a ruling's, in the Workflow that took it up: every batch a revert step writes opens with it. */
function composeRevertHoldsGuard(db: DrizzleD1Database<any>, config: Pick<RevertConfig, "runId" | "targetRunId" | "ruling">): BatchItem<"sqlite"> {
  return composeBatchGuard(
    db,
    sql`EXISTS (SELECT 1 FROM stewardship_runs t WHERE t.id = ${config.targetRunId} AND t.reverted_by_run_id = ${config.runId})
      AND ${config.ruling ? goesOnSql(config.runId, config.ruling.instanceId) : sql`EXISTS (SELECT 1 FROM stewardship_runs r WHERE r.id = ${config.runId} AND r.status = 'running')`}`,
    REVERT_NOT_HELD,
  );
}

/**
 * The opening of every mutating revert step, so that a step a restarted
 * Workflow runs from its cached plan, without `loadRevertConfig`, is as
 * fenced as the first: in one conditioned write, mark the run `running` again
 * only while it still holds its target and nobody has discarded it; then check again that no
 * description it deletes is a volume in cataloguing. Refuses with
 * `ImportRevertConfigError`, having written nothing.
 */
export async function resumeRevertStep(db: DrizzleD1Database<any>, config: RevertConfig): Promise<void> {
  // The revert of a ruling's run is never taken up again: its batches ask whether it goes on.
  if (config.ruling) return;
  // One conditioned UPDATE: it changes the run only while the run is
  // running or errored and still holds its target.
  const resumed = await db
    .update(stewardshipRuns)
    .set({ status: "running", errorMessage: null, completedAt: null, lastHeartbeatAt: Date.now() })
    .where(
      and(
        eq(stewardshipRuns.id, config.runId),
        inArray(stewardshipRuns.status, ["running", "error"]),
        sql`EXISTS (SELECT 1 FROM stewardship_runs t WHERE t.id = ${config.targetRunId} AND t.reverted_by_run_id = ${config.runId})`,
        notDiscardedSql(config.runId),
      ),
    )
    .run();
  if (Number((resumed as { meta?: { changes?: number } }).meta?.changes ?? 0) === 0) {
    throw new ImportRevertConfigError(`revert run ${config.runId} was discarded, or no longer holds its target ${config.targetRunId}`);
  }
  const anchored = await anchoredDescriptionsOfRun(db, config.tenantId, config.targetRunId);
  if (anchored.length > 0) {
    throw new ImportRevertConfigError(
      `descriptions ${anchored.join(", ")} are volumes in cataloguing; remove each volume from its projects before reverting this run`,
    );
  }
}

/**
 * Records per batch AND the chunk size for every IN()-list read in this
 * module. Each compensating statement (delete/update/insert) and its
 * paired journal insert stay well under D1's 100-bound-parameter cap;
 * every list-bound read (per-batch requeries, the container-reconcile
 * parent + grouped-count reads) binds `size + 1` (the tenant id), so
 * `size <= 99` is required and 50 mirrors the commit batch size with
 * ample headroom. Nothing in this module passes an unchunked list to
 * `inArray`.
 */
export const REVERT_BATCH_SIZE = 50;

/**
 * A D1 column value as it round-trips through the journal and the step
 * boundary — every journaled column is text or integer, so JSON primitives
 * cover it, and the type stays Workflow-serialisable.
 */
type ColumnValue = string | number | boolean | null;

/** Restore one updated row to its pre-run values. */
interface RestorePlan {
  recordId: string;
  /** Field → the run's recorded `old` value (earliest, i.e. pre-run). */
  oldValues: Record<string, ColumnValue>;
  /** Max journal `created_at` for this record in the target run. */
  runTouchTime: number;
}

/** Delete one row the run created. */
interface DeletePlan {
  recordId: string;
  /** Snapshot depth — sorts the plan leaf-first (DESC). */
  depth: number;
  runTouchTime: number;
}

/** Re-insert one row the run deleted (revert-of-revert). */
interface ReinsertPlan {
  recordId: string;
  /** The full pre-delete row, reconstructed from the delete snapshot. */
  row: Record<string, ColumnValue>;
  /** Snapshot depth — sorts the plan root-first (ASC). */
  depth: number;
}

/** The plan + inputs every step needs; JSON-serialisable across steps. */
export interface RevertConfig {
  /** The kind='revert' run this workflow drives. */
  runId: string;
  /** The run being reverted (import or an earlier revert). */
  targetRunId: string;
  tenantId: string;
  /** The revert author — stamped into every compensating journal row. */
  userId: string;
  restores: RestorePlan[];
  /** Sorted depth DESC (children before parents). */
  deletes: DeletePlan[];
  /** Sorted depth ASC (parents before children). */
  reinserts: ReinsertPlan[];
  /** Distinct parent ids of deleted + reinserted rows, for reconcile. */
  affectedParentIds: string[];
  totalSteps: number;
  /** For a target that applied a ruling, or reverted one: restored by value, in this many batches (module header). */
  ruling?: { taskId: string; instanceId: string; steward: boolean; batches: number };
}

/** Write-derived revert counts (spec §4). `reverted` = deleted + restored
 *  + reinserted; `kept` = the skip buckets. */
export interface RevertCounts {
  /** Created rows deleted (their before-image is non-existence). */
  deleted: number;
  /** Updated rows restored to their pre-run values. */
  restored: number;
  /** Deleted rows re-inserted (revert-of-revert re-applies the original). */
  reinserted: number;
  /** Rows edited since the run touched them — kept, never forced. */
  skippedEdited: number;
  /** Created containers that acquired children the run did not create. */
  skippedForeignChildren: number;
  /** Created descriptions with an open comment thread. */
  skippedOpenThread: number;
  /** Created descriptions with an open query; absent from a run that ended before they were counted. */
  skippedOpenQuery?: number;
  /** Created descriptions with a linked preservation object; absent from a run that ended before they were counted. */
  skippedPreservationObject?: number;
  /** Re-inserts blocked by a since-created row on the same natural key. */
  skippedConflict: number;
  /** Fields a ruling's run changed whose record or link is gone; absent for an import. */
  skippedGone?: number;
  /** Fields of shared records, kept because the person reverting is no steward; absent for an import. */
  skippedShared?: number;
  /** Fields whose earlier text no longer fits in the record's row; absent for an import. */
  skippedNoRoom?: number;
  /** Fields a ruling's run changed that had their earlier value before the revert reached them; absent for an import. */
  alreadyEarlier?: number;
}

/** Raised when a revert run's inputs cannot be resolved (a fatal config error). */
export class ImportRevertConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportRevertConfigError";
  }
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

type FieldDiff = { old?: unknown; new?: unknown };
type DiffPayload = Record<string, FieldDiff>;

/** Parse a journal `diff` JSON into a per-field `{ old, new }` map. */
function parseDiff(json: string): DiffPayload {
  try {
    const value = JSON.parse(json);
    return value && typeof value === "object" ? (value as DiffPayload) : {};
  } catch {
    return {};
  }
}

/** The new-row snapshot ({old:null,new}) → { field: new } (a created row). */
function snapshotNew(diff: DiffPayload): Record<string, ColumnValue> {
  const row: Record<string, ColumnValue> = {};
  for (const [field, fd] of Object.entries(diff)) row[field] = fd.new as ColumnValue;
  return row;
}

/** The pre-image snapshot ({old,new:null}) → { field: old } (a deleted row). */
function snapshotOld(diff: DiffPayload): Record<string, ColumnValue> {
  const row: Record<string, ColumnValue> = {};
  for (const [field, fd] of Object.entries(diff)) row[field] = fd.old as ColumnValue;
  return row;
}

interface JournalRow {
  recordId: string;
  recordType: string;
  kind: "create" | "update" | "delete" | "link" | "unlink";
  diff: string;
  createdAt: number;
}

/**
 * Load the revert + target runs, read the target's journal, and build the
 * reverse-order plan (module header). Takes the target (or keeps it, on a
 * restart) and marks the revert run `running` in one guarded batch,
 * refusing when another revert holds the target, and only then checks
 * for descriptions that are volumes in cataloguing.
 * Fatal problems throw `ImportRevertConfigError` (the Workflow turns that
 * into a run `error`).
 */
export async function loadRevertConfig(
  db: DrizzleD1Database<any>,
  params: { runId: string; workflowInstanceId?: string; steward?: boolean },
): Promise<RevertConfig> {
  const run = await db
    .select()
    .from(stewardshipRuns)
    .where(eq(stewardshipRuns.id, params.runId))
    .get();
  if (!run) throw new ImportRevertConfigError(`stewardship run ${params.runId} not found`);
  if (run.kind !== "revert") {
    throw new ImportRevertConfigError(`run ${params.runId} is not a revert run`);
  }
  // Someone discarded it as never started, and may have asked for another.
  if (run.status === "error" && run.errorMessage === DISCARDED) throw new ImportRevertConfigError(DISCARDED);
  if (!run.revertsRunId) {
    throw new ImportRevertConfigError(`revert run ${params.runId} has no target`);
  }

  const target = await db
    .select()
    .from(stewardshipRuns)
    .where(
      and(eq(stewardshipRuns.id, run.revertsRunId), eq(stewardshipRuns.tenantId, run.tenantId)),
    )
    .get();
  if (!target) {
    throw new ImportRevertConfigError(`target run ${run.revertsRunId} not found for tenant`);
  }
  if (target.status !== "complete" && !(target.taskId && target.status === "error")) {
    throw new ImportRevertConfigError(`target run ${target.id} is not complete (cannot revert)`);
  }

  // A run that applied a ruling, or reverted one, is restored by value, from its journal as it goes.
  if (target.taskId) {
    // Its Workflow takes it up once, while it is pending: an error is final (`./ruling-runs.server.ts`).
    const instanceId = params.workflowInstanceId ?? "";
    const taken = await db
      .update(stewardshipRuns)
      .set({ status: "running", startedAt: run.startedAt ?? Date.now(), workflowInstanceId: instanceId, lastHeartbeatAt: Date.now() })
      .where(
        and(
          eq(stewardshipRuns.id, run.id),
          or(eq(stewardshipRuns.status, "pending"), and(eq(stewardshipRuns.status, "running"), eq(stewardshipRuns.workflowInstanceId, instanceId))),
          sql`EXISTS (SELECT 1 FROM stewardship_runs t WHERE t.id = ${target.id} AND t.reverted_by_run_id = ${run.id})`,
        ),
      )
      .returning({ id: stewardshipRuns.id });
    if (taken.length === 0) throw new ImportRevertConfigError(`revert run ${run.id} has already ended, or another Workflow has it`);
    const valueBatches = Math.ceil((await countChanged(db, target.id)) / VALUE_BATCH);
    const totalSteps = valueBatches + 1; // the reconcile step
    await db.update(stewardshipRuns).set({ totalSteps, lastHeartbeatAt: Date.now() }).where(eq(stewardshipRuns.id, run.id));
    return {
      runId: run.id,
      targetRunId: target.id,
      tenantId: run.tenantId,
      userId: run.userId,
      restores: [],
      deletes: [],
      reinserts: [],
      affectedParentIds: [],
      totalSteps,
      ruling: { taskId: target.taskId, instanceId, steward: params.steward === true, batches: valueBatches },
    };
  }

  // Take the target, or keep it on a restart, and mark the run running,
  // in one guarded batch: the target must be free or already this run's.
  // From here the fence on the target's descriptions holds
  // (`./revert-lock.server.ts`), so the check for volumes below stays true
  // for every batch after it.
  const targetFree = and(
    eq(stewardshipRuns.id, target.id),
    sql`(${stewardshipRuns.revertedByRunId} IS NULL OR ${stewardshipRuns.revertedByRunId} = ${run.id})`,
  )!;
  try {
    await db.batch([
      composeBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${stewardshipRuns} WHERE ${targetFree}) AND ${notDiscardedSql(run.id)}`, TARGET_HELD),
      db.update(stewardshipRuns).set({ revertedByRunId: run.id }).where(targetFree),
      db
        .update(stewardshipRuns)
        .set({ status: "running", startedAt: Date.now(), workflowInstanceId: params.workflowInstanceId ?? null, lastHeartbeatAt: Date.now() })
        .where(eq(stewardshipRuns.id, run.id)),
    ]);
  } catch (err) {
    if (isBatchGuardError(err, TARGET_HELD)) {
      throw new ImportRevertConfigError(`target run ${target.id} is held by another revert, or this one was discarded`);
    }
    throw err;
  }

  const anchored = await anchoredDescriptionsOfRun(db, run.tenantId, target.id);
  if (anchored.length > 0) {
    throw new ImportRevertConfigError(
      `descriptions ${anchored.join(", ")} are volumes in cataloguing; remove each volume from its projects before reverting this run`,
    );
  }

  const rows = (await db
    .select({
      recordId: changelog.recordId,
      recordType: changelog.recordType,
      kind: changelog.kind,
      diff: changelog.diff,
      createdAt: changelog.createdAt,
    })
    .from(changelog)
    .where(eq(changelog.runId, target.id))
    .all()) as JournalRow[];

  // Group by record. The kind partitions the inversion (module header):
  // a record touched by a run is created, deleted, OR updated (one or
  // more update rows), never a mix. Only description rows are inverted in
  // this stage (imports journal descriptions only); any other record type
  // is left untouched.
  const byRecord = new Map<string, JournalRow[]>();
  for (const row of rows) {
    if (row.recordType !== "description") continue;
    const group = byRecord.get(row.recordId) ?? [];
    group.push(row);
    byRecord.set(row.recordId, group);
  }

  const restores: RestorePlan[] = [];
  const deletes: DeletePlan[] = [];
  const reinserts: ReinsertPlan[] = [];
  const affectedParentIds = new Set<string>();

  for (const [recordId, group] of byRecord) {
    const runTouchTime = group.reduce((m, r) => Math.max(m, r.createdAt), 0);
    const createRow = group.find((r) => r.kind === "create");
    const deleteRow = group.find((r) => r.kind === "delete");

    if (createRow) {
      // The run created this row → delete it. Depth + parent come from the
      // create snapshot (used only to order and to reconcile).
      const snap = snapshotNew(parseDiff(createRow.diff));
      const depth = typeof snap.depth === "number" ? snap.depth : 0;
      const parentId = typeof snap.parentId === "string" ? snap.parentId : null;
      if (parentId) affectedParentIds.add(parentId);
      deletes.push({ recordId, depth, runTouchTime });
    } else if (deleteRow) {
      // The run deleted this row (target was a revert) → re-insert it from
      // its pre-image snapshot (revert-of-revert re-applies the original).
      const row = snapshotOld(parseDiff(deleteRow.diff));
      const depth = typeof row.depth === "number" ? row.depth : 0;
      const parentId = typeof row.parentId === "string" ? row.parentId : null;
      if (parentId) affectedParentIds.add(parentId);
      reinserts.push({ recordId, row, depth });
    } else {
      // Only update rows → restore the pre-run values. Merge every update
      // row's `old` per field, earliest-wins (the value before the run
      // first touched the field). childCount reconciliations restore here
      // uniformly with real field edits.
      const ordered = [...group].sort((a, b) => a.createdAt - b.createdAt);
      const oldValues: Record<string, ColumnValue> = {};
      for (const r of ordered) {
        const diff = parseDiff(r.diff);
        for (const [field, fd] of Object.entries(diff)) {
          if (!(field in oldValues)) oldValues[field] = fd.old as ColumnValue;
        }
      }
      if (Object.keys(oldValues).length > 0) {
        restores.push({ recordId, oldValues, runTouchTime });
      }
    }
  }

  deletes.sort((a, b) => b.depth - a.depth); // leaf-first
  reinserts.sort((a, b) => a.depth - b.depth); // root-first

  const totalSteps =
    chunk(restores, REVERT_BATCH_SIZE).length +
    chunk(deletes, REVERT_BATCH_SIZE).length +
    chunk(reinserts, REVERT_BATCH_SIZE).length +
    1; // the reconcile step

  await db
    .update(stewardshipRuns)
    .set({ totalSteps, lastHeartbeatAt: Date.now() })
    .where(eq(stewardshipRuns.id, params.runId));

  return {
    runId: params.runId,
    targetRunId: target.id,
    tenantId: run.tenantId,
    userId: run.userId,
    restores,
    deletes,
    reinserts,
    affectedParentIds: [...affectedParentIds],
    totalSteps,
  };
}

/**
 * Process one RESTORE batch: for each updated row, if it was not edited
 * since the run touched it, write the recorded pre-run values back and
 * journal the reverse diff in the SAME `db.batch`. A row already at its
 * pre-run values (idempotent re-run) yields an empty diff and is left
 * untouched. Returns EXECUTED counts.
 */
export async function processRestoreBatch(
  db: DrizzleD1Database<any>,
  config: RevertConfig,
  batch: readonly RestorePlan[],
): Promise<{ restored: number; skippedEdited: number }> {
  if (batch.length === 0) return { restored: 0, skippedEdited: 0 };
  await resumeRevertStep(db, config);
  const ids = batch.map((p) => p.recordId);
  const current = (await db
    .select()
    .from(descriptions)
    .where(and(eq(descriptions.tenantId, config.tenantId), inArray(descriptions.id, ids)))
    .all()) as Record<string, unknown>[];
  const currentById = new Map(current.map((r) => [r.id as string, r]));
  const now = Date.now();
  const statements: BatchItem<"sqlite">[] = [];
  const asRead: DescriptionAsRead[] = [];
  let restored = 0;
  const parentIds = new Set<string>();
  let skippedEdited = 0;
  for (const plan of batch) {
    const row = currentById.get(plan.recordId);
    if (!row) continue; // row is gone — nothing to restore (idempotent)

    if ((row.updatedAt as number) > plan.runTouchTime) {
      skippedEdited++;
      continue; // edited after the run — never force (spec §4)
    }

    // Reverse diff: current value → pre-run value, changed fields only.
    const before: Record<string, unknown> = {};
    for (const key of Object.keys(plan.oldValues)) before[key] = row[key];
    const diff = computeDiff(before, plan.oldValues);
    if (!diff) {
      restored++;
      continue; // already at pre-run values (idempotent no-op)
    }

    const version = nextVersion(row.updatedAt as number, now);
    asRead.push({ id: plan.recordId, version: row.updatedAt as number });
    statements.push(
      db
        .update(descriptions)
        .set({ ...plan.oldValues, updatedBy: config.userId, updatedAt: version })
        .where(
          and(
            eq(descriptions.tenantId, config.tenantId),
            eq(descriptions.id, plan.recordId),
            eq(descriptions.updatedAt, row.updatedAt as number),
          ),
        ),
    );
    statements.push(
      composeJournalEntry(db, {
        recordId: plan.recordId,
        recordType: "description",
        userId: config.userId,
        kind: "update",
        diff,
        runId: config.runId,
        now: version,
      }),
    );
    // Restoring a level or a publication changes the parent's
    // `children_level`, so the parent's version moves, at the end of the
    // batch (below).
    if (("descriptionLevel" in diff || "isPublished" in diff) && typeof row.parentId === "string") {
      parentIds.add(row.parentId);
    }
    restored++;
  }

  // The parents' versions move after every row's own write, once per
  // parent, so no parent's own conditioned write is overtaken by a
  // child's bump. A parent the batch writes itself already has its
  // version moved by that write, and its journal row carries it.
  const followers = parentsVersionFollow(
    db,
    config.tenantId,
    [...parentIds].filter((id) => !asRead.some((r) => r.id === id)),
    now,
  );
  if (followers) statements.push(followers);

  // The batch opens with a guard that every row it writes is still at the
  // version read: a write in between fails the batch, and the step runs
  // again from a fresh read, which finds the row edited and keeps it.
  if (asRead.length > 0) statements.unshift(descriptionsAsReadGuard(db, config.tenantId, asRead));
  if (statements.length > 0) await db.batch([composeRevertHoldsGuard(db, config), ...statements] as [any, ...any[]]);
  return { restored, skippedEdited };
}

/**
 * Restore the next batch of values of a run that applied a ruling, after
 * the journal row `after` (null for the first; module header). Gives the
 * cursor of the next batch.
 */
export async function processValueBatch(
  db: DrizzleD1Database<any>,
  config: RevertConfig,
  after: string | null,
): Promise<{ restored: number; already: number; kept: KeptRecord[]; next: string | null }> {
  const { taskId, steward } = config.ruling!;
  return restoreValues(
    db,
    { runId: config.runId, targetRunId: config.targetRunId, tenantId: config.tenantId, userId: config.userId, taskId, steward },
    after,
    () => composeRevertHoldsGuard(db, config),
  );
}

/**
 * Process one DELETE batch: for each row the run created, delete it —
 * unless it was edited since (skip-and-count) or has acquired surviving
 * children the run did not remove (skip-and-count as foreign-children;
 * module header). Each delete journals a full pre-image `delete` row in
 * the SAME `db.batch`, so a future revert can re-create the row. Returns
 * EXECUTED counts.
 */
export async function processDeleteBatch(
  db: DrizzleD1Database<any>,
  config: RevertConfig,
  batch: readonly DeletePlan[],
): Promise<{ deleted: number; skippedEdited: number; skippedForeignChildren: number; skippedOpenThread: number; skippedOpenQuery: number; skippedPreservationObject: number }> {
  if (batch.length === 0) {
    return { deleted: 0, skippedEdited: 0, skippedForeignChildren: 0, skippedOpenThread: 0, skippedOpenQuery: 0, skippedPreservationObject: 0 };
  }
  await resumeRevertStep(db, config);
  const ids = batch.map((p) => p.recordId);
  const current = (await db
    .select()
    .from(descriptions)
    .where(and(eq(descriptions.tenantId, config.tenantId), inArray(descriptions.id, ids)))
    .all()) as Record<string, unknown>[];
  const currentById = new Map(current.map((r) => [r.id as string, r]));

  // Load the live children of every row in this batch in one read. A child
  // still present here was created outside the run (foreign) or is a
  // run-child queued in this same batch; the latter are excluded via the
  // `deletingIds` set as they are decided. Children removed by prior
  // batches are already gone and never appear.
  const childRows = (await db
    .select({ id: descriptions.id, parentId: descriptions.parentId })
    .from(descriptions)
    .where(and(eq(descriptions.tenantId, config.tenantId), inArray(descriptions.parentId, ids)))
    .all()) as { id: string; parentId: string | null }[];
  const childrenByParent = new Map<string, string[]>();
  for (const c of childRows) {
    if (!c.parentId) continue;
    const list = childrenByParent.get(c.parentId) ?? [];
    list.push(c.id);
    childrenByParent.set(c.parentId, list);
  }

  const inThread = new Set(
    (await db.select({ id: descriptions.id }).from(descriptions).where(and(inArray(descriptions.id, ids), openThreadSql("description", sql`${descriptions.id}`))).all()).map((r) => r.id),
  );
  const inQuery = new Set(
    (await db.select({ id: descriptions.id }).from(descriptions).where(and(inArray(descriptions.id, ids), openQuerySql(sql`${descriptions.id}`))).all()).map((r) => r.id),
  );
  const preserved = new Set(
    (await db.select({ id: descriptions.id }).from(descriptions).where(and(inArray(descriptions.id, ids), linkedObjectSql(sql`${descriptions.id}`))).all()).map((r) => r.id),
  );

  const now = Date.now();
  const statements: BatchItem<"sqlite">[] = [];
  const asRead: DescriptionAsRead[] = [];
  const deletingIds = new Set<string>();
  let deleted = 0;
  let skippedEdited = 0;
  let skippedForeignChildren = 0;
  let skippedOpenThread = 0;
  let skippedOpenQuery = 0;
  let skippedPreservationObject = 0;
  // Batch is pre-sorted leaf-first, so a child precedes its parent here.
  for (const plan of batch) {
    const row = currentById.get(plan.recordId);
    if (!row) continue; // already deleted — idempotent

    if ((row.updatedAt as number) > plan.runTouchTime) {
      skippedEdited++;
      continue; // edited after the run — never force
    }

    if (inThread.has(plan.recordId)) {
      skippedOpenThread++;
      continue;
    }
    if (inQuery.has(plan.recordId)) {
      skippedOpenQuery++;
      continue;
    }
    if (preserved.has(plan.recordId)) {
      skippedPreservationObject++;
      continue;
    }

    const children = childrenByParent.get(plan.recordId) ?? [];
    const surviving = children.filter((cid) => !deletingIds.has(cid));
    if (surviving.length > 0) {
      skippedForeignChildren++;
      continue; // foreign or kept children — cannot delete the container
    }

    // The row's links to related descriptions go with it, by cascade:
    // each is journalled first, under this run. A pair whose other end
    // this batch deleted earlier is already gone, so it gets one row.
    statements.push(
      composeDescriptionLinkUnlinks(
        db,
        { descriptionId: plan.recordId, tenantId: config.tenantId },
        { userId: config.userId, now, runId: config.runId },
      ),
    );
    statements.push(
      db
        .delete(descriptions)
        .where(
          and(eq(descriptions.tenantId, config.tenantId), eq(descriptions.id, plan.recordId)),
        ),
    );
    statements.push(
      composeJournalEntry(db, {
        recordId: plan.recordId,
        recordType: "description",
        userId: config.userId,
        kind: "delete",
        diff: deleteSnapshotDiff(row),
        runId: config.runId,
        now,
      }),
    );
    deletingIds.add(plan.recordId);
    asRead.push({ id: plan.recordId, version: row.updatedAt as number });
    deleted++;
  }

  // A task that names one of them as its volume lets it go first; it would hold it otherwise.
  if (asRead.length > 0) statements.unshift(composeTasksLetGo(db, config.tenantId, asRead.map((r) => r.id)));
  // As the restore: a row written between the read and the batch fails it.
  if (asRead.length > 0) {
    const deleting = JSON.stringify(asRead.map((r) => r.id));
    statements.unshift(
      descriptionsAsReadGuard(db, config.tenantId, asRead),
      composeBatchGuard(db, sql`NOT EXISTS (SELECT 1 FROM json_each(${deleting}) del WHERE ${openThreadSql("description", sql`del.value`)})`, "open_thread"),
      composeBatchGuard(db, sql`NOT EXISTS (SELECT 1 FROM json_each(${deleting}) del WHERE ${openQuerySql(sql`del.value`)})`, "open_query"),
      composeBatchGuard(db, sql`NOT EXISTS (SELECT 1 FROM json_each(${deleting}) del WHERE ${linkedObjectSql(sql`del.value`)})`, "preservation_object"),
    );
  }
  if (statements.length > 0) await db.batch([composeRevertHoldsGuard(db, config), ...statements] as [any, ...any[]]);
  return { deleted, skippedEdited, skippedForeignChildren, skippedOpenThread, skippedOpenQuery, skippedPreservationObject };
}

/**
 * Process one RE-INSERT batch (revert-of-revert): re-create each row the
 * run deleted from its pre-image snapshot, keeping the original id and
 * created-by. A row already present (idempotent re-run) or a since-created
 * row on the same natural key (a conflict the revert must not overwrite)
 * is skipped and counted. Each re-insert journals a `create` snapshot in
 * the SAME `db.batch`. Returns EXECUTED counts.
 */
export async function processReinsertBatch(
  db: DrizzleD1Database<any>,
  config: RevertConfig,
  batch: readonly ReinsertPlan[],
): Promise<{ reinserted: number; skippedConflict: number }> {
  if (batch.length === 0) return { reinserted: 0, skippedConflict: 0 };
  await resumeRevertStep(db, config);
  const ids = batch.map((p) => p.recordId);
  const refCodes = batch
    .map((p) => (typeof p.row.referenceCode === "string" ? p.row.referenceCode : null))
    .filter((c): c is string => c != null);

  const presentIds = new Set(
    (
      (await db
        .select({ id: descriptions.id })
        .from(descriptions)
        .where(and(eq(descriptions.tenantId, config.tenantId), inArray(descriptions.id, ids)))
        .all()) as { id: string }[]
    ).map((r) => r.id),
  );
  // Natural-key occupancy: a DIFFERENT row on the same (tenant, referenceCode)
  // blocks the re-insert (the unique index would reject it and, more to the
  // point, the revert must not clobber a record created since the delete).
  const refCodeToId = new Map<string, string>();
  if (refCodes.length > 0) {
    const rows = (await db
      .select({ id: descriptions.id, referenceCode: descriptions.referenceCode })
      .from(descriptions)
      .where(
        and(eq(descriptions.tenantId, config.tenantId), inArray(descriptions.referenceCode, refCodes)),
      )
      .all()) as { id: string; referenceCode: string }[];
    for (const r of rows) refCodeToId.set(r.referenceCode, r.id);
  }

  const now = Date.now();
  const statements: BatchItem<"sqlite">[] = [];
  let reinserted = 0;
  let skippedConflict = 0;
  for (const plan of batch) {
    if (presentIds.has(plan.recordId)) {
      reinserted++;
      continue; // already re-inserted — idempotent
    }
    const refCode = typeof plan.row.referenceCode === "string" ? plan.row.referenceCode : null;
    const occupantId = refCode != null ? refCodeToId.get(refCode) : undefined;
    if (occupantId && occupantId !== plan.recordId) {
      skippedConflict++;
      continue; // a since-created row holds this natural key
    }

    // Past the deleted row's own version and the clock, so the row never
    // returns at a version it, or a form open on it, already held.
    const version = nextVersion(
      typeof plan.row.updatedAt === "number" ? plan.row.updatedAt : 0,
      now,
    );
    // Imported rows were stored with created_at in seconds; the snapshot
    // carries the stored value, and a re-created row holds milliseconds.
    const snapshotCreatedAt = plan.row.createdAt;
    const createdAt =
      typeof snapshotCreatedAt === "number" && snapshotCreatedAt < 1e11
        ? snapshotCreatedAt * 1000
        : snapshotCreatedAt;
    const values = {
      ...plan.row,
      createdAt,
      id: plan.recordId,
      tenantId: config.tenantId,
      updatedBy: config.userId,
      updatedAt: version,
    } as typeof descriptions.$inferInsert;

    statements.push(db.insert(descriptions).values(values));
    statements.push(
      composeJournalEntry(db, {
        recordId: plan.recordId,
        recordType: "description",
        userId: config.userId,
        kind: "create",
        diff: createSnapshotDiff(values as Record<string, unknown>),
        runId: config.runId,
        now: version,
      }),
    );
    reinserted++;
  }

  if (statements.length > 0) await db.batch([composeRevertHoldsGuard(db, config), ...statements] as [any, ...any[]]);
  return { reinserted, skippedConflict };
}

/**
 * Reconcile `childCount` for every affected surviving container to the
 * ACTUAL DB child count (idempotent — recompute, never increment). Mirrors
 * `recomputeStructuralCaches` on the commit side: each changed container
 * is journaled as an ordinary `update` in the same `db.batch`, so the
 * scanner pairing holds and the count stays honest after deletes/reinserts.
 * Containers whose stored count already matches are left untouched.
 */
export async function reconcileContainers(
  db: DrizzleD1Database<any>,
  config: RevertConfig,
): Promise<{ reconciled: number }> {
  if (config.affectedParentIds.length === 0) return { reconciled: 0 };
  await resumeRevertStep(db, config);

  // Both reads are chunked at REVERT_BATCH_SIZE (≤99 ids + the tenant id
  // per statement) so a run touching hundreds of distinct containers never
  // exceeds D1's 100-bound-parameter cap; child counts come from ONE
  // grouped query per chunk, never a query per parent.
  const parents: { id: string; childCount: number; updatedAt: number }[] = [];
  for (const slice of chunk(config.affectedParentIds, REVERT_BATCH_SIZE)) {
    const rows = (await db
      .select({ id: descriptions.id, childCount: descriptions.childCount, updatedAt: descriptions.updatedAt })
      .from(descriptions)
      .where(
        and(
          eq(descriptions.tenantId, config.tenantId),
          inArray(descriptions.id, slice),
        ),
      )
      .all()) as { id: string; childCount: number; updatedAt: number }[];
    parents.push(...rows);
  }

  const actualByParentId = new Map<string, number>();
  for (const slice of chunk(parents.map((p) => p.id), REVERT_BATCH_SIZE)) {
    const rows = (await db
      .select({ parentId: descriptions.parentId, count: sql<number>`count(*)` })
      .from(descriptions)
      .where(
        and(
          eq(descriptions.tenantId, config.tenantId),
          inArray(descriptions.parentId, slice),
        ),
      )
      .groupBy(descriptions.parentId)
      .all()) as { parentId: string | null; count: number }[];
    for (const row of rows) {
      if (row.parentId !== null) actualByParentId.set(row.parentId, row.count);
    }
  }

  const now = Date.now();
  const groups: { read: DescriptionAsRead; statements: BatchItem<"sqlite">[] }[] = [];
  let reconciled = 0;
  for (const parent of parents) {
    const actualCount = actualByParentId.get(parent.id) ?? 0;
    if (actualCount === parent.childCount) continue;
    const version = nextVersion(parent.updatedAt, now);
    const statements: BatchItem<"sqlite">[] = [];
    groups.push({ read: { id: parent.id, version: parent.updatedAt }, statements });

    statements.push(
      db
        .update(descriptions)
        .set({ childCount: actualCount, updatedAt: version, updatedBy: config.userId })
        .where(
          and(
            eq(descriptions.tenantId, config.tenantId),
            eq(descriptions.id, parent.id),
            eq(descriptions.updatedAt, parent.updatedAt),
          ),
        ),
    );
    statements.push(
      composeJournalEntry(db, {
        recordId: parent.id,
        recordType: "description",
        userId: config.userId,
        kind: "update",
        diff: { childCount: { old: parent.childCount, new: actualCount } },
        runId: config.runId,
        now: version,
      }),
    );
    reconciled++;
  }

  // Submit in bounded slices of whole update+journal PAIRS — a pair never
  // splits across batches, so effect + journal still land together.
  // Each slice opens with a guard that its containers are still at the
  // versions read; a write in between fails the slice, and the step runs
  // again from a fresh read.
  for (const slice of chunk(groups, REVERT_BATCH_SIZE)) {
    if (slice.length === 0) continue;
    await db.batch([
      composeRevertHoldsGuard(db, config),
      descriptionsAsReadGuard(db, config.tenantId, slice.map((g) => g.read)),
      ...slice.flatMap((g) => g.statements),
    ] as [any, ...any[]]);
  }
  return { reconciled };
}

/**
 * Terminal step: write the WRITE-DERIVED counts the Workflow accumulated,
 * store the revert report artefact (spec §4 — "reverted N / kept M —
 * edited since import"), stamp its pointer on the run, and mark the run
 * `complete`. The target's `reverted_by_run_id` was stamped ATOMICALLY at
 * mint time (the double-submit mutex; see `mintRevertRun`), so no terminal
 * stamp is needed here.
 */
export async function finalizeRevertRun(
  db: DrizzleD1Database<any>,
  store: StagingStore,
  config: RevertConfig,
  counts: RevertCounts,
  keptRecords: readonly KeptRecord[] = [],
): Promise<void> {
  // A step repeated after its write was committed has nothing left to do.
  const run = await db.select({ status: stewardshipRuns.status }).from(stewardshipRuns).where(eq(stewardshipRuns.id, config.runId)).get();
  if (run?.status === "complete") return;
  // As every step that writes: hold the target and run again, so that a
  // Workflow restarted at this step after it errored can finish.
  await resumeRevertStep(db, config);
  const reverted = counts.deleted + counts.restored + counts.reinserted;
  const kept = counts.skippedEdited + counts.skippedForeignChildren + counts.skippedOpenThread + (counts.skippedOpenQuery ?? 0) + (counts.skippedPreservationObject ?? 0) + counts.skippedConflict + (counts.skippedGone ?? 0) + (counts.skippedShared ?? 0) + (counts.skippedNoRoom ?? 0);
  const report = {
    kind: "revert" as const,
    runId: config.runId,
    targetRunId: config.targetRunId,
    generatedAt: Date.now(),
    reverted,
    kept,
    counts,
    // The fields a ruling's revert kept, by their records' codes.
    ...(config.ruling ? { keptRecords } : {}),
  };
  const reportKey = stagingKey.revertReport(config.tenantId, config.runId);
  await store.put(reportKey, JSON.stringify(report, null, 2), {
    contentType: "application/json; charset=utf-8",
  });

  await db.batch([
    composeRevertHoldsGuard(db, config),
    db
      .update(stewardshipRuns)
      .set({
        status: "complete",
        completedAt: Date.now(),
        recordCounts: JSON.stringify(counts),
        reportArtifact: reportKey,
        currentStep: "finalize",
        currentStepCompletedAt: Date.now(),
        lastHeartbeatAt: Date.now(),
      })
      .where(eq(stewardshipRuns.id, config.runId)),
  ]);
}

/**
 * The reference codes of the descriptions `targetRunId` created that a
 * cataloguing volume is anchored to, which a revert of it would delete.
 */
export async function anchoredDescriptionsOfRun(
  db: DrizzleD1Database<any>,
  tenantId: string,
  targetRunId: string,
): Promise<string[]> {
  const rows = await db
    .selectDistinct({ code: descriptions.referenceCode })
    .from(changelog)
    .innerJoin(descriptions, and(eq(descriptions.id, changelog.recordId), eq(descriptions.tenantId, tenantId)))
    .innerJoin(volumes, and(eq(volumes.descriptionId, descriptions.id), eq(volumes.tenantId, tenantId)))
    .where(and(eq(changelog.runId, targetRunId), eq(changelog.recordType, "description"), eq(changelog.kind, "create")))
    .orderBy(descriptions.referenceCode)
    .all();
  return rows.map((r) => r.code);
}

export interface MintRevertRunInput {
  tenantId: string;
  userId: string;
  message: string;
  justification?: string | null;
  /** The run to revert (import, bulk or an earlier revert). */
  targetRunId: string;
  now?: number;
}

/**
 * The revertable-target predicate, shared by the conditional insert and
 * the linkage flip: the target must be this tenant's, complete, not
 * already reverted, and an import, a bulk run or a revert (reverting a
 * revert is allowed — it re-applies the original; spec §2). A target that
 * applied a ruling must have no other run of that ruling unfinished,
 * besides the revert run `self` this batch has just inserted; and it may
 * have ended in error, as long as it changed something, so that no change
 * it made is left that nobody can undo.
 */
function revertableTarget(input: { tenantId: string; targetRunId: string }, self: string) {
  return and(
    eq(stewardshipRuns.id, input.targetRunId),
    eq(stewardshipRuns.tenantId, input.tenantId),
    sql`(${stewardshipRuns.status} = 'complete' OR (${stewardshipRuns.status} = 'error' AND ${stewardshipRuns.taskId} IS NOT NULL
      AND EXISTS (SELECT 1 FROM changelog c WHERE c.run_id = ${input.targetRunId})))`,
    isNull(stewardshipRuns.revertedByRunId),
    inArray(stewardshipRuns.kind, ["import", "revert", "bulk"]),
    sql`(${stewardshipRuns.taskId} IS NULL OR NOT ${rulingRunActiveSql(sql`${stewardshipRuns.taskId}`, self)})`,
  );
}

/**
 * Mint the `kind='revert'` run (`pending`) pointing at the target and
 * stamp the target's `reverted_by_run_id` — atomically, in ONE `db.batch`,
 * and BOTH conditioned on the target still being revertable. That
 * condition is the double-submit mutex: two reverts racing past the
 * route's read both reach this batch, but only the first sees an
 * un-reverted target — the loser's conditional insert selects zero rows
 * and its conditional flip matches zero rows, so it mints NOTHING and
 * returns null (the caller surfaces `alreadyReverted` and must NOT launch
 * a Workflow). The run insert is an INSERT … SELECT reading FROM the
 * target row itself — the select yields one row while the target is
 * revertable and zero rows otherwise, which is the condition; the flip
 * then stamps the target. `assertRunMessage` (spec §2) fires before any
 * write.
 */
export async function mintRevertRun(
  db: DrizzleD1Database<any>,
  input: MintRevertRunInput,
): Promise<{ runId: string } | null> {
  assertRunMessage(input.message);

  const id = crypto.randomUUID();
  const now = input.now ?? Date.now();
  const predicate = revertableTarget(input, id);

  // Selection mirrors stewardship_runs' full column list (the builder
  // validates key parity with the table definition).
  const insertRun = db.insert(stewardshipRuns).select(
    db
      .select({
        id: sql`${id}`.as("id"),
        tenantId: sql`${input.tenantId}`.as("tenant_id"),
        federationId: sql`null`.as("federation_id"),
        kind: sql`'revert'`.as("kind"),
        message: sql`${input.message}`.as("message"),
        justification: sql`${input.justification ?? null}`.as("justification"),
        userId: sql`${input.userId}`.as("user_id"),
        status: sql`'pending'`.as("status"),
        revertsRunId: sql`${input.targetRunId}`.as("reverts_run_id"),
        revertedByRunId: sql`null`.as("reverted_by_run_id"),
        profileId: sql`null`.as("profile_id"),
        profileVersion: sql`null`.as("profile_version"),
        sourceArtifact: sql`null`.as("source_artifact"),
        reportArtifact: sql`null`.as("report_artifact"),
        recordCounts: sql`null`.as("record_counts"),
        // A revert accepts nothing — the acceptances belong to the
        // import run it compensates (0066).
        acceptedFindings: sql`null`.as("accepted_findings"),
        workflowInstanceId: sql`null`.as("workflow_instance_id"),
        currentStep: sql`null`.as("current_step"),
        stepsCompleted: sql`0`.as("steps_completed"),
        totalSteps: sql`0`.as("total_steps"),
        currentStepStartedAt: sql`null`.as("current_step_started_at"),
        currentStepCompletedAt: sql`null`.as("current_step_completed_at"),
        lastHeartbeatAt: sql`null`.as("last_heartbeat_at"),
        errorMessage: sql`null`.as("error_message"),
        startedAt: sql`null`.as("started_at"),
        completedAt: sql`null`.as("completed_at"),
        createdAt: sql`${now}`.as("created_at"),
        taskId: stewardshipRuns.taskId,
      })
      .from(stewardshipRuns)
      .where(predicate),
  );

  const flip = db
    .update(stewardshipRuns)
    .set({ revertedByRunId: id })
    .where(predicate)
    .returning({ id: stewardshipRuns.id });

  // Insert precedes flip so the insert reads the target while it is still
  // un-reverted; the batch is a transaction, so both see one consistent
  // snapshot and land together or not at all (spec §2 mutability).
  // The flip's own answer says whether the target was taken: a read after
  // the batch could fail, and leave the revert written and never started.
  const [, taken] = (await db.batch([insertRun, flip] as [any, ...any[]])) as [unknown, { id: string }[]];
  return taken.length === 1 ? { runId: id } : null;
}

/** Whether a run is one a revert can be asked for, by its state alone (`revertableTarget`). */
export async function isRevertable(db: DrizzleD1Database<any>, run: { id: string; status: string; taskId: string | null; revertedByRunId: string | null }): Promise<boolean> {
  if (run.revertedByRunId) return false;
  return run.status === "complete" || (run.taskId !== null && run.status === "error" && (await countChanged(db, run.id)) > 0);
}

/**
 * Mark the revert run `error` with `message`, and when it has written
 * nothing (no journal row carries its id), let its target go in the same
 * batch, so that a later revert can run; a revert that wrote something
 * keeps its target. The Workflow calls it on every refusal and error,
 * with its instance id; without one, for a Workflow whose start was not
 * confirmed, a run that a Workflow has taken up is left to it, and so is
 * a completed one (`failRulingRun`).
 */
export async function failRevertRun(db: DrizzleD1Database<any>, revertRunId: string, message: string, instanceId?: string): Promise<void> {
  await failRulingRun(db, revertRunId, message, instanceId);
}

// @version v0.12.0
