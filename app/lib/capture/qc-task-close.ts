/**
 * Capture QC — Closing the Review of a Replaced Delivery
 *
 * This module deals with the statements the registration batch
 * (`buildRegistrationStatements` in `link.server.ts`) carries to
 * withdraw the unfinished capture QC review (`capture.qc`) of the
 * delivery a new one supersedes, whichever route the new one came by.
 * They pick the older delivery by `superseded_by`, so they act only
 * where the batch's supersede landed, and withdraw its review in any
 * open state, in review included, under the label "Fisqua (bot)" with
 * the note `REPLACED_DELIVERY_NOTE`, and delete that delivery's drafts
 * and its unsent missing-opening requests; requests already sent stay,
 * as the unit read them.
 * The new delivery's review is filed
 * once the batch has committed (`qc-tasks.server.ts`). The module
 * imports only the schema, the task states, the withdrawal composer and
 * the raw batch statement the carry-forward uses too, so the registration command, which renders the batch as SQL text, may
 * load it.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { sql } from "drizzle-orm";
import { BOT_LABEL } from "../../db/schema";
import { composeProgramWithdrawWhere } from "../tasks/program-withdraw";
import { rawBatchItem } from "../pipeline/callback.server";
import { CAPTURE_QC_KIND } from "../tasks/types";

/** The note on a review withdrawn because a newer delivery replaced its delivery. */
export const REPLACED_DELIVERY_NOTE = "A newer delivery replaced this one";

/** The statements that withdraw the open review of the delivery `deliveryId` supersedes (module header). */
export function composeCloseReplacedReview(
  db: DrizzleD1Database<any>,
  input: { tenantId: string; deliveryId: string; now: number },
): BatchItem<"sqlite">[] {
  const replaced = sql`SELECT o.id FROM capture_deliveries o WHERE o.tenant_id = ${input.tenantId}
        AND o.superseded_by = ${input.deliveryId} AND o.state = 'superseded'`;
  return [
    ...composeProgramWithdraw(db, input, replaced),
    rawBatchItem(db, sql`DELETE FROM capture_qc_drafts WHERE tenant_id = ${input.tenantId} AND delivery_id IN (${replaced})`),
    rawBatchItem(
      db,
      sql`DELETE FROM capture_qc_requests WHERE tenant_id = ${input.tenantId} AND delivery_id IN (${replaced}) AND sent_at IS NULL`,
    ),
  ];
}

function composeProgramWithdraw(
  db: DrizzleD1Database<any>,
  input: { tenantId: string; deliveryId: string; now: number },
  replaced: ReturnType<typeof sql>,
): BatchItem<"sqlite">[] {
  return composeProgramWithdrawWhere(db, {
    which: sql`tasks.tenant_id = ${input.tenantId} AND tasks.kind = ${CAPTURE_QC_KIND} AND tasks.subject_type = 'delivery'
      AND tasks.subject_id IN (${replaced})`,
    note: REPLACED_DELIVERY_NOTE,
    actorLabel: BOT_LABEL,
    now: input.now,
  });
}

// @version v0.12.0
