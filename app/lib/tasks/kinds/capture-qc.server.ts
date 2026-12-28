/**
 * Task kinds — capture QC of a delivery
 *
 * This module deals with the capture module's kind of task: reviewing
 * the openings of one delivery of a volume before the scanner is told
 * what to retake (`capture.qc`). A delivery is one handover of a volume
 * by a Captua unit or the registration command; each has at most one
 * open review (`oneOpenPerSubject`), filed by the program
 * (`../../capture/qc-tasks.server.ts`) in the workspace's standing
 * project for capture QC. The first delivery's review covers every
 * opening; a retake's covers only those its registration did not carry
 * over (`../../capture/carry.server.ts`).
 *
 * The work lives in the delivery's decisions, so review comes after the
 * work (`review: "after"`). While the doer reviews, every decision is a
 * draft (`capture_qc_drafts`), which the unit never reads. Done means
 * every opening of the delivery is decided, by a draft or by a decision
 * already in the set (carried over, or written before tasks existed).
 * Submitting is "Send to the scanner": the drafts become the set in the
 * submission's batch (`onSubmit`), so a reviewer's review comes after
 * the send and never holds it back. The batch refuses (`drafts_changed`)
 * when a draft was written or cleared after the completeness count
 * (`isDone`, which reads the drafts' version in the same query), and
 * answers a set whose notes would pass their cap as `too_large`; the
 * drafts stay in both cases. A send-back asks for corrections,
 * which reach the scanner as a new set at the next submission.
 *
 * A review withdrawn by a person takes its drafts with it (`onWithdraw`);
 * the registration batch deletes those of a replaced delivery itself.
 *
 * Volunteers may be given a review where the volunteers switch is on.
 * A release back to the backlog carries a note. Who may review it
 * besides the envelope's reviewers (a Reviewer, a steward, the project's
 * Lead): the workspace's digitization admins (`mayReviewKind`).
 *
 * `readSubject` reads the delivery in the tenant with its pipeline
 * volume; the task covers both with `work` access, so the viewer, keyed
 * by the volume, and the routes keyed by the delivery can each check the
 * task. The card's label is the volume's title, else its reference
 * code; its link is the volume's capture QC viewer. `labelSubjects`
 * gives many deliveries' labels at once, with the volume's code, whether
 * the review is a first or a retake review, how many of the openings it
 * covers are decided, and the advice line for a first review whose set
 * has not been sent. A retake review covers the openings whose decisions
 * do not predate the delivery: a decision carried over keeps the time it
 * was made, which is before the delivery was received.
 *
 * A task is filed only on a delivery that holds its volume (`registered`),
 * on a volume no pipeline run has named or holds, with at least one
 * opening undecided in its set (`startableSql`).
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { sql } from "drizzle-orm";
import { TaskHookRefusal, type SubjectFacts, type SubjectLabel, type TaskKindContract } from "../contract";
import { CAPTURE_QC_KIND } from "../types";
import { isBatchGuardError } from "../../batch-guard.server";
import {
  composeDeleteDrafts,
  composeSendFromDrafts,
  readDrafts,
  readDraftVersion,
  SEND_DRAFTS_GUARD,
  SEND_OPEN_GUARD,
  SEND_SET_GUARD,
  SEND_VOLUNTEER_GUARD,
  SEND_WRITTEN_GUARD,
} from "../../capture/qc-drafts.server";
import { refusedByNotesCap, stillOpen } from "../../capture/qc.server";
import { ranSinceOpenSql } from "../../capture/reopen.server";

export { CAPTURE_QC_KIND };

/** At most this many ids are bound in one read. */
const READ_CHUNK = 90;

/** The covered record type of a delivery, and of its volume. */
export const DELIVERY_RECORD = "capture-delivery";
export const PIPELINE_VOLUME_RECORD = "pipeline-volume";

/** The capture QC viewer of a pipeline volume. */
export const viewerPath = (volumeId: string) => `/admin/capture/qc/${encodeURIComponent(volumeId)}`;

