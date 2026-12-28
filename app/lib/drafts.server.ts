/**
 * Drafts Server Helpers
 *
 * This module deals with the autosave side of the description, entity,
 * place, and repository admin pages. Every record type stores its
 * in-progress form state as a JSON blob in the `drafts` table so a
 * cataloguer's unsaved edits survive a page reload, a session timeout,
 * or a switch to another machine. A draft belongs to one person: they
 * are kept by `(tenant_id, record_id, record_type, user_id)` (migration
 * 0172), so two people who edit one record each have their own, and a
 * page names the latest of the others' (`getConflictDraft`). A save
 * deletes the draft of whoever saves, in its own batch, unless a tab
 * opened later wrote it (`composeDraftDelete`).
 *
 * Every helper takes the request-boundary session tenant
 * (`context.get(tenantContext).id`) and carries it as a predicate. The
 * draft's tenant cannot be inherited from the record: descriptions and
 * repositories are tenant-scoped but entities and places are
 * federation-SHARED (migrations 0045-0048), so two tenants of one
 * federation may hold independent drafts on the SAME (record_id,
 * record_type), and an unscoped lookup, conflict check, or delete would
 * read, report, or destroy another tenant's in-progress edits.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, desc, eq, isNull, lte, ne, or, type SQL } from "drizzle-orm";
import { drafts } from "../db/schema";

/** When the form of a request was opened, as `useAutosaveDraft` sends it with a draft and with a save; null when it is not given. */
export function formOpenedAtOf(formData: FormData): number | null {
  const at = Number(formData.get("_openedAt"));
  return Number.isSafeInteger(at) && at > 0 ? at : null;
}

/**
 * Saves the person's own draft of a record, in place of the one they had,
 * unless a form opened later wrote that one; false when it was not saved.
 */
export async function saveDraft(
  db: DrizzleD1Database,
  tenantId: string,
  recordId: string,
  recordType: string,
  userId: string,
  snapshot: string,
  formOpenedAt: number | null = null
): Promise<boolean> {
  const updatedAt = Date.now();
  const saved = await db
    .insert(drafts)
    .values({ id: crypto.randomUUID(), tenantId, recordId, recordType, userId, snapshot, updatedAt, formOpenedAt })
    .onConflictDoUpdate({
      target: [drafts.tenantId, drafts.recordId, drafts.recordType, drafts.userId],
      set: { snapshot, updatedAt, formOpenedAt },
      setWhere: formOpenedAt === null ? undefined : or(isNull(drafts.formOpenedAt), lte(drafts.formOpenedAt, formOpenedAt)),
    })
    .returning({ id: drafts.id });
  return saved.length === 1;
}

/** The person's own draft of a record in the workspace, or null when they have none. */
export async function getDraft(
  db: DrizzleD1Database,
  tenantId: string,
  recordId: string,
  recordType: string,
  userId: string
): Promise<{
  id: string;
  userId: string;
  snapshot: string;
  updatedAt: number;
} | null> {
  return (
    (await db
      .select({
        id: drafts.id,
        userId: drafts.userId,
        snapshot: drafts.snapshot,
        updatedAt: drafts.updatedAt,
      })
      .from(drafts)
      .where(
        and(
          eq(drafts.tenantId, tenantId),
          eq(drafts.recordId, recordId),
          eq(drafts.recordType, recordType),
          eq(drafts.userId, userId),
        ),
      )
      .get()) ?? null
  );
}

/**
 * Check if another user IN THE SAME TENANT has an active draft on the
 * record, and return the latest. Returns null if no conflict (no draft,
 * or only the current user's draft). Cross-tenant drafts on a shared
 * record are not conflicts -- each tenant edits its own snapshot.
 */
export async function getConflictDraft(
  db: DrizzleD1Database,
  tenantId: string,
  recordId: string,
  recordType: string,
  currentUserId: string
): Promise<{ userId: string; updatedAt: number } | null> {
  return (
    (await db
      .select({ userId: drafts.userId, updatedAt: drafts.updatedAt })
      .from(drafts)
      .where(
        and(
          eq(drafts.tenantId, tenantId),
          eq(drafts.recordId, recordId),
          eq(drafts.recordType, recordType),
          ne(drafts.userId, currentUserId)
        )
      )
      .orderBy(desc(drafts.updatedAt))
      .limit(1)
      .get()) ?? null
  );
}

/**
 * The deletion of the person's own draft, for the batch of the save that
 * supersedes it. `when` is the save's own condition, so the statement
 * goes before the write that makes it false, and a save that writes
 * nothing leaves the draft. `upTo` is when the save was received: a
 * draft written after it (from another tab) is newer than what is saved,
 * and stays. So does one written by a form opened after the form being
 * saved (`formOpenedAt`): it holds edits of the later tab. A draft of an
 * earlier form, or of one not known, is deleted.
 */
export function composeDraftDelete(
  db: DrizzleD1Database<any>,
  draft: { tenantId: string; recordId: string; recordType: string; userId: string; upTo: number; formOpenedAt?: number | null; when: SQL },
) {
  return db
    .delete(drafts)
    .where(
      and(
        eq(drafts.tenantId, draft.tenantId),
        eq(drafts.recordId, draft.recordId),
        eq(drafts.recordType, draft.recordType),
        eq(drafts.userId, draft.userId),
        lte(drafts.updatedAt, draft.upTo),
        draft.formOpenedAt ? or(isNull(drafts.formOpenedAt), lte(drafts.formOpenedAt, draft.formOpenedAt)) : undefined,
        draft.when,
      ),
    );
}

// @version v0.12.0
