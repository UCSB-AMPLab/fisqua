/**
 * Capture QC Viewer — What the Viewer Reads
 *
 * This module deals with the one read behind the capture QC viewer,
 * `loadCaptureQcVolume`: a volume's current Captua delivery, laid out
 * for review. Every read is scoped to the request's tenant; nothing
 * here writes. Decisions are recorded by `recordDecisionsAction`
 * (`qc.server.ts`), which the viewer posts to.
 *
 * Who may open it is who may decide. The volume must be the tenant's
 * (a bare 404 otherwise). Those who work in capture (the tenant's
 * admins, its digitization admin, its federation's stewards and staff
 * grants) may open any volume (`isQcWorker`, the decisions route's own
 * check), and the people of the volume's capture QC review
 * (`qc-people.server.ts`: its doer and named reviewer) their own; anyone else gets a
 * bare 403. While a review holds the delivery, its drafts show over the
 * set's decisions (marked `draft`, with the counts taken from them),
 * only its doer decides (`canDecide`), and `review` names the task, its
 * state, write id and doer, and whether the reader may approve it. A volume with no current delivery, the one
 * `registered` that holds it, has nothing to review and answers 404.
 *
 * What it answers (`CaptureQcVolume` in `viewer.ts`): the volume's
 * reference code and its description's title; the doer of its review
 * (`reviewer`), by name as the queue shows people; the current delivery's id, which the viewer
 * posts back as `manifestId` so a decision is never recorded on a
 * handover nobody saw, when it was received, and which handover of the
 * volume it is (its place among the volume's registered and superseded
 * deliveries, by `seq`), and how many of its records are `rejected`
 * (retakes the unit owes, which are not openings, open placeholders
 * among them), and what it says of its calibration shots (contract
 * §13: `present`, `skipped` with its reason, or null) with how many it
 * carries, read from `capture_calibration_shots`, which nothing else
 * here reads, so a shot is never an opening or an image; the delivery's
 * openings, its records read as `in_review` or `approved`
 * (`qcStatusOf`, a placeholder closed with an image among them), in
 * `sequence` order, each
 * with its images (capture id, role and page key, left, right, then a
 * single), its decision (with the image a rejection asks to retake, its
 * `side`, and `sentAt`, when the unit first fetched a set carrying it,
 * from `capture_qc_fetches` as the Retakes screen reads them) and its
 * rotations, and `earlier` (below); `placeholders`, every record
 * `missing` a side or both (contract 1.9), open or closed, in `sequence`
 * order, with the image of the side it has, its closing reason and note,
 * its request id, and whether it is also an opening; the decision set's counts
 * and `revision` (0 before any decision), which the viewer sends back as
 * `expectedRevision` so a write made on an older state is refused;
 * `missing`, whether missing pages and requests (contract §10.4) can be
 * sent for the current handover and, if not, why (a handover under a
 * contract older than 1.9, or a run started); `requests`, the current
 * delivery's missing-opening requests, drafts and sent;
 * `locked`, true once a run has started on the volume (the guard the
 * decisions route writes under, `volumeStillOpen`); `canDecide`, for an
 * unlocked volume; and `tiles`, the state of the current delivery's
 * review images, from its review runs as `readLatestReviewRuns` weighs
 * them: `none` when the federation has no review-tiles bucket or the
 * delivery has no review run (a declined start records nothing),
 * `preparing` while a run can still report, `failed` when none can and
 * none reported its tiles ready, `ready` once one reported
 * `review_ready`, and `purged` once a purge of its prefix was recorded,
 * finished or failed, which outranks every other state.
 *
 * `earlier` lets a reviewer compare a retaken opening with the images
 * that were rejected. It is set on an opening of the current delivery
 * that the latest earlier delivery (the volume's last `superseded` one,
 * by `seq`) itself rejected (`readEarlierRejections`, which the Retakes
 * screen uses too, keeping only that delivery's rejections: one an
 * older delivery made, which the latest left undecided or cleared, is
 * not compared with) when the current delivery brought
 * it back with new images (its own images' capture ids, roles, sha256
 * digests or rotations, `rotate_deg`, differ), and only while that earlier delivery's review
 * tiles can be read: one of its review runs reported `review_ready` and
 * no purge of its prefix was recorded. It names that delivery, which
 * handover of the volume it was, the images it rejected and the
 * rejection.
 *
 * Images are read by delivery in one query. The decisions, the
 * rotations, the set's counts and revision and the unit's fetches of
 * the set are read together in one D1 batch, a single transaction, so the revision always names the
 * state the decisions and rotations show: a write landing between
 * separate reads would otherwise pair older decisions with a newer
 * revision, and a later write sent on that revision would post them.
 *
 * `loadPageCheck` reads the check of the volume's processed pages, which
 * the same address shows with `?view=check`: the last check of its last
 * run, with every page's flags, answer and kept full image, and the turn
 * the capture review gave the original. The person that check is or was
 * given to may read it, the person named to review it, whoever may
 * review it once finished (none of them another check of the volume),
 * and those who may read any volume; a 403 otherwise. It answers null for a volume with no check, or whose check
 * was made of an earlier handover than the current one. A finished check
 * asked for by its id (`check=`, as its task's link has it) is read
 * instead of the last one, so it can still be approved once the volume
 * has moved on. When it is not the volume's last check, is of an
 * earlier handover, or is finished and the volume's pages have changed
 * since (`earlier`), it has the pages its own run reported, in
 * their order, with their flags and answers, and no images, since the
 * volume's page list and turns may be others by now; a run that reported
 * no page digests leaves it none.
 *
 * @version v0.12.0
 */

