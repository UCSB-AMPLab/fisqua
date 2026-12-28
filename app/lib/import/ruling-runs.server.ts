/**
 * Stewardship runs that apply a ruling — who opens them, and one at a time
 *
 * This module deals with the runs that hold a query task
 * (`stewardship_runs.task_id`): a `bulk` run, which applies the task's
 * approved name-form ruling to the records, and the revert of one. Two
 * rules about them are needed by the run pages, the query's page, the
 * records' history and the revert:
 *
 *   - Who opens one. A run without a task belongs to the imports area.
 *     A run with one belongs to the area of its task, `records` or
 *     `authorities` (`runArea`): whoever works in that area opens it,
 *     and whoever administers it may revert it, whether or not they
 *     work in imports. The imports area alone does not open it, since it
 *     names a person or a place as the archive writes them. The area has
 *     to be one the workspace has: imports, or authorities.
 *   - One at a time. While a run of a ruling is pending or running, no
 *     other run of the same ruling starts, neither an application nor a
 *     revert (`rulingRunActiveSql`). A ruling given to a group of
 *     queries in one move is one ruling: a run started from any of the
 *     tasks it was given to counts for all of them.
 *   - An error is final. A run is taken up by one Workflow, once, and
 *     every write of it asks that the run be running in that Workflow
 *     (`goesOnSql`), so one restarted after the run ended changes
 *     nothing. The person reverts what an application changed or applies
 *     the ruling again, and reverts again after a revert that failed.
 *   - Only what the person may change back. A run can have changed
 *     records the federation shares, which only its stewards change. The
 *     revert of such a run is theirs (`changedSharedRecords`), so that it
 *     is never spent on fields it has to leave.
 *   - A run nobody started, or nobody could end. A run is written before
 *     its Workflow is started. If the Worker stops in between, the run
 *     stays pending and would block its ruling, or for the revert of an
 *     import, the import; and if the database does not answer while the
 *     failure of a run is recorded, the run stays running. Once a run of
 *     any kind has been pending for `UNSTARTED_MS`, or one of a ruling or
 *     a revert has had no step for `STALLED_MS`, an administrator can
 *     discard it (`discardRun`): it ends in error, a revert lets its run
 *     go as `failRulingRun` says, and a Workflow that is started or goes
 *     on after all refuses it. The revert of an import is not discarded
 *     once it changed a record: the import would stay held by a revert
 *     that cannot go on. Its Workflow is restarted instead.
 *
 * @version v0.12.0
 */
