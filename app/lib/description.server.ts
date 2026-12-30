/**
 * Description CRUD and Workflow
 *
 * This module deals with the server-side reads and writes of an entry's
 * description: saving fields from the form (autosave), the check a
 * submission runs (`descriptionErrors`), loading an entry with its
 * volume and pages, listing a volume's entries for the editor's
 * navigation and the assignment table (with the doer and reviewer of
 * each entry's description task), and promoting a whole volume into
 * description, which sets only the entries not yet in description and
 * is refused, inside its batch, while any of its entries has an open
 * description task. Submitting, approving and sending back are moves of the
 * entry's description task (`./tasks/kinds/description.server.ts`).
 *
 * Additive-save contract: `saveDescription` writes only the
 * description columns whose keys are present in the incoming `fields`
 * object, and never nulls a column merely because its key was absent.
 * Explicit `null` in the input is still honoured so callers can clear
 * a field on purpose. Combined with the belt-and-braces client fix in
 * `app/routes/_auth.description.$projectId.$entryId.tsx`, this closes
 * the data-loss bug surfaced in the 2026-05-14 UAT session where a
 * single-field autosave was nulling every other description column on
 * the same entry. The regression contract is pinned by
 * `tests/description/autosave.test.ts` ("preserves omitted fields
 * across a partial save").
 *
 * The field registry (`DESCRIPTION_FIELD_KEYS` + `DescriptionFields`)
 * is shared with the client's `buildFieldsPayload` via the pure
 * `description-workflow` module, precisely because the two surfaces
 * once declared it separately and the title field, missing from both,
 * cycled the save-status pill while `entries.title` never changed on
 * disk. Regression tests in `tests/description/autosave.test.ts` pin
 * the behaviour from both angles: title persists, and the additive
 * contract still holds.
 *
 * Tenant scope is the CALLER'S responsibility, and the contract is
 * strict: every `entryId` and `volumeId` passed in must already have
 * been resolved through `requireDescriptionAccess`, `requireEntryAccess`
 * or an equivalent guard that takes the REQUEST tenant id. Nothing in
 * this module re-derives the tenant, so a raw client-supplied id
 * reaching one of these helpers is a cross-tenant write. The keystone
 * (`tests/db/cross-tenant-coverage.test.ts`) exempts this module on
 * exactly that basis and fails if the contract stops being stated
 * here.
 *
 * @version v0.12.0
 */

import { and, eq, isNull, sql } from "drizzle-orm";
import { composeBatchGuard, isBatchGuardError } from "./batch-guard.server";
import { currentTasksFor } from "./tasks/subject-task.server";
import { DESCRIPTION_KIND, OPEN_TASK_STATES } from "./tasks/types";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { z } from "zod/v4";
import { entries, volumes, volumePages } from "../db/schema";
import {
  DESCRIPTION_FIELD_KEYS,
  SUBMIT_REQUIRED_FIELDS,
  type DescriptionFields,
} from "./description-workflow";
import { lastPages } from "./pages/entry-ends";
import { outlineSql, type OutlineRow } from "./pages/entry-ends.server";
import { RESOURCE_TYPES_ES } from "./validation/enums";

// The field registry (keys + type) lives in the pure, client-safe
// description-workflow module so the route's payload builder and this
// writer share one declaration; re-exported here for server callers.
export { DESCRIPTION_FIELD_KEYS, type DescriptionFields };

// --- Validation schema for submit-for-review ---

// Messages are stable i18n tokens, not prose (CR-04): the render
// boundary (description-form.tsx) maps each token to a locale key.
// Each token is given for an empty string and for a column with no value.
const requiredText = (token: string) => z.string(token).min(1, token);
const submitSchema = z.object({
  title: requiredText("required_title"),
  resourceType: z.enum(RESOURCE_TYPES_ES, "required_resource_type"),
  dateExpression: requiredText("required_date_expression"),
  scopeContent: requiredText("required_scope"),
  language: requiredText("required_language"),
  extent: requiredText("required_extent"),
} satisfies Record<(typeof SUBMIT_REQUIRED_FIELDS)[number], z.ZodType>);

/** The fields `submitSchema` reads, as an entry row holds them. */
type DescribedFields = {
  title: string | null;
  translatedTitle: string | null;
  resourceType: string | null;
  dateExpression: string | null;
  scopeContent: string | null;
  language: string | null;
  extent: string | null;
};

/**
 * What the entry still lacks to count as described: one error per
 * missing required field, none when it is complete. The title may be
 * the original or the translated one.
 */
export function descriptionErrors(entry: DescribedFields): ValidationError[] {
  const result = submitSchema.safeParse({
    title: entry.title || entry.translatedTitle,
    resourceType: entry.resourceType,
    dateExpression: entry.dateExpression,
    scopeContent: entry.scopeContent,
    language: entry.language,
    extent: entry.extent,
  });
  if (result.success) return [];
  return result.error.issues.map((issue) => ({ field: String(issue.path[0]), message: issue.message }));
}

/**
 * The UPDATE an autosave makes, for a caller's batch: only the keys
 * present in `fields` (additive contract; an explicit `null` still
 * clears a column), with `updated_at` bumped. Null when `fields` has no
 * description key, so an empty save writes nothing.
 */
export function composeSaveDescription(
  db: DrizzleD1Database<any>,
  entryId: string,
  fields: DescriptionFields,
  now: number,
) {
  // `key in fields` distinguishes "absent" from "explicitly undefined" /
  // "explicitly null"; absent keys are skipped.
  const updateValues: Record<string, unknown> = {};
  for (const key of DESCRIPTION_FIELD_KEYS) {
    if (key in fields) {
      updateValues[key] = fields[key];
    }
  }
  if (Object.keys(updateValues).length === 0) return null;
  updateValues.updatedAt = now;
  return db.update(entries).set(updateValues).where(eq(entries.id, entryId));
}

