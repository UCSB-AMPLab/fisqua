/**
 * Task kinds — description creation
 *
 * This module deals with the cataloguing module's kind for creating
 * catalogue descriptions from a volume's approved entries
 * (`cataloguing.promotion`; "Description creation" in the interface).
 * One task covers a chosen set of up to 200 approved entries of one
 * volume. Its subject is the volume, and a volume may hold several such
 * tasks at once, over different entries, but no entry is in two open
 * ones: filing refuses a set with an entry another open task covers, or
 * an entry that is not an approved item without a description of the
 * volume, or a volume the filing project no longer holds (`startableSql`,
 * given the entries being filed and the project).
 *
 * Review comes first. The doer sets the reference codes on the Create
 * descriptions page and submits the result: the entries chosen (all or
 * some of the task's), each with its code, and the `updated_at` and the
 * fingerprint of its fields (`entryFingerprint`) it had when the doer
 * submitted, and the code pattern used; the fingerprint covers the
 * links a person wrote on the entry, but not those a proposal approval
 * wrote. `checkResult`
 * refuses a result naming an entry the task does not cover, a code
 * twice, a code of the wrong form, a code already used in the
 * workspace, an entry that is not an approved item without a
 * description, or an entry whose fields no longer match their fingerprint. Only a records area admin or a workspace admin applies
 * the work (`mayApply`), so anyone else's submission goes to review and
 * nobody else may approve it; the same people may review it whoever is
 * named and whatever project they belong to (`mayReviewKind`). A records
 * admin or workspace admin who holds the Reviewer standing and does the
 * task has the work applied when they submit it. Volunteers are never
 * given it, and a release carries a note.
 *
 * Applying (`onApply`) plans the creation from the entries as they are
 * now (`planDescriptionCreation`). It refuses with `invalid_result`,
 * naming the entry, when an entry's pages match none of the volume's or
 * an entry is too large to write, or when a link of an entry holds a
 * role the federation no longer approves (`role_refused:<entryId>:<roles>`,
 * one `<entryId>:<roles>` part per entry, joined by `|`, each entry with
 * its own roles), or with a link to a record not available in the workspace
 * (`link_not_visible:<entryId>`, joined the same way),
 * and with `record_changed` when any entry changed since the result was
 * submitted (its `updated_at` or its fingerprint), left the approved
 * state, is covered by another open task, or a code was taken; otherwise it returns the creation's
 * statements (`composeDescriptionCreation`), which join the approval's
 * batch: the descriptions, created by the doer, one `create` journal
 * row each with the task and the approver, the copy of every link each
 * entry holds to its description, with a `link` journal row each, the entries' move to
 * `promoted`, the parent's count and the stored manifests. A failure of
 * that batch for an entry changed or newly covered, a code taken or the
 * parent gone or moved meanwhile comes back as `record_changed` too. The page
 * writes the stored manifests after the batch commits.
 *
 * Deleting the volume, or a resegmentation that deletes an entry the
 * task covers, withdraws the task (`orphanPromotionTasksSql`).
 *
 * `readSubject` reads the volume and the entries the task covers: the
 * entries being filed, at filing, else those of the task's records. The
 * task covers the volume for reading and each entry for work. The card's
 * label is the volume's name or code, and it links to the task's page,
 * which sends the person to the Create descriptions page with the task.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { descriptions, entries, taskRecords, volumes } from "../../../db/schema";
import { TaskHookRefusal, type SubjectFacts, type SubjectLabel, type TaskActor, type TaskKindContract } from "../contract";
import { OPEN_TASK_STATES, PROMOTION_KIND } from "../types";
import { readEntryEnds } from "../../pages/entry-ends.server";
import {
  composeDescriptionCreation,
  ENTRIES_CHANGED,
  ENTRIES_IN_TASK,
  LINKS_NOT_VISIBLE,
  isCodeTaken,
  manifestTargetForApply,
  entryFingerprint,
  MAX_BATCH_SIZE,
  planDescriptionCreation,
  PARENT_CHANGED,
  PromotionError,
  readEntryLinkStamps,
  REFERENCE_CODE_PATTERN,
} from "../../promote/promote.server";
import { isRefusedLinkRole } from "../../link-roles.server";
import { isBatchGuardError } from "../../batch-guard.server";

export { PROMOTION_KIND };

/** At most this many ids are bound in one label read. */
const LABEL_CHUNK = 90;

