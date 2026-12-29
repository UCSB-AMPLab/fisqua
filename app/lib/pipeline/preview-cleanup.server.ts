/**
 * Media Pipeline — Deleting Capture Previews
 *
 * This module deals with the capture previews that a published volume no
 * longer needs. They are the tiles a review run made of each delivery's
 * images as captured, for capture QC and for the page check. Those of the
 * current delivery are kept while the volume is published, since its page
 * shows each original beside the page made from it; those of the
 * deliveries it replaced are read by nothing. The runner deletes them in a
 * run of kind `review_purge`, recorded in `capture_preview_cleanups` and not
 * in the run ledger: it holds no volume and moves none.
 *
 *   - `startPreviewCleanups` is the sweep's step. It closes the clean-up
 *     runs whose token has expired, and starts at most `max` new ones,
 *     each for up to `CLEANUP_VOLUMES` volumes of one workspace, oldest
 *     first, and no more than can be deleted while a signed address
 *     lasts. A run that was not started is not counted among them. A volume is taken when it is published, has no unfinished
 *     page check, is in no open clean-up run, and has previews of a
 *     replaced delivery that have not been deleted and that no review run can still be writing. A
 *     prefix is tried in `CLEANUP_ATTEMPTS` runs at most; a run GitHub
 *     refused to start is not counted. The volumes are checked again in
 *     the statement that records the run, so one reopened since it was
 *     read stops the run, which is then worked out once more. It runs in
 *     production only, as the sweep of review runs does: a database
 *     copied from production names production's previews.
 *   - `handleCleanupCallback` and `handleCleanupComplete` take the
 *     runner's reports. Both callback endpoints come here when the ledger
 *     has no run of the id. A volume's report marks each prefix it names
 *     as deleted or failed (`capture_review_runs.purge_status`), on the
 *     review runs that had ended when the clean-up was recorded; a report
 *     sent twice writes the same again. The report of the chunk closes
 *     the run, and a report on a closed run is refused.
 *
 * A review run writes to the prefix of its delivery, so none is started
 * while an open clean-up run names it (`review-run.server.ts`).
 *
 * The prefixes come from `readReviewPurges`, which takes a row only when
 * its prefix is the one built here from the workspace and the delivery.
 *
 * @version v0.12.0
 */
import { eq, sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BatchItem } from "drizzle-orm/batch";
import { tenants } from "../../db/schema";
import type { Tenant } from "../../context";
import { scriptVersionAtLeast } from "../capture/review-run.server";
import { hasCapability, withFederationCapabilities } from "../tenant";
import {
  conflict,
  invalidBody,
  invalidToken,
  rawBatchItem,
  sha256Hex,
  tokenExpired,
  type CallbackDeps,
} from "./callback.server";
import { chunkCompleteBodySchema, chunkIdempotencyKey, cleanupCallbackBodySchema } from "./callback-body";
import {
  postChunkDispatch,
  readDispatchSettings,
  readReviewPurges,
  ROTATE_AND_PURGE_FROM,
  StartRunRefusal,
  type DispatchSettings,
  type PipelineDispatchEnv,
  type PipelineRunConfig,
} from "./dispatch.server";
import { runnerKeyStoreName } from "./key-store";
import { RunSpecError, validateAnyRunSpec, type PurgeRunSpec } from "./run-spec";
import { pipelineKey, publishRunSpec, type PipelineSpecStore } from "./store.server";
import { resolveTenantDestination, TenantDestinationError } from "./tenant-destination.server";
import { mintRunToken, parseBearer, PRESIGN_MAX_SECONDS, runLifetimes, verifyRunToken } from "./token.server";

/** Volumes one clean-up run takes. */
export const CLEANUP_VOLUMES = 50;
/** Runs that try to delete one prefix. */
export const CLEANUP_ATTEMPTS = 5;
/** Workspaces one sweep looks at. */
const CLEANUP_TENANTS = 10;
/** The most D1 queries one sweep's step makes for a run it starts. */
export const CLEANUP_MAX_QUERIES = 40;

export interface PreviewCleanupDeps {
  db: DrizzleD1Database<any>;
  env: PipelineDispatchEnv & object;
  specStore: PipelineSpecStore;
  fetchImpl: typeof fetch;
  config: PipelineRunConfig | null;
  now: () => number;
  newId: () => string;
}

