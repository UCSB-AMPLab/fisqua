/**
 * Digitization Screens — What the Volumes Screen and the Queue Read
 *
 * This module deals with the reads behind the Digitization section:
 * who may see each screen, the volumes a tenant's scanner handed over,
 * and the capture QC queue with the people a volume can be assigned to.
 * Every read is scoped to the request's tenant; nothing here writes.
 * Assigning a volume's review is `assignQcReviewAction`
 * (`qc-tasks.server.ts`), which the queue posts to.
 *
 * `captureAccess` answers who the user is to capture work on the tenant.
 * A manager administers it: whoever passes the digitization area, or a
 * steward of the tenant's federation; only a manager makes, replaces or
 * revokes the scanner token. A worker does the
 * work: every manager, and a federation staff grant (`canWorkInArea`).
 * Workers open Volumes, the whole capture QC queue, Retakes, the
 * digitization queue and the Scanner screen, decide on and assign any
 * volume, start its review run (`isQcWorker` in `qc.server.ts`). `reviewer` says whether the
 * user is the doer or named reviewer of any of the tenant's volumes'
 * capture QC reviews (`qc-people.server.ts`), who
 * opens the queue and Retakes for their own volumes only. Its reads are
 * retried while D1 refuses them as overloaded (`retryD1Read`); the
 * assignment read is logged as `capture_reviewer_assignment`.
 *
 * `loadCaptureVolumes` lists one row per reference code the tenant's
 * scanner (or the registration command) handed over, each with the
 * delivery the status call would report for it (`statusRows`: the one
 * that holds the volume, or the latest when none does), the pipeline
 * volume and its description's title, the latest run that named it
 * (`readLatestRuns`), the holding delivery's decision set and the
 * doer of its capture QC review, and, on a retake whose approvals were carried over
 * (`carried_from`), how many openings it brought back changed and still
 * to review again (`countUnchangedRejections` leaves out a rejected one
 * brought back unchanged). Its
 * state is the one the unit is told
 * (`captureLinkState`), mapped to the screen's states (`screens.ts`). A
 * refused handover carries the rule of its first problem, which the page
 * shows translated; a failed run carries the message the run recorded
 * for the volume (`readRunError`), or the status call's sentence when it
 * recorded none. A first delivery whose decision set has not been sent
 * carries the advice to keep the volume at hand (`adviceLine`). Rows are
 * ordered by handover, newest first.
 *
 * Each row also carries what a steward needs to process and publish it:
 * its collection (the level whose settings it takes, null while none
 * has settings), whether it is restricted, whether it can be processed
 * only as part of that level's sample, since when it is being processed,
 * its page check with the pages flagged in it and the person it is given
 * to, and from when it can be published. A run's spec link has to have
 * expired and the run to have closed before a volume of it is published.
 * What is known of the processing is read in one statement for all the
 * volumes a run has reported (`readProcessed`), which counts the flagged
 * pages of the unfinished checks only, from their open flags.
 *
 * `loadVolumeScreenStates` gives the same screen state for a handful
 * of named volumes without reading the whole tenant: it reads only those
 * volumes' reference codes, runs, decision sets and review runs, and
 * none of the problem details, reviewers or earlier handovers. The user
 * detail page uses it for the volumes one person reviews. Both readers
 * share `readStatusDeliveries`, `readHolderSets` and
 * `deriveScreenState`, so the two cannot disagree on a volume's state.
 * `loadReferenceScreenStates` does the same for reference codes, with
 * when the reported delivery was received; the digitization queue reads
 * its entries' states through it, including a ref whose only handover
 * has no pipeline volume.
 *
 * `loadCaptureQueue` keeps the volumes waiting for capture review that
 * have a pipeline volume to review (`queuedVolume`): those registered,
 * preparing review images or in capture QC, and those with retakes
 * requested whose holding delivery still has undecided openings, which
 * stay under review while the unit is already asked for the retakes. A
 * volume with retakes requested and every opening decided is on Retakes
 * only. A user who is not a worker sees only the volumes assigned to
 * them. Each row carries whether it can be reviewed now
 * (`queueReadinessFor`): from its screen state, or, with retakes
 * requested, from its holding delivery's review images, as for a volume
 * in capture QC. The ready rows come first (`sortQueue`), newest
 * handover first within each group. `loadCaptureVolumes` gives each row
 * that review step for the queue to read.
 * `loadReviewerCandidates`
 * lists who may be given a volume's review, as `assignQcReviewAction`
 * allows: the tenant's own users (archive staff), then the other people
 * holding a membership in its federation, under the federation's name,
 * each only with a standing in the workspace (`loadEffectiveStandings`).
 *
 * @version v0.12.0
 */

