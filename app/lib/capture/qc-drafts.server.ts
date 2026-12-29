/**
 * Capture QC — Drafts During a Review, and the Send to the Scanner
 *
 * This module deals with the decisions of a capture QC review while it
 * lasts. A review is a task (`capture.qc`,
 * `../tasks/kinds/capture-qc.server.ts`) on one delivery. While a task
 * holds the delivery (assigned, in progress, sent back or in review),
 * every decision made in the viewer is a draft (`capture_qc_drafts`),
 * which the unit never reads: `/status` and `/decisions` read the set
 * alone. The signed-in decisions route refuses then
 * (`review_in_progress`, `qc.server.ts`); Captua and the registration
 * command are unchanged.
 *
 *   - `readHoldingQcTask` reads the task that holds a delivery, if any.
 *   - `recordDraftsAction` is the body of the signed-in route
 *     `POST /admin/capture/volumes/:volumeId/drafts`. Only the task's
 *     doer, while it is assigned, in progress or sent back, writes
 *     drafts (a bare 403 otherwise; 409 `no_review` when no task holds
 *     the delivery). The body is the decisions route's, checked the same
 *     way (`checkDecisionBody`); `expectedRevision` is ignored, since a
 *     draft never changes the set. An entry replaces the opening's draft
 *     whole; an entry whose decision is null deletes the opening's
 *     draft, and the decision in the set, if any, stands. The batch
 *     carries a guard (`DRAFT_GUARD`): the task still held by the doer in
 *     those states, the delivery still the volume's registered one, no
 *     run started, and the doer not a volunteer of a workspace whose
 *     volunteers switch is off (a bare 403 for that); a failed guard answers `run_started`,
 *     `delivery_changed` or `review_changed`. Every write raises the
 *     drafts' version (`capture_qc_draft_versions`). A request whose id
 *     is already saved is left out when it is the same request on the
 *     same delivery, so a retried write saves it once, and refused
 *     otherwise (409 `request_id_conflict`, `checkDecisionBody`). The doer's first draft starts an assigned or sent-back task
 *     (`startTask`). The answer carries the task's write id and state as
 *     they stand after the write (`task`), read again after any start,
 *     made or refused, so the viewer's next move names the task's current
 *     write id whoever started it.
 *   - `composeSendFromDrafts` gives the statements the task's submission
 *     carries (the kind's `onSubmit`): the drafts become the set's
 *     decisions, each with the person who made it and when, their
 *     rotations replace the openings' rotations, the earlier decisions
 *     kept for those openings (`capture_qc_prior_decisions`) are
 *     removed, the set's counts, state and revision are written as a decisions write writes them, with a
 *     new `decisions_id`, the audit row names the sender, and the drafts
 *     are deleted. With no draft, the set is left alone. Two guards come
 *     first: the delivery still registered with no run started
 *     (`SEND_OPEN_GUARD`), the sender not a volunteer of a workspace whose
 *     volunteers switch is off (`SEND_VOLUNTEER_GUARD`, answered
 *     `not_allowed`), and the set as the sender's read left it
 *     (`SEND_SET_GUARD`). A third (`SEND_DRAFTS_GUARD`) requires the
 *     drafts' version the sender read with the drafts, and every opening
 *     decided by a draft or a decision of the set, recounted in the
 *     batch. After the set is written, a fourth (`SEND_WRITTEN_GUARD`)
 *     requires, where there was anything to send, the set to carry this
 *     send's write id and a decision for every opening, before the
 *     audit row, the requests' stamp and the deletes. The kind answers
 *     their failures as `run_started`, `delivery_changed`,
 *     `record_changed` or `drafts_changed`, and the set's cap on notes
 *     (`notes_bytes`) as `too_large`.
 *   - `composeDeleteDrafts` deletes a delivery's drafts, draft requests
 *     and the ids of the requests removed, for a review withdrawn or
 *     sent, and raises their version.
 *
 * Missing-opening requests (contract §10.4) made during a review are
 * drafts too: `capture_qc_requests` rows with no `sent_at`, written and
 * cleared (`clearRequests`) through the drafts route. The id of a
 * request cleared is kept (`capture_qc_cleared_requests`), and a request
 * with that id is not saved again, so one sent again late does not undo
 * its removal. The draft requests are stamped sent
 * by the send, which then also changes the set's `decisions_id` so the
 * unit reads them.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { sql, type SQL } from "drizzle-orm";
import type { Tenant, User } from "../../context";
import { composeBatchGuard, isBatchGuardError } from "../batch-guard.server";
import { rawBatchItem } from "../pipeline/callback.server";
import { ACCESS_CHANGED } from "../access-refusal";
import { accessHeldSql, volunteerOffSql } from "../privilege-guards.server";
import { SET_STATE_SQL } from "./hold.server";
import { volumeStillOpen } from "./link.server";
import {
  checkDecisionBody,
  composeRequestIdsFree,
  REQUEST_ID_TAKEN,
  requestIdsTaken,
  decisionsBodySchema,
  displayName,
  qcAuditDetails,
  readJsonBody,
  pathsOf,
  stillOpen,
  readCurrentDelivery,
  MAX_DECISIONS_BODY_BYTES,
  payloadChunks,
  notesBytesSql,
  type CaptureQcDeps,
  type PlannedDecision,
  type PlannedRequest,
  type QcActor,
  readHoldingQcTask,
  type HoldingTask,
} from "./qc.server";

export { readHoldingQcTask, QC_HOLDING_STATES, type HoldingTask } from "./qc.server";

/** The states in which the doer writes drafts. */
export const QC_DRAFTING_STATES = ["assigned", "in_progress", "sent_back"] as const;

