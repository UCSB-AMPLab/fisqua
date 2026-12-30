/**
 * Capture — Asking for a New Capture from a Processed Volume's Pages
 *
 * This module deals with the new captures a reviewer asks for while
 * checking a processed volume's pages, and those a steward asks for on
 * the page of a published volume (`../pipeline/volume-changes.server`).
 * A volume in cataloguing asks with `retake_requests`, which name one of
 * its pages; these name a page of the pipeline volume, which need not
 * have cataloguing pages, and have a table of their own
 * (`pipeline_capture_requests`).
 *
 * `recaptureStatements` gives the statements the end of a page check adds
 * to its batch: the volume is opened to capture again
 * (`reopen.server.ts`), each opening asked about is rejected on the
 * volume's current delivery, and one request is written for each page.
 * Pages of one opening make one rejection, whose side is set when only
 * one of its two images is asked for. The unit reads the rejection as it
 * reads capture QC's. Each request keeps the number its page had in the
 * check, which leaves out the openings capture QC excluded, whatever QC
 * decides on them later.
 *
 * A request is met in the batch that registers a delivery whose image of
 * the same opening and side is another one (`requestsMetSql` in
 * `reopen.server.ts`).
 *
 * The page's image is found as a run finds it (`volumePagesSql`), since
 * another image of the delivery, of an opening left out of the volume,
 * can have the same page key.
 *
 * `withdrawCaptureRequest` closes a request. Until the unit has read it,
 * the opening's decision goes back to the one the requests replaced, with
 * its note, its person and its time (`priorDecision` in
 * `retake-requests.server.ts`), or to a rejection for what is still asked
 * of it, here or by a page flag, and, when nothing
 * else is asked of the volume, the volume goes back to the state it was
 * reopened from: to `published` as it was, or to `prepared` with a new
 * page check over the pages the requests were about; one whose pages or rotations capture
 * QC has changed since stays with capture, to be processed again. The new check takes over the other
 * answers of the one that asked. Once the unit has read the request,
 * only the request is closed: the volume stays with capture, the opening
 * can be neither approved nor cleared on that delivery, and the retake is
 * reviewed as any other. A withdrawal is refused, with nothing written,
 * when the note that goes back does not fit (`notes_too_long`,
 * `opening_notes_too_long`). A decision someone in capture QC has
 * saved since is theirs, and a withdrawal leaves it. Whose it is, and
 * whether the unit has read the request, are told by times the database
 * gives, as in `retake-requests.server.ts`.
 *
 * `loadCaptureRequests` lists the open ones for the Retakes screen. A
 * request whose image a later delivery left as it was is still with the
 * scanner, and can be withdrawn.
 *
 * @version v0.12.0
 */
import { sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Tenant } from "../../context";
import { composeBatchGuard, isBatchGuardError } from "../batch-guard.server";
import { volumePagesSql } from "../pages/published-pages.server";
import { rawBatchItem } from "../pipeline/callback.server";
import type { QcProblem } from "../qc-problems";
import type { CaptureQcReason } from "../validation/enums";
import { buildDecisionStatements, databaseNowSql, payloadChunks, qcAuditDetails, refusedByNotesCap, type CaptureQcDeps, type PlannedDecision } from "./qc.server";
import { ranSinceOpenSql, reopenStatements, undoReopenStatements } from "./reopen.server";
import {
  decidedAtSql,
  fetchedSinceSql,
  keepPriorStatements,
  nameOf,
  notesFit,
  ownDecisionSql,
  priorDecision,
  reasonOf,
  rejectionOf,
  rotationsByRecord,
  rotationsOf,
  setRevisionSql,
  setWrittenSql,
  stampSql,
  type RetakeActor,
  type RetakeOutcome,
} from "./retake-requests.server";
import type { RetakeRequestRow } from "./retakes.server";
import { waitingDays } from "./screens";

/** A page a check asks to have captured again. */
export interface RecapturePage {
  pageKey: string;
  reason: CaptureQcReason;
  note: string | null;
}