import { loadEffectiveStandings } from "../standings";
import { readQcDoers, readQcVolumesOf, readVolumesUnderReview } from "./qc-people.server";
import { and, asc, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import {
  captureDeliveries,
  captureQcSets,
  descriptions,
  federationMemberships,
  federations,
  pipelineRunVolumes,
  pipelineVolumes,
  users,
} from "../../db/schema";
import type { Tenant, User } from "../../context";
import type { CaptureDeliveryState, CaptureLinkState } from "../validation/enums";
import { isFederationSteward } from "../federation.server";
import { retryD1Read, type D1Site } from "../d1-overload";
import { canAdministerArea, canWorkInArea } from "../user-access.server";
import { readLatestRuns, readProblems, statusRows, type StatusRow } from "./link.server";
import { openingAskedSql } from "./reopen.server";
import { countUnchangedRejections } from "./retakes.server";
import { captureLinkState, type StatusRun } from "./status";
import { PAGE_CHECK_KIND, PAGE_CHECK_SUBJECT } from "../tasks/kinds/page-check.server";
import { latestCheckIdSql, nearestScopeSql, onlyNewRunSql, settingsCurrentSql } from "../pipeline/settings-sql";
import {
  nextStepOf,
  queuedVolume,
  queueReadinessFor,
  reviewReadinessOf,
  screenStateFor,
  sortQueue,
  type NextStep,
  type ProcessedFacts,
  type QueueReadiness,
  type ReviewStep,
  type ScreenState,
} from "./screens";
import { federationHasReviewBucket, readLatestReviewRuns, type LatestReviewRun } from "./review-run.server";

/** Ids per `IN (...)` read, under D1's 100 bound parameters. */
const READ_CHUNK = 50;

function chunks<T>(values: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += size) out.push(values.slice(i, i + size));
  return out;
}

export interface CaptureAccess {
  /** Administers capture work: passes the digitization area, or is a steward of the tenant's federation. */
  manager: boolean;
  /** Does capture work: every manager, and a federation staff grant. */
  worker: boolean;
  /** The doer or named reviewer of at least one of the tenant's volumes' capture QC reviews (`qc-people.server.ts`). */
  reviewer: boolean;
}

export async function captureAccess(
  db: DrizzleD1Database<any>,
  tenant: Tenant,
  user: User,
  site: Omit<D1Site, "read"> = {},
): Promise<CaptureAccess> {
  const manager =
    canAdministerArea(user, "digitization") || (await isFederationSteward(db, user, tenant, site));
  const worker = manager || canWorkInArea(user, "digitization");
  const assigned = await retryD1Read(
    () => readQcVolumesOf(db, tenant.id, user.id, 1),
    undefined,
    undefined,
    { ...site, read: "capture_reviewer_assignment" },
  );
  return { manager, worker, reviewer: assigned.length > 0 };
}

export interface CaptureVolumeRow {
  referenceCode: string;
  /** The pipeline volume; null while the handover is unregistered or was refused. */
  volumeId: string | null;
  descriptionId: string | null;
  title: string | null;
  /** The reported delivery's openings. */
  openings: number;
  /** When the reported delivery was received, in ms. */
  handedOverAt: number;
  linkState: CaptureLinkState;
  state: ScreenState;
  nextStep: NextStep | null;
  /**
   * Why the volume stopped: a refused handover's first rule, shown
   * translated, or a failed run's pipeline error, shown as it came.
   */
  problem: { kind: "refusal"; rule: string } | { kind: "pipeline"; message: string } | null;
  reviewer: { id: string; name: string } | null;
  hasEarlierDelivery: boolean;
  /** The holding delivery's decisions. */
  approved: number;
  rejected: number;
  excluded: number;
  decided: number;
  /**
   * The holding delivery is a first delivery whose decision set has not
   * been sent: its row carries the advice to keep the volume at hand.
   */
  adviceLine?: boolean;
}

/**
 * A Volumes row with its holding delivery's review step (`deriveScreenState`),
 * which the queue reads its readiness from.
 */
export type CaptureVolumeReviewRow = CaptureVolumeRow & {
  /** The delivery it reports, and whether its approvals were carried over from an earlier one. */
  deliveryId: string;
  carried: boolean;
  reviewStep: ReviewStep;
  /** The level whose settings the volume takes; null while no level at or above it has settings. */
  collection: { id: string; title: string } | null;
  restricted: boolean;
  /** Pages flagged in the unfinished check, and the pages it covers. */
  flagged: number;
  pages: number;
  /** When its run started, while it is being processed. */
  startedAt: number | null;
  /** From when it can be published (`StepRow`). */
  publishFrom: number | "run_open" | "off" | null;
  /** Its last run has not let it go: the run has other volumes to finish, whatever it said of this one. */
  held: boolean;
  /** Why pages to check have no check yet: the flags are still being stored, or the check is still to be opened; null otherwise. */
  checkWait: "flags" | "check" | null;
  /** The run that made its processed pages. */
  runId: string | null;
  /** The last check of that run, and who it is given to. */
  checkId: string | null;
  checker: { id: string; name: string } | null;
  /** The sample of its collection has not been passed, so it can be processed only as part of it. */
  sampleOnly: boolean;
};

type DeliveryLight = StatusRow;