interface CleanupVolume {
  id: string;
  prefixes: string[];
}

/**
 * A volume whose previews can be deleted, over a `pipeline_volumes` row
 * aliased `v`: published, with no unfinished check, in no open clean-up.
 */
const cleanableSql = (tenantId: SQL, now: number) => sql`v.state = 'published'
  AND NOT EXISTS (SELECT 1 FROM pipeline_page_checks c WHERE c.tenant_id = ${tenantId} AND c.pipeline_volume_id = v.id
    AND c.origin = 'run' AND c.finished_at IS NULL AND c.superseded_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM capture_preview_cleanups k JOIN json_each(k.volumes) kv ON json_extract(kv.value, '$.id') = v.id
    WHERE k.tenant_id = ${tenantId} AND k.token_revoked_at IS NULL AND k.token_expires_at > ${now})
  AND EXISTS (SELECT 1 FROM capture_review_runs q JOIN capture_deliveries d ON d.tenant_id = ${tenantId} AND d.id = q.delivery_id AND d.state = 'superseded'
    WHERE q.tenant_id = ${tenantId} AND q.pipeline_volume_id = v.id
    AND q.purge_status IS NOT 'purged' AND q.purge_attempts < ${CLEANUP_ATTEMPTS})
  AND NOT EXISTS (SELECT 1 FROM capture_review_runs q JOIN pipeline_runs r ON r.id = q.run_id AND r.tenant_id = q.tenant_id
    WHERE q.tenant_id = ${tenantId} AND q.pipeline_volume_id = v.id AND r.token_revoked_at IS NULL AND r.token_expires_at > ${now})`;

/** The sweep's step (module header). */
export async function startPreviewCleanups(deps: PreviewCleanupDeps, opts: { max: number; budget?: () => number }): Promise<{ started: number }> {
  const { db, env } = deps;
  const now = deps.now();
  const left = opts.budget ?? (() => Number.POSITIVE_INFINITY);
  // Across tenants by design: a token's expiry is the same for every one.
  await db.run(sql`UPDATE capture_preview_cleanups SET status = 'error', token_revoked_at = ${now}, completed_at = ${now},
      error = COALESCE(error, '{"class":"token_expired"}')
    WHERE token_revoked_at IS NULL AND token_expires_at <= ${now}`);
  if (env.PIPELINE_ENVIRONMENT !== "production" || deps.config === null) return { started: 0 };
  let settings: DispatchSettings;
  try {
    settings = await readDispatchSettings(env);
  } catch (err) {
    if (err instanceof StartRunRefusal) return { started: 0 };
    throw err;
  }
  if (!scriptVersionAtLeast(settings.scriptVersion, ROTATE_AND_PURGE_FROM)) return { started: 0 };

  // Across tenants by design; each run is then started under its own.
  const due = await db.all<{ tenant_id: string }>(sql`SELECT v.tenant_id FROM pipeline_volumes v
    WHERE ${cleanableSql(sql`v.tenant_id`, now)}
    GROUP BY v.tenant_id ORDER BY MIN(v.updated_at), v.tenant_id LIMIT ${CLEANUP_TENANTS}`);
  let started = 0;
  for (const row of due) {
    if (started >= opts.max || left() < CLEANUP_MAX_QUERIES) break;
    try {
      if (await startCleanup(deps, settings, row.tenant_id)) started += 1;
    } catch (err) {
      console.error(`preview clean-up: tenant ${row.tenant_id}: ${err instanceof Error ? err.name : "error"}`);
    }
  }
  return { started };
}

