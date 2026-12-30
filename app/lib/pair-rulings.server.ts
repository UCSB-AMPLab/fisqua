/**
 * Pair rulings — the pairs people have answered
 *
 * This module deals with the answer "keep both" to a possible duplicate,
 * and with the pairs an answer keeps off the Duplicates list.
 *
 *   - `composeKeepBoth` gives the statements a task's "keep both" applies.
 *   - `ruledPairKeys` reads the pairs that closed tasks have kept apart
 *     or merged (`ruledPairsSql`), in every workspace of the federation. With the `separate` and
 *     `split` operations of the authority ledger (`getSeparatePairs`),
 *     they are the pairs the list and its count leave out. A task that
 *     moved from the queue of pending decisions may have no operation of
 *     its own, so both are read.
 *
 * A merged pair stays among the stored candidates until the scheduled
 * recheck runs, so it is left out by its task meanwhile.
 *
 * @version v0.12.0
 */
import { sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { Tenant } from "../context";
import { entities, places } from "../db/schema";
import { pairKey } from "./authority-duplicates.server";
import { logAuthorityOperation } from "./authority-operations.server";
import type { AuthorityRecordType } from "./authority-ownership.server";
import { composeProgramWithdrawWhere } from "./tasks/program-withdraw";

/** The kind of a possible duplicate's task (`./tasks/kinds/duplicate.server.ts`, which imports this module). */
const DUPLICATE_PAIR_KIND = "authorities.duplicate-pair";
const pairSubjectType = (recordType: AuthorityRecordType) => (recordType === "place" ? "place-pair" : "entity-pair");

/** The note on a pair task withdrawn because another task ruled the pair "keep both". */
export const KEPT_BOTH_ELSEWHERE_NOTE = "Ruled keep both elsewhere";

/**
 * The "keep both" a task applies: the `separate` ledger row that takes
 * the pair off the duplicates list, naming the task in its detail, and
 * a guard that both records are still unmerged. The task is the record
 * of the ruling. The pair's other open tasks in the federation are
 * withdrawn in the same batch ("Ruled keep both elsewhere"), so none of
 * them can rule the pair again. The caller runs the gate and reads the
 * records first; a failed batch is answered by `diagnose`.
 */
export function composeKeepBoth(
  db: DrizzleD1Database<any>,
  input: {
    tenant: Tenant;
    recordType: AuthorityRecordType;
    idA: string;
    idB: string;
    reason: string | null;
    userId: string;
    taskId: string;
    now: number;
  },
): { items: BatchItem<"sqlite">[]; diagnose(err: unknown): Promise<"changed" | null> } {
  const { tenant, recordType, idA, idB } = input;
  const table = recordType === "place" ? places : entities;
  const asRead = sql`(SELECT count(*) FROM ${table} WHERE ${table.id} IN (${idA}, ${idB}) AND ${table.mergedInto} IS NULL) = 2`;
  return {
    items: [
      db.select({ keepBoth: sql<number>`CASE WHEN ${asRead} THEN 1 ELSE json('the pair changed since it was read') END` }).from(sql`(SELECT 1)`),
      logAuthorityOperation(db, {
        federationId: tenant.federationId,
        recordType,
        operation: "separate",
        sourceId: idA,
        targetId: idB,
        userId: input.userId,
        detail: { reason: input.reason, taskId: input.taskId },
        now: input.now,
      }),
      // The pair's other open tasks, in any workspace of the federation, have their answer.
      ...composeProgramWithdrawWhere(db, {
        which: sql`tasks.kind = ${DUPLICATE_PAIR_KIND} AND tasks.subject_type = ${pairSubjectType(recordType)}
          AND tasks.subject_id = ${pairKey(idA, idB)} AND tasks.id <> ${input.taskId}
          AND tasks.tenant_id IN (SELECT id FROM tenants WHERE federation_id = ${tenant.federationId})`,
        note: KEPT_BOTH_ELSEWHERE_NOTE,
        actorLabel: "Fisqua",
        now: input.now,
      }),
    ],
    async diagnose() {
      const row = await db.select({ ok: sql<number>`CASE WHEN ${asRead} THEN 1 ELSE 0 END` }).from(sql`(SELECT 1)`).get();
      return row?.ok === 1 ? null : "changed";
    },
  };
}

/** The pairs that closed tasks of the federation kept apart or merged, as rows of `key` (`pairKey`), each once. */
export const ruledPairsSql = (federationId: string, recordType: AuthorityRecordType): SQL => sql`
    SELECT DISTINCT subject_id AS key FROM tasks
    WHERE subject_type = ${pairSubjectType(recordType)} AND kind = ${DUPLICATE_PAIR_KIND} AND state = 'done'
      AND json_extract(result, '$.answer') IN ('apart', 'merge')
      AND tenant_id IN (SELECT id FROM tenants WHERE federation_id = ${federationId})`;

/** The same pairs as a set. */
export async function ruledPairKeys(db: DrizzleD1Database<any>, tenant: Pick<Tenant, "federationId">, recordType: AuthorityRecordType): Promise<Set<string>> {
  const rows = await db.all<{ key: string }>(ruledPairsSql(tenant.federationId, recordType));
  return new Set(rows.map((r) => r.key));
}

// @version v0.12.0
