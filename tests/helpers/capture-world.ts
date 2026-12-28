/**
 * Test helper — a workspace that receives capture deliveries
 *
 * This module deals with the world the capture QC task tests share: the
 * default test workspace with the work system and digitization on, a
 * scanner and its token, the federation's masters bucket served by an
 * in-memory S3 server, a description for each reference code, and the
 * people a test needs. Deliveries go in over the link exactly as a Captua
 * unit sends them (`handleManifestDelivery`), with no `onRegistered`, so
 * a test files each capture QC review itself (`fileQcTask`).
 *
 *   - `captureWorld()` builds it (after `cleanDatabase`) and returns it.
 *   - `volume(code, opts)` is a volume of three openings, 11 (a single),
 *     12 (a spread) and 14 (a single), with record 13 rejected on the
 *     unit; `retaken` gives opening 12 new images, as a retake does.
 *   - `manifest(volumes, version)` wraps volumes in the envelope, at
 *     contract `version` (1.1 by default).
 *   - `deliver(world, m)` uploads the manifest's objects and sends it.
 *   - `writeSet(world, volumeId, decisions)` writes decisions to the
 *     current delivery's set as the registration command does
 *     (`buildDecisionStatements`), which no task gate stops.
 *   - `status`, `decisionsAnswer` read what the unit reads.
 *   - `runOn` puts a pipeline run on a volume.
 *   - `publish` marks a volume published from its current page list, and
 *     `catalogue` makes the cataloguing volume of its description, with
 *     the manifest last published and a page for each of its images.
 *   - `rows` runs a read.
 *
 * Every value here is a test value: no real tenant, bucket, key or person.
 *
 * @version v0.12.0
 */
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { createHash } from "node:crypto";
import * as schema from "../../app/db/schema";
import { cleanDatabase, seedFederations, DEFAULT_TEST_TENANT_ID } from "./db";
import { createTestDescription } from "./descriptions";
import { createTestRepository } from "./repositories";
import { createTestUser } from "./auth";
import { makeUserContext } from "./context";
import { fakeS3, type FakeS3 } from "./fake-s3";
import { insertRow, seedDeclaration, seedTenantDestination, TEST_MASTERS_BUCKET, TEST_SECRET_PREFIX } from "./media-pipeline";
import { handleManifestDelivery, handleVolumeStatus, type CaptureLinkDeps } from "../../app/lib/capture/link.server";
import { buildDecisionStatements, handleVolumeDecisions, type PlannedDecision } from "../../app/lib/capture/qc.server";
import { mintScannerToken } from "../../app/lib/capture/token";
import { publishedPagesStatement } from "../../app/lib/pages/published-pages.server";
import type { Tenant, User } from "../../app/context";
import type { BatchItem } from "drizzle-orm/batch";

export const HOST = "https://neogranadina.fisqua.test";
export const ROOT = "neogranadina/";
export const T0 = 1_800_000_000_000;

type Json = Record<string, any>;

const digest = (label: string) => createHash("sha256").update(label).digest("hex");
const pad = (n: number) => String(n).padStart(4, "0");

export function image(stem: string, n: number, c: number, role: string): Json {
  const base = `${stem}-img_${pad(n)}_c${c}`;
  return {
    captureId: `cap-${base}`,
    pairId: role === "single" ? null : `pair-${stem}-${n}`,
    filename: `${base}.cr3`,
    role,
    objectKey: `${stem}/captures/${base}.cr3`,
    sha256: digest(`capture ${base}`),
    previewObjectKey: `${stem}/previews/${base}_preview.jpg`,
    previewSha256: digest(`preview ${base}`),
  };
}

function rec(id: number, sequence: number, status: string, images: Json[]): Json {
  return { captuaRecordId: id, sequence, status, rejectionNote: status === "rejected" ? "blurred" : null, images };
}

/** Openings 11 (a single), 12 (a spread) and 14 (a single); record 13 rejected on the unit. */
export function volume(code: string, opts: { retaken?: boolean; noRejected?: boolean } = {}): Json {
  // A retake of opening 12 is a new capture: new image numbers.
  const n12 = opts.retaken ? 6 : 2;
  const records = [
    rec(11, 1, "in_review", [image(code, 1, 0, "single")]),
    rec(12, 2, "approved", [image(code, n12, 0, "left"), image(code, n12, 1, "right")]),
    rec(14, 4, "approved", [image(code, 5, 0, "single")]),
  ];
  if (!opts.noRejected) records.splice(2, 0, rec(13, 3, "rejected", [image(code, 3, 0, "left"), image(code, 3, 1, "right")]));
  return { externalId: code, captuaCollectionId: 7, stem: code, title: `Test volume ${code}`, records };
}