interface Delivery {
  id: string;
  openings: number;
  revision: number;
}

const currentDelivery = (deps: CaptureQcDeps, tenantId: string, volumeId: string) =>
  deps.db.get<Delivery>(sql`SELECT d.id, d.openings,
      COALESCE((SELECT s.revision FROM capture_qc_sets s WHERE s.tenant_id = d.tenant_id AND s.delivery_id = d.id), 0) AS revision
    FROM capture_deliveries d WHERE d.tenant_id = ${tenantId} AND d.pipeline_volume_id = ${volumeId} AND d.state = 'registered'`);

/** The decisions of one write, with the audit row a set of decisions always has. */
function decisionStatements(
  deps: CaptureQcDeps,
  a: { tenantId: string; volumeId: string; delivery: Delivery; decisions: PlannedDecision[]; user: RetakeActor; now: number; guard: string; keepsPrior: boolean },
): BatchItem<"sqlite">[] {
  const { db } = deps;
  const { tenantId: t, delivery, user } = a;
  const writeId = deps.newId();
  return [
    ...buildDecisionStatements(db, {
      tenantId: t,
      volumeId: a.volumeId,
      deliveryId: delivery.id,
      openingCount: Number(delivery.openings),
      decisions: a.decisions,
      keepsPrior: a.keepsPrior,
      userId: user.id,
      userName: nameOf(user),
      decisionsId: deps.newId(),
      writeId,
      now: a.now,
      audit: {
        id: deps.newId(),
        actorUserId: user.id,
        actorEmail: user.email,
        actorTenantId: user.tenantId,
        impersonationSessionId: user.impersonationSessionId ?? null,
        details: qcAuditDetails(delivery.id, a.decisions),
      },
    }),
    composeBatchGuard(db, setWrittenSql(t, delivery.id, writeId), a.guard),
    // One time for all of them, given by the database.
    ...payloadChunks(a.decisions.map((x) => x.captuaRecordId)).map((ids) =>
      rawBatchItem(
        db,
        sql`UPDATE capture_qc_decisions SET decided_at = ${databaseNowSql}
          WHERE tenant_id = ${t} AND delivery_id = ${delivery.id} AND captua_record_id IN (SELECT value FROM json_each(${ids}))`,
      ),
    ),
  ];
}

/**
 * The statements that ask for new captures of `pages` (module header);
 * `changed` when a page is not one of the volume's, or its image cannot
 * be told, and
 * `opening_notes_too_long` when the notes on the two pages of an opening
 * are longer together than its rejection's may be. A change
 * made since they were worked out stops the batch with the guard `guard`.
 */
