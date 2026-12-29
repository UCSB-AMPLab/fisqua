/**
 * Import Revert Workflow
 *
 * This workflow deals with reverting a completed run as a durable
 * Cloudflare Workflow (stewardship record spec §4): walk the target run's
 * journal in the derived reverse order (restores, then leaf-first deletes,
 * then root-first re-inserts, then container reconciliation), apply the
 * `updated_at` edited-since test per row (skip-and-report, never force),
 * journal every compensating write under the revert run in the same
 * `db.batch`, and drive the owning `stewardship_runs` row through the
 * export_runs-shaped lifecycle. The target's `reverted_by_run_id` is
 * stamped atomically at mint (the mutex), not here; a refused or failed
 * revert lets it go (`failRevertRun`, or for a ruling's run
 * `failRulingRun`, in a step retried for longer). Whole-run only; no
 * merge; revert-of-revert re-applies the original. A run that applied a
 * ruling is reverted by value instead, fifty of its journal rows at a
 * time (`processValueBatch`).
 *
 * The class is bound in wrangler.jsonc as IMPORT_REVERT
 * (class_name: ImportRevertWorkflow) and re-exported from
 * workers/app.ts so the Workflows runtime can resolve it.
 *
 * @version v0.12.0
 */

import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { getStagingStore } from "../lib/import/staging.server";
import { recordRunStepEnd, recordRunStepStart } from "../lib/import/commit.server";
import {
  REVERT_BATCH_SIZE,
  ImportRevertConfigError,
  failRevertRun,
  finalizeRevertRun,
  loadRevertConfig,
  processDeleteBatch,
  processReinsertBatch,
  processRestoreBatch,
  processValueBatch,
  reconcileContainers,
  type RevertCounts,
} from "../lib/import/revert.server";
import { FAIL_STEP, failRulingRun } from "../lib/import/ruling-runs.server";
import type { KeptRecord } from "../lib/queries/apply-run.server";

export interface ImportRevertParams {
  /** The kind='revert' stewardship_runs row this workflow drives. */
  runId: string;
  /** Whether the person reverting is a steward of the federation; given for the revert of a run that applied a ruling, or reverted one, and for no other. */
  steward?: boolean;
}

/** Split a list into fixed-size batches (documented at REVERT_BATCH_SIZE). */
function batches<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += REVERT_BATCH_SIZE) {
    out.push(items.slice(i, i + REVERT_BATCH_SIZE));
  }
  return out;
}

export class ImportRevertWorkflow extends WorkflowEntrypoint<
  Env,
  ImportRevertParams
