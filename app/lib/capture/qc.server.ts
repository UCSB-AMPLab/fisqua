/**
 * Capture QC — Decisions, Reviewers and the Decisions Endpoint
 *
 * This module deals with capture QC's decisions, in the shape the
 * Captua exchange contract gives them: recording them, choosing who
 * records them, and telling the Captua unit what was decided. Capture
 * QC looks again, in Fisqua, at
 * the openings a unit handed over. Each opening, one Captua record, is
 * approved, rejected for retake with one reason, or excluded as not a
 * page (a test shot of the rig, a duplicate), and a reviewer may
 * correct the rotation of individual images. A rejection of an opening
 * with two images also names the side to retake, as `side`: `left`,
 * `right` or `both`. An exclusion asks for no retake; its images are
 * left out of processing (`dispatch.server.ts`). A volume goes to
 * processing only once every opening is approved or excluded
 * (`hold.server.ts`).
 *
 * An image is named by its capture id and its role together. A capture
 * is one trigger of the rig: a dual-camera capture writes a left and a
 * right image under the same capture id, a single-camera capture one
 * image whose role is `single`. A rotation therefore names both, and the
 * two halves of a spread carry their corrections separately. The role
 * comes from the manifest, never from a filename's `_c<n>` suffix:
 * which camera took which side is set per capture.
 *
 * Decisions belong to a delivery, the capture manifest they were made
 * on: the volume's current delivery is the one `registered`, which holds
 * it, whether it came over the link or from a manifest file with the
 * registration command (its `route`); both are decided the same way. A
 * retake arrives as a new manifest that supersedes the older delivery.
 * The new delivery starts with the approvals of the openings whose
 * images it did not change, which its registration carries over
 * (`carry.server.ts`), and with every other opening undecided. The openings
 * of a delivery are its records `in_review` or `approved` in the
 * manifest, the ones that became pages; a decision for any other record
 * is refused.
 *
 * `recordDecisionsAction` is the body of the signed-in route
 * `POST /admin/capture/volumes/:volumeId/decisions`. While a capture QC
 * review (`capture.qc`) holds the volume's current delivery (assigned,
 * in progress, sent back or in review), it refuses with 409
 * `review_in_progress`, naming the task: decisions are then the doer's
 * drafts (`qc-drafts.server.ts`), and reach the set when the review is
 * sent to the scanner. Its write carries both conditions again
 * (`extraGuard`): no review holds the delivery, and the writer is still
 * the review's person or, where an admin flag on their own workspace
 * admitted them, their user row still holds it, or their steward's
 * place or grant still stands (`decisionsAuthority`,
 * which reads the stored rows, not the session); a review that took the delivery after the check
 * answers `review_in_progress`, lost access 403 `access_changed`. The command
 * line's writes carry neither. The checks a body passes against the delivery are
 * `checkDecisionBody`, which the drafts route shares. It reads the
 * volume in the request's tenant (404 `volume_not_found`), then lets
 * through the people of the volume's review (`qc-people.server.ts`), whoever works in the
 * digitization area (`canWorkInArea`: a workspace admin, which a
 * federation steward's grant makes them, a super admin, the
 * digitization admin, or a federation staff grant) and the federation's
 * stewards (`isFederationSteward`); anyone else gets a bare 403. The JSON body is `{records: [{captuaRecordId, decision,
 * reason?, side?, note?, rotations?: [{captureId, role, quarterTurns}]}],
 * manifestId, expectedRevision?}`, with `role` one of `left`, `right` and `single`,
 * and may decide some openings and leave the rest undecided. Each entry
 * replaces that opening's decision whole, rotations included, so an
 * entry without `rotations` clears the opening's corrections. An entry
 * whose `decision` is null clears the opening's decision and its
 * rotations, and takes no reason, side, note or rotation; the opening
 * is undecided again and leaves the set the unit reads. A decision can
 * be cleared only while the unit has not fetched it: once a fetch of
 * the set answered the decision's revision or a later one
 * (`capture_qc_fetches`), the request is refused whole with 409
 * `decision_sent`, listing the openings in `captua_record_ids`, and the
 * reviewer changes the decision instead.
 * `manifestId` is required and must name the delivery the decisions were
 * made on, which must be the current one: a retake keeps its record ids
 * and brings new images, so decisions made on an earlier handover would
 * otherwise approve images nobody saw (409 `delivery_changed`, naming
 * the current delivery). The checks, in order: the shape (400
 * `invalid_request`, naming each path: a rejection needs a reason, an
 * approval takes none and no side, an exclusion takes no reason, no side
 * and no rotation, `other` needs a note, a note is 1 to 2,000
 * characters, quarter-turns are 1 to 3, every rotation has a role, no
 * opening twice and no image, a capture id with its role, twice); a
 * current delivery (409 `no_capture_delivery`); no run started on the
 * volume (409 `run_started`): received, held by no open run and named
 * by no run; every record an opening of the delivery (422
 * `unknown_records`) and every rotated capture id and role one of that
 * record's images in the delivery (422 `unknown_captures`, listing each
 * by record, capture id and role); and a side given exactly for each
 * rejection of an opening with two images in the delivery (400
 * `invalid_request`, naming each `records.<i>.side` that is missing or
 * given on an opening with one image); no exclusion of an opening the
 * volume was published with, nor a missing page on a side published
 * (422 `published_opening`, listing the records), since a reopened
 * volume keeps its published pages; no approval of an opening whose
 * retake was sent to the unit from a page flag and not withdrawn before
 * the unit read it, nor a clearing of its decision, by which the unit
 * would no longer be asked for it (409 `awaiting_retake`): it is decided
 * on the handover that brings the retake. The answer lists those
 * openings in `captua_record_ids`, in the volume's order, gives the
 * first one's sequence as `opening`, and says in `clearing` whether that
 * one was being cleared. Last, no decision being cleared already fetched
 * by the unit (409 `decision_sent`).
 *
 * The write (`buildDecisionStatements`) is one D1 batch, and every
 * statement in it carries the same guard: the delivery is still the
 * volume's registered one and the volume is still in the state just
 * checked. A run that claims the volume, or a retake that supersedes the
 * delivery, between the read and the batch therefore makes every
 * statement a no-op, and the run or the retake wins. The batch creates
 * the delivery's set with its opening count if it has none, deletes the
 * rotations of the openings being decided and the decisions of those
 * being cleared, removes the earlier decisions kept for either when a
 * request for a new capture replaced them (`keepsPrior`), writes the other decisions and their rotations,
 * recounts the set (decided, approved, rejected, excluded, the bytes
 * of its notes) and gives it its state (`retakes_requested` with any
 * rejection, `approved` once every opening is approved or excluded,
 * `in_capture_qc` otherwise), a new `decisionsId`, `decidedAt`
 * and `revision`, and this request's write id. The batch's last
 * statement reads the set back by that write id, inside the same
 * transaction, so the outcome is settled by the batch itself and a
 * concurrent writer that commits right after cannot change the answer.
 * Just before that read, the batch writes the save's audit row, an
 * `audit_log` row of action `capture_qc_decision` (migration 0124),
 * selected from the set by this request's write id, so it exists only
 * where the decisions landed; a refusal, before the batch or inside it,
 * leaves none. The row names the decider and their home tenant as the
 * actor, the tenant as the target, the volume as target kind
 * `pipeline_volume`, and the impersonation session if any (`QcActor`,
 * which the route gives). Its `details` (`qcAuditDetails`) are the
 * delivery's `manifestId`, the set's new `revision`, the counts of
 * openings accepted, rejected, excluded and cleared, each rejection's
 * record id, reason and side, and the record ids cleared; no note and
 * no rotation. Details are held to `QC_AUDIT_DETAILS_BYTES`: cleared
 * ids are dropped from the end first, then rejections, and the row then
 * says `truncated: true`; the counts are always exact.
 * A save that leaves every opening of a volume reopened after publication
 * approved or excluded, and nothing asked of the unit, gives the volume
 * back its published state in the same batch (`undoReopenStatements`).
 * The answer is 200 `{decisionsId, revision}` when that read finds the
 * set; otherwise the guard failed and the answer says why (`run_started`,
 * then `awaiting_retake` when a retake of an approved or cleared opening
 * was sent after the check, `decision_sent` when the unit fetched a
 * cleared decision after it, then `delivery_changed` or `revision_changed`). A batch that
 * clears openings carries their record ids in its guard, which checks
 * each one's decision as it stands when the batch runs against the
 * unit's fetches. A decision written by another request after the
 * check, and fetched before the batch, therefore makes every statement
 * a no-op, even on an opening that was undecided at the check.
 *
 * `expectedRevision` makes the write a compare-and-set. It is the set's
 * revision the writer last saw, 0 when the delivery had no set yet, and
 * every statement's guard then also requires the set to be still at
 * that revision (still absent for 0), or to carry this batch's own write
 * id. A write made on an older revision, such as the late commit of a
 * request whose connection was lost and whose retry already landed,
 * writes nothing and answers 409 `revision_changed` with the set's
 * current `revision`, so the writer re-reads and sends again. Two people
 * deciding on one volume at once therefore refuse each other's writes
 * and reconcile. Without `expectedRevision` no revision is checked. A set whose notes would pass 1,000,000 bytes is
 * refused whole by a CHECK, and the answer is 413
 * `decisions_too_large`. Payloads are bound as JSON values of at most
 * `PAYLOAD_CHUNK_BYTES`, so every statement stays within D1's 100 bound
 * parameters and 100 KB, and a volume of thousands of openings is
 * decided in one batch. A caller that writes the statements out as SQL
 * text, where a value counts towards the statement's size and each
 * apostrophe is doubled, passes its own `payload` budget.
 *
 * Assigning a volume's review is a move of its task
 * (`assignQcReviewAction` in `qc-tasks.server.ts`). `isQcWorker` (who
 * may decide on and assign any volume) is exported, and the people of a
 * volume's review come from `qc-people.server.ts`, so the review tiles'
 * download authorisation (`review-access.server.ts`) lets through
 * exactly the people these actions do.
 *
 * `handleVolumeDecisions` answers the unit's
 * `GET /api/capture/v1/volumes/<ref>/decisions` with the current
 * delivery's set, in the Captua exchange contract's shape:
 * `{decisionsId, decidedAt, manifestId, records: [{captuaRecordId,
 * decision, reason, side, note, decidedBy, decidedAt, rotations:
 * [{captureId, role, quarterTurns}]}]}`, with `decision` one of
 * `approved`, `rejected` and `excluded` (a unit that predates
 * `excluded` skips a value it does not know),
 * `reason` only for a rejection, `side` only for a rejection that names
 * one, and `note` only where there is one. Every write gives the set a
 * new `decisionsId`, so a changed side or a cleared decision changes it
 * as any other change does. A set whose decisions were all cleared is
 * still the set, answered with `records: []`, so the unit learns that
 * nothing is decided any more.
 * `decidedBy` is the decider's display name as it was when they decided,
 * or "Fisqua reviewer" for a user without one; never an email address.
 * It authenticates as the link's other calls do (`authenticate`: the
 * tenant from the host, the scanner's token, the rate limit). A ref with
 * no current delivery, or whose current delivery has no decision set,
 * answers 404 with the problem `no-decisions`. The set, its decisions
 * and its rotations are read in one batch, so the answer is one
 * consistent state of the set. The same batch records that the unit
 * read that set (`capture_qc_fetches`): its `decisionsId`, the set's
 * revision, and when the unit first and last read it. Each decision
 * carries the revision of the write that last wrote it
 * (`set_revision`), so a rejection is known to have reached the unit
 * once a fetch answered that revision or a later one. The record is
 * written whenever the delivery has a set, which is when the answer is
 * the set, and it changes nothing in the answer. The Retakes screen
 * reads it to tell a rejection the unit has from one it has not yet
 * fetched. Its size is bounded by what feeds it:
 * one record per opening of a manifest of at most 5 MiB, at most two
 * rotations each (an opening is one single image or a left and a right),
 * ids and names of at most 256 characters, and notes of at most
 * 1,000,000 bytes together.
 *
 * @version v0.12.0
 */

