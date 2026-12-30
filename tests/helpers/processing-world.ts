/**
 * Test helper — captured volumes taken through processing
 *
 * This module deals with the world the processing, page check and
 * publishing tests share, built on `captureWorld`: captured volumes
 * placed under levels of the archive's hierarchy, a steward, settings,
 * runs started with a stub GitHub, and the runner's reports.
 *
 *   - `processingWorld(codes)` builds it: a fonds, two sections below it,
 *     and one captured, approved volume per code, in the first section.
 *   - `capture(world, code, sectionId)` adds a captured volume later.
 *   - `deps(world, overrides)` are the dependencies the processing
 *     modules take; `sent` lists the dispatched chunks.
 *   - `specOf(runId)` is a run's stored spec, its token included.
 *   - `report(world, runId, volumeId, opts)` sends the runner's report of
 *     a volume, with flags and page digests, and waits for the work the
 *     callback leaves behind; `finishRun` reports the chunk and lets the
 *     spec link expire.
 *   - `finishedCheck` writes a page check that ended with an outcome.
 *   - `publication` writes a publication of the volume's last run, at the
 *     status given; `publishProcessed` publishes that run, with the page
 *     list it was made from; and `passGate` writes a pass of a version of settings.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import preparedFixture from "../fixtures/media-pipeline/callback-prepared.json";
import { DEFAULT_TEST_TENANT_ID } from "./db";
import { createTestDescription } from "./descriptions";
import { captureWorld, currentDelivery, deliver, manifest, rows, tenantRow, volume, writeSet, type CaptureWorld } from "./capture-world";
import { callbackHeaders, githubAppEnv, insertRow, withTokenExchange } from "./media-pipeline";
import { handleChunkComplete, handleVolumeCallback } from "../../app/lib/pipeline/callback.server";
import { chunkIdempotencyKey } from "../../app/lib/pipeline/callback-body";
import { getPipelineSpecStore, pipelineKey } from "../../app/lib/pipeline/store.server";
import { DEFAULT_RUN_CONFIG, type StartRunDeps } from "../../app/lib/pipeline/dispatch.server";
import type { ManifestResolver } from "../../app/lib/pipeline/run-spec";
import { publishedPagesStatement } from "../../app/lib/pages/published-pages.server";
import type { Tenant, User } from "../../app/context";

type Json = Record<string, any>;

export const FONDS = "level-fonds";
export const SECTION = "level-section";
export const OTHER_SECTION = "level-other-section";
/** The runner version the world's runs use, the first that keeps full images. */
export const RUNNER = "v1.9.1";

const testManifest: ManifestResolver = (v) => ({
  id: `https://manifests.test.example/neogranadina/${v.referenceCode}/manifest.json`,
  label: { es: [v.referenceCode] },
  homepage: [
    { id: `https://catalogue.example.test/${v.referenceCode}`, type: "Text", format: "text/html", label: { es: [v.referenceCode] } },
  ],
  rights: null,
  required_statement: null,
  provider: [],
});

export interface ProcessingWorld extends CaptureWorld {
  steward: User;
  tenant: Tenant;
  volumes: Record<string, string>;
  sent: Json[];
  appEnv: Record<string, string>;
  scriptVersion: string;
}

const APPROVED = [11, 12, 14].map((captuaRecordId) => ({ captuaRecordId, decision: "approved" as const }));

/** Delivers a volume under a level and approves its openings. */
export async function capture(world: ProcessingWorld, code: string, levelId: string, opts: { approve?: boolean; volume?: Json; decisions?: typeof APPROVED } = {}): Promise<string> {
  const known = await rows("SELECT id FROM descriptions WHERE reference_code = ?", code);
  if (known.length === 0) {
    await createTestDescription({ id: `unit-${code}`, repositoryId: world.repositoryId, parentId: levelId, descriptionLevel: "volume", referenceCode: code, title: `Test unit ${code}` });
  } else {
    await env.DB.prepare("UPDATE descriptions SET parent_id = ? WHERE id = ?").bind(levelId, known[0].id).run();
  }
  const { volumeId } = await deliver(world, manifest([opts.volume ?? volume(code, { noRejected: true })]));
  if (opts.approve !== false) await writeSet(world, volumeId, opts.decisions ?? APPROVED);
  world.volumes[code] = volumeId;
  return volumeId;
}