export function manifest(volumes: Json[], version = "1.1"): Json {
  return {
    contract: "fisqua-captua-exchange",
    version,
    kind: "capture-manifest",
    id: crypto.randomUUID(),
    generatedAt: "2026-10-24T12:00:00Z",
    generatedBy: { system: "captua", instance: "rig-1", systemVersion: "0.1.0" },
    inReplyTo: null,
    project: { captuaProjectId: 1, name: "Test project" },
    transfer: { channel: "upload", root: ROOT },
    volumes,
  };
}

export interface CaptureWorld {
  deps: CaptureLinkDeps;
  s3: FakeS3;
  clock: { now: number };
  token: string;
  repositoryId: string;
  tenant: Tenant;
  admin: User;
  person: (opts?: { name?: string; isAdmin?: boolean; standing?: "volunteer" | "cataloguer" | "reviewer" | null; tenantId?: string }) => Promise<User>;
}

export async function tenantRow(id: string = DEFAULT_TEST_TENANT_ID): Promise<Tenant> {
  const db = drizzle(env.DB, { schema });
  return (await db.select().from(schema.tenants).where(eq(schema.tenants.id, id)).get()) as Tenant;
}

export async function person(opts: { name?: string; isAdmin?: boolean; standing?: "volunteer" | "cataloguer" | "reviewer" | null; tenantId?: string } = {}): Promise<User> {
  const row = await createTestUser({ tenantId: opts.tenantId, isAdmin: opts.isAdmin, name: opts.name });
  const standing = opts.standing === undefined ? "cataloguer" : opts.standing;
  if (standing) {
    await env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, ?, ?)").bind(row.tenantId, row.id, standing, T0).run();
  }
  return makeUserContext({ id: row.id, tenantId: row.tenantId, email: row.email, name: row.name, isAdmin: row.isAdmin, standing });
}

/** The world (module header); codes given get a volume description each. */
export async function captureWorld(codes: string[] = ["co-test-001"]): Promise<CaptureWorld> {
  await cleanDatabase();
  await seedFederations();
  await seedTenantDestination();
  await env.DB.prepare("UPDATE tenants SET crowdsourcing_enabled = 1, digitization_enabled = 1 WHERE id = ?").bind(DEFAULT_TEST_TENANT_ID).run();
  const repo = await createTestRepository({ tenantId: DEFAULT_TEST_TENANT_ID, code: `repo-${crypto.randomUUID().slice(0, 6)}` });
  const s3 = fakeS3([TEST_MASTERS_BUCKET]);
  const clock = { now: T0 };
  const { token, sha256 } = await mintScannerToken();
  await insertRow("capture_scanners", {
    id: crypto.randomUUID(),
    tenant_id: DEFAULT_TEST_TENANT_ID,
    name: "rig-1",
    token_sha256: sha256,
    token_created_at: T0,
    created_at: T0,
    updated_at: T0,
  });
  for (const code of codes) {
    await createTestDescription({ tenantId: DEFAULT_TEST_TENANT_ID, repositoryId: repo.id, descriptionLevel: "volume", referenceCode: code });
  }
  return {
    deps: {
      db: drizzle(env.DB),
      env: {
        [`${TEST_SECRET_PREFIX}_MASTERS_LIST_KEY_ID`]: "test-masters-list-key-id",
        [`${TEST_SECRET_PREFIX}_MASTERS_LIST_SECRET_KEY`]: "test-masters-list-secret",
      },
      fetch: s3.fetch,
      now: () => clock.now,
      newId: () => crypto.randomUUID(),
    },
    s3,
    clock,
    token,
    repositoryId: repo.id,
    tenant: await tenantRow(),
    admin: await person({ isAdmin: true, name: "Test Admin", standing: "reviewer" }),
    person,
  };
}

