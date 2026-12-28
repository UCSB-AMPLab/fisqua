/**
 * Capture Stage of a Volume
 *
 * This module deals with the capture module's answer to "what stage is
 * this volume at", for a list of volume descriptions (`../volume-stage.ts`
 * gives the contract). Capture keys its rows on the reference code a
 * delivery names, so the read takes each asked description's reference
 * code in its own workspace and asks the capture screens' own reader,
 * `loadReferenceScreenStates`, which derives each code's state from its
 * deliveries, pipeline volume, run, decision set and review run. It
 * writes nothing in capture and reads nothing the screens do not.
 *
 * `captureStageOf` maps a screen state to the stage: no handover is
 * `none`; `received` is `delivered`; preparing the review images, in
 * capture QC, and a failed tiling for capture QC (`review_failed`, so QC
 * has not happened) are `in_qc`; `retakes_requested` stays itself;
 * approved, every state of processing and of the page check, published,
 * and a pipeline failure after approval
 * (`failed`) are `qc_passed`; `refused` stays itself. A delivery a retake
 * superseded is not what the screens report while the retake holds the
 * code; when a superseded delivery is all a code has, it reads as
 * `delivered`.
 *
 * `captureFailing` is true for the three states the screens mark with a
 * problem: `refused`, `failed` and `review_failed`.
 *
 * A volume digitized before capture QC existed has no delivery, so its
 * capture stage is `none`; its media pipeline stage says where it is.
 *
 * @version v0.12.0
 */
import { and, eq, inArray } from "drizzle-orm";
import { descriptions } from "../../db/schema";
import type { ScreenState } from "./screens";
import { loadReferenceScreenStates } from "./screens.server";
import { chunked, type StageRead } from "../volume-stage";

export type CaptureStage = "none" | "delivered" | "in_qc" | "retakes_requested" | "qc_passed" | "refused";

export interface CaptureStageRead {
  stage: CaptureStage;
  screenState: ScreenState | null;
  receivedAt: number | null;
  failing: boolean;
}

/** The capture stage of a reference code in screen state `state`; null is no handover. */
export function captureStageOf(state: ScreenState | null): CaptureStage {
  switch (state) {
    case null:
      return "none";
    case "received":
    case "superseded":
      return "delivered";
    case "preparing_review":
    case "in_capture_qc":
    case "review_failed":
      return "in_qc";
    case "retakes_requested":
      return "retakes_requested";
    case "approved":
    case "processing":
    case "pages_to_check":
    case "process_again":
    case "waiting_sample":
    case "ready":
    case "published":
    case "failed":
      return "qc_passed";
    case "refused":
      return "refused";
  }
}

/** Whether the screens mark `state` with a problem. */
export function captureFailing(state: ScreenState | null): boolean {
  return state === "refused" || state === "failed" || state === "review_failed";
}

export const readCaptureStages: StageRead<CaptureStageRead> = async (db, tenantId, descriptionIds, now) => {
  const out = new Map<string, CaptureStageRead>();
  for (const ids of chunked(descriptionIds)) {
    const rows = await db
      .select({ id: descriptions.id, referenceCode: descriptions.referenceCode })
      .from(descriptions)
      .where(and(eq(descriptions.tenantId, tenantId), inArray(descriptions.id, ids)))
      .all();
    if (rows.length === 0) continue;
    const states = await loadReferenceScreenStates(db, tenantId, rows.map((r) => r.referenceCode), now);
    for (const r of rows) {
      const found = states.get(r.referenceCode) ?? null;
      const screenState = found?.state ?? null;
      out.set(r.id, {
        stage: captureStageOf(screenState),
        screenState,
        receivedAt: found?.receivedAt ?? null,
        failing: captureFailing(screenState),
      });
    }
  }
  return out;
};

// @version v0.12.0