> {
  async run(event: WorkflowEvent<ImportRevertParams>, step: WorkflowStep) {
    const { runId } = event.payload;
    const db = drizzle(this.env.DB);
    const store = getStagingStore(this.env);

    try {
      // Step 1 — load the revert + target runs, read the target journal,
      // build the reverse-order plan, mark the run running. Step returns
      // are persisted by the runtime, so the plan survives retries.
      const config = await step.do("load-config", () =>
        loadRevertConfig(db, { runId, workflowInstanceId: event.instanceId, steward: event.payload.steward }),
      );

      // Write-derived counts, accumulated from step RETURNS (spec §4/§6).
      const executed: RevertCounts = {
        deleted: 0,
        restored: 0,
        reinserted: 0,
        skippedEdited: 0,
        skippedForeignChildren: 0,
        skippedOpenThread: 0,
        skippedOpenQuery: 0,
        skippedPreservationObject: 0,
        skippedConflict: 0,
      };

      // Each step's number in the run, so that one run again is counted once.
      let steps = 0;

      // Restores first (independent field writes on surviving rows).
      const restoreBatches = batches(config.restores);
      for (let i = 0; i < restoreBatches.length; i++) {
        const label = `restore-batch:${i + 1}/${restoreBatches.length}`;
        const done = ++steps;
        const r = await step.do(label, async () => {
          await recordRunStepStart(db, runId, label);
          const res = await processRestoreBatch(db, config, restoreBatches[i]);
          await recordRunStepEnd(db, runId, label, revertCountsAsRun({
            ...executed,
            restored: executed.restored + res.restored,
            skippedEdited: executed.skippedEdited + res.skippedEdited,
          }), done);
          return res;
        });
        executed.restored += r.restored;
        executed.skippedEdited += r.skippedEdited;
      }

      // A run that applied a ruling has no plan: its values are restored from its journal, batch by batch.
      const kept: KeptRecord[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < (config.ruling?.batches ?? 0); i++) {
        const label = `value-batch:${i + 1}/${config.ruling!.batches}`;
        const done = ++steps;
        const after: string | null = cursor;
        const r = await step.do(label, async () => {
          await recordRunStepStart(db, runId, label);
          const res = await processValueBatch(db, config, after);
          await recordRunStepEnd(db, runId, label, { ...withValues(executed, res) }, done);
          return res;
        });
        Object.assign(executed, withValues(executed, r));
        kept.push(...r.kept);
        cursor = r.next;
      }

      // Deletes next, leaf-first (the plan is pre-sorted depth DESC).
      const deleteBatches = batches(config.deletes);
      for (let i = 0; i < deleteBatches.length; i++) {
        const label = `delete-batch:${i + 1}/${deleteBatches.length}`;
        const done = ++steps;
        const r = await step.do(label, async () => {
          await recordRunStepStart(db, runId, label);
          const res = await processDeleteBatch(db, config, deleteBatches[i]);
          await recordRunStepEnd(db, runId, label, revertCountsAsRun({
            ...executed,
            deleted: executed.deleted + res.deleted,
            skippedEdited: executed.skippedEdited + res.skippedEdited,
            skippedForeignChildren:
              executed.skippedForeignChildren + res.skippedForeignChildren,
            skippedOpenThread: executed.skippedOpenThread + res.skippedOpenThread,
            skippedOpenQuery: (executed.skippedOpenQuery ?? 0) + res.skippedOpenQuery,
            skippedPreservationObject: (executed.skippedPreservationObject ?? 0) + res.skippedPreservationObject,
          }), done);
          return res;
        });
        executed.deleted += r.deleted;
        executed.skippedEdited += r.skippedEdited;
        executed.skippedForeignChildren += r.skippedForeignChildren;
        // A step that ran before a release that counts them returned no count.
        executed.skippedOpenThread += r.skippedOpenThread ?? 0;
        executed.skippedOpenQuery = (executed.skippedOpenQuery ?? 0) + (r.skippedOpenQuery ?? 0);
        executed.skippedPreservationObject = (executed.skippedPreservationObject ?? 0) + (r.skippedPreservationObject ?? 0);
      }

      // Re-inserts next, root-first (the plan is pre-sorted depth ASC).
      const reinsertBatches = batches(config.reinserts);
      for (let i = 0; i < reinsertBatches.length; i++) {
        const label = `reinsert-batch:${i + 1}/${reinsertBatches.length}`;
        const done = ++steps;
        const r = await step.do(label, async () => {
          await recordRunStepStart(db, runId, label);
          const res = await processReinsertBatch(db, config, reinsertBatches[i]);
          await recordRunStepEnd(db, runId, label, revertCountsAsRun({
            ...executed,
            reinserted: executed.reinserted + res.reinserted,
            skippedConflict: executed.skippedConflict + res.skippedConflict,
          }), done);
          return res;
        });
        executed.reinserted += r.reinserted;
        executed.skippedConflict += r.skippedConflict;
      }

      // Container reconciliation after the structural changes.
      await step.do("reconcile", async () => {
        await recordRunStepStart(db, runId, "reconcile");
        await reconcileContainers(db, config);
        await recordRunStepEnd(db, runId, "reconcile", config.ruling ? { ...executed } : revertCountsAsRun(executed), steps + 1);
      });

      // Terminal: write the accumulated counts + report, mark complete.
      await step.do("finalize", () => finalizeRevertRun(db, store, config, executed, kept));
    } catch (err) {
      const message =
        err instanceof ImportRevertConfigError
          ? err.message
          : err instanceof Error
            ? err.message
            : "Unknown import-revert error";
      // Mark the run errored and let its target go, so that a later
      // revert can run.
      if (event.payload.steward === undefined) await failRevertRun(db, runId, message, event.instanceId);
      else await step.do("mark-failed", FAIL_STEP, () => failRulingRun(db, runId, message, event.instanceId));
      // Re-throw so the Workflows dashboard shows the run as errored too.
      throw err;
    }
  }
}

/** The counts of the revert of a ruling's run with those of one more batch of values. */
function withValues(counts: RevertCounts, r: { restored: number; already: number; kept: readonly KeptRecord[] }): RevertCounts {
  const kept = (reason: KeptRecord["reason"]) => r.kept.filter((k) => k.reason === reason).length;
  return {
    ...counts,
    restored: counts.restored + r.restored,
    alreadyEarlier: (counts.alreadyEarlier ?? 0) + r.already,
    skippedEdited: counts.skippedEdited + kept("edited"),
    skippedGone: (counts.skippedGone ?? 0) + kept("gone"),
    skippedShared: (counts.skippedShared ?? 0) + kept("shared"),
    skippedNoRoom: (counts.skippedNoRoom ?? 0) + kept("no_room"),
  };
}

/**
 * Adapt revert counts to the `RunCounts` shape `recordRunStepEnd` accepts
 * for its heartbeat write. The heartbeat only surfaces progress; the
 * terminal `record_counts` are written by `finalizeRevertRun` from the
 * revert-native counts. `created`/`updated` carry the reverted totals so
 * an in-flight revert still shows advancing numbers.
 */
function revertCountsAsRun(counts: RevertCounts): {
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  rejected: number;
} {
  return {
    created: counts.deleted + counts.reinserted,
    updated: counts.restored,
    unchanged: 0,
    skipped:
      counts.skippedEdited + counts.skippedForeignChildren + counts.skippedOpenThread + (counts.skippedOpenQuery ?? 0) + (counts.skippedPreservationObject ?? 0) + counts.skippedConflict,
    rejected: 0,
  };
}

// @version v0.12.0
