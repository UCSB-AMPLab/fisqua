/**
 * Tests — the capture stage of a volume
 *
 * This suite pins `captureStageOf`, the mapping from the capture
 * screens' state of a reference code to the capture stage, the
 * `failing` flag, and `readCaptureStages`, which reads each asked
 * description's reference code in its own workspace and asks the
 * screens' reader (`loadReferenceScreenStates`) for its state. A
 * registered delivery is in QC; a description with no delivery is at
 * `none`; a delivery of another workspace with the same code does not
 * count; a code whose only delivery was superseded reads as delivered;
 * and nothing is written.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as OTHER_T } from "../helpers/db";
import { insertRow, seedReceivedVolumes, type ReceivedVolumes } from "../helpers/media-pipeline";
import { seedRepository, seedDescription } from "../helpers/project-volumes";
import { recordingD1, isWrite } from "../helpers/recording-d1";
import { SCREEN_STATES, type ScreenState } from "../../app/lib/capture/screens";
import { captureFailing, captureStageOf, readCaptureStages, type CaptureStage } from "../../app/lib/capture/volume-stage.server";

const T0 = 1_800_000_000_000;
let seq = 0;

/** A delivery row as the registration writes it, by the file route. */
async function delivery(tenantId: string, ref: string, state: "received" | "registered" | "refused" | "superseded", volumeId: string | null) {
  seq += 1;
  await insertRow("capture_deliveries", {
    tenant_id: tenantId,
    id: crypto.randomUUID(),
    route: "file",
    scanner_id: null,
    reference_code: ref,
    pipeline_volume_id: volumeId,
    body_sha256: "a".repeat(64),
    state,
    problems: "[]",
    answer_status: state === "refused" ? 422 : 200,
    answer_body: state === "refused" ? JSON.stringify({ problems: [{ rule: "test", message: "Refused for a test" }] }) : "{}",
    records: state === "refused" ? null : "[]",
    openings: 4,
    rejected_records: 0,
    received_at: T0,
    superseded_by: state === "superseded" ? "later" : null,
    superseded_at: state === "superseded" ? T0 + 1 : null,
    seq,
    write_id: null,
  });
}

const EXPECTED: Record<ScreenState, CaptureStage> = {
  received: "delivered",
  preparing_review: "in_qc",
  in_capture_qc: "in_qc",
  review_failed: "in_qc",
  retakes_requested: "retakes_requested",
  approved: "qc_passed",
  processing: "qc_passed",
  pages_to_check: "qc_passed",
  process_again: "qc_passed",
  waiting_sample: "qc_passed",
  ready: "qc_passed",
  published: "qc_passed",
  failed: "qc_passed",
  refused: "refused",
  superseded: "delivered",
};

describe("captureStageOf", () => {
  it.each(SCREEN_STATES.map((s) => [s, EXPECTED[s]]))("captureStageOf(%s) is %s", (s, stage) => {
    expect(captureStageOf(s as ScreenState)).toBe(stage);
  });

  it("no screen state is none", () => {
    expect(captureStageOf(null)).toBe("none");
  });

  it("failing is true for refused, failed and review_failed only", () => {
    expect(SCREEN_STATES.filter((s) => captureFailing(s))).toEqual(["failed", "review_failed", "refused"]);
    expect(captureFailing(null)).toBe(false);
  });
});

describe("readCaptureStages", () => {
  let world: ReceivedVolumes;
  let bare: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    world = await seedReceivedVolumes({ count: 2 });
    bare = await seedDescription({ repositoryId: await seedRepository(), referenceCode: "CO-VA-NO-DELIVERY" });
  });

  it("a description whose registered delivery is in QC is in_qc", async () => {
    const [v] = world.volumes;
    await delivery(T, v.referenceCode, "registered", v.id);
    expect((await readCaptureStages(drizzle(env.DB), T, [v.descriptionId], T0)).get(v.descriptionId)).toEqual({
      stage: "in_qc",
      screenState: "in_capture_qc",
      receivedAt: T0,
      failing: false,
    });
  });

  it("a refused delivery is refused and failing", async () => {
    const [v] = world.volumes;
    await delivery(T, v.referenceCode, "refused", null);
    expect((await readCaptureStages(drizzle(env.DB), T, [v.descriptionId], T0)).get(v.descriptionId)).toMatchObject({ stage: "refused", failing: true });
  });

  it("a code whose only delivery was superseded reads as delivered", async () => {
    const [v] = world.volumes;
    await delivery(T, v.referenceCode, "superseded", v.id);
    expect((await readCaptureStages(drizzle(env.DB), T, [v.descriptionId], T0)).get(v.descriptionId)).toMatchObject({
      stage: "delivered",
      screenState: "superseded",
      failing: false,
    });
  });

  it("a description with no delivery is none", async () => {
    expect((await readCaptureStages(drizzle(env.DB), T, [bare], T0)).get(bare)).toEqual({
      stage: "none",
      screenState: null,
      receivedAt: null,
      failing: false,
    });
  });

  it("reads the description's code in its own workspace only", async () => {
    const [, v] = world.volumes;
    // A delivery with the code, in another workspace.
    await delivery(OTHER_T, v.referenceCode, "received", null);
    const m = await readCaptureStages(drizzle(env.DB), T, [v.descriptionId], T0);
    expect(m.get(v.descriptionId)?.stage).toBe("none");
    expect((await readCaptureStages(drizzle(env.DB), OTHER_T, [v.descriptionId], T0)).has(v.descriptionId)).toBe(false);
  });

  it("writes nothing", async () => {
    const [v] = world.volumes;
    await delivery(T, v.referenceCode, "registered", v.id);
    const recorded = recordingD1();
    await readCaptureStages(drizzle(recorded.db), T, [v.descriptionId, bare], T0);
    expect(recorded.statements.length).toBeGreaterThan(0);
    expect(recorded.statements.filter((s) => isWrite(s.sql))).toEqual([]);
  });
});

// @version v0.12.0
