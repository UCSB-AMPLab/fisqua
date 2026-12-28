/**
 * Capture QC — Who a Volume's Review Belongs To
 *
 * This module deals with the people a volume's capture QC review
 * admits. Reviews are tasks (`capture.qc`); `capture_qc_reviewers` is
 * read by nothing. A volume's review is the open task (backlog,
 * assigned, in progress, in review or sent back) on its current delivery
 * (the one `registered`). Its people are the task's doer (`assignee_id`)
 * and its named reviewer (`reviewer_id`); a review done or withdrawn
 * admits nobody. Every
 * place that admitted a volume's assigned reviewer (the viewer, the
 * review tiles, the decisions route, the queue, Retakes, the capture
 * section of the sidebar, the volunteer and reader classification, the
 * users area) admits these people instead, and nobody else: a person a
 * later delivery's review does not name loses the volume, as a reviewer
 * reassigned did.
 *
 *   - `qcPersonOfDeliverySql` is that test for one delivery given as an
 *     SQL expression, so a read of the delivery answers it in the same
 *     query; `qcPersonOfVolumeSql` is the same test on the volume's
 *     current delivery, for a volume given as an SQL expression, so a
 *     list can apply it row by row.
 *   - `qcPersonHeldSql` adds that they still reach the workspace, for a
 *     write and for the previews.
 *   - `pageCheckPersonSql` is whether the person has, or had, the task of
 *     one page check, or is named as its reviewer, which gives them that
 *     check and the previews of the delivery it covered.
 *   - `isQcPersonOf` asks it for one volume.
 *   - `isQcPersonInTenant` asks whether the person is one of the people
 *     of any volume's review in the tenant.
 *   - `readQcDoers` reads, for many volumes at once, the doer of each
 *     volume's review, by name as the queue shows people.
 *   - `readQcVolumesOf` lists the volumes whose review names a person.
 *   - `countQcVolumesInTenant` counts, per person, the volumes whose review
 *     names them, for the users area.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { sql, type SQL } from "drizzle-orm";
import type { Tenant, User } from "../../context";
import { accessHeldSql } from "../privilege-guards.server";
import { CAPTURE_QC_KIND, HELD_TASK_STATES, OPEN_TASK_STATES, PAGE_CHECK_KIND } from "../tasks/types";

/** The open states of a review (`OPEN_TASK_STATES`), as an SQL list. */
const OPEN = sql.join(OPEN_TASK_STATES.map((s) => sql`${s}`), sql`, `);

/** The task of the volume's review, as a correlated subquery's joins: tasks `qk`, deliveries `qd`. */
const REVIEW_JOIN = sql`FROM tasks qk JOIN capture_deliveries qd ON qd.tenant_id = qk.tenant_id AND qd.id = qk.subject_id
  WHERE qk.kind = ${CAPTURE_QC_KIND} AND qk.subject_type = 'delivery' AND qk.state IN (${OPEN}) AND qd.state = 'registered'`;

/** The user is the doer or named reviewer of the open review of the delivery `deliveryId` (an SQL expression). */
export function qcPersonOfDeliverySql(tenantId: string, deliveryId: SQL, userId: string): SQL {
  return sql`EXISTS (SELECT 1 FROM tasks pk WHERE pk.tenant_id = ${tenantId} AND pk.kind = ${CAPTURE_QC_KIND}
    AND pk.subject_type = 'delivery' AND pk.subject_id = ${deliveryId} AND pk.state IN (${OPEN})
    AND (pk.assignee_id = ${userId} OR pk.reviewer_id = ${userId}))`;
}

/** The user is a person of the review of the volume `volumeId` (an SQL expression) in the tenant (module header). */
export function qcPersonOfVolumeSql(tenantId: string | SQL, volumeId: SQL, userId: string): SQL {
  return sql`EXISTS (SELECT 1 ${REVIEW_JOIN} AND qk.tenant_id = ${tenantId} AND qd.pipeline_volume_id = ${volumeId}
    AND (qk.assignee_id = ${userId} OR qk.reviewer_id = ${userId}))`;
}

/**
 * What a write or a token asks again of a person of the volume's review:
 * that they still are, and that they still reach the workspace with the
 * standing they have now. With none in effect it is never true.
 */
export function qcPersonHeldSql(tenant: Tenant, volumeId: string, user: User): SQL {
  return sql`(${qcPersonOfVolumeSql(tenant.id, sql`${volumeId}`, user.id)} AND ${accessHeldSql(tenant, { userId: user.id, asRequester: true, standing: user.standing ?? "volunteer" })})`;
}

/** The user has, finished, or is named to review, the task of the page check `checkId` (an SQL expression). */
export function pageCheckPersonSql(tenantId: string, checkId: SQL, userId: string): SQL {
  return sql`EXISTS (SELECT 1 FROM tasks ck WHERE ck.tenant_id = ${tenantId} AND ck.kind = ${PAGE_CHECK_KIND} AND ck.subject_type = 'page_check'
    AND ck.subject_id = ${checkId} AND ck.state <> 'withdrawn' AND (ck.assignee_id = ${userId} OR ck.reviewer_id = ${userId}))`;
}

export async function isQcPersonOf(db: DrizzleD1Database<any>, tenantId: string, volumeId: string, userId: string): Promise<boolean> {
  const row = await db.get<{ ok: number }>(sql`SELECT ${qcPersonOfVolumeSql(tenantId, sql`${volumeId}`, userId)} AS ok`);
  return Number(row?.ok ?? 0) === 1;
}

