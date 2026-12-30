/**
 * Volume Server Operations
 *
 * This module deals with the add / list / delete lifecycle for
 * volumes plus the volume list shape consumed by the project volumes
 * page, the member dashboard, and the per-project workspace. A volume is
 * one row per volume description, anchored to its description record
 * (`volumes.description_id`), and a project holds it through
 * `project_volumes` (`project-volumes.server.ts`), so one volume, with
 * its pages stored once, can be in several projects. `addVolumeToProject`
 * makes a volume or shares the one its description already has;
 * `removeVolumeFromProject` lets a project give a volume up, deleting it
 * only when no other project holds it. Volume
 * cards across the platform read from `getProjectVolumes`, which
 * also reports the `openQcFlagCount` per volume so the "N open
 * flags" badge can render without the caller having to fan out a
 * second query.
 *
 * @version v0.12.0
 */
import { eq, and, inArray, isNull, or, sql, type AnyColumn, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import {
  descriptions,
  projects,
  projectVolumes,
  volumes,
  volumePages,
  entries,
  comments,
  resegmentationFlags,
  activityLog,
  qcFlags,
  tasks,
} from "../db/schema";
import { withoutFragment, type ParsedManifest } from "./iiif.server";
import { composeBatchGuard, isBatchGuardError } from "./batch-guard.server";
import { composeEntriesUncitedGuard, ENTRY_CITED, EntryCitedError, openCitingProposals } from "./entry-citations.server";
import { descriptionNotRevertLockedSql } from "./import/revert-lock.server";
import { composeAddToProject, composeRepointHome, holdingProjects, volumeInProjectSql } from "./project-volumes.server";
import { openTasksFor } from "./tasks/subject-task.server";
import { composeProgramWithdrawWhere } from "./tasks/envelope.server";
import { openTasksOnVolumeSql } from "./tasks/subject-guard.server";

export { openTasksOnVolumeSql };
import { DESCRIPTION_KIND, OPEN_TASK_STATES, PROMOTION_KIND, SEGMENTATION_KIND } from "./tasks/types";

/**
 * Number of page rows per INSERT statement.
 * 9 columns per row * 11 rows = 99 bound params (under D1's 100 limit).
 * Each volume_pages row binds 9 columns — id, tenant_id, volume_id,
 * position, image_url, width, height, label, created_at — and every
 * inserted row must set tenant_id explicitly (the column is NOT NULL with
 * no Drizzle default), so the per-row bind count is fixed at 9.
 */
const PAGE_CHUNK_SIZE = 11;

export interface VolumeListItem {
  id: string;
  name: string;
  referenceCode: string;
  pageCount: number;
  status: string;
  assignedTo: string | null;
  assignedReviewer: string | null;
  /** The volume, or one of its entries, has an open task, so it cannot be deleted. */
  hasOpenTasks: boolean;
  firstPageImageUrl: string | null;
  openQcFlagCount: number;
}

export type AddVolumeOutcome =
  | { ok: true; volumeId: string; shared: boolean }
  | { ok: false; reason: "no_description" | "other_manifest" | "already_in_project" | "changed" };

/** The guard code of the revert fence on a volume's anchor. */
const REVERT_LOCKED = "description_revert_locked";

/** How many times an add reads, then shares or creates, before it answers `changed`. */
const ADD_ATTEMPTS = 3;

/**
 * Adds the volume a parsed IIIF manifest describes to a project.
 *
 * The volume is found through its description: the description of the
 * project's workspace whose reference code is the manifest's. With no
 * such description the add is refused (`no_description`), because a
 * volume is a volume description and its description is made first.
 * When the description already has a volume, the project is added to
 * that volume's holders and no page is written (`shared: true`); a
 * different manifest for it is refused (`other_manifest`), and a project
 * that already holds it is told so (`already_in_project`). Otherwise a
 * new volume is made, anchored to the description, with its pages and
 * its first join row in one batch.
 *
 * Other projects can act between the add's read and its write, so each
 * attempt reads the anchored volume and then writes, and checks what the
 * write did: a share whose insert wrote no row (the volume's last holder
 * deleted it, or this project took it) and a create that fails on
 * `volumes_description_idx` (another add made the volume first) both
 * start the next attempt, which reads again. `already_in_project` is
 * answered only when a holding row of this project exists. After
 * `ADD_ATTEMPTS` attempts overtaken in this way the add answers
 * `changed`, having written nothing. It also answers `changed` while an
 * import revert in flight holds the run that created the description:
 * the anchor is written behind that fence, in the batch that writes it.
 *
 * Sharing and the `no_description` refusal apply wherever the add is
 * reachable: the volumes page requires the work system
 * (`requireWorkSystem`), and that is the only gate; there is no separate
 * switch for sharing.
 */
export async function addVolumeToProject(
  db: DrizzleD1Database<any>,
  args: { projectId: string; manifest: ParsedManifest; userId: string; now: number },
): Promise<AddVolumeOutcome> {
  const { projectId, manifest, userId, now } = args;
  // A volume inherits its tenant from the project that adds it; the
  // pages and the join row inherit the same tenant.
  const projectRow = await db
    .select({ tenantId: projects.tenantId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  if (!projectRow) throw new Error(`addVolumeToProject: project ${projectId} not found`);
  const tenantId = projectRow.tenantId;

  const description = await db
    .select({ id: descriptions.id })
    .from(descriptions)
    .where(and(eq(descriptions.tenantId, tenantId), eq(descriptions.referenceCode, manifest.referenceCode)))
    .get();
  if (!description) return { ok: false, reason: "no_description" };

  for (let attempt = 0; attempt < ADD_ATTEMPTS; attempt++) {
    const anchored = await anchoredVolume(db, tenantId, description.id);
    if (anchored) {
      if (withoutFragment(anchored.manifestUrl) !== withoutFragment(manifest.manifestUrl)) return { ok: false, reason: "other_manifest" };
      if (await holds(db, tenantId, projectId, anchored.id)) return { ok: false, reason: "already_in_project" };
      const [added] = await db.batch([composeAddToProject(db, { tenantId, projectId, volumeId: anchored.id, addedBy: userId, now })]);
      if (rowsWritten(added) > 0) return { ok: true, volumeId: anchored.id, shared: true };
      continue;
    }
    try {
      const volumeId = await insertVolume(db, { tenantId, projectId, manifest, userId, now, descriptionId: description.id });
      return { ok: true, volumeId, shared: false };
    } catch (err) {
      // A revert holds the run that created the description: answer
      // `changed`, having written nothing.
      if (isBatchGuardError(err, REVERT_LOCKED)) return { ok: false, reason: "changed" };
      if (!isUniqueConflict(err)) throw err;
    }
  }
  return { ok: false, reason: "changed" };
}

/** Whether `projectId` holds `volumeId`. */
async function holds(db: DrizzleD1Database<any>, tenantId: string, projectId: string, volumeId: string): Promise<boolean> {
  const row = await db
    .select({ id: projectVolumes.id })
    .from(projectVolumes)
    .where(and(eq(projectVolumes.tenantId, tenantId), eq(projectVolumes.projectId, projectId), eq(projectVolumes.volumeId, volumeId)))
    .get();
  return row !== undefined;
}

/** Whether `err` is a uniqueness conflict, as D1 reports one through Drizzle. */
function isUniqueConflict(err: unknown): boolean {
  return /UNIQUE/i.test(String((err as Error)?.message ?? err) + String((err as { cause?: unknown })?.cause ?? ""));
}

/** The rows a batched write reported writing. */
function rowsWritten(result: unknown): number {
  return Number((result as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0);
}

async function anchoredVolume(db: DrizzleD1Database<any>, tenantId: string, descriptionId: string) {
  return db
    .select({ id: volumes.id, manifestUrl: volumes.manifestUrl })
    .from(volumes)
    .where(and(eq(volumes.tenantId, tenantId), eq(volumes.descriptionId, descriptionId)))
    .get();
}

/**
 * Writes a new volume, its pages in chunks of `PAGE_CHUNK_SIZE` rows and
 * its first join row in one batch, so that a volume never exists without
 * its pages or its project. `volumes.project_id` names the adding project,
 * the volume's first holder.
 */
async function insertVolume(
  db: DrizzleD1Database<any>,
  args: { tenantId: string; projectId: string; manifest: ParsedManifest; userId: string; now: number; descriptionId: string | null },
): Promise<string> {
  const { tenantId, projectId, manifest, userId, now, descriptionId } = args;
  const volumeId = crypto.randomUUID();
  const statements: BatchItem<"sqlite">[] = [
    // The fence: no import revert in flight holds the run that created
    // the description (`descriptionNotRevertLockedSql`).
    ...(descriptionId ? [composeBatchGuard(db, descriptionNotRevertLockedSql(descriptionId), REVERT_LOCKED)] : []),
    db.insert(volumes).values({
      id: volumeId,
      tenantId,
      projectId,
      descriptionId,
      name: manifest.name,
      referenceCode: manifest.referenceCode,
      manifestUrl: withoutFragment(manifest.manifestUrl),
      pageCount: manifest.pageCount,
      status: "unstarted",
      createdAt: now,
      updatedAt: now,
    }),
  ];
  for (let i = 0; i < manifest.pages.length; i += PAGE_CHUNK_SIZE) {
    statements.push(
      db.insert(volumePages).values(
        manifest.pages.slice(i, i + PAGE_CHUNK_SIZE).map((page) => ({
          id: crypto.randomUUID(),
          tenantId,
          volumeId,
          position: page.position,
          imageUrl: page.imageUrl,
          width: page.width,
          height: page.height,
          label: page.label,
          createdAt: now,
        })),
      ),
    );
  }
  statements.push(composeAddToProject(db, { tenantId, projectId, volumeId, addedBy: userId, now }));
  await db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  return volumeId;
}

/**
 * Returns all volumes for a project with the first page's image URL
 * for use as a thumbnail and the count of open QC flags per volume
 *.
 *
 * Implementation note: the loop over volumes already issues a first-page
 * SELECT per volume, so adding a single sidecar GROUP-BY over `qc_flags`
 * keyed by `volume_id` is cheaper than interleaving another per-volume
 * COUNT. Volumes with zero open flags simply do not appear in the map
 * and resolve to `0`.
 */
export async function getProjectVolumes(
  db: DrizzleD1Database<any>,
  projectId: string,
  tenantId: string,
): Promise<VolumeListItem[]> {
  const volumeRows = await db
    .select()
    .from(volumes)
    .where(and(eq(volumes.tenantId, tenantId), volumeInProjectSql(projectId)))
    .all();

  const volumeIds = volumeRows.map((v) => v.id);
  // The people of each volume's open segmentation task, and the volumes
  // with an open task on themselves or on one of their entries.
  const segTasks = await openTasksFor(db, tenantId, SEGMENTATION_KIND, "volume", volumeIds);
  const withOpenTasks = new Set<string>(segTasks.keys());
  for (let i = 0; i < volumeIds.length; i += 90) {
    const rows = await db
      .selectDistinct({ volumeId: entries.volumeId })
      .from(entries)
      .innerJoin(tasks, and(eq(tasks.tenantId, entries.tenantId), eq(tasks.subjectType, "entry"), eq(tasks.subjectId, entries.id)))
      .where(
        and(
          eq(entries.tenantId, tenantId),
          inArray(entries.volumeId, volumeIds.slice(i, i + 90)),
          eq(tasks.kind, DESCRIPTION_KIND),
          inArray(tasks.state, [...OPEN_TASK_STATES]),
        ),
      )
      .all();
    for (const r of rows) withOpenTasks.add(r.volumeId);
  }

  // Build a volumeId -> openQcFlagCount map in a single grouped query.
  // `inArray` on an empty list is an error in D1, so guard it.
  const openFlagCountByVolume = new Map<string, number>();
  if (volumeIds.length > 0) {
    const counts = await db
      .select({
        volumeId: qcFlags.volumeId,
        count: sql<number>`COUNT(*)`,
      })
      .from(qcFlags)
      .where(
        and(
          eq(qcFlags.tenantId, tenantId),
          inArray(qcFlags.volumeId, volumeIds),
          eq(qcFlags.status, "open")
        )
      )
      .groupBy(qcFlags.volumeId)
      .all();
    for (const row of counts) {
      openFlagCountByVolume.set(row.volumeId, Number(row.count));
    }
  }

  const result: VolumeListItem[] = [];

  for (const vol of volumeRows) {
    // Get first page for thumbnail
    const firstPage = await db
      .select({ imageUrl: volumePages.imageUrl })
      .from(volumePages)
      .where(
        and(
          eq(volumePages.tenantId, tenantId),
          eq(volumePages.volumeId, vol.id),
          eq(volumePages.position, 1)
        )
      )
      .get();

    result.push({
      id: vol.id,
      name: vol.name,
      referenceCode: vol.referenceCode,
      pageCount: vol.pageCount,
      status: vol.status,
      assignedTo: segTasks.get(vol.id)?.assigneeId ?? null,
      assignedReviewer: segTasks.get(vol.id)?.reviewerId ?? null,
      hasOpenTasks: withOpenTasks.has(vol.id),
      firstPageImageUrl: firstPage?.imageUrl || null,
      openQcFlagCount: openFlagCountByVolume.get(vol.id) ?? 0,
    });
  }

  return result;
}

/** The note and program label of a task withdrawn because its volume was force-deleted. */
export const VOLUME_DELETED_NOTE = "Volume deleted";
export const VOLUME_DELETED_LABEL = "Fisqua (deletion)";

/** Whether the volume, or one of its entries, has an open task (`openTasksOnVolumeSql`). */
export async function volumeHasOpenTasks(db: DrizzleD1Database<any>, tenantId: string, volumeId: string): Promise<boolean> {
  const row = await db.select({ yes: sql<number>`CASE WHEN ${openTasksOnVolumeSql(tenantId, volumeId)} THEN 1 ELSE 0 END` }).from(sql`(SELECT 1)`).get();
  return Number(row?.yes ?? 0) === 1;
}

/**
 * Deletes a volume. Only volumes with status "unstarted" and no open
 * task (`volume_has_open_tasks`, a 409) can be deleted.
 * Cascades through all dependent rows (entries, comments, flags, activity
 * log, volume pages) in case the volume was demoted to "unstarted" after
 * accumulating work.
 */
export async function deleteVolume(
  db: DrizzleD1Database<any>,
  volumeId: string,
  tenantId: string,
): Promise<void> {
  const volume = await db
    .select({ status: volumes.status, tenantId: volumes.tenantId })
    .from(volumes)
    .where(and(eq(volumes.tenantId, tenantId), eq(volumes.id, volumeId)))
    .get();

  if (!volume) {
    throw new Response("Volume not found", { status: 404 });
  }

  if (await volumeHasOpenTasks(db, volume.tenantId, volumeId)) {
    throw new Response("volume_has_open_tasks", { status: 409 });
  }

  if (volume.status !== "unstarted") {
    throw new Response(
      "Only volumes with status 'unstarted' can be deleted",
      { status: 400 }
    );
  }

  await forceDeleteVolume(db, volumeId, tenantId);
}

/**
 * Lets `projectId` give up `volumeId`.
 *
 * When another project of the workspace also holds the volume, only the
 * leaving project's join row goes, with `volumes.project_id` moved to a
 * remaining holder if it named the leaving project. The pages, entries,
 * comments and status stay, since they belong to the volume and the
 * other project is still working on it; the `unstarted` guard therefore
 * does not apply. When no other project holds it, the volume is deleted
 * with its rows (`composeVolumeRowsDelete`), and only while it is
 * `unstarted`.
 *
 * The read picks the path; the batch decides. Each batch opens with a
 * guard that fails it unless, at write time, the leaving project still
 * holds the volume and another project does (to detach), or no other
 * project does and the volume is still `unstarted` (to delete). Another
 * project's removal or share between the read and the batch therefore
 * cannot leave a volume with no holder, or delete one another project
 * has just taken; the removal is refused with `changed` and writes
 * nothing.
 *
 * Either way, a volume that has an open task, on itself or on one of
 * its entries, is not given up (`volume_has_open_tasks`): the task
 * belongs to a project and would be left on a volume it no longer
 * holds, or on nothing. The guard asks that again at write time. A
 * volume deleted with its rows also keeps an entry an open record
 * proposal cites (`entry_cited`, with the names proposed).
 */
export async function removeVolumeFromProject(
  db: DrizzleD1Database<any>,
  args: { tenantId: string; projectId: string; volumeId: string },
): Promise<{ ok: true; volumeDeleted: boolean } | { ok: false; reason: "not_in_project" | "not_unstarted" | "changed" | "volume_has_open_tasks" } | { ok: false; reason: "entry_cited"; names: string[] }> {
  const { tenantId, projectId, volumeId } = args;
  const holders = await holdingProjects(db, tenantId, volumeId);
  if (!holders.some((h) => h.projectId === projectId)) return { ok: false, reason: "not_in_project" };
  if (await volumeHasOpenTasks(db, tenantId, volumeId)) return { ok: false, reason: "volume_has_open_tasks" };
  const noTasks = sql`NOT ${openTasksOnVolumeSql(tenantId, volumeId)}`;

  const holds = sql`EXISTS (SELECT 1 FROM project_volumes pv WHERE pv.tenant_id = ${tenantId} AND pv.volume_id = ${volumeId} AND pv.project_id = ${projectId})`;
  const othersHold = sql`EXISTS (SELECT 1 FROM project_volumes pv WHERE pv.tenant_id = ${tenantId} AND pv.volume_id = ${volumeId} AND pv.project_id != ${projectId})`;

  if (holders.some((h) => h.projectId !== projectId)) {
    const when = sql`${holds} AND ${othersHold} AND ${noTasks}`;
    const ok = await guardedBatch(db, when, [
      composeRepointHome(db, tenantId, volumeId, projectId),
      db
        .delete(projectVolumes)
        .where(
          and(
            eq(projectVolumes.tenantId, tenantId),
            eq(projectVolumes.projectId, projectId),
            eq(projectVolumes.volumeId, volumeId),
          ),
        ),
    ]);
    return ok ? { ok: true, volumeDeleted: false } : { ok: false, reason: "changed" };
  }

  const volume = await db
    .select({ status: volumes.status })
    .from(volumes)
    .where(and(eq(volumes.tenantId, tenantId), eq(volumes.id, volumeId)))
    .get();
  if (!volume) return { ok: false, reason: "changed" };
  if (volume.status !== "unstarted") return { ok: false, reason: "not_unstarted" };
  const ofVolume = sql`SELECT id FROM entries WHERE tenant_id = ${tenantId} AND volume_id = ${volumeId}`;
  const cited = await openCitingProposals(db, ofVolume);
  if (cited.length > 0) return { ok: false, reason: "entry_cited", names: cited };
  const when = sql`${holds} AND NOT ${othersHold} AND ${noTasks} AND EXISTS (SELECT 1 FROM volumes v WHERE v.tenant_id = ${tenantId} AND v.id = ${volumeId} AND v.status = 'unstarted')`;
  let ok: boolean;
  try {
    ok = await guardedBatch(db, when, composeVolumeRowsDelete(db, tenantId, sql`(${volumeId})`));
  } catch (err) {
    if (isBatchGuardError(err, ENTRY_CITED)) return { ok: false, reason: "entry_cited", names: await openCitingProposals(db, ofVolume) };
    throw err;
  }
  return ok ? { ok: true, volumeDeleted: true } : { ok: false, reason: "changed" };
}

const CHANGED = "the volume's holders or status changed since they were read";

/**
 * Sends `statements` behind a guard that fails the batch unless `when`
 * holds at write time. Returns false when the guard failed (nothing was
 * written), true when the batch ran; rethrows any other failure.
 */
async function guardedBatch(db: DrizzleD1Database<any>, when: SQL, statements: BatchItem<"sqlite">[]): Promise<boolean> {
  try {
    await db.batch([
      db.select({ ok: sql<number>`CASE WHEN ${when} THEN 1 ELSE json(${CHANGED}) END` }).from(sql`(SELECT 1)`),
      ...statements,
    ] as unknown as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
    return true;
  } catch (err) {
    const now = await db.select({ ok: sql<number>`CASE WHEN ${when} THEN 1 ELSE 0 END` }).from(sql`(SELECT 1)`).get();
    if (now && Number(now.ok) === 0) return false;
    throw err;
  }
}

/**
 * The statements that delete the volumes of `tenantId` that `ids` names
 * (an SQL list or subquery of volume ids) with the rows that keep them: resegmentation
 * flags, activity rows, entries (their comments go by cascade), pages,
 * and the volume itself (its join rows, QC flags and comments go by
 * cascade). Every statement names the volumes through `ids`, so a
 * subquery over `project_volumes` is evaluated again by each one. The
 * first is a guard that fails the batch when an open record proposal
 * cites one of the entries (`ENTRY_CITED`).
 */
export function composeVolumeRowsDelete(db: DrizzleD1Database<any>, tenantId: string, ids: SQL): BatchItem<"sqlite">[] {
  return [
    // An entry an open record proposal cites keeps its volume.
    composeEntriesUncitedGuard(db, sql`SELECT e.id FROM entries e WHERE e.tenant_id = ${tenantId} AND e.volume_id IN ${ids}`),
    db
      .delete(resegmentationFlags)
      .where(
        and(
          eq(resegmentationFlags.tenantId, tenantId),
          sql`(${resegmentationFlags.volumeId} IN ${ids} OR ${resegmentationFlags.entryId} IN (SELECT e.id FROM entries e WHERE e.volume_id IN ${ids}))`,
        ),
      ),
    db.delete(activityLog).where(and(eq(activityLog.tenantId, tenantId), sql`${activityLog.volumeId} IN ${ids}`)),
    db.delete(entries).where(and(eq(entries.tenantId, tenantId), sql`${entries.volumeId} IN ${ids}`)),
    db.delete(volumePages).where(and(eq(volumePages.tenantId, tenantId), sql`${volumePages.volumeId} IN ${ids}`)),
    db.delete(volumes).where(and(eq(volumes.tenantId, tenantId), sql`${volumes.id} IN ${ids}`)),
  ];
}

/**
 * Force-deletes a volume and all dependent rows (pages, entries, comments,
 * flags, activity log rows, description_entities links). Superadmin-only.
 * Open tasks on the volume and its entries are withdrawn, by the
 * program label `Fisqua (deletion)` with the note "Volume deleted", in
 * the same batch as the final deletes of the entries, pages and volume;
 * tasks cannot be deleted, so they stay, closed.
 *
 * A volume with an entry an open record proposal cites is not deleted
 * (`EntryCitedError`, with the names proposed).
 *
 * WARNING: this bypasses the status check and will destroy cataloguing work.
 * Callers must confirm before invoking.
 */
export async function forceDeleteVolume(
  db: DrizzleD1Database<any>,
  volumeId: string,
  tenantId: string,
): Promise<void> {
  const volume = await db
    .select({ id: volumes.id, tenantId: volumes.tenantId })
    .from(volumes)
    .where(and(eq(volumes.tenantId, tenantId), eq(volumes.id, volumeId)))
    .get();

  if (!volume) {
    throw new Response("Volume not found", { status: 404 });
  }

  // An entry an open record proposal cites keeps the volume: refused
  // before anything is deleted, and asked again by the batch.
  const ofVolume = sql`SELECT id FROM entries WHERE tenant_id = ${tenantId} AND volume_id = ${volumeId}`;
  const cited = await openCitingProposals(db, ofVolume);
  if (cited.length > 0) throw new EntryCitedError(cited);

  // One batch, behind the citation guard, so a proposal filed while this
  // ran keeps everything: the entries' comments and flags, the volume's
  // activity and flags, then the open tasks on the volume and its entries,
  // withdrawn (found when the batch runs, so a task filed meanwhile is
  // withdrawn too), then the entries, the pages and the volume. Every
  // list is a subquery, so the batch binds no list of ids.
  const now = Date.now();
  const entryOfVolume = (column: AnyColumn) => sql`${column} IN (${ofVolume})`;
  await db.batch([
    composeEntriesUncitedGuard(db, ofVolume),
    // A comment written before comments carried a tenant has none; it is the volume's by its entry.
    db.delete(comments).where(and(or(eq(comments.tenantId, tenantId), isNull(comments.tenantId)), entryOfVolume(comments.entryId))),
    db.delete(resegmentationFlags).where(and(eq(resegmentationFlags.tenantId, tenantId), entryOfVolume(resegmentationFlags.entryId))),
    db.delete(activityLog).where(and(eq(activityLog.tenantId, tenantId), eq(activityLog.volumeId, volumeId))),
    // Flags scoped by volume, any not tied to an entry included.
    db.delete(resegmentationFlags).where(and(eq(resegmentationFlags.tenantId, tenantId), eq(resegmentationFlags.volumeId, volumeId))),
    ...composeProgramWithdrawWhere(db, {
      which: sql`tasks.tenant_id = ${tenantId} AND (
        (tasks.kind IN (${SEGMENTATION_KIND}, ${PROMOTION_KIND}) AND tasks.subject_type = 'volume' AND tasks.subject_id = ${volumeId})
        OR (tasks.kind = ${DESCRIPTION_KIND} AND tasks.subject_type = 'entry'
          AND EXISTS (SELECT 1 FROM task_records r WHERE r.task_id = tasks.id AND r.record_type = 'volume' AND r.record_id = ${volumeId})))`,
      note: VOLUME_DELETED_NOTE,
      actorLabel: VOLUME_DELETED_LABEL,
      now,
    }),
    db.delete(entries).where(and(eq(entries.tenantId, tenantId), eq(entries.volumeId, volumeId))),
    db.delete(volumePages).where(and(eq(volumePages.tenantId, tenantId), eq(volumePages.volumeId, volumeId))),
    db.delete(volumes).where(and(eq(volumes.tenantId, tenantId), eq(volumes.id, volumeId))),
  ] as unknown as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
}

// @version v0.12.0