export async function processingWorld(codes: string[] = ["co-test-001"], opts: { scriptVersion?: string } = {}): Promise<ProcessingWorld> {
  const base = await captureWorld([]);
  await env.DB.prepare("UPDATE tenants SET media_pipeline_enabled = 1 WHERE id = ?").bind(DEFAULT_TEST_TENANT_ID).run();
  await createTestDescription({ id: FONDS, repositoryId: base.repositoryId, descriptionLevel: "fonds", referenceCode: "co-test", title: "Test fonds" });
  await createTestDescription({ id: SECTION, repositoryId: base.repositoryId, parentId: FONDS, descriptionLevel: "section", referenceCode: "co-test-s1", title: "Test section" });
  await createTestDescription({ id: OTHER_SECTION, repositoryId: base.repositoryId, parentId: FONDS, descriptionLevel: "section", referenceCode: "co-test-s2", title: "Other test section" });
  const world: ProcessingWorld = {
    ...base,
    tenant: await tenantRow(),
    steward: base.admin,
    volumes: {},
    sent: [],
    appEnv: await githubAppEnv(),
    scriptVersion: opts.scriptVersion ?? RUNNER,
  };
  for (const code of codes) await capture(world, code, SECTION);
  return world;
}

export type WorldDeps = StartRunDeps & { scriptVersion: string; waitUntil: (p: Promise<unknown>) => void };

/** The dependencies of every module the tests drive (module header). */
export function deps(world: ProcessingWorld, overrides: Partial<WorldDeps> & { reply?: number } = {}): WorldDeps {
  const { reply, ...rest } = overrides;
  const testEnv = { ...env, ...world.appEnv, PIPELINE_SCRIPT_VERSION: rest.scriptVersion ?? world.scriptVersion } as any;
  const dispatch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    world.sent.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response(null, { status: reply ?? 204 });
  }) as typeof fetch;
  return {
    db: drizzle(env.DB),
    env: testEnv,
    specStore: getPipelineSpecStore(testEnv),
    fetchImpl: withTokenExchange(dispatch),
    manifestResolverFor: () => testManifest,
    config: DEFAULT_RUN_CONFIG,
    now: () => world.clock.now,
    newId: () => crypto.randomUUID(),
    scriptVersion: world.scriptVersion,
    waitUntil: () => undefined,
    ...rest,
  };
}

/** A run's stored spec. */
export async function specOf(runId: string): Promise<Json> {
  const object = await env.SPEC_BUCKET.get(pipelineKey.spec(DEFAULT_TEST_TENANT_ID, runId));
  return JSON.parse(await (object as R2ObjectBody).text());
}

export interface ReportOptions {
  /** `[page key, code]`, each a flag of the render stage. */
  flags?: Array<[string, string]>;
  /** Digests by page key; every page of the spec has one of its own by default, null leaves them out. */
  digests?: Record<string, string> | null;
  outcome?: "aborted";
  truncated?: boolean;
  attempt?: string;
  /** Changes the body before it is sent. */
  edit?: (body: Json) => void;
  /** The runner's object store, for a truncated list of flags. */
  reader?: unknown;
  /** The database the callback runs on; the world's by default. */
  db?: WorldDeps["db"];
}

const hex = (label: string) => Array.from({ length: 64 }, (_, i) => ((label.charCodeAt(i % label.length) + i) % 16).toString(16)).join("");
/** The digest a page's processed image has unless a test gives another. */
export const digestOf = (pageKey: string, version = "a") => hex(`${pageKey}-${version}`);