/**
 * Save description fields on an entry (autosave), on its own.
 * Additive contract: only keys present in `fields` are written; an
 * empty payload is a no-op. Does NOT change description status.
 */
export async function saveDescription(
  db: DrizzleD1Database<any>,
  entryId: string,
  fields: DescriptionFields
): Promise<void> {
  const update = composeSaveDescription(db, entryId, fields, Date.now());
  if (update) await update;
}

export type ValidationError = {
  field: string;
  message: string;
};

/**
 * Load an entry with all description fields, its volume info, ordered
 * pages, and the last of them the entry reaches (`lastPage`).
 */
export async function loadDescriptionEntry(
  db: DrizzleD1Database<any>,
  entryId: string
) {
  const [entry] = await db
    .select()
    .from(entries)
    .where(eq(entries.id, entryId))
    .limit(1)
    .all();

  if (!entry) {
    throw new Response("Entry not found", { status: 404 });
  }

  const [volume] = await db
    .select()
    .from(volumes)
    .where(eq(volumes.id, entry.volumeId))
    .limit(1)
    .all();

  const pages = await db
    .select()
    .from(volumePages)
    .where(eq(volumePages.volumeId, entry.volumeId))
    .orderBy(volumePages.position)
    .all();

  // The last page the entry reaches, which most entries leave out of their row.
  const outline = await db.all<OutlineRow>(outlineSql(entry.tenantId, entry.volumeId));
  const lastPage = lastPages(outline, pages.length).get(entry.id) as number;

  return { entry, volume, pages, lastPage };
}

/**
 * Load all entries for a volume with their description status, for the
 * entry navigation in the description editor and the description
 * assignment table. `assignedDescriber` and
 * `assignedDescriptionReviewer` are the doer and reviewer of each
 * entry's description task (the open one, else the latest done one).
 */
export async function loadVolumeEntriesForDescription(
  db: DrizzleD1Database<any>,
  volumeId: string,
  tenantId: string,
) {
  const rows = await db
    .select({
      id: entries.id,
      position: entries.position,
      startPage: entries.startPage,
      title: entries.title,
      translatedTitle: entries.translatedTitle,
      descriptionStatus: entries.descriptionStatus,
    })
    .from(entries)
    .where(and(eq(entries.volumeId, volumeId), eq(entries.tenantId, tenantId)))
    .orderBy(entries.position)
    .all();
  const tasks = await currentTasksFor(db, tenantId, DESCRIPTION_KIND, "entry", rows.map((r) => r.id));
  return rows.map((r) => ({
    ...r,
    assignedDescriber: tasks.get(r.id)?.assigneeId ?? null,
    assignedDescriptionReviewer: tasks.get(r.id)?.reviewerId ?? null,
  }));
}

/**
 * Promote a volume's entries to the description phase: the entries not
 * yet in description (NULL) become not started ("unassigned"). Only
 * for an approved volume, and refused (409) while any entry of the
 * volume has an open description task.
 */
export async function promoteVolumeToDescription(
  db: DrizzleD1Database<any>,
  volumeId: string
): Promise<void> {
  const [volume] = await db
    .select({ status: volumes.status, tenantId: volumes.tenantId })
    .from(volumes)
    .where(eq(volumes.id, volumeId))
    .limit(1)
    .all();

  if (!volume) {
    throw new Response("Volume not found", { status: 404 });
  }

  if (volume.status !== "approved") {
    throw new Response(
      "Volume must be approved before promoting to description",
      { status: 400 }
    );
  }

  // One batch: a guard that no entry of the volume has an open
  // description task, asked when the batch runs, then the entries not
  // yet in description (NULL) set to not started. Entries already in
  // description, approved or promoted are left as they are.
  const OPEN = "volume_has_open_tasks";
  const openStates = sql.join(OPEN_TASK_STATES.map((st) => sql`${st}`), sql`, `);
  const now = Date.now();
  try {
    await db.batch([
      composeBatchGuard(
        db,
        sql`NOT EXISTS (SELECT 1 FROM tasks t WHERE t.tenant_id = ${volume.tenantId} AND t.kind = ${DESCRIPTION_KIND} AND t.subject_type = 'entry' AND t.state IN (${openStates})
          AND EXISTS (SELECT 1 FROM task_records r WHERE r.task_id = t.id AND r.record_type = 'volume' AND r.record_id = ${volumeId}))`,
        OPEN,
      ),
      db
        .update(entries)
        .set({ descriptionStatus: "unassigned", updatedAt: now })
        .where(and(eq(entries.volumeId, volumeId), isNull(entries.descriptionStatus))),
    ]);
  } catch (err) {
    if (isBatchGuardError(err, OPEN)) throw new Response(OPEN, { status: 409 });
    throw err;
  }
}

/**
 * Get description progress for a volume.
 * Returns count of entries per description status for progress bar.
 */
export async function getVolumeDescriptionProgress(
  db: DrizzleD1Database<any>,
  volumeId: string
): Promise<Record<string, number>> {
  const rows = await db
    .select({
      status: entries.descriptionStatus,
      count: sql<number>`count(*)`,
    })
    .from(entries)
    .where(eq(entries.volumeId, volumeId))
    .groupBy(entries.descriptionStatus)
    .all();

  const progress: Record<string, number> = {};
  for (const row of rows) {
    const status = row.status ?? "unassigned";
    progress[status] = row.count;
  }
  return progress;
}

// @version v0.12.0