export async function loadCaptureVolumes(
  db: DrizzleD1Database<any>,
  tenantId: string,
  now: number,
  /** The runner version runs are started with; a sample is passed for one version. */
  scriptVersion = "",
): Promise<CaptureVolumeReviewRow[]> {
  const deliveryRows = await readStatusDeliveries(db, tenantId, null);
  const byRef = new Map<string, DeliveryLight[]>();
  for (const r of deliveryRows) {
    const list = byRef.get(r.referenceCode as string) ?? [];
    list.push(r);
    byRef.set(r.referenceCode as string, list);
  }
  if (byRef.size === 0) return [];

  // The pipeline volumes those handovers registered, with their titles.
  const volumes = await db
    .select({
      id: pipelineVolumes.id,
      referenceCode: pipelineVolumes.referenceCode,
      descriptionId: pipelineVolumes.descriptionId,
      title: descriptions.title,
      state: pipelineVolumes.state,
      createdAt: pipelineVolumes.createdAt,
      updatedAt: pipelineVolumes.updatedAt,
      heldByRunId: pipelineVolumes.heldByRunId,
      restricted: pipelineVolumes.restricted,
      scopeId: sql<string>`${nearestScopeSql(tenantId, sql`${pipelineVolumes.descriptionId}`)}`,
    })
    .from(pipelineVolumes)
    .innerJoin(
      descriptions,
      and(eq(descriptions.id, pipelineVolumes.descriptionId), eq(descriptions.tenantId, tenantId)),
    )
    .where(
      and(
        eq(pipelineVolumes.tenantId, tenantId),
        sql`EXISTS (SELECT 1 FROM capture_deliveries cd WHERE cd.tenant_id = ${tenantId} AND cd.pipeline_volume_id = ${pipelineVolumes.id})`,
      ),
    )
    .all();
  const volumeByRef = new Map(volumes.map((v) => [v.referenceCode, v]));

  const runs = await readLatestRuns(db, tenantId, volumes.map((v) => v.id), now);
  const reviewBucket = await federationHasReviewBucket(db, tenantId);
  const processed = await readProcessed(db, tenantId, volumes, runs, now, scriptVersion);
  const levels = await readLevels(db, tenantId, scriptVersion);

  // The decision sets of the holding deliveries.
  const holderIds = deliveryRows.filter((r) => r.state === "registered").map((r) => r.id);
  const sets = await readHolderSets(db, tenantId, holderIds);

  // The holding deliveries' latest review runs.
  const reviews = await readLatestReviewRuns(db, tenantId, holderIds, now);

  // Reviewers, by name as the queue shows them.
  // The doer of each volume's capture QC review, by name as the queue shows them.
  const reviewerOf = new Map(
    [...(await readQcDoers(db, tenantId))].map(([volumeId, d]) => [volumeId, { id: d.id, name: personName(d.name, d.email) }]),
  );

  // Volumes an earlier handover was superseded on: a retake came back.
  const earlier = await db
    .select({ volumeId: captureDeliveries.pipelineVolumeId })
    .from(captureDeliveries)
    .where(
      and(
        eq(captureDeliveries.tenantId, tenantId),
        eq(captureDeliveries.state, "superseded"),
        isNotNull(captureDeliveries.pipelineVolumeId),
      ),
    )
    .groupBy(captureDeliveries.pipelineVolumeId)
    .all();
  const retaken = new Set(earlier.map((r) => r.volumeId as string));

  const out: CaptureVolumeReviewRow[] = [];
  for (const [ref, rows] of byRef) {
    const chosen = statusRows(rows);
    if (!chosen) continue;
    const d = chosen.reported as DeliveryLight;
    const v = volumeByRef.get(ref) ?? null;
    const { set, review, linked, reviewStep, state } = deriveScreenState({
      delivery: d,
      volume: v,
      run: v ? runs.get(v.id) ?? null : null,
      sets,
      reviews,
      reviewBucket,
      processed,
    });
    if (state === null) continue;

    let problem: CaptureVolumeRow["problem"] = null;
    if (linked.state === "refused") {
      const [first] = await readProblems(db, tenantId, d, 1);
      problem = { kind: "refusal", rule: first && first.rule !== "problems-truncated" ? first.rule : "" };
    } else if (state === "failed") {
      // The runner's own words where it recorded them; otherwise what the
      // status call says.
      const run = v ? runs.get(v.id) ?? null : null;
      const recorded = v && run ? await readRunError(db, tenantId, run.runId, v.id) : null;
      const last = linked.problems[linked.problems.length - 1];
      const message = recorded ?? last?.message ?? null;
      problem = message ? { kind: "pipeline", message } : null;
    } else if (state === "review_failed") {
      // The review row's own words, where it recorded any.
      const message = review ? errorMessageOf(review.error) : null;
      problem = message ? { kind: "pipeline", message } : null;
    }

    // A pipeline volume a reviewer can be assigned to: held by this delivery.
    const registered = v !== null && d.state === "registered";
    const reviewer = v ? reviewerOf.get(v.id) ?? null : null;
    const hasEarlierDelivery = v !== null && retaken.has(v.id);
    const run = v ? runs.get(v.id) ?? null : null;
    const done = v ? processed.get(v.id) ?? null : null;
    const level = v ? levels.get(v.scopeId) ?? null : null;
    out.push({
      referenceCode: ref,
      volumeId: v?.id ?? null,
      descriptionId: v?.descriptionId ?? null,
      title: v?.title ?? null,
      openings: d.openings,
      handedOverAt: d.receivedAt,
      linkState: linked.state,
      state,
      nextStep: nextStepOf({
        linkState: linked.state,
        registered,
        hasReviewer: reviewer !== null,
        hasEarlierDelivery,
        review: reviewStep,
        openings: d.openings,
        decided: set?.decidedCount ?? 0,
      }),
      problem,
      reviewer,
      hasEarlierDelivery,
      approved: set?.approvedCount ?? 0,
      rejected: set?.rejectedCount ?? 0,
      excluded: set?.excludedCount ?? 0,
      decided: set?.decidedCount ?? 0,
      reviewStep,
      deliveryId: d.id,
      carried: Boolean(set?.carriedFrom) && v !== null,
      adviceLine: registered && !hasEarlierDelivery && !set,
      collection: level && { id: level.id, title: level.title },
      restricted: v?.restricted ?? false,
      flagged: done?.flagged ?? 0,
      pages: done?.pages ?? 0,
      startedAt: state === "processing" && run ? run.dispatchedAt ?? run.createdAt : null,
      publishFrom: state === "ready" ? done?.publishFrom ?? null : null,
      runId: done?.runId ?? null,
      held: v !== null && run !== null && run.holds && v.heldByRunId === run.runId,
      checkId: state === "pages_to_check" ? done?.checkId ?? null : null,
      checkWait: state === "pages_to_check" ? done?.checkWait ?? null : null,
      checker: done?.checker ?? null,
      sampleOnly: level !== null && !level.passed,
    });
  }
  out.sort((a, b) => b.handedOverAt - a.handedOverAt || a.referenceCode.localeCompare(b.referenceCode));
  return out;
}

