/**
 * Tests — the media pipeline stage of a volume
 *
 * This suite pins `pipelineStageOf`, the mapping from a pipeline
 * volume's state to the media pipeline stage, and `readPipelineStages`,
 * which reads the pipeline volume anchored to each asked description
 * (`pipeline_volumes.description_id`) in the workspace, with its
 * restriction and open review count, and says whether the volume's
 * latest run failed (`failing`), as the capture screens read that run.
 * A pipeline volume of another workspace is not read, and nothing is
 * written.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as OTHER_T } from "../helpers/db";
import { insertRow, seedReceivedVolumes, type ReceivedVolume, type ReceivedVolumes } from "../helpers/media-pipeline";
import { seedRepository, seedDescription } from "../helpers/project-volumes";
import { recordingD1, isWrite } from "../helpers/recording-d1";
import { pipelineStageOf, readPipelineStages } from "../../app/lib/pipeline/volume-stage.server";
import type { PipelineVolumeState } from "../../app/lib/validation/enums";

const T0 = 1_800_000_000_000;

/** A closed run on `volume` whose job for it ended with `status`. */
async function run(world: ReceivedVolumes, volume: ReceivedVolume, status: "aborted" | "published") {
  const runId = crypto.randomUUID();
  await insertRow("pipeline_runs", {
    id: runId,
    tenant_id: T,
    user_id: world.userId,
    kind: "volume_run",
    purpose: "sample",
    status: status === "aborted" ? "error" : "complete",
    runner_image: "ghcr.io/example/runner@sha256:" + "0".repeat(64),
    script_version: "v1.0.0",
    arch: "x64",
    max_review_frac: 1,
    spec_key: `${T}/pipeline-runs/${runId}/spec.json`,
    spec_sha256: "0".repeat(64),
    spec_url_expires_at: T0 + 1_000_000,
    chunk_count: 1,
    volume_count: 1,
    callback_token_hash: "0".repeat(64),
    token_expires_at: T0 + 3_600_000,
    token_revoked_at: T0 + 10,
    completed_at: T0 + 10,
    created_at: T0,
    dispatched_at: T0,
  });
  await insertRow("pipeline_run_chunks", { id: crypto.randomUUID(), run_id: runId, tenant_id: T, chunk_index: 0, status: "dispatched", created_at: T0 });
  await insertRow("pipeline_run_volumes", {
    id: crypto.randomUUID(),
    run_id: runId,
    tenant_id: T,
    pipeline_volume_id: volume.id,
    declaration_id: world.declarations[0].id,
    job_index: 0,
    chunk_index: 0,
    reference_code: volume.referenceCode,
    tile_root: "x",
    expected_count: 1,
    resolved_recipe: "{}",
    status,
    error: null,
    flags_truncated: 0,
    reported_at: T0 + 5,
    created_at: T0,
  });
}

describe("pipelineStageOf", () => {
  it.each([
    [null, "none"],
    ["received", "received"],
    ["prepared", "processed"],
    ["ready", "processed"],
    ["published", "published"],
  ] as const)("pipelineStageOf(%s) is %s", (s, stage) => {
    expect(pipelineStageOf(s as PipelineVolumeState | null)).toBe(stage);
  });
});

describe("readPipelineStages", () => {
  let world: ReceivedVolumes;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    world = await seedReceivedVolumes({ count: 2 });
  });

  it("reads the pipeline volume anchored to each description, with its restriction and open review count", async () => {
    const [a, b] = world.volumes;
    await env.DB.prepare("UPDATE pipeline_volumes SET state = 'ready', restricted = 1, open_review_count = 3 WHERE id = ?").bind(a.id).run();
    const bare = await seedDescription({ repositoryId: world.repositoryId, referenceCode: "CO-VA-NO-PIPELINE" });
    const m = await readPipelineStages(drizzle(env.DB), T, [a.descriptionId, b.descriptionId, bare], T0);
    expect(m.get(a.descriptionId)).toEqual({ stage: "processed", pipelineVolumeId: a.id, restricted: true, openReviewCount: 3, failing: false });
    expect(m.get(b.descriptionId)).toEqual({ stage: "received", pipelineVolumeId: b.id, restricted: false, openReviewCount: 0, failing: false });
    expect(m.get(bare)).toEqual({ stage: "none", pipelineVolumeId: null, restricted: false, openReviewCount: 0, failing: false });
  });

  it("failing is true when the volume's latest run failed", async () => {
    const [a, b] = world.volumes;
    await run(world, a, "aborted");
    const m = await readPipelineStages(drizzle(env.DB), T, [a.descriptionId, b.descriptionId], T0 + 100);
    expect(m.get(a.descriptionId)).toMatchObject({ stage: "received", failing: true });
    expect(m.get(b.descriptionId)).toMatchObject({ failing: false });
  });

  it("a pipeline volume of another workspace is not read", async () => {
    const [a] = world.volumes;
    const other = await seedDescription({ tenantId: OTHER_T, repositoryId: await seedRepository(OTHER_T), referenceCode: a.referenceCode });
    expect((await readPipelineStages(drizzle(env.DB), OTHER_T, [a.descriptionId, other], T0)).get(other)).toMatchObject({ stage: "none", pipelineVolumeId: null });
    expect((await readPipelineStages(drizzle(env.DB), OTHER_T, [a.descriptionId], T0)).has(a.descriptionId)).toBe(false);
  });

  it("writes nothing", async () => {
    const [a] = world.volumes;
    await run(world, a, "aborted");
    const recorded = recordingD1();
    await readPipelineStages(drizzle(recorded.db), T, [a.descriptionId], T0);
    expect(recorded.statements.length).toBeGreaterThan(0);
    expect(recorded.statements.filter((s) => isWrite(s.sql))).toEqual([]);
  });
});

// @version v0.10.0