export async function recaptureStatements(
  deps: CaptureQcDeps,
  tenant: Pick<Tenant, "id">,
  user: RetakeActor,
  input: { checkId: string; volumeId: string; pages: RecapturePage[]; now: number; guard: string },
): Promise<BatchItem<"sqlite">[] | "changed" | "opening_notes_too_long"> {
  const { db } = deps;
  const t = tenant.id;
  const delivery = await currentDelivery(deps, t, input.volumeId);
  if (!delivery) return "changed";
  const images = await db.all<{ page_key: string; record: number; seq: number; role: "left" | "right" | "single"; sha: string; images: number }>(sql`SELECT
      l.page_key, l.seq, i.captua_record_id AS record, i.role, i.capture_sha256 AS sha,
      (SELECT COUNT(*) FROM capture_images o WHERE o.tenant_id = i.tenant_id AND o.delivery_id = i.delivery_id AND o.captua_record_id = i.captua_record_id) AS images
    FROM (${volumePagesSql(t, input.volumeId)}) l
    JOIN pipeline_volume_pages p ON p.tenant_id = ${t} AND p.pipeline_volume_id = ${input.volumeId} AND p.page_key = l.page_key
    JOIN capture_images i ON i.tenant_id = ${t} AND i.delivery_id = ${delivery.id} AND i.page_key = l.page_key
      AND i.captua_record_id = l.captua_record_id AND i.role = l.role AND p.master_key = COALESCE(i.preview_key, i.capture_key)
      AND i.record_status IN ('in_review','approved','captured')
    WHERE l.page_key IN (SELECT value FROM json_each(${JSON.stringify(input.pages.map((p) => p.pageKey))}))`);
  const imageOf = new Map(images.map((i) => [i.page_key, i]));
  // Two images for one page do not say which is to be captured again.
  if (images.length !== imageOf.size || input.pages.some((p) => !imageOf.has(p.pageKey))) return "changed";

  const asked = input.pages.map((p) => ({ ...p, image: imageOf.get(p.pageKey)! }));
  const byRecord = new Map<number, typeof asked>();
  for (const p of asked) byRecord.set(Number(p.image.record), [...(byRecord.get(Number(p.image.record)) ?? []), p]);
  const rotations = await rotationsByRecord(deps, t, delivery.id);
  const decisions: PlannedDecision[] = [];
  for (const [record, pages] of byRecord) {
    decisions.push(rejectionOf(record, pages.map((p) => ({ reason: p.reason, note: p.note, side: sideOf(p.image.role, p.image.images) })), rotations.get(record) ?? []));
  }
  if (!notesFit(decisions)) return "opening_notes_too_long";
  const rows = asked.map((p) => ({ i: deps.newId(), k: p.pageKey, c: Number(p.image.record), r: p.image.role, s: p.image.sha, e: p.reason, n: p.note, p: Number(p.image.seq) }));
  return [
    composeBatchGuard(
      db,
      sql`EXISTS (SELECT 1 FROM capture_deliveries d WHERE d.tenant_id = ${t} AND d.id = ${delivery.id} AND d.state = 'registered')
        AND ${setRevisionSql(t, delivery.id, Number(delivery.revision))}`,
      input.guard,
    ),
    ...reopenStatements(db, { tenantId: t, volumeId: input.volumeId, now: input.now }),
    ...keepPriorStatements(deps, { tenantId: t, volumeId: input.volumeId, deliveryId: delivery.id, records: [...byRecord.keys()] }),
    ...decisionStatements(deps, { tenantId: t, volumeId: input.volumeId, delivery, decisions, user, now: input.now, guard: input.guard, keepsPrior: true }),
    // A request has the time of its opening's decision.
    ...payloadChunks(rows).map((chunk) => rawBatchItem(
      db,
      sql`INSERT INTO pipeline_capture_requests (id, tenant_id, pipeline_volume_id, check_id, page_key, position, captua_record_id, role, image_sha256,
          delivery_id, reason, note, state, requested_by, requested_at)
        SELECT json_extract(j.value, '$.i'), ${t}, ${input.volumeId}, ${input.checkId}, json_extract(j.value, '$.k'), json_extract(j.value, '$.p'), json_extract(j.value, '$.c'),
          json_extract(j.value, '$.r'), json_extract(j.value, '$.s'), ${delivery.id}, json_extract(j.value, '$.e'), json_extract(j.value, '$.n'), 'open',
          ${user.id}, (SELECT x.decided_at FROM capture_qc_decisions x WHERE x.tenant_id = ${t} AND x.delivery_id = ${delivery.id}
            AND x.captua_record_id = json_extract(j.value, '$.c'))
        FROM json_each(${chunk}) j`,
    )),
  ];
}

/** The side a page is of its opening; null when the opening has one image. */
const sideOf = (role: string, images: number): "left" | "right" | null => (Number(images) === 2 && (role === "left" || role === "right") ? role : null);

interface RequestRow {
  id: string;
  volume_id: string;
  check_id: string;
  record: number;
  delivery_id: string;
  requested_at: number;
  state: string;
  run_id: string;
}