export const DRAFT_GUARD = "capture_qc_draft";
export const SEND_OPEN_GUARD = "capture_qc_send_open";
export const SEND_SET_GUARD = "capture_qc_send_set";
export const SEND_DRAFTS_GUARD = "capture_qc_send_drafts";
export const SEND_VOLUNTEER_GUARD = "capture_qc_send_volunteer";
export const SEND_WRITTEN_GUARD = "capture_qc_send_written";

const JSON_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
const refusal = (status: number, error: string, detail: Record<string, unknown> = {}) => json(status, { error, ...detail });

const inList = (values: readonly string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);

/** Raises the version of a delivery's drafts by one (`capture_qc_draft_versions`). */
function bumpDraftVersion(db: DrizzleD1Database<any>, t: string, d: string): BatchItem<"sqlite"> {
  return rawBatchItem(
    db,
    sql`INSERT INTO capture_qc_draft_versions (tenant_id, delivery_id, version) VALUES (${t}, ${d}, 1)
      ON CONFLICT (tenant_id, delivery_id) DO UPDATE SET version = version + 1`,
  );
}

/** The version of a delivery's drafts: 0 when they were never written. */
export async function readDraftVersion(db: DrizzleD1Database<any>, tenantId: string, deliveryId: string): Promise<number> {
  const row = await db.get<{ version: number }>(
    sql`SELECT version FROM capture_qc_draft_versions WHERE tenant_id = ${tenantId} AND delivery_id = ${deliveryId}`,
  );
  return Number(row?.version ?? 0);
}