import { and, asc, eq, inArray, lte, sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import {
  captureCalibrationShots,
  captureDeliveries,
  captureImages,
  captureQcDecisions,
  captureQcFetches,
  captureQcRequests,
  captureQcRotations,
  captureQcSets,
  descriptions,
  pipelineVolumes,
  users,
} from "../../db/schema";
import type { Tenant, User } from "../../context";
import { readStoredRecords, volumeStillOpen, type StoredRecord } from "./link.server";
import { isOpening, isOpeningRecord } from "./manifest";
import { readPublishedPages, volumePagesSql } from "../pages/published-pages.server";
import { decisionClass } from "../qc-problems";
import { publishedSides } from "./published-openings";
import { readHoldingQcTask, QC_DRAFTING_STATES, readDrafts } from "./qc-drafts.server";
import { isQcWorker, MISSING_PAGES_MINOR } from "./qc.server";
import { pageCheckPersonSql, qcPersonOfDeliverySql, readQcDoers } from "./qc-people.server";
import { checkAccess, checksToReview, readPageCheck } from "../pipeline/page-check.server";
import { latestCheckIdSql } from "../pipeline/settings-sql";
import { readTenantFederation } from "../pipeline/tenant-destination.server";
import type { CaptureQcReason, PageAnswer, PageCheckOutcome } from "../validation/enums";
import { mayReview } from "../tasks/policy";
import type { TaskReviewerPool } from "../tasks/types";
import { loadTaskActor } from "../tasks/actor.server";
import { readTask } from "../tasks/envelope.server";
import { reviewerChange } from "../tasks/reviewer-change.server";
import { captureQcKind } from "../tasks/kinds/capture-qc.server";
import { pageCheckKind } from "../tasks/kinds/page-check.server";
import { kindAvailable } from "../tasks/registry.server";
import { readEarlierRejections } from "./retakes.server";
import { sentAt, type DecisionFetch } from "./retakes";
import { federationHasReviewBucket, readLatestReviewRuns } from "./review-run.server";
import { personName } from "./screens.server";
import type {
  CaptureQcVolume,
  ImageRole,
  PageCheckView,
  TilesState,
  ViewerEarlier,
  ViewerImage,
  ViewerOpening,
  ViewerPlaceholder,
  ViewerDecision,
  ViewerReview,
  ViewerRotation,
} from "./viewer";

const ROLE_ORDER: Record<string, number> = { left: 0, right: 1, single: 2 };

const byRole = (a: ViewerImage, b: ViewerImage) =>
  (ROLE_ORDER[a.role] ?? 3) - (ROLE_ORDER[b.role] ?? 3) || a.pageKey.localeCompare(b.pageKey);

interface ImageRow {
  captuaRecordId: number;
  captureId: string;
  role: string;
  pageKey: string;
  sha256: string;
  recordStatus: string | null;
  rotateDeg: number | null;
}

const imageColumns = {
  captuaRecordId: captureImages.captuaRecordId,
  captureId: captureImages.captureId,
  role: captureImages.role,
  pageKey: captureImages.pageKey,
  sha256: captureImages.captureSha256,
  recordStatus: captureImages.recordStatus,
  rotateDeg: captureImages.rotateDeg,
};

/** An opening's own images as one key, or null when it has none: what tells new images from the same ones. */
function signature(images: ImageRow[] | undefined): string | null {
  const own = (images ?? []).filter((i) => i.recordStatus !== null && isOpening(i.recordStatus));
  if (own.length === 0) return null;
  return own
    .map((i) => `${i.captureId}\u0000${i.role}\u0000${i.sha256}\u0000${i.rotateDeg ?? "exif"}`)
    .sort()
    .join("\u0001");
}

function groupByRecord(rows: ImageRow[]): Map<number, ImageRow[]> {
  const out = new Map<number, ImageRow[]>();
  for (const r of rows) {
    const list = out.get(r.captuaRecordId) ?? [];
    list.push(r);
    out.set(r.captuaRecordId, list);
  }
  return out;
}

const refuse = (status: 403 | 404) => new Response(null, { status });

/** Ids per `IN (...)` read, under D1's 100 bound parameters. */
const READ_CHUNK = 50;

/**
 * The state of a delivery's review images, from its review runs as
 * `readLatestReviewRuns` weighs them: `none` for a federation without a
 * review-tiles bucket or a delivery with no review run (a declined
 * start writes nothing), `preparing` while a run can still report,
 * `failed` when none can and none reported its tiles ready, `ready`
 * once one did, and `purged` once a purge of its prefix was recorded.
 */
export async function tilesFor(db: DrizzleD1Database<any>, tenantId: string, deliveryId: string, now: number): Promise<TilesState> {
  if (!(await federationHasReviewBucket(db, tenantId))) return { state: "none" };
  const latest = (await readLatestReviewRuns(db, tenantId, [deliveryId], now)).get(deliveryId);
  if (!latest) return { state: "none" };
  if (latest.purged) return { state: "purged" };
  if (latest.state === "ready") return { state: "ready" };
  if (latest.state === "open") return { state: "preparing" };
  return { state: "failed" };
}

/** The status the viewer of a volume refuses with, given its current delivery; null when it opens. */
const qcViewerRefusal = (delivery: { person: boolean; records: unknown } | null, worker: boolean): 403 | 404 | null =>
  !delivery?.person && !worker ? 403 : !delivery || delivery.records === null ? 404 : null;

/** The volumes of `volumeIds` whose viewer opens for the person, in one read of their current deliveries. */
export async function openQcViewers(db: DrizzleD1Database<any>, tenant: Tenant, user: User, volumeIds: readonly string[]): Promise<Set<string>> {
  const t = tenant.id;
  const worker = await isQcWorker(db, tenant, user);
  const rows = await db.all<{ id: string; person: number; records: number }>(sql`SELECT d.pipeline_volume_id AS id, ${qcPersonOfDeliverySql(t, sql`d.id`, user.id)} AS person, d.records IS NOT NULL AS records
    FROM capture_deliveries d WHERE d.tenant_id = ${t} AND d.state = 'registered' AND d.pipeline_volume_id IN (SELECT value FROM json_each(${JSON.stringify(volumeIds)}))`);
  return new Set(rows.filter((r) => qcViewerRefusal({ person: Number(r.person) === 1, records: Number(r.records) === 1 ? true : null }, worker) === null).map((r) => r.id));
}

/**
 * One volume's current delivery for the viewer. Throws a bare 404 or
 * 403 Response as the module header describes.
 */
export async function loadCaptureQcVolume(
  db: DrizzleD1Database<any>,
  tenant: Tenant,
  user: User,
  volumeId: string,
  now: number,
): Promise<CaptureQcVolume> {
  const t = tenant.id;

  const volume = await db
    .select({
      id: pipelineVolumes.id,
      referenceCode: pipelineVolumes.referenceCode,
      state: pipelineVolumes.state,
      title: descriptions.title,
    })
    .from(pipelineVolumes)
    .leftJoin(descriptions, and(eq(descriptions.tenantId, t), eq(descriptions.id, pipelineVolumes.descriptionId)))
    .where(and(eq(pipelineVolumes.tenantId, t), eq(pipelineVolumes.id, volumeId)))
    .get();
  if (!volume) throw refuse(404);

  const doer = (await readQcDoers(db, t, volumeId)).get(volumeId);
  const reviewer = doer ? { id: doer.id, name: doer.name, email: doer.email } : null;
  const worker = await isQcWorker(db, tenant, user);

  // The delivery, with whether the user is a person of its open review,
  // read together.
  const delivery = await db
    .select({
      person: sql<number>`${qcPersonOfDeliverySql(t, sql`${captureDeliveries.id}`, user.id)}`,
      id: captureDeliveries.id,
      seq: captureDeliveries.seq,
      records: captureDeliveries.records,
      receivedAt: captureDeliveries.receivedAt,
      rejectedRecords: captureDeliveries.rejectedRecords,
      calibrationStatus: captureDeliveries.calibrationStatus,
      calibrationSkippedReason: captureDeliveries.calibrationSkippedReason,
      contractMinor: captureDeliveries.contractMinor,
    })
    .from(captureDeliveries)
    .where(
      and(
        eq(captureDeliveries.tenantId, t),
        eq(captureDeliveries.pipelineVolumeId, volumeId),
        eq(captureDeliveries.state, "registered"),
      ),
    )
    .get();
  const person = Number(delivery?.person ?? 0) === 1;
  const holding = delivery ? await readHoldingQcTask(db, t, delivery.id) : null;
  const isDoer = holding !== null && holding.assigneeId === user.id;
  const refusal = qcViewerRefusal(delivery ? { person, records: delivery.records } : null, worker);
  if (refusal !== null || !delivery || delivery.records === null) throw refuse(refusal ?? 404);

  const shots = await db
    .select({ n: sql<number>`COUNT(*)` })
    .from(captureCalibrationShots)
    .where(and(eq(captureCalibrationShots.tenantId, t), eq(captureCalibrationShots.deliveryId, delivery.id)))
    .get();

  const handover = await db
    .select({ n: sql<number>`COUNT(*)` })
    .from(captureDeliveries)
    .where(
      and(
        eq(captureDeliveries.tenantId, t),
        eq(captureDeliveries.pipelineVolumeId, volumeId),
        inArray(captureDeliveries.state, ["registered", "superseded"]),
        lte(captureDeliveries.seq, delivery.seq),
      ),
    )
    .get();

  // The openings, in manifest order.
  const records = await readStoredRecords(delivery.records);
  const bySequence = (a: StoredRecord, b: StoredRecord) => a.sequence - b.sequence || a.captuaRecordId - b.captuaRecordId;
  const openingRecords = records.filter(isOpeningRecord).sort(bySequence);

  const imageRows = groupByRecord(
    await db
      .select(imageColumns)
      .from(captureImages)
      .where(and(eq(captureImages.tenantId, t), eq(captureImages.deliveryId, delivery.id)))
      .all(),
  );

  // The decisions, their rotations, the set's counts and revision and
  // the unit's fetches of it, read in one batch, a single transaction: a
  // write landing between the reads cannot pair older decisions with a
  // newer revision.
  const deliveryId = delivery.id;
  const [decisionRows, rotationRows, setRows, fetchRows] = await db.batch([
    db
      .select({
        captuaRecordId: captureQcDecisions.captuaRecordId,
        decision: captureQcDecisions.decision,
        reason: captureQcDecisions.reason,
        side: captureQcDecisions.side,
        note: captureQcDecisions.note,
        problem: captureQcDecisions.problem,
        decidedByName: captureQcDecisions.decidedByName,
        decidedAt: captureQcDecisions.decidedAt,
        setRevision: captureQcDecisions.setRevision,
      })
      .from(captureQcDecisions)
      .where(and(eq(captureQcDecisions.tenantId, t), eq(captureQcDecisions.deliveryId, deliveryId))),
    db
      .select({
        captuaRecordId: captureQcRotations.captuaRecordId,
        captureId: captureQcRotations.captureId,
        role: captureQcRotations.role,
        quarterTurns: captureQcRotations.quarterTurns,
      })
      .from(captureQcRotations)
      .where(and(eq(captureQcRotations.tenantId, t), eq(captureQcRotations.deliveryId, deliveryId))),
    db
      .select({
        approved: captureQcSets.approvedCount,
        rejected: captureQcSets.rejectedCount,
        excluded: captureQcSets.excludedCount,
        decided: captureQcSets.decidedCount,
        revision: captureQcSets.revision,
      })
      .from(captureQcSets)
      .where(and(eq(captureQcSets.tenantId, t), eq(captureQcSets.deliveryId, deliveryId))),
    db
      .select({ setRevision: captureQcFetches.setRevision, firstFetchedAt: captureQcFetches.firstFetchedAt })
      .from(captureQcFetches)
      .where(and(eq(captureQcFetches.tenantId, t), eq(captureQcFetches.deliveryId, deliveryId))),
  ]);
  const fetches: DecisionFetch[] = fetchRows;
  const decisionOf = new Map(decisionRows.map((d) => [d.captuaRecordId, d]));
  const rotationsOf = new Map<number, ViewerRotation[]>();
  for (const r of rotationRows) {
    const list = rotationsOf.get(r.captuaRecordId) ?? [];
    list.push({ captureId: r.captureId, role: r.role as ImageRole, quarterTurns: r.quarterTurns });
    rotationsOf.set(r.captuaRecordId, list);
  }
  const set = setRows[0];

  // While a review holds the delivery, its drafts show over the set.
  const draftRows = holding ? await readDrafts(db, t, deliveryId) : [];
  const draftOf = new Map(draftRows.map((d) => [d.captuaRecordId, d]));
  const draftMeta = holding
    ? new Map(
        (
          await db.all<{ captua_record_id: number; decided_by_name: string; decided_at: number }>(
            sql`SELECT captua_record_id, decided_by_name, decided_at FROM capture_qc_drafts WHERE tenant_id = ${t} AND delivery_id = ${deliveryId}`,
          )
        ).map((m) => [Number(m.captua_record_id), m]),
      )
    : new Map<number, { decided_by_name: string; decided_at: number }>();

  const open = await db
    .select({ id: pipelineVolumes.id })
    .from(pipelineVolumes)
    .where(and(eq(pipelineVolumes.tenantId, t), eq(pipelineVolumes.id, volumeId), volumeStillOpen(t, volumeId, now)))
    .get();
  const locked = open === undefined;

  const earlierOf = await readEarlier(db, t, volumeId, openingRecords.map((r) => r.captuaRecordId), imageRows, now);

  const sidesOf = publishedSides(await readPublishedPages(db, t, volumeId));

  const openings: ViewerOpening[] = openingRecords.map((r) => {
    const d = decisionOf.get(r.captuaRecordId);
    const images = viewerImages(imageRows.get(r.captuaRecordId));
    const draft = draftOf.get(r.captuaRecordId);
    if (draft && draft.decision !== null) {
      const meta = draftMeta.get(r.captuaRecordId);
      return {
        captuaRecordId: r.captuaRecordId,
        sequence: r.sequence,
        scannerStatus: r.status,
        images,
        decision: {
          decision: draft.decision,
          reason: draft.reason ?? null,
          side: draft.side ?? null,
          note: draft.note ?? null,
          problem: (draft.problem ?? null) as ViewerDecision["problem"],
          decidedBy: meta?.decided_by_name ?? null,
          decidedAt: meta?.decided_at ?? null,
          sentAt: null,
          draft: true,
        },
        rotations: draft.rotations.map((x) => ({ captureId: x.captureId, role: x.role as ImageRole, quarterTurns: x.quarterTurns })),
        published: sidesOf.get(r.captuaRecordId) ?? [],
        earlier: earlierOf.get(r.captuaRecordId) ?? null,
      };
    }
    return {
      captuaRecordId: r.captuaRecordId,
      sequence: r.sequence,
      scannerStatus: r.status,
      images,
      decision: d
        ? {
            decision: d.decision,
            reason: d.reason ?? null,
            side: d.side ?? null,
            note: d.note ?? null,
            problem: d.problem ?? null,
            decidedBy: d.decidedByName,
            decidedAt: d.decidedAt,
            sentAt: sentAt(d.setRevision, fetches),
          }
        : null,
      rotations: rotationsOf.get(r.captuaRecordId) ?? [],
      published: sidesOf.get(r.captuaRecordId) ?? [],
      earlier: earlierOf.get(r.captuaRecordId) ?? null,
    };
  });

  const actor = holding?.state === "in_review" ? await loadTaskActor(db, tenant, user) : null;
  return {
    volume: { id: volume.id, referenceCode: volume.referenceCode, title: volume.title ?? null },
    worker,
    published: volume.state === "published",
    reviewer: reviewer ? { id: reviewer.id, name: personName(reviewer.name, reviewer.email) } : null,
    delivery: {
      manifestId: delivery.id,
      handover: Number(handover?.n ?? 1),
      receivedAt: delivery.receivedAt,
      rejectedRecords: delivery.rejectedRecords,
      calibration: {
        status: delivery.calibrationStatus ?? null,
        skippedReason: delivery.calibrationSkippedReason ?? null,
        shots: Number(shots?.n ?? 0),
      },
    },
    openings,
    placeholders: records
      .filter((r) => r.status === "missing")
      .sort(bySequence)
      .map((r) => ({
        captuaRecordId: r.captuaRecordId,
        sequence: r.sequence,
        missingSide: (r.missingSide ?? "both") as ViewerPlaceholder["missingSide"],
        closedReason: r.closedReason ?? null,
        closedNote: r.closedNote ?? null,
        requestId: r.requestId ?? null,
        opening: isOpeningRecord(r),
        images: viewerImages(imageRows.get(r.captuaRecordId)),
      })),
    counts: draftRows.length > 0
      ? {
          openings: openings.length,
          images: openings.reduce((n, o) => n + o.images.length, 0),
          approved: openings.filter((o) => decisionClass(o.decision?.decision) === "approved").length,
          rejected: openings.filter((o) => decisionClass(o.decision?.decision) === "rejected").length,
          excluded: openings.filter((o) => decisionClass(o.decision?.decision) === "excluded").length,
          decided: openings.filter((o) => o.decision !== null).length,
        }
      : {
          openings: openings.length,
          images: openings.reduce((n, o) => n + o.images.length, 0),
          approved: set?.approved ?? 0,
          rejected: set?.rejected ?? 0,
          excluded: set?.excluded ?? 0,
          decided: set?.decided ?? 0,
        },
    revision: set?.revision ?? 0,
    // While a review holds the delivery, only its doer decides, as drafts.
    canDecide: !locked && (holding === null || (isDoer && (QC_DRAFTING_STATES as readonly string[]).includes(holding.state))),
    review: holding
      ? {
          taskId: holding.id,
          state: holding.state as ViewerReview["state"],
          writeId: holding.writeId,
          assignee: holding.assigneeId ? await personOf(db, holding.assigneeId) : null,
          isDoer,
          mayReview: actor !== null && mayReview(actor, { ...holding, reviewerPool: holding.reviewerPool as TaskReviewerPool | null }, captureQcKind),
          reviewerChange: actor && (await reviewerChange(db, tenant, actor, await readTask(db, t, holding.id))),
        }
      : null,
    locked,
    tiles: await tilesFor(db, t, delivery.id, now),
    missing:
      delivery.contractMinor === null || delivery.contractMinor < MISSING_PAGES_MINOR
        ? { offered: false, why: "contract" }
        : locked
          ? { offered: false, why: "locked" }
          : { offered: true, why: null },
    requests: (
      await db
        .select({
          id: captureQcRequests.id,
          afterRecordId: captureQcRequests.afterRecordId,
          count: captureQcRequests.count,
          expected: captureQcRequests.expected,
          note: captureQcRequests.note,
          requestedBy: captureQcRequests.requestedByName,
          sentAt: captureQcRequests.sentAt,
        })
        .from(captureQcRequests)
        .where(and(eq(captureQcRequests.tenantId, t), eq(captureQcRequests.deliveryId, delivery.id)))
        .orderBy(asc(captureQcRequests.requestedAt), asc(captureQcRequests.id))
        .all()
    ).map(({ sentAt, ...q }) => ({ ...q, draft: sentAt === null })),
  };
}

/** A person by id, named as the queue names people. */
async function personOf(db: DrizzleD1Database<any>, id: string): Promise<{ id: string; name: string }> {
  const row = await db.get<{ name: string | null; email: string }>(sql`SELECT name, email FROM users WHERE id = ${id}`);
  return { id, name: row ? personName(row.name, row.email) : "" };
}

/** Image rows as the viewer draws them: left, right, then a single. */
function viewerImages(rows: ImageRow[] | undefined): ViewerImage[] {
  return (rows ?? [])
    .map((i) => ({ captureId: i.captureId, role: i.role as ImageRole, pageKey: i.pageKey }))
    .sort(byRole);
}

/**
 * The earlier rejection of each of `recordIds` that the viewer can show
 * (module header): the latest earlier delivery rejected it, the current
 * delivery's images of it (`current`) are new, and the rejecting
 * delivery's review tiles are ready and not purged.
 */
async function readEarlier(
  db: DrizzleD1Database<any>,
  t: string,
  volumeId: string,
  recordIds: number[],
  current: Map<number, ImageRow[]>,
  now: number,
): Promise<Map<number, ViewerEarlier>> {
  const out = new Map<number, ViewerEarlier>();

  // Which handover of the volume each delivery was, by `seq`, and the
  // latest earlier one: the only one compared with.
  const handovers = await db
    .select({ id: captureDeliveries.id, state: captureDeliveries.state })
    .from(captureDeliveries)
    .where(
      and(
        eq(captureDeliveries.tenantId, t),
        eq(captureDeliveries.pipelineVolumeId, volumeId),
        inArray(captureDeliveries.state, ["registered", "superseded"]),
      ),
    )
    .orderBy(asc(captureDeliveries.seq))
    .all();
  const handoverOf = new Map(handovers.map((h, i) => [h.id, i + 1]));
  const latest = handovers.filter((h) => h.state === "superseded").pop()?.id;
  if (latest === undefined) return out;

  // That delivery's own rejections: a rejection by an older delivery that
  // the latest one left undecided, or cleared, is not compared with.
  const wanted = new Set(recordIds);
  const rejections = [...(await readEarlierRejections(db, t, volumeId))].filter(
    ([id, d]) => wanted.has(id) && d.deliveryId === latest,
  );
  if (rejections.length === 0) return out;

  const run = (await readLatestReviewRuns(db, t, [latest], now)).get(latest);
  if (run === undefined || run.state !== "ready" || run.purged) return out;
  const readable = [latest];

  for (const deliveryId of readable) {
    const ids = rejections.filter(([, d]) => d.deliveryId === deliveryId).map(([id]) => id);
    const earlierImages = new Map<number, ImageRow[]>();
    for (let i = 0; i < ids.length; i += READ_CHUNK) {
      const rows = await db
        .select(imageColumns)
        .from(captureImages)
        .where(
          and(
            eq(captureImages.tenantId, t),
            eq(captureImages.deliveryId, deliveryId),
            inArray(captureImages.captuaRecordId, ids.slice(i, i + READ_CHUNK)),
          ),
        )
        .all();
      for (const [id, list] of groupByRecord(rows)) earlierImages.set(id, list);
    }
    for (const [id, d] of rejections) {
      if (d.deliveryId !== deliveryId) continue;
      const before = signature(earlierImages.get(id));
      if (before === null || before === signature(current.get(id))) continue;
      out.set(id, {
        deliveryId,
        handover: handoverOf.get(deliveryId) ?? 0,
        images: viewerImages(earlierImages.get(id)?.filter((i) => i.recordStatus !== null && isOpening(i.recordStatus))),
        decision: {
          // The earlier decision as made: a missing page stays one.
          decision: d.decision,
          reason: d.reason ?? null,
          side: d.side ?? null,
          note: d.note ?? null,
          decidedBy: d.decidedByName,
          decidedAt: d.decidedAt,
        },
      });
    }
  }
  return out;
}

/** The joins of a pipeline volume `v` to a check `c` and its current delivery `d`: the check asked for when it is finished, else the last one of the volume's last run. */
const checkJoins = (t: string, asked: SQL) => sql`LEFT JOIN pipeline_page_checks c ON c.tenant_id = ${t} AND c.id = COALESCE(
      (SELECT a.id FROM pipeline_page_checks a WHERE a.tenant_id = ${t} AND a.id = ${asked} AND a.pipeline_volume_id = v.id AND a.origin = 'run' AND a.finished_at IS NOT NULL),
      ${latestCheckIdSql(t, sql`v.id`, sql`v.last_run_id`)})
    LEFT JOIN capture_deliveries d ON d.tenant_id = ${t} AND d.pipeline_volume_id = v.id AND d.state = 'registered'`;

/** Whether the volume's current delivery was received after the check was opened, so its pages are not the ones checked. */
const isOfEarlierDelivery = (v: Record<string, any>) => v.received_at !== null && Number(v.received_at) > Number(v.opened_at);

/** The status a page check refuses with: 404 with no check, or an earlier delivery's unless it was asked for; null when it opens. */
const pageCheckRefusal = (v: Record<string, any>, mayOpen: boolean, asked: string | null): 403 | 404 | null =>
  !mayOpen ? 403 : v.check_id === null || (v.check_id !== asked && isOfEarlierDelivery(v)) ? 404 : null;

/** Those of the checks whose page opens for the person. Whoever may answer a check is one of its people or works in capture. */
export async function openPageChecks(db: DrizzleD1Database<any>, tenant: Tenant, user: User, checkIds: readonly string[]): Promise<Set<string>> {
  const t = tenant.id;
  const worker = await isQcWorker(db, tenant, user);
  const rows = await db.all<Record<string, any>>(sql`SELECT q.id AS asked, q.finished_at, v.id, ${pageCheckPersonSql(t, sql`c.id`, user.id)} AS person, c.id AS check_id, c.created_at AS opened_at, d.received_at
    FROM pipeline_page_checks q
    JOIN pipeline_volumes v ON v.tenant_id = q.tenant_id AND v.id = q.pipeline_volume_id
    ${checkJoins(t, sql`q.id`)}
    WHERE q.tenant_id = ${t} AND q.origin = 'run' AND q.id IN (SELECT value FROM json_each(${JSON.stringify(checkIds)}))`);
  const may = (v: Record<string, any>) => worker || Number(v.person) === 1;
  const others = rows.filter((v) => !may(v) && v.check_id !== null).map((v) => v.check_id as string);
  const reviews = others.length > 0 ? await checksToReview(db, tenant, user, others) : new Set<string>();
  return new Set(rows.filter((v) => pageCheckRefusal(v, may(v) || reviews.has(v.check_id), v.finished_at === null ? null : v.asked) === null).map((v) => v.asked as string));
}

/** Whether the volume's pages are other than the ones the run reported; false for a run that reported none. */
async function pagesChanged(db: DrizzleD1Database<any>, t: string, runId: string, volumeId: string): Promise<boolean> {
  const row = await db.get<{ reported: string | null; listed: string | null }>(sql`SELECT
      (SELECT json_group_array(k) FROM (SELECT json_extract(j.value, '$[0]') AS k FROM pipeline_run_volumes rv JOIN json_each(rv.page_digests) j
        WHERE rv.tenant_id = ${t} AND rv.run_id = ${runId} AND rv.pipeline_volume_id = ${volumeId} ORDER BY k)) AS reported,
      (SELECT json_group_array(k) FROM (SELECT p.page_key AS k FROM (${volumePagesSql(t, volumeId)}) p ORDER BY k)) AS listed`);
  return row?.reported != null && row.reported !== "[]" && row.reported !== row.listed;
}

/** The last check of the volume's processed pages, or the finished one asked for (module header). */
export async function loadPageCheck(db: DrizzleD1Database<any>, tenant: Tenant, user: User, volumeId: string, now: number, checkId: string | null = null): Promise<PageCheckView | null> {
  const t = tenant.id;
  const volume = await db.get<Record<string, any>>(sql`SELECT v.id, v.reference_code, s.title, ${pageCheckPersonSql(t, sql`c.id`, user.id)} AS person,
      c.id AS check_id, (c.id IS ${latestCheckIdSql(t, sql`v.id`, sql`v.last_run_id`)}) AS is_last, c.outcome, c.created_at AS opened_at, rv.tile_root, (rv.flags_truncated = 1 AND rv.flags_ingested_at IS NULL) AS flags_pending,
      (json_extract(rv.stages, '$.preprocess.detail.fold_parity_learned') = 0) AS fold_not_found,
      d.id AS delivery_id, d.route, d.received_at
    FROM pipeline_volumes v
    ${checkJoins(t, sql`${checkId}`)}
    LEFT JOIN descriptions s ON s.tenant_id = ${t} AND s.id = v.description_id
    LEFT JOIN pipeline_run_volumes rv ON rv.tenant_id = ${t} AND rv.run_id = c.run_id AND rv.pipeline_volume_id = v.id
    WHERE v.tenant_id = ${t} AND v.id = ${volumeId}`);
  if (!volume) return null;
  const check = volume.check_id === null ? null : await readPageCheck(db, t, volume.check_id);
  const access = check ? await checkAccess(db, tenant, user, check) : null;
  const worker = await isQcWorker(db, tenant, user);
  const mayApprove = check !== null && (await checksToReview(db, tenant, user, [check.id])).has(check.id);
  const mayOpen = Number(volume.person) === 1 || access?.may === true || worker || mayApprove;
  const refusal = pageCheckRefusal(volume, mayOpen, check?.finished ? checkId : null);
  if (refusal === 403) throw refuse(403);
  if (refusal !== null || !check) return null;

  // The volume's pages, turns and images are those of its present run, so an
  // earlier check has only the pages its own run reported, in their order.
  // So has a finished one whose volume has had a page excluded or added since.
  const earlier = Number(volume.is_last) !== 1 || isOfEarlierDelivery(volume) || (check.finished && (await pagesChanged(db, t, check.runId, volumeId)));
  // The pages that were processed: those of an excluded opening are not among them.
  const rows = await db.all<Record<string, any>>(earlier ? sql`SELECT j.key + 1 AS seq, json_extract(j.value, '$[0]') AS page_key, 0 AS turns, a.answer, a.reason, a.note, 0 AS full_image
    FROM pipeline_run_volumes rv JOIN json_each(rv.page_digests) j
    LEFT JOIN pipeline_page_answers a ON a.check_id = ${check.id} AND a.page_key = json_extract(j.value, '$[0]')
    WHERE rv.tenant_id = ${t} AND rv.run_id = ${check.runId} AND rv.pipeline_volume_id = ${volumeId} ORDER BY j.key` : sql`SELECT p.page_key, p.seq, p.role, p.quarter_turns AS turns,
      a.answer, a.reason, a.note, (g.page_key IS NOT NULL) AS full_image
    FROM (${volumePagesSql(t, volumeId)}) p
    LEFT JOIN pipeline_page_answers a ON a.check_id = ${check.id} AND a.page_key = p.page_key
    LEFT JOIN pipeline_page_settings g ON g.tenant_id = ${t} AND g.pipeline_volume_id = ${volumeId} AND g.page_key = p.page_key
      AND g.setting = 'full_image' AND g.image_sha256 = p.image_sha256
    ORDER BY p.seq`);
  const flags = new Map<string, string[]>();
  const open = new Set<string>();
  for (const f of await db.all<{ page_key: string; code: string; open: number }>(sql`SELECT i.page_key, i.code, MAX(i.verdict IS NULL) AS open FROM pipeline_review_items i
    WHERE i.tenant_id = ${t} AND i.run_id = ${check.runId} AND i.pipeline_volume_id = ${volumeId} GROUP BY i.page_key, i.code ORDER BY i.page_key, i.code`)) {
    flags.set(f.page_key, [...(flags.get(f.page_key) ?? []), f.code]);
    if (Number(f.open) === 1) open.add(f.page_key);
  }
  const asked = check.pages === null ? null : new Set(check.pages);
  const listed = new Set(rows.map((r) => r.page_key as string));
  const strays = earlier ? [] : [...flags.keys()].filter((key) => !listed.has(key));
  const closed = new Set(
    strays.length === 0
      ? []
      : (await db.all<{ page_key: string }>(sql`SELECT page_key FROM pipeline_page_answers WHERE check_id = ${check.id}`)).map((a) => a.page_key),
  );
  // As the finish asks: an answer here, or a verdict of an earlier check unless this one names the page.
  const outside = strays.map((key) => ({ pageKey: key, flags: flags.get(key)!, closed: closed.has(key) || !(open.has(key) || asked?.has(key)) }));
  const pages = rows.map((r) => ({
    pageKey: r.page_key as string,
    position: Number(r.seq),
    role: (r.role ?? "single") as ImageRole,
    quarterTurns: Number(r.turns),
    flags: flags.get(r.page_key) ?? [],
    answer: r.answer === null ? null : { answer: r.answer as PageAnswer, reason: r.reason as CaptureQcReason | null, note: r.note as string | null },
    fullImage: Number(r.full_image) === 1,
    mustLook: asked === null || asked.has(r.page_key),
  }));
  const address = (await readTenantFederation(db, tenant))?.pipelineImageBaseUrl?.trim().replace(/\/+$/, "");
  const task = check.task?.state === "in_review" ? await readTask(db, t, check.task.id) : null;
  const actor = task && (await loadTaskActor(db, tenant, user));
  return {
    reviewerChange: actor && (await reviewerChange(db, tenant, actor, task)),
    approve: task && mayApprove && kindAvailable(tenant, pageCheckKind) ? task.writeId : null,
    volume: { id: volume.id, referenceCode: volume.reference_code, title: volume.title?.trim() || volume.reference_code },
    worker,
    deliveryId: volume.delivery_id,
    fromFile: volume.route === "file",
    previews: !earlier && volume.delivery_id !== null && (await tilesFor(db, t, volume.delivery_id, now)).state === "ready",
    imageBase: !earlier && address && volume.tile_root ? `${address}/${tenant.slug}/${volume.tile_root}/` : null,
    check: {
      id: check.id,
      revision: check.revision,
      finished: check.finished,
      outcome: volume.outcome as PageCheckOutcome | null,
      superseded: check.superseded,
      earlier,
      flagsPending: Number(volume.flags_pending) === 1,
      foldNotFound: Number(volume.fold_not_found) === 1,
      mayAnswer: access!.may,
    },
    pages,
    outside,
    unchanged: pages.filter((p) => !p.mustLook).length,
  };
}

// @version v0.12.0
