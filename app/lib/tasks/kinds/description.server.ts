/**
 * Task kinds — description of an entry
 *
 * This module deals with the cataloguing module's second kind of task:
 * describing one entry of a volume (`cataloguing.description`). The
 * work lives in the entry's description fields, so review comes after
 * the work (`review: "after"`): the doer fills the fields in the
 * description editor, submits, and a reviewer approves or sends the
 * same task back. An entry has at most one open description task.
 * Volunteers may be given one.
 *
 * The task never holds the entry's state; these hooks move it, each
 * with the `description_status_changed` activity row the screens
 * already show, in the batch of the task's move:
 *
 *   - submitting moves the entry from `unassigned` or `in_progress` to
 *     `described`;
 *   - approving moves it from `described` to `approved`. When the doer
 *     is a Reviewer, review is waived and the envelope runs both hooks
 *     in the submission's batch, so the entry passes through
 *     `described` to `approved` and both rows are written;
 *   - sending back moves it from `described` to `in_progress`.
 *
 * Each update is conditioned on the state it starts from and followed
 * by a guard that refuses the whole move when it changed no row, so the
 * task never moves while the entry stays somewhere else. A task is
 * filed only on an entry that is not started or in progress.
 *
 * Done means the entry's required description fields are filled
 * (`descriptionErrors` is empty), the same rule the editor shows.
 *
 * `readSubject` reads the entry and its volume in the tenant
 * (`readSubjects`, many at once); its scope
 * is the workspace's own, the task's volume is the volume's
 * description, and the task covers the entry with `work` access and
 * its volume with `read` access. The card's label is the entry's title,
 * else its translated title, else the volume's reference code and the
 * entry's position; it links to the description editor.
 * `labelSubjects` gives many entries' titles at once, with the entry's
 * type and first page, from which a card names an untitled entry
 * ("Document, p. 4").
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { sql, and, eq, inArray } from "drizzle-orm";
import { entries, volumes } from "../../../db/schema";
import { descriptionErrors } from "../../description.server";
import { composeActivity } from "../../workflow.server";
import type { HookContext, SubjectFacts, SubjectLabel, TaskKindContract } from "../contract";
import { composeSubjectMoved } from "../subject-guard.server";

import { DESCRIPTION_KIND } from "../types";

export { DESCRIPTION_KIND };

/** At most this many ids are bound in one label read. */
const LABEL_CHUNK = 90;

type EntryStatus = NonNullable<(typeof entries.$inferSelect)["descriptionStatus"]>;

async function moveEntry(db: DrizzleD1Database<any>, ctx: HookContext<null>, from: readonly EntryStatus[], to: EntryStatus) {
  const entry = await db
    .select({ volumeId: entries.volumeId, status: entries.descriptionStatus })
    .from(entries)
    .where(and(eq(entries.id, ctx.task.subjectId), eq(entries.tenantId, ctx.task.tenantId)))
    .get();
  // When review is waived, the submission's hook has moved the entry to
  // `described` earlier in the same batch; the row records that state.
  const recorded = from.length === 1 ? from[0] : (entry?.status ?? from[0]);
  return [
    db
      .update(entries)
      .set({ descriptionStatus: to, updatedAt: ctx.now })
      .where(and(eq(entries.id, ctx.task.subjectId), eq(entries.tenantId, ctx.task.tenantId), inArray(entries.descriptionStatus, [...from]))),
    composeSubjectMoved(db),
    composeActivity(db, {
      tenantId: ctx.task.tenantId,
      userId: ctx.actor.userId,
      event: "description_status_changed",
      projectId: ctx.task.projectId,
      volumeId: entry?.volumeId ?? null,
      detail: { entryId: ctx.task.subjectId, from: recorded, to },
      now: ctx.now,
    }),
  ];
}

export const descriptionKind: TaskKindContract<null> = {
  kind: DESCRIPTION_KIND,
  labelKey: "work:kind.cataloguing.description",
  module: "cataloguing",
  requires: [],
  subjectTypes: ["entry"],
  review: "after",
  oneOpenPerSubject: true,
  volunteers: true,
  result: null,

  async readSubject(db, tenant, ref) {
    return (await descriptionKind.readSubjects!(db, tenant, [ref])).get(ref.id) ?? null;
  },

  async readSubjects(db, tenant, refs) {
    const out = new Map<string, SubjectFacts>();
    const ids = [...new Set(refs.map((r) => r.id))];
    for (let i = 0; i < ids.length; i += LABEL_CHUNK) {
      const rows = await db
        .select({
          id: entries.id,
          title: entries.title,
          translatedTitle: entries.translatedTitle,
          position: entries.position,
          volumeId: volumes.id,
          referenceCode: volumes.referenceCode,
          descriptionId: volumes.descriptionId,
        })
        .from(entries)
        .innerJoin(volumes, eq(volumes.id, entries.volumeId))
        .where(and(inArray(entries.id, ids.slice(i, i + LABEL_CHUNK)), eq(entries.tenantId, tenant.id), eq(volumes.tenantId, tenant.id)))
        .all();
      for (const row of rows) {
        out.set(row.id, {
          ref: { type: "entry", id: row.id },
          scope: "workspace",
          volumeDescriptionId: row.descriptionId,
          records: [
            { type: "entry", id: row.id, access: "work" },
            { type: "volume", id: row.volumeId, access: "read" },
          ],
          label: row.title || row.translatedTitle || `${row.referenceCode} #${row.position + 1}`,
        });
      }
    }
    return out;
  },

  startableSql(tenantId, ref) {
    return sql`EXISTS (SELECT 1 FROM entries s WHERE s.id = ${ref.id} AND s.tenant_id = ${tenantId} AND s.description_status IN ('unassigned', 'in_progress'))`;
  },

  async isDone(db, tenant, ref) {
    const entry = await db
      .select({
        title: entries.title,
        translatedTitle: entries.translatedTitle,
        resourceType: entries.resourceType,
        dateExpression: entries.dateExpression,
        scopeContent: entries.scopeContent,
        language: entries.language,
        extent: entries.extent,
      })
      .from(entries)
      .where(and(eq(entries.id, ref.id), eq(entries.tenantId, tenant.id)))
      .get();
    return entry !== undefined && descriptionErrors(entry).length === 0;
  },

  async onSubmit(db, ctx) {
    return moveEntry(db, ctx, ["unassigned", "in_progress"], "described");
  },

  async onApply(db, ctx) {
    return moveEntry(db, ctx, ["described"], "approved");
  },

  async onSendBack(db, ctx) {
    return moveEntry(db, ctx, ["described"], "in_progress");
  },

  async labelSubjects(db, tenantId, ids) {
    const out = new Map<string, SubjectLabel>();
    const all = [...new Set(ids)];
    for (let i = 0; i < all.length; i += LABEL_CHUNK) {
      const rows = await db
        .select({ id: entries.id, title: entries.title, translatedTitle: entries.translatedTitle, type: entries.type, startPage: entries.startPage })
        .from(entries)
        .where(and(eq(entries.tenantId, tenantId), inArray(entries.id, all.slice(i, i + LABEL_CHUNK))))
        .all();
      for (const r of rows) out.set(r.id, { label: r.title || r.translatedTitle || null, type: r.type ?? null, page: r.startPage });
    }
    return out;
  },

  card(facts, task) {
    return { titleKey: "work:kind.cataloguing.description", params: { label: facts.label }, href: `/projects/${task.projectId}/describe/${task.subjectId}` };
  },
};

// @version v0.12.0
