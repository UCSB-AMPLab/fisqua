/**
 * Tests — deleting the capture previews of published volumes
 *
 * This suite starts clean-up runs with a stub GitHub and sends the
 * runner's reports to the two callback handlers
 * (`app/lib/pipeline/preview-cleanup.server.ts`). It pins:
 *
 *   - which previews a run names: those of the deliveries another one
 *     replaced, never the current one's; a published volume's, not a ready
 *     one's, nor one with an unfinished page check or a review run still
 *     open; not a volume of another open clean-up run;
 *   - the spec, which passes the validator of purge runs, and the sweep's
 *     one run a tick, in production only;
 *   - the reports: each prefix marked, a wrong token and a prefix the run
 *     did not name refused, a closed run refused;
 *   - what is tried again: a failed prefix, five times at most, not
 *     counting a run GitHub refused; the volumes of an expired run;
 *   - the sweep's step, one run at most, whose failure is only logged.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as T2 } from "../helpers/db";
import { currentDelivery, rows } from "../helpers/capture-world";
import { insertRow, seedDelivery, seedReceivedVolumes, seedTenantDestination } from "../helpers/media-pipeline";
import { deps, processingWorld, specOf, type ProcessingWorld, type WorldDeps } from "../helpers/processing-world";
import { handleChunkComplete, handleVolumeCallback } from "../../app/lib/pipeline/callback.server";
import { chunkIdempotencyKey } from "../../app/lib/pipeline/callback-body";
import { startPreviewCleanups } from "../../app/lib/pipeline/preview-cleanup.server";
import { readLatestReviewRuns, startReviewRun } from "../../app/lib/capture/review-run.server";
import { readableReviewDeliveries } from "../../app/lib/capture/review-access.server";
import { runPipelineSweep } from "../../app/lib/pipeline/sweep.server";
import { purgeRunSpecSchema, validateAnyRunSpec } from "../../app/lib/pipeline/run-spec";

type Json = Record<string, any>;
let world: ProcessingWorld;
let one: string;
let two: string;
beforeAll(applyMigrations);
beforeEach(async () => {
  world = await processingWorld(["co-test-001", "co-test-002"]);
  one = world.volumes["co-test-001"];
  two = world.volumes["co-test-002"];
  await seedTenantDestination(T, { pipelineReviewTilesBucket: "test-review-tiles" });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

/** A delivery of the volume that its current one replaced; the same one each time. */
async function replaced(volumeId: string): Promise<string> {
  const id = `earlier-${volumeId}`;
  const [current] = await rows("SELECT * FROM capture_deliveries WHERE pipeline_volume_id = ? AND state = 'registered'", volumeId);
  if ((await rows("SELECT id FROM capture_deliveries WHERE id = ?", id)).length === 0) {
    const [{ seq }] = await rows("SELECT MAX(seq) + 1 AS seq FROM capture_deliveries");
    await insertRow("capture_deliveries", { ...current, id, seq, state: "superseded", superseded_by: current.id, superseded_at: 1, write_id: null });
  }
  return id;
}

