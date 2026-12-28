/**
 * Tests — merging a pair, and keeping one apart, without a task
 *
 * This module sends the statements a possible duplicate's task applies,
 * for the suites that test what those statements write rather than the
 * task. `mergePair` composes the merge (`composePairMerge`) with a
 * person's gate and sends it alone, answering a failed batch as a 409
 * with the reason `diagnose` gives. `keepPairApart` does the same with
 * "keep both" (`composeKeepBoth`), for a pair of ids of a task that may
 * not exist.
 *
 * @version v0.12.0
 */
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { Tenant, User } from "../../app/context";
import type { AuthorityRecordType } from "../../app/lib/authority-ownership.server";
import type { MergeEvidenceInput } from "../../app/lib/merge-evidence.server";
import { composePairMerge, userGate } from "../../app/lib/pair-merge.server";
import { composeKeepBoth } from "../../app/lib/pair-rulings.server";

export async function mergePair(
  db: DrizzleD1Database<any>,
  user: User,
  tenant: Tenant,
  recordType: AuthorityRecordType,
  survivorId: string,
  loserId: string,
  reason: string | null,
  now: number = Date.now(),
  timeZone?: string,
  evidence?: MergeEvidenceInput,
): Promise<{ movedLinks: number; droppedLinks: number }> {
  const merge = await composePairMerge(db, { tenant, gate: userGate(user), recordType, survivorId, loserId, reason, evidence, now, timeZone });
  try {
    await db.batch(merge.items as any);
  } catch (err) {
    const conflict = await merge.diagnose(err);
    if (conflict === "evidence_stale") throw new Response("evidence_stale", { status: 409 });
    if (conflict === "changed") throw new Response("Changed since read", { status: 409 });
    throw err;
  }
  return { movedLinks: merge.movedLinks, droppedLinks: merge.droppedLinks };
}

export async function keepPairApart(
  db: DrizzleD1Database<any>,
  user: User,
  tenant: Tenant,
  recordType: AuthorityRecordType,
  idA: string,
  idB: string,
  reason: string | null,
  now: number = Date.now(),
): Promise<void> {
  await db.batch(composeKeepBoth(db, { tenant, recordType, idA, idB, reason, userId: user.id, taskId: "task-of-no-row", now }).items as any);
}

// @version v0.12.0