/** Records the doer's drafts (module header). */
export async function recordDraftsAction(
  deps: CaptureQcDeps,
  request: Request,
  volumeId: string,
  tenant: Tenant,
  user: User,
  start: (task: HoldingTask) => Promise<boolean>,
): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const { db } = deps;
  const t = tenant.id;

  const current = await readCurrentDelivery(db, t, volumeId);
  if (!current) return refusal(404, "volume_not_found");
  const task = await readHoldingQcTask(db, t, current.id);
  if (!task) return refusal(409, "no_review", { volume_id: volumeId });
  if (task.assigneeId !== user.id || !(QC_DRAFTING_STATES as readonly string[]).includes(task.state)) {
    throw new Response(null, { status: 403 });
  }
  // A doer left with no standing in effect writes nothing, and their body is not read.
  if (!user.standing) return refusal(403, ACCESS_CHANGED);

  const read = await readJsonBody(request, MAX_DECISIONS_BODY_BYTES);
  if (!read.ok) return read.response;
  const parsed = decisionsBodySchema.safeParse(read.value);
  if (!parsed.success) return refusal(400, "invalid_request", { detail: pathsOf(parsed.error.issues) });
  const now = deps.now();
  const checked = await checkDecisionBody(db, t, volumeId, parsed.data, now);
  if (!checked.ok) return checked.response;

  // The doer still reaches the workspace, with the standing they have now.
  const held = accessHeldSql(tenant, { userId: user.id, asRequester: true, standing: user.standing });
  const statements = buildDraftStatements(db, {
    tenantId: t,
    volumeId,
    deliveryId: checked.deliveryId,
    taskId: task.id,
    userId: user.id,
    held,
    userName: displayName(user),
    decisions: checked.decisions,
    now,
    requests: checked.requests,
    clearRequests: parsed.data.clearRequests,
  });
  try {
    await db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  } catch (err) {
    if (isBatchGuardError(err, REQUEST_ID_TAKEN)) return requestIdsTaken(db, t, volumeId, parsed.data, now, checked.requests);
    if (!isBatchGuardError(err, DRAFT_GUARD)) throw err;
    if (!(await stillOpen(db, t, volumeId, deps.now()))) return refusal(409, "run_started", { volume_id: volumeId });
    const off = await db.get<{ ok: number }>(sql`SELECT (${volunteerOffSql(t, user.id)} OR NOT ${held}) AS ok`);
    if (Number(off?.ok ?? 0) === 1) return refusal(403, ACCESS_CHANGED);
    const now2 = await readCurrentDelivery(db, t, volumeId);
    if (now2?.id !== checked.deliveryId) return refusal(409, "delivery_changed", { manifest_id: now2?.id ?? null });
    return refusal(409, "review_changed");
  }
  const starting = task.state === "assigned" || task.state === "sent_back";
  const moved = starting ? await start(task) : false;
  // The task as it stands now, whoever started it, so the viewer moves it
  // next with its current write id.
  const after = starting ? await readHoldingQcTask(db, t, checked.deliveryId) : task;
  return json(200, {
    drafts: checked.decisions.length,
    moved,
    task: after ? { writeId: after.writeId, state: after.state } : null,
  });
}

interface DraftWrite {
  tenantId: string;
  volumeId: string;
  deliveryId: string;
  taskId: string;
  userId: string;
  /** True while the doer still has the access the write was allowed on. */
  held: SQL;
  userName: string;
  decisions: PlannedDecision[];
  now: number;
  /** Missing-opening requests to draft; absent, none. */
  requests?: PlannedRequest[];
  /** Draft requests to delete, by id; a sent request stands. */
  clearRequests?: string[];
}