export const promotionResultSchema = z.object({
  entries: z
    .array(z.object({ id: z.string().min(1), referenceCode: z.string().min(1).max(50), updatedAt: z.number().int(), fingerprint: z.string().min(1) }))
    .min(1)
    .max(MAX_BATCH_SIZE),
  pattern: z.string().max(60).nullable(),
  // The request that submitted the result, when the submission applies at once: after an error,
  // the stored result tells whether this request's submission or another one closed the task.
  operationId: z.string().min(1).max(64).optional(),
});
export type PromotionResult = z.infer<typeof promotionResultSchema>;

/** What a description creation task is filed with: the entries it covers. */
export const promotionPayloadSchema = z.object({ entryIds: z.array(z.string().min(1)).min(1).max(MAX_BATCH_SIZE) });

/** Who applies description creation, and reviews it whoever is named: a records area admin or a workspace admin. */
export const mayCreateDescriptions = (actor: Pick<TaskActor, "isWorkspaceAdmin" | "areaAdmin">) => actor.isWorkspaceAdmin || actor.areaAdmin.has("records");

const payloadIds = (payload: unknown): string[] | null => {
  const parsed = promotionPayloadSchema.safeParse(payload);
  if (!parsed.success) return null;
  const ids = [...new Set(parsed.data.entryIds)];
  return ids.length === parsed.data.entryIds.length ? ids : null;
};

/** The entries a task covers, from its records. */
export async function taskEntryIds(db: DrizzleD1Database<any>, taskId: string): Promise<string[]> {
  const rows = await db
    .select({ id: taskRecords.recordId })
    .from(taskRecords)
    .where(and(eq(taskRecords.taskId, taskId), eq(taskRecords.recordType, "entry")))
    .all();
  return rows.map((r) => r.id);
}

/** True while every entry listed is an approved item of the volume without a description, and no open task of this kind covers one. */
function entriesStartable(tenantId: string, volumeId: string, ids: readonly string[]) {
  const list = JSON.stringify(ids);
  const open = sql.join(OPEN_TASK_STATES.map((s) => sql`${s}`), sql`, `);
  return sql`(SELECT count(*) FROM entries e WHERE e.tenant_id = ${tenantId} AND e.volume_id = ${volumeId} AND e.type = 'item'
      AND e.description_status = 'approved' AND e.promoted_description_id IS NULL AND e.id IN (SELECT value FROM json_each(${list}))) = ${ids.length}
    AND NOT EXISTS (SELECT 1 FROM task_records r JOIN tasks t ON t.id = r.task_id
      WHERE r.record_type = 'entry' AND r.record_id IN (SELECT value FROM json_each(${list}))
        AND t.tenant_id = ${tenantId} AND t.kind = ${PROMOTION_KIND} AND t.state IN (${open}))`;
}

/**
 * Which open description creation tasks of a volume cover an entry that
 * no longer exists: for a batch that deletes entries, after the deletes.
 */
export function orphanPromotionTasksSql(tenantId: string, volumeId: string) {
  return sql`tasks.tenant_id = ${tenantId} AND tasks.kind = ${PROMOTION_KIND} AND tasks.subject_type = 'volume' AND tasks.subject_id = ${volumeId}
    AND EXISTS (SELECT 1 FROM task_records r WHERE r.task_id = tasks.id AND r.record_type = 'entry'
      AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.id = r.record_id))`;
}