/** Starts one workspace's clean-up run; false when it cannot have one now, or it could not be sent. */
async function startCleanup(deps: PreviewCleanupDeps, settings: DispatchSettings, tenantId: string): Promise<boolean> {
  const { db, env } = deps;
  const stored = (await db.select().from(tenants).where(eq(tenants.id, tenantId)).get()) as Tenant | undefined;
  if (!stored) return false;
  const tenant = await withFederationCapabilities(db, stored);
  if (!hasCapability(tenant, "media_pipeline")) return false;
  let destination: Awaited<ReturnType<typeof resolveTenantDestination>>;
  try {
    destination = await resolveTenantDestination(db, tenant, env);
  } catch (err) {
    if (err instanceof TenantDestinationError) return false;
    throw err;
  }
  if (destination.reviewTilesBucket === null) return false;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const now = deps.now();
    const read = await db.all<{ id: string; pages: number }>(sql`SELECT v.id, v.expected_count AS pages FROM pipeline_volumes v
      WHERE v.tenant_id = ${tenantId} AND ${cleanableSql(sql`${tenantId}`, now)} ORDER BY v.updated_at, v.id LIMIT ${CLEANUP_VOLUMES}`);
    const prefixes = await readReviewPurges(db, tenant, read.map((v) => v.id), CLEANUP_ATTEMPTS);
    const volumes: CleanupVolume[] = read.flatMap((v) => (prefixes.has(v.id) ? [{ id: v.id, prefixes: prefixes.get(v.id)! }] : []));
    if (volumes.length === 0) return false;

    // As many of them, oldest first, as can be deleted while a signed address lasts.
    const pages = new Map(read.map((v) => [v.id, Number(v.pages)]));
    const lifetimesOf = (count: number) => {
      const images = volumes.slice(0, count).reduce((n, v) => n + pages.get(v.id)!, 0);
      return runLifetimes(now, { totalImages: images, jobImageCounts: [images], chunkCount: 1 }, deps.config!.reviewLifetime);
    };
    while (volumes.length > 1 && lifetimesOf(volumes.length).specUrlExpiresAt - now > PRESIGN_MAX_SECONDS * 1000) volumes.pop();
    const lifetimes = lifetimesOf(volumes.length);
    const id = deps.newId();
    const minted = await mintRunToken();
    const base = `${(env.PIPELINE_CALLBACK_ORIGIN as string).replace(/\/+$/, "")}/api/pipeline/runs/${id}`;
    const spec: PurgeRunSpec = {
      spec_version: 1,
      run_id: id,
      tenant_id: tenantId,
      kind: "review_purge",
      created_at: new Date(now).toISOString(),
      regenerates_run_id: null,
      runner: { image: settings.runnerImage, script_version: settings.scriptVersion, arch: "x64" },
      callback: {
        url_template: `${base}/volumes/{volume_id}/callback`,
        complete_url: `${base}/complete`,
        token_expires_at: new Date(lifetimes.tokenExpiresAt).toISOString(),
        token: minted.token,
      },
      max_review_frac: 1,
      destination: {
        backend: "b2",
        endpoint: destination.deliveryEndpoint,
        tiles_bucket: destination.tilesBucket,
        tiles_prefix: destination.tilesPrefix,
        image_base_url: destination.imageBaseUrl,
        ocr_bucket: destination.tilesBucket,
        ocr_prefix: destination.ocrPrefix,
        credentials_ref: runnerKeyStoreName(tenantId, settings.environment),
      },
      working: {
        backend: "b2",
        endpoint: env.PIPELINE_WORKING_S3_ENDPOINT as string,
        bucket: env.PIPELINE_WORKING_BUCKET as string,
        prefix: pipelineKey.workingPrefix(tenantId, id),
      },
      review: { backend: "b2", endpoint: destination.deliveryEndpoint, bucket: destination.reviewTilesBucket },
      jobs: [{ job_index: 0, volume_ids: volumes.map((v) => v.id) }],
      volumes: volumes.map((v) => ({ volume_id: v.id, review_purge: v.prefixes })),
    };
    try {
      validateAnyRunSpec(spec);
    } catch (err) {
      if (!(err instanceof RunSpecError)) throw err;
      console.error(`preview clean-up: spec refused (tenant ${tenantId}): ${err.problems.map((p) => `${p.path} ${p.rule}`).join(", ")}`);
      return false;
    }
    const json = JSON.stringify(spec);
    const list = JSON.stringify(volumes);
    await db.run(sql`INSERT INTO capture_preview_cleanups (id, tenant_id, status, callback_token_hash, token_expires_at, spec_sha256, volumes, created_at)
      SELECT ${id}, ${tenantId}, 'pending', ${minted.hash}, ${lifetimes.tokenExpiresAt}, ${await sha256Hex(new TextEncoder().encode(json))}, ${list}, ${now}
      WHERE (SELECT COUNT(*) FROM json_each(${list}) j JOIN pipeline_volumes v ON v.id = json_extract(j.value, '$.id')
        WHERE v.tenant_id = ${tenantId} AND ${cleanableSql(sql`${tenantId}`, now)}) = ${volumes.length}`);
    const claimed = await db.get<{ ok: number }>(sql`SELECT 1 AS ok FROM capture_preview_cleanups WHERE tenant_id = ${tenantId} AND id = ${id}`);
    if (!claimed) continue;
    return dispatchCleanup(deps, tenantId, id, json, lifetimes.specUrlExpiresAt);
  }
  return false;
}