/** Nothing has come of the requests: the volume is as the page check left it. */
const waitingSql = (tenantId: string, volumeId: string, deliveryId: string) => sql`EXISTS (SELECT 1 FROM pipeline_volumes wv
  JOIN capture_deliveries wd ON wd.tenant_id = wv.tenant_id AND wd.pipeline_volume_id = wv.id AND wd.state = 'registered'
  WHERE wv.tenant_id = ${tenantId} AND wv.id = ${volumeId} AND wv.state = 'received' AND wv.reopened_at IS NOT NULL AND wd.id = ${deliveryId}
    AND NOT ${ranSinceOpenSql(tenantId, volumeId)})`;

const CHANGED = "capture_request_changed";
const TAKE_BACK_CLOSED = "capture_request_take_back_closed";

/** Closes a request, and takes it back while the unit has not read it (module header). */
export async function withdrawCaptureRequest(
  deps: CaptureQcDeps,
  tenant: Pick<Tenant, "id">,
  user: RetakeActor,
  args: { requestId: string },
): Promise<RetakeOutcome> {
  const { db } = deps;
  const t = tenant.id;
  for (let again = false; ; again = true) {
    const r = await db.get<RequestRow>(sql`SELECT q.id, q.pipeline_volume_id AS volume_id, q.check_id, q.captua_record_id AS record, q.delivery_id,
        q.requested_at, q.state, c.run_id
      FROM pipeline_capture_requests q JOIN pipeline_page_checks c ON c.id = q.check_id AND c.tenant_id = q.tenant_id
      WHERE q.tenant_id = ${t} AND q.id = ${args.requestId} AND q.state = 'open'`);
    if (!r) return { ok: false, reason: again ? "changed" : "not_found" };
    const now = deps.now();
    const close = (at: SQL | number, takenBack = false): BatchItem<"sqlite">[] => [
      rawBatchItem(
        db,
        sql`UPDATE pipeline_capture_requests SET state = 'withdrawn', closed_at = ${at}, closed_by = ${user.id}, taken_back = ${takenBack ? 1 : 0}
          WHERE tenant_id = ${t} AND id = ${r.id} AND state = 'open'`,
      ),
      composeBatchGuard(db, sql`changes() = 1`, CHANGED),
    ];
    try {
      const taken = await takeBack(deps, t, user, r, now);
      if (taken === "opening_notes_too_long") return { ok: false, reason: taken };
      if (taken) {
        try {
          await db.batch([...taken.statements, ...close(taken.at, true), ...undoReopenStatements(db, { tenantId: t, volumeId: r.volume_id }), ...checkAgain(deps, t, r, now)] as [
            BatchItem<"sqlite">,
            ...BatchItem<"sqlite">[],
          ]);
          await fileNewCheck(deps, t, r);
          return { ok: true };
        } catch (err) {
          // The unit read it, or a handover came, since the read.
          if (!isBatchGuardError(err, TAKE_BACK_CLOSED)) throw err;
        }
      }
      await db.batch(close(now) as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
      return { ok: true };
    } catch (err) {
      if (refusedByNotesCap(err)) return { ok: false, reason: "notes_too_long" };
      if (!isBatchGuardError(err, CHANGED)) throw err;
      if (again) return { ok: false, reason: "changed" };
    }
  }
}

/**
 * The statements that take a request back; null when the unit may have
 * it, or its delivery has been replaced or processed, and
 * `opening_notes_too_long` when the notes of the requests left on the
 * opening do not fit in one rejection.
 */
async function takeBack(
  deps: CaptureQcDeps,
  t: string,
  user: RetakeActor,
  r: RequestRow,
  now: number,
): Promise<{ statements: BatchItem<"sqlite">[]; at: SQL } | "opening_notes_too_long" | null> {
  const { db } = deps;
  const record = Number(r.record);
  const unread = sql`NOT ${fetchedSinceSql(t, r.delivery_id, Number(r.requested_at))} AND ${waitingSql(t, r.volume_id, r.delivery_id)}`;
  const delivery = await currentDelivery(deps, t, r.volume_id);
  const open = await db.get<{ ok: number }>(sql`SELECT ${unread} AS ok`);
  if (!delivery || delivery.id !== r.delivery_id || Number(open?.ok) !== 1) return null;
  const statements: BatchItem<"sqlite">[] = [
    composeBatchGuard(db, unread, TAKE_BACK_CLOSED),
    composeBatchGuard(db, setRevisionSql(t, delivery.id, Number(delivery.revision)), CHANGED),
  ];
  const own = await db.get<{ own: number }>(sql`SELECT ${ownDecisionSql(r.volume_id)} AS own
    FROM capture_qc_decisions x WHERE x.tenant_id = ${t} AND x.delivery_id = ${delivery.id} AND x.captua_record_id = ${record}`);
  if (Number(own?.own) !== 1) return { statements, at: databaseNowSql };
  const others = await db.all<{ reason: CaptureQcReason; note: string | null; role: string }>(sql`SELECT q.reason, q.note, q.role FROM pipeline_capture_requests q
    WHERE q.tenant_id = ${t} AND q.delivery_id = ${delivery.id} AND q.captua_record_id = ${record} AND q.id <> ${r.id} AND q.state = 'open'
    ORDER BY q.page_key`);
  // A page flag of the published volume can ask for the same opening.
  const flagged = await db.all<{ problem: QcProblem; note: string | null; role: string; images: number }>(sql`SELECT f.problem, f.note, l.role,
      (SELECT COUNT(*) FROM pipeline_published_pages o WHERE o.tenant_id = ${t} AND o.publication_id = l.publication_id AND o.captua_record_id = l.captua_record_id) AS images
    FROM retake_requests f
    JOIN volume_pages p ON p.id = f.page_id AND p.tenant_id = f.tenant_id
    JOIN pipeline_published_pages l ON l.tenant_id = f.tenant_id AND l.pipeline_volume_id = ${r.volume_id} AND l.seq = p.position
    JOIN pipeline_publications b ON b.id = l.publication_id AND b.tenant_id = l.tenant_id AND b.status = 'published' AND b.superseded_at IS NULL
    WHERE f.tenant_id = ${t} AND f.state IN ('open', 'withdrawn') AND f.stage = 'sent' AND f.kind = 'replace'
      AND f.sent_delivery_id = ${delivery.id} AND f.sent_record_id = ${record}
    ORDER BY f.sent_at, f.id`);
  const asks = [
    // Another page is asked for only of an opening with two images.
    ...others.map((o) => ({ reason: o.reason, note: o.note, side: sideOf(o.role, 2) })),
    ...flagged.map((f) => ({ reason: reasonOf(f.problem), note: f.note, side: sideOf(f.role, f.images) })),
  ];
  const rotations = await rotationsOf(deps, t, delivery.id, record);
  const { decision, reviewer } =
    asks.length > 0 ? { decision: rejectionOf(record, asks, rotations), reviewer: null } : await priorDecision(deps, { tenantId: t, deliveryId: delivery.id, recordId: record, rotations });
  if (!notesFit([decision])) return "opening_notes_too_long";
  statements.push(...decisionStatements(deps, { tenantId: t, volumeId: r.volume_id, delivery, decisions: [decision], user, now, guard: TAKE_BACK_CLOSED, keepsPrior: asks.length > 0 }));
  if (reviewer === null) return { statements, at: decidedAtSql(t, delivery.id, record) };
  // The decision is its person's again, so the withdrawal has a time of its own.
  statements.push(rawBatchItem(db, stampSql(t, delivery.id, record, reviewer)));
  return { statements, at: databaseNowSql };
}

/**
 * The new check of a volume the withdrawal gave back to `prepared`, over
 * the pages asked for, with the other answers of the check that asked.
 */
function checkAgain(deps: CaptureQcDeps, t: string, r: RequestRow, now: number): BatchItem<"sqlite">[] {
  const { db } = deps;
  const id = deps.newId();
  return [
    rawBatchItem(
      db,
      sql`INSERT INTO pipeline_page_checks (id, tenant_id, pipeline_volume_id, run_id, pages, revision, created_at)
        SELECT ${id}, ${t}, v.id, v.last_run_id,
          (SELECT json_group_array(q.page_key) FROM pipeline_capture_requests q WHERE q.tenant_id = ${t} AND q.check_id = ${r.check_id} AND q.state = 'withdrawn'),
          0, ${now}
        FROM pipeline_volumes v WHERE v.tenant_id = ${t} AND v.id = ${r.volume_id} AND v.state = 'prepared' AND v.last_run_id = ${r.run_id}
          AND NOT EXISTS (SELECT 1 FROM pipeline_page_checks o WHERE o.tenant_id = ${t} AND o.pipeline_volume_id = v.id AND o.run_id = ${r.run_id}
            AND o.origin = 'run' AND o.finished_at IS NULL AND o.superseded_at IS NULL)`,
    ),
    rawBatchItem(
      db,
      sql`INSERT INTO pipeline_page_answers (check_id, page_key, answer, reason, note, answered_by, answered_at)
        SELECT n.id, a.page_key, a.answer, a.reason, a.note, a.answered_by, a.answered_at
        FROM pipeline_page_checks n JOIN pipeline_page_checks c ON c.tenant_id = n.tenant_id AND c.id = ${r.check_id}
        JOIN pipeline_page_answers a ON a.check_id = c.id
        WHERE n.tenant_id = ${t} AND n.id = ${id} AND a.answer <> 'recapture'`,
    ),
  ];
}

/** Files the task of the check `checkAgain` wrote; the sweep files it if this fails. */
async function fileNewCheck(deps: CaptureQcDeps, tenantId: string, r: RequestRow): Promise<void> {
  try {
    const { openPageCheck } = await import("../pipeline/page-check.server");
    await openPageCheck(deps, { tenantId, runId: r.run_id, volumeId: r.volume_id });
  } catch (err) {
    console.error(`capture request: the new check's task was not filed: ${err instanceof Error ? err.name : "error"}`);
  }
}

/** The open requests, as Retakes lists them beside those from page flags; empty for a person who does not work in capture. */
export async function loadCaptureRequests(db: CaptureQcDeps["db"], tenantId: string, worker: boolean, now: number): Promise<RetakeRequestRow[]> {
  if (!worker) return [];
  const rows = await db.all<{
    id: string; volume_id: string; reference_code: string; title: string | null; position: number | null; page_key: string; reason: CaptureQcReason;
    note: string | null; asked_by: string; requested_at: number; ran: number; route: string | null;
  }>(sql`SELECT q.id, q.pipeline_volume_id AS volume_id, v.reference_code, ds.title, q.position, q.page_key, q.reason, q.note,
      COALESCE(u.name, u.email) AS asked_by, q.requested_at, d.route,
      ${ranSinceOpenSql(tenantId, sql.raw("v.id"))} AS ran
    FROM pipeline_capture_requests q
    JOIN pipeline_volumes v ON v.tenant_id = q.tenant_id AND v.id = q.pipeline_volume_id
    JOIN capture_deliveries d ON d.tenant_id = q.tenant_id AND d.id = q.delivery_id
    JOIN users u ON u.id = q.requested_by
    LEFT JOIN descriptions ds ON ds.tenant_id = q.tenant_id AND ds.id = v.description_id
    WHERE q.tenant_id = ${tenantId} AND q.state = 'open'
    ORDER BY v.reference_code, q.position, q.requested_at`);
  return rows.map((r) => ({
    id: r.id,
    volumeId: r.volume_id,
    pipelineVolumeId: r.volume_id,
    referenceCode: r.reference_code,
    volumeName: r.title ?? r.reference_code,
    pagesRevision: 0,
    pagePosition: r.position === null ? null : Number(r.position),
    problem: r.reason,
    note: r.note,
    askedBy: r.asked_by,
    askedAt: Number(r.requested_at),
    outstandingDays: waitingDays(Number(r.requested_at), now),
    kind: "replace",
    status: Number(r.ran) === 1 ? "processing" : "sent",
    captua: r.route === "link",
    choices: null,
    checkedPage: r.page_key,
  }));
}

// @version v0.12.0