/** The statements of a drafts write: the guard, the deletes, the upserts. Pure. */
export function buildDraftStatements(db: DrizzleD1Database<any>, w: DraftWrite): BatchItem<"sqlite">[] {
  const { tenantId: t, deliveryId: d } = w;
  const out: BatchItem<"sqlite">[] = [
    composeBatchGuard(
      db,
      sql`EXISTS (SELECT 1 FROM tasks k WHERE k.tenant_id = ${t} AND k.id = ${w.taskId} AND k.assignee_id = ${w.userId}
          AND k.state IN (${inList(QC_DRAFTING_STATES)}))
        AND EXISTS (SELECT 1 FROM capture_deliveries gd WHERE gd.tenant_id = ${t} AND gd.id = ${d}
          AND gd.pipeline_volume_id = ${w.volumeId} AND gd.state = 'registered')
        AND ${volumeStillOpen(t, w.volumeId, w.now)}
        AND NOT ${volunteerOffSql(t, w.userId)}
        AND ${w.held}`,
      DRAFT_GUARD,
    ),
  ];
  const cleared = w.decisions.filter((x) => x.decision === null).map((x) => x.captuaRecordId);
  if (cleared.length > 0) {
    out.push(
      rawBatchItem(
        db,
        sql`DELETE FROM capture_qc_drafts WHERE tenant_id = ${t} AND delivery_id = ${d}
          AND captua_record_id IN (SELECT value FROM json_each(${JSON.stringify(cleared)}))`,
      ),
    );
  }
  const rows = w.decisions
    .filter((x) => x.decision !== null)
    .map((x) => ({
      r: x.captuaRecordId,
      d: x.decision,
      re: x.reason,
      s: x.side,
      n: x.note,
      p: x.problem ?? null,
      ro: JSON.stringify(x.rotations),
    }));
  // One JSON parameter per statement, each within D1's bound-value size.
  for (const chunk of payloadChunks(rows)) {
    out.push(
      rawBatchItem(
        db,
        sql`INSERT INTO capture_qc_drafts (tenant_id, delivery_id, captua_record_id, decision, reason, side, note, problem,
            decided_by, decided_by_name, decided_at, rotations)
          SELECT ${t}, ${d}, json_extract(j.value, '$.r'), json_extract(j.value, '$.d'), json_extract(j.value, '$.re'),
            json_extract(j.value, '$.s'), json_extract(j.value, '$.n'), json_extract(j.value, '$.p'),
            ${w.userId}, ${w.userName}, ${w.now}, json_extract(j.value, '$.ro')
          FROM json_each(${chunk}) j
          WHERE true
          ON CONFLICT (tenant_id, delivery_id, captua_record_id) DO UPDATE SET decision = excluded.decision,
            reason = excluded.reason, side = excluded.side, note = excluded.note, problem = excluded.problem,
            decided_by = excluded.decided_by, decided_by_name = excluded.decided_by_name,
            decided_at = excluded.decided_at, rotations = excluded.rotations`,
      ),
    );
  }
  if ((w.clearRequests ?? []).length > 0) {
    out.push(
      rawBatchItem(
        db,
        sql`DELETE FROM capture_qc_requests WHERE tenant_id = ${t} AND delivery_id = ${d} AND sent_at IS NULL
          AND id IN (SELECT value FROM json_each(${JSON.stringify(w.clearRequests)}))`,
      ),
      rawBatchItem(
        db,
        sql`INSERT INTO capture_qc_cleared_requests (tenant_id, delivery_id, request_id)
          SELECT ${t}, ${d}, value FROM json_each(${JSON.stringify(w.clearRequests)}) WHERE true ON CONFLICT DO NOTHING`,
      ),
    );
  }
  // A request whose id is already saved (a retried write) is left as it is, and one that was cleared is not saved again.
  const requests = (w.requests ?? []).map((q) => ({ i: q.id, a: q.afterRecordId, c: q.count, e: q.expected, n: q.note }));
  for (const chunk of payloadChunks(requests)) {
    out.push(composeRequestIdsFree(db, t, d, chunk));
    out.push(
      rawBatchItem(
        db,
        sql`INSERT INTO capture_qc_requests (tenant_id, id, delivery_id, kind, after_record_id, count, expected, note,
            requested_by, requested_by_name, requested_at, sent_at)
          SELECT ${t}, json_extract(j.value, '$.i'), ${d}, 'missing_opening', json_extract(j.value, '$.a'),
            json_extract(j.value, '$.c'), json_extract(j.value, '$.e'), json_extract(j.value, '$.n'),
            ${w.userId}, ${w.userName}, ${w.now}, NULL
          FROM json_each(${chunk}) j
          WHERE NOT EXISTS (SELECT 1 FROM capture_qc_cleared_requests cr WHERE cr.tenant_id = ${t} AND cr.delivery_id = ${d}
            AND cr.request_id = json_extract(j.value, '$.i'))
          ON CONFLICT (tenant_id, id) DO NOTHING`,
      ),
    );
  }
  out.push(bumpDraftVersion(db, t, d));
  return out;
}