/**
 * The light columns of the deliveries the status call would weigh for
 * each reference code: the holder and the latest committed. With
 * `refs`, only those reference codes are read.
 */
async function readStatusDeliveries(
  db: DrizzleD1Database<any>,
  tenantId: string,
  refs: string[] | null,
): Promise<DeliveryLight[]> {
  const read = (only: string[] | null) =>
    db
      .select({
        id: captureDeliveries.id,
        state: captureDeliveries.state,
        seq: captureDeliveries.seq,
        referenceCode: captureDeliveries.referenceCode,
        pipelineVolumeId: captureDeliveries.pipelineVolumeId,
        receivedAt: captureDeliveries.receivedAt,
        supersededAt: captureDeliveries.supersededAt,
        openings: captureDeliveries.openings,
        rejectedRecords: captureDeliveries.rejectedRecords,
      })
      .from(captureDeliveries)
      .where(
        and(
          eq(captureDeliveries.tenantId, tenantId),
          only ? inArray(captureDeliveries.referenceCode, only) : isNotNull(captureDeliveries.referenceCode),
          sql`(${captureDeliveries.state} = 'registered' OR ${captureDeliveries.seq} = (SELECT MAX(s.seq) FROM capture_deliveries s WHERE s.tenant_id = ${tenantId} AND s.reference_code = ${captureDeliveries.referenceCode}))`,
        ),
      )
      .all();
  if (refs === null) return read(null);
  const out: DeliveryLight[] = [];
  for (const part of chunks(refs, READ_CHUNK)) out.push(...(await read(part)));
  return out;
}

interface HolderSet {
  state: "in_capture_qc" | "retakes_requested" | "approved";
  stateEnteredAt: number;
  openingAsked: number;
  approvedCount: number;
  rejectedCount: number;
  excludedCount: number;
  decidedCount: number;
  carriedFrom: string | null;
}

/** The decision sets of the holding deliveries, by delivery id. */
async function readHolderSets(
  db: DrizzleD1Database<any>,
  tenantId: string,
  holderIds: string[],
): Promise<Map<string, HolderSet>> {
  const sets = new Map<string, HolderSet>();
  for (const part of chunks(holderIds, READ_CHUNK)) {
    const rows = await db
      .select({
        deliveryId: captureQcSets.deliveryId,
        state: captureQcSets.state,
        stateEnteredAt: captureQcSets.stateEnteredAt,
        openingAsked: openingAskedSql(),
        approvedCount: captureQcSets.approvedCount,
        rejectedCount: captureQcSets.rejectedCount,
        excludedCount: captureQcSets.excludedCount,
        decidedCount: captureQcSets.decidedCount,
        carriedFrom: captureQcSets.carriedFrom,
      })
      .from(captureQcSets)
      .where(and(eq(captureQcSets.tenantId, tenantId), inArray(captureQcSets.deliveryId, part)))
      .all();
    for (const r of rows) sets.set(r.deliveryId, r);
  }
  return sets;
}

/** A volume a run has reported: what its state is read from, and what its row shows. */
interface ProcessedRow {
  facts: ProcessedFacts;
  runId: string;
  checkId: string | null;
  checkWait: "flags" | "check" | null;
  flagged: number;
  pages: number;
  publishFrom: number | "run_open" | null;
  checker: { id: string; name: string } | null;
}