function upload(s3: FakeS3, m: Json): void {
  for (const v of m.volumes) {
    for (const r of v.records) {
      for (const img of r.images) {
        for (const key of [img.objectKey, img.previewObjectKey]) {
          s3.objects.set(`${TEST_MASTERS_BUCKET}/${ROOT}${key}`, { bytes: new Uint8Array(10), etag: "e", contentType: null, meta: {} });
        }
      }
    }
  }
}

export async function deliver(world: CaptureWorld, m: Json): Promise<{ state: string; manifestId: string; volumeId: string }> {
  upload(world.s3, m);
  const request = new Request(`${HOST}/api/capture/v1/manifests`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${world.token}` },
    body: JSON.stringify(m),
  });
  const res = await handleManifestDelivery(world.deps, request);
  const text = await res.text();
  if (res.status !== 200) throw new Error(`delivery refused: ${res.status} ${text}`);
  return JSON.parse(text);
}

export const rows = async (query: string, ...binds: unknown[]) =>
  (await env.DB.prepare(query).bind(...binds).all()).results as Array<Record<string, any>>;

export async function currentDelivery(volumeId: string): Promise<string> {
  return (await rows("SELECT id FROM capture_deliveries WHERE pipeline_volume_id = ? AND state = 'registered'", volumeId))[0]?.id;
}

/** Decisions written to the current delivery's set, as the registration command writes them. */
export async function writeSet(world: CaptureWorld, volumeId: string, decisions: Array<Partial<PlannedDecision> & { captuaRecordId: number; decision: PlannedDecision["decision"] }>, user: User = world.admin) {
  const deliveryId = await currentDelivery(volumeId);
  const openings = (await rows("SELECT openings FROM capture_deliveries WHERE id = ?", deliveryId))[0].openings as number;
  const statements = buildDecisionStatements(drizzle(env.DB), {
    tenantId: DEFAULT_TEST_TENANT_ID,
    volumeId,
    deliveryId,
    openingCount: openings,
    decisions: decisions.map((d) => ({ reason: null, side: null, note: null, rotations: [], ...d })),
    userId: user.id,
    userName: user.name ?? "Fisqua reviewer",
    decisionsId: crypto.randomUUID(),
    writeId: crypto.randomUUID(),
    now: world.clock.now,
  });
  await drizzle(env.DB).batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
}

export async function status(world: CaptureWorld, ref: string): Promise<Json> {
  const request = new Request(`${HOST}/api/capture/v1/volumes/status?refs=${encodeURIComponent(ref)}`, { headers: { Authorization: `Bearer ${world.token}` } });
  const res = await handleVolumeStatus(world.deps, request);
  return ((await res.json()) as Json).volumes[0];
}

export async function decisionsAnswer(world: CaptureWorld, ref: string): Promise<{ status: number; json: Json | null }> {
  const request = new Request(`${HOST}/api/capture/v1/volumes/${encodeURIComponent(ref)}/decisions`, { headers: { Authorization: `Bearer ${world.token}` } });
  const res = await handleVolumeDecisions(world.deps, request, ref);
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

/** Puts an open pipeline run on a volume, naming and holding it. */
export async function runOn(world: CaptureWorld, volumeId: string): Promise<string> {
  const user = await createTestUser({ tenantId: DEFAULT_TEST_TENANT_ID });
  const scope = await createTestDescription({ repositoryId: world.repositoryId, descriptionLevel: "fonds" });
  const declaration = await seedDeclaration({ scopeDescriptionId: scope.id, createdBy: user.id });
  const runId = crypto.randomUUID();
  const now = world.clock.now;
  await insertRow("pipeline_runs", {
    id: runId,
    tenant_id: DEFAULT_TEST_TENANT_ID,
    user_id: user.id,
    kind: "volume_run",
    purpose: "sample",
    status: "dispatched",
    runner_image: "ghcr.io/example/runner@sha256:" + "0".repeat(64),
    script_version: "v1.0.0",
    arch: "x64",
    max_review_frac: 1,
    spec_key: `${DEFAULT_TEST_TENANT_ID}/pipeline-runs/${runId}/spec.json`,
    spec_sha256: "0".repeat(64),
    spec_url_expires_at: now + 1_000_000,
    chunk_count: 1,
    volume_count: 1,
    callback_token_hash: "0".repeat(64),
    token_expires_at: now + 3_600_000,
    created_at: now,
    dispatched_at: now,
  });
  await insertRow("pipeline_run_chunks", { id: crypto.randomUUID(), run_id: runId, tenant_id: DEFAULT_TEST_TENANT_ID, chunk_index: 0, status: "pending", created_at: now });
  await insertRow("pipeline_run_volumes", {
    id: crypto.randomUUID(),
    run_id: runId,
    tenant_id: DEFAULT_TEST_TENANT_ID,
    pipeline_volume_id: volumeId,
    declaration_id: declaration.id,
    job_index: 0,
    chunk_index: 0,
    reference_code: "x",
    tile_root: "x",
    expected_count: 1,
    resolved_recipe: "{}",
    status: "dispatched",
    flags_truncated: 0,
    created_at: now,
  });
  await env.DB.prepare("UPDATE pipeline_volumes SET held_by_run_id = ? WHERE id = ?").bind(runId, volumeId).run();
  return runId;
}

/** Runs the volume and marks it published, with the page list it was published from; returns the publication id. */
export async function publish(world: CaptureWorld, volumeId: string): Promise<string> {
  world.clock.now += 1000;
  const runId = await runOn(world, volumeId);
  const runVolume = (await rows("SELECT id FROM pipeline_run_volumes WHERE run_id = ?", runId))[0].id as string;
  const now = world.clock.now;
  await env.DB.prepare("UPDATE pipeline_publications SET superseded_at = ? WHERE pipeline_volume_id = ? AND superseded_at IS NULL").bind(now, volumeId).run();
  const id = crypto.randomUUID();
  await insertRow("pipeline_publications", {
    id,
    tenant_id: DEFAULT_TEST_TENANT_ID,
    pipeline_volume_id: volumeId,
    run_id: runId,
    run_volume_id: runVolume,
    user_id: world.admin.id,
    status: "published",
    claim_id: crypto.randomUUID(),
    canonical_url: `https://manifests.example.org/iiif/${volumeId}/manifest.json`,
    canonical_key: `iiif/${volumeId}/manifest.json`,
    manifest_sha256: "0".repeat(64),
    canonical_expect: "{}",
    delivery_id: (await currentDelivery(volumeId)) ?? null,
    claimed_at: now,
    published_at: now,
    finished_at: now,
  });
  await drizzle(env.DB).batch([publishedPagesStatement(drizzle(env.DB), { tenantId: DEFAULT_TEST_TENANT_ID, pipelineVolumeId: volumeId, publicationId: id })]);
  await env.DB.prepare("UPDATE pipeline_volumes SET state = 'published', held_by_run_id = NULL, reopened_at = NULL WHERE id = ?").bind(volumeId).run();
  world.clock.now += 1000;
  return id;
}