import { and, asc, eq, isNotNull, or, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { z } from "zod";
import {
  captureDeliveries,
  captureImages,
  captureQcDecisions,
  captureQcFetches,
  captureQcRequests,
  captureQcRotations,
  captureQcSets,
  pipelineVolumes,
  users,
} from "../../db/schema";
import type { Tenant, User } from "../../context";
import { isFederationSteward } from "../federation.server";
import { canAdministerArea, canWorkInArea } from "../user-access.server";
import { readIsPlatformAdmin } from "../platform-admin.server";
import { ACCESS_CHANGED } from "../access-refusal";
import { composeBatchGuard, isBatchGuardError } from "../batch-guard.server";
import { accessHeldSql, platformAdminSql, type HeldAccess } from "../privilege-guards.server";
import { readPublishedPages } from "../pages/published-pages.server";
import { rawBatchItem, readCappedBody } from "../pipeline/callback.server";
import { CAPTURE_QC_KIND } from "../tasks/types";
import { isQcPersonOf, qcPersonHeldSql } from "./qc-people.server";
import { CAPTURE_IMAGE_ROLES, CAPTURE_QC_DECISIONS, CAPTURE_QC_REASONS, CAPTURE_QC_SIDES, QC_PROBLEMS } from "../validation/enums";
import { SET_STATE_SQL } from "./hold.server";
import { authenticate, MAX_NOTE_CHARS, unpackJson, volumeStillOpen, type CaptureLinkDeps } from "./link.server";
import { isOpeningRecord, MAX_FIELD_CHARS, type CaptureProblem, type RecordStatusFields } from "./manifest";
import { publishedSides } from "./published-openings";
import { newCaptureDueSql, undoReopenStatements } from "./reopen.server";

/** The largest decisions request accepted, in bytes. */
export const MAX_DECISIONS_BODY_BYTES = 4 * 1024 * 1024;
/** The most openings one request may decide. */
export const MAX_DECISIONS_PER_REQUEST = 10_000;
/** The bytes of JSON one statement binds as a single value. */
export const PAYLOAD_CHUNK_BYTES = 60_000;
/** The bytes every note of a set may take together (a CHECK in 0094). */
export const MAX_SET_NOTES_BYTES = 1_000_000;
/**
 * The bytes of every note a delivery's set sends the unit: those of its
 * decisions and those of its missing-opening requests. A request still a
 * draft is counted too, since the one write that counts while it is one
 * sends it.
 */
export const notesBytesSql = (tenantId: string, deliveryId: string): SQL => sql`(
  (SELECT COALESCE(SUM(length(CAST(x4.note AS BLOB))), 0) FROM capture_qc_decisions x4 WHERE x4.tenant_id = ${tenantId} AND x4.delivery_id = ${deliveryId})
  + (SELECT COALESCE(SUM(length(CAST(x6.note AS BLOB))), 0) FROM capture_qc_requests x6 WHERE x6.tenant_id = ${tenantId} AND x6.delivery_id = ${deliveryId}))`;
/** The bytes a decisions save's audit `details` may take. */
export const QC_AUDIT_DETAILS_BYTES = 40_000;
/** Most openings one request asks for (`capture_qc_requests.count`). */
export const MAX_REQUEST_COUNT = 100;
/** Most characters of a request's `expected` text. */
export const MAX_EXPECTED_CHARS = 256;
/** Most requests one body names. */
export const MAX_REQUESTS_PER_BODY = 100;
/** The first contract minor version whose handovers take missing pages and requests (§10). */
export const MISSING_PAGES_MINOR = 9;
/** Ids a refusal lists before it counts the rest. */
const LISTED_IDS = 100;

export interface CaptureQcDeps {
  db: DrizzleD1Database<any>;
  now: () => number;
  newId: () => string;
}

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

const JSON_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function refusal(status: number, error: string, detail: Record<string, unknown> = {}): Response {
  return json(status, { error, ...detail });
}

const byteLength = (text: string) => new TextEncoder().encode(text).length;
const chars = (text: string) => Array.from(text).length;

// ---------------------------------------------------------------------------
// Reads shared by the actions
// ---------------------------------------------------------------------------

interface VolumeRow {
  id: string;
  state: string;
}

async function readVolume(db: DrizzleD1Database<any>, tenantId: string, volumeId: string): Promise<VolumeRow | undefined> {
  return db
    .select({ id: pipelineVolumes.id, state: pipelineVolumes.state })
    .from(pipelineVolumes)
    .where(and(eq(pipelineVolumes.tenantId, tenantId), eq(pipelineVolumes.id, volumeId)))
    .get();
}

/** The volume's current delivery: the one `registered`, which holds it. */
export async function readCurrentDelivery(
  db: DrizzleD1Database<any>,
  tenantId: string,
  volumeId: string,
): Promise<{ id: string; records: string | null; contractMinor: number | null } | undefined> {
  return db
    .select({ id: captureDeliveries.id, records: captureDeliveries.records, contractMinor: captureDeliveries.contractMinor })
    .from(captureDeliveries)
    .where(
      and(
        eq(captureDeliveries.tenantId, tenantId),
        eq(captureDeliveries.pipelineVolumeId, volumeId),
        eq(captureDeliveries.state, "registered"),
      ),
    )
    .get();
}


/** The states in which a capture QC review holds its delivery: decisions are drafts then (`qc-drafts.server.ts`). */
export const QC_HOLDING_STATES = ["assigned", "in_progress", "sent_back", "in_review"] as const;

export interface HoldingTask {
  id: string;
  state: string;
  assigneeId: string | null;
  writeId: string;
  reviewerId: string | null;
  reviewerPool: string | null;
  projectId: string;
}

/** The capture QC task holding the delivery, if any. */
export async function readHoldingQcTask(db: DrizzleD1Database<any>, tenantId: string, deliveryId: string): Promise<HoldingTask | null> {
  const row = await db.get<{
    id: string;
    state: string;
    assignee_id: string | null;
    write_id: string;
    reviewer_id: string | null;
    reviewer_pool: string | null;
    project_id: string;
  }>(
    sql`SELECT id, state, assignee_id, write_id, reviewer_id, reviewer_pool, project_id FROM tasks WHERE tenant_id = ${tenantId} AND kind = ${CAPTURE_QC_KIND}
      AND subject_type = 'delivery' AND subject_id = ${deliveryId} AND state IN (${sql.join(QC_HOLDING_STATES.map((v) => sql`${v}`), sql`, `)}) LIMIT 1`,
  );
  return row
    ? {
        id: row.id,
        state: row.state,
        assigneeId: row.assignee_id,
        writeId: row.write_id,
        reviewerId: row.reviewer_id,
        reviewerPool: row.reviewer_pool,
        projectId: row.project_id,
      }
    : null;
}

/**
 * Who may decide on and assign any volume: whoever works in the
 * digitization area (its admins and federation staff grants), and the
 * federation's stewards.
 */
export async function isQcWorker(db: DrizzleD1Database<any>, tenant: Tenant, user: User): Promise<boolean> {
  return canWorkInArea(user, "digitization") || (await isFederationSteward(db, user, tenant));
}

/** What makes the person a worker of `isQcWorker`, to be asked again with a write or a read (`accessHeldSql`); null when nothing does. */
export async function qcWorkerHeld(db: DrizzleD1Database<any>, tenant: Tenant, user: User): Promise<HeldAccess | null> {
  if (canWorkInArea(user, "digitization")) return { userId: user.id, asRequester: true, worksIn: "capture" };
  return (await isFederationSteward(db, user, tenant)) ? { userId: user.id, asRequester: true, steward: true } : null;
}

/** Whether no run has started on the volume, by the guard the write carries. */
export async function stillOpen(db: DrizzleD1Database<any>, tenantId: string, volumeId: string, now: number): Promise<boolean> {
  const row = await db
    .select({ id: pipelineVolumes.id })
    .from(pipelineVolumes)
    .where(and(eq(pipelineVolumes.tenantId, tenantId), eq(pipelineVolumes.id, volumeId), volumeStillOpen(tenantId, volumeId, now)))
    .get();
  return row !== undefined;
}

export async function readJsonBody(request: Request, limit: number): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const bytes = await readCappedBody(request, limit);
  if (bytes === null) return { ok: false, response: refusal(413, "too_large") };
  try {
    return { ok: true, value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) };
  } catch {
    return { ok: false, response: refusal(400, "invalid_request", { detail: "malformed_json" }) };
  }
}