/** A finished review run of a delivery of the volume that was replaced, or of the one given, and its prefix. */
async function previews(volumeId: string, open = false, of: { tenant?: string; slug?: string; delivery?: string; status?: string } = {}): Promise<string> {
  const deliveryId = of.delivery ?? (await replaced(volumeId));
  const runId = crypto.randomUUID();
  const now = world.clock.now;
  await insertRow("pipeline_runs", {
    id: runId, tenant_id: of.tenant ?? T, user_id: world.steward.id, kind: "review_run", status: open ? "dispatched" : "completed",
    runner_image: "ghcr.io/example/runner@sha256:" + "0".repeat(64), script_version: "v1.8.0", arch: "x64", max_review_frac: 1, spec_key: `k-${runId}`,
    spec_sha256: "0".repeat(64), spec_url_expires_at: now, chunk_count: 1, volume_count: 1, volumes_reported: 1, callback_token_hash: "0".repeat(64),
    token_expires_at: now + 1000, token_revoked_at: open ? null : now, created_at: now, dispatched_at: now, completed_at: open ? null : now,
  });
  const prefix = `${of.slug ?? world.tenant.slug}/${deliveryId}/`;
  await insertRow("capture_review_runs", {
    tenant_id: of.tenant ?? T, run_id: runId, delivery_id: deliveryId, pipeline_volume_id: volumeId, review_prefix: prefix, status: open ? "dispatched" : of.status ?? "review_ready", created_at: now,
  });
  return prefix;
}
const set = (volumeId: string, state: string) => env.DB.prepare("UPDATE pipeline_volumes SET state = ? WHERE id = ?").bind(state, volumeId).run();
function production(over: Partial<WorldDeps> & { reply?: number } = {}): WorldDeps {
  const d = deps(world, over);
  return { ...d, env: { ...(d.env as object), PIPELINE_ENVIRONMENT: "production", PIPELINE_WORKING_S3_ENDPOINT: "https://s3.us-west-000.backblazeb2.com" } as any };
}
const start = (over: Partial<WorldDeps> & { reply?: number } = {}) => startPreviewCleanups(production(over), { max: 1 });
const cleanups = () => rows("SELECT * FROM capture_preview_cleanups ORDER BY created_at, rowid");
const purges = () => rows("SELECT review_prefix, purge_status, purged_at, purge_attempts FROM capture_review_runs ORDER BY rowid");
const originOf = (d: WorldDeps) => (d.env as unknown as Json).PIPELINE_CALLBACK_ORIGIN as string;

