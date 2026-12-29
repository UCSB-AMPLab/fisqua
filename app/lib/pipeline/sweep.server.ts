/**
 * Media Pipeline — Scheduled Sweep
 *
 * This module deals with the media pipeline's share of the scheduled
 * handler: the work that has to happen even when no runner calls back
 * and nobody starts a run. It runs with no request and no tenant, so
 * the statements that select its work are cross-tenant by design, and
 * every write that follows from them is scoped by the tenant read from
 * the row.
 *
 * `runPipelineSweep` does seven things and returns their counts:
 *
 *   1. Token expiry. One statement closes every open run but the
 *      preservation runs whose token has expired, in every tenant, with
 *      the same rule a late callback or a start-run request applies: a
 *      halted run keeps its status and halt error, a run whose volumes
 *      all reported with no error completes, any other run ends in
 *      error, keeping a dispatch error or recording `token_expired`. No
 *      volume row changes. A closed run holds nothing, but its volumes
 *      were already free once the token expired; the sweep records what
 *      happened. A second statement closes the expired preservation
 *      runs while the preservation hold is off; it is the only one that
 *      reads the hold. Its failure does not stop the rest of the sweep:
 *      the flags and the publications still run, and the failure is
 *      thrown after them, as a failure of the first two steps is.
 *   2. Truncated flags. Up to 20 run volumes whose flag list was too
 *      long for the callback and whose ingest has not finished are
 *      handed to `ingestTruncatedFlags`, oldest first, each under its
 *      own tenant, sharing one budget of 400 insert statements per tick.
 *      A retry that neither finishes nor stores a flag (the report is
 *      missing or unreadable) adds one to the row's
 *      `flags_ingest_attempts`; a row that reaches eight is no longer
 *      selected, so a report that will never be readable cannot keep
 *      the rows behind it waiting. The row keeps `flags_ingested_at`
 *      null, and its count records why it is no longer retried.
 *   3. Stalled publications. Up to 20 publications left in flight past
 *      their expiry, or failed because their copy was judged not made,
 *      across tenants, are handed to `resolveStalledPublication`, each
 *      with its own tenant's canonical store (`canonicalFor`): an
 *      expired claim is abandoned, and a copy is finished or failed by
 *      reading the canonical key; a failed copy whose own bytes turn
 *      out to be at the key is finished. Rows a person must decide, and
 *      rows visited eight times without a decision, are no longer
 *      selected. This step runs whatever happened
 *      in the first two, and its own failure is logged without touching
 *      their counts; a failure in the first two is still thrown, after
 *      it has run.
 *   4. Page changes. The manifests of the descriptions made from a
 *      volume published again after a retake are rebuilt where the
 *      publish request stopped (`resumePageChanges`), within the queries
 *      `pageChanges.budget` gives. Skipped without `pageChanges`.
 *   5. Queued retakes. The retake requests that waited are sent to the
 *      scanner, for up to five volumes that can take them
 *      (`sendDueRequests`), within a budget of D1 queries; the next sweep
 *      carries on.
 *   6. Page checks. The checks of prepared captured volumes that nothing
 *      else opened, 20 at most, those whose flags step 2 finished
 *      included (`sweepPageChecks`), and 20 checked volumes at most made
 *      ready that lacked something when their check ended.
 *   7. Capture previews. One run at most is started to delete the
 *      previews that published volumes no longer need (`startPreviewCleanups`), where
 *      `previewCleanups` is given. A failure of 4, 5, 6 or 7 is logged
 *      only.
 *
 * The sweep is idempotent: a second run over the same state changes
 * nothing. Where no scheduled handler runs, expired runs close at the
 * first late callback or chunk report, or at the tenant's next
 * start-run request, and truncated flags rely on the request's own
 * background ingest.
 *
 * @version v0.12.0
 */