/** The runner's report of one volume (module header); returns the response. */
export async function report(world: ProcessingWorld, runId: string, volumeId: string, opts: ReportOptions = {}): Promise<Response> {
  const spec = await specOf(runId);
  const entry = spec.volumes.find((v: Json) => v.volume_id === volumeId) as Json;
  const body = structuredClone(preparedFixture) as Json;
  const working = pipelineKey.workingPrefix(DEFAULT_TEST_TENANT_ID, runId);
  const flags = (opts.flags ?? []).map(([page_key, code]) => ({ page_key, stage: "render", code, summary: "The runner's own text." }));
  Object.assign(body, {
    run_id: runId,
    volume_id: volumeId,
    attempt: opts.attempt ?? "11223344.1",
    outcome: opts.outcome ?? (flags.length > 0 ? "review_pending" : "prepared"),
    flags,
    flags_truncated: opts.truncated ?? false,
  });
  body.outputs = { ...body.outputs, tile_root: entry.tile_root, manifest_key: `${working}volumes/${volumeId}/manifest.json`, report_key: `${working}volumes/${volumeId}/report.json` };
  if (opts.outcome === "aborted") body.error = { class: "image", stage: "render", message: "The stage failed.", page_keys: [] };
  else if (opts.digests !== null) {
    body.page_digests = entry.pages.map((p: Json) => [p.page_key, opts.digests?.[p.page_key] ?? digestOf(p.page_key)]);
  }
  opts.edit?.(body);
  const waits: Promise<unknown>[] = [];
  const d = deps(world, opts.db ? { db: opts.db } : {});
  const origin = (d.env as Json).PIPELINE_CALLBACK_ORIGIN as string;
  const res = await handleVolumeCallback(
    { db: d.db, env: d.env as any, reader: (opts.reader ?? { get: async () => null }) as any, waitUntil: (p) => void waits.push(p), now: d.now, newId: d.newId },
    new Request(`${origin}/api/pipeline/runs/${runId}/volumes/${volumeId}/callback`, { method: "POST", headers: callbackHeaders(spec.callback.token, body), body: JSON.stringify(body) }),
    { runId, volumeId },
  );
  for (let i = 0; i < waits.length; i += 1) await waits[i];
  return res;
}

/** Reports the run's only chunk as finished, and moves the clock past its spec link. */
export async function finishRun(world: ProcessingWorld, runId: string): Promise<void> {
  const spec = await specOf(runId);
  const d = deps(world);
  const body = { spec_version: 1, run_id: runId, chunk_index: 0, attempt: "11223344.1", conclusion: "success", unreported_volume_ids: [], halted_volume_ids: [] };
  const origin = (d.env as Json).PIPELINE_CALLBACK_ORIGIN as string;
  const res = await handleChunkComplete(
    { db: d.db, env: d.env as any, now: d.now, newId: d.newId } as any,
    new Request(`${origin}/api/pipeline/runs/${runId}/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${spec.callback.token}`, "Idempotency-Key": chunkIdempotencyKey(body as any) },
      body: JSON.stringify(body),
    }),
    { runId },
  );
  if (res.status !== 200) throw new Error(`chunk report refused: ${res.status} ${await res.text()}`);
  const [{ spec_url_expires_at: expires }] = await rows("SELECT spec_url_expires_at FROM pipeline_runs WHERE id = ?", runId);
  world.clock.now = Math.max(world.clock.now, Number(expires) + 1);
}

export const stateOf = async (volumeId: string): Promise<string> => (await rows("SELECT state FROM pipeline_volumes WHERE id = ?", volumeId))[0].state;
export const scopeOf = async (volumeId: string): Promise<string> => (await rows("SELECT recipe_scope_description_id AS s FROM pipeline_volumes WHERE id = ?", volumeId))[0].s;

/** Writes the last check of the volume's last run as finished with `outcome`. */
export async function finishedCheck(world: ProcessingWorld, volumeId: string, outcome: "accepted" | "process_again" | "recapture"): Promise<string> {
  const [{ last_run_id: runId }] = await rows("SELECT last_run_id FROM pipeline_volumes WHERE id = ?", volumeId);
  const now = world.clock.now;
  await env.DB.prepare("DELETE FROM pipeline_page_checks WHERE pipeline_volume_id = ? AND run_id = ?").bind(volumeId, runId).run();
  const id = crypto.randomUUID();
  await insertRow("pipeline_page_checks", {
    id, tenant_id: DEFAULT_TEST_TENANT_ID, pipeline_volume_id: volumeId, run_id: runId, outcome,
    confirmed_by: world.steward.id, confirmed_at: now, finished_at: now, created_at: now,
  });
  return id;
}

