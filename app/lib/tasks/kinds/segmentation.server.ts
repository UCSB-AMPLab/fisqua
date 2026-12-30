/**
 * Task kinds — segmentation of a volume
 *
 * This module deals with the cataloguing module's first kind of task:
 * segmenting a volume into entries (`cataloguing.segmentation`). The
 * work lives in the volume and its entries, so review comes after the
 * work (`review: "after"`): the doer segments in the viewer, submits,
 * and a reviewer approves or sends the same task back. A volume has
 * at most one open segmentation task. Volunteers may be given one.
 *
 * The task never holds the volume's state; these hooks move it, each
 * with the `status_changed` activity row the screens already show, in
 * the batch of the task's move:
 *
 *   - submitting moves the volume from `in_progress` to `segmented`;
 *   - approving moves it from `segmented` to `approved`. When the doer
 *     is a Reviewer, review is waived and the envelope runs both hooks
 *     in the submission's batch, so the volume passes through
 *     `segmented` to `approved` and both rows are written;
 *   - sending back moves it from `segmented` to `in_progress`, and the
 *     activity row carries the reviewer's note.
 *
 * Each update is conditioned on the state it starts from and followed
 * by a guard that refuses the whole move when it changed no row, so the
 * task never moves while the volume stays somewhere else. A task is
 * filed only on a volume that is unstarted or in progress.
 *
 * Done means the volume has at least one entry and is `in_progress`:
 * the doer has started segmenting and has not yet submitted.
 *
 * `readSubject` reads the volume in the tenant (`readSubjects`, many at
 * once); its scope is the
 * workspace's own, the task's volume is the volume's description, and
 * the task covers the volume with `work` access. The card's label is
 * the volume's reference code and name, and it links to the viewer.
 * `labelSubjects` gives many volumes' names at once (the reference code
 * where a volume has no name); the cards show the code beside it.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { sql, and, eq, inArray } from "drizzle-orm";
import { entries, volumes } from "../../../db/schema";
import { composeActivity } from "../../workflow.server";
import type { HookContext, SubjectFacts, SubjectLabel, TaskKindContract } from "../contract";
import { composeSubjectMoved } from "../subject-guard.server";

import { SEGMENTATION_KIND } from "../types";

export { SEGMENTATION_KIND };

/** At most this many ids are bound in one label read. */
const LABEL_CHUNK = 90;

type VolumeStatus = (typeof volumes.$inferSelect)["status"];

function moveVolume(db: DrizzleD1Database<any>, ctx: HookContext<null>, from: VolumeStatus, to: VolumeStatus) {
  return [
    db
      .update(volumes)
      .set({ status: to, updatedAt: ctx.now })
      .where(and(eq(volumes.id, ctx.task.subjectId), eq(volumes.tenantId, ctx.task.tenantId), eq(volumes.status, from))),
    composeSubjectMoved(db),
    composeActivity(db, {
      tenantId: ctx.task.tenantId,
      userId: ctx.actor.userId,
      event: "status_changed",
      projectId: ctx.task.projectId,
      volumeId: ctx.task.subjectId,
      detail: { from, to, comment: ctx.note },
      now: ctx.now,
    }),
  ];
}

export const segmentationKind: TaskKindContract<null> = {
  kind: SEGMENTATION_KIND,
  labelKey: "work:kind.cataloguing.segmentation",
  module: "cataloguing",
  requires: [],
  subjectTypes: ["volume"],
  review: "after",
  oneOpenPerSubject: true,
  volunteers: true,
  result: null,

  async readSubject(db, tenant, ref) {
    return (await segmentationKind.readSubjects!(db, tenant, [ref])).get(ref.id) ?? null;
  },

  async readSubjects(db, tenant, refs) {
    const out = new Map<string, SubjectFacts>();
    const ids = [...new Set(refs.map((r) => r.id))];
    for (let i = 0; i < ids.length; i += LABEL_CHUNK) {
      const rows = await db
        .select({ id: volumes.id, name: volumes.name, referenceCode: volumes.referenceCode, descriptionId: volumes.descriptionId })
        .from(volumes)
        .where(and(inArray(volumes.id, ids.slice(i, i + LABEL_CHUNK)), eq(volumes.tenantId, tenant.id)))
        .all();
      for (const v of rows) {
        out.set(v.id, {
          ref: { type: "volume", id: v.id },
          scope: "workspace",
          volumeDescriptionId: v.descriptionId,
          records: [{ type: "volume", id: v.id, access: "work" }],
          label: `${v.referenceCode} ${v.name}`.trim(),
        });
      }
    }
    return out;
  },

  startableSql(tenantId, ref) {
    return sql`EXISTS (SELECT 1 FROM volumes s WHERE s.id = ${ref.id} AND s.tenant_id = ${tenantId} AND s.status IN ('unstarted', 'in_progress'))`;
  },

  async isDone(db, tenant, ref) {
    const v = await db
      .select({ status: volumes.status })
      .from(volumes)
      .where(and(eq(volumes.id, ref.id), eq(volumes.tenantId, tenant.id)))
      .get();
    if (v?.status !== "in_progress") return false;
    const entry = await db.select({ id: entries.id }).from(entries).where(eq(entries.volumeId, ref.id)).limit(1).get();
    return entry !== undefined;
  },

  async onSubmit(db, ctx) {
    return moveVolume(db, ctx, "in_progress", "segmented");
  },

  async onApply(db, ctx) {
    return moveVolume(db, ctx, "segmented", "approved");
  },

  async onSendBack(db, ctx) {
    return moveVolume(db, ctx, "segmented", "in_progress");
  },

  async labelSubjects(db, tenantId, ids) {
    const out = new Map<string, SubjectLabel>();
    const all = [...new Set(ids)];
    for (let i = 0; i < all.length; i += LABEL_CHUNK) {
      const rows = await db
        .select({ id: volumes.id, name: volumes.name, referenceCode: volumes.referenceCode })
        .from(volumes)
        .where(and(eq(volumes.tenantId, tenantId), inArray(volumes.id, all.slice(i, i + LABEL_CHUNK))))
        .all();
      for (const r of rows) out.set(r.id, { label: r.name || r.referenceCode });
    }
    return out;
  },

  card(facts, task) {
    return { titleKey: "work:kind.cataloguing.segmentation", params: { label: facts.label }, href: `/projects/${task.projectId}/volumes/${task.subjectId}` };
  },
};

// @version v0.12.0