export function pathsOf(issues: z.core.$ZodIssue[]): string {
  return [...new Set(issues.map((i) => i.path.join(".") || "(body)"))].slice(0, LISTED_IDS).join(", ");
}

// ---------------------------------------------------------------------------
// Recording decisions
// ---------------------------------------------------------------------------

const rotationSchema = z
  .object({
    captureId: z.string().min(1).max(MAX_FIELD_CHARS),
    role: z.enum(CAPTURE_IMAGE_ROLES),
    quarterTurns: z.number().int().min(1).max(3),
  })
  .strict();

const decisionSchema = z
  .object({
    captuaRecordId: z.number().int(),
    // Null clears the opening's decision.
    decision: z.enum(CAPTURE_QC_DECISIONS).nullable(),
    reason: z.enum(CAPTURE_QC_REASONS).optional(),
    side: z.enum(CAPTURE_QC_SIDES).optional(),
    note: z.string().optional(),
    problem: z.enum(QC_PROBLEMS).optional(),
    rotations: z.array(rotationSchema).max(2).optional(),
  })
  .strict()
  .superRefine((d, ctx) => {
    // A missing page names the side that is missing, left or right, and
    // nothing to retake or turn.
    if (d.decision === "missing_page") {
      if (d.side !== "left" && d.side !== "right") {
        ctx.addIssue({ code: "custom", path: ["side"], message: "a missing page names its side, left or right" });
      }
      if (d.reason !== undefined) ctx.addIssue({ code: "custom", path: ["reason"], message: "a missing page takes no reason" });
      if ((d.rotations ?? []).length > 0) {
        ctx.addIssue({ code: "custom", path: ["rotations"], message: "a missing page takes no rotations" });
      }
    }
    if (d.decision === "rejected" && d.reason === undefined) {
      ctx.addIssue({ code: "custom", path: ["reason"], message: "a rejection needs a reason" });
    }
    if (d.decision === "approved" && d.reason !== undefined) {
      ctx.addIssue({ code: "custom", path: ["reason"], message: "an approval takes no reason" });
    }
    if (d.decision === "approved" && d.side !== undefined) {
      ctx.addIssue({ code: "custom", path: ["side"], message: "an approval takes no side" });
    }
    // An excluded opening is not a page: nothing to retake, nothing to turn.
    if (d.decision === "excluded") {
      for (const key of ["reason", "side"] as const) {
        if (d[key] !== undefined) ctx.addIssue({ code: "custom", path: [key], message: `an exclusion takes no ${key}` });
      }
      if ((d.rotations ?? []).length > 0) {
        ctx.addIssue({ code: "custom", path: ["rotations"], message: "an exclusion takes no rotations" });
      }
    }
    if (d.decision === null) {
      for (const key of ["reason", "side", "note", "problem"] as const) {
        if (d[key] !== undefined) ctx.addIssue({ code: "custom", path: [key], message: `a cleared decision takes no ${key}` });
      }
      if ((d.rotations ?? []).length > 0) {
        ctx.addIssue({ code: "custom", path: ["rotations"], message: "a cleared decision takes no rotations" });
      }
    }
    if (d.note !== undefined && (chars(d.note) < 1 || chars(d.note) > MAX_NOTE_CHARS)) {
      ctx.addIssue({ code: "custom", path: ["note"], message: `a note is 1 to ${MAX_NOTE_CHARS} characters` });
    }
    if (d.reason === "other" && d.note === undefined) {
      ctx.addIssue({ code: "custom", path: ["note"], message: "a rejection for other needs a note" });
    }
    // An image is its capture id and its role together.
    const captures = (d.rotations ?? []).map((r) => `${r.captureId}\u0000${r.role}`);
    if (new Set(captures).size !== captures.length) {
      ctx.addIssue({ code: "custom", path: ["rotations"], message: "an image is rotated twice" });
    }
  });

/**
 * A request for openings never captured (contract §10.4), as the body
 * names it. Its `id`, when the viewer minted one, is the stored id. A
 * request whose id is already saved is a replay when it is the same
 * request on the same delivery, and is left out of the write, so a
 * retried write saves it once; under that id anything else is refused
 * (409 `request_id_conflict`, listing the ids), as is a body naming one
 * id twice. A body that only replays saved requests is answered with the
 * set as it stands, marked `replayed: true`, with no write, after the
 * write's own authorization and review checks (`recordDecisionsAction`).
 */
const requestSchema = z
  .object({
    /** The id the viewer minted, so a retried write saves the request once; absent, Fisqua mints one. */
    id: z.string().regex(/^[A-Za-z0-9-]{8,64}$/).optional(),
    afterRecordId: z.number().int(),
    count: z.number().int().min(1).max(MAX_REQUEST_COUNT).nullable().optional(),
    expected: z.string().min(1).max(MAX_EXPECTED_CHARS).optional(),
    note: z.string(),
  })
  .strict()
  // Counted in characters at parse time: `MAX_NOTE_CHARS` comes from a
  // module that imports this one, so it is read here, not at load.
  .superRefine((r, ctx) => {
    if (chars(r.note) < 1 || chars(r.note) > MAX_NOTE_CHARS) {
      ctx.addIssue({ code: "custom", path: ["note"], message: `a note is 1 to ${MAX_NOTE_CHARS} characters` });
    }
  });

export const decisionsBodySchema = z
  .object({
    manifestId: z.string().min(1).max(MAX_FIELD_CHARS),
    records: z.array(decisionSchema).max(MAX_DECISIONS_PER_REQUEST),
    requests: z.array(requestSchema).max(MAX_REQUESTS_PER_BODY).optional(),
    /** Draft requests to delete (the drafts route only). */
    clearRequests: z.array(z.string().min(1).max(MAX_FIELD_CHARS)).max(MAX_REQUESTS_PER_BODY).optional(),
    expectedRevision: z.number().int().min(0).optional(),
  })
  .strict()
  .superRefine((b, ctx) => {
    if (b.records.length + (b.requests?.length ?? 0) + (b.clearRequests?.length ?? 0) === 0) {
      ctx.addIssue({ code: "custom", path: ["records"], message: "the body decides, requests or clears something" });
    }
    const seen = new Set<number>();
    b.records.forEach((r, i) => {
      if (seen.has(r.captuaRecordId)) {
        ctx.addIssue({ code: "custom", path: ["records", i, "captuaRecordId"], message: "an opening is decided twice" });
      }
      seen.add(r.captuaRecordId);
    });
  });

export type DecisionsBody = z.infer<typeof decisionsBodySchema>;

/** A missing-opening request as the batch writes it. */
export interface PlannedRequest {
  id: string;
  afterRecordId: number;
  count: number | null;
  expected: string | null;
  note: string;
}

/** One opening's decision, each rotated image named by capture id and role, as the batch writes it. */
export interface PlannedDecision {
  captuaRecordId: number;
  /** Null clears the opening's decision. */
  decision: (typeof CAPTURE_QC_DECISIONS)[number] | null;
  reason: (typeof CAPTURE_QC_REASONS)[number] | null;
  /** The side to retake, for a rejection of an opening with two images; null otherwise. */
  side: (typeof CAPTURE_QC_SIDES)[number] | null;
  note: string | null;
  /** The problem code of the shared QC vocabulary, for a draft; absent or null otherwise. */
  problem?: string | null;
  rotations: Array<{ captureId: string; role: string; quarterTurns: number }>;
}

export interface DecisionWrite {
  tenantId: string;
  volumeId: string;
  deliveryId: string;
  openingCount: number;
  decisions: PlannedDecision[];
  userId: string;
  userName: string;
  decisionsId: string;
  writeId: string;
  now: number;
  /** The set's revision the writer last saw (0: no set yet); absent, no revision is checked. */
  expectedRevision?: number;
  /** A further condition every statement carries (the signed-in route's: still allowed, no review holding the delivery). */
  extraGuard?: SQL;
  /** The openings being cleared; absent or empty when none is. */
  clears?: number[];
  /** How the payloads are measured and capped; absent, `BOUND_PAYLOAD`. */
  payload?: PayloadBudget;
  /** The save's audit row; absent, the batch writes none. */
  audit?: DecisionAudit;
  /** Missing-opening requests to write, sent with the set; absent, none. */
  requests?: PlannedRequest[];
  /**
   * The write is a request's, which leaves the openings asked for: the
   * earlier decisions kept for them (`capture_qc_prior_decisions`) stay.
   * Absent, they are removed.
   */
  keepsPrior?: boolean;
}

/** Who saved the decisions, beyond the user: the route reads both from the request's context. */
export interface QcActor {
  /** The actor's home tenant: the grant's for a steward or staff grant, the user's own otherwise. */
  homeTenantId: string;
  impersonationSessionId: string | null;
}

/** The audit row of a decisions save, as `buildDecisionStatements` inserts it. */
export interface DecisionAudit {
  id: string;
  actorUserId: string;
  actorEmail: string;
  actorTenantId: string;
  impersonationSessionId: string | null;
  /** `qcAuditDetails`; its `revision` is replaced by the set's, inside the batch. */
  details: QcAuditDetails;
}

export interface QcAuditDetails {
  manifestId: string;
  revision: number;
  counts: { accepted: number; rejected: number; excluded: number; cleared: number };
  rejections: Array<{ captuaRecordId: number; reason: string; side?: string }>;
  cleared: number[];
  truncated?: true;
}

/**
 * The audit details of a decisions save, at most `limit` bytes of JSON
 * whatever revision the batch writes into them: cleared ids are dropped
 * from the end first, then rejections, and `truncated` is set. The
 * counts stay exact; notes and rotations are never included.
 */