const SET_STATE = sql.raw(SET_STATE_SQL);

export interface SendInput {
  tenantId: string;
  volumeId: string;
  deliveryId: string;
  now: number;
  decisionsId: string;
  writeId: string;
  /** The set's `write_id` as the sender's read found it; null when there is no set. */
  seenSetWriteId: string | null;
  /** The drafts' version (`readDraftVersion`), read before the drafts the audit row names. */
  seenDraftVersion: number;
  /** The audit row of the send, by the sender; absent, none. */
  audit?: { id: string; actorUserId: string; actorEmail: string; actor: QcActor; decisions: PlannedDecision[] };
}

/** The statements that send a review's drafts to the scanner (module header). Pure. */
export function composeSendFromDrafts(db: DrizzleD1Database<any>, w: SendInput): BatchItem<"sqlite">[] {
  const { tenantId: t, deliveryId: d, now } = w;
  const hasDrafts: SQL = sql`(EXISTS (SELECT 1 FROM capture_qc_drafts hd WHERE hd.tenant_id = ${t} AND hd.delivery_id = ${d})
    OR EXISTS (SELECT 1 FROM capture_qc_requests hq WHERE hq.tenant_id = ${t} AND hq.delivery_id = ${d} AND hq.sent_at IS NULL))`;
  const decidedOpenings: SQL = sql`(SELECT COUNT(*) FROM (
      SELECT x.captua_record_id FROM capture_qc_decisions x WHERE x.tenant_id = ${t} AND x.delivery_id = ${d}
      UNION SELECT y.captua_record_id FROM capture_qc_drafts y WHERE y.tenant_id = ${t} AND y.delivery_id = ${d}))`;
  const out: BatchItem<"sqlite">[] = [
    composeBatchGuard(
      db,
      sql`EXISTS (SELECT 1 FROM capture_deliveries gd WHERE gd.tenant_id = ${t} AND gd.id = ${d}
          AND gd.pipeline_volume_id = ${w.volumeId} AND gd.state = 'registered')
        AND ${volumeStillOpen(t, w.volumeId, now)}`,
      SEND_OPEN_GUARD,
    ),
    // The sender is not a volunteer whose workspace switched volunteers off.
    composeBatchGuard(db, w.audit ? sql`NOT ${volunteerOffSql(t, w.audit.actorUserId)}` : sql`1`, SEND_VOLUNTEER_GUARD),
    composeBatchGuard(
      db,
      w.seenSetWriteId === null
        ? sql`NOT EXISTS (SELECT 1 FROM capture_qc_sets ss WHERE ss.tenant_id = ${t} AND ss.delivery_id = ${d})`
        : sql`EXISTS (SELECT 1 FROM capture_qc_sets ss WHERE ss.tenant_id = ${t} AND ss.delivery_id = ${d} AND ss.write_id = ${w.seenSetWriteId})`,
      SEND_SET_GUARD,
    ),
    // The drafts as the sender read them, and every opening decided by a
    // draft or by a decision of the set.
    composeBatchGuard(
      db,
      sql`COALESCE((SELECT dv.version FROM capture_qc_draft_versions dv WHERE dv.tenant_id = ${t} AND dv.delivery_id = ${d}), 0) = ${w.seenDraftVersion}
        AND EXISTS (SELECT 1 FROM capture_deliveries d WHERE d.tenant_id = ${t} AND d.id = ${d} AND d.openings > 0
          AND ${decidedOpenings} >= d.openings)`,
      SEND_DRAFTS_GUARD,
    ),
    // The delivery's set, created with its opening count if it has none.
    rawBatchItem(
      db,
      sql`INSERT INTO capture_qc_sets (tenant_id, delivery_id, pipeline_volume_id, decisions_id, decided_at, revision,
          opening_count, decided_count, approved_count, rejected_count, notes_bytes, state, state_entered_at, write_id)
        SELECT ${t}, ${d}, ${w.volumeId}, ${w.decisionsId}, ${now}, 1, cd.openings, 0, 0, 0, 0, 'in_capture_qc', ${now}, ${w.writeId}
        FROM capture_deliveries cd WHERE cd.tenant_id = ${t} AND cd.id = ${d} AND ${hasDrafts}
          AND NOT EXISTS (SELECT 1 FROM capture_qc_sets es WHERE es.tenant_id = ${t} AND es.delivery_id = ${d})`,
    ),
    // The drafted openings' rotations, replaced whole.
    rawBatchItem(
      db,
      sql`DELETE FROM capture_qc_rotations WHERE tenant_id = ${t} AND delivery_id = ${d}
        AND captua_record_id IN (SELECT rd.captua_record_id FROM capture_qc_drafts rd WHERE rd.tenant_id = ${t} AND rd.delivery_id = ${d})`,
    ),
    // The earlier decisions kept for the drafted openings, which a person has now decided again.
    rawBatchItem(
      db,
      sql`DELETE FROM capture_qc_prior_decisions WHERE tenant_id = ${t} AND delivery_id = ${d}
        AND captua_record_id IN (SELECT pd.captua_record_id FROM capture_qc_drafts pd WHERE pd.tenant_id = ${t} AND pd.delivery_id = ${d})`,
    ),
    // The decisions, each with who made it and when.
    rawBatchItem(
      db,
      sql`INSERT INTO capture_qc_decisions (tenant_id, delivery_id, captua_record_id, decision, reason, side, note,
          problem, decided_by, decided_by_name, decided_at, set_revision)
        SELECT x.tenant_id, x.delivery_id, x.captua_record_id, x.decision, x.reason, x.side, x.note,
          x.problem, x.decided_by, x.decided_by_name, x.decided_at,
          CASE WHEN s.write_id = ${w.writeId} THEN s.revision ELSE s.revision + 1 END
        FROM capture_qc_drafts x
        JOIN capture_qc_sets s ON s.tenant_id = x.tenant_id AND s.delivery_id = x.delivery_id
        WHERE x.tenant_id = ${t} AND x.delivery_id = ${d}
        ON CONFLICT (tenant_id, delivery_id, captua_record_id) DO UPDATE SET decision = excluded.decision,
          reason = excluded.reason, side = excluded.side, note = excluded.note, problem = excluded.problem,
          decided_by = excluded.decided_by, decided_by_name = excluded.decided_by_name, decided_at = excluded.decided_at,
          set_revision = excluded.set_revision`,
    ),
    rawBatchItem(
      db,
      sql`INSERT INTO capture_qc_rotations (tenant_id, delivery_id, captua_record_id, capture_id, role, quarter_turns)
        SELECT x.tenant_id, x.delivery_id, x.captua_record_id, json_extract(r.value, '$.captureId'),
          json_extract(r.value, '$.role'), json_extract(r.value, '$.quarterTurns')
        FROM capture_qc_drafts x, json_each(x.rotations) r
        WHERE x.tenant_id = ${t} AND x.delivery_id = ${d}`,
    ),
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
        WHERE tenant_id = ${t} AND delivery_id = ${d} AND ${hasDrafts}`,
    ),
    rawBatchItem(
      db,
      sql`UPDATE capture_qc_sets SET
          state = ${SET_STATE},
          state_entered_at = CASE WHEN state = ${SET_STATE} THEN state_entered_at ELSE ${now} END,
          decisions_id = ${w.decisionsId}, decided_at = ${now},
          revision = CASE WHEN write_id = ${w.writeId} THEN revision ELSE revision + 1 END,
          write_id = ${w.writeId}
        WHERE tenant_id = ${t} AND delivery_id = ${d} AND ${hasDrafts}`,
    ),
    // Where there was anything to send, the set now carries this send's
    // write id and a decision for every opening; otherwise nothing after
    // this point may run, the deletes of the drafts included.
    composeBatchGuard(
      db,
      sql`(NOT ${hasDrafts}) OR EXISTS (SELECT 1 FROM capture_qc_sets ws JOIN capture_deliveries wd ON wd.tenant_id = ws.tenant_id AND wd.id = ws.delivery_id
          WHERE ws.tenant_id = ${t} AND ws.delivery_id = ${d} AND ws.write_id = ${w.writeId} AND ws.decided_count >= wd.openings)`,
      SEND_WRITTEN_GUARD,
    ),
  ];
  if (w.audit && w.audit.decisions.length > 0) {
    const a = w.audit;
    out.push(
      rawBatchItem(
        db,
        sql`INSERT INTO audit_log (id, created_at, actor_user_id, actor_user_id_text, actor_tenant_id, action,
            target_tenant_id, target_object_kind, target_object_id, impersonation_session_id, details)
          SELECT ${a.id}, ${now}, ${a.actorUserId}, ${a.actorEmail}, ${a.actor.homeTenantId}, 'capture_qc_decision',
            ${t}, 'pipeline_volume', ${w.volumeId}, ${a.actor.impersonationSessionId},
            json_set(${JSON.stringify(qcAuditDetails(d, a.decisions))}, '$.revision', s.revision)
          FROM capture_qc_sets s
          WHERE s.tenant_id = ${t} AND s.delivery_id = ${d} AND s.write_id = ${w.writeId}`,
      ),
    );
  }
  // The drafted requests, sent with the set: only where it carries this send's write id.
  out.push(
    rawBatchItem(
      db,
      sql`UPDATE capture_qc_requests SET sent_at = ${now}
        WHERE tenant_id = ${t} AND delivery_id = ${d} AND sent_at IS NULL
          AND EXISTS (SELECT 1 FROM capture_qc_sets s WHERE s.tenant_id = ${t} AND s.delivery_id = ${d} AND s.write_id = ${w.writeId})`,
    ),
  );
  out.push(...composeDeleteDrafts(db, t, d));
  return out;
}

/** Deletes a delivery's drafts, its draft requests and the ids of those cleared among them, and raises their version. */
export function composeDeleteDrafts(db: DrizzleD1Database<any>, tenantId: string, deliveryId: string): BatchItem<"sqlite">[] {
  return [
    rawBatchItem(db, sql`DELETE FROM capture_qc_drafts WHERE tenant_id = ${tenantId} AND delivery_id = ${deliveryId}`),
    rawBatchItem(
      db,
      sql`DELETE FROM capture_qc_requests WHERE tenant_id = ${tenantId} AND delivery_id = ${deliveryId} AND sent_at IS NULL`,
    ),
    rawBatchItem(db, sql`DELETE FROM capture_qc_cleared_requests WHERE tenant_id = ${tenantId} AND delivery_id = ${deliveryId}`),
    bumpDraftVersion(db, tenantId, deliveryId),
  ];
}

/** The drafts of a delivery, as planned decisions, for the send's audit row. */
export async function readDrafts(db: DrizzleD1Database<any>, tenantId: string, deliveryId: string): Promise<PlannedDecision[]> {
  const rows = await db.all<{ captua_record_id: number; decision: string; reason: string | null; side: string | null; note: string | null; problem: string | null; rotations: string }>(
    sql`SELECT captua_record_id, decision, reason, side, note, problem, rotations FROM capture_qc_drafts
      WHERE tenant_id = ${tenantId} AND delivery_id = ${deliveryId} ORDER BY captua_record_id`,
  );
  return rows.map((r) => ({
    captuaRecordId: Number(r.captua_record_id),
    decision: r.decision as PlannedDecision["decision"],
    reason: r.reason as PlannedDecision["reason"],
    side: r.side as PlannedDecision["side"],
    note: r.note,
    problem: r.problem,
    rotations: JSON.parse(r.rotations),
  }));
}

// @version v0.12.0