/** Whether the run holds the volume still. */
const holdsVolume = (run: StatusRun | null, volume: VolumeLight): boolean => run !== null && run.holds && volume.heldByRunId === run.runId;

/** What the latest run says of a volume, for `ProcessedFacts`. */
function runStepOf(run: StatusRun | null, volume: VolumeLight): ProcessedFacts["run"] {
  if (run === null || run.volumeStatus === "prepared" || run.volumeStatus === "review_pending") return "reported";
  if (run.volumeStatus === "aborted" || run.volumeStatus === "halted") return "failed";
  return holdsVolume(run, volume) ? "open" : "failed";
}

/**
 * What is known of the processing of those volumes that a run has
 * reported and that are not published, by volume id, from their last run.
 */
async function readProcessed(
  db: DrizzleD1Database<any>,
  tenantId: string,
  volumes: VolumeLight[],
  runs: Map<string, StatusRun>,
  now: number,
  /** The runner version in use, or empty to leave it out of the state. */
  scriptVersion = "",
): Promise<Map<string, ProcessedRow>> {
  const out = new Map<string, ProcessedRow>();
  const reported = volumes.filter((v) => {
    const run = runs.get(v.id);
    return v.state === "prepared" || v.state === "ready" || (v.state === "received" && (run?.volumeStatus === "prepared" || run?.volumeStatus === "review_pending"));
  });
  if (reported.length === 0) return out;
  const vId = sql`v.id`;
  const vRun = sql`v.last_run_id`;
  const rows = await db.all<{
    id: string;
    run_id: string;
    current: number;
    only_new_run: number;
    check_id: string | null;
    finished_at: number | null;
    outcome: "accepted" | "process_again" | "recapture" | null;
    pages: number;
    flagged: number;
    flags_pending: number;
    link_expires: number | null;
    run_open: number;
    person_id: string | null;
    person_name: string | null;
    person_email: string | null;
  }>(sql`SELECT v.id, v.last_run_id AS run_id, ${settingsCurrentSql(tenantId, vId, vRun)} AS current,
      ${onlyNewRunSql(tenantId, vId, vRun, scriptVersion)} AS only_new_run,
      c.id AS check_id, c.finished_at, c.outcome,
      CASE WHEN c.pages IS NULL THEN COALESCE(rv.expected_count, v.expected_count) ELSE json_array_length(c.pages) END AS pages,
      CASE WHEN c.id IS NULL OR c.finished_at IS NOT NULL THEN 0
        WHEN c.pages IS NULL THEN (SELECT COUNT(DISTINCT i.page_key) FROM pipeline_review_items i
          WHERE i.tenant_id = ${tenantId} AND i.pipeline_volume_id = v.id AND i.run_id = v.last_run_id)
        ELSE (SELECT COUNT(*) FROM json_each(c.pages) p WHERE EXISTS (SELECT 1 FROM pipeline_review_items fi
          WHERE fi.tenant_id = ${tenantId} AND fi.run_id = v.last_run_id AND fi.pipeline_volume_id = v.id AND fi.page_key = p.value)) END AS flagged,
      (rv.flags_truncated = 1 AND rv.flags_ingested_at IS NULL) AS flags_pending,
      r.spec_url_expires_at AS link_expires,
      (r.token_revoked_at IS NULL AND r.token_expires_at > ${now}) AS run_open,
      u.id AS person_id, u.name AS person_name, u.email AS person_email
    FROM pipeline_volumes v
    LEFT JOIN pipeline_runs r ON r.tenant_id = ${tenantId} AND r.id = v.last_run_id
    LEFT JOIN pipeline_run_volumes rv ON rv.tenant_id = ${tenantId} AND rv.run_id = v.last_run_id AND rv.pipeline_volume_id = v.id
    LEFT JOIN pipeline_page_checks c ON c.tenant_id = ${tenantId} AND c.id = ${latestCheckIdSql(tenantId, vId, vRun)}
    LEFT JOIN tasks k ON k.tenant_id = ${tenantId} AND k.kind = ${PAGE_CHECK_KIND} AND k.subject_type = ${PAGE_CHECK_SUBJECT} AND k.subject_id = c.id
      AND k.state NOT IN ('done','withdrawn')
    LEFT JOIN users u ON u.id = k.assignee_id
    WHERE v.tenant_id = ${tenantId} AND v.last_run_id IS NOT NULL AND v.id IN (SELECT value FROM json_each(${JSON.stringify(reported.map((v) => v.id))}))`);
  const volumeOf = new Map(reported.map((v) => [v.id, v]));
  for (const r of rows) {
    const v = volumeOf.get(r.id)!;
    out.set(r.id, {
      facts: {
        run: runStepOf(runs.get(r.id) ?? null, v),
        settingsCurrent: Number(r.current) === 1,
        onlyNewRun: Number(r.only_new_run) === 1,
        sentBack: v.state === "received" && !holdsVolume(runs.get(r.id) ?? null, v),
        check: r.check_id === null ? null : r.finished_at === null ? "open" : r.outcome,
        ready: v.state === "ready",
      },
      runId: r.run_id,
      checkWait: r.check_id !== null ? null : Number(r.flags_pending) === 1 ? "flags" : "check",
      checkId: r.finished_at === null ? r.check_id : null,
      flagged: Number(r.flagged),
      pages: Number(r.pages),
      publishFrom: Number(r.run_open) === 1 ? "run_open" : r.link_expires !== null && Number(r.link_expires) > now ? Number(r.link_expires) : null,
      checker: r.person_id === null ? null : { id: r.person_id, name: personName(r.person_name, r.person_email ?? "") },
    });
  }
  return out;
}