/**
 * Stores the spec and asks GitHub for the run. A run that cannot start is
 * closed, its prefixes are not counted as tried, and the answer is false.
 */
async function dispatchCleanup(deps: PreviewCleanupDeps, tenantId: string, id: string, json: string, specUrlExpiresAt: number): Promise<boolean> {
  const { db } = deps;
  const close = (error: Record<string, unknown>) =>
    db.run(sql`UPDATE capture_preview_cleanups SET status = 'error', token_revoked_at = ${deps.now()}, completed_at = ${deps.now()}, error = ${JSON.stringify(error)}
      WHERE tenant_id = ${tenantId} AND id = ${id} AND token_revoked_at IS NULL`);
  let specUrl: string;
  try {
    specUrl = (await publishRunSpec(deps.specStore, tenantId, id, json, specUrlExpiresAt, deps.now())).url;
  } catch {
    await close({ class: "dispatch", stage: "spec_store" });
    return false;
  }
  const result = await postChunkDispatch(deps.env, deps.fetchImpl, deps.now(), { runId: id, specUrl, chunkIndex: 0, chunkCount: 1 });
  const status = result.httpStatus;
  if (!result.sent || (status !== null && status >= 400 && status < 500)) {
    await close({ class: "dispatch", status });
    return false;
  }
  // Any other answer may have started it: the run stays open until its token expires.
  await db.batch([
    rawBatchItem(
      db,
      sql`UPDATE capture_preview_cleanups SET status = 'dispatched', dispatched_at = ${deps.now()},
          error = ${status === 204 ? null : JSON.stringify({ class: "dispatch", status })}
        WHERE tenant_id = ${tenantId} AND id = ${id} AND status = 'pending'`,
    ),
    rawBatchItem(
      db,
      sql`UPDATE capture_review_runs SET purge_attempts = purge_attempts + 1
        WHERE tenant_id = ${tenantId} AND (pipeline_volume_id, review_prefix) IN (
          SELECT json_extract(j.value, '$.id'), p.value FROM capture_preview_cleanups k, json_each(k.volumes) j, json_each(j.value, '$.prefixes') p
          WHERE k.tenant_id = ${tenantId} AND k.id = ${id})`,
    ),
  ] as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  return true;
}

// ---------------------------------------------------------------------------
// The runner's reports
// ---------------------------------------------------------------------------

interface CleanupRow {
  id: string;
  tenant_id: string;
  callback_token_hash: string;
  token_expires_at: number;
  token_revoked_at: number | null;
  volumes: string;
  created_at: number;
}

interface Report {
  raw: Uint8Array;
  now: number;
}

type Opened = { row: CleanupRow; volumes: CleanupVolume[]; body: unknown } | Response;

/** The clean-up run the request's token belongs to, open, and the report's JSON; else the answer. */
async function open(deps: Pick<CallbackDeps, "db">, request: Request, runId: string, report: Report): Promise<Opened> {
  const { db } = deps;
  // By id alone, as the ledger's runs are: the token, not a session, says whose it is.
  const row = await db.get<CleanupRow>(sql`SELECT id, tenant_id, callback_token_hash, token_expires_at, token_revoked_at, volumes, created_at
    FROM capture_preview_cleanups WHERE id = ${runId}`);
  const check = await verifyRunToken(
    row ? { hash: row.callback_token_hash, expiresAt: Number(row.token_expires_at) } : null,
    parseBearer(request.headers.get("Authorization")),
    report.now,
  );
  if (check === "invalid" || !row) return invalidToken();
  if (check === "expired") return tokenExpired();
  if (row.token_revoked_at !== null) return conflict("run_closed");
  try {
    return { row, volumes: JSON.parse(row.volumes) as CleanupVolume[], body: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(report.raw)) };
  } catch {
    return invalidBody("malformed_json");
  }
}