export function qcAuditDetails(
  manifestId: string,
  decisions: PlannedDecision[],
  limit: number = QC_AUDIT_DETAILS_BYTES,
): QcAuditDetails {
  const counts = { accepted: 0, rejected: 0, excluded: 0, cleared: 0 };
  const rejections: QcAuditDetails["rejections"] = [];
  const cleared: number[] = [];
  for (const d of decisions) {
    if (d.decision === null) {
      counts.cleared += 1;
      cleared.push(d.captuaRecordId);
    } else if (d.decision === "approved") counts.accepted += 1;
    else if (d.decision === "excluded") counts.excluded += 1;
    else {
      counts.rejected += 1;
      rejections.push({ captuaRecordId: d.captuaRecordId, reason: d.reason ?? "", ...(d.side ? { side: d.side } : {}) });
    }
  }
  const details: QcAuditDetails = { manifestId, revision: 0, counts, rejections, cleared };
  // Measured with the largest revision, so the one written in still fits.
  const size = (d: QcAuditDetails) => byteLength(JSON.stringify({ ...d, revision: Number.MAX_SAFE_INTEGER }));
  if (size(details) <= limit) return details;

  // Each entry's bytes and its comma, against the details with both lists empty.
  const base = size({ ...details, rejections: [], cleared: [], truncated: true });
  const listBytes = (items: unknown[]) => items.reduce<number>((n, x, i) => n + byteLength(JSON.stringify(x)) + (i > 0 ? 1 : 0), 0);
  let total = base + listBytes(rejections) + listBytes(cleared);
  const drop = (items: unknown[]) => {
    while (total > limit && items.length > 0) {
      const last = items.pop();
      total -= byteLength(JSON.stringify(last)) + (items.length > 0 ? 1 : 0);
    }
  };
  drop(cleared);
  drop(rejections);
  return { ...details, truncated: true };
}

/**
 * How a statement's JSON payloads are measured and capped: `cost` gives
 * an item's JSON text its size where the payload ends up, and a payload
 * holds items up to `limit` of it. Bound as a value, as the screen binds
 * it, an item costs its UTF-8 bytes (`BOUND_PAYLOAD`). A caller that
 * writes the payload into SQL text measures it as written there.
 */
export interface PayloadBudget {
  limit: number;
  cost: (json: string) => number;
}

export const BOUND_PAYLOAD: PayloadBudget = { limit: PAYLOAD_CHUNK_BYTES, cost: (text) => byteLength(text) };

/** JSON arrays of `items`, each within `budget` (an item never splits). */
export function payloadChunks(items: unknown[], budget: PayloadBudget = BOUND_PAYLOAD): string[] {
  const out: string[] = [];
  let current: string[] = [];
  let size = 2;
  for (const item of items) {
    const text = JSON.stringify(item);
    const cost = budget.cost(text) + 1;
    if (current.length > 0 && size + cost > budget.limit) {
      out.push(`[${current.join(",")}]`);
      current = [];
      size = 2;
    }
    current.push(text);
    size += cost;
  }
  if (current.length > 0) out.push(`[${current.join(",")}]`);
  return out;
}

/**
 * The guard every statement of a decisions batch carries: the delivery
 * is still the volume's registered one, and no run has started on the
 * volume. With an expected revision, the set is also still at that
 * revision (no set at all for 0), or already carries this batch's own
 * write id, which only an earlier statement of the same batch can have
 * given it. With `clears`, the openings the batch clears, no decision
 * the delivery now holds for any of them has been fetched by the unit: no
 * fetch answered its revision or a later one. The decisions are read
 * inside the statement, so a decision written after the action's own
 * check is judged too.
 */
function decisionGuard(
  t: string,
  volumeId: string,
  deliveryId: string,
  now: number,
  revision?: { expected: number; writeId: string },
  clears?: number[],
  budget: PayloadBudget = BOUND_PAYLOAD,
): SQL {
  const open = sql`EXISTS (SELECT 1 FROM capture_deliveries gd WHERE gd.tenant_id = ${t} AND gd.id = ${deliveryId}
      AND gd.pipeline_volume_id = ${volumeId} AND gd.state = 'registered')
    AND ${volumeStillOpen(t, volumeId, now)}`;
  // No decision held for an opening being cleared has reached the unit.
  const fetchedClears = payloadChunks(clears ?? [], budget).map(
    (ids) => sql`NOT EXISTS (SELECT 1 FROM capture_qc_decisions gc JOIN capture_qc_fetches gf
        ON gf.tenant_id = gc.tenant_id AND gf.delivery_id = gc.delivery_id AND gf.set_revision >= gc.set_revision
      WHERE gc.tenant_id = ${t} AND gc.delivery_id = ${deliveryId}
        AND gc.captua_record_id IN (SELECT value FROM json_each(${ids})))`,
  );
  const base = fetchedClears.length === 0 ? open : sql`${open} AND ${sql.join(fetchedClears, sql` AND `)}`;
  if (revision === undefined) return base;
  const seen =
    revision.expected === 0
      ? sql`NOT EXISTS (SELECT 1 FROM capture_qc_sets rs WHERE rs.tenant_id = ${t} AND rs.delivery_id = ${deliveryId})`
      : sql`EXISTS (SELECT 1 FROM capture_qc_sets rs WHERE rs.tenant_id = ${t} AND rs.delivery_id = ${deliveryId}
          AND rs.revision = ${revision.expected})`;
  return sql`${base} AND (${seen} OR EXISTS (SELECT 1 FROM capture_qc_sets ws WHERE ws.tenant_id = ${t}
      AND ws.delivery_id = ${deliveryId} AND ws.write_id = ${revision.writeId}))`;
}

/** The state a set's counts give it (`SET_STATE_SQL`). */
const SET_STATE = sql.raw(SET_STATE_SQL);