import { and, asc, eq, isNull, lt, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { pipelineRunVolumes } from "../../db/schema";
import { ingestTruncatedFlags } from "./flags-ingest.server";
import { expirePreservationRuns, expireRun } from "./run-state.server";
import type { MediaObjectReader } from "./store.server";
import type { CanonicalManifestStore } from "./canonical.server";
import { resolveStalledPublications } from "./publish.server";
import { resumePageChanges, type ResumeDeps } from "../pages/apply.server";
import { sendDueRequests } from "../capture/retake-requests.server";
import { sweepPageChecks } from "./page-check.server";
import { startPreviewCleanups, type PreviewCleanupDeps } from "./preview-cleanup.server";

/** Run volumes whose flag ingest one tick retries. */
export const SWEEP_FLAG_ROWS = 20;
/** Volumes whose queued retake requests one tick sends. */
export const SWEEP_RETAKE_VOLUMES = 5;
/** D1 queries one sweep spends on them. */
export const SWEEP_RETAKE_QUERIES = 300;
/** Insert statements one tick may spend on flag ingest. */
export const SWEEP_FLAG_STATEMENTS = 400;
/** Retries without progress after which a row is no longer selected. */
export const SWEEP_FLAG_MAX_ATTEMPTS = 8;

export interface PipelineSweepDeps {
  db: DrizzleD1Database<any>;
  reader: MediaObjectReader;
  /** Epoch milliseconds. */
  now: number;
  workingBucket: string;
  /**
   * The canonical manifest store of a tenant, which its stalled
   * publications are checked against; null when the tenant's storage
   * destination is not set up.
   */
  canonicalFor: (tenantId: string) => Promise<CanonicalManifestStore | null>;
  /** The D1 queries the invocation has left, which the stalled publications stop at. */
  queriesLeft?: () => number;
  /** Where each tenant's description manifests go, and the D1 queries this tick may spend on them. */
  pageChanges?: { destinationFor: ResumeDeps["destinationFor"]; budget: () => number };
  /** What starting a run needs; without it no capture previews are deleted. */
  previewCleanups?: PreviewCleanupDeps;
}

export interface PipelineSweepCounts {
  expired: number;
  flagsAttempted: number;
  flagsCompleted: number;
  publicationsResolved: number;
  publicationsUnresolved: number;
  pageChangesDone: number;
  pageChangesLeft: number;
  retakesSent: number;
  checksOpened: number;
  cleanupsStarted: number;
}

export async function runPipelineSweep(deps: PipelineSweepDeps): Promise<PipelineSweepCounts> {
  const { db, now } = deps;
  let expired = 0;
  let flagsAttempted = 0;
  let flagsCompleted = 0;
  let earlierFailure: unknown = null;
  try {
    let preservationFailure: unknown;
    ({ expired, flagsAttempted, flagsCompleted, preservationFailure } = await expireAndIngestFlags(deps));
    earlierFailure = preservationFailure;
  } catch (err) {
    earlierFailure = err;
  }

  // 3. Stalled publications, whatever happened above.
  let publicationsResolved = 0;
  let publicationsUnresolved = 0;
  try {
    const out = await resolveStalledPublications({ db, canonicalFor: deps.canonicalFor, queriesLeft: deps.queriesLeft }, now);
    publicationsResolved = out.resolved;
    publicationsUnresolved = out.unresolved;
  } catch (err) {
    console.error(`pipeline sweep: publications failed: ${err instanceof Error ? err.name : "error"}`);
  }

  // 4. The manifests page changes still have to rebuild.
  let changes = { done: 0, left: 0 };
  if (deps.pageChanges) {
    try {
      changes = await resumePageChanges(
        // The time as each write is made, not the tick's: a query filed while the manifests were rebuilt is refused by it.
        { db, destinationFor: deps.pageChanges.destinationFor, now: Date.now },
        { budget: deps.pageChanges.budget() },
      );
    } catch (err) {
      console.error(`pipeline sweep: page changes failed: ${err instanceof Error ? err.name : "error"}`);
    }
  }

  // 5. Retake requests that waited for a publication.
  let retakesSent = 0;
  try {
    ({ sent: retakesSent } = await sendDueRequests({ db, now: () => now, newId: () => crypto.randomUUID() }, {
      limit: SWEEP_RETAKE_VOLUMES,
      budget: Math.min(SWEEP_RETAKE_QUERIES, deps.pageChanges?.budget() ?? SWEEP_RETAKE_QUERIES),
    }));
  } catch (err) {
    console.error(`pipeline sweep: queued retakes failed: ${err instanceof Error ? err.name : "error"}`);
  }

  // 6. Page checks nothing else opened, and checked volumes nothing else made ready.
  let checksOpened = 0;
  try {
    ({ opened: checksOpened } = await sweepPageChecks({ db, now: () => now, newId: () => crypto.randomUUID() }, { budget: deps.pageChanges?.budget }));
  } catch (err) {
    console.error(`pipeline sweep: page checks failed: ${err instanceof Error ? err.name : "error"}`);
  }

  // 7. The previews that published volumes no longer need.
  let cleanupsStarted = 0;
  if (deps.previewCleanups) {
    try {
      ({ started: cleanupsStarted } = await startPreviewCleanups(deps.previewCleanups, { max: 1, budget: deps.pageChanges?.budget }));
    } catch (err) {
      console.error(`pipeline sweep: preview clean-up failed: ${err instanceof Error ? err.name : "error"}`);
    }
  }

  if (earlierFailure !== null) throw earlierFailure;
  return {
    expired, flagsAttempted, flagsCompleted, publicationsResolved, publicationsUnresolved,
    pageChangesDone: changes.done, pageChangesLeft: changes.left, retakesSent, checksOpened, cleanupsStarted,
  };
}

async function expireAndIngestFlags(
  deps: PipelineSweepDeps,
): Promise<{ expired: number; flagsAttempted: number; flagsCompleted: number; preservationFailure: unknown }> {
  const { db, now } = deps;

  // 1. Token expiry, across tenants: every kind but preservation runs,
  // then preservation runs in a statement of their own, which reads the
  // preservation hold. A failure of that one is kept and returned, so
  // the other kinds, the flags and the publications still run before the
  // sweep throws it.
  const expiry = await expireRun(db, { allTenants: true }, now);
  let expired = Number((expiry as { meta?: { changes?: number } }).meta?.changes ?? 0);
  let preservationFailure: unknown = null;
  try {
    const preserved = await expirePreservationRuns(db, { allTenants: true }, now);
    expired += Number((preserved as { meta?: { changes?: number } }).meta?.changes ?? 0);
  } catch (err) {
    preservationFailure = err;
  }

  // 2. Truncated flags, across tenants, each ingested under its own.
  const pending = await db
    .select({ id: pipelineRunVolumes.id, tenantId: pipelineRunVolumes.tenantId })
    .from(pipelineRunVolumes)
    .where(
      and(
        eq(pipelineRunVolumes.flagsTruncated, true),
        isNull(pipelineRunVolumes.flagsIngestedAt),
        lt(pipelineRunVolumes.flagsIngestAttempts, SWEEP_FLAG_MAX_ATTEMPTS),
      ),
    )
    .orderBy(asc(pipelineRunVolumes.createdAt), asc(pipelineRunVolumes.id))
    .limit(SWEEP_FLAG_ROWS)
    .all();

  let budget = SWEEP_FLAG_STATEMENTS;
  let flagsAttempted = 0;
  let flagsCompleted = 0;
  for (const row of pending) {
    if (budget <= 0) break;
    flagsAttempted++;
    const result = await ingestTruncatedFlags(
      { db, reader: deps.reader, now: () => now, workingBucket: deps.workingBucket },
      { tenantId: row.tenantId, runVolumeId: row.id },
      { maxStatements: budget },
    );
    budget -= result.statements;
    if (result.complete) {
      flagsCompleted++;
    } else if (result.inserted === 0) {
      await db
        .update(pipelineRunVolumes)
        .set({ flagsIngestAttempts: sql`${pipelineRunVolumes.flagsIngestAttempts} + 1` })
        .where(
          and(
            eq(pipelineRunVolumes.id, row.id),
            eq(pipelineRunVolumes.tenantId, row.tenantId),
            isNull(pipelineRunVolumes.flagsIngestedAt),
          ),
        )
        .run();
    }
  }

  return { expired, flagsAttempted, flagsCompleted, preservationFailure };
}

// @version v0.12.0