const accepted = () => Response.json({ accepted: true, run_status: "running", halted: false }, { headers: { "Cache-Control": "no-store" } });

/** The runner's report of one volume (module header). */
export async function handleCleanupCallback(
  deps: Pick<CallbackDeps, "db">,
  request: Request,
  params: { runId: string; volumeId: string },
  report: Report,
): Promise<Response> {
  const opened = await open(deps, request, params.runId, report);
  if (opened instanceof Response) return opened;
  const { row } = opened;
  const volume = opened.volumes.find((v) => v.id === params.volumeId);
  if (!volume) return Response.json({ error: "unknown_volume" }, { status: 404 });
  const read = cleanupCallbackBodySchema.safeParse(opened.body);
  if (!read.success) return invalidBody(read.error.issues.map((i) => i.path.join(".")).join(","));
  const body = read.data;
  if (body.run_id !== params.runId) return invalidBody("run_id");
  if (body.volume_id !== params.volumeId) return invalidBody("volume_id");
  if (request.headers.get("Idempotency-Key") !== `${body.run_id}:${body.volume_id}:${body.attempt}`) return invalidBody("idempotency_key");
  const { status, prefixes, failed } = body.review_purge;
  if (prefixes.some((p) => !volume.prefixes.includes(p)) || failed.some((f) => !prefixes.includes(f.prefix))) return invalidBody("review_purge.prefixes");
  if (status !== "not_reached") {
    const failures = JSON.stringify(failed.map((f) => f.prefix));
    await deps.db.run(sql`UPDATE capture_review_runs SET
        purge_status = CASE WHEN review_prefix IN (SELECT value FROM json_each(${failures})) THEN 'failed' ELSE 'purged' END,
        purged_at = CASE WHEN review_prefix IN (SELECT value FROM json_each(${failures})) THEN NULL ELSE ${report.now} END
      WHERE tenant_id = ${row.tenant_id} AND pipeline_volume_id = ${volume.id} AND purge_status IS NOT 'purged'
        AND review_prefix IN (SELECT value FROM json_each(${JSON.stringify(prefixes)}))
        AND run_id IN (SELECT r.id FROM pipeline_runs r WHERE r.tenant_id = ${row.tenant_id}
          AND MIN(COALESCE(r.token_revoked_at, r.token_expires_at), r.token_expires_at) <= ${row.created_at})`);
  }
  return accepted();
}

/** The report of the run's one chunk, which closes it (module header). */
export async function handleCleanupComplete(deps: Pick<CallbackDeps, "db">, request: Request, params: { runId: string }, report: Report): Promise<Response> {
  const opened = await open(deps, request, params.runId, report);
  if (opened instanceof Response) return opened;
  const read = chunkCompleteBodySchema.safeParse(opened.body);
  if (!read.success) return invalidBody(read.error.issues.map((i) => i.path.join(".")).join(","));
  const body = read.data;
  if (body.run_id !== params.runId) return invalidBody("run_id");
  if (request.headers.get("Idempotency-Key") !== chunkIdempotencyKey(body)) return invalidBody("idempotency_key");
  if (body.chunk_index !== 0) return invalidBody("chunk_index");
  const lost = body.unreported_volume_ids.length;
  if (body.unreported_volume_ids.some((id) => !opened.volumes.some((v) => v.id === id))) return invalidBody("volume_not_in_chunk");
  const status = lost > 0 ? "error" : "completed";
  await deps.db.run(sql`UPDATE capture_preview_cleanups SET status = ${status}, token_revoked_at = ${report.now}, completed_at = ${report.now},
      error = ${lost > 0 ? JSON.stringify({ class: "unreported", volumes: lost }) : null}
    WHERE tenant_id = ${opened.row.tenant_id} AND id = ${opened.row.id} AND token_revoked_at IS NULL`);
  return Response.json({ accepted: true, run_status: status }, { headers: { "Cache-Control": "no-store" } });
}

// @version v0.12.0