/** The statements of a decisions write, in order. Pure: it builds, it does not run. */
export function buildDecisionStatements(db: DrizzleD1Database<any>, w: DecisionWrite): BatchItem<"sqlite">[] {
  const { tenantId: t, volumeId, deliveryId: d, now } = w;
  const revision = w.expectedRevision === undefined ? undefined : { expected: w.expectedRevision, writeId: w.writeId };
  const budget = w.payload ?? BOUND_PAYLOAD;
  const ok = () => {
    const base = decisionGuard(t, volumeId, d, now, revision, w.clears, budget);
    return w.extraGuard ? sql`${base} AND ${w.extraGuard}` : base;
  };
  const out: BatchItem<"sqlite">[] = [];

  // a. The delivery's set, with its first decision.
  out.push(
    rawBatchItem(
      db,
      sql`INSERT INTO capture_qc_sets (tenant_id, delivery_id, pipeline_volume_id, decisions_id, decided_at, revision,
          opening_count, decided_count, approved_count, rejected_count, notes_bytes, state, state_entered_at, write_id)
        SELECT ${t}, ${d}, ${volumeId}, ${w.decisionsId}, ${now}, 1, ${w.openingCount}, 0, 0, 0, 0, 'in_capture_qc', ${now}, ${w.writeId}
        WHERE ${ok()}
          AND NOT EXISTS (SELECT 1 FROM capture_qc_sets es WHERE es.tenant_id = ${t} AND es.delivery_id = ${d})`,
    ),
  );

  // b. The rotations of the openings decided or cleared now: each entry
  // replaces the opening's corrections whole.
  for (const ids of payloadChunks(w.decisions.map((x) => x.captuaRecordId), budget)) {
    out.push(
      rawBatchItem(
        db,
        sql`DELETE FROM capture_qc_rotations WHERE tenant_id = ${t} AND delivery_id = ${d}
          AND captua_record_id IN (SELECT value FROM json_each(${ids}))
          AND ${ok()}`,
      ),
    );
  }

  // b2. The decisions of the openings cleared now.
  const cleared = w.decisions.filter((x) => x.decision === null);
  for (const ids of payloadChunks(cleared.map((x) => x.captuaRecordId), budget)) {
    out.push(
      rawBatchItem(
        db,
        sql`DELETE FROM capture_qc_decisions WHERE tenant_id = ${t} AND delivery_id = ${d}
          AND captua_record_id IN (SELECT value FROM json_each(${ids}))
          AND ${ok()}`,
      ),
    );
  }

  // b3. The earlier decisions kept for the openings decided or cleared
  // now: nothing is asked of them any more, or a person has decided again.
  if (!w.keepsPrior) {
    for (const ids of payloadChunks(w.decisions.map((x) => x.captuaRecordId), budget)) {
      out.push(
        rawBatchItem(
          db,
          sql`DELETE FROM capture_qc_prior_decisions WHERE tenant_id = ${t} AND delivery_id = ${d}
            AND captua_record_id IN (SELECT value FROM json_each(${ids}))
            AND ${ok()}`,
        ),
      );
    }
  }

  // c. The decisions, replacing any earlier one for the same opening, each
  // stamped with the revision step f gives the set: 1 for a set this
  // batch created, otherwise one past the revision it holds. The batch
  // is one transaction, so revisions follow the order writes commit in.
  const rows = w.decisions
    .filter((x) => x.decision !== null)
    .map((x) => ({ r: x.captuaRecordId, d: x.decision, re: x.reason, s: x.side, n: x.note, p: x.problem ?? null }));
  for (const chunk of payloadChunks(rows, budget)) {
    out.push(
      rawBatchItem(
        db,
        sql`INSERT INTO capture_qc_decisions (tenant_id, delivery_id, captua_record_id, decision, reason, side, note,
            problem, decided_by, decided_by_name, decided_at, set_revision)
          SELECT s.tenant_id, s.delivery_id, json_extract(j.value, '$.r'), json_extract(j.value, '$.d'),
            json_extract(j.value, '$.re'), json_extract(j.value, '$.s'), json_extract(j.value, '$.n'),
            json_extract(j.value, '$.p'), ${w.userId}, ${w.userName}, ${now},
            CASE WHEN s.write_id = ${w.writeId} THEN s.revision ELSE s.revision + 1 END
          FROM json_each(${chunk}) j
          JOIN capture_qc_sets s ON s.tenant_id = ${t} AND s.delivery_id = ${d}
          WHERE ${ok()}
          ON CONFLICT (tenant_id, delivery_id, captua_record_id) DO UPDATE SET decision = excluded.decision,
            reason = excluded.reason, side = excluded.side, note = excluded.note, problem = excluded.problem,
            decided_by = excluded.decided_by, decided_by_name = excluded.decided_by_name, decided_at = excluded.decided_at,
            set_revision = excluded.set_revision`,
      ),
    );
  }

  // c2. The missing-opening requests, sent with the set; the same one already saved under its id stays as it is.
  const requests = (w.requests ?? []).map((q) => ({ i: q.id, a: q.afterRecordId, c: q.count, e: q.expected, n: q.note }));
  for (const chunk of payloadChunks(requests, budget)) {
    out.push(composeRequestIdsFree(db, t, d, chunk));
    out.push(
      rawBatchItem(
        db,
        sql`INSERT INTO capture_qc_requests (tenant_id, id, delivery_id, kind, after_record_id, count, expected, note,
            requested_by, requested_by_name, requested_at, sent_at)
          SELECT ${t}, json_extract(j.value, '$.i'), ${d}, 'missing_opening', json_extract(j.value, '$.a'),
            json_extract(j.value, '$.c'), json_extract(j.value, '$.e'), json_extract(j.value, '$.n'),
            ${w.userId}, ${w.userName}, ${now}, ${now}
          FROM json_each(${chunk}) j
          WHERE ${ok()}
          ON CONFLICT (tenant_id, id) DO NOTHING`,
      ),
    );
  }

  // d. Their rotations.
  const rotations = w.decisions.flatMap((x) =>
    x.rotations.map((r) => ({ r: x.captuaRecordId, c: r.captureId, ro: r.role, q: r.quarterTurns })),
  );
  for (const chunk of payloadChunks(rotations, budget)) {
    out.push(
      rawBatchItem(
        db,
        sql`INSERT INTO capture_qc_rotations (tenant_id, delivery_id, captua_record_id, capture_id, role, quarter_turns)
          SELECT s.tenant_id, s.delivery_id, json_extract(j.value, '$.r'), json_extract(j.value, '$.c'),
            json_extract(j.value, '$.ro'), json_extract(j.value, '$.q')
          FROM json_each(${chunk}) j
          JOIN capture_qc_sets s ON s.tenant_id = ${t} AND s.delivery_id = ${d}
          WHERE ${ok()}`,
      ),
    );
  }

  // e. The set's counts, from its decisions, and the bytes of its notes,
  // its requests' included. A set past its notes cap
  // fails its CHECK here, and the whole batch with it.
  out.push(
    rawBatchItem(
      db,
      sql`UPDATE capture_qc_sets SET
          decided_count = (SELECT COUNT(*) FROM capture_qc_decisions x1 WHERE x1.tenant_id = ${t} AND x1.delivery_id = ${d}),
          approved_count = (SELECT COUNT(*) FROM capture_qc_decisions x2 WHERE x2.tenant_id = ${t} AND x2.delivery_id = ${d}
            AND x2.decision = 'approved'),
          rejected_count = (SELECT COUNT(*) FROM capture_qc_decisions x3 WHERE x3.tenant_id = ${t} AND x3.delivery_id = ${d}
            AND x3.decision IN ('rejected', 'missing_page')),
          excluded_count = (SELECT COUNT(*) FROM capture_qc_decisions x5 WHERE x5.tenant_id = ${t} AND x5.delivery_id = ${d}
            AND x5.decision = 'excluded'),
          notes_bytes = ${notesBytesSql(t, d)}
        WHERE tenant_id = ${t} AND delivery_id = ${d} AND ${ok()}`,
    ),
  );

  // f. Its state, from the counts, and the new set's names. A set this
  // batch created keeps revision 1.
  out.push(
    rawBatchItem(
      db,
      sql`UPDATE capture_qc_sets SET
          state = ${SET_STATE},
          state_entered_at = CASE WHEN state = ${SET_STATE} THEN state_entered_at ELSE ${now} END,
          decisions_id = ${w.decisionsId}, decided_at = ${now},
          revision = CASE WHEN write_id = ${w.writeId} THEN revision ELSE revision + 1 END,
          write_id = ${w.writeId}
        WHERE tenant_id = ${t} AND delivery_id = ${d} AND ${ok()}`,
    ),
  );

  // f2. The save's audit row, only where the set carries this request's
  // write id, that is, where every statement above passed its guard. The
  // revision is the set's own, written into the details here.
  if (w.audit) {
    const a = w.audit;
    out.push(
      rawBatchItem(
        db,
        sql`INSERT INTO audit_log (id, created_at, actor_user_id, actor_user_id_text, actor_tenant_id, action,
            target_tenant_id, target_object_kind, target_object_id, impersonation_session_id, details)
          SELECT ${a.id}, ${now}, ${a.actorUserId}, ${a.actorEmail}, ${a.actorTenantId}, 'capture_qc_decision',
            ${t}, 'pipeline_volume', ${volumeId}, ${a.impersonationSessionId},
            json_set(${JSON.stringify(a.details)}, '$.revision', s.revision)
          FROM capture_qc_sets s
          WHERE s.tenant_id = ${t} AND s.delivery_id = ${d} AND s.write_id = ${w.writeId}`,
      ),
    );
  }

  // g. The outcome, read inside the batch: the set carries this request's
  // write id only if every statement above passed its guard. A later
  // writer cannot change what this returns.
  out.push(
    db
      .select({ decisionsId: captureQcSets.decisionsId, revision: captureQcSets.revision })
      .from(captureQcSets)
      .where(
        and(
          eq(captureQcSets.tenantId, t),
          eq(captureQcSets.deliveryId, d),
          eq(captureQcSets.writeId, w.writeId),
        ),
      ) as unknown as BatchItem<"sqlite">,
  );
  return out;
}

/** The set revision of each decision among `ids` that the delivery holds; an undecided opening is absent. */
async function readClearedRevisions(
  db: DrizzleD1Database<any>,
  tenantId: string,
  deliveryId: string,
  ids: number[],
): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  for (const chunk of payloadChunks(ids)) {
    const rows = (await db
      .select({ captuaRecordId: captureQcDecisions.captuaRecordId, setRevision: captureQcDecisions.setRevision })
      .from(captureQcDecisions)
      .where(
        and(
          eq(captureQcDecisions.tenantId, tenantId),
          eq(captureQcDecisions.deliveryId, deliveryId),
          sql`${captureQcDecisions.captuaRecordId} IN (SELECT value FROM json_each(${chunk}))`,
        ),
      )
      .all()) as Array<{ captuaRecordId: number; setRevision: number }>;
    for (const r of rows) out.set(r.captuaRecordId, r.setRevision);
  }
  return out;
}

/** Of the decisions in `revisions`, those a fetch by the unit has carried, in record order. */
/**
 * The database's own clock, in the epoch milliseconds the columns hold,
 * for a time that is compared with another write's: a time taken in the
 * Worker before a batch can be earlier than a write that went in first.
 */
export const databaseNowSql: SQL<number> = sql<number>`CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER)`;

/**
 * The openings among `ids` that a scanner's delivery has a retake
 * request on: one sent and open, or one withdrawn after the unit read
 * it, whether it came from a published page or from a page check
 * (`newCaptureDueSql`). The unit is to bring the opening back, so capture QC neither
 * approves it nor clears its decision on this delivery.
 */
export const askedOpeningsSql = (tenantId: string, deliveryId: string, ids: number[]): SQL =>
  sql`SELECT ar.sent_record_id AS id FROM retake_requests ar
    JOIN capture_deliveries ad ON ad.tenant_id = ar.tenant_id AND ad.id = ar.sent_delivery_id AND ad.route = 'link'
    WHERE ar.tenant_id = ${tenantId} AND ar.sent_delivery_id = ${deliveryId} AND ar.stage = 'sent' AND ar.kind = 'replace'
      AND ar.state IN ('open', 'withdrawn') AND ar.sent_record_id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
    UNION SELECT na.value AS id FROM json_each(${JSON.stringify(ids)}) na
      WHERE EXISTS (SELECT 1 FROM capture_deliveries nd WHERE nd.tenant_id = ${tenantId} AND nd.id = ${deliveryId} AND na.value IN (${newCaptureDueSql("nd")}))
    ORDER BY id`;

/** The openings a body approves, and with `clears` those whose decision it clears. */
const settledIn = (body: DecisionsBody, clears: boolean) =>
  body.records.filter((r) => r.decision === "approved" || (clears && r.decision === null)).map((r) => r.captuaRecordId);

/** The refusal of a body that approves or clears an opening whose retake is still to come (module header); null when it does neither. */
async function awaitingRetake(
  db: DrizzleD1Database<any>,
  tenantId: string,
  deliveryId: string,
  body: DecisionsBody,
  records: DeliveryRecord[],
  clears: boolean,
): Promise<Response | null> {
  const settled = settledIn(body, clears);
  if (settled.length === 0) return null;
  const asked = new Set((await db.all<{ id: number }>(askedOpeningsSql(tenantId, deliveryId, settled))).map((r) => Number(r.id)));
  if (asked.size === 0) return null;
  const listed = records.filter((r) => asked.has(r.captuaRecordId)).sort((a, b) => a.sequence - b.sequence);
  return refusal(409, "awaiting_retake", {
    ...listedRecords(listed.map((r) => r.captuaRecordId)),
    opening: listed[0].sequence,
    clearing: body.records.some((r) => r.captuaRecordId === listed[0].captuaRecordId && r.decision === null),
  });
}