import { and, eq, isNotNull, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { Tenant, User } from "../../context";
import { stewardshipRuns } from "../../db/schema";
import { isFederationSteward } from "../federation.server";
import { canAdministerArea, canWorkInArea } from "../user-access.server";

export type RunArea = "imports" | "records" | "authorities";

/** The area a run belongs to: its task's, or imports when it has none. */
export function runArea(taskKind: string | null): RunArea {
  if (taskKind === null) return "imports";
  return taskKind.startsWith("records.") ? "records" : "authorities";
}

const hasArea = (tenant: Pick<Tenant, "importsEnabled" | "authoritiesEnabled">, area: RunArea): boolean =>
  area === "imports" ? tenant.importsEnabled : area === "authorities" ? tenant.authoritiesEnabled : true;

/** Whether the person opens a run whose task is of this kind (null: a run without a task). */
export const mayOpenRun = (user: User, tenant: Tenant, taskKind: string | null): boolean =>
  hasArea(tenant, runArea(taskKind)) && canWorkInArea(user, runArea(taskKind));

/** Whether the person may revert such a run. */
export const mayRevertRun = (user: User, tenant: Tenant, taskKind: string | null): boolean =>
  hasArea(tenant, runArea(taskKind)) && canAdministerArea(user, runArea(taskKind));

/** Whether a run of the ruling of task `taskId` is pending or running, besides run `except`. */
export function rulingRunActiveSql(taskId: SQL, except?: string): SQL {
  return sql`EXISTS (
    SELECT 1 FROM stewardship_runs active
    WHERE active.status IN ('pending', 'running') AND active.id != ${except ?? ""}
      AND (active.task_id = ${taskId} OR active.task_id IN (
        SELECT q.task_id FROM query_tasks q
        WHERE q.ruled_with = (SELECT own.ruled_with FROM query_tasks own WHERE own.task_id = ${taskId})
      ))
  )`;
}

/** Whether run `runId` is running in the Workflow `instanceId`: asked in every write of a run of a ruling (module header). */
export const goesOnSql = (runId: string, instanceId: string): SQL =>
  sql`EXISTS (SELECT 1 FROM stewardship_runs own WHERE own.id = ${runId} AND own.status = 'running' AND own.workflow_instance_id = ${instanceId})`;

/**
 * How the Workflow step that calls `failRulingRun` is retried: for an
 * hour and a half, so that a run does not stay unfinished, with its
 * ruling held, because the database was not answering when it failed.
 */
export const FAIL_STEP = { retries: { limit: 90, delay: "1 minute", backoff: "constant" } } as const;

/**
 * End a run of a ruling, or a revert of any kind, in error, and let go of the run it was to revert,
 * if any, in the same batch. A run that has already ended is left as it
 * is, and so is one that another Workflow than `instanceId` took up;
 * without `instanceId`, for a Workflow that could not be started, one
 * that any took up. The revert of a ruling's run lets its target go
 * whatever it wrote: it restores each field by its value, so the next one
 * does the rest. The revert of an import lets it go only when it wrote
 * nothing, so that no other revert acts on a partly reverted import.
 */
export async function failRulingRun(db: DrizzleD1Database<any>, runId: string, message: string, instanceId?: string): Promise<void> {
  await db.batch([
    db
      .update(stewardshipRuns)
      .set({ status: "error", errorMessage: message, completedAt: Date.now(), recordCounts: countsAtEnd })
      .where(
        and(
          eq(stewardshipRuns.id, runId),
          sql`${stewardshipRuns.status} IN ('pending', 'running')`,
          sql`(${stewardshipRuns.workflowInstanceId} IS NULL OR ${stewardshipRuns.workflowInstanceId} = ${instanceId ?? ""})`,
        ),
      ),
    composeLetGo(db, runId),
  ]);
}

/**
 * The counts of a run that ends in error. For a run of a ruling they are
 * those of its last recorded step, which can be fewer records than it
 * wrote, so the records changed or restored are counted from its journal.
 */
const countsAtEnd = sql`CASE
  WHEN stewardship_runs.task_id IS NOT NULL AND (stewardship_runs.record_counts IS NOT NULL OR EXISTS (SELECT 1 FROM changelog c WHERE c.run_id = stewardship_runs.id))
  THEN json_set(COALESCE(stewardship_runs.record_counts, '{}'), CASE stewardship_runs.kind WHEN 'bulk' THEN '$.changed' ELSE '$.restored' END,
    (SELECT COUNT(*) FROM changelog c WHERE c.run_id = stewardship_runs.id AND c.kind IN ('update', 'link')))
  ELSE stewardship_runs.record_counts END`;

/** Clear the stamp of the run a revert was to revert, once that revert is in error and may let it go (`failRulingRun`). */
const composeLetGo = (db: DrizzleD1Database<any>, runId: string) =>
  db
    .update(stewardshipRuns)
    .set({ revertedByRunId: null })
    .where(and(eq(stewardshipRuns.revertedByRunId, runId), sql`EXISTS (SELECT 1 FROM stewardship_runs r WHERE r.id = ${runId} AND r.status = 'error'
      AND (r.task_id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM changelog c WHERE c.run_id = r.id)))`));

/** `rulingRunActiveSql`, asked now. */
export async function rulingRunActive(db: DrizzleD1Database<any>, taskId: string): Promise<boolean> {
  const row = await db.get<{ active: number }>(sql`SELECT ${rulingRunActiveSql(sql`${taskId}`)} AS active`);
  return Number(row?.active ?? 0) === 1;
}

/** Whether the run changed a person or place the federation shares, as they stand. */
export async function changedSharedRecords(db: DrizzleD1Database<any>, runId: string): Promise<boolean> {
  const row = await db.get<{ found: number }>(sql`SELECT (
    EXISTS (SELECT 1 FROM changelog c JOIN entities e ON e.id = c.record_id
      WHERE c.run_id = ${runId} AND c.record_type = 'entity' AND e.tenant_id IS NULL AND e.merged_into IS NULL)
    OR EXISTS (SELECT 1 FROM changelog c JOIN places p ON p.id = c.record_id
      WHERE c.run_id = ${runId} AND c.record_type = 'place' AND p.tenant_id IS NULL AND p.merged_into IS NULL)
  ) AS found`);
  return Number(row?.found ?? 0) === 1;
}

/** Whether the revert of the run is for the federation's stewards, and the person is none. */
export const isForStewards = async (db: DrizzleD1Database<any>, user: User, tenant: Tenant, runId: string): Promise<boolean> =>
  (await changedSharedRecords(db, runId)) && !(await isFederationSteward(db, user, tenant));

/** How long a run waits for its Workflow before it can be discarded. */
export const UNSTARTED_MS = 5 * 60_000;
/** How long a run of a ruling, or a revert, goes without a step before it can be discarded: twice what `FAIL_STEP` takes. */
export const STALLED_MS = 3 * 3_600_000;

/** The message of a discarded run; an import or its revert that has it is not taken up. */
export const DISCARDED = "discarded: its Workflow was not started, or stopped";

/** Whether the run was not discarded: asked in every write that marks a run without a ruling running, which can take up one in error again. */
export const notDiscardedSql = (runId: string): SQL =>
  sql`NOT EXISTS (SELECT 1 FROM stewardship_runs own WHERE own.id = ${runId} AND own.status = 'error' AND own.error_message = ${DISCARDED})`;

/** Whether a run is still waiting for a Workflow that should have been started (module header). */
export const isUnstarted = (run: { status: string; workflowInstanceId: string | null; createdAt: number }, now = Date.now()): boolean =>
  run.status === "pending" && run.workflowInstanceId === null && run.createdAt <= now - UNSTARTED_MS;

/** Whether a run of a ruling, or a revert, is still running with no step for longer than its Workflow would try (module header); the revert of an import is then discarded only if it `changedNothing`. */
export const isStalled = (run: { kind: string; taskId: string | null; status: string; lastHeartbeatAt: number | null }, now = Date.now()): boolean =>
  (run.taskId !== null || run.kind === "revert") && run.status === "running" && run.lastHeartbeatAt !== null && run.lastHeartbeatAt <= now - STALLED_MS;

const noJournal = (runId: SQL): SQL => sql`NOT EXISTS (SELECT 1 FROM changelog c WHERE c.run_id = ${runId})`;

/** Whether the run has not changed any record. */
export async function changedNothing(db: DrizzleD1Database<any>, runId: string): Promise<boolean> {
  const row = await db.get<{ none: number }>(sql`SELECT ${noJournal(sql`${runId}`)} AS none`);
  return Number(row?.none ?? 0) === 1;
}

/** Discard a run that `isUnstarted` or `isStalled`, and let go of the run it was to revert; false when it is neither, or no longer, or is the revert of an import that changed a record. */
export async function discardRun(db: DrizzleD1Database<any>, tenantId: string, runId: string, now = Date.now()): Promise<boolean> {
  const [discarded] = await db.batch([
    db
      .update(stewardshipRuns)
      .set({ status: "error", errorMessage: DISCARDED, completedAt: now, recordCounts: countsAtEnd })
      .where(
        and(
          eq(stewardshipRuns.id, runId),
          eq(stewardshipRuns.tenantId, tenantId),
          or(
            and(
              eq(stewardshipRuns.status, "pending"),
              isNull(stewardshipRuns.workflowInstanceId),
              lte(stewardshipRuns.createdAt, now - UNSTARTED_MS),
            ),
            and(eq(stewardshipRuns.status, "running"), or(isNotNull(stewardshipRuns.taskId), and(eq(stewardshipRuns.kind, "revert"), noJournal(sql`stewardship_runs.id`))), lte(stewardshipRuns.lastHeartbeatAt, now - STALLED_MS)),
          ),
        ),
      )
      .returning({ id: stewardshipRuns.id }),
    composeLetGo(db, runId),
  ]);
  return discarded.length === 1;
}

// @version v0.12.0
