/**
 * Bulk Apply Workflow
 *
 * This workflow deals with applying an approved name-form ruling to the
 * records its query covers, as a durable Cloudflare Workflow. An
 * administrator starts it from the query's page; the step bodies live in
 * `app/lib/queries/apply-run.server.ts`. It marks the run running, takes
 * the records fifty at a time, and writes the run's report. Cloudflare
 * keeps what each step returned and runs a step that failed again, which
 * writes nothing twice. Once the run has ended in error, a Workflow that
 * is restarted changes nothing. The run is marked in error in a step of
 * its own, retried for longer than the others (`FAIL_STEP`).
 *
 * The class is bound in wrangler.jsonc as BULK_APPLY
 * (class_name: BulkApplyWorkflow) and re-exported from workers/app.ts so
 * the Workflows runtime can resolve it.
 *
 * @version v0.12.0
 */

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { recordRunStepEnd, recordRunStepStart } from "../lib/import/commit.server";
import { FAIL_STEP, failRulingRun } from "../lib/import/ruling-runs.server";
import { getStagingStore } from "../lib/import/staging.server";
import { applyBatch, finishBulkRun, loadBulkRun, type BulkCounts, type LeftTarget } from "../lib/queries/apply-run.server";

export interface BulkApplyParams {
  /** The kind='bulk' stewardship_runs row this workflow drives. */
  runId: string;
}

export class BulkApplyWorkflow extends WorkflowEntrypoint<Env, BulkApplyParams> {
  async run(event: WorkflowEvent<BulkApplyParams>, step: WorkflowStep) {
    const { runId } = event.payload;
    const db = drizzle(this.env.DB);
    const store = getStagingStore(this.env);
    try {
      const config = await step.do("load-config", () => loadBulkRun(db, store, { runId, workflowInstanceId: event.instanceId }));
      const counts: BulkCounts = { changed: 0, done: 0, left: 0 };
      const leftOut: LeftTarget[] = [];
      // Each step's number in the run, so that one run again is counted once.
      let steps = 0;
      for (let i = 0; i < config.steps; i++) {
        const label = `apply-batch:${i + 1}/${config.steps}`;
        const done = ++steps;
        const r = await step.do(label, async () => {
          await recordRunStepStart(db, runId, label);
          const res = await applyBatch(db, store, config, i);
          await recordRunStepEnd(db, runId, label, { changed: counts.changed + res.changed, done: counts.done + res.done, left: counts.left + res.left }, done);
          return res;
        });
        counts.changed += r.changed;
        counts.done += r.done;
        counts.left += r.left;
        leftOut.push(...r.leftOut);
      }
      await step.do("finalize", () => finishBulkRun(db, store, config, counts, leftOut));
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown error while applying the ruling";
      await step.do("mark-failed", FAIL_STEP, () => failRulingRun(db, runId, message, event.instanceId));
      // Re-throw so the Workflows dashboard shows the run as errored too.
      throw err;
    }
  }
}

// @version v0.12.0