async function sentDecisions(
  db: DrizzleD1Database<any>,
  tenantId: string,
  deliveryId: string,
  revisions: Map<number, number>,
): Promise<number[]> {
  if (revisions.size === 0) return [];
  const row = await db
    .select({ fetched: sql<number | null>`MAX(${captureQcFetches.setRevision})` })
    .from(captureQcFetches)
    .where(and(eq(captureQcFetches.tenantId, tenantId), eq(captureQcFetches.deliveryId, deliveryId)))
    .get();
  const fetched = row?.fetched ?? null;
  if (fetched === null) return [];
  return [...revisions]
    .filter(([, revision]) => revision <= fetched)
    .map(([id]) => id)
    .sort((a, b) => a - b);
}

const listedRecords = (ids: number[]) => ({
  captua_record_ids: ids.slice(0, LISTED_IDS),
  ...(ids.length > LISTED_IDS ? { omitted: ids.length - LISTED_IDS } : {}),
});

const decisionSent = (ids: number[]): Response => refusal(409, "decision_sent", listedRecords(ids));

interface DeliveryRecord extends RecordStatusFields {
  captuaRecordId: number;
  sequence: number;
}

/**
 * The delivery's openings: its records read as `in_review` or `approved`
 * (`qcStatusOf`), a closed placeholder with an image among them and an
 * open one never.
 */
export function openingsOf(records: DeliveryRecord[]): Set<number> {
  return new Set(records.filter(isOpeningRecord).map((r) => r.captuaRecordId));
}

/** What the unit is told for a decider without a name. */
export const UNNAMED_REVIEWER = "Fisqua reviewer";

/** A display name for the unit: the user's name, at most 256 characters, never their email. */
export function displayName(user: Pick<User, "name">): string {
  const name = (user.name ?? "").trim() || UNNAMED_REVIEWER;
  return Array.from(name).slice(0, MAX_FIELD_CHARS).join("");
}

/**
 * The checks a decisions body passes against the volume's current
 * delivery, shared by the decisions route and the drafts route
 * (`qc-drafts.server.ts`): a current delivery, the body's `manifestId`
 * naming it, no run started, every record an opening, every rotated
 * image one of its images and a side exactly where a rejection needs
 * one. With `clears`, an entry without a decision clears the one saved,
 * and is refused on an opening whose retake is still to come; a draft
 * only goes. Answers the refusal, or the delivery, its openings and the
 * planned decisions.
 */
/** The saved requests among `ids`, in the workspace, by id. */
async function readSavedRequests(
  db: DrizzleD1Database<any>,
  t: string,
  ids: string[],
): Promise<Map<string, { deliveryId: string; afterRecordId: number; count: number | null; expected: string | null; note: string }>> {
  const out = new Map<string, { deliveryId: string; afterRecordId: number; count: number | null; expected: string | null; note: string }>();
  for (let i = 0; i < ids.length; i += 90) {
    const part = ids.slice(i, i + 90);
    const rows = await db.all<{ id: string; delivery_id: string; after_record_id: number; count: number | null; expected: string | null; note: string }>(
      sql`SELECT id, delivery_id, after_record_id, count, expected, note FROM capture_qc_requests
        WHERE tenant_id = ${t} AND id IN (${sql.join(part.map((x) => sql`${x}`), sql`, `)})`,
    );
    for (const r of rows) {
      out.set(r.id, { deliveryId: r.delivery_id, afterRecordId: r.after_record_id, count: r.count, expected: r.expected, note: r.note });
    }
  }
  return out;
}

export const REQUEST_ID_TAKEN = "capture_qc_request_id_taken";

/**
 * The guard that no request of `chunk` (the JSON a write inserts from)
 * has the id of a saved request that differs from it in anything: two
 * requests made at once under one id both pass `checkDecisionBody`, and
 * the second is refused here instead of being left out unsaid.
 */
export function composeRequestIdsFree(db: DrizzleD1Database<any>, t: string, deliveryId: string, chunk: string): BatchItem<"sqlite"> {
  return composeBatchGuard(
    db,
    sql`NOT EXISTS (SELECT 1 FROM json_each(${chunk}) j JOIN capture_qc_requests q ON q.tenant_id = ${t} AND q.id = json_extract(j.value, '$.i')
      WHERE q.delivery_id <> ${deliveryId} OR q.after_record_id IS NOT json_extract(j.value, '$.a') OR q.count IS NOT json_extract(j.value, '$.c')
        OR q.expected IS NOT json_extract(j.value, '$.e') OR q.note IS NOT json_extract(j.value, '$.n'))`,
    REQUEST_ID_TAKEN,
  );
}

/** The answer when that guard stopped a write: the body checked again, which now names the ids taken. */
export async function requestIdsTaken(
  db: DrizzleD1Database<any>,
  t: string,
  volumeId: string,
  body: DecisionsBody,
  now: number,
  requests: readonly PlannedRequest[],
  clears = false,
): Promise<Response> {
  const again = await checkDecisionBody(db, t, volumeId, body, now, clears);
  return again.ok ? refusal(409, "request_id_conflict", { request_ids: requests.map((q) => q.id).slice(0, LISTED_IDS) }) : again.response;
}

export async function checkDecisionBody(
  db: DrizzleD1Database<any>,
  t: string,
  volumeId: string,
  body: DecisionsBody,
  now: number,
  clears = false,
): Promise<
  | { ok: false; response: Response }
  | {
      ok: true;
      delivery: { id: string; records: string | null };
      deliveryId: string;
      records: DeliveryRecord[];
      openings: Set<number>;
      decisions: PlannedDecision[];
      requests: PlannedRequest[];
      /** Requests of the body already saved under their id, the same in every field; left out of `requests`. */
      replayed: number;
    }
> {
  const fail = (response: Response) => ({ ok: false as const, response });
  // The current delivery, and no run started.
  const delivery = await readCurrentDelivery(db, t, volumeId);
  if (!delivery || delivery.records === null) return fail(refusal(409, "no_capture_delivery", { volume_id: volumeId }));
  if (body.manifestId !== delivery.id) {
    return fail(refusal(409, "delivery_changed", { manifest_id: delivery.id }));
  }
  if (!(await stillOpen(db, t, volumeId, now))) return fail(refusal(409, "run_started", { volume_id: volumeId }));

  // Every record an opening, every rotated image one of its images: an
  // image is its capture id and its role, since both images of a spread
  // carry the capture id of the one trigger that wrote them.
  const records = JSON.parse(await unpackJson(delivery.records)) as DeliveryRecord[];
  const openings = openingsOf(records);
  const unknown = [...body.records.map((r) => r.captuaRecordId), ...(body.requests ?? []).map((r) => r.afterRecordId)].filter(
    (id) => !openings.has(id),
  );
  if (unknown.length > 0) {
    return fail(refusal(422, "unknown_records", {
      captua_record_ids: unknown.slice(0, LISTED_IDS),
      ...(unknown.length > LISTED_IDS ? { omitted: unknown.length - LISTED_IDS } : {}),
    }));
  }
  const images = await db
    .select({
      captuaRecordId: captureImages.captuaRecordId,
      captureId: captureImages.captureId,
      role: captureImages.role,
    })
    .from(captureImages)
    .where(and(eq(captureImages.tenantId, t), eq(captureImages.deliveryId, delivery.id)))
    .all();
  const imageKey = (record: number, captureId: string, role: string) => `${record}\u0000${captureId}\u0000${role}`;
  const known = new Set(images.map((i) => imageKey(i.captuaRecordId, i.captureId, i.role)));
  const imageCount = new Map<number, number>();
  for (const i of images) imageCount.set(i.captuaRecordId, (imageCount.get(i.captuaRecordId) ?? 0) + 1);
  const unknownCaptures: Array<{ captua_record_id: number; capture_id: string; role: string }> = [];
  const decisions: PlannedDecision[] = body.records.map((r) => ({
    captuaRecordId: r.captuaRecordId,
    decision: r.decision,
    reason: r.reason ?? null,
    side: r.side ?? null,
    note: r.note ?? null,
    problem: r.problem ?? null,
    rotations: (r.rotations ?? []).map((rot) => {
      if (!known.has(imageKey(r.captuaRecordId, rot.captureId, rot.role))) {
        unknownCaptures.push({ captua_record_id: r.captuaRecordId, capture_id: rot.captureId, role: rot.role });
      }
      return { captureId: rot.captureId, role: rot.role, quarterTurns: rot.quarterTurns };
    }),
  }));
  if (unknownCaptures.length > 0) {
    return fail(refusal(422, "unknown_captures", {
      captures: unknownCaptures.slice(0, LISTED_IDS),
      ...(unknownCaptures.length > LISTED_IDS ? { omitted: unknownCaptures.length - LISTED_IDS } : {}),
    }));
  }

  // A side for every rejection of an opening with two images, and for no
  // other: an opening with one image has nothing to choose between.
  const sidePaths = body.records.flatMap((r, i) => {
    if (r.decision !== "rejected") return [];
    const pair = (imageCount.get(r.captuaRecordId) ?? 0) > 1;
    return pair === (r.side !== undefined) ? [] : [`records.${i}.side`];
  });
  if (sidePaths.length > 0) {
    return fail(refusal(400, "invalid_request", { detail: sidePaths.slice(0, LISTED_IDS).join(", ") }));
  }

  // Missing pages and requests (contract §10.4): only for a handover at
  // 1.9 or later, and a missing page only on an opening with two images.
  // The run limit is the guard every write carries (`volumeStillOpen`).
  const asksMissing = body.records.some((r) => r.decision === "missing_page") || (body.requests ?? []).length > 0;
  if (asksMissing && (delivery.contractMinor === null || delivery.contractMinor < MISSING_PAGES_MINOR)) {
    return fail(refusal(409, "contract_too_old", { manifest_id: delivery.id, minimum: `1.${MISSING_PAGES_MINOR}` }));
  }
  const singlePaths = body.records.flatMap((r, i) =>
    r.decision === "missing_page" && (imageCount.get(r.captuaRecordId) ?? 0) < 2 ? [`records.${i}.decision`] : [],
  );
  if (singlePaths.length > 0) {
    return fail(refusal(422, "missing_page_single_record", { detail: singlePaths.slice(0, LISTED_IDS).join(", ") }));
  }
  // The pages of a published volume stay in it: an opening of it is
  // rejected, never excluded, and none of its sides is marked missing.
  if (body.records.some((r) => r.decision === "excluded" || r.decision === "missing_page")) {
    const sides = publishedSides(await readPublishedPages(db, t, volumeId));
    const kept = body.records.filter((r) => {
      const published = sides.get(r.captuaRecordId);
      if (!published) return false;
      return r.decision === "excluded" || (r.decision === "missing_page" && published.includes(r.side ?? ""));
    });
    if (kept.length > 0) {
      return fail(refusal(422, "published_opening", { captua_record_ids: kept.slice(0, LISTED_IDS).map((r) => r.captuaRecordId) }));
    }
  }
  const awaited = await awaitingRetake(db, t, delivery.id, body, records, clears);
  if (awaited) return fail(awaited);
  const planned: PlannedRequest[] = (body.requests ?? []).map((r) => ({
    id: r.id ?? crypto.randomUUID(),
    afterRecordId: r.afterRecordId,
    count: r.count ?? null,
    expected: r.expected ?? null,
    note: r.note,
  }));
  // A request id already saved: the same request on this delivery is a
  // replay and is left out; anything else under that id is refused.
  // Two entries of one body under one id: refused whole, before anything is read or written.
  const givenIds = (body.requests ?? []).flatMap((r) => (r.id ? [r.id] : []));
  const twice = [...new Set(givenIds.filter((id, i) => givenIds.indexOf(id) !== i))];
  if (twice.length > 0) return fail(refusal(409, "request_id_conflict", { request_ids: twice.slice(0, LISTED_IDS) }));
  const saved = await readSavedRequests(db, t, givenIds);
  const conflicting: string[] = [];
  const requests = planned.filter((r) => {
    const was = saved.get(r.id);
    if (!was) return true;
    const same =
      was.deliveryId === delivery.id && was.afterRecordId === r.afterRecordId && was.count === r.count &&
      was.expected === r.expected && was.note === r.note;
    if (!same) conflicting.push(r.id);
    return false;
  });
  if (conflicting.length > 0) return fail(refusal(409, "request_id_conflict", { request_ids: conflicting.slice(0, LISTED_IDS) }));

  return { ok: true, delivery, deliveryId: delivery.id, records, openings, decisions, requests, replayed: planned.length - requests.length };
}