export async function isQcPersonInTenant(db: DrizzleD1Database<any>, tenantId: string, userId: string): Promise<boolean> {
  const row = await db.get<{ ok: number }>(
    sql`SELECT EXISTS (SELECT 1 ${REVIEW_JOIN} AND qk.tenant_id = ${tenantId} AND (qk.assignee_id = ${userId} OR qk.reviewer_id = ${userId})) AS ok`,
  );
  return Number(row?.ok ?? 0) === 1;
}

/** The doer of each volume's review in the tenant (or of the one volume given), by volume id. */
export async function readQcDoers(
  db: DrizzleD1Database<any>,
  tenantId: string,
  volumeId?: string,
): Promise<Map<string, { id: string; name: string | null; email: string }>> {
  const rows = await db.all<{ volume_id: string; id: string; name: string | null; email: string }>(
    sql`SELECT qd.pipeline_volume_id AS volume_id, u.id, u.name, u.email
      FROM tasks qk
      JOIN capture_deliveries qd ON qd.tenant_id = qk.tenant_id AND qd.id = qk.subject_id
      JOIN users u ON u.id = qk.assignee_id
      WHERE qk.kind = ${CAPTURE_QC_KIND} AND qk.subject_type = 'delivery' AND qk.state IN (${OPEN}) AND qd.state = 'registered'
        AND qk.tenant_id = ${tenantId}
        ${volumeId === undefined ? sql`` : sql`AND qd.pipeline_volume_id = ${volumeId}`}
        AND qk.created_at = (SELECT MAX(q2.created_at) FROM tasks q2 WHERE q2.tenant_id = qk.tenant_id AND q2.kind = qk.kind
          AND q2.subject_type = 'delivery' AND q2.subject_id = qk.subject_id AND q2.state IN (${OPEN}))`,
  );
  return new Map(rows.map((r) => [r.volume_id, { id: r.id, name: r.name, email: r.email }]));
}

/** The tenant's volumes whose review names the person, by reference code; at most `limit` when given. */
export async function readQcVolumesOf(
  db: DrizzleD1Database<any>,
  tenantId: string,
  userId: string,
  limit?: number,
): Promise<Array<{ volumeId: string; referenceCode: string }>> {
  return db.all<{ volumeId: string; referenceCode: string }>(
    sql`SELECT DISTINCT qd.pipeline_volume_id AS volumeId, v.reference_code AS referenceCode
      FROM tasks qk
      JOIN capture_deliveries qd ON qd.tenant_id = qk.tenant_id AND qd.id = qk.subject_id
      JOIN pipeline_volumes v ON v.tenant_id = qd.tenant_id AND v.id = qd.pipeline_volume_id
      WHERE qk.kind = ${CAPTURE_QC_KIND} AND qk.subject_type = 'delivery' AND qk.state IN (${OPEN}) AND qd.state = 'registered'
        AND qk.tenant_id = ${tenantId} AND (qk.assignee_id = ${userId} OR qk.reviewer_id = ${userId})
      ORDER BY v.reference_code ${limit === undefined ? sql`` : sql`LIMIT ${limit}`}`,
  );
}

/**
 * The tenant's volumes whose current delivery has a review someone holds
 * (assigned, in progress, sent back, or in review awaiting its named
 * reviewer), by volume id.
 */
export async function readVolumesUnderReview(db: DrizzleD1Database<any>, tenantId: string): Promise<Set<string>> {
  const rows = await db.all<{ volume_id: string }>(
    sql`SELECT DISTINCT qd.pipeline_volume_id AS volume_id
      FROM tasks qk JOIN capture_deliveries qd ON qd.tenant_id = qk.tenant_id AND qd.id = qk.subject_id
      WHERE qk.tenant_id = ${tenantId} AND qk.kind = ${CAPTURE_QC_KIND} AND qk.subject_type = 'delivery'
        AND qk.state IN (${sql.join([...HELD_TASK_STATES, "in_review"].map((s) => sql`${s}`), sql`, `)})
        AND qd.state = 'registered' AND qd.pipeline_volume_id IS NOT NULL`,
  );
  return new Set(rows.map((r) => r.volume_id));
}

/** Per person, how many of the tenant's volumes' reviews name them. */
export async function countQcVolumesInTenant(db: DrizzleD1Database<any>, tenantId: string): Promise<Map<string, number>> {
  const rows = await db.all<{ user_id: string; n: number }>(
    sql`SELECT p.user_id, COUNT(DISTINCT p.volume_id) AS n FROM (
        SELECT qk.assignee_id AS user_id, qd.pipeline_volume_id AS volume_id
        FROM tasks qk JOIN capture_deliveries qd ON qd.tenant_id = qk.tenant_id AND qd.id = qk.subject_id
        WHERE qk.tenant_id = ${tenantId} AND qk.kind = ${CAPTURE_QC_KIND} AND qk.subject_type = 'delivery'
          AND qk.state IN (${OPEN}) AND qd.state = 'registered' AND qk.assignee_id IS NOT NULL
        UNION
        SELECT qk.reviewer_id, qd.pipeline_volume_id
        FROM tasks qk JOIN capture_deliveries qd ON qd.tenant_id = qk.tenant_id AND qd.id = qk.subject_id
        WHERE qk.tenant_id = ${tenantId} AND qk.kind = ${CAPTURE_QC_KIND} AND qk.subject_type = 'delivery'
          AND qk.state IN (${OPEN}) AND qd.state = 'registered' AND qk.reviewer_id IS NOT NULL
      ) p GROUP BY p.user_id`,
  );
  return new Map(rows.map((r) => [r.user_id, Number(r.n)]));
}

// @version v0.12.0