/** The levels of the tenant that have settings, by description id, with whether their latest settings have a pass for `scriptVersion`. */
async function readLevels(
  db: DrizzleD1Database<any>,
  tenantId: string,
  scriptVersion: string,
): Promise<Map<string, { id: string; title: string; passed: boolean }>> {
  const rows = await db.all<{ id: string; title: string | null; code: string; passed: number }>(sql`SELECT s.id, s.title, s.reference_code AS code,
      EXISTS (SELECT 1 FROM pipeline_gate_passes g WHERE g.tenant_id = ${tenantId} AND g.declaration_id = d.id AND g.script_version = ${scriptVersion}) AS passed
    FROM pipeline_recipe_declarations d JOIN descriptions s ON s.id = d.scope_description_id AND s.tenant_id = ${tenantId}
    WHERE d.tenant_id = ${tenantId} AND d.version = (SELECT MAX(m.version) FROM pipeline_recipe_declarations m
      WHERE m.tenant_id = ${tenantId} AND m.scope_description_id = d.scope_description_id)`);
  return new Map(rows.map((r) => [r.id, { id: r.id, title: r.title?.trim() || r.code, passed: Number(r.passed) === 1 }]));
}

interface VolumeLight {
  id: string;
  state: (typeof pipelineVolumes.$inferSelect)["state"];
  createdAt: number;
  updatedAt: number;
  heldByRunId: string | null;
}

/**
 * The state the status call gives the delivery it reports for a
 * reference code (`captureLinkState`), and the screen state it maps to
 * (`screenStateFor`); null for a state the screens do not show.
 */
function deriveScreenState(args: {
  delivery: DeliveryLight;
  volume: VolumeLight | null;
  run: StatusRun | null;
  sets: Map<string, HolderSet>;
  reviews: Map<string, LatestReviewRun>;
  reviewBucket: boolean;
  processed: Map<string, ProcessedRow>;
}) {
  const d = args.delivery;
  const v = args.volume;
  const set = d.state === "registered" ? args.sets.get(d.id) ?? null : null;
  const review = d.state === "registered" ? args.reviews.get(d.id) ?? null : null;
  const linked = captureLinkState({
    delivery: {
      id: d.id,
      state: d.state as CaptureDeliveryState,
      problems: [],
      receivedAt: d.receivedAt,
      supersededAt: d.supersededAt,
      openings: d.openings,
      rejectedRecords: d.rejectedRecords,
    },
    volume: v && {
      id: v.id,
      state: v.state,
      createdAt: v.createdAt,
      updatedAt: v.updatedAt,
      heldByRunId: v.heldByRunId,
    },
    run: args.run,
    captureQc: set && { state: set.state, enteredAt: set.stateEnteredAt, openingAsked: Number(set.openingAsked) === 1 },
    review: review && { state: review.state, enteredAt: review.enteredAt },
  });
  const reviewStep: ReviewStep = !args.reviewBucket ? "not_applicable" : review ? review.state : "none";
  return { set, review, linked, reviewStep, state: screenStateFor(linked.state, reviewStep, v ? args.processed.get(v.id)?.facts ?? null : null) };
}

/**
 * The Volumes screen's state of each of `volumeIds`, as
 * `loadCaptureVolumes` derives it, reading only what those volumes
 * need: their reference codes' deliveries, their runs, their holding
 * deliveries' decision sets and review runs. Reviewers, earlier
 * handovers and problem details are not read. A volume the screen
 * would not list has no entry.
 */