/** No capture QC review holds the delivery (an SQL expression). */
export function noHoldingReviewSql(t: string, deliveryId: string): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM tasks hk WHERE hk.tenant_id = ${t} AND hk.kind = ${CAPTURE_QC_KIND}
      AND hk.subject_type = 'delivery' AND hk.subject_id = ${deliveryId}
      AND hk.state IN (${sql.join(QC_HOLDING_STATES.map((x) => sql`${x}`), sql`, `)}))`;
}

/**
 * Who may write decisions on the volume through the signed-in route, and
 * what the write reads again inside its batch, decided once:
 *
 *   - the doer or named reviewer of the delivery's open review: still
 *     that person, and still admitted to the workspace (`qcPersonHeldSql`);
 *   - a platform admin, in any live workspace, their stored one included:
 *     their user row still holds the platform admin flag and the
 *     workspace is still live (`platformAdminSql`), or, on their stored
 *     workspace, the row still holds a local admin flag;
 *   - on their own workspace, someone whose user row holds the workspace
 *     admin, super admin or digitization admin flag: that row still holds
 *     one of them, on this workspace;
 *   - a federation steward, a holder of a federation grant, or an
 *     operator's impersonation session: their place in the federation,
 *     or the operator's own row, is read again (`accessHeldSql`);
 *   - anyone else: null (a bare 403).
 *
 * The flag is read from the request's user, so a flag taken away before
 * this request still refuses the write, in the batch.
 */
/**
 * The actor's workspace for the audit, whatever admitted them: the
 * workspace their stored user row belongs to, read once, whatever its
 * flags say (a platform admin's effective user carries the request's
 * workspace). Under an impersonation session, the route's actor's home.
 */
async function actorWorkspaceOf(db: DrizzleD1Database<any>, user: User, actor: QcActor): Promise<string> {
  if (actor.impersonationSessionId !== null) return actor.homeTenantId;
  const stored = await db.get<{ tenant_id: string }>(sql`SELECT tenant_id FROM users WHERE id = ${user.id}`);
  return stored?.tenant_id ?? actor.homeTenantId;
}

async function decisionsAuthority(
  db: DrizzleD1Database<any>,
  tenant: Tenant,
  volumeId: string,
  user: User,
  actor: QcActor,
): Promise<{ stillAllowed: SQL } | null> {
  const t = tenant.id;
  const localAdminSql = sql`EXISTS (SELECT 1 FROM users au WHERE au.id = ${user.id} AND au.tenant_id = ${t}
        AND (au.is_admin = 1 OR au.is_super_admin = 1 OR au.is_digitization_admin = 1))`;
  if (user.standing !== null && (await isQcPersonOf(db, t, volumeId, user.id))) {
    return { stillAllowed: qcPersonHeldSql(tenant, volumeId, user) };
  }
  // A platform admin's effective user carries every role flag and the
  // request workspace, so the stored row says where they belong.
  if (actor.impersonationSessionId === null && canAdministerArea(user, "digitization") && (await readIsPlatformAdmin(db, user.id))) {
    return { stillAllowed: sql`(${platformAdminSql(user.id, tenant)} OR ${localAdminSql})` };
  }
  const onHome = user.tenantId === t && actor.homeTenantId === t && actor.impersonationSessionId === null;
  if (onHome && canAdministerArea(user, "digitization")) {
    return { stillAllowed: localAdminSql };
  }
  const held = await qcWorkerHeld(db, tenant, user);
  return held ? { stillAllowed: accessHeldSql(tenant, held) } : null;
}

export async function recordDecisionsAction(
  deps: CaptureQcDeps,
  request: Request,
  volumeId: string,
  tenant: Tenant,
  user: User,
  actor: QcActor = { homeTenantId: user.tenantId, impersonationSessionId: null },
): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const { db } = deps;
  const t = tenant.id;

  // The volume, then who may decide on it.
  const volume = await readVolume(db, t, volumeId);
  if (!volume) return refusal(404, "volume_not_found");
  // Where the access comes from decides what the write reads again
  // (`decisionsAuthority`).
  const authority = await decisionsAuthority(db, tenant, volumeId, user, actor);
  if (!authority) throw new Response(null, { status: 403 });
  const stillAllowed = authority.stillAllowed;
  const actorTenantId = await actorWorkspaceOf(db, user, actor);

  // The body.
  const read = await readJsonBody(request, MAX_DECISIONS_BODY_BYTES);
  if (!read.ok) return read.response;
  const parsed = decisionsBodySchema.safeParse(read.value);
  if (!parsed.success) return refusal(400, "invalid_request", { detail: pathsOf(parsed.error.issues) });
  const body = parsed.data;

  // While a review holds the delivery, decisions are its doer's drafts.
  const held = await readCurrentDelivery(db, t, volumeId);
  const holding = held ? await readHoldingQcTask(db, t, held.id) : null;
  if (holding) return refusal(409, "review_in_progress", { task_id: holding.id });

  // Only a review's drafts are cleared as requests; a sent request stands.
  if ((body.clearRequests ?? []).length > 0) return refusal(400, "invalid_request", { detail: "clearRequests" });
  const now = deps.now();
  const checked = await checkDecisionBody(db, t, volumeId, body, now, true);
  if (!checked.ok) return checked.response;
  const { delivery, records, openings, decisions, requests } = checked;
  // A replay of requests already saved, deciding nothing: answered with
  // the set as it stands, marked `replayed`, with no write, revision or
  // audit row. One read carries the write's authorization and review
  // conditions and diagnoses itself; the branch never goes on to a write.
  if (body.records.length === 0 && requests.length === 0 && checked.replayed > 0) {
    const snap = await db.get<{ decisionsId: string | null; revision: number | null; allowed: number; taskId: string | null }>(
      sql`SELECT
        (SELECT s.decisions_id FROM capture_qc_sets s WHERE s.tenant_id = ${t} AND s.delivery_id = ${delivery.id}) AS decisionsId,
        (SELECT s.revision FROM capture_qc_sets s WHERE s.tenant_id = ${t} AND s.delivery_id = ${delivery.id}) AS revision,
        ${stillAllowed} AS allowed,
        (SELECT hk.id FROM tasks hk WHERE hk.tenant_id = ${t} AND hk.kind = ${CAPTURE_QC_KIND}
          AND hk.subject_type = 'delivery' AND hk.subject_id = ${delivery.id}
          AND hk.state IN (${sql.join(QC_HOLDING_STATES.map((x) => sql`${x}`), sql`, `)}) LIMIT 1) AS taskId`,
    );
    if (snap?.taskId) return refusal(409, "review_in_progress", { task_id: snap.taskId });
    if (Number(snap?.allowed ?? 0) !== 1) return refusal(403, ACCESS_CHANGED);
    if (snap?.decisionsId) return json(200, { decisionsId: snap.decisionsId, revision: Number(snap.revision), replayed: true });
    // Saved requests with no set to answer from: the page reads the volume again.
    return refusal(409, "revision_changed", { revision: 0 });
  }

  // A decision can be cleared only while the unit has not fetched it: no
  // fetch of the set answered the decision's revision or a later one.
  const clearing = body.records.filter((r) => r.decision === null).map((r) => r.captuaRecordId);
  const clearedRevisions = await readClearedRevisions(db, t, delivery.id, clearing);
  const sent = await sentDecisions(db, t, delivery.id, clearedRevisions);
  if (sent.length > 0) return decisionSent(sent);

  // The write.
  const writeId = deps.newId();
  const decisionsId = deps.newId();
  const statements = buildDecisionStatements(db, {
    tenantId: t,
    volumeId,
    deliveryId: delivery.id,
    openingCount: openings.size,
    decisions,
    userId: user.id,
    userName: displayName(user),
    decisionsId,
    writeId,
    now,
    expectedRevision: body.expectedRevision,
    clears: clearing,
    requests,
    // No review took the delivery after the check above.
    // Nor was a retake of an opening approved or cleared here sent since.
    extraGuard: sql`${stillAllowed} AND ${noHoldingReviewSql(t, delivery.id)}
      AND NOT EXISTS (${askedOpeningsSql(t, delivery.id, settledIn(body, true))})`,
    audit: {
      id: deps.newId(),
      actorUserId: user.id,
      actorEmail: user.email,
      actorTenantId,
      impersonationSessionId: actor.impersonationSessionId,
      details: qcAuditDetails(delivery.id, decisions),
    },
  });
  // Just before the read-back, which stays last: a volume reopened for a retake nobody asks for any more is published again.
  statements.splice(-1, 0, ...undoReopenStatements(db, { tenantId: t, volumeId, settledBy: { deliveryId: delivery.id, writeId } }));
  let results: unknown[];
  try {
    results = await db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  } catch (err) {
    if (isBatchGuardError(err, REQUEST_ID_TAKEN)) return requestIdsTaken(db, t, volumeId, body, now, requests, true);
    if (err instanceof Error && /notes_bytes/.test(err.message)) {
      return refusal(413, "decisions_too_large", { max_notes_bytes: MAX_SET_NOTES_BYTES });
    }
    throw err;
  }

  // The batch's own read-back: found only if this request's writes landed.
  const landed = results[results.length - 1] as Array<{ decisionsId: string; revision: number }>;
  if (landed.length === 1) return json(200, { decisionsId: landed[0].decisionsId, revision: landed[0].revision });

  // The guard did not hold: a review took the delivery, the writer is no
  // longer allowed, a run started, a newer delivery replaced this one, or
  // (with an expected revision) another write moved the set on.
  const tookIt = await readHoldingQcTask(db, t, delivery.id);
  if (tookIt) return refusal(409, "review_in_progress", { task_id: tookIt.id });
  const allowed = await db.get<{ ok: number }>(sql`SELECT ${stillAllowed} AS ok`);
  if (Number(allowed?.ok ?? 0) !== 1) return refusal(403, ACCESS_CHANGED);
  if (!(await stillOpen(db, t, volumeId, deps.now()))) return refusal(409, "run_started", { volume_id: volumeId });
  const awaited = await awaitingRetake(db, t, delivery.id, body, records, true);
  if (awaited) return awaited;
  // Read again: another request may have decided an opening being cleared.
  const fetchedSince = await sentDecisions(db, t, delivery.id, await readClearedRevisions(db, t, delivery.id, clearing));
  if (fetchedSince.length > 0) return decisionSent(fetchedSince);
  const current = await readCurrentDelivery(db, t, volumeId);
  if (body.expectedRevision !== undefined && current?.id === delivery.id) {
    const set = await db
      .select({ revision: captureQcSets.revision })
      .from(captureQcSets)
      .where(and(eq(captureQcSets.tenantId, t), eq(captureQcSets.deliveryId, delivery.id)))
      .get();
    return refusal(409, "revision_changed", { revision: set?.revision ?? 0 });
  }
  return refusal(409, "delivery_changed", { manifest_id: current?.id ?? null });
}

// ---------------------------------------------------------------------------
// The decisions endpoint
// ---------------------------------------------------------------------------

export interface DecisionsAnswer {
  decisionsId: string;
  decidedAt: string;
  manifestId: string;
  /** For a handover at 1.9 or later: the delivery's sent missing-opening requests (§10.4). */
  requests?: Array<{
    requestId: string;
    kind: "missing_opening";
    afterRecordId: number;
    count: number | null;
    expected: string | null;
    note: string;
    requestedBy: string;
    requestedAt: string;
  }>;
  records: Array<{
    captuaRecordId: number;
    decision: string;
    reason?: string;
    side?: string;
    note?: string;
    decidedBy: string;
    decidedAt: string;
    rotations: Array<{ captureId: string; role: string; quarterTurns: number }>;
  }>;
}

function noDecisions(ref: string, message: string): Response {
  const problem: CaptureProblem = { rule: "no-decisions", message, ref };
  return json(404, { problems: [problem] });
}

const iso = (ms: number) => new Date(ms).toISOString();

export async function handleVolumeDecisions(deps: CaptureLinkDeps, request: Request, ref: string): Promise<Response> {
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET", "Cache-Control": "no-store" } });
  const auth = await authenticate(deps, request);
  if (auth instanceof Response) return auth;
  const t = auth.tenant.id;
  const { db } = deps;

  const delivery =
    ref.length > MAX_FIELD_CHARS
      ? undefined
      : await db
          .select({ id: captureDeliveries.id, contractMinor: captureDeliveries.contractMinor })
          .from(captureDeliveries)
          .where(
            and(
              eq(captureDeliveries.tenantId, t),
              eq(captureDeliveries.referenceCode, ref),
              eq(captureDeliveries.state, "registered"),
            ),
          )
          .get();
  if (!delivery) return noDecisions(ref, `Fisqua holds no delivery for ${ref.slice(0, MAX_FIELD_CHARS)}`);

  // One batch, so the set, its decisions and its rotations agree, and
  // the fetch recorded is of the set as answered.
  const [sets, decisions, rotations, , requests] = await db.batch([
    db
      .select({ decisionsId: captureQcSets.decisionsId, decidedAt: captureQcSets.decidedAt })
      .from(captureQcSets)
      .where(and(eq(captureQcSets.tenantId, t), eq(captureQcSets.deliveryId, delivery.id))),
    db
      .select({
        captuaRecordId: captureQcDecisions.captuaRecordId,
        decision: captureQcDecisions.decision,
        reason: captureQcDecisions.reason,
        side: captureQcDecisions.side,
        note: captureQcDecisions.note,
        decidedByName: captureQcDecisions.decidedByName,
        decidedAt: captureQcDecisions.decidedAt,
      })
      .from(captureQcDecisions)
      .where(and(eq(captureQcDecisions.tenantId, t), eq(captureQcDecisions.deliveryId, delivery.id)))
      .orderBy(asc(captureQcDecisions.captuaRecordId)),
    db
      .select({
        captuaRecordId: captureQcRotations.captuaRecordId,
        captureId: captureQcRotations.captureId,
        role: captureQcRotations.role,
        quarterTurns: captureQcRotations.quarterTurns,
      })
      .from(captureQcRotations)
      .where(and(eq(captureQcRotations.tenantId, t), eq(captureQcRotations.deliveryId, delivery.id)))
      .orderBy(asc(captureQcRotations.captuaRecordId), asc(captureQcRotations.captureId), asc(captureQcRotations.role)),
    rawBatchItem(
      db,
      sql`INSERT INTO capture_qc_fetches (tenant_id, delivery_id, decisions_id, set_revision, first_fetched_at, last_fetched_at)
        SELECT fs.tenant_id, fs.delivery_id, fs.decisions_id, fs.revision, ${databaseNowSql}, ${databaseNowSql}
        FROM capture_qc_sets fs
        WHERE fs.tenant_id = ${t} AND fs.delivery_id = ${delivery.id}
        ON CONFLICT (tenant_id, decisions_id) DO UPDATE SET
          last_fetched_at = MAX(capture_qc_fetches.last_fetched_at, excluded.last_fetched_at)`,
    ),
    db
      .select({
        id: captureQcRequests.id,
        afterRecordId: captureQcRequests.afterRecordId,
        count: captureQcRequests.count,
        expected: captureQcRequests.expected,
        note: captureQcRequests.note,
        requestedByName: captureQcRequests.requestedByName,
        requestedAt: captureQcRequests.requestedAt,
      })
      .from(captureQcRequests)
      .where(
        and(
          eq(captureQcRequests.tenantId, t),
          eq(captureQcRequests.deliveryId, delivery.id),
          isNotNull(captureQcRequests.sentAt),
        ),
      )
      .orderBy(asc(captureQcRequests.requestedAt), asc(captureQcRequests.id)),
  ]);
  // A set whose decisions were all cleared is answered with no records.
  const set = sets[0];
  if (!set) return noDecisions(ref, `No opening of the current delivery of ${ref} is decided yet`);

  const rotationsOf = new Map<number, DecisionsAnswer["records"][number]["rotations"]>();
  for (const r of rotations) {
    const list = rotationsOf.get(r.captuaRecordId) ?? [];
    list.push({ captureId: r.captureId, role: r.role, quarterTurns: r.quarterTurns });
    rotationsOf.set(r.captuaRecordId, list);
  }
  const answer: DecisionsAnswer = {
    decisionsId: set.decisionsId,
    decidedAt: iso(set.decidedAt),
    manifestId: delivery.id,
    records: decisions.map((d) => ({
      captuaRecordId: d.captuaRecordId,
      decision: d.decision,
      ...(d.decision === "rejected" && d.reason !== null ? { reason: d.reason } : {}),
      ...((d.decision === "rejected" || d.decision === "missing_page") && d.side !== null ? { side: d.side } : {}),
      ...(d.note !== null ? { note: d.note } : {}),
      decidedBy: d.decidedByName,
      decidedAt: iso(d.decidedAt),
      rotations: rotationsOf.get(d.captuaRecordId) ?? [],
    })),
    ...(delivery.contractMinor !== null && delivery.contractMinor >= MISSING_PAGES_MINOR
      ? {
          requests: requests.map((q) => ({
            requestId: q.id,
            kind: "missing_opening" as const,
            afterRecordId: q.afterRecordId,
            count: q.count,
            expected: q.expected,
            note: q.note,
            requestedBy: q.requestedByName,
            requestedAt: iso(q.requestedAt),
          })),
        }
      : {}),
  };
  return json(200, answer);
}

/** Whether a failed batch broke the set's cap on the bytes of its notes (`capture_qc_sets.notes_bytes`). */
export function refusedByNotesCap(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth <= 5; e = (e as { cause?: unknown }).cause, depth += 1) {
    if (/CHECK constraint failed/i.test(e.message) && /notes_bytes/.test(e.message)) return true;
  }
  return false;
}

// @version v0.12.0