interface DeliveryFacts {
  id: string;
  volumeId: string;
  descriptionId: string | null;
  referenceCode: string;
  title: string | null;
}

async function readDeliveries(db: DrizzleD1Database<any>, tenantId: string, ids: readonly string[]): Promise<DeliveryFacts[]> {
  const out: DeliveryFacts[] = [];
  const all = [...new Set(ids)];
  for (let i = 0; i < all.length; i += READ_CHUNK) {
    const part = JSON.stringify(all.slice(i, i + READ_CHUNK));
    const rows = await db.all<{ id: string; volume_id: string; description_id: string | null; reference_code: string; title: string | null }>(
      sql`SELECT d.id, v.id AS volume_id, v.description_id, v.reference_code, ds.title
        FROM capture_deliveries d
        JOIN pipeline_volumes v ON v.tenant_id = d.tenant_id AND v.id = d.pipeline_volume_id
        LEFT JOIN descriptions ds ON ds.tenant_id = d.tenant_id AND ds.id = v.description_id
        WHERE d.tenant_id = ${tenantId} AND d.id IN (SELECT value FROM json_each(${part}))`,
    );
    for (const r of rows) out.push({ id: r.id, volumeId: r.volume_id, descriptionId: r.description_id, referenceCode: r.reference_code, title: r.title });
  }
  return out;
}

const labelOf = (d: Pick<DeliveryFacts, "title" | "referenceCode">) => d.title?.trim() || d.referenceCode;

/**
 * The openings of the delivery decided by a draft or by a decision of
 * its set, as SQL over a `capture_deliveries` row aliased `d`.
 */
export function decidedOpeningsSql(): ReturnType<typeof sql> {
  return sql`(SELECT COUNT(*) FROM (
      SELECT x.captua_record_id FROM capture_qc_decisions x WHERE x.tenant_id = d.tenant_id AND x.delivery_id = d.id
      UNION SELECT y.captua_record_id FROM capture_qc_drafts y WHERE y.tenant_id = d.tenant_id AND y.delivery_id = d.id))`;
}

/** SQL over a `capture_deliveries` row aliased `d`: no pipeline run has named its volume since it was last opened to capture, or holds it. */
export function volumeUnclaimedSql(): ReturnType<typeof sql> {
  return sql`NOT ${ranSinceOpenSql(sql`d.tenant_id`, sql`d.pipeline_volume_id`)}
    AND NOT EXISTS (SELECT 1 FROM pipeline_volumes hv JOIN pipeline_runs hr ON hr.tenant_id = hv.tenant_id AND hr.id = hv.held_by_run_id
      WHERE hv.tenant_id = d.tenant_id AND hv.id = d.pipeline_volume_id
        AND hr.token_revoked_at IS NULL AND hr.token_expires_at > CAST(strftime('%s', 'now') AS INTEGER) * 1000)`;
}

/** SQL over a `capture_deliveries` row aliased `d`: a delivery whose review can be filed (module header). */
export function qcStartableSql(): ReturnType<typeof sql> {
  return sql`d.state = 'registered' AND d.pipeline_volume_id IS NOT NULL
    AND d.openings > COALESCE((SELECT s.decided_count FROM capture_qc_sets s WHERE s.tenant_id = d.tenant_id AND s.delivery_id = d.id), 0)
    AND ${volumeUnclaimedSql()}`;
}

/**
 * The drafts' version `isDone` read with its count, by the subject
 * reference the envelope passes to both `isDone` and `onSubmit` within
 * one submission; held weakly, so it goes with the submission.
 */
const versionSeenByIsDone = new WeakMap<object, number>();