async function report(runId: string, volumeId: string, opts: { failed?: string[]; prefixes?: string[]; token?: string; as?: string } = {}): Promise<{ status: number; body: Json }> {
  const spec = await specOf(runId);
  const named = opts.prefixes ?? (spec.volumes.find((v: Json) => v.volume_id === volumeId).review_purge as string[]);
  const failed = (opts.failed ?? []).map((prefix) => ({ prefix, message: "access denied" }));
  const status = failed.length > 0 ? "failed" : "purged";
  const token = opts.token ?? spec.callback.token;
  if (opts.as) runId = opts.as;
  const body = { spec_version: 1, run_id: runId, volume_id: volumeId, attempt: "11223344.1", outcome: status, error: null, runner: {}, review_purge: { status, prefixes: named, failed }, elapsed_s: 1.5 };
  const d = production();
  const res = await handleVolumeCallback(
    { db: d.db, env: d.env as any, reader: { getText: async () => null } as any, waitUntil: () => undefined, now: d.now, newId: d.newId },
    new Request(`${originOf(d)}/api/pipeline/runs/${runId}/volumes/${volumeId}/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "Idempotency-Key": `${runId}:${volumeId}:11223344.1` },
      body: JSON.stringify(body),
    }),
    { runId, volumeId },
  );
  return { status: res.status, body: await res.json() };
}
async function complete(runId: string, unreported: string[] = []): Promise<{ status: number; body: Json }> {
  const spec = await specOf(runId);
  const body = { spec_version: 1 as const, run_id: runId, chunk_index: 0, attempt: "11223344.1", conclusion: "success" as const, unreported_volume_ids: unreported, halted_volume_ids: [] };
  const d = production();
  const res = await handleChunkComplete(
    { db: d.db, env: d.env as any, now: d.now, newId: d.newId } as any,
    new Request(`${originOf(d)}/api/pipeline/runs/${runId}/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${spec.callback.token}`, "Idempotency-Key": chunkIdempotencyKey(body) },
      body: JSON.stringify(body),
    }),
    { runId },
  );
  return { status: res.status, body: await res.json() };
}

describe("starting", () => {
  it("names the previews of a published volume, and not those of a ready one", async () => {
    const prefix = await previews(one);
    await previews(two);
    await set(one, "published");
    await set(two, "ready");
    expect(await start()).toEqual({ started: 1 });
    const [run] = await cleanups();
    expect(run).toMatchObject({ tenant_id: T, status: "dispatched", token_revoked_at: null, volumes: JSON.stringify([{ id: one, prefixes: [prefix] }]) });
    const spec = await specOf(run.id);
    expect(purgeRunSpecSchema.safeParse(spec).success).toBe(true);
    expect(() => validateAnyRunSpec(spec)).not.toThrow();
    expect(spec.volumes).toEqual([{ volume_id: one, review_purge: [prefix] }]);
    expect(world.sent).toHaveLength(1);
    // The volume is in an open run, so it is not taken again.
    expect(await start()).toEqual({ started: 0 });
  });

  it("keeps the previews of the current delivery, and names those it replaced", async () => {
    const kept = await previews(one, false, { delivery: await currentDelivery(one) });
    await set(one, "published");
    expect(await start()).toEqual({ started: 0 });
    const prefix = await previews(one);
    expect(await start()).toEqual({ started: 1 });
    const [run] = await cleanups();
    expect(JSON.parse(run.volumes as string)).toEqual([{ id: one, prefixes: [prefix] }]);
    expect((await report(run.id, one)).status).toBe(200);
    expect(await purges()).toMatchObject([{ review_prefix: kept, purge_status: null }, { review_prefix: prefix, purge_status: "purged" }]);
    expect(await readableReviewDeliveries(production().db, T, one)).toEqual([{ id: await currentDelivery(one), current: true, allowed: true }]);
  });

  it("starts none outside production, nor on a runner that does not know purge runs", async () => {
    await previews(one);
    await set(one, "published");
    const d = production();
    expect(await startPreviewCleanups({ ...d, env: { ...d.env, PIPELINE_ENVIRONMENT: "staging" } }, { max: 1 })).toEqual({ started: 0 });
    expect(await start({ scriptVersion: "v1.0.0" })).toEqual({ started: 0 });
    expect(await cleanups()).toEqual([]);
  });

  it("leaves out a volume with an unfinished check or a review run still open", async () => {
    await previews(one, true);
    await previews(two);
    await set(one, "published");
    await set(two, "published");
    const runId = crypto.randomUUID();
    await insertRow("pipeline_runs", {
      id: runId, tenant_id: T, user_id: world.steward.id, kind: "volume_run", purpose: "sample", status: "completed", runner_image: "ghcr.io/example/runner@sha256:" + "0".repeat(64),
      script_version: "v1.8.0", arch: "x64", max_review_frac: 1, spec_key: "k", spec_sha256: "0".repeat(64), spec_url_expires_at: 1, chunk_count: 1, volume_count: 1,
      volumes_reported: 1, callback_token_hash: "0".repeat(64), token_expires_at: 2, token_revoked_at: 1, created_at: 1, dispatched_at: 1, completed_at: 1,
    });
    await insertRow("pipeline_page_checks", { id: "check", tenant_id: T, pipeline_volume_id: two, run_id: runId, created_at: 1 });
    expect(await start()).toEqual({ started: 0 });
  });

  it("leaves out a volume reopened between the read and the claim", async () => {
    await previews(one);
    const prefix = await previews(two);
    await set(one, "published");
    await set(two, "published");
    const d = production();
    let taken = false;
    const newId = () => {
      taken = true;
      return crypto.randomUUID();
    };
    // The run's id is taken once the volumes are read; the next write is the claim.
    const run = (query: any) => {
      if (!taken) return d.db.run(query);
      taken = false;
      return set(one, "received").then(() => d.db.run(query));
    };
    const db = new Proxy(d.db, {
      get(target, prop) {
        if (prop === "run") return run;
        const value = (target as any)[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(await startPreviewCleanups({ ...d, db, newId }, { max: 1 })).toEqual({ started: 1 });
    expect((await cleanups()).map((c) => c.volumes)).toEqual([JSON.stringify([{ id: two, prefixes: [prefix] }])]);
  });
});

describe("reports", () => {
  it("marks each prefix, and closes the run with the chunk's report", async () => {
    const [a, b] = [await previews(one), await previews(two)];
    await set(one, "published");
    await set(two, "published");
    await start();
    const [{ id }] = await cleanups();
    expect((await report(id, one)).status).toBe(200);
    expect((await report(id, two, { failed: [b] })).status).toBe(200);
    expect(await purges()).toMatchObject([
      { review_prefix: a, purge_status: "purged", purged_at: world.clock.now, purge_attempts: 1 },
      { review_prefix: b, purge_status: "failed", purged_at: null, purge_attempts: 1 },
    ]);
    expect((await complete(id)).status).toBe(200);
    expect(await cleanups()).toMatchObject([{ status: "completed", token_revoked_at: world.clock.now, error: null }]);
    expect(await report(id, one)).toMatchObject({ status: 409, body: { detail: "run_closed" } });
  });

  it("refuses a wrong token, a prefix the run did not name, a volume of another run and an unknown run", async () => {
    await previews(one);
    await set(one, "published");
    await start();
    const [{ id }] = await cleanups();
    expect((await report(id, one, { token: "fpr_" + "x".repeat(43) })).status).toBe(401);
    expect((await report(id, one, { prefixes: ["other/prefix/"] })).status).toBe(400);
    expect((await report(id, two, { prefixes: [] })).status).toBe(404);
    // The right token on a run Fisqua does not know.
    expect((await report(id, one, { as: crypto.randomUUID() })).status).toBe(401);
    expect((await purges())[0].purge_status).toBeNull();
  });
});

describe("the sweep", () => {
  const sweep = (previewCleanups?: WorldDeps) =>
    runPipelineSweep({
      db: production().db, now: world.clock.now, workingBucket: "test-working",
      reader: { getText: async () => null } as any, canonicalFor: async () => null as any, previewCleanups,
    } as any);

  it("starts one run at most, and none without what a run needs", async () => {
    await previews(one);
    await set(one, "published");
    expect((await sweep()).cleanupsStarted).toBe(0);
    // Another workspace has previews to delete too; its turn comes in the next sweep.
    await env.DB.prepare("UPDATE tenants SET media_pipeline_enabled = 1, federation_id = ? WHERE id = ?").bind(world.tenant.federationId, T2).run();
    const theirs = (await seedReceivedVolumes({ tenantId: T2 })).volumes[0];
    const pages = { tenantId: T2, volumeId: theirs.id, referenceCode: theirs.referenceCode, pageKeys: ["p-1", "p-2"] };
    const delivery = await seedDelivery(pages);
    await seedDelivery(pages);
    const [{ slug }] = await rows("SELECT slug FROM tenants WHERE id = ?", T2);
    await previews(theirs.id, false, { tenant: T2, slug: slug as string, delivery });
    await set(theirs.id, "published");
    expect((await sweep(production())).cleanupsStarted).toBe(1);
    expect(await cleanups()).toHaveLength(1);
    expect((await sweep(production())).cleanupsStarted).toBe(1);
    expect((await cleanups()).map((c) => c.tenant_id).sort()).toEqual([T, T2].sort());
    expect((await sweep(production())).cleanupsStarted).toBe(0);
  });

  it("logs a failure and keeps the other steps' counts", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken = { ...production(), now: () => { throw new Error("broken"); } };
    expect(await sweep(broken as WorldDeps)).toMatchObject({ cleanupsStarted: 0, expired: 0 });
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("preview clean-up failed"));
  });
});

describe("large volumes", () => {
  it("are deleted in several runs when one would outlast the longest signed address", async () => {
    await previews(one);
    await previews(two);
    await env.DB.prepare("UPDATE pipeline_volumes SET expected_count = 30000").run();
    await set(one, "published");
    await set(two, "published");
    expect(await start()).toEqual({ started: 1 });
    expect(await start()).toEqual({ started: 1 });
    expect((await cleanups()).map((c) => [c.status, JSON.parse(c.volumes as string).length])).toEqual([["dispatched", 1], ["dispatched", 1]]);
  });

  it("count a run whose answer did not say whether it started, and not one that was never sent", async () => {
    await previews(one);
    await set(one, "published");
    const broken = { presignGet: async () => "https://x.test/", putSpec: async () => { throw new Error("no bucket"); } };
    expect(await start({ specStore: broken as any })).toEqual({ started: 0 });
    expect(await start({ reply: 502 })).toEqual({ started: 1 });
  });
});

// A clean-up run recorded before v0.12.0 named the previews of the current delivery too.
describe("a volume whose current previews are being deleted", () => {
  const review = () => startReviewRun({ ...production(), reviewImageBaseUrl: async () => "https://images.example.test/review" } as any, world.tenant, delivery, world.steward.id);
  let delivery: string;
  /** Starts a clean-up run of the current delivery's previews. */
  async function startOnCurrent() {
    await env.DB.prepare("UPDATE capture_deliveries SET state = 'superseded', superseded_by = id, superseded_at = 1 WHERE id = ?").bind(delivery).run();
    expect(await start()).toEqual({ started: 1 });
    await env.DB.prepare("UPDATE capture_deliveries SET state = 'registered', superseded_by = NULL, superseded_at = NULL WHERE id = ?").bind(delivery).run();
  }

  it("has new previews only once the old ones are gone, and keeps them", async () => {
    delivery = await currentDelivery(one);
    await previews(one, false, { status: "aborted", delivery });
    await set(one, "published");
    await startOnCurrent();
    const [{ id }] = await cleanups();
    // A new capture of a page was asked for.
    world.clock.now += 1000;
    await env.DB.prepare("UPDATE pipeline_volumes SET state = 'received', reopened_at = ?, reopened_from = 'published' WHERE id = ?").bind(world.clock.now, one).run();
    expect(await review()).toEqual({ started: false, reason: "previews_being_deleted" });
    expect((await report(id, one)).status).toBe(200);
    expect(await review()).toEqual({ started: false, reason: "previews_being_deleted" });
    expect((await complete(id)).status).toBe(200);

    world.clock.now += 1000;
    const again = await review();
    expect(again.started).toBe(true);
    await env.DB.prepare("UPDATE capture_review_runs SET status = 'review_ready', reported_at = ? WHERE run_id = ?").bind(world.clock.now, (again as any).runId).run();
    const db = production().db;
    expect((await readLatestReviewRuns(db, T, [delivery], world.clock.now)).get(delivery)).toMatchObject({ runId: (again as any).runId, state: "ready", purged: false });
    expect(await readableReviewDeliveries(db, T, one)).toEqual([{ id: delivery, current: true, allowed: true }]);
  });

  it("keeps previews made after the deletion was asked for out of its report", async () => {
    await previews(one);
    await set(one, "published");
    await start();
    const [{ id }] = await cleanups();
    world.clock.now += 1000;
    await previews(one);
    expect((await report(id, one)).status).toBe(200);
    expect((await purges()).map((r) => r.purge_status)).toEqual(["purged", null]);
  });
});

describe("trying again", () => {
  it("tries a failed prefix in five runs at most", async () => {
    const prefix = await previews(one);
    await set(one, "published");
    for (let i = 0; i < 5; i += 1) {
      world.clock.now += 1000;
      expect(await start()).toEqual({ started: 1 });
      const { id } = (await cleanups()).at(-1)!;
      await report(id, one, { failed: [prefix] });
      await complete(id);
    }
    expect((await purges())[0]).toMatchObject({ purge_status: "failed", purge_attempts: 5 });
    expect(await start()).toEqual({ started: 0 });
  });

  it("does not count a run GitHub refused", async () => {
    await previews(one);
    await set(one, "published");
    expect(await start({ reply: 422 })).toEqual({ started: 0 });
    expect(await cleanups()).toMatchObject([{ status: "error", token_revoked_at: world.clock.now }]);
    expect((await purges())[0]).toMatchObject({ purge_attempts: 0 });
    expect(await start()).toEqual({ started: 1 });
  });

  it("frees the volumes of a run whose token has expired", async () => {
    await previews(one);
    await set(one, "published");
    await start();
    const [{ token_expires_at: expires }] = await cleanups();
    world.clock.now = expires + 1;
    expect(await start()).toEqual({ started: 1 });
    expect(await cleanups()).toMatchObject([{ status: "error", error: '{"class":"token_expired"}' }, { status: "dispatched" }]);
    expect((await purges())[0]).toMatchObject({ purge_attempts: 2 });
  });
});

// @version v0.12.0