export async function loadVolumeScreenStates(
  db: DrizzleD1Database<any>,
  tenantId: string,
  volumeIds: string[],
  now: number,
): Promise<Map<string, ScreenState>> {
  const out = new Map<string, ScreenState>();
  if (volumeIds.length === 0) return out;

  const volumes: Array<VolumeLight & { referenceCode: string }> = [];
  for (const part of chunks(volumeIds, READ_CHUNK)) {
    volumes.push(
      ...(await db
        .select({
          id: pipelineVolumes.id,
          referenceCode: pipelineVolumes.referenceCode,
          state: pipelineVolumes.state,
          createdAt: pipelineVolumes.createdAt,
          updatedAt: pipelineVolumes.updatedAt,
          heldByRunId: pipelineVolumes.heldByRunId,
        })
        .from(pipelineVolumes)
        .where(and(eq(pipelineVolumes.tenantId, tenantId), inArray(pipelineVolumes.id, part)))
        .all()),
    );
  }
  if (volumes.length === 0) return out;

  const deliveryRows = await readStatusDeliveries(db, tenantId, [...new Set(volumes.map((v) => v.referenceCode))]);
  const byRef = new Map<string, DeliveryLight[]>();
  for (const r of deliveryRows) {
    const list = byRef.get(r.referenceCode as string) ?? [];
    list.push(r);
    byRef.set(r.referenceCode as string, list);
  }
  const runs = await readLatestRuns(db, tenantId, volumes.map((v) => v.id), now);
  const reviewBucket = await federationHasReviewBucket(db, tenantId);
  const holderIds = deliveryRows.filter((r) => r.state === "registered").map((r) => r.id);
  const sets = await readHolderSets(db, tenantId, holderIds);
  const reviews = await readLatestReviewRuns(db, tenantId, holderIds, now);
  const processed = await readProcessed(db, tenantId, volumes, runs, now);

  for (const v of volumes) {
    const chosen = statusRows(byRef.get(v.referenceCode) ?? []);
    if (!chosen) continue;
    const { state } = deriveScreenState({
      delivery: chosen.reported as DeliveryLight,
      volume: v,
      run: runs.get(v.id) ?? null,
      sets,
      reviews,
      reviewBucket,
      processed,
    });
    if (state !== null) out.set(v.id, state);
  }
  return out;
}

/**
 * The Volumes screen's state of each of `refs` that has a handover, with
 * when the reported delivery was received, read as
 * `loadVolumeScreenStates` reads it.
 */
export async function loadReferenceScreenStates(
  db: DrizzleD1Database<any>,
  tenantId: string,
  refs: string[],
  now: number,
): Promise<Map<string, { state: ScreenState; receivedAt: number }>> {
  const out = new Map<string, { state: ScreenState; receivedAt: number }>();
  const unique = [...new Set(refs)];
  if (unique.length === 0) return out;

  const deliveryRows = await readStatusDeliveries(db, tenantId, unique);
  if (deliveryRows.length === 0) return out;
  const byRef = new Map<string, DeliveryLight[]>();
  for (const r of deliveryRows) {
    const list = byRef.get(r.referenceCode as string) ?? [];
    list.push(r);
    byRef.set(r.referenceCode as string, list);
  }
  const volumes = new Map<string, VolumeLight>();
  for (const part of chunks([...byRef.keys()], READ_CHUNK)) {
    const rows = await db
      .select({
        id: pipelineVolumes.id,
        referenceCode: pipelineVolumes.referenceCode,
        state: pipelineVolumes.state,
        createdAt: pipelineVolumes.createdAt,
        updatedAt: pipelineVolumes.updatedAt,
        heldByRunId: pipelineVolumes.heldByRunId,
      })
      .from(pipelineVolumes)
      .where(and(eq(pipelineVolumes.tenantId, tenantId), inArray(pipelineVolumes.referenceCode, part)))
      .all();
    for (const v of rows) volumes.set(v.referenceCode, v);
  }
  const runs = await readLatestRuns(db, tenantId, [...volumes.values()].map((v) => v.id), now);
  const reviewBucket = await federationHasReviewBucket(db, tenantId);
  const holderIds = deliveryRows.filter((r) => r.state === "registered").map((r) => r.id);
  const sets = await readHolderSets(db, tenantId, holderIds);
  const reviews = await readLatestReviewRuns(db, tenantId, holderIds, now);
  const processed = await readProcessed(db, tenantId, [...volumes.values()], runs, now);

  for (const [ref, rows] of byRef) {
    const chosen = statusRows(rows);
    if (!chosen) continue;
    const delivery = chosen.reported as DeliveryLight;
    const volume = volumes.get(ref) ?? null;
    const { state } = deriveScreenState({
      delivery,
      volume,
      run: volume ? runs.get(volume.id) ?? null : null,
      sets,
      reviews,
      reviewBucket,
      processed,
    });
    if (state !== null) out.set(ref, { state, receivedAt: delivery.receivedAt });
  }
  return out;
}

/** The `message` of a recorded error (JSON `{ class, message }`), or its class when it has none. */
function errorMessageOf(error: string | null): string | null {
  if (!error) return null;
  try {
    const parsed = JSON.parse(error) as { class?: unknown; message?: unknown };
    if (typeof parsed.message === "string" && parsed.message) return parsed.message;
    return typeof parsed.class === "string" ? parsed.class : null;
  } catch {
    return null;
  }
}

/**
 * The message a run recorded for one of its volumes (`pipeline_run_volumes.error`,
 * JSON `{ class, message }`), or null when it recorded none. The status
 * call reports only the class; the screen shows the message as written.
 */