export const promotionKind: TaskKindContract<PromotionResult> = {
  kind: PROMOTION_KIND,
  labelKey: "work:kind.cataloguing.promotion",
  module: "cataloguing",
  requires: [],
  subjectTypes: ["volume"],
  review: "first",
  oneOpenPerSubject: false,
  volunteers: false,
  releaseNote: "required",
  result: promotionResultSchema,

  async readSubject(db, tenant, ref, context) {
    const volume = await db
      .select({ id: volumes.id, name: volumes.name, referenceCode: volumes.referenceCode, descriptionId: volumes.descriptionId })
      .from(volumes)
      .where(and(eq(volumes.id, ref.id), eq(volumes.tenantId, tenant.id)))
      .get();
    if (!volume) return null;
    let ids: string[] = [];
    if (context?.payload !== undefined) {
      const filed = payloadIds(context.payload);
      if (!filed) return null;
      ids = filed;
    } else if (context?.task) {
      ids = await taskEntryIds(db, context.task.id);
    }
    return {
      ref: { type: "volume", id: volume.id },
      scope: "workspace",
      volumeDescriptionId: volume.descriptionId,
      records: [{ type: "volume", id: volume.id, access: "read" }, ...ids.map((id) => ({ type: "entry", id, access: "work" as const }))],
      label: volume.name || volume.referenceCode,
    } satisfies SubjectFacts;
  },

  startableSql(tenantId, ref, context) {
    // The volume, in the workspace and, at filing, held by the project the task is filed in.
    const held = context?.projectId
      ? sql` AND EXISTS (SELECT 1 FROM project_volumes pv WHERE pv.volume_id = ${ref.id} AND pv.project_id = ${context.projectId})`
      : sql``;
    const volume = sql`EXISTS (SELECT 1 FROM volumes s WHERE s.id = ${ref.id} AND s.tenant_id = ${tenantId})${held}`;
    const ids = context?.payload === undefined ? null : payloadIds(context.payload);
    return ids ? sql`${volume} AND ${entriesStartable(tenantId, ref.id, ids)}` : volume;
  },

  async checkResult(db, task, result) {
    const problems: string[] = [];
    const covered = new Set(await taskEntryIds(db, task.id));
    const ids = result.entries.map((e) => e.id);
    const codes = result.entries.map((e) => e.referenceCode);
    if (new Set(ids).size !== ids.length) problems.push("entry_twice");
    if (new Set(codes).size !== codes.length) problems.push("duplicate_code");
    for (const e of result.entries) {
      if (!covered.has(e.id)) problems.push(`not_covered:${e.id}`);
      if (!REFERENCE_CODE_PATTERN.test(e.referenceCode)) problems.push(`invalid_code:${e.referenceCode}`);
    }
    if (problems.length > 0) return problems;
    const taken = await db
      .select({ code: descriptions.referenceCode })
      .from(descriptions)
      .where(and(eq(descriptions.tenantId, task.tenantId), sql`${descriptions.referenceCode} IN (SELECT value FROM json_each(${JSON.stringify(codes)}))`))
      .all();
    for (const t of taken) problems.push(`code_taken:${t.code}`);
    const ready = await db
      .select({ n: sql<number>`count(*)` })
      .from(entries)
      .where(
        and(
          eq(entries.tenantId, task.tenantId),
          eq(entries.volumeId, task.subjectId),
          eq(entries.type, "item"),
          eq(entries.descriptionStatus, "approved"),
          sql`${entries.promotedDescriptionId} IS NULL`,
          sql`${entries.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`,
        ),
      )
      .get();
    if (Number(ready?.n ?? 0) !== ids.length) problems.push("not_approved");
    // Each entry's fields as the doer submitted them, whatever its `updated_at` says.
    const now = await db
      .select()
      .from(entries)
      .where(and(eq(entries.tenantId, task.tenantId), sql`${entries.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`))
      .all();
    const byId = new Map(now.map((e) => [e.id, e]));
    const links = await readEntryLinkStamps(db, task.tenantId, ids);
    const ends = await readEntryEnds(db, task.tenantId, task.subjectId);
    for (const e of result.entries) {
      const row = byId.get(e.id);
      if (row && (await entryFingerprint(row, ends.get(e.id) as number, links.get(e.id))) !== e.fingerprint) problems.push(`changed:${e.id}`);
    }
    return problems;
  },

  mayApply(actor) {
    return mayCreateDescriptions(actor);
  },

  mayReviewKind(actor) {
    return mayCreateDescriptions(actor);
  },

  async onApply(db, ctx) {
    const result = ctx.result!;
    const standard = ctx.tenant.descriptiveStandard;
    if (!standard) throw new Error("A workspace has a descriptive standard");
    // The destination the request looked up, when it named one, so its manifests go where the request writes them.
    const destination = await manifestTargetForApply(db, ctx.tenant.id);
    if (!destination) throw new TaskHookRefusal("not_allowed", "tenant_destination_unset");
    let plan;
    try {
      plan = await planDescriptionCreation(db, {
        tenantId: ctx.tenant.id,
        volumeId: ctx.task.subjectId,
        entries: result.entries.map((e) => ({ entryId: e.id, referenceCode: e.referenceCode, updatedAt: e.updatedAt, fingerprint: e.fingerprint })),
        standard,
        destination,
        userId: ctx.journal.userId,
        taskId: ctx.task.id,
        now: ctx.now,
      });
    } catch (e) {
      if (e instanceof PromotionError) throw new TaskHookRefusal("subject_not_found", e.message);
      throw e;
    }
    // An entry whose pages match none of the volume's cannot have a manifest, and one too large cannot be
    // written: the result does not fit.
    const unfit = plan.errors.find((e) => e.problem === "no_pages" || e.problem === "entry_too_large");
    if (unfit) throw new TaskHookRefusal("invalid_result", `${unfit.problem}:${unfit.entryId}`);
    // A link whose role the federation no longer approves cannot be copied: the role is changed on the entry first.
    const roles = plan.errors.filter((e) => e.problem === "role_refused");
    if (roles.length > 0) {
      const byEntry = new Map<string, string[]>();
      for (const e of roles) byEntry.set(e.entryId, [...(byEntry.get(e.entryId) ?? []), String(e.detail)]);
      throw new TaskHookRefusal("invalid_result", `role_refused:${[...byEntry].map(([id, rs]) => `${id}:${rs.join(", ")}`).join("|")}`);
    }
    // A link to a record not available in the workspace cannot be carried into a description.
    const hidden = plan.errors.filter((e) => e.problem === "link_not_visible");
    if (hidden.length > 0) throw new TaskHookRefusal("invalid_result", `link_not_visible:${hidden.map((e) => e.entryId).join("|")}`);
    const problem = plan.errors[0] ?? (plan.skipped[0] ? { entryId: plan.skipped[0].entryId, problem: "not_approved" as const } : null);
    if (problem) throw new TaskHookRefusal("record_changed", `${problem.problem}:${problem.entryId}`);
    ctx.whenRefused(async (err) => {
      if (isBatchGuardError(err, ENTRIES_CHANGED)) return new TaskHookRefusal("record_changed", "entries_changed");
      if (isBatchGuardError(err, ENTRIES_IN_TASK)) return new TaskHookRefusal("record_changed", "entries_in_task");
      if (isBatchGuardError(err, LINKS_NOT_VISIBLE)) return new TaskHookRefusal("record_changed", "links_not_visible");
      if (isBatchGuardError(err, PARENT_CHANGED)) return new TaskHookRefusal("record_changed", "parent_changed");
      if (isCodeTaken(err)) return new TaskHookRefusal("record_changed", "code_taken");
      if (isRefusedLinkRole(err)) return new TaskHookRefusal("record_changed", "role_refused");
      return null;
    });
    return composeDescriptionCreation(db, plan, { userId: ctx.journal.userId, taskId: ctx.journal.taskId, reviewedBy: ctx.journal.reviewedBy });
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
    return { titleKey: "work:kind.cataloguing.promotion", params: { label: facts.label }, href: `/tareas/${task.id}` };
  },
};

// @version v0.12.0
