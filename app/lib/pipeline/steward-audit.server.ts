/**
 * Media Pipeline — Audit Rows for What Stewards Do
 *
 * This module deals with the `audit_log` row each steward action of the
 * processing screens writes: settings saved, a sample changed or passed,
 * volumes processed, restricted or published, a page check finished. The
 * row goes in the batch of the write it records, after it, and only
 * where that write landed (`landed`).
 *
 * The action is `edit_on_behalf`: the lead workspace's steward acts on a
 * member workspace, which is the target tenant. `target_object_kind`
 * says what was acted on (`pipeline_settings`, `pipeline_sample`,
 * `pipeline_volume`) and `details.step` what was done. The action column
 * takes a fixed list of values, so a value of its own would mean
 * rebuilding the table.
 *
 * @version v0.12.0
 */
import { sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { rawBatchItem } from "./callback.server";

export type StewardObjectKind = "pipeline_settings" | "pipeline_sample" | "pipeline_volume";

export interface StewardAudit {
  id: string;
  /** The workspace acted on. */
  tenantId: string;
  /** The person, with their home workspace. */
  user: { id: string; email: string; tenantId: string };
  kind: StewardObjectKind;
  objectId: string;
  step: string;
  details?: Record<string, unknown>;
  now: number;
  /** Whether the recorded write landed; the row is always written without it. */
  landed?: SQL;
}

/** The audit row, for the batch of the write it records. */
export function stewardAuditStatement(db: DrizzleD1Database<any>, a: StewardAudit): BatchItem<"sqlite"> {
  return rawBatchItem(
    db,
    sql`INSERT INTO audit_log (id, created_at, actor_user_id, actor_user_id_text, actor_tenant_id, action,
        target_tenant_id, target_object_kind, target_object_id, impersonation_session_id, details)
      SELECT ${a.id}, ${a.now}, ${a.user.id}, ${a.user.email}, ${a.user.tenantId}, 'edit_on_behalf',
        ${a.tenantId}, ${a.kind}, ${a.objectId}, NULL, ${JSON.stringify({ step: a.step, ...a.details })}
      WHERE ${a.landed ?? sql`1`}`,
  );
}

// @version v0.12.0