export async function readRunError(
  db: DrizzleD1Database<any>,
  tenantId: string,
  runId: string,
  volumeId: string,
): Promise<string | null> {
  const row = await db
    .select({ error: pipelineRunVolumes.error })
    .from(pipelineRunVolumes)
    .where(
      and(
        eq(pipelineRunVolumes.tenantId, tenantId),
        eq(pipelineRunVolumes.runId, runId),
        eq(pipelineRunVolumes.pipelineVolumeId, volumeId),
      ),
    )
    .get();
  if (!row?.error) return null;
  try {
    const parsed = JSON.parse(row.error) as { message?: unknown };
    return typeof parsed.message === "string" && parsed.message.trim().length > 0 ? parsed.message : null;
  } catch {
    return null;
  }
}

/**
 * The volumes waiting for capture review that have a pipeline volume to
 * review: those `queuedVolume` keeps, and those whose current delivery
 * has a review someone holds (`readVolumesUnderReview`), such as one
 * sent and awaiting its named reviewer, whose set is already whole. A
 * user who is not a worker sees only those whose open review names
 * them, as doer or named reviewer.
 */
export async function loadCaptureQueue(
  db: DrizzleD1Database<any>,
  tenantId: string,
  user: Pick<User, "id">,
  worker: boolean,
  now: number,
): Promise<CaptureQueueRow[]> {
  const rows = await loadCaptureVolumes(db, tenantId, now);
  const underReview = await readVolumesUnderReview(db, tenantId);
  // A person who is not a worker sees the volumes whose open review names
  // them, as doer or named reviewer: the test the viewer applies.
  const theirs = worker ? null : new Set((await readQcVolumesOf(db, tenantId, user.id)).map((v) => v.volumeId));
  const queued = rows.filter(
    (r) =>
      r.volumeId !== null &&
      (queuedVolume(r) || underReview.has(r.volumeId)) &&
      (theirs === null || theirs.has(r.volumeId)),
  );
  const unchanged = await countUnchangedRejections(
    db,
    tenantId,
    queued.filter((r) => r.carried).map((r) => ({ deliveryId: r.deliveryId, volumeId: r.volumeId! })),
    now,
  );
  return sortQueue(
    queued
      // A volume kept for its held review alone (its set already whole)
      // is as ready as its review images.
      .map(({ reviewStep, deliveryId, carried, ...r }) => ({
        ...r,
        reviewAgain: carried ? Math.max(0, r.openings - r.decided - (unchanged.get(deliveryId) ?? 0)) : null,
        readiness: queuedVolume(r) ? queueReadinessFor({ ...r, reviewStep }) : reviewReadinessOf(reviewStep),
      })),
  );
}

/** A queued volume, with whether it can be reviewed now. */
export type CaptureQueueRow = CaptureVolumeRow & {
  readiness: QueueReadiness;
  /**
   * On a retake whose approvals were carried over, the openings it
   * brought back changed and still undecided; null otherwise. An opening
   * rejected earlier and brought back unchanged is not one of them.
   */
  reviewAgain: number | null;
};

export interface ReviewerCandidates {
  /** The tenant's own users. */
  staff: Array<{ id: string; name: string }>;
  /** The federation's name, as the group of its members is labelled. */
  federationName: string | null;
  /** Users of other tenants holding a membership in the tenant's federation. */
  federation: Array<{ id: string; name: string }>;
}

export async function loadReviewerCandidates(
  db: DrizzleD1Database<any>,
  tenant: Tenant,
  /** Whether volunteers are offered; a page check is not given to one. */
  opts: { volunteers: boolean } = { volunteers: true },
): Promise<ReviewerCandidates> {
  const staffRows = await db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(eq(users.tenantId, tenant.id))
    .orderBy(asc(users.name), asc(users.email))
    .all();
  const memberRows = await db
    .selectDistinct({ id: users.id, name: users.name, email: users.email })
    .from(federationMemberships)
    .innerJoin(users, eq(users.id, federationMemberships.userId))
    .where(and(eq(federationMemberships.federationId, tenant.federationId), ne(users.tenantId, tenant.id)))
    .orderBy(asc(users.name), asc(users.email))
    .all();
  // A review is given only to someone with a standing in the workspace
  // (the task envelope's rule), so only they are offered.
  const standing = await loadEffectiveStandings(db, tenant, [...staffRows, ...memberRows].map((u) => u.id));
  const offered = (u: { id: string }) => {
    const held = standing.get(u.id) ?? null;
    return held !== null && (opts.volunteers || held !== "volunteer");
  };
  return {
    staff: staffRows.filter(offered).map((u) => ({ id: u.id, name: personName(u.name, u.email) })),
    federationName: await federationNameOf(db, tenant),
    federation: memberRows.filter(offered).map((u) => ({ id: u.id, name: personName(u.name, u.email) })),
  };
}

/** The name of the tenant's federation, which the queue names as the source of its other reviewers. */
export async function federationNameOf(db: DrizzleD1Database<any>, tenant: Tenant): Promise<string | null> {
  const fed = await db
    .select({ name: federations.name })
    .from(federations)
    .where(eq(federations.id, tenant.federationId))
    .get();
  return fed?.name ?? null;
}

/** A person as the screens show them: their name, or their email when they have none. */
export function personName(name: string | null, email: string): string {
  const trimmed = (name ?? "").trim();
  return trimmed.length > 0 ? trimmed : email;
}

// @version v0.12.0