/** The cataloguing volume of the pipeline volume's description, with `pages` pages `<id>-p1`, `<id>-p2`, …; returns its id. */
export async function catalogue(world: CaptureWorld, volumeId: string, pages: number): Promise<string> {
  const [{ description_id: descriptionId, reference_code: code }] = await rows("SELECT description_id, reference_code FROM pipeline_volumes WHERE id = ?", volumeId);
  const [standing] = await rows("SELECT canonical_url FROM pipeline_publications WHERE pipeline_volume_id = ? AND status = 'published' AND superseded_at IS NULL", volumeId);
  const projectId = crypto.randomUUID();
  const id = `vol-${code}`;
  await insertRow("projects", { id: projectId, tenant_id: DEFAULT_TEST_TENANT_ID, name: "Test project", created_by: world.admin.id, created_at: T0, updated_at: T0 });
  await insertRow("volumes", {
    id, tenant_id: DEFAULT_TEST_TENANT_ID, project_id: projectId, name: "Test volume", reference_code: code, manifest_url: standing?.canonical_url ?? "https://manifests.example.org/x",
    page_count: pages, description_id: descriptionId, created_at: T0, updated_at: T0,
  });
  for (let n = 1; n <= pages; n += 1) {
    await insertRow("volume_pages", {
      id: `${id}-p${n}`, tenant_id: DEFAULT_TEST_TENANT_ID, volume_id: id, position: n, image_url: `https://images.example.org/${code}/${n}`,
      width: 100, height: 200, created_at: T0,
    });
  }
  return id;
}

// @version v0.12.0
