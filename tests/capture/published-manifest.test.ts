/**
 * Tests — the published manifest in the status answer
 *
 * This suite pins `publishedManifestId`, which tells a scanning unit the
 * manifest a volume's current publication came from. A volume is handed
 * over the link, approved, and published with the statements that end a
 * real publication (`buildFinalStatements`); then it is reopened, handed
 * over again and published again, and the status answer is read at each
 * step. The field is there from the first publication on, stays as it
 * was while the volume is reopened and while a newer manifest is under
 * review, and changes with the second publication. It is left out for a
 * volume never published, for one published with no delivery, and for a
 * publication that belongs to another workspace. The lookup reads the
 * current publication of each volume asked for, and no others.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { captureWorld, deliver, manifest, rows, runOn, status, volume, writeSet, type CaptureWorld } from "../helpers/capture-world";
import { insertRow } from "../helpers/media-pipeline";
import { recordingD1 } from "../helpers/recording-d1";
import { reopenStatements } from "../../app/lib/capture/reopen.server";
import { buildFinalStatements } from "../../app/lib/pipeline/publish.server";

const REF = "co-test-001";
const db = () => drizzle(env.DB);
const batch = (s: unknown[]) => db().batch(s as any);

let world: CaptureWorld;

const handOver = async (retaken = false) => {
  const m = manifest([volume(REF, { noRejected: true, retaken })]);
  return { id: m.id as string, volumeId: (await deliver(world, m)).volumeId };
};
const approve = (volumeId: string) =>
  writeSet(world, volumeId, [11, 12, 14].map((id) => ({ captuaRecordId: id, decision: "approved" as const })));

/** Runs the volume and ends its publication with the real final batch. */
async function publishFor(volumeId: string): Promise<string> {
  world.clock.now += 1000;
  const runId = await runOn(world, volumeId);
  const [{ id: runVolumeId }] = await rows("SELECT id FROM pipeline_run_volumes WHERE run_id = ?", runId);
  const [{ description_id: descriptionId }] = await rows("SELECT description_id FROM pipeline_volumes WHERE id = ?", volumeId);
  await env.DB.prepare("UPDATE pipeline_volumes SET state = 'ready', last_run_id = ?, held_by_run_id = NULL WHERE id = ?").bind(runId, volumeId).run();
  const [id, claimId, now] = [crypto.randomUUID(), crypto.randomUUID(), world.clock.now];
  const canonicalUrl = `https://manifests.example.org/iiif/${REF}/manifest.json`;
  await insertRow("pipeline_publications", {
    id, tenant_id: T, pipeline_volume_id: volumeId, run_id: runId, run_volume_id: runVolumeId, user_id: world.admin.id, status: "copying",
    claim_id: claimId, canonical_url: canonicalUrl, canonical_key: `iiif/${REF}/manifest.json`, manifest_sha256: "0".repeat(64),
    canonical_expect: "{}", claimed_at: now, copying_at: now,
  });
  await batch(
    buildFinalStatements(
      db(),
      { tenantId: T, publicationId: id, claimId, userId: world.admin.id, runId, pipelineVolumeId: volumeId, canonicalUrl, descriptionId, descriptionBefore: { iiifManifestUrl: null, hasDigital: null } },
      now,
    ),
  );
  world.clock.now += 1000;
  return id;
}

beforeAll(async () => {
  await applyMigrations();
});
beforeEach(async () => {
  world = await captureWorld([REF]);
});

describe("publishedManifestId", () => {
  it("is given from the first publication on, and changes only with the next one", async () => {
    const first = await handOver();
    expect(await status(world, REF)).not.toHaveProperty("publishedManifestId");
    await approve(first.volumeId);
    await publishFor(first.volumeId);
    expect(await status(world, REF)).toMatchObject({ state: "published", manifestId: first.id, publishedManifestId: first.id });

    await batch(reopenStatements(db(), { tenantId: T, volumeId: first.volumeId, now: world.clock.now }));
    await writeSet(world, first.volumeId, [{ captuaRecordId: 12, decision: "rejected", reason: "blur", side: "left" }]);
    expect(await status(world, REF)).toMatchObject({ state: "retakes_requested", publishedManifestId: first.id });

    world.clock.now += 1000;
    const second = await handOver(true);
    expect(second.id).not.toBe(first.id);
    expect(await status(world, REF)).toMatchObject({ manifestId: second.id, publishedManifestId: first.id });
    await approve(first.volumeId);
    expect(await status(world, REF)).toMatchObject({ state: "approved", manifestId: second.id, publishedManifestId: first.id });

    await publishFor(first.volumeId);
    expect(await status(world, REF)).toMatchObject({ state: "published", manifestId: second.id, publishedManifestId: second.id });
  });

  it("is looked up by the volume, through the index of the current publications", async () => {
    // As many volumes as one request may ask about.
    const refs = Array.from({ length: 50 }, (_, i) => `co-test-${String(i + 1).padStart(3, "0")}`);
    world = await captureWorld(refs);
    for (const ref of refs) await deliver(world, manifest([volume(ref, { noRejected: true })]));
    const { db: recorded, statements } = recordingD1();
    await status({ ...world, deps: { ...world.deps, db: drizzle(recorded) } }, refs.join(","));
    const reads = statements.filter((s) => s.sql.includes('from "pipeline_publications"'));
    expect(reads).toHaveLength(1);
    expect(reads[0].binds).toBeGreaterThanOrEqual(50);
    const plan = (await env.DB.prepare(`EXPLAIN QUERY PLAN ${reads[0].sql}`).bind(...Array(reads[0].binds).fill(null)).all<{ detail: string }>()).results.map((p) => p.detail).join("\n");
    // No statistics are collected here, nor counted on.
    expect(plan).toContain("pipeline_publications_published (pipeline_volume_id=?)");
    expect(plan).not.toMatch(/SCAN|tenant_idx/);
  });

  it("is left out for a volume registered and published without a delivery", async () => {
    const { volumeId } = await handOver();
    await env.DB.prepare("UPDATE capture_deliveries SET state = 'received', pipeline_volume_id = NULL WHERE pipeline_volume_id = ?").bind(volumeId).run();
    const publication = await publishFor(volumeId);
    expect(await rows("SELECT status, delivery_id FROM pipeline_publications WHERE id = ?", publication)).toEqual([{ status: "published", delivery_id: null }]);
    const answer = await status(world, REF);
    expect(answer.volumeId).toBe(volumeId);
    expect(answer).not.toHaveProperty("publishedManifestId");
  });

  it("is left out for a code Fisqua does not know, and while a publication is not finished", async () => {
    expect(await status(world, "co-test-unknown")).not.toHaveProperty("publishedManifestId");
    const { id, volumeId } = await handOver();
    await approve(volumeId);
    const publication = await publishFor(volumeId);
    await env.DB.prepare("UPDATE pipeline_publications SET status = 'failed', published_at = NULL WHERE id = ?").bind(publication).run();
    expect(await rows("SELECT delivery_id FROM pipeline_publications")).toEqual([{ delivery_id: id }]);
    expect(await status(world, REF)).not.toHaveProperty("publishedManifestId");
  });
});

// @version v0.12.0