export const captureQcKind: TaskKindContract<null> = {
  kind: CAPTURE_QC_KIND,
  labelKey: "work:kind.capture.qc",
  module: "capture",
  requires: ["digitization"],
  subjectTypes: ["delivery"],
  review: "after",
  oneOpenPerSubject: true,
  volunteers: true,
  releaseNote: "required",
  result: null,

  mayReviewKind(actor) {
    return actor.areaAdmin.has("capture");
  },

  async readSubject(db, tenant, ref) {
    return (await captureQcKind.readSubjects!(db, tenant, [ref])).get(ref.id) ?? null;
  },

  async readSubjects(db, tenant, refs) {
    const out = new Map<string, SubjectFacts>();
    for (const d of await readDeliveries(db, tenant.id, refs.map((r) => r.id))) {
      out.set(d.id, {
        ref: { type: "delivery", id: d.id },
        scope: "workspace",
        volumeDescriptionId: d.descriptionId,
        records: [
          { type: DELIVERY_RECORD, id: d.id, access: "work" },
          { type: PIPELINE_VOLUME_RECORD, id: d.volumeId, access: "work" },
        ],
        label: labelOf(d),
      });
    }
    return out;
  },

  startableSql(tenantId, ref) {
    return sql`EXISTS (SELECT 1 FROM capture_deliveries d WHERE d.tenant_id = ${tenantId} AND d.id = ${ref.id} AND ${qcStartableSql()})`;
  },

  async isDone(db, tenant, ref) {
    // The drafts' version is read in the same query as the count, and
    // kept for the send (`versionSeenByIsDone`).
    const row = await db.get<{ openings: number; decided: number; version: number }>(
      sql`SELECT d.openings AS openings, ${decidedOpeningsSql()} AS decided,
          COALESCE((SELECT v.version FROM capture_qc_draft_versions v WHERE v.tenant_id = d.tenant_id AND v.delivery_id = d.id), 0) AS version
        FROM capture_deliveries d WHERE d.tenant_id = ${tenant.id} AND d.id = ${ref.id} AND d.state = 'registered'`,
    );
    const done = !!row && Number(row.openings) > 0 && Number(row.decided) >= Number(row.openings);
    if (done) versionSeenByIsDone.set(ref, Number(row!.version));
    return done;
  },

  async onSubmit(db, ctx) {
    const t = ctx.tenant.id;
    const deliveryId = ctx.task.subjectId;
    const volume = ctx.facts.records.find((r) => r.type === PIPELINE_VOLUME_RECORD);
    if (!volume) throw new TaskHookRefusal("subject_not_found");
    const set = await db.get<{ write_id: string }>(
      sql`SELECT write_id FROM capture_qc_sets WHERE tenant_id = ${t} AND delivery_id = ${deliveryId}`,
    );
    const sender = await db.get<{ email: string }>(sql`SELECT email FROM users WHERE id = ${ctx.actor.userId}`);
    // The version the completeness count saw (`isDone`): any draft write
    // since then makes the batch refuse rather than send a set that was
    // not whole when counted, or that the audit row does not name.
    const seen = versionSeenByIsDone.get(ctx.facts.ref);
    const draftVersion = seen ?? (await readDraftVersion(db, t, deliveryId));
    const drafts = await readDrafts(db, t, deliveryId);
    ctx.whenRefused(async (err) => {
      if (isBatchGuardError(err, SEND_OPEN_GUARD)) {
        return new TaskHookRefusal((await stillOpen(db, t, volume.id, Date.now())) ? "delivery_changed" : "run_started");
      }
      if (isBatchGuardError(err, SEND_SET_GUARD)) return new TaskHookRefusal("record_changed");
      if (isBatchGuardError(err, SEND_VOLUNTEER_GUARD)) return new TaskHookRefusal("not_allowed");
      if (isBatchGuardError(err, SEND_DRAFTS_GUARD) || isBatchGuardError(err, SEND_WRITTEN_GUARD)) return new TaskHookRefusal("drafts_changed");
      if (refusedByNotesCap(err)) return new TaskHookRefusal("too_large");
      return null;
    });
    return composeSendFromDrafts(db, {
      tenantId: t,
      volumeId: volume.id,
      deliveryId,
      now: ctx.now,
      decisionsId: crypto.randomUUID(),
      writeId: crypto.randomUUID(),
      seenSetWriteId: set?.write_id ?? null,
      seenDraftVersion: draftVersion,
      audit: {
        id: crypto.randomUUID(),
        actorUserId: ctx.actor.userId,
        actorEmail: sender?.email ?? ctx.actor.userId,
        actor: { homeTenantId: ctx.actor.tenantId, impersonationSessionId: null },
        decisions: drafts,
      },
    });
  },

  async onApply() {
    return [];
  },

  async onWithdraw(db, ctx) {
    return composeDeleteDrafts(db, ctx.tenant.id, ctx.task.subjectId);
  },

  async labelSubjects(db, tenantId, ids) {
    const out = new Map<string, SubjectLabel>();
    const all = [...new Set(ids)];
    for (let i = 0; i < all.length; i += READ_CHUNK) {
      const part = JSON.stringify(all.slice(i, i + READ_CHUNK));
      const rows = await db.all<{
        id: string;
        volume_id: string;
        reference_code: string;
        title: string | null;
        openings: number;
        retake: number;
        has_set: number;
        decided: number;
        carried: number;
      }>(
        sql`SELECT d.id, v.id AS volume_id, v.reference_code, ds.title, d.openings,
            EXISTS (SELECT 1 FROM capture_deliveries e WHERE e.tenant_id = d.tenant_id AND e.pipeline_volume_id = d.pipeline_volume_id
              AND e.state = 'superseded' AND e.seq < d.seq) AS retake,
            EXISTS (SELECT 1 FROM capture_qc_sets s WHERE s.tenant_id = d.tenant_id AND s.delivery_id = d.id) AS has_set,
            (SELECT COUNT(*) FROM (
              SELECT x.captua_record_id FROM capture_qc_decisions x WHERE x.tenant_id = d.tenant_id AND x.delivery_id = d.id AND x.decided_at >= d.received_at
              UNION SELECT y.captua_record_id FROM capture_qc_drafts y WHERE y.tenant_id = d.tenant_id AND y.delivery_id = d.id
                AND NOT EXISTS (SELECT 1 FROM capture_qc_decisions z WHERE z.tenant_id = y.tenant_id AND z.delivery_id = y.delivery_id
                  AND z.captua_record_id = y.captua_record_id AND z.decided_at < d.received_at))) AS decided,
            (SELECT COUNT(*) FROM capture_qc_decisions c WHERE c.tenant_id = d.tenant_id AND c.delivery_id = d.id AND c.decided_at < d.received_at) AS carried
          FROM capture_deliveries d
          JOIN pipeline_volumes v ON v.tenant_id = d.tenant_id AND v.id = d.pipeline_volume_id
          LEFT JOIN descriptions ds ON ds.tenant_id = d.tenant_id AND ds.id = v.description_id
          WHERE d.tenant_id = ${tenantId} AND d.id IN (SELECT value FROM json_each(${part}))`,
      );
      for (const r of rows) {
        const retake = Number(r.retake) === 1;
        const total = Math.max(0, Number(r.openings) - (retake ? Number(r.carried) : 0));
        out.set(r.id, {
          label: labelOf({ title: r.title, referenceCode: r.reference_code }),
          code: r.reference_code,
          href: viewerPath(r.volume_id),
          capture: { pass: retake ? "retake" : "first", decided: Math.min(total, Number(r.decided)), total },
          advice: !retake && Number(r.has_set) === 0,
        });
      }
    }
    return out;
  },

  card(facts) {
    const volume = facts.records.find((r) => r.type === PIPELINE_VOLUME_RECORD);
    return { titleKey: "work:kind.capture.qc", params: { label: facts.label }, href: volume ? viewerPath(volume.id) : "/admin/capture/qc" };
  },
};

// @version v0.12.0