/** Writes a publication of the volume's last run (module header); returns its id. */
export async function publication(world: ProcessingWorld, volumeId: string, status: "claimed" | "copying" | "published" | "failed"): Promise<string> {
  const [row] = await rows("SELECT v.last_run_id AS run_id, r.id AS run_volume_id FROM pipeline_volumes v JOIN pipeline_run_volumes r ON r.run_id = v.last_run_id AND r.pipeline_volume_id = v.id WHERE v.id = ?", volumeId);
  const id = crypto.randomUUID();
  const now = world.clock.now;
  await insertRow("pipeline_publications", {
    id, tenant_id: DEFAULT_TEST_TENANT_ID, pipeline_volume_id: volumeId, run_id: row.run_id, run_volume_id: row.run_volume_id, user_id: world.steward.id,
    status, claim_id: crypto.randomUUID(), canonical_url: `https://manifests.test.example/${volumeId}`, canonical_key: `test/${volumeId}`,
    manifest_sha256: "0".repeat(64), canonical_expect: "{}", claimed_at: now, copying_at: status === "claimed" ? null : now,
    published_at: status === "published" ? now : null, finished_at: status === "published" || status === "failed" ? now : null,
  });
  return id;
}

/** Publishes the volume's last run with the page list it was made from; returns the publication's id. */
export async function publishProcessed(world: ProcessingWorld, volumeId: string): Promise<string> {
  world.clock.now += 1000;
  await env.DB.prepare("UPDATE pipeline_publications SET superseded_at = ? WHERE pipeline_volume_id = ? AND status = 'published' AND superseded_at IS NULL").bind(world.clock.now, volumeId).run();
  const id = await publication(world, volumeId, "published");
  await env.DB.prepare("UPDATE pipeline_publications SET delivery_id = ? WHERE id = ?").bind(await currentDelivery(volumeId), id).run();
  await drizzle(env.DB).batch([publishedPagesStatement(drizzle(env.DB), { tenantId: DEFAULT_TEST_TENANT_ID, pipelineVolumeId: volumeId, publicationId: id })]);
  await env.DB.prepare("UPDATE pipeline_volumes SET state = 'published', held_by_run_id = NULL, reopened_at = NULL, reopened_from = NULL, reopened_before = NULL WHERE id = ?").bind(volumeId).run();
  world.clock.now += 1000;
  return id;
}

export const passGate = (world: ProcessingWorld, declarationId: string, scriptVersion = world.scriptVersion) =>
  insertRow("pipeline_gate_passes", { id: crypto.randomUUID(), tenant_id: DEFAULT_TEST_TENANT_ID, declaration_id: declarationId, script_version: scriptVersion, passed_by: world.steward.id, passed_at: 1 });

/** Puts a run by hand on a volume, prepared under `declarationId`, as a report leaves it. */
export async function preparedRun(world: ProcessingWorld, volumeId: string, declarationId: string, scriptVersion = world.scriptVersion): Promise<string> {
  const runId = crypto.randomUUID();
  const now = world.clock.now;
  await insertRow("pipeline_runs", {
    id: runId, tenant_id: DEFAULT_TEST_TENANT_ID, user_id: world.steward.id, kind: "volume_run", purpose: "sample", status: "completed",
    runner_image: "ghcr.io/example/runner@sha256:" + "0".repeat(64), script_version: scriptVersion, arch: "x64", max_review_frac: 1,
    spec_key: pipelineKey.spec(DEFAULT_TEST_TENANT_ID, runId), spec_sha256: "0".repeat(64), spec_url_expires_at: now, chunk_count: 1, volume_count: 1,
    volumes_reported: 1, callback_token_hash: "0".repeat(64), token_expires_at: now + 1000, token_revoked_at: now, created_at: now, dispatched_at: now, completed_at: now,
  });
  await insertRow("pipeline_run_volumes", {
    id: crypto.randomUUID(), run_id: runId, tenant_id: DEFAULT_TEST_TENANT_ID, pipeline_volume_id: volumeId, declaration_id: declarationId, job_index: 0,
    chunk_index: 0, reference_code: "x", tile_root: `x-${runId}`, expected_count: 4, resolved_recipe: "{}", status: "prepared", flags_truncated: 0,
    flags_ingested_at: now, reported_at: now, created_at: now,
  });
  await env.DB.prepare("UPDATE pipeline_volumes SET state = 'prepared', last_run_id = ?, held_by_run_id = ? WHERE id = ?").bind(runId, runId, volumeId).run();
  return runId;
}

// @version v0.12.0
