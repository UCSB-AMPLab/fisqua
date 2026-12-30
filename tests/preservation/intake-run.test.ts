/**
 * Tests — the preservation intake run, from the tick to the registry
 *
 * This suite drives `runPreservationIntakeTick` and the runner's report
 * through the existing per-volume callback route
 * (`handleVolumeCallback`), against seeded capture rows, a stub GitHub
 * and the test spec bucket. It pins:
 *
 *   - a volume whose capture QC hold has lifted, in a federation with
 *     preservation on and a destination, gets one `preserve_volume` run
 *     (no purpose, no user), one chunk and one intake row for version 1
 *     of its object, a published spec the validator accepts, and one
 *     dispatch; a second tick starts none; a federation without
 *     preservation and a volume with a retake outstanding get none;
 *   - the spec names the object `<collection prefix>/<code>`, the version
 *     after the registry's head, the person who released the volume as
 *     its user, the secrets by name, the second copy at `<root>/<object
 *     id>/`, and `capture_manifest_body` null;
 *   - the report is authenticated as every callback is: a wrong token is
 *     401 and writes nothing; a `done` report registers object, version,
 *     two copies and five events, and its replay answers the stored
 *     response, at the run's own volume only (another volume's URL is
 *     404); a report that disagrees with the spec is 400 and writes
 *     nothing;
 *   - a `second_copy_failed` report registers the version with its
 *     canonical copy, and the next tick starts exactly one `copy_only`
 *     run of that version from the first run's spec, after its gap; the
 *     attempts stop at the cap, and an operator's request starts them
 *     again; a copy retry that succeeds adds the Dropbox copy at the head;
 *     a copy retry writes to the federation's Dropbox root and namespace
 *     as they stand when it starts, and registers the copy there; a
 *     version whose version before is registered only under another
 *     root is not started, and after the root moves to an empty folder
 *     the new root gets v1 first, then v2; versions declined on every
 *     tick never hold back a later retry, and versions declined for a
 *     reason of their own (a spec the store does not hold) are left out
 *     of later ticks, so even more of them than a tick reads never hold
 *     back a later retry for more than a tick or two, and an operator's
 *     request for such a version has it tried again;
 *   - a report that lists a Dropbox copy from a run whose Dropbox root
 *     namespace is not the federation's now is held for review and
 *     registers nothing; one from a run in the namespace the federation
 *     records is taken, and so is a failed second copy, which lists no
 *     Dropbox copy;
 *   - a Dropbox copy records its namespace; after the namespace changes
 *     with the path unchanged, a v2 whose second copy fails waits, v1 is
 *     copied into the new namespace as another copy at the same path,
 *     then v2; a v1 whose full run finished done at the old root is
 *     copied to the new one; a namespace change between the report's
 *     check and its batch holds the run for review in the batch and
 *     registers nothing; a root change between building a full run's
 *     spec and its claim starts nothing, and the next tick writes to the
 *     new root; a run whose row does not record its namespace is held or
 *     registered by the namespace its stored spec names;
 *   - a federation whose Dropbox namespace is of the wrong form is left
 *     out before any version is read; a copy-only spec that a deployment
 *     setting makes invalid (an http callback origin) records no decline,
 *     and the next tick with the setting right starts the retry;
 *   - a new personal-space copy at the path of a team copy whose id was
 *     derived without its namespace registers with an id of its own; a
 *     stale rerun's report at an old destination is refused and leaves
 *     the row that holds the version, and its copy retry, as they were;
 *     copy attempts are counted per destination; a retry of a version
 *     written with no second copy takes the Dropbox token the
 *     federation's secret prefix names; a version whose copy at the
 *     current destination was retired gets no retry; a spec store that
 *     cannot be read records no decline, and one with no binding is
 *     reported unavailable, not as a missing spec; each query binds a
 *     fixed number of parameters however many federations are left
 *     out;
 *   - a spec store whose `get` or body read fails leaves a legacy row's
 *     namespace unknown: a report that lists no Dropbox copy is taken and
 *     registers its canonical copy, one that lists a Dropbox copy is
 *     held as of an unknown namespace; in the tick, a body read that
 *     fails stops only the copy retries, records no decline, and a new
 *     delivery's run still starts;
 *   - a tick starts a waiting copy retry before new runs take every slot,
 *     within the same cap, and closes only preservation runs whose token
 *     expired;
 *   - a `failed` report of class `destination` at stage `canonical` is
 *     held for review with the object root a partial version may sit at,
 *     registers nothing, and no run of the volume starts until it is
 *     cleared; any other failure is retried after its gap;
 *   - a later delivery whose masters changed gives version 2 of the same
 *     object, whose report moves the head and both copies; one whose
 *     masters and capture states did not is recorded as considered and
 *     gets no run; one whose capture states alone changed gets a version
 *     whose message records a correction; an object
 *     registered from an inventory (no master set recorded) gets the next
 *     version; an object registered for the code under another id refuses
 *     the delivery;
 *   - a `done` report for the version already registered, with the same
 *     inventory (a rerun of the full run after `second_copy_failed`), adds
 *     the Dropbox copy and the checks once; with another inventory it is
 *     refused and the run is held for review;
 *   - a dispatch that got no answer holds the volume (`dispatch_unknown`),
 *     takes its run's callback, and is held for review once its token
 *     expires with nothing reported; a dispatch GitHub refused is
 *     `aborted` and retried;
 *   - a report whose registration writes nothing (the object's head moved
 *     while the runner ran) is answered 409 and its run held for review,
 *     and a replay between the batch and the read-back gets that outcome;
 *   - the volume's holder is the run that claimed it last: a copy-only
 *     retry, or a changed delivery's full run, closes the volume's earlier
 *     open runs, whose later reports get 409 `run_closed`; a report from a
 *     run that is not the holder is refused even with its token open, and
 *     one whose run loses the hold between the check and its batch writes
 *     nothing; the chunk report of a run that is not the holder writes
 *     nothing;
 *   - a report's `detail.warnings` are stored with the intake run and
 *     change nothing registered;
 *   - deliveries the tick declines and that stay as they are (an object
 *     registered under another id) are recorded as considered with their
 *     reason, so twenty-one of them never keep a newer delivery from
 *     starting in the same tick;
 *   - a dispatched run whose callback never arrives, at its token's expiry
 *     or on a chunk report that does not list its volume, is held for
 *     review and starts no other run, since the runner may have written
 *     part of the version;
 *   - a capture QC change on a delivery after its version was reported
 *     (an approved opening excluded) makes the delivery eligible again,
 *     and its round is written as a correction;
 *   - a tick whose candidates were read before another tick's attempt
 *     failed starts nothing past the attempt limit: the claim counts the
 *     attempts and the gap again;
 *   - the capture QC revision a run or a considered mark records is the
 *     one its decisions were read at: a QC change between the read and
 *     the claim, or between the read and the mark, makes the start write
 *     nothing, and the next tick reads the new decisions;
 *   - overlapping ticks start no copy retry past its attempt limit;
 *   - when the head moved on before a second copy was retried, the
 *     retries copy the earliest version the Dropbox copy lacks, one at a
 *     time, each advancing the copy's head seen, until it reaches the
 *     head, and a waiting version is released when the chain reaches it;
 *   - a report whose copy checks do not give the runner's
 *     `hashed_scope` and `earlier_versions_checked` is refused;
 *   - a v2 whose second copy failed while the object's Dropbox copy is
 *     not at v1 waits (`second_copy_waiting`): its canonical copy is
 *     registered, no copy retry starts and none is spent, and once a
 *     Dropbox copy at v1 is registered the next tick starts its copy-only
 *     run; when that copy is registered by `fisqua preservation register`
 *     with a `dropbox:` location, run here against the binding over a
 *     Dropbox folder held in memory, the waiting v2 resumes the same way;
 *   - while the preservation hold (migration 0147) is set, a tick starts
 *     no run and no copy retry, and a hold set between the tick's check
 *     and its claim makes the claim write nothing; a volume callback and
 *     a chunk report of a preservation run are answered 503
 *     `preservation_held` and write nothing, an expired token included,
 *     and so does a report whose batch runs after the hold was set; once
 *     the hold is lifted the same report is taken, as its run's first
 *     attempt; a held tick's log line says it was held, not its counts;
 *   - a hold set while a tick is under way: a run or copy retry claimed
 *     before it is not dispatched and is taken back, so the next tick
 *     starts it as its first attempt with no decline recorded; a
 *     dispatch that GitHub answers after the hold was set writes nothing
 *     more, and the run's report is taken once the hold is lifted; a
 *     report or chunk report whose batch the hold suppressed is answered
 *     503 from the batch's own result, even when the hold is lifted
 *     before the read-back; an expired token met after the route's check
 *     closes nothing and is answered 503;
 *   - a hold set while the installation token for a dispatch is fetched
 *     sends no dispatch, and the claim is taken back; while the hold is
 *     set, no preservation run is closed, revoked or held for review by
 *     the scheduled sweep, a workspace's expiry or the tick (a hold set
 *     after the tick's check included), and other runs close as before;
 *   - processing and review runs expire with no hold table, in the
 *     scheduled sweep and a workspace's expiry, and an expired processing
 *     callback is answered 401: only the preservation statement names the
 *     hold, and it fails there; the sweep still ingests flags and
 *     resolves publications, then throws the preservation expiry's
 *     failure;
 *   - a dispatch check that fails sends nothing and takes the claim back,
 *     so the next tick starts the run as its first attempt; when the
 *     take-back fails too, the claim stays as it is and both errors are
 *     logged by name;
 *   - a claim the hold stops before anything is sent is taken back and
 *     counts as no attempt: when the first hold read after the claim
 *     fails (the read's error is thrown), when the hold is set before a
 *     failed spec store's batch, and when it is set while a token that
 *     cannot be minted is fetched (the tick is held);
 *   - a whole hold cycle (set and lifted) between an operation's start
 *     and its write makes the write do nothing, by the hold's
 *     generation: a volume callback, a chunk report and an expired
 *     token's closure answer 503, a claim leaves the tick held with no
 *     decline counted, and a dispatch whose token was fetched across the
 *     cycle is not sent and its claim is taken back;
 *   - while the hold is set, the tick marks no delivery considered and
 *     records no copy-retry decline, and ends held;
 *   - a Worker that runs before migration 0147 refuses: with no hold
 *     table the tick and a preservation callback fail (the route answers
 *     500, which the runner retries) and write nothing;
 *   - a copy-only spec refused for the federation's secret names (a
 *     prefix the runner reserves) leaves the federation out of the rest
 *     of the tick, so more of its versions than a tick reads do not keep
 *     a later federation's retry from starting in that tick, and nothing
 *     is recorded, so its versions are tried once the prefix is
 *     corrected; a copy-only spec refused for the version's own spec
 *     declines that version alone.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { createHash } from "node:crypto";
import {
  applyMigrations,
  cleanDatabase,
  seedFederations,
  DEFAULT_TEST_FEDERATION_ID,
  DEFAULT_TEST_TENANT_ID,
  SECOND_TEST_FEDERATION_ID,
  PRESERVATION_HOLD_DDL,
} from "../helpers/db";
import { createTestDescription } from "../helpers/descriptions";
import { createTestRepository } from "../helpers/repositories";
import { createTestUser } from "../helpers/auth";
import {
  githubAppEnv,
  insertRow,
  seedTenantDestination,
  withTokenExchange,
  TEST_DELIVERY_ENDPOINT,
  TEST_MASTERS_BUCKET,
} from "../helpers/media-pipeline";
import { clearGitHubAppCaches } from "../../app/lib/pipeline/github-app.server";
import { getPipelineSpecStore, pipelineKey } from "../../app/lib/pipeline/store.server";
import { handleChunkComplete, handleVolumeCallback } from "../../app/lib/pipeline/callback.server";
import { runPipelineSweep } from "../../app/lib/pipeline/sweep.server";
import { expirePreservationRuns, expireRun } from "../../app/lib/pipeline/run-state.server";
import { mintRunToken } from "../../app/lib/pipeline/token.server";
import { validatePreserveVolumeSpec, type PreserveVolumeSpec } from "../../app/lib/pipeline/run-spec";
import {
  COPY_RETRY_GAPS_MS,
  COPY_RETRY_MAX_ATTEMPTS,
  INTAKE_CANDIDATE_PAGE,
  INTAKE_CANDIDATE_PAGES,
  INTAKE_MAX_ATTEMPTS,
  INTAKE_STARTS_PER_TICK,
  INTAKE_RETRY_GAPS_MS,
  INTAKE_TOKEN_MS,
  intakeDepsFor,
  intakeTickLine,
  registryId,
  runPreservationIntakeTick,
  SpecStoreUnavailable,
  type IntakeDeps,
  type PreserveCallbackBody,
} from "../../app/lib/preservation/intake.server";
import { buildInventory, serialiseInventory } from "../../app/lib/preservation/ocfl/build";
import { OBJECT_DECLARATION, STORAGE_ROOT_DECLARATION } from "../../app/lib/preservation/ocfl/declarations";
import { LAYOUT_CONFIG_PATH, OCFL_LAYOUT_FILE, layoutConfigJson, ocflLayoutJson } from "../../app/lib/preservation/ocfl/layout";
import { sidecarText } from "../../app/lib/preservation/ocfl/sidecar";
import type { BagObject, BagStore } from "../../scripts/lib/preservation-cli/rclone";
import { parseRegisterArgs, runPreservationRegister } from "../../scripts/lib/preservation-cli/register";

type Json = Record<string, any>;
const ORIGIN = "https://fisqua.test";
const ROOT = "neogranadina/";
const CODE = "co-ahr-not-t009";
const OCFL_ID = `co-ahr/${CODE}`;
const PRESERVATION_BUCKET = "test-preservation";
const SECRET_PREFIX = "PRESERVATION_TESTFED";
const T0 = Date.UTC(2026, 10, 28, 12, 0, 0);
const digest = (label: string) => createHash("sha256").update(label).digest("hex");

let appEnv: Record<string, string>;
let clock = T0;
let sent: Json[] = [];
let volumeOf = "";
let descriptionId = "";
let deciderId = "";
let repositoryId = "";
let seq = 0;
/** What the stub GitHub answers a dispatch with; 0 stands for a request that got no answer. */
let dispatchStatus = 204;

async function all<T = Json>(query: string, ...binds: unknown[]): Promise<T[]> {
  return (await env.DB.prepare(query).bind(...binds).all<T>()).results;
}
async function first<T = Json>(query: string, ...binds: unknown[]): Promise<T> {
  return (await env.DB.prepare(query).bind(...binds).first<T>()) as T;
}
const count = async (table: string) => (await first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)).n;

function testEnv(overrides: Record<string, unknown> = {}) {
  return {
    ...env,
    ...appEnv,
    PIPELINE_SCRIPT_VERSION: "v1.6.0",
    PIPELINE_WORKING_S3_ENDPOINT: TEST_DELIVERY_ENDPOINT,
    ...overrides,
  } as any;
}

function deps(overrides: Record<string, unknown> = {}): IntakeDeps {
  const e = testEnv(overrides);
  const dispatch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body ?? "{}")));
    if (dispatchStatus === 0) throw new TypeError("network error");
    return new Response(null, { status: dispatchStatus });
  }) as typeof fetch;
  return {
    db: drizzle(env.DB),
    env: e,
    specStore: getPipelineSpecStore(e),
    readSpec: async (key) => (await env.SPEC_BUCKET.get(key))?.text() ?? null,
    fetchImpl: withTokenExchange(dispatch),
    now: () => clock,
    newId: () => crypto.randomUUID(),
  };
}

/** A delivery of the volume: images by record, every record approved, the earlier delivery superseded. */
async function deliver(
  images: Array<{ record: number; name: string; take?: string }>,
  opts: { rejected?: number; excluded?: number[]; volume?: string; code?: string } = {},
) {
  const id = crypto.randomUUID();
  const volumeOf_ = volumeOf;
  if (opts.volume) volumeOf = opts.volume;
  try {
    return await deliverTo(id, images, opts);
  } finally {
    volumeOf = volumeOf_;
  }
}

async function deliverTo(
  id: string,
  images: Array<{ record: number; name: string; take?: string }>,
  opts: { rejected?: number; excluded?: number[]; code?: string },
) {
  const CODE_ = opts.code ?? CODE;
  const previous = await first<{ id: string } | null>(
    "SELECT id FROM capture_deliveries WHERE tenant_id = ? AND pipeline_volume_id = ? AND state = 'registered'",
    DEFAULT_TEST_TENANT_ID, volumeOf,
  );
  if (previous) {
    await env.DB.prepare("UPDATE capture_deliveries SET state = 'superseded', superseded_by = ?, superseded_at = ? WHERE tenant_id = ? AND id = ?")
      .bind(id, clock, DEFAULT_TEST_TENANT_ID, previous.id).run();
  }
  const records = [...new Set(images.map((i) => i.record))];
  await insertRow("capture_deliveries", {
    tenant_id: DEFAULT_TEST_TENANT_ID, id, route: "file", scanner_id: null, reference_code: CODE_, pipeline_volume_id: volumeOf,
    body_sha256: digest(`body ${id}`), state: "registered", problems: "[]", answer_status: 200, answer_body: "{}",
    records: JSON.stringify(records.map((r, k) => ({ captuaRecordId: r, sequence: k + 1, status: "in_review" }))),
    openings: records.length, rejected_records: opts.rejected ?? 0, received_at: clock, seq: ++seq,
  });
  for (const i of images) {
    await insertRow("capture_images", {
      id: crypto.randomUUID(), tenant_id: DEFAULT_TEST_TENANT_ID, delivery_id: id, captua_record_id: i.record,
      capture_id: `cap-${i.name}`, role: "single", page_key: i.name, capture_key: `${ROOT}${CODE_}/captures/${i.name}.cr3`,
      capture_sha256: digest(`capture ${i.name}${i.take ?? ""}`), capture_bytes: 10, record_status: "in_review",
    });
  }
  await insertRow("capture_qc_sets", {
    tenant_id: DEFAULT_TEST_TENANT_ID, delivery_id: id, pipeline_volume_id: volumeOf, decisions_id: crypto.randomUUID(),
    decided_at: clock, revision: 1, opening_count: records.length, decided_count: records.length,
    approved_count: records.filter((r) => !opts.excluded?.includes(r)).length, rejected_count: 0,
    excluded_count: records.filter((r) => opts.excluded?.includes(r)).length, notes_bytes: 0, state: "approved",
    state_entered_at: clock, write_id: crypto.randomUUID(),
  });
  for (const r of records) {
    await insertRow("capture_qc_decisions", {
      tenant_id: DEFAULT_TEST_TENANT_ID, delivery_id: id, captua_record_id: r, decision: opts.excluded?.includes(r) ? "excluded" : "approved",
      decided_by: deciderId, decided_by_name: "Test Reviewer", decided_at: clock, set_revision: 1,
    });
  }
  return id;
}

async function enablePreservation(on = true) {
  await env.DB.prepare(
    "UPDATE federations SET preservation_enabled = ?, preservation_bucket = ?, preservation_endpoint = ?, " +
      "preservation_second_copy_type = 'dropbox', preservation_second_copy_root = 'Test Root', preservation_secret_prefix = ? WHERE id = ?",
  ).bind(on ? 1 : 0, PRESERVATION_BUCKET, TEST_DELIVERY_ENDPOINT, SECRET_PREFIX, DEFAULT_TEST_FEDERATION_ID).run();
}

async function specOf(runId: string): Promise<PreserveVolumeSpec> {
  const text = await (await env.SPEC_BUCKET.get(pipelineKey.spec(DEFAULT_TEST_TENANT_ID, runId)))!.text();
  return validatePreserveVolumeSpec(JSON.parse(text));
}

async function runs() {
  return all<{ id: string; kind: string; purpose: string | null; user_id: string | null }>(
    "SELECT id, kind, purpose, user_id FROM pipeline_runs ORDER BY created_at, id",
  );
}

function reportFor(
  spec: PreserveVolumeSpec,
  status: PreserveCallbackBody["status"] = "done",
  opts: { inventoryOf?: string; copies?: "both" | "none"; bucketHead?: { name: string; inventoryOf: string } } = {},
): PreserveCallbackBody {
  const v = spec.volumes[0];
  const n = Number(v.object.version.slice(1));
  const inventory = digest(`inventory ${opts.inventoryOf ?? spec.run_id}`);
  const bytes = v.masters.files.reduce((s, f) => s + f.bytes, 0);
  const detail = { head: v.object.version, files: 9, bytes, hashed_files: 6, hashed_bytes: bytes, hashed_scope: "head_version", earlier_versions_checked: "presence_and_size" };
  const canonical = {
    location_type: "b2" as const, locator: `${v.canonical.bucket}/${v.canonical.prefix}${v.object.id}/`, role: "canonical" as const,
    check: { method: "ocfl-validate" as const, result: "pass" as const, occurred_at: new Date(clock).toISOString(), detail },
  };
  const offsite = {
    location_type: "dropbox" as const, locator: v.second_copy?.path ?? "", role: "offsite" as const,
    check: { method: "ocfl-validate" as const, result: "pass" as const, occurred_at: new Date(clock).toISOString(), detail },
  };
  const copies = opts.copies === "none" ? []
    : opts.copies === "both" ? [canonical, offsite]
    : v.copy_only ? (status === "done" ? [offsite] : [])
    : status === "done" && v.second_copy ? [canonical, offsite] : [canonical];
  return {
    run_id: spec.run_id,
    status,
    object: {
      id: v.object.id, reference_code: v.object.reference_code, root: v.object.id, digest_algorithm: "sha256",
      head: opts.bucketHead?.name ?? v.object.version,
      inventory_sha256: opts.bucketHead ? digest(`inventory ${opts.bucketHead.inventoryOf}`) : inventory,
    },
    version: {
      name: v.object.version, number: n, created: new Date(clock).toISOString().replace(/\.\d{3}Z$/, "Z"), message: v.version.message,
      user: v.version.user, inventory_sha256: inventory, state_files: 4, state_bytes: bytes + 100, added_files: 4, added_bytes: bytes + 100,
    },
    copies,
  };
}

const secondCopyFailed = (spec: PreserveVolumeSpec, opts: { inventoryOf?: string; bucketHead?: { name: string; inventoryOf: string } } = {}) => ({
  ...reportFor(spec, "second_copy_failed", opts),
  error: { class: "destination", stage: "second_copy", message: "the Dropbox copy failed (StorageError in copy_tree)" },
});

async function post(
  spec: PreserveVolumeSpec,
  body: unknown,
  token = spec.callback.token,
  key = `${spec.run_id}:report`,
  binding: D1Database = env.DB,
  envOverrides: Record<string, unknown> = {},
) {
  const vid = spec.volumes[0].volume_id;
  const request = new Request(`${ORIGIN}/api/pipeline/runs/${spec.run_id}/volumes/${vid}/callback`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "Idempotency-Key": key },
    body: JSON.stringify(body),
  });
  const res = await handleVolumeCallback(
    { db: drizzle(binding), env: testEnv(envOverrides), reader: { getText: async () => null } as any, waitUntil: () => {}, now: () => clock, newId: () => crypto.randomUUID() },
    request,
    { runId: spec.run_id, volumeId: vid },
  );
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

/** The spec bucket, whose reads fail: `get` itself, or the body's `text()`. Writes reach the real bucket. */
function failingSpecBucket(fails: "get" | "text"): R2Bucket {
  return new Proxy(env.SPEC_BUCKET, {
    get(target, prop) {
      if (prop === "get") {
        return async (key: string) => {
          if (fails === "get") throw new Error("R2 get failed");
          const object = await target.get(key);
          if (!object) return null;
          // The body is drained, so no stream is left open; the object handed back cannot read it.
          await object.arrayBuffer();
          return { key, text: async () => { throw new Error("R2 body read failed"); } };
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * A D1 binding that, once its first batch of several statements has
 * committed, runs `after` (a replay arriving in that moment), and then
 * throws when `interrupt` is set (the Worker stopped before reading back).
 */
function hookedD1(after: () => Promise<void>, interrupt = false): D1Database {
  let fired = false;
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          const result = await target.batch(statements);
          if (!fired && statements.length >= 3) {
            fired = true;
            await after();
            if (interrupt) throw new Error("interrupted after the batch");
          }
          return result;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** A D1 binding that runs `before` (another run claiming the volume) once, just before its first batch. */
function claimBeforeBatchD1(before: () => Promise<void>): D1Database {
  let fired = false;
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          if (!fired) {
            fired = true;
            await before();
          }
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The chunk-complete report of a preservation run's one chunk. */
async function completeChunk(runId: string, token: string) {
  const body = { spec_version: 1, run_id: runId, chunk_index: 0, attempt: "1.1", conclusion: "success", unreported_volume_ids: [], halted_volume_ids: [] };
  const request = new Request(`${ORIGIN}/api/pipeline/runs/${runId}/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "Idempotency-Key": `${runId}:chunk:0:1.1` },
    body: JSON.stringify(body),
  });
  const res = await handleChunkComplete({ db: drizzle(env.DB), env: testEnv(), now: () => clock, newId: () => crypto.randomUUID() }, request, { runId });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

/** An object registered from its inventory: v1, a canonical copy at v1, and no master set recorded. */
async function registeredObject(ocflId = OCFL_ID, inventorySha256 = digest("inventory cli")) {
  const now = clock;
  await env.DB.prepare(
    "INSERT INTO preservation_objects (id, federation_id, tenant_id, ocfl_id, reference_code, unit_kind, head_version, inventory_sha256, created_at, updated_at) " +
      "VALUES ('object-cli', ?, ?, ?, ?, 'tomo', 1, ?, ?, ?)",
  ).bind(DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, ocflId, CODE, inventorySha256, now, now).run();
  await env.DB.prepare(
    "INSERT INTO preservation_versions (tenant_id, object_id, number, created, message, user_name, file_count, byte_count, inventory_sha256, recorded_at) " +
      "VALUES (?, 'object-cli', 1, '2026-07-20T00:00:00Z', 'Converted from a bag', 'Neogranadina', 10, 100, ?, ?)",
  ).bind(DEFAULT_TEST_TENANT_ID, inventorySha256, now).run();
  await env.DB.prepare(
    "INSERT INTO preservation_copies (id, tenant_id, object_id, location_type, locator, role, state, head_version_seen, created_at, updated_at) " +
      "VALUES ('copy-cli', ?, 'object-cli', 'b2', ?, 'canonical', 'present', 1, ?, ?)",
  ).bind(DEFAULT_TEST_TENANT_ID, `${PRESERVATION_BUCKET}/${ocflId}/`, now, now).run();
}

beforeAll(async () => {
  await applyMigrations();
  appEnv = await githubAppEnv();
});

beforeEach(async () => {
  clearGitHubAppCaches();
  clock = T0;
  sent = [];
  seq = 0;
  await cleanDatabase();
  await seedFederations();
  await seedTenantDestination();
  await enablePreservation();
  const repo = await createTestRepository({ tenantId: DEFAULT_TEST_TENANT_ID, code: `repo-${crypto.randomUUID().slice(0, 6)}`, countryCode: "COL" });
  repositoryId = repo.id;
  const d = await createTestDescription({
    tenantId: DEFAULT_TEST_TENANT_ID, repositoryId: repo.id, descriptionLevel: "volume", referenceCode: CODE,
    title: "Test volume", dateExpression: "1700",
  });
  descriptionId = d.id;
  dispatchStatus = 204;
  deciderId = (await createTestUser({ tenantId: DEFAULT_TEST_TENANT_ID })).id;
  volumeOf = crypto.randomUUID();
  await insertRow("pipeline_volumes", {
    id: volumeOf, tenant_id: DEFAULT_TEST_TENANT_ID, description_id: descriptionId, reference_code: CODE, kind: "volume_run",
    state: "received", masters_backend: "b2", masters_endpoint: TEST_DELIVERY_ENDPOINT, masters_bucket: TEST_MASTERS_BUCKET,
    masters_prefix: `${ROOT}${CODE}/`, expected_count: 2, recipe_scope_description_id: descriptionId, created_at: clock, updated_at: clock,
  });
});

describe("the tick", () => {
  it("starts one run for version 1 of a volume whose hold has lifted, and only one", async () => {
    await deliver([{ record: 1, name: "p1" }, { record: 2, name: "p2" }]);
    const out = await runPreservationIntakeTick(deps());
    expect(out.started).toBe(1);
    const [run] = await runs();
    expect(run).toMatchObject({ kind: "preserve_volume", purpose: null, user_id: null });
    expect(await count("pipeline_run_chunks")).toBe(1);
    expect(await all("SELECT status, copy_only, ocfl_id, version FROM preservation_intake_runs")).toEqual([
      { status: "dispatched", copy_only: 0, ocfl_id: OCFL_ID, version: 1 },
    ]);
    expect(sent).toHaveLength(1);
    const spec = await specOf(run.id);
    const v = spec.volumes[0];
    expect(v.object).toEqual({ id: OCFL_ID, collection_prefix: "co-ahr", reference_code: CODE, version: "v1" });
    expect(v.version.user).toEqual({ name: "Test Reviewer" });
    expect(v.version.message).toMatch(new RegExp(`^Captures of ${CODE} from delivery `));
    expect(v.masters.files.map((f) => f.path)).toEqual(["captures/p1.cr3", "captures/p2.cr3"]);
    expect(v.secrets).toEqual({
      canonical_key_id: `${SECRET_PREFIX}_B2_KEY_ID`, canonical_key: `${SECRET_PREFIX}_B2_APPLICATION_KEY`, dropbox_token: `${SECRET_PREFIX}_DROPBOX_TOKEN`,
    });
    expect(v.canonical.prefix).toBe("");
    expect(v.second_copy).toEqual({ type: "dropbox", root: "Test Root", path: `Test Root/${OCFL_ID}/` });
    expect(v.capture_manifest_body).toBeNull();
    expect(spec.runner.script_version).toBe("v1.6.0");

    clock += 60_000;
    expect((await runPreservationIntakeTick(deps())).started).toBe(0);
    expect(await runs()).toHaveLength(1);
  });

  it("starts none for a federation without preservation, a retake outstanding, or a runner before v1.6.0", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await enablePreservation(false);
    expect((await runPreservationIntakeTick(deps())).started).toBe(0);
    await enablePreservation(true);
    expect((await runPreservationIntakeTick(deps({ PIPELINE_SCRIPT_VERSION: "v1.5.0" }))).started).toBe(0);
    await env.DB.prepare("UPDATE capture_deliveries SET rejected_records = 1").run();
    expect((await runPreservationIntakeTick(deps())).started).toBe(0);
    expect(await count("pipeline_runs")).toBe(0);
  });

});

describe("the report", () => {
  it("is authenticated, registers a done report once, and refuses one that disagrees", async () => {
    await deliver([{ record: 1, name: "p1" }, { record: 2, name: "p2" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);

    expect((await post(spec, reportFor(spec), "fq_run_wrongtokenwrongtokenwrongtokenwrongtoken0")).status).toBe(401);
    const wrong = reportFor(spec);
    wrong.copies = wrong.copies!.slice(0, 1);
    expect((await post(spec, wrong, spec.callback.token, `${spec.run_id}:wrong`)).status).toBe(400);
    expect(await count("preservation_objects")).toBe(0);

    const ok = await post(spec, reportFor(spec));
    expect(ok.status).toBe(200);
    expect([await count("preservation_objects"), await count("preservation_versions"), await count("preservation_copies"), await count("preservation_events")])
      .toEqual([1, 1, 2, 5]);
    expect(await first("SELECT tenant_id, ocfl_id, reference_code, description_id, head_version FROM preservation_objects"))
      .toEqual({ tenant_id: DEFAULT_TEST_TENANT_ID, ocfl_id: OCFL_ID, reference_code: CODE, description_id: descriptionId, head_version: 1 });
    const delivery = await first<{ id: string }>("SELECT id FROM capture_deliveries");
    expect(await first("SELECT number, user_name, delivery_id FROM preservation_versions")).toEqual({ number: 1, user_name: "Test Reviewer", delivery_id: delivery.id });
    expect(await first("SELECT status FROM preservation_intake_runs")).toEqual({ status: "done" });
    expect(await post(spec, reportFor(spec))).toEqual(ok);
    expect(await count("preservation_events")).toBe(5);
  });

  it("retries the second copy of the version as copy_only runs, up to the cap, after a growing gap", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    expect((await post(spec, secondCopyFailed(spec))).status).toBe(200);
    expect(await count("preservation_copies")).toBe(1);

    clock += COPY_RETRY_GAPS_MS[0] - 1;
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(0);
    clock += 1;
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(0);
    const retry = await specOf((await runs())[1].id);
    expect(retry.volumes[0].copy_only).toBe(true);
    expect(retry.volumes[0].object).toEqual(spec.volumes[0].object);
    expect(await first("SELECT copy_only, version FROM preservation_intake_runs WHERE run_id = ?", retry.run_id)).toEqual({ copy_only: 1, version: 1 });

    let attempts = 1;
    let current = retry;
    while (attempts < COPY_RETRY_MAX_ATTEMPTS) {
      expect((await post(current, secondCopyFailed(current, { inventoryOf: spec.run_id }))).status).toBe(200);
      clock += COPY_RETRY_GAPS_MS[attempts];
      expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
      attempts++;
      current = await specOf((await runs()).at(-1)!.id);
    }
    expect((await post(current, secondCopyFailed(current, { inventoryOf: spec.run_id }))).status).toBe(200);
    clock += 10 * COPY_RETRY_GAPS_MS.at(-1)!;
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(0);
    expect(await count("pipeline_runs")).toBe(1 + COPY_RETRY_MAX_ATTEMPTS);

    // An operator's request starts the attempts again; this one succeeds.
    await env.DB.prepare(
      "INSERT INTO preservation_copy_retry_requests (id, federation_id, tenant_id, object_id, version, actor, requested_at) " +
        "SELECT 'req-1', federation_id, tenant_id, id, head_version, 'test-actor', ? FROM preservation_objects",
    ).bind(clock).run();
    clock += COPY_RETRY_GAPS_MS[0];
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
    const last = await specOf((await runs()).at(-1)!.id);
    expect((await post(last, reportFor(last, "done", { inventoryOf: spec.run_id }))).status).toBe(200);
    expect(await all("SELECT location_type, head_version_seen, state FROM preservation_copies ORDER BY location_type")).toEqual([
      { location_type: "b2", head_version_seen: 1, state: "present" },
      { location_type: "dropbox", head_version_seen: 1, state: "present" },
    ]);
    clock += 10 * COPY_RETRY_GAPS_MS.at(-1)!;
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(0);
  });

  it("answers a replay of a report at another volume's URL with 404, not the stored response", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    expect((await post(spec, reportFor(spec))).status).toBe(200);
    const other = crypto.randomUUID();
    const request = new Request(`${ORIGIN}/api/pipeline/runs/${spec.run_id}/volumes/${other}/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${spec.callback.token}`, "Idempotency-Key": `${spec.run_id}:report` },
      body: JSON.stringify(reportFor(spec)),
    });
    const res = await handleVolumeCallback(
      { db: drizzle(env.DB), env: testEnv(), reader: { getText: async () => null } as any, waitUntil: () => {}, now: () => clock, newId: () => crypto.randomUUID() },
      request,
      { runId: spec.run_id, volumeId: other },
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "unknown_volume" });
    expect(await count("preservation_events")).toBe(5);
  });

  it("writes a copy retry's second copy to the federation's current Dropbox root and namespace", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    expect((await post(spec, secondCopyFailed(spec))).status).toBe(200);
    await env.DB.prepare(
      "UPDATE federations SET preservation_second_copy_root = 'Moved Root', preservation_second_copy_root_namespace = '1234567890' WHERE id = ?",
    ).bind(DEFAULT_TEST_FEDERATION_ID).run();
    clock += COPY_RETRY_GAPS_MS[0];
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
    const retry = await specOf((await runs())[1].id);
    expect(retry.volumes[0].second_copy).toEqual({
      type: "dropbox", root: "Moved Root", path: `Moved Root/${OCFL_ID}/`, root_namespace: "1234567890",
    });
    expect(retry.volumes[0].object).toEqual(spec.volumes[0].object);
    expect(retry.volumes[0].canonical).toEqual(spec.volumes[0].canonical);
    expect((await post(retry, reportFor(retry, "done", { inventoryOf: spec.run_id }))).status).toBe(200);
    expect(await first("SELECT locator, head_version_seen FROM preservation_copies WHERE location_type = 'dropbox'"))
      .toEqual({ locator: `Moved Root/${OCFL_ID}/`, head_version_seen: 1 });
  });

  it("stores the report's warnings with the run, and they change nothing registered", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    const warnings = ["staging cleanup incomplete: 1 object(s) left: x"];
    expect((await post(spec, { ...reportFor(spec), detail: { warnings } })).status).toBe(200);
    const row = await first<{ status: string; warnings: string }>("SELECT status, warnings FROM preservation_intake_runs");
    expect([row.status, JSON.parse(row.warnings)]).toEqual(["done", warnings]);
    expect(await count("preservation_events")).toBe(5);
  });
});

describe("a canonical copy that failed", () => {
  it("is held for review with the object root, registers nothing, and blocks the volume until it is cleared", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    const message = `canonical ${PRESERVATION_BUCKET}/${OCFL_ID}/ is left as it is for an operator's review: x`;
    const res = await post(spec, { run_id: spec.run_id, status: "failed", error: { class: "destination", stage: "canonical", message } });
    expect(res.status).toBe(200);
    const row = await first<{ status: string; error: string }>("SELECT status, error FROM preservation_intake_runs");
    expect(row.status).toBe("needs_review");
    expect(JSON.parse(row.error)).toMatchObject({ class: "destination", stage: "canonical", message, object_root: `${PRESERVATION_BUCKET}/${OCFL_ID}/` });
    expect(await count("preservation_objects")).toBe(0);

    clock += 10 * INTAKE_RETRY_GAPS_MS.at(-1)!;
    expect((await runPreservationIntakeTick(deps())).started).toBe(0);
    await env.DB.prepare("UPDATE preservation_intake_runs SET cleared_at = ?, cleared_by = 'test-actor'").bind(clock).run();
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
  });

  it("is a plain failure for any other class or stage, retried after its gap", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    await post(spec, { run_id: spec.run_id, status: "failed", error: { class: "spec", stage: "preflight", message: "the object's head is v1, not v0" } });
    expect(await first("SELECT status FROM preservation_intake_runs")).toEqual({ status: "failed" });
    clock += INTAKE_RETRY_GAPS_MS[0];
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
  });
});

describe("later versions", () => {
  it("gives a changed delivery version 2 of the same object, and an unchanged one nothing", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    await post(v1, reportFor(v1));

    clock += 60_000;
    await deliver([{ record: 1, name: "p1" }]);
    expect(await runPreservationIntakeTick(deps())).toMatchObject({ started: 0, considered: 1 });
    expect(await first("SELECT COUNT(*) AS n FROM capture_deliveries WHERE preservation_considered_at IS NOT NULL")).toEqual({ n: 1 });

    clock += 60_000;
    await deliver([{ record: 1, name: "p1-r", take: "retake" }]);
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    const v2 = await specOf((await runs()).at(-1)!.id);
    expect(v2.volumes[0].object.version).toBe("v2");
    expect(v2.volumes[0].masters.files.map((f) => [f.path, f.state])).toEqual([
      ["captures/p1-r.cr3", "approved"],
      ...((await all<{ id: string }>("SELECT id FROM capture_deliveries WHERE state = 'superseded' ORDER BY seq LIMIT 1")).map((d) => [`captures/replaced/${d.id}/p1.cr3`, "replaced"])),
    ]);
    expect((await post(v2, reportFor(v2))).status).toBe(200);
    expect(await first("SELECT head_version, inventory_sha256 FROM preservation_objects")).toEqual({ head_version: 2, inventory_sha256: digest(`inventory ${v2.run_id}`) });
    expect(await all("SELECT head_version_seen FROM preservation_copies")).toEqual([{ head_version_seen: 2 }, { head_version_seen: 2 }]);
    expect(await all("SELECT number FROM preservation_versions ORDER BY number")).toEqual([{ number: 1 }, { number: 2 }]);
  });

  it("gives a delivery whose capture states alone changed a version that records a correction", async () => {
    await deliver([{ record: 1, name: "p1" }, { record: 2, name: "p2" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    await post(v1, reportFor(v1));
    clock += 60_000;
    const corrected = await deliver([{ record: 1, name: "p1" }, { record: 2, name: "p2" }], { excluded: [2] });
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    const v2 = await specOf((await runs()).at(-1)!.id);
    expect(v2.volumes[0].object.version).toBe("v2");
    expect(v2.volumes[0].version.message).toBe(`Correction of the capture states of ${CODE} from delivery ${corrected}`);
    expect(v2.volumes[0].masters.files.map((f) => [f.path, f.state])).toEqual([["captures/p1.cr3", "approved"], ["captures/p2.cr3", "excluded"]]);
    expect((await post(v2, reportFor(v2))).status).toBe(200);
    expect(await first("SELECT head_version FROM preservation_objects")).toEqual({ head_version: 2 });
  });

  it("gives an object registered from its inventory its next version", async () => {
    await registeredObject();
    await deliver([{ record: 1, name: "p1" }]);
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    const spec = await specOf((await runs())[0].id);
    expect(spec.volumes[0].object.version).toBe("v2");
    expect((await post(spec, reportFor(spec))).status).toBe(200);
    expect(await first("SELECT id, head_version, description_id FROM preservation_objects")).toEqual({ id: "object-cli", head_version: 2, description_id: descriptionId });
    expect(await all("SELECT id, head_version_seen FROM preservation_copies ORDER BY location_type")).toEqual([
      { id: "copy-cli", head_version_seen: 2 },
      { id: expect.any(String), head_version_seen: 2 },
    ]);
  });

  it("refuses a delivery whose code is registered under another object id", async () => {
    await registeredObject("co-ahr/co-ahr-not-t009-captures");
    await deliver([{ record: 1, name: "p1" }]);
    expect(await runPreservationIntakeTick(deps())).toMatchObject({ started: 0, declined: 1 });
    expect(await count("pipeline_runs")).toBe(0);
  });
});

describe("a done report for a version already registered", () => {
  async function failedSecondCopy() {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const full = await specOf((await runs())[0].id);
    expect((await post(full, secondCopyFailed(full))).status).toBe(200);
    expect([await count("preservation_versions"), await count("preservation_copies"), await count("preservation_events")]).toEqual([1, 1, 3]);
    return full;
  }

  it("with the same inventory, from a rerun of the full run, adds the Dropbox copy and the checks, once", async () => {
    const full = await failedSecondCopy();
    clock += 60_000;
    const body = reportFor(full, "done");
    expect((await post(full, body, full.callback.token, `${full.run_id}:rerun`)).status).toBe(200);
    expect([await count("preservation_versions"), await count("preservation_copies"), await count("preservation_events")]).toEqual([1, 2, 6]);
    expect(await first("SELECT status FROM preservation_intake_runs")).toEqual({ status: "done" });
    expect((await post(full, body, full.callback.token, `${full.run_id}:rerun`)).status).toBe(200);
    expect(await count("preservation_events")).toBe(6);
  });

  it("with another inventory, is refused and holds the run for review, and its replay gets the same answer", async () => {
    const full = await failedSecondCopy();
    const other = reportFor(full, "done", { inventoryOf: "something else" });
    const rejected = await post(full, other, full.callback.token, `${full.run_id}:rerun`);
    expect([rejected.status, rejected.json]).toEqual([400, { error: "invalid_body", detail: "version_registered_with_other_inventory" }]);
    expect(await post(full, other, full.callback.token, `${full.run_id}:rerun`)).toEqual(rejected);
    const row = await first<{ status: string; error: string }>("SELECT status, error FROM preservation_intake_runs");
    expect(row.status).toBe("needs_review");
    expect(JSON.parse(row.error)).toMatchObject({ class: "registry", stage: "register" });
    expect([await count("preservation_versions"), await count("preservation_copies"), await count("preservation_events")]).toEqual([1, 1, 3]);
  });
});

describe("a later version's second copy, while the Dropbox copy lacks the version before it", () => {
  it("waits without spending a retry, and starts its copy-only run once a Dropbox copy at the version before is registered", async () => {
    await registeredObject();
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v2 = await specOf((await runs())[0].id);
    expect(v2.volumes[0].object.version).toBe("v2");
    expect((await post(v2, secondCopyFailed(v2))).status).toBe(200);
    expect(await first("SELECT status FROM preservation_intake_runs")).toEqual({ status: "second_copy_waiting" });
    expect(await first("SELECT head_version FROM preservation_objects")).toEqual({ head_version: 2 });
    expect(await all("SELECT location_type, head_version_seen FROM preservation_copies")).toEqual([{ location_type: "b2", head_version_seen: 2 }]);

    for (let k = 0; k < 4; k++) {
      clock += 10 * COPY_RETRY_GAPS_MS.at(-1)!;
      expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(0);
    }
    expect(await count("pipeline_runs")).toBe(1);

    // The earlier version reaches Dropbox and its copy is registered at v1.
    await env.DB.prepare(
      "INSERT INTO preservation_copies (id, tenant_id, object_id, location_type, locator, role, state, head_version_seen, created_at, updated_at) " +
        "VALUES ('copy-dbx', ?, 'object-cli', 'dropbox', ?, 'offsite', 'present', 1, ?, ?)",
    ).bind(DEFAULT_TEST_TENANT_ID, `Test Root/${OCFL_ID}/`, clock, clock).run();
    clock += 60_000;
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
    const retry = await specOf((await runs()).at(-1)!.id);
    expect(retry.volumes[0].copy_only).toBe(true);
    expect((await post(retry, reportFor(retry, "done", { inventoryOf: v2.run_id }))).status).toBe(200);
    expect(await all("SELECT id, head_version_seen FROM preservation_copies ORDER BY location_type")).toEqual([
      { id: "copy-cli", head_version_seen: 2 }, { id: "copy-dbx", head_version_seen: 2 },
    ]);
  });
});

/** A Dropbox folder held in memory, standing for the rclone store `preservation register` reads. */
function memoryStore(location: string, files: Map<string, Uint8Array>): BagStore {
  const under = (dir: string) => [...files.keys()].filter((k) => k.startsWith(dir)).sort();
  return {
    location,
    async listDirectories(prefix) {
      return [...new Set(under(prefix).map((k) => k.slice(prefix.length)).filter((k) => k.includes("/")).map((k) => k.split("/")[0]))].sort();
    },
    async listObjects(dir, recursive = true) {
      return under(dir).map((k) => k.slice(dir.length)).filter((k) => recursive || !k.includes("/"))
        .map((k): BagObject => ({ path: k, size: files.get(`${dir}${k}`)!.length }));
    },
    async cat(key) {
      const bytes = files.get(key);
      if (!bytes) throw new Error(`no such file: ${key}`);
      return bytes;
    },
    async hashsum() {
      throw new Error("register reads no content");
    },
    async hashFile() {
      throw new Error("register reads no content");
    },
  };
}

/** The CLI-registered v1 of OCFL_ID as a real OCFL object: its files, and the SHA-256 of its inventory. */
function convertedObject(): { files: Map<string, Uint8Array>; inventorySha256: string } {
  const bytes = (t: string) => new TextEncoder().encode(t);
  const content = "image one";
  const inventory = buildInventory({
    id: OCFL_ID,
    versions: [{
      created: "2026-07-20T00:00:00Z", message: "Converted from a bag", user: { name: "Neogranadina" },
      files: [{ logicalPath: "captures/img-0001.tif", contentPath: "captures/img-0001.tif", sha256: digest(content) }],
    }],
  });
  const text = serialiseInventory(inventory);
  const files = new Map<string, Uint8Array>([
    // The storage root's declaration and layout, which the Dropbox fill writes.
    [STORAGE_ROOT_DECLARATION.name, bytes(STORAGE_ROOT_DECLARATION.content)],
    [OCFL_LAYOUT_FILE, bytes(ocflLayoutJson())],
    [LAYOUT_CONFIG_PATH, bytes(layoutConfigJson())],
    [`${OCFL_ID}/${OBJECT_DECLARATION.name}`, bytes(OBJECT_DECLARATION.content)],
    [`${OCFL_ID}/inventory.json`, bytes(text)],
    [`${OCFL_ID}/inventory.json.sha256`, bytes(sidecarText(digest(text)))],
    [`${OCFL_ID}/v1/inventory.json`, bytes(text)],
    [`${OCFL_ID}/v1/inventory.json.sha256`, bytes(sidecarText(digest(text)))],
    [`${OCFL_ID}/v1/content/captures/img-0001.tif`, bytes(content)],
  ]);
  return { files, inventorySha256: digest(text) };
}

describe("a CLI-registered object whose intake v2 waits for its second copy", () => {
  it("resumes once `preservation register` adds the Dropbox copy of v1", async () => {
    const converted = convertedObject();
    await registeredObject(OCFL_ID, converted.inventorySha256);
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v2 = await specOf((await runs())[0].id);
    expect(v2.volumes[0].object.version).toBe("v2");
    expect((await post(v2, secondCopyFailed(v2))).status).toBe(200);
    expect(await first("SELECT status FROM preservation_intake_runs")).toEqual({ status: "second_copy_waiting" });
    clock += 10 * COPY_RETRY_GAPS_MS.at(-1)!;
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(0);

    // The operator registers the Dropbox copy of v1, which the conversion tool wrote under the second copy root.
    const operator = await createTestUser({ email: "platform-operator@example.test" });
    await env.DB.prepare("UPDATE users SET is_platform_admin = 1 WHERE id = ?").bind(operator.id).run();
    const slug = (await first<{ slug: string }>("SELECT slug FROM federations WHERE id = ?", DEFAULT_TEST_FEDERATION_ID)).slug;
    const files = new Map<string, string>();
    const args = parseRegisterArgs([
      "preservation", "register", "apply", "--target", "staging", "--federation", slug, "--location", "dropbox:Test Root",
      "--object", OCFL_ID, "--actor-email", "platform-operator@example.test",
    ]);
    const report = await runPreservationRegister(args, { checks: null }, {
      store: memoryStore("dropbox:Test Root", converted.files),
      rows: async (query) => (await env.DB.prepare(query).all()).results as Record<string, unknown>[],
      writeFile: (p, t) => files.set(p, t),
      createFile: (p, t) => files.set(p, t),
      readFile: (p) => files.get(p) ?? "",
      applyFile: async (_p, statements) => {
        await env.DB.batch(statements.map((x) => env.DB.prepare(x)));
      },
      newId: () => crypto.randomUUID(),
      now: () => clock,
      bookmark: () => "bookmark-test",
    }, () => {});
    expect([report.outcome, report.problems]).toEqual(["verified", []]);
    expect(await all("SELECT location_type, locator, role, state, head_version_seen FROM preservation_copies ORDER BY location_type")).toEqual([
      { location_type: "b2", locator: `${PRESERVATION_BUCKET}/${OCFL_ID}/`, role: "canonical", state: "present", head_version_seen: 2 },
      { location_type: "dropbox", locator: `Test Root/${OCFL_ID}/`, role: "offsite", state: "present", head_version_seen: 1 },
    ]);

    clock += 60_000;
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
    const retry = await specOf((await runs()).at(-1)!.id);
    expect([retry.volumes[0].copy_only, retry.volumes[0].object.version]).toEqual([true, "v2"]);
    expect((await post(retry, reportFor(retry, "done", { inventoryOf: v2.run_id }))).status).toBe(200);
    expect(await all("SELECT location_type, head_version_seen FROM preservation_copies ORDER BY location_type")).toEqual([
      { location_type: "b2", head_version_seen: 2 }, { location_type: "dropbox", head_version_seen: 2 },
    ]);
  });
});

/** Another volume of the workspace, with its description, delivered and released. */
async function otherVolume(code: string): Promise<string> {
  const d = await createTestDescription({
    tenantId: DEFAULT_TEST_TENANT_ID, repositoryId: (await first<{ repository_id: string }>("SELECT repository_id FROM descriptions WHERE id = ?", descriptionId)).repository_id,
    descriptionLevel: "volume", referenceCode: code, title: `Test ${code}`,
  });
  const id = crypto.randomUUID();
  await insertRow("pipeline_volumes", {
    id, tenant_id: DEFAULT_TEST_TENANT_ID, description_id: d.id, reference_code: code, kind: "volume_run",
    state: "received", masters_backend: "b2", masters_endpoint: TEST_DELIVERY_ENDPOINT, masters_bucket: TEST_MASTERS_BUCKET,
    masters_prefix: `${ROOT}${code}/`, expected_count: 1, recipe_scope_description_id: d.id, created_at: clock, updated_at: clock,
  });
  return id;
}

/** A D1 binding that runs `before` once, just before the first batch that inserts a pipeline run: a start's claim. */
function beforeClaimD1(before: () => Promise<void>): D1Database {
  let fired = false;
  const claims = new WeakSet<object>();
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "prepare") {
        return (query: string) => {
          const statement = target.prepare(query);
          if (!query.includes("INSERT INTO pipeline_runs")) return statement;
          return new Proxy(statement, {
            get(t, p) {
              if (p === "bind") {
                return (...values: unknown[]) => {
                  const bound = t.bind(...values);
                  claims.add(bound);
                  return bound;
                };
              }
              const v = Reflect.get(t, p, t);
              return typeof v === "function" ? v.bind(t) : v;
            },
          });
        };
      }
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          if (!fired && statements.some((x) => claims.has(x))) {
            fired = true;
            await before();
          }
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe("declined deliveries", () => {
  it("are recorded as considered with their reason, so twenty-one of them never hold back a newer delivery", async () => {
    for (let k = 0; k < 21; k++) {
      const code = `co-ahr-not-t${String(100 + k)}`;
      const volume = await otherVolume(code);
      const objectId = `object-${k}`;
      await env.DB.prepare(
        "INSERT INTO preservation_objects (id, federation_id, tenant_id, ocfl_id, reference_code, unit_kind, head_version, inventory_sha256, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, 'tomo', 1, ?, ?, ?)",
      ).bind(objectId, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, `co-ahr/${code}-captures`, code, digest("inv"), clock, clock).run();
      await deliver([{ record: 1, name: `q${k}` }], { volume, code });
      clock += 1000;
    }
    await deliver([{ record: 1, name: "p1" }]);
    const out = await runPreservationIntakeTick(deps());
    expect(out).toMatchObject({ started: 1, declined: 21 });
    expect((await specOf((await runs())[0].id)).volumes[0].object.id).toBe(OCFL_ID);
    expect(await first("SELECT COUNT(*) AS n FROM capture_deliveries WHERE preservation_considered_reason = 'object_id_differs'")).toEqual({ n: 21 });
  });
});

describe("a dispatched run whose callback never arrives", () => {
  it("is held for review at its token's expiry, and no other run starts", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    expect(await first("SELECT status FROM preservation_intake_runs")).toEqual({ status: "dispatched" });
    clock += INTAKE_TOKEN_MS + 1;
    expect((await runPreservationIntakeTick(deps())).started).toBe(0);
    const row = await first<{ status: string; error: string }>("SELECT status, error FROM preservation_intake_runs");
    expect(row.status).toBe("needs_review");
    expect(JSON.parse(row.error)).toMatchObject({ class: "dispatch", stage: "no_report" });
    clock += 10 * INTAKE_RETRY_GAPS_MS.at(-1)!;
    expect((await runPreservationIntakeTick(deps())).started).toBe(0);
    expect(await count("pipeline_runs")).toBe(1);
  });

  it("is held for review on a chunk report that does not list its volume", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    expect((await completeChunk(spec.run_id, spec.callback.token)).status).toBe(200);
    expect(await first("SELECT status FROM preservation_intake_runs")).toEqual({ status: "needs_review" });
    clock += 10 * INTAKE_RETRY_GAPS_MS.at(-1)!;
    expect((await runPreservationIntakeTick(deps())).started).toBe(0);
  });
});

describe("a capture QC change after the version was reported", () => {
  it("makes the delivery eligible again, and its round is written as a correction", async () => {
    const delivery = await deliver([{ record: 1, name: "p1" }, { record: 2, name: "p2" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    await post(v1, reportFor(v1));
    clock += 60_000;
    expect((await runPreservationIntakeTick(deps())).started).toBe(0);
    // Record 2, approved, is excluded on the same delivery.
    await env.DB.prepare("UPDATE capture_qc_decisions SET decision = 'excluded', decided_at = ? WHERE delivery_id = ? AND captua_record_id = 2")
      .bind(clock, delivery).run();
    await env.DB.prepare("UPDATE capture_qc_sets SET revision = revision + 1, approved_count = 1, excluded_count = 1 WHERE delivery_id = ?")
      .bind(delivery).run();
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    const v2 = await specOf((await runs()).at(-1)!.id);
    expect(v2.volumes[0].object.version).toBe("v2");
    expect(v2.volumes[0].version.message).toBe(`Correction of the capture states of ${CODE} from delivery ${delivery}`);
  });
});

describe("overlapping ticks", () => {
  it("start no run past the attempt limit: the claim counts the attempts again", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    const fail = async () => {
      const spec = await specOf((await runs()).at(-1)!.id);
      await post(spec, { run_id: spec.run_id, status: "failed", error: { class: "spec", stage: "preflight", message: "x" } });
    };
    await runPreservationIntakeTick(deps());
    await fail();
    clock += INTAKE_RETRY_GAPS_MS[0];
    await runPreservationIntakeTick(deps());
    await fail();
    clock += INTAKE_RETRY_GAPS_MS[1];
    expect(await count("pipeline_runs")).toBe(2);
    // Tick B has read its candidates; tick A starts attempt three, which fails, before B claims.
    const tickB = { ...deps(), db: drizzle(beforeClaimD1(async () => {
      expect((await runPreservationIntakeTick(deps())).started).toBe(1);
      await fail();
    })) };
    expect((await runPreservationIntakeTick(tickB)).started).toBe(0);
    expect(await count("pipeline_runs")).toBe(INTAKE_MAX_ATTEMPTS);
  });
});

/** A D1 binding that runs `before` once, just before the first statement whose SQL includes `text` runs. */
function beforeStatementD1(text: string, before: () => Promise<void>): D1Database {
  let fired = false;
  const marked = new WeakSet<object>();
  const fire = async () => {
    if (fired) return;
    fired = true;
    await before();
  };
  const wrap = (bound: D1PreparedStatement) =>
    new Proxy(bound, {
      get(t, p) {
        if (p === "run" || p === "all" || p === "first" || p === "raw") {
          return async (...a: unknown[]) => {
            await fire();
            return (t as any)[p](...a);
          };
        }
        const v = Reflect.get(t, p, t);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "prepare") {
        return (query: string) => {
          const statement = target.prepare(query);
          if (!query.includes(text)) return statement;
          return new Proxy(statement, {
            get(t, p) {
              if (p === "bind") {
                return (...values: unknown[]) => {
                  const bound = t.bind(...values);
                  marked.add(bound);
                  return wrap(bound);
                };
              }
              const v = Reflect.get(t, p, t);
              return typeof v === "function" ? v.bind(t) : v;
            },
          });
        };
      }
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          if (statements.some((x) => marked.has(x))) await fire();
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Excludes a record on the delivery and moves its capture QC set's revision, as a QC write does. */
async function excludeRecord(delivery: string, record: number) {
  await env.DB.prepare("UPDATE capture_qc_decisions SET decision = 'excluded', decided_at = ? WHERE delivery_id = ? AND captua_record_id = ?")
    .bind(clock, delivery, record).run();
  await env.DB.prepare("UPDATE capture_qc_sets SET revision = revision + 1, approved_count = approved_count - 1, excluded_count = excluded_count + 1 WHERE delivery_id = ?")
    .bind(delivery).run();
}

describe("the capture QC revision a start records", () => {
  it("is the one its decisions were read at: a QC change before the claim makes the claim write nothing", async () => {
    const delivery = await deliver([{ record: 1, name: "p1" }, { record: 2, name: "p2" }]);
    const stale = { ...deps(), db: drizzle(beforeClaimD1(async () => { await excludeRecord(delivery, 2); })) };
    expect((await runPreservationIntakeTick(stale)).started).toBe(0);
    expect(await count("pipeline_runs")).toBe(0);
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    const spec = await specOf((await runs())[0].id);
    expect(spec.volumes[0].masters.files.map((f) => [f.path, f.state])).toEqual([["captures/p1.cr3", "approved"], ["captures/p2.cr3", "excluded"]]);
    expect(await first("SELECT qc_revision FROM preservation_intake_runs")).toEqual({ qc_revision: 2 });
  });

  it("is the one its decisions were read at: a QC change before the considered mark leaves the delivery unconsidered", async () => {
    await deliver([{ record: 1, name: "p1" }, { record: 2, name: "p2" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    await post(v1, reportFor(v1));
    clock += 60_000;
    const again = await deliver([{ record: 1, name: "p1" }, { record: 2, name: "p2" }]);
    const stale = { ...deps(), db: drizzle(beforeBatchWithD1("SET preservation_considered_at", async () => { await excludeRecord(again, 2); })) };
    expect((await runPreservationIntakeTick(stale)).started).toBe(0);
    expect(await first("SELECT preservation_considered_at FROM capture_deliveries WHERE id = ?", again)).toEqual({ preservation_considered_at: null });
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    expect((await specOf((await runs()).at(-1)!.id)).volumes[0].version.message).toMatch(/^Correction of the capture states/);
  });
});

describe("overlapping ticks and copy retries", () => {
  it("start no copy retry past its attempt limit: the claim counts the attempts again", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const full = await specOf((await runs())[0].id);
    await post(full, secondCopyFailed(full));
    const failCopy = async () => {
      const spec = await specOf((await runs()).at(-1)!.id);
      await post(spec, secondCopyFailed(spec, { inventoryOf: full.run_id }));
    };
    for (let k = 0; k < COPY_RETRY_MAX_ATTEMPTS - 1; k++) {
      clock += COPY_RETRY_GAPS_MS[k];
      expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
      await failCopy();
    }
    clock += COPY_RETRY_GAPS_MS[COPY_RETRY_MAX_ATTEMPTS - 1];
    const tickB = { ...deps(), db: drizzle(beforeClaimD1(async () => {
      expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
      await failCopy();
    })) };
    expect((await runPreservationIntakeTick(tickB)).copyRetries).toBe(0);
    expect(await first("SELECT COUNT(*) AS n FROM preservation_intake_runs WHERE copy_only = 1")).toEqual({ n: COPY_RETRY_MAX_ATTEMPTS });
  });
});

/** Another volume of the workspace, with its own description and code. */
async function anotherVolume(code: string): Promise<string> {
  const d = await createTestDescription({
    tenantId: DEFAULT_TEST_TENANT_ID, repositoryId, descriptionLevel: "volume", referenceCode: code, title: `Volume ${code}`, dateExpression: "1700",
  });
  const id = crypto.randomUUID();
  await insertRow("pipeline_volumes", {
    id, tenant_id: DEFAULT_TEST_TENANT_ID, description_id: d.id, reference_code: code, kind: "volume_run",
    state: "received", masters_backend: "b2", masters_endpoint: TEST_DELIVERY_ENDPOINT, masters_bucket: TEST_MASTERS_BUCKET,
    masters_prefix: `${ROOT}${code}/`, expected_count: 1, recipe_scope_description_id: d.id, created_at: clock, updated_at: clock,
  });
  return id;
}

/** A closed or open pipeline run of `kind`, whose token expires at `expiresAt`. */
async function seedRun(id: string, kind: "volume_run" | "preserve_volume", expiresAt: number, closed = false) {
  await insertRow("pipeline_runs", {
    id, tenant_id: DEFAULT_TEST_TENANT_ID, federation_id: DEFAULT_TEST_FEDERATION_ID,
    user_id: kind === "volume_run" ? deciderId : null, kind, purpose: kind === "volume_run" ? "wave" : null,
    status: closed ? "completed" : "dispatched", runner_image: `ghcr.io/test/runner@sha256:${digest("image")}`, script_version: "v1.6.0",
    arch: "x64", max_review_frac: 1, spec_key: `specs/${id}.json`, spec_sha256: digest(`spec ${id}`), spec_url_expires_at: expiresAt - 1,
    chunk_count: 1, volume_count: 1, volumes_reported: 0, callback_token_hash: digest(`token ${id}`), token_expires_at: expiresAt,
    token_revoked_at: closed ? clock : null, created_at: clock,
  });
}

/**
 * A version 2 whose full run reported `second_copy_failed`, reported `age` ms ago, of an object whose Dropbox
 * copy holds v1 under `Old Root`: not the federation's root, so its copy retry is declined.
 */
async function seedStrandedCopy(n: number, age: number) {
  const volumeId = await anotherVolume(`co-ahr-not-s${String(n).padStart(3, "0")}`);
  const deliveryId = crypto.randomUUID();
  await insertRow("capture_deliveries", {
    tenant_id: DEFAULT_TEST_TENANT_ID, id: deliveryId, route: "file", scanner_id: null, reference_code: `s${n}`, pipeline_volume_id: volumeId,
    body_sha256: digest(`body ${deliveryId}`), state: "registered", problems: "[]", answer_status: 200, answer_body: "{}", records: "[]",
    openings: 0, rejected_records: 0, received_at: clock, seq: ++seq, preservation_considered_at: clock, preservation_considered_reason: "seeded",
    preservation_considered_revision: 0,
  });
  const runId = `stranded-${n}`;
  await seedRun(runId, "preserve_volume", clock + 1000, true);
  const ocflId = `co-ahr/stranded-${n}`;
  const objectId = `object-stranded-${n}`;
  await env.DB.prepare(
    "INSERT INTO preservation_objects (id, federation_id, tenant_id, ocfl_id, reference_code, unit_kind, head_version, inventory_sha256, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, 'tomo', 2, ?, ?, ?)",
  ).bind(objectId, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, ocflId, `s${n}`, digest(`inventory ${n}`), clock, clock).run();
  for (const v of [1, 2]) {
    await env.DB.prepare(
      "INSERT INTO preservation_versions (tenant_id, object_id, number, created, message, user_name, file_count, byte_count, inventory_sha256, recorded_at) " +
        "VALUES (?, ?, ?, '2026-07-20T00:00:00Z', 'Seeded', 'Neogranadina', 1, 10, ?, ?)",
    ).bind(DEFAULT_TEST_TENANT_ID, objectId, v, digest(`inventory ${n} v${v}`), clock).run();
  }
  await env.DB.prepare(
    "INSERT INTO preservation_copies (id, tenant_id, object_id, location_type, locator, role, state, head_version_seen, created_at, updated_at) " +
      "VALUES (?, ?, ?, 'dropbox', ?, 'offsite', 'present', 1, ?, ?)",
  ).bind(`copy-stranded-${n}`, DEFAULT_TEST_TENANT_ID, objectId, `Old Root/${ocflId}/`, clock, clock).run();
  await insertRow("preservation_intake_runs", {
    tenant_id: DEFAULT_TEST_TENANT_ID, run_id: runId, federation_id: DEFAULT_TEST_FEDERATION_ID, pipeline_volume_id: volumeId,
    delivery_id: deliveryId, ocfl_id: ocflId, version: 2, copy_only: 0, attempt: 1, qc_revision: 0, spec_sha256: digest(`spec ${runId}`),
    masters_set_sha256: digest(`masters ${n}`), expect: "{}", status: "second_copy_failed", reported_at: clock - age, created_at: clock - age,
  });
}

describe("copy retries the tick cannot start", () => {
  it("starts no retry of a version whose earlier version is not at the federation's current Dropbox root", async () => {
    await registeredObject();
    await env.DB.prepare(
      "INSERT INTO preservation_copies (id, tenant_id, object_id, location_type, locator, role, state, head_version_seen, created_at, updated_at) " +
        "VALUES ('copy-dbx', ?, 'object-cli', 'dropbox', ?, 'offsite', 'present', 1, ?, ?)",
    ).bind(DEFAULT_TEST_TENANT_ID, `Test Root/${OCFL_ID}/`, clock, clock).run();
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v2 = await specOf((await runs())[0].id);
    expect((await post(v2, secondCopyFailed(v2))).status).toBe(200);
    expect(await first("SELECT status FROM preservation_intake_runs")).toEqual({ status: "second_copy_failed" });
    await env.DB.prepare("UPDATE federations SET preservation_second_copy_root = 'Moved Root' WHERE id = ?").bind(DEFAULT_TEST_FEDERATION_ID).run();
    clock += COPY_RETRY_GAPS_MS[0];
    // The Dropbox copy at the current root needs v1, which no intake run wrote: v2 is not a candidate.
    const counts = await runPreservationIntakeTick(deps());
    expect([counts.copyRetries, counts.declined]).toEqual([0, 0]);
    expect(await count("pipeline_runs")).toBe(1);
  });

  it("do not hold back a later retry, however many come before it", async () => {
    for (let n = 0; n < INTAKE_CANDIDATE_PAGE + 1; n++) await seedStrandedCopy(n, 1_000_000 - n);
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs()).find((r) => !r.id.startsWith("stranded-"))!.id);
    expect((await post(spec, secondCopyFailed(spec))).status).toBe(200);
    clock += COPY_RETRY_GAPS_MS[0];
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
  });
});

describe("the tick's share of starts", () => {
  it("starts a waiting copy retry before new runs take every slot, within the same cap", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    expect((await post(spec, secondCopyFailed(spec))).status).toBe(200);
    for (let n = 0; n < INTAKE_STARTS_PER_TICK; n++) {
      const code = `co-ahr-not-q${String(n).padStart(3, "0")}`;
      await deliver([{ record: 1, name: `q${n}` }], { volume: await anotherVolume(code), code });
    }
    clock += COPY_RETRY_GAPS_MS[0];
    const counts = await runPreservationIntakeTick(deps());
    expect([counts.copyRetries, counts.started]).toEqual([1, INTAKE_STARTS_PER_TICK - 1]);
  });

  it("closes only preservation runs whose token expired, and leaves other kinds to their own schedule", async () => {
    await seedRun("media-run", "volume_run", clock - 1);
    await seedRun("preserve-run", "preserve_volume", clock - 1);
    await runPreservationIntakeTick(deps());
    expect(await all("SELECT id, token_revoked_at IS NOT NULL AS closed FROM pipeline_runs ORDER BY id")).toEqual([
      { id: "media-run", closed: 0 }, { id: "preserve-run", closed: 1 },
    ]);
  });
});

describe("records whose reference codes changed", () => {
  const OTHER = "co-ahr-not-t010";
  const recode = (id: string, code: string) => env.DB.prepare("UPDATE descriptions SET reference_code = ? WHERE id = ?").bind(code, id).run();
  const describedBy = async (volume: string) =>
    (await first<{ description_id: string }>("SELECT description_id FROM pipeline_volumes WHERE id = ?", volume)).description_id;

  it("after an exchange of codes, each delivery adds a version to its own record's object", async () => {
    const otherVolumeId = await otherVolume(OTHER);
    const other = await describedBy(otherVolumeId);
    await deliver([{ record: 1, name: "a1" }]);
    await deliver([{ record: 1, name: "b1" }], { volume: otherVolumeId, code: OTHER });
    expect((await runPreservationIntakeTick(deps())).started).toBe(2);
    for (const run of await runs()) {
      const spec = await specOf(run.id);
      expect((await post(spec, reportFor(spec))).status).toBe(200);
    }
    const before = await all<{ description_id: string; ocfl_id: string }>("SELECT description_id, ocfl_id FROM preservation_objects ORDER BY ocfl_id");
    expect(before).toEqual([{ description_id: descriptionId, ocfl_id: OCFL_ID }, { description_id: other, ocfl_id: `co-ahr/${OTHER}` }]);

    await recode(descriptionId, "exchange");
    await recode(other, CODE);
    await recode(descriptionId, OTHER);
    clock += 60_000;
    await deliver([{ record: 1, name: "a2", take: "retake" }]);
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    const v2 = await specOf((await runs()).at(-1)!.id);
    expect(v2.volumes[0].object).toMatchObject({ id: OCFL_ID, reference_code: CODE, version: "v2" });
    expect((await post(v2, reportFor(v2))).status).toBe(200);
    expect(await all("SELECT description_id, ocfl_id, reference_code, head_version FROM preservation_objects ORDER BY ocfl_id")).toEqual([
      { description_id: descriptionId, ocfl_id: OCFL_ID, reference_code: CODE, head_version: 2 },
      { description_id: other, ocfl_id: `co-ahr/${OTHER}`, reference_code: OTHER, head_version: 1 },
    ]);
  });

  it("refuses a record without an object whose code belongs to another record's object", async () => {
    await deliver([{ record: 1, name: "a1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    await post(v1, reportFor(v1));
    await recode(descriptionId, "co-ahr-not-t011");
    await env.DB.prepare("UPDATE pipeline_volumes SET reference_code = 'co-ahr-not-t011' WHERE description_id = ?").bind(descriptionId).run();
    clock += 60_000;
    const later = await otherVolume(CODE);
    await deliver([{ record: 1, name: "b1" }], { volume: later, code: CODE });
    expect(await runPreservationIntakeTick(deps())).toMatchObject({ started: 0, declined: 1 });
    expect(await first("SELECT preservation_considered_reason FROM capture_deliveries WHERE pipeline_volume_id = ?", later))
      .toEqual({ preservation_considered_reason: "object_id_taken" });
    expect(await all("SELECT head_version FROM preservation_objects")).toEqual([{ head_version: 1 }]);
  });

  it("links a new object to its record when the code changes while the runner works", async () => {
    await deliver([{ record: 1, name: "a1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    await recode(descriptionId, "co-ahr-not-t011");
    expect((await post(v1, reportFor(v1))).status).toBe(200);
    expect(await all("SELECT description_id, reference_code FROM preservation_objects")).toEqual([{ description_id: descriptionId, reference_code: CODE }]);
  });

  it("claims nothing when the codes are exchanged between the read and the claim", async () => {
    await registeredObject();
    await deliver([{ record: 1, name: "a1" }]);
    const DB = beforeClaimD1(async () => { await recode(descriptionId, OTHER); });
    expect((await runPreservationIntakeTick({ ...deps(), db: drizzle(DB) as any })).started).toBe(0);
    expect(await count("pipeline_runs")).toBe(0);
  });
});

describe("two exact codes that strip to one object id", () => {
  it("refuses the second with object_id_taken, and never merges it into the first's object", async () => {
    const firstVolume = await otherVolume("Libro \u00d1");
    await deliver([{ record: 1, name: "n1" }], { volume: firstVolume, code: "Libro \u00d1" });
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    const v1 = await specOf((await runs())[0].id);
    expect(v1.volumes[0].object).toMatchObject({ id: "co-neogranadina/co-neogranadina-libro-n", reference_code: "Libro \u00d1" });
    await post(v1, reportFor(v1));
    clock += 60_000;
    const secondVolume = await otherVolume("Libro N");
    await deliver([{ record: 1, name: "n2" }], { volume: secondVolume, code: "Libro N" });
    expect(await runPreservationIntakeTick(deps())).toMatchObject({ started: 0, declined: 1 });
    expect(await first("SELECT preservation_considered_reason FROM capture_deliveries WHERE pipeline_volume_id = ? AND state = 'registered'", secondVolume))
      .toEqual({ preservation_considered_reason: "object_id_taken" });
    expect(await all("SELECT reference_code, head_version FROM preservation_objects")).toEqual([{ reference_code: "Libro \u00d1", head_version: 1 }]);
  });
});

describe("second copies behind a head that moved on", () => {
  it("copy the earliest version the Dropbox copy lacks, one at a time, until it reaches the head", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    expect((await post(v1, secondCopyFailed(v1))).status).toBe(200);
    // A new round is written before v1's second copy is retried, and its second copy fails too.
    clock += 60_000;
    await deliver([{ record: 1, name: "p1-r", take: "retake" }]);
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    const v2 = await specOf((await runs()).at(-1)!.id);
    expect(v2.volumes[0].object.version).toBe("v2");
    expect((await post(v2, secondCopyFailed(v2))).status).toBe(200);
    expect(await first("SELECT status FROM preservation_intake_runs WHERE run_id = ?", v2.run_id)).toEqual({ status: "second_copy_waiting" });

    clock += COPY_RETRY_GAPS_MS[0];
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
    const copy1 = await specOf((await runs()).at(-1)!.id);
    expect([copy1.volumes[0].copy_only, copy1.volumes[0].object.version]).toEqual([true, "v1"]);
    // The runner gives the bucket's head (v2) as the object's head, and v1 as the version and the head the copy checked.
    expect((await post(copy1, reportFor(copy1, "done", { inventoryOf: v1.run_id, bucketHead: { name: "v2", inventoryOf: v2.run_id } }))).status).toBe(200);
    expect(await all("SELECT location_type, head_version_seen FROM preservation_copies ORDER BY location_type")).toEqual([
      { location_type: "b2", head_version_seen: 2 }, { location_type: "dropbox", head_version_seen: 1 },
    ]);

    clock += COPY_RETRY_GAPS_MS[0];
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
    const copy2 = await specOf((await runs()).at(-1)!.id);
    expect([copy2.volumes[0].copy_only, copy2.volumes[0].object.version]).toEqual([true, "v2"]);
    expect((await post(copy2, reportFor(copy2, "done", { inventoryOf: v2.run_id }))).status).toBe(200);
    expect(await first("SELECT head_version_seen FROM preservation_copies WHERE location_type = 'dropbox'")).toEqual({ head_version_seen: 2 });

    clock += 10 * COPY_RETRY_GAPS_MS.at(-1)!;
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(0);
  });
});

describe("a late copy-only report of a version the Dropbox copy has already passed", () => {
  it("is accepted, records its check at that version, and never lowers the copy's head seen", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    await post(v1, secondCopyFailed(v1));
    clock += COPY_RETRY_GAPS_MS[0];
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
    const copy1 = await specOf((await runs()).at(-1)!.id);
    // Meanwhile v2 is registered and its Dropbox copy recorded at v2.
    const objectId = (await first<{ id: string }>("SELECT id FROM preservation_objects")).id;
    await env.DB.prepare(
      "INSERT INTO preservation_versions (tenant_id, object_id, number, created, message, file_count, byte_count, inventory_sha256, recorded_at) " +
        "VALUES (?, ?, 2, '2026-11-29T00:00:00Z', 'm', 1, 1, ?, ?)",
    ).bind(DEFAULT_TEST_TENANT_ID, objectId, digest("inventory v2"), clock).run();
    await env.DB.prepare("UPDATE preservation_objects SET head_version = 2, inventory_sha256 = ?").bind(digest("inventory v2")).run();
    await env.DB.prepare(
      "INSERT INTO preservation_copies (id, tenant_id, object_id, location_type, locator, role, state, head_version_seen, created_at, updated_at) " +
        "VALUES ('copy-dbx', ?, ?, 'dropbox', ?, 'offsite', 'present', 2, ?, ?)",
    ).bind(DEFAULT_TEST_TENANT_ID, objectId, `Test Root/${OCFL_ID}/`, clock, clock).run();
    const res = await post(copy1, reportFor(copy1, "done", { inventoryOf: v1.run_id, bucketHead: { name: "v2", inventoryOf: "v2" } }));
    expect(res.status).toBe(200);
    expect(await first("SELECT head_version_seen FROM preservation_copies WHERE id = 'copy-dbx'")).toEqual({ head_version_seen: 2 });
    expect(await first("SELECT version FROM preservation_events WHERE copy_id = 'copy-dbx' AND kind = 'fixity-check'")).toEqual({ version: 1 });
  });
});

describe("a report naming a bucket head the registry does not hold", () => {
  it("is held for review even when it registers nothing, and starts no further copy attempt", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    await post(v1, secondCopyFailed(v1));
    clock += COPY_RETRY_GAPS_MS[0];
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
    const copy = await specOf((await runs()).at(-1)!.id);
    const res = await post(copy, secondCopyFailed(copy, { inventoryOf: v1.run_id, bucketHead: { name: "v3", inventoryOf: "unknown" } }));
    expect(res.status).toBe(400);
    expect(await first("SELECT status FROM preservation_intake_runs WHERE run_id = ?", copy.run_id)).toEqual({ status: "needs_review" });
    clock += 10 * COPY_RETRY_GAPS_MS.at(-1)!;
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(0);
  });
});

describe("a report whose object or version block disagrees with the spec or the registry", () => {
  type Mutate = (b: PreserveCallbackBody) => void;
  const FIELDS: Array<[string, Mutate]> = [
    ["object.head", (b) => { b.object!.head = "v3"; }],
    ["object.inventory_sha256", (b) => { b.object!.inventory_sha256 = digest("other object inventory"); }],
    ["version.name", (b) => { b.version!.name = "v9"; }],
    ["version.number", (b) => { b.version!.number = 9; }],
    ["version.inventory_sha256", (b) => { b.version!.inventory_sha256 = digest("other version inventory"); }],
    ["version.message", (b) => { b.version!.message = "Something else"; }],
    ["version.user", (b) => { b.version!.user = { name: "Someone Else" }; }],
  ];
  const registered = async () => [await count("preservation_versions"), await count("preservation_copies"), await count("preservation_events")];

  /** A full run of v1, waiting for its report. */
  async function fullRun() {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    return { spec, body: (status: PreserveCallbackBody["status"]) => status === "second_copy_failed" ? secondCopyFailed(spec) : reportFor(spec, status) };
  }

  /** A copy-only run of v1 while the head is v2, waiting for its report. */
  async function copyRun() {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    await post(v1, secondCopyFailed(v1));
    clock += 60_000;
    await deliver([{ record: 1, name: "p1-r", take: "retake" }]);
    await runPreservationIntakeTick(deps());
    const v2 = await specOf((await runs()).at(-1)!.id);
    await post(v2, secondCopyFailed(v2));
    clock += COPY_RETRY_GAPS_MS[0];
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
    const spec = await specOf((await runs()).at(-1)!.id);
    const opts = { inventoryOf: v1.run_id, bucketHead: { name: "v2", inventoryOf: v2.run_id } };
    return {
      spec,
      body: (status: PreserveCallbackBody["status"]) => {
        if (status === "done") return reportFor(spec, "done", opts);
        if (status === "second_copy_failed") return secondCopyFailed(spec, opts);
        return { ...reportFor(spec, "done", opts), status: "failed" as const, copies: undefined, error: { class: "destination", stage: "second_copy", message: "x" } };
      },
    };
  }

  const CASES: Array<[string, () => Promise<{ spec: PreserveVolumeSpec; body: (s: PreserveCallbackBody["status"]) => PreserveCallbackBody }>, Array<PreserveCallbackBody["status"]>, string[]]> = [
    ["a full run", fullRun, ["done", "second_copy_failed"], ["object.head", "object.inventory_sha256", "version.name", "version.number", "version.message", "version.user"]],
    ["a copy-only run", copyRun, ["done", "second_copy_failed", "failed"], FIELDS.map(([f]) => f)],
  ];
  for (const [who, setup, statuses, fields] of CASES) {
    for (const status of statuses) {
      for (const field of fields) {
        it(`holds ${who}'s ${status} report for review when its ${field} disagrees, and advances nothing`, async () => {
          const { spec, body } = await setup();
          const before = await registered();
          const report = body(status);
          FIELDS.find(([f]) => f === field)![1](report);
          const res = await post(spec, report);
          expect([field, res.status]).toEqual([field, 400]);
          expect(await first("SELECT status FROM preservation_intake_runs WHERE run_id = ?", spec.run_id)).toEqual({ status: "needs_review" });
          expect(await post(spec, report)).toEqual(res);
          expect(await registered()).toEqual(before);
        });
      }
    }
  }
});

describe("a report without the runner's check scope", () => {
  it("is refused, and registers nothing", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    const body = reportFor(spec);
    for (const c of body.copies!) {
      const { hashed_scope: _s, earlier_versions_checked: _e, ...rest } = c.check.detail as Record<string, unknown>;
      c.check.detail = rest;
    }
    expect((await post(spec, body)).status).toBe(400);
    expect(await count("preservation_objects")).toBe(0);
  });
});

describe("dispatches without an answer", () => {
  it("holds the volume after a dispatch that got no answer, and takes its callback while the token lives", async () => {
    dispatchStatus = 0;
    await deliver([{ record: 1, name: "p1" }]);
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    expect(await first("SELECT status FROM preservation_intake_runs")).toEqual({ status: "dispatch_unknown" });
    dispatchStatus = 204;
    clock += INTAKE_RETRY_GAPS_MS.at(-1)!;
    expect((await runPreservationIntakeTick(deps())).started).toBe(0);
    const spec = await specOf((await runs())[0].id);
    expect((await post(spec, reportFor(spec))).status).toBe(200);
    expect(await first("SELECT status FROM preservation_intake_runs")).toEqual({ status: "done" });
  });

  it("holds it for review when nothing arrives before its token expires, and starts nothing", async () => {
    dispatchStatus = 502;
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    dispatchStatus = 204;
    clock += INTAKE_TOKEN_MS + 1;
    expect((await runPreservationIntakeTick(deps())).started).toBe(0);
    const row = await first<{ status: string; error: string }>("SELECT status, error FROM preservation_intake_runs");
    expect(row.status).toBe("needs_review");
    expect(JSON.parse(row.error)).toMatchObject({ class: "dispatch", stage: "unknown" });
    expect(await count("pipeline_runs")).toBe(1);
  });

  it("records a dispatch GitHub refused as aborted, and starts again after the gap", async () => {
    dispatchStatus = 422;
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    expect(await first("SELECT status FROM preservation_intake_runs")).toEqual({ status: "aborted" });
    dispatchStatus = 204;
    clock += INTAKE_RETRY_GAPS_MS[0];
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
  });
});

describe("the outcome decided in the report's batch", () => {
  /** A v2 run whose object's head moves while the runner runs. */
  async function raced() {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    await post(v1, reportFor(v1));
    clock += 60_000;
    await deliver([{ record: 1, name: "p1-r", take: "retake" }]);
    await runPreservationIntakeTick(deps());
    const v2 = await specOf((await runs()).at(-1)!.id);
    await env.DB.prepare("UPDATE preservation_objects SET head_version = 3").run();
    return v2;
  }

  it("holds the run for review and answers 409; a replay between the batch and the read-back gets the same", async () => {
    const v2 = await raced();
    let replay: { status: number; json: any } | null = null;
    const res = await post(v2, reportFor(v2), v2.callback.token, `${v2.run_id}:report`,
      hookedD1(async () => { replay = await post(v2, reportFor(v2)); }));
    expect(res.status).toBe(409);
    expect(replay!.json).toEqual({ error: "conflict", detail: "registration_incomplete" });
    const row = await first<{ status: string; error: string }>("SELECT status, error FROM preservation_intake_runs WHERE run_id = ?", v2.run_id);
    expect(row.status).toBe("needs_review");
    expect(JSON.parse(row.error)).toMatchObject({ class: "registry", stage: "register", written: { version: false } });
    expect(await count("preservation_versions")).toBe(1);
  });

  it("stores an acceptance in the batch that registered, which a replay in the same moment returns", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    let replay: { status: number; json: any } | null = null;
    const res = await post(spec, reportFor(spec), spec.callback.token, `${spec.run_id}:report`,
      hookedD1(async () => { replay = await post(spec, reportFor(spec)); }, true)).catch(() => null);
    expect(res).toBeNull();
    expect(replay!.status).toBe(200);
    expect(replay!.json).toMatchObject({ accepted: true, status: "done" });
    expect(await count("preservation_versions")).toBe(1);
  });
});

describe("who holds the volume", () => {
  it("closes the earlier run when a copy-only retry starts, so its later report registers nothing", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const full = await specOf((await runs())[0].id);
    await post(full, secondCopyFailed(full));
    clock += COPY_RETRY_GAPS_MS[0];
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
    const closed = await first<{ status: string; error: string }>("SELECT status, error FROM pipeline_runs WHERE id = ?", full.run_id);
    expect(closed.status).toBe("cancelled");
    expect(JSON.parse(closed.error)).toMatchObject({ class: "superseded_by_retry" });
    const res = await post(full, reportFor(full, "done"), full.callback.token, `${full.run_id}:rerun`);
    expect([res.status, res.json]).toEqual([409, { error: "conflict", detail: "run_closed" }]);
    expect([await count("preservation_copies"), await count("preservation_events")]).toEqual([1, 3]);
  });

  it("refuses a report from a run that is not the holder, even with its token open", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const original = await specOf((await runs())[0].id);
    await post(original, secondCopyFailed(original));
    clock += 60_000;
    await deliver([{ record: 1, name: "p1-r", take: "retake" }]);
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    await env.DB.prepare("UPDATE pipeline_runs SET status = 'running', token_revoked_at = NULL, completed_at = NULL WHERE id = ?")
      .bind(original.run_id).run();
    const late = await post(original, reportFor(original, "done"), original.callback.token, `${original.run_id}:rerun`);
    expect([late.status, late.json]).toEqual([409, { error: "conflict", detail: "not_current_holder" }]);
    const chunk = await completeChunk(original.run_id, original.callback.token);
    expect([chunk.status, chunk.json]).toEqual([409, { error: "conflict", detail: "not_current_holder" }]);
    expect([await count("preservation_copies"), await count("preservation_events")]).toEqual([1, 3]);
  });

  it("writes nothing for a report whose run loses the hold before its batch, and the new holder registers", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const original = await specOf((await runs())[0].id);
    await post(original, secondCopyFailed(original));
    clock += 60_000;
    const binding = claimBeforeBatchD1(async () => {
      await deliver([{ record: 1, name: "p1-r", take: "retake" }]);
      expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    });
    const lost = await post(original, reportFor(original, "done"), original.callback.token, `${original.run_id}:rerun`, binding);
    expect([lost.status, lost.json]).toEqual([409, { error: "conflict", detail: "not_current_holder" }]);
    expect(await first("SELECT status FROM preservation_intake_runs WHERE run_id = ?", original.run_id)).toEqual({ status: "second_copy_failed" });
    const holderId = (await first<{ run_id: string }>("SELECT run_id FROM preservation_volume_holders WHERE pipeline_volume_id = ?", volumeOf)).run_id;
    const holder = await specOf(holderId);
    expect(holder.volumes[0].object.version).toBe("v2");
    const ok = await post(holder, reportFor(holder, "done"));
    expect([ok.status, ok.json.accepted]).toEqual([200, true]);
    expect(await first("SELECT head_version FROM preservation_objects")).toEqual({ head_version: 2 });
  });
});

describe("copy retries after the federation's Dropbox root moved", () => {
  it("copy the versions the current root lacks from v1, though another root holds them", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    expect((await post(v1, secondCopyFailed(v1))).status).toBe(200);
    clock += COPY_RETRY_GAPS_MS[0];
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
    const copyA = await specOf((await runs()).at(-1)!.id);
    expect((await post(copyA, reportFor(copyA, "done", { inventoryOf: v1.run_id }))).status).toBe(200);
    // The root moves to an empty folder (a write outside the operator's command, which refuses it while copies are
    // registered). The new root needs v1, and its attempts are its own, so the next tick copies v1 there.
    await env.DB.prepare("UPDATE federations SET preservation_second_copy_root = 'Moved Root' WHERE id = ?").bind(DEFAULT_TEST_FEDERATION_ID).run();
    clock += 60_000;
    const counts = await runPreservationIntakeTick(deps());
    expect([counts.copyRetries, counts.declined]).toEqual([1, 0]);
    const seed = await specOf((await runs()).at(-1)!.id);
    expect([seed.volumes[0].copy_only, seed.volumes[0].object.version, seed.volumes[0].second_copy?.path])
      .toEqual([true, "v1", `Moved Root/${OCFL_ID}/`]);
    expect((await post(seed, reportFor(seed, "done", { inventoryOf: v1.run_id }))).status).toBe(200);

    // v2's second copy then fails at the new root, which holds v1: it does not wait, and its retry goes there.
    clock += 60_000;
    await deliver([{ record: 1, name: "p1-r", take: "retake" }]);
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    const v2 = await specOf((await runs()).at(-1)!.id);
    expect(v2.volumes[0].second_copy?.path).toBe(`Moved Root/${OCFL_ID}/`);
    expect((await post(v2, secondCopyFailed(v2))).status).toBe(200);
    expect(await first("SELECT status FROM preservation_intake_runs WHERE run_id = ?", v2.run_id)).toEqual({ status: "second_copy_failed" });
    clock += COPY_RETRY_GAPS_MS[0];
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
    const next = await specOf((await runs()).at(-1)!.id);
    expect([next.volumes[0].object.version, next.volumes[0].second_copy?.path]).toEqual(["v2", `Moved Root/${OCFL_ID}/`]);
  });
});

/**
 * `n` versions 1 of objects of one volume, each with a full run that reported `second_copy_failed` `age` ms ago
 * and whose spec the spec store does not hold: each copy retry is declined, every time, for a reason of its own.
 */
async function seedUnstartableCopies(n: number, age: number) {
  const volumeId = await anotherVolume("co-ahr-not-u001");
  const deliveryId = crypto.randomUUID();
  await insertRow("capture_deliveries", {
    tenant_id: DEFAULT_TEST_TENANT_ID, id: deliveryId, route: "file", scanner_id: null, reference_code: "u1", pipeline_volume_id: volumeId,
    body_sha256: digest(`body ${deliveryId}`), state: "registered", problems: "[]", answer_status: 200, answer_body: "{}", records: "[]",
    openings: 0, rejected_records: 0, received_at: clock, seq: ++seq, preservation_considered_at: clock, preservation_considered_reason: "seeded",
    preservation_considered_revision: 0,
  });
  const statements: D1PreparedStatement[] = [];
  for (let k = 0; k < n; k++) {
    const runId = `unstartable-${k}`;
    const at = clock - age + k;
    statements.push(
      env.DB.prepare(
        "INSERT INTO pipeline_runs (id, tenant_id, federation_id, user_id, kind, purpose, status, runner_image, script_version, arch, " +
          "max_review_frac, spec_key, spec_sha256, spec_url_expires_at, chunk_count, volume_count, volumes_reported, callback_token_hash, " +
          "token_expires_at, token_revoked_at, created_at) VALUES (?, ?, ?, NULL, 'preserve_volume', NULL, 'completed', ?, 'v1.6.0', 'x64', 1, ?, ?, ?, 1, 1, 0, ?, ?, ?, ?)",
      ).bind(runId, DEFAULT_TEST_TENANT_ID, DEFAULT_TEST_FEDERATION_ID, `ghcr.io/test/runner@sha256:${digest("image")}`, `specs/${runId}.json`,
        digest(`spec ${runId}`), at, digest(`token ${runId}`), at + 1, at, at),
      env.DB.prepare(
        "INSERT INTO preservation_objects (id, federation_id, tenant_id, ocfl_id, reference_code, unit_kind, head_version, inventory_sha256, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, 'tomo', 1, ?, ?, ?)",
      ).bind(`object-unstartable-${k}`, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, `co-ahr/unstartable-${k}`, `u-${k}`, digest(`inventory u${k}`), at, at),
      env.DB.prepare(
        "INSERT INTO preservation_versions (tenant_id, object_id, number, created, message, user_name, file_count, byte_count, inventory_sha256, recorded_at) " +
          "VALUES (?, ?, 1, '2026-07-20T00:00:00Z', 'Seeded', 'Neogranadina', 1, 10, ?, ?)",
      ).bind(DEFAULT_TEST_TENANT_ID, `object-unstartable-${k}`, digest(`inventory u${k}`), at),
      env.DB.prepare(
        "INSERT INTO preservation_intake_runs (tenant_id, run_id, federation_id, pipeline_volume_id, delivery_id, ocfl_id, version, copy_only, attempt, " +
          "qc_revision, spec_sha256, masters_set_sha256, expect, status, reported_at, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, 1, 0, 1, 0, ?, ?, '{}', 'second_copy_failed', ?, ?)",
      ).bind(DEFAULT_TEST_TENANT_ID, runId, DEFAULT_TEST_FEDERATION_ID, volumeId, deliveryId, `co-ahr/unstartable-${k}`, digest(`spec ${runId}`),
        digest(`masters u${k}`), at, at),
    );
  }
  for (let k = 0; k < statements.length; k += 90) await env.DB.batch(statements.slice(k, k + 90));
}

describe("copy retries declined for a reason of their own", () => {
  it("do not hold back a later retry across ticks, however many come before it", { timeout: 60_000 }, async () => {
    // More than both of a tick's passes read.
    const ahead = 2 * INTAKE_CANDIDATE_PAGE * INTAKE_CANDIDATE_PAGES + 1;
    await seedUnstartableCopies(ahead, 1_000_000_000);
    await deliver([{ record: 1, name: "p1" }]);
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    const spec = await specOf((await runs()).find((r) => !r.id.startsWith("unstartable-"))!.id);
    expect((await post(spec, secondCopyFailed(spec))).status).toBe(200);
    clock += COPY_RETRY_GAPS_MS[0];
    let started = 0;
    for (let tick = 0; tick < 3 && started === 0; tick++) started += (await runPreservationIntakeTick(deps())).copyRetries;
    expect(started).toBe(1);
    const retry = await specOf((await runs()).at(-1)!.id);
    expect([retry.volumes[0].copy_only, retry.volumes[0].object.id]).toEqual([true, OCFL_ID]);
  });

  it("are tried again after an operator's request for the version", async () => {
    await seedUnstartableCopies(1, 1_000_000_000);
    clock += 1;
    expect((await runPreservationIntakeTick(deps())).declined).toBe(1);
    clock += 10 * COPY_RETRY_GAPS_MS.at(-1)!;
    expect((await runPreservationIntakeTick(deps())).declined).toBe(0);
    await env.DB.prepare(
      "INSERT INTO preservation_copy_retry_requests (id, federation_id, tenant_id, object_id, version, actor, requested_at) " +
        "VALUES ('req-u', ?, ?, 'object-unstartable-0', 1, 'test-actor', ?)",
    ).bind(DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, clock).run();
    clock += COPY_RETRY_GAPS_MS[0];
    expect((await runPreservationIntakeTick(deps())).declined).toBe(1);
  });
});

describe("a report of a Dropbox copy after the federation's Dropbox namespace changed", () => {
  it("is held for review and registers nothing, so no copy stands for a folder in another namespace", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    expect(v1.volumes[0].second_copy?.root_namespace).toBeUndefined();
    // The namespace changes while the run is open (a write outside the operator's command, which refuses it then).
    await env.DB.prepare("UPDATE federations SET preservation_second_copy_root_namespace = '42' WHERE id = ?").bind(DEFAULT_TEST_FEDERATION_ID).run();
    const res = await post(v1, reportFor(v1));
    expect(res.status).toBe(400);
    expect(await first("SELECT status FROM preservation_intake_runs WHERE run_id = ?", v1.run_id)).toEqual({ status: "needs_review" });
    expect(await count("preservation_copies")).toBe(0);
  });

  it("is taken when the namespace is the one the run wrote to", async () => {
    await env.DB.prepare("UPDATE federations SET preservation_second_copy_root_namespace = '42' WHERE id = ?").bind(DEFAULT_TEST_FEDERATION_ID).run();
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    expect(v1.volumes[0].second_copy?.root_namespace).toBe("42");
    expect((await post(v1, reportFor(v1))).status).toBe(200);
    expect(await first("SELECT locator FROM preservation_copies WHERE location_type = 'dropbox'")).toEqual({ locator: `Test Root/${OCFL_ID}/` });
  });

  it("a second copy that failed is taken, since it registers no Dropbox copy", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    await env.DB.prepare("UPDATE federations SET preservation_second_copy_root_namespace = '42' WHERE id = ?").bind(DEFAULT_TEST_FEDERATION_ID).run();
    expect((await post(v1, secondCopyFailed(v1))).status).toBe(200);
    expect(await all("SELECT location_type FROM preservation_copies")).toEqual([{ location_type: "b2" }]);
  });
});

describe("Dropbox destinations of root and namespace", () => {
  const setNamespace = (ns: string | null) =>
    env.DB.prepare("UPDATE federations SET preservation_second_copy_root_namespace = ? WHERE id = ?").bind(ns, DEFAULT_TEST_FEDERATION_ID).run();

  it("records each Dropbox copy's namespace, and copies v1 again into a new namespace at the same path before v2", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    expect((await post(v1, reportFor(v1))).status).toBe(200);
    expect(await all("SELECT locator, root_namespace FROM preservation_copies WHERE location_type = 'dropbox'"))
      .toEqual([{ locator: `Test Root/${OCFL_ID}/`, root_namespace: null }]);
    // The namespace changes with the path unchanged (a write outside the operator's command, which refuses it while
    // copies are registered); v2's second copy then fails in the new namespace.
    await setNamespace("42");
    clock += 60_000;
    await deliver([{ record: 1, name: "p1-r", take: "retake" }]);
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    const v2 = await specOf((await runs()).at(-1)!.id);
    expect(v2.volumes[0].second_copy).toMatchObject({ path: `Test Root/${OCFL_ID}/`, root_namespace: "42" });
    expect((await post(v2, secondCopyFailed(v2))).status).toBe(200);
    // v1 is not at the current destination, so v2 waits.
    expect(await first("SELECT status FROM preservation_intake_runs WHERE run_id = ?", v2.run_id)).toEqual({ status: "second_copy_waiting" });

    clock += COPY_RETRY_GAPS_MS[0];
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
    const seed = await specOf((await runs()).at(-1)!.id);
    expect([seed.volumes[0].copy_only, seed.volumes[0].object.version, seed.volumes[0].second_copy?.root_namespace]).toEqual([true, "v1", "42"]);
    expect((await post(seed, reportFor(seed, "done", { inventoryOf: v1.run_id, bucketHead: { name: "v2", inventoryOf: v2.run_id } }))).status).toBe(200);
    expect(await all("SELECT locator, root_namespace, head_version_seen FROM preservation_copies WHERE location_type = 'dropbox' ORDER BY root_namespace"))
      .toEqual([
        { locator: `Test Root/${OCFL_ID}/`, root_namespace: null, head_version_seen: 1 },
        { locator: `Test Root/${OCFL_ID}/`, root_namespace: "42", head_version_seen: 1 },
      ]);

    clock += COPY_RETRY_GAPS_MS[0];
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
    const next = await specOf((await runs()).at(-1)!.id);
    expect([next.volumes[0].object.version, next.volumes[0].second_copy?.root_namespace]).toEqual(["v2", "42"]);
  });

  it("copies a version whose full run finished done at the old root to the current one", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    expect((await post(v1, reportFor(v1))).status).toBe(200);
    await env.DB.prepare("UPDATE federations SET preservation_second_copy_root = 'Moved Root' WHERE id = ?").bind(DEFAULT_TEST_FEDERATION_ID).run();
    clock += COPY_RETRY_GAPS_MS[0];
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
    const seed = await specOf((await runs()).at(-1)!.id);
    expect([seed.volumes[0].copy_only, seed.volumes[0].object.version, seed.volumes[0].second_copy?.path])
      .toEqual([true, "v1", `Moved Root/${OCFL_ID}/`]);
    expect((await post(seed, reportFor(seed, "done", { inventoryOf: v1.run_id }))).status).toBe(200);
    clock += 10 * COPY_RETRY_GAPS_MS.at(-1)!;
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(0);
  });

  it("holds a report for review in its own batch when the namespace changes after the check, and registers nothing", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    const binding = claimBeforeBatchD1(async () => {
      await setNamespace("42");
    });
    const res = await post(v1, reportFor(v1), v1.callback.token, `${v1.run_id}:report`, binding);
    expect([res.status, res.json]).toEqual([400, { error: "invalid_body", detail: "second_copy_destination_changed" }]);
    expect(await first("SELECT status FROM preservation_intake_runs WHERE run_id = ?", v1.run_id)).toEqual({ status: "needs_review" });
    expect(await count("preservation_copies")).toBe(0);
    expect(await count("preservation_objects")).toBe(0);
    // Its replay gets the same answer.
    expect((await post(v1, reportFor(v1))).status).toBe(400);
  });

  it("starts no full run whose spec named a root the federation changed before the claim", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    const tick = { ...deps(), db: drizzle(beforeClaimD1(async () => {
      await env.DB.prepare("UPDATE federations SET preservation_second_copy_root = 'Moved Root' WHERE id = ?").bind(DEFAULT_TEST_FEDERATION_ID).run();
    })) };
    expect((await runPreservationIntakeTick(tick)).started).toBe(0);
    expect(await count("preservation_intake_runs")).toBe(0);
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    expect((await specOf((await runs())[0].id)).volumes[0].second_copy?.path).toBe(`Moved Root/${OCFL_ID}/`);
  });

  it("reads the namespace of a run whose row does not record it from the run's stored spec", async () => {
    await setNamespace("42");
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    const unrecorded = async () => env.DB.prepare(
      "UPDATE preservation_intake_runs SET expect = json_remove(expect, '$.second_copy_root_namespace') WHERE run_id = ?",
    ).bind(v1.run_id).run();
    await unrecorded();
    await setNamespace(null);
    expect((await post(v1, reportFor(v1))).status).toBe(400);
    expect(await count("preservation_copies")).toBe(0);
  });

  it("registers the copy of such a run in the namespace its spec names", async () => {
    await setNamespace("42");
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    await env.DB.prepare(
      "UPDATE preservation_intake_runs SET expect = json_remove(expect, '$.second_copy_root_namespace') WHERE run_id = ?",
    ).bind(v1.run_id).run();
    expect((await post(v1, reportFor(v1))).status).toBe(200);
    expect(await first("SELECT root_namespace FROM preservation_copies WHERE location_type = 'dropbox'")).toEqual({ root_namespace: "42" });
  });
});

describe("federations and deployments a copy retry cannot be written for", () => {
  it("leave out a federation whose Dropbox namespace is of the wrong form before any version is read", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    expect((await post(v1, secondCopyFailed(v1))).status).toBe(200);
    await env.DB.prepare("UPDATE federations SET preservation_second_copy_root_namespace = 'team-42' WHERE id = ?").bind(DEFAULT_TEST_FEDERATION_ID).run();
    clock += COPY_RETRY_GAPS_MS[0];
    expect(await runPreservationIntakeTick(deps())).toMatchObject({ copyRetries: 0, declined: 0 });
  });

  it("retry a version whose copy-only spec a deployment setting refused once the setting is right", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    expect((await post(v1, secondCopyFailed(v1))).status).toBe(200);
    clock += COPY_RETRY_GAPS_MS[0];
    expect(await runPreservationIntakeTick(deps({ PIPELINE_CALLBACK_ORIGIN: "http://fisqua.test" }))).toMatchObject({ copyRetries: 0, declined: 1 });
    expect((await first<{ e: string | null }>("SELECT json_extract(error, '$.copy_retry_declined') AS e FROM preservation_intake_runs WHERE run_id = ?", v1.run_id)).e)
      .toBeNull();
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
  });
});

describe("copy ids, stale reruns, attempts per destination, tokens and retired copies", () => {
  const setNamespace = (ns: string | null) =>
    env.DB.prepare("UPDATE federations SET preservation_second_copy_root_namespace = ? WHERE id = ?").bind(ns, DEFAULT_TEST_FEDERATION_ID).run();
  const moveRoot = (root: string) =>
    env.DB.prepare("UPDATE federations SET preservation_second_copy_root = ? WHERE id = ?").bind(root, DEFAULT_TEST_FEDERATION_ID).run();

  it("registers a personal-space copy at the path of a team copy whose id was derived without its namespace", async () => {
    // A Dropbox copy of v1 registered in a team namespace before copies recorded their namespace: its id has no
    // namespace part, as the registration command derived it then.
    await registeredObject();
    const locator = `Test Root/${OCFL_ID}/`;
    await env.DB.prepare(
      "INSERT INTO preservation_copies (id, tenant_id, object_id, location_type, locator, role, state, head_version_seen, created_at, updated_at, root_namespace) " +
        "VALUES (?, ?, 'object-cli', 'dropbox', ?, 'offsite', 'present', 1, ?, ?, '42')",
    ).bind(await registryId("copy", "object-cli", "dropbox", locator), DEFAULT_TEST_TENANT_ID, locator, clock, clock).run();
    // The federation's second copy is now the same path in the personal space.
    await deliver([{ record: 1, name: "p1" }]);
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    const v2 = await specOf((await runs())[0].id);
    expect(v2.volumes[0].second_copy?.root_namespace).toBeUndefined();
    const res = await post(v2, reportFor(v2));
    expect([res.status, res.json?.status]).toEqual([200, "done"]);
    expect(await all("SELECT root_namespace, head_version_seen FROM preservation_copies WHERE location_type = 'dropbox' ORDER BY root_namespace"))
      .toEqual([{ root_namespace: null, head_version_seen: 2 }, { root_namespace: "42", head_version_seen: 1 }]);
  });

  it("refuses a stale rerun's report at the old destination without changing the row that holds the version", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    expect((await post(v1, secondCopyFailed(v1))).status).toBe(200);
    await moveRoot("Moved Root");
    const rerun = await post(v1, reportFor(v1), v1.callback.token, `${v1.run_id}:rerun`);
    expect([rerun.status, rerun.json]).toEqual([400, { error: "invalid_body", detail: "second_copy_destination_changed" }]);
    expect(await first("SELECT status, cleared_at FROM preservation_intake_runs WHERE run_id = ?", v1.run_id))
      .toEqual({ status: "second_copy_failed", cleared_at: null });
    expect(await count("preservation_copies")).toBe(1);
    clock += COPY_RETRY_GAPS_MS[0];
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
    expect((await specOf((await runs()).at(-1)!.id)).volumes[0].second_copy?.path).toBe(`Moved Root/${OCFL_ID}/`);
  });

  it("counts copy attempts per destination, so attempts spent at the old root leave the new one its own", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    expect((await post(v1, secondCopyFailed(v1))).status).toBe(200);
    for (let k = 0; k < COPY_RETRY_MAX_ATTEMPTS; k++) {
      clock += COPY_RETRY_GAPS_MS[k];
      expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
      const copy = await specOf((await runs()).at(-1)!.id);
      const done = k === COPY_RETRY_MAX_ATTEMPTS - 1;
      expect((await post(copy, done ? reportFor(copy, "done", { inventoryOf: v1.run_id }) : secondCopyFailed(copy, { inventoryOf: v1.run_id }))).status).toBe(200);
    }
    await moveRoot("Moved Root");
    clock += COPY_RETRY_GAPS_MS.at(-1)!;
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
    expect((await specOf((await runs()).at(-1)!.id)).volumes[0].second_copy?.path).toBe(`Moved Root/${OCFL_ID}/`);
  });

  it("gives a retry of a version written with no second copy the Dropbox token the federation's secret prefix names", async () => {
    await env.DB.prepare("UPDATE federations SET preservation_second_copy_type = NULL, preservation_second_copy_root = NULL WHERE id = ?")
      .bind(DEFAULT_TEST_FEDERATION_ID).run();
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    expect([v1.volumes[0].second_copy, v1.volumes[0].secrets.dropbox_token]).toEqual([null, null]);
    expect((await post(v1, reportFor(v1))).status).toBe(200);
    await enablePreservation();
    clock += COPY_RETRY_GAPS_MS[0];
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
    const seed = await specOf((await runs()).at(-1)!.id);
    expect(seed.volumes[0].secrets.dropbox_token).toBe(`${SECRET_PREFIX}_DROPBOX_TOKEN`);
    expect(seed.volumes[0].second_copy?.path).toBe(`Test Root/${OCFL_ID}/`);
  });

  it("starts no retry of a version whose copy at the current destination was retired", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    expect((await post(v1, reportFor(v1))).status).toBe(200);
    await env.DB.prepare("UPDATE preservation_copies SET state = 'retired' WHERE location_type = 'dropbox'").run();
    clock += COPY_RETRY_GAPS_MS.at(-1)!;
    expect(await runPreservationIntakeTick(deps())).toMatchObject({ copyRetries: 0, declined: 0 });
  });

  it("records no decline when the spec store cannot be reached, and retries once it can", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    expect((await post(v1, secondCopyFailed(v1))).status).toBe(200);
    clock += COPY_RETRY_GAPS_MS[0];
    const unbound = { ...deps(), readSpec: async () => { throw new SpecStoreUnavailable(); } };
    expect((await runPreservationIntakeTick(unbound)).copyRetries).toBe(0);
    expect((await first<{ e: string | null }>("SELECT json_extract(error, '$.copy_retry_declined') AS e FROM preservation_intake_runs WHERE run_id = ?", v1.run_id)).e)
      .toBeNull();
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
  });

  it("reads the spec through a store that reports a missing binding as unavailable, not as a missing spec", async () => {
    const { SPEC_BUCKET: _bucket, ...unbound } = testEnv();
    await expect(intakeDepsFor(unbound).readSpec("specs/any.json")).rejects.toBeInstanceOf(SpecStoreUnavailable);
  });

  it("binds a fixed number of parameters in each query, however many federations the tick leaves out", { timeout: 60_000 }, async () => {
    const statements: D1PreparedStatement[] = [];
    for (let n = 0; n < 150; n++) {
      statements.push(env.DB.prepare("INSERT INTO federations (id, slug, name, lead_tenant_id, created_at, preservation_enabled) VALUES (?, ?, ?, ?, 1, 1)")
        .bind(`fed-extra-${n}`, `extra-${n}`, `Extra ${n}`, DEFAULT_TEST_TENANT_ID));
    }
    for (let k = 0; k < statements.length; k += 50) await env.DB.batch(statements.slice(k, k + 50));
    await deliver([{ record: 1, name: "p1" }]);
    let most = 0;
    const counting = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") {
          return (query: string) => new Proxy(target.prepare(query), {
            get(t, p) {
              if (p === "bind") return (...values: unknown[]) => { most = Math.max(most, values.length); return t.bind(...values); };
              const v = Reflect.get(t, p, t);
              return typeof v === "function" ? v.bind(t) : v;
            },
          });
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect((await runPreservationIntakeTick({ ...deps(), db: drizzle(counting) })).started).toBe(1);
    expect(most).toBeLessThan(100);
  });
});

describe("a spec store whose reads fail", () => {
  for (const fails of ["get", "text"] as const) {
    it(`takes a legacy row's report that lists no Dropbox copy, and registers its canonical copy, when ${fails} fails`, async () => {
      await deliver([{ record: 1, name: "p1" }]);
      await runPreservationIntakeTick(deps());
      const v1 = await specOf((await runs())[0].id);
      await env.DB.prepare("UPDATE preservation_intake_runs SET expect = json_remove(expect, '$.second_copy_root_namespace') WHERE run_id = ?")
        .bind(v1.run_id).run();
      const res = await post(v1, secondCopyFailed(v1), v1.callback.token, `${v1.run_id}:report`, env.DB, { SPEC_BUCKET: failingSpecBucket(fails) });
      expect(res.status).toBe(200);
      expect(await all("SELECT location_type FROM preservation_copies")).toEqual([{ location_type: "b2" }]);
    });
  }

  it("holds a legacy row's report of a Dropbox copy as of an unknown namespace", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    await env.DB.prepare("UPDATE preservation_intake_runs SET expect = json_remove(expect, '$.second_copy_root_namespace') WHERE run_id = ?")
      .bind(v1.run_id).run();
    const res = await post(v1, reportFor(v1), v1.callback.token, `${v1.run_id}:report`, env.DB, { SPEC_BUCKET: failingSpecBucket("text") });
    expect([res.status, res.json]).toEqual([400, { error: "invalid_body", detail: "second_copy_namespace_unknown" }]);
    expect(await count("preservation_copies")).toBe(0);
  });

  it("stops only the tick's copy retries when a spec's body cannot be read, and records no decline", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    expect((await post(v1, secondCopyFailed(v1))).status).toBe(200);
    const code = "co-ahr-not-g001";
    await deliver([{ record: 1, name: "g1" }], { volume: await anotherVolume(code), code });
    clock += COPY_RETRY_GAPS_MS[0];
    const failing = { ...deps(), readSpec: intakeDepsFor(testEnv({ SPEC_BUCKET: failingSpecBucket("text") })).readSpec };
    await expect(failing.readSpec(pipelineKey.spec(DEFAULT_TEST_TENANT_ID, v1.run_id))).rejects.toBeInstanceOf(SpecStoreUnavailable);
    expect(await runPreservationIntakeTick(failing)).toMatchObject({ copyRetries: 0, started: 1 });
    expect((await first<{ e: string | null }>("SELECT json_extract(error, '$.copy_retry_declined') AS e FROM preservation_intake_runs WHERE run_id = ?", v1.run_id)).e)
      .toBeNull();
  });
});

/** Sets the preservation hold (migration 0147) as `scripts/deploy.mjs` does, or lifts it. */
async function setHold(held: boolean) {
  if (held) {
    // As the deploy sets it: only while it is off, one generation on.
    await env.DB.prepare(
      "INSERT INTO preservation_hold (id, held, generation, changed_at, changed_by) VALUES (1, 1, 1, ?, 'deploy:test') " +
        "ON CONFLICT (id) DO UPDATE SET held = 1, generation = preservation_hold.generation + 1, changed_at = excluded.changed_at, " +
        "changed_by = excluded.changed_by WHERE preservation_hold.held = 0",
    ).bind(clock).run();
    return;
  }
  await env.DB.prepare(
    "INSERT INTO preservation_hold (id, held, generation, changed_at, changed_by) VALUES (1, 0, 0, ?, 'deploy:test') " +
      "ON CONFLICT (id) DO UPDATE SET held = 0, changed_at = excluded.changed_at, changed_by = excluded.changed_by",
  ).bind(clock).run();
}

/** A whole hold cycle, set and lifted: the hold ends off, one generation on. */
async function cycleHold() {
  await setHold(true);
  await setHold(false);
}

/** A D1 binding that runs `before` once, just before the first batch holding a statement whose SQL includes `text`. */
function beforeBatchWithD1(text: string, before: () => Promise<void>): D1Database {
  const sqlOf = new WeakMap<object, string>();
  let fired = false;
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "prepare") {
        return (query: string) => {
          const statement = target.prepare(query);
          sqlOf.set(statement, query);
          return new Proxy(statement, {
            get(t, p) {
              if (p === "bind") {
                return (...values: unknown[]) => {
                  const bound = t.bind(...values);
                  sqlOf.set(bound, query);
                  return bound;
                };
              }
              const v = Reflect.get(t, p, t);
              return typeof v === "function" ? v.bind(t) : v;
            },
          });
        };
      }
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          if (!fired && statements.some((st) => (sqlOf.get(st) ?? "").includes(text))) {
            fired = true;
            await before();
          }
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The chunk-complete report of a preservation run's one chunk, through `binding`. */
async function completeChunkVia(runId: string, token: string, binding: D1Database) {
  const body = { spec_version: 1, run_id: runId, chunk_index: 0, attempt: "1.1", conclusion: "success", unreported_volume_ids: [], halted_volume_ids: [] };
  const request = new Request(`${ORIGIN}/api/pipeline/runs/${runId}/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "Idempotency-Key": `${runId}:chunk:0:1.1` },
    body: JSON.stringify(body),
  });
  const res = await handleChunkComplete({ db: drizzle(binding), env: testEnv(), now: () => clock, newId: () => crypto.randomUUID() }, request, { runId });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null, retryAfter: res.headers.get("Retry-After") };
}

/** What a run's intake row, chunk and registry hold: unchanged by a refused callback. */
async function written(runId: string) {
  return {
    intake: await first("SELECT status, claim_id, idempotency_key, stored_response, error, reported_at FROM preservation_intake_runs WHERE run_id = ?", runId),
    chunk: await first("SELECT status, claim_id, idempotency_key, stored_response FROM pipeline_run_chunks WHERE run_id = ?", runId),
    run: await first("SELECT status, volumes_reported, token_revoked_at, error FROM pipeline_runs WHERE id = ?", runId),
    registry: [await count("preservation_objects"), await count("preservation_versions"), await count("preservation_copies"), await count("preservation_events")],
  };
}

describe("the preservation hold", () => {
  it("starts no run and no copy retry while it is set, and starts them once it is lifted", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await setHold(true);
    expect(await runPreservationIntakeTick(deps())).toEqual({ held: true, started: 0, copyRetries: 0, considered: 0, declined: 0 });
    expect([await count("pipeline_runs"), sent.length]).toEqual([0, 0]);
    await setHold(false);
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);

    const v1 = await specOf((await runs())[0].id);
    expect((await post(v1, secondCopyFailed(v1))).status).toBe(200);
    clock += COPY_RETRY_GAPS_MS[0];
    await setHold(true);
    expect(await runPreservationIntakeTick(deps())).toEqual({ held: true, started: 0, copyRetries: 0, considered: 0, declined: 0 });
    expect(await count("pipeline_runs")).toBe(1);
    await setHold(false);
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
  });

  it("gives a tick whose log line says it was held, not its counts", async () => {
    await setHold(true);
    const held = await runPreservationIntakeTick(deps());
    expect(intakeTickLine(held)).toBe("preservation intake: held, nothing read or started");
    await setHold(false);
    const counted = await runPreservationIntakeTick(deps());
    expect(counted.held).toBe(false);
    expect(intakeTickLine(counted)).toBe("preservation intake: started=0 copy_retries=0 considered=0 declined=0");
  });

  it("starts nothing when it is set between the tick's check and the claim", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    const raced = { ...deps(), db: drizzle(claimBeforeBatchD1(() => setHold(true))) };
    // The claim's batch reads the hold: the tick ends held, with no decline counted.
    expect(await runPreservationIntakeTick(raced)).toMatchObject({ held: true, started: 0, declined: 0 });
    expect([await count("pipeline_runs"), await count("preservation_intake_runs"), sent.length]).toEqual([0, 0, 0]);
    // A held claim records nothing on the delivery, so it starts once the hold is lifted.
    await setHold(false);
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
  });

  it("refuses a volume callback with 503 and writes nothing; the same report is taken once it is lifted", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    const before = await written(spec.run_id);
    await setHold(true);
    for (const body of [reportFor(spec), secondCopyFailed(spec), { ...reportFor(spec, "failed"), error: { class: "destination", stage: "canonical", message: "x" } }]) {
      const held = await post(spec, body);
      expect([held.status, held.json]).toEqual([503, { error: "preservation_held" }]);
    }
    expect(await written(spec.run_id)).toEqual(before);
    // A refusal is no attempt and no stored decline: the report is taken in full once the hold is lifted.
    await setHold(false);
    const ok = await post(spec, reportFor(spec));
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ accepted: true, status: "done" });
    expect((await first<{ attempt: number }>("SELECT attempt FROM preservation_intake_runs WHERE run_id = ?", spec.run_id)).attempt).toBe(1);
  });

  it("refuses a volume callback whose token has expired without closing the run", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    const before = await written(spec.run_id);
    await setHold(true);
    clock += INTAKE_TOKEN_MS + 1;
    expect((await post(spec, reportFor(spec))).status).toBe(503);
    expect(await written(spec.run_id)).toEqual(before);
  });

  it("writes nothing for a volume callback when it is set between the check and the batch, and answers 503", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    const before = await written(spec.run_id);
    const res = await post(spec, reportFor(spec), spec.callback.token, `${spec.run_id}:report`, claimBeforeBatchD1(() => setHold(true)));
    expect([res.status, res.json]).toEqual([503, { error: "preservation_held" }]);
    expect(await written(spec.run_id)).toEqual(before);
    await setHold(false);
    expect((await post(spec, reportFor(spec))).status).toBe(200);
  });

  it("refuses a chunk report with 503 and Retry-After, and writes nothing, also when set between the check and the batch", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    const before = await written(spec.run_id);
    await setHold(true);
    const held = await completeChunkVia(spec.run_id, spec.callback.token, env.DB);
    expect([held.status, held.json, held.retryAfter]).toEqual([503, { error: "preservation_held" }, "60"]);
    expect(await written(spec.run_id)).toEqual(before);
    await setHold(false);
    const raced = await completeChunkVia(spec.run_id, spec.callback.token, claimBeforeBatchD1(() => setHold(true)));
    expect([raced.status, raced.json]).toEqual([503, { error: "preservation_held" }]);
    expect(await written(spec.run_id)).toEqual(before);
    await setHold(false);
    expect((await completeChunkVia(spec.run_id, spec.callback.token, env.DB)).status).toBe(200);
  });
});

/** `request` with its body sent only once `during` has run, as a body that takes long to arrive. */
function slowBody(url: string, headers: Record<string, string>, body: unknown, during: () => Promise<void>): Request {
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      await during();
      controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
      controller.close();
    },
  }, { highWaterMark: 0 });
  return new Request(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: stream });
}

describe("a hold set and lifted while a report's body arrives", () => {
  it("answers a volume callback and a chunk report 503 and writes nothing, and the same reports are taken afterwards", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    const before = await written(spec.run_id);
    const auth = { Authorization: `Bearer ${spec.callback.token}` };
    const vid = spec.volumes[0].volume_id;
    const volume = await handleVolumeCallback(
      { ...deps(), waitUntil: () => undefined } as any,
      slowBody(`${ORIGIN}/api/pipeline/runs/${spec.run_id}/volumes/${vid}/callback`, { ...auth, "Idempotency-Key": `${spec.run_id}:report` }, reportFor(spec), cycleHold),
      { runId: spec.run_id, volumeId: vid },
    );
    expect([volume.status, await volume.json()]).toEqual([503, { error: "preservation_held" }]);
    expect(await written(spec.run_id)).toEqual(before);
    const chunkBody = { spec_version: 1, run_id: spec.run_id, chunk_index: 0, attempt: "1.1", conclusion: "success", unreported_volume_ids: [], halted_volume_ids: [] };
    const chunk = await handleChunkComplete(
      { db: drizzle(env.DB), env: testEnv(), now: () => clock, newId: () => crypto.randomUUID() },
      slowBody(`${ORIGIN}/api/pipeline/runs/${spec.run_id}/complete`, { ...auth, "Idempotency-Key": `${spec.run_id}:chunk:0:1.1` }, chunkBody, cycleHold),
      { runId: spec.run_id },
    );
    expect([chunk.status, await chunk.json()]).toEqual([503, { error: "preservation_held" }]);
    expect(await written(spec.run_id)).toEqual(before);
    expect((await post(spec, reportFor(spec))).status).toBe(200);
  });
});

/** `base` for the object `ocflId`, its second copy's path with it: a spec that validates. */
function withObjectId(base: PreserveVolumeSpec, ocflId: string): PreserveVolumeSpec {
  const v = base.volumes[0];
  const secondCopy = v.second_copy === null ? null : { ...v.second_copy, path: `${v.second_copy.root}/${ocflId}/` };
  return validatePreserveVolumeSpec({ ...base, run_id: crypto.randomUUID(), volumes: [{ ...v, object: { ...v.object, id: ocflId }, second_copy: secondCopy }] });
}

/** A D1 binding that runs `before` just before its first batch and `after` just after it, once. */
function aroundBatchD1(before: () => Promise<void>, after: () => Promise<void>): D1Database {
  let fired = false;
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          if (fired) return target.batch(statements);
          fired = true;
          await before();
          const result = await target.batch(statements);
          await after();
          return result;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The tick's dependencies with a dispatch that runs `during` before it answers `status`. */
function dispatchingDeps(status: number, during: () => Promise<void>, db: D1Database = env.DB): IntakeDeps {
  const dispatch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body ?? "{}")));
    await during();
    return new Response(null, { status });
  }) as typeof fetch;
  return { ...deps(), db: drizzle(db), fetchImpl: withTokenExchange(dispatch) };
}

describe("the preservation hold set while a tick is under way", () => {
  it("leaves a run claimed before the hold undispatched, and the next tick starts it as its first attempt", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    const raced = { ...deps(), db: drizzle(hookedD1(() => setHold(true))) };
    const counts = await runPreservationIntakeTick(raced);
    expect(counts).toMatchObject({ held: true, started: 0, declined: 0 });
    expect(intakeTickLine(counts)).toBe("preservation intake: held, nothing read or started");
    expect([sent.length, await count("pipeline_runs"), await count("pipeline_run_chunks"), await count("preservation_intake_runs"),
      await count("preservation_volume_holders")]).toEqual([0, 0, 0, 0, 0]);
    expect((await first<{ c: string | null }>("SELECT preservation_considered_at AS c FROM capture_deliveries")).c).toBeNull();
    await setHold(false);
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    expect(await all("SELECT attempt, status FROM preservation_intake_runs")).toEqual([{ attempt: 1, status: "dispatched" }]);
    expect(sent).toHaveLength(1);
  });

  it("leaves a copy retry claimed before the hold undispatched, counts no attempt and records no decline", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    expect((await post(v1, secondCopyFailed(v1))).status).toBe(200);
    clock += COPY_RETRY_GAPS_MS[0];
    sent = [];
    const raced = { ...deps(), db: drizzle(hookedD1(() => setHold(true))) };
    expect(await runPreservationIntakeTick(raced)).toMatchObject({ held: true, copyRetries: 0, declined: 0 });
    expect(sent).toHaveLength(0);
    expect(await count("pipeline_runs")).toBe(1);
    expect(await all("SELECT copy_only, status, json_extract(error, '$.copy_retry_declined') AS declined FROM preservation_intake_runs"))
      .toEqual([{ copy_only: 0, status: "second_copy_failed", declined: null }]);
    await setHold(false);
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBe(1);
    expect(await first("SELECT attempt FROM preservation_intake_runs WHERE copy_only = 1")).toEqual({ attempt: 1 });
  });

  it("writes nothing after a dispatch GitHub took while the hold was set; the run's report is taken once it is lifted", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    expect((await runPreservationIntakeTick(dispatchingDeps(204, () => setHold(true)))).started).toBe(1);
    expect(sent).toHaveLength(1);
    const runId = (await runs())[0].id;
    expect(await first("SELECT status FROM pipeline_runs WHERE id = ?", runId)).toEqual({ status: "pending" });
    expect(await first("SELECT status FROM pipeline_run_chunks WHERE run_id = ?", runId)).toEqual({ status: "pending" });
    expect(await first("SELECT status FROM preservation_intake_runs WHERE run_id = ?", runId)).toEqual({ status: "dispatched" });
    await setHold(false);
    const spec = await specOf(runId);
    expect((await post(spec, reportFor(spec))).status).toBe(200);
  });

  it("writes nothing after a dispatch that failed while the hold was set", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(dispatchingDeps(500, () => setHold(true)));
    const runId = (await runs())[0].id;
    expect(await first("SELECT status, error FROM pipeline_runs WHERE id = ?", runId)).toEqual({ status: "pending", error: null });
    expect(await first("SELECT status, error FROM preservation_intake_runs WHERE run_id = ?", runId)).toEqual({ status: "dispatched", error: null });
  });

  it("answers 503, not 409, a volume callback whose batch the hold suppressed, though the hold is lifted before the read-back", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    const before = await written(spec.run_id);
    const res = await post(spec, reportFor(spec), spec.callback.token, `${spec.run_id}:report`,
      aroundBatchD1(() => setHold(true), () => setHold(false)));
    expect([res.status, res.json]).toEqual([503, { error: "preservation_held" }]);
    expect(await written(spec.run_id)).toEqual(before);
    expect((await post(spec, reportFor(spec))).status).toBe(200);
  });

  it("answers 503, not 409, a disagreeing report whose batch the hold suppressed", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    const before = await written(spec.run_id);
    const res = await post(spec, reportFor(spec, "done", { bucketHead: { name: "v9", inventoryOf: "elsewhere" } }), spec.callback.token,
      `${spec.run_id}:report`, aroundBatchD1(() => setHold(true), () => setHold(false)));
    expect([res.status, res.json]).toEqual([503, { error: "preservation_held" }]);
    expect(await written(spec.run_id)).toEqual(before);
  });

  it("answers 503, not 409, a chunk report whose batch the hold suppressed, though the hold is lifted before the read-back", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    const before = await written(spec.run_id);
    const res = await completeChunkVia(spec.run_id, spec.callback.token, aroundBatchD1(() => setHold(true), () => setHold(false)));
    expect([res.status, res.json]).toEqual([503, { error: "preservation_held" }]);
    expect(await written(spec.run_id)).toEqual(before);
    expect((await completeChunkVia(spec.run_id, spec.callback.token, env.DB)).status).toBe(200);
  });

  it("closes no run whose token expired when the hold is set after the route's check, and answers 503", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    const before = await written(spec.run_id);
    clock += INTAKE_TOKEN_MS + 1;
    const volume = await post(spec, reportFor(spec), spec.callback.token, `${spec.run_id}:report`, claimBeforeBatchD1(() => setHold(true)));
    expect([volume.status, volume.json]).toEqual([503, { error: "preservation_held" }]);
    expect(await written(spec.run_id)).toEqual(before);
    await setHold(false);
    const chunk = await completeChunkVia(spec.run_id, spec.callback.token, claimBeforeBatchD1(() => setHold(true)));
    expect([chunk.status, chunk.json]).toEqual([503, { error: "preservation_held" }]);
    expect(await written(spec.run_id)).toEqual(before);
    await setHold(false);
    expect((await post(spec, reportFor(spec))).status).toBe(401);
    expect((await first<{ revoked: number | null }>("SELECT token_revoked_at AS revoked FROM pipeline_runs WHERE id = ?", spec.run_id)).revoked).not.toBeNull();
  });
});

describe("the preservation hold and the dispatch request", () => {
  it("sends no dispatch when the hold is set while the installation token is fetched, and takes the claim back", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    const dispatch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const exchange = withTokenExchange(dispatch);
    let tokens = 0;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (/access_tokens/.test(String(input))) {
        tokens++;
        await setHold(true);
      }
      return exchange(input, init);
    }) as typeof fetch;
    const counts = await runPreservationIntakeTick({ ...deps(), fetchImpl });
    expect(tokens).toBe(1);
    expect(counts).toMatchObject({ held: true, started: 0 });
    expect(sent).toHaveLength(0);
    expect([await count("pipeline_runs"), await count("preservation_intake_runs"), await count("preservation_volume_holders")]).toEqual([0, 0, 0]);
    await setHold(false);
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    expect(await all("SELECT attempt FROM preservation_intake_runs")).toEqual([{ attempt: 1 }]);
  });
});

describe("the preservation hold and the closing of expired runs", () => {
  /** A preservation run dispatched and silent past its token's expiry, and a volume run past its own. */
  async function expiredRuns() {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const preserve = (await runs())[0].id;
    await seedRun("volume-run-1", "volume_run", clock + 1000);
    clock += INTAKE_TOKEN_MS + 1;
    return preserve;
  }
  const state = async (runId: string) =>
    first("SELECT p.status, p.token_revoked_at AS revoked, i.status AS intake FROM pipeline_runs p " +
      "LEFT JOIN preservation_intake_runs i ON i.run_id = p.id WHERE p.id = ?", runId);
  const sweepDeps = (db: D1Database = env.DB) => ({
    db: drizzle(db), reader: { getText: async () => null } as any, now: clock, workingBucket: "test-working", canonicalFor: async () => null,
  });

  it("closes no preservation run in the scheduled sweep while the hold is set, and closes other runs as before", async () => {
    const preserve = await expiredRuns();
    const before = await state(preserve);
    await setHold(true);
    await runPipelineSweep(sweepDeps());
    expect(await state(preserve)).toEqual(before);
    expect((await first<{ revoked: number | null }>("SELECT token_revoked_at AS revoked FROM pipeline_runs WHERE id = 'volume-run-1'")).revoked)
      .not.toBeNull();
    await setHold(false);
    await runPipelineSweep(sweepDeps());
    expect((await state(preserve)).revoked).not.toBeNull();
  });

  it("closes no preservation run by a workspace's expiry while the hold is set", async () => {
    const preserve = await expiredRuns();
    const before = await state(preserve);
    await setHold(true);
    await expireRun(drizzle(env.DB), { tenantId: DEFAULT_TEST_TENANT_ID }, clock);
    expect(await state(preserve)).toEqual(before);
    expect((await first<{ revoked: number | null }>("SELECT token_revoked_at AS revoked FROM pipeline_runs WHERE id = 'volume-run-1'")).revoked)
      .not.toBeNull();
  });

  it("closes nothing and holds nothing for review in a tick when the hold is set after the tick's check", async () => {
    const preserve = await expiredRuns();
    const before = await state(preserve);
    expect(before).toMatchObject({ revoked: null, intake: "dispatched" });
    const raced = { ...deps(), db: drizzle(beforeStatementD1('update "pipeline_runs"', () => setHold(true))) };
    await runPreservationIntakeTick(raced);
    expect(await state(preserve)).toEqual(before);
    await setHold(false);
    await runPreservationIntakeTick(deps());
    expect(await state(preserve)).toMatchObject({ intake: "needs_review" });
    expect((await state(preserve)).revoked).not.toBeNull();
  });

  it("holds nothing for review in a tick when the hold is set between the tick's expiry and its review hold", async () => {
    const preserve = await expiredRuns();
    // The run is closed by another reader first, so only the review hold remains for the tick.
    await expirePreservationRuns(drizzle(env.DB), { runId: preserve, tenantId: DEFAULT_TEST_TENANT_ID }, clock);
    const before = await state(preserve);
    const raced = { ...deps(), db: drizzle(beforeStatementD1("UPDATE preservation_intake_runs SET status = 'needs_review'", () => setHold(true))) };
    await runPreservationIntakeTick(raced);
    expect(await state(preserve)).toEqual(before);
    expect(before).toMatchObject({ intake: "dispatched" });
  });
});

/** A run of `kind` whose callback token, `token`, expires at `expiresAt`. */
async function seedKindRun(id: string, kind: "volume_run" | "review_run", tokenHash: string, expiresAt: number) {
  await insertRow("pipeline_runs", {
    id, tenant_id: DEFAULT_TEST_TENANT_ID, federation_id: DEFAULT_TEST_FEDERATION_ID,
    user_id: kind === "volume_run" ? deciderId : null, kind, purpose: kind === "volume_run" ? "wave" : null,
    status: "dispatched", runner_image: `ghcr.io/test/runner@sha256:${digest("image")}`, script_version: "v1.6.0",
    arch: "x64", max_review_frac: 1, spec_key: `specs/${id}.json`, spec_sha256: digest(`spec ${id}`), spec_url_expires_at: expiresAt - 1,
    chunk_count: 1, volume_count: 1, volumes_reported: 0, callback_token_hash: tokenHash, token_expires_at: expiresAt,
    token_revoked_at: null, created_at: clock,
  });
}

/** Runs `body` with no `preservation_hold` table, as a database before migration 0147 has none, and puts it back. */
async function withoutHoldTable(body: () => Promise<void>) {
  await env.DB.exec("DROP TABLE preservation_hold");
  try {
    await body();
  } finally {
    await env.DB.prepare(PRESERVATION_HOLD_DDL).run();
  }
}

describe("processing and review runs, whatever becomes of the hold", () => {
  const revoked = async (id: string) =>
    (await first<{ revoked: number | null }>("SELECT token_revoked_at AS revoked FROM pipeline_runs WHERE id = ?", id)).revoked;

  it("expire in the scheduled sweep and a workspace's expiry with no hold table; the sweep runs every step, then fails", async () => {
    await withoutHoldTable(async () => {
      await seedKindRun("volume-a", "volume_run", digest("a"), clock + 1000);
      await seedKindRun("review-a", "review_run", digest("b"), clock + 1000);
      await seedKindRun("volume-b", "volume_run", digest("c"), clock + 1000);
      clock += 2000;
      // Every statement the sweep prepares, in order, so the steps after the failed preservation expiry can be seen.
      const prepared: string[] = [];
      const recording = new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "prepare") return (query: string) => { prepared.push(query); return target.prepare(query); };
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await expect(runPipelineSweep({
        db: drizzle(recording), reader: { getText: async () => null } as any, now: clock, workingBucket: "test-working", canonicalFor: async () => null,
      })).rejects.toThrow(/preservation_hold/);
      // Processing and review runs closed; the flag ingestion and the publications step ran after the failure.
      expect([await revoked("volume-a"), await revoked("review-a"), await revoked("volume-b")]).toEqual([clock, clock, clock]);
      const failedAt = prepared.findIndex((q) => q.includes("preservation_hold"));
      expect(failedAt).toBeGreaterThan(-1);
      expect(prepared.slice(failedAt + 1).some((q) => q.includes('from "pipeline_run_volumes"'))).toBe(true);
      expect(prepared.slice(failedAt + 1).some((q) => q.includes("pipeline_publications"))).toBe(true);
      await seedKindRun("volume-c", "volume_run", digest("d"), clock + 1000);
      clock += 2000;
      await expireRun(drizzle(env.DB), { tenantId: DEFAULT_TEST_TENANT_ID }, clock);
      expect(await revoked("volume-c")).toBe(clock);
      await expect(expirePreservationRuns(drizzle(env.DB), { allTenants: true }, clock)).rejects.toThrow(/preservation_hold/);
    });
  });

  it("answer an expired processing callback 401 with no hold table, and close the run", async () => {
    await withoutHoldTable(async () => {
      const minted = await mintRunToken();
      await seedKindRun("volume-x", "volume_run", minted.hash, clock + 1000);
      clock += 2000;
      const request = new Request(`${ORIGIN}/api/pipeline/runs/volume-x/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${minted.token}`, "Idempotency-Key": "volume-x:chunk:0:1.1" },
        body: "{}",
      });
      const res = await handleChunkComplete({ db: drizzle(env.DB), env: testEnv(), now: () => clock, newId: () => crypto.randomUUID() }, request, { runId: "volume-x" });
      expect([res.status, await res.json()]).toEqual([401, { error: "token_expired" }]);
      expect(await revoked("volume-x")).toBe(clock);
      const volume = new Request(`${ORIGIN}/api/pipeline/runs/volume-x/volumes/v-1/callback`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${minted.token}`, "Idempotency-Key": "k" },
        body: "{}",
      });
      const res2 = await handleVolumeCallback(
        { db: drizzle(env.DB), env: testEnv(), reader: { getText: async () => null } as any, waitUntil: () => {}, now: () => clock, newId: () => crypto.randomUUID() },
        volume,
        { runId: "volume-x", volumeId: "v-1" },
      );
      expect(res2.status).toBe(401);
    });
  });

  it("never name the hold table in the statements that expire them", () => {
    const db = drizzle(env.DB);
    for (const scope of [{ allTenants: true as const }, { tenantId: DEFAULT_TEST_TENANT_ID }, { runId: "r", tenantId: DEFAULT_TEST_TENANT_ID }]) {
      expect(expireRun(db, scope, clock).toSQL().sql).not.toContain("preservation_hold");
      expect(expirePreservationRuns(db, scope, clock).toSQL().sql).toContain("preservation_hold");
    }
  });
});

describe("a dispatch check that fails", () => {
  /** The tick's dependencies with a fetch that runs `onToken` when the installation token is fetched. */
  function tokenHookDeps(onToken: () => Promise<void>, db: D1Database = env.DB): IntakeDeps {
    const dispatch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const exchange = withTokenExchange(dispatch);
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (/access_tokens/.test(String(input))) await onToken();
      return exchange(input, init);
    }) as typeof fetch;
    return { ...deps(), db: drizzle(db), fetchImpl };
  }
  /** Console errors written while `body` runs. */
  async function errorsDuring(body: () => Promise<void>): Promise<string[]> {
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    try {
      await body();
    } finally {
      console.error = original;
    }
    return lines;
  }

  it("sends nothing and takes the claim back, so the next tick starts the run as its first attempt", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    const tick = tokenHookDeps(() => env.DB.exec("DROP TABLE preservation_hold").then(() => undefined));
    try {
      await expect(runPreservationIntakeTick(tick)).rejects.toThrow(/preservation_hold/);
    } finally {
      await env.DB.prepare(PRESERVATION_HOLD_DDL).run();
    }
    expect(sent).toHaveLength(0);
    expect([await count("pipeline_runs"), await count("pipeline_run_chunks"), await count("preservation_intake_runs"),
      await count("preservation_volume_holders")]).toEqual([0, 0, 0, 0]);
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    expect(await all("SELECT attempt, status FROM preservation_intake_runs")).toEqual([{ attempt: 1, status: "dispatched" }]);
  });

  it("leaves the claim as it is and logs both errors when it cannot be taken back", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    let broken = false;
    const binding = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch" && broken) return async () => { throw new Error("D1 batch failed"); };
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const tick = tokenHookDeps(async () => {
      broken = true;
      await env.DB.exec("DROP TABLE preservation_hold");
    }, binding);
    let lines: string[] = [];
    try {
      lines = await errorsDuring(async () => {
        await expect(runPreservationIntakeTick(tick)).rejects.toThrow(/preservation_hold/);
      });
    } finally {
      await env.DB.prepare(PRESERVATION_HOLD_DDL).run();
    }
    expect(sent).toHaveLength(0);
    const runId = (await runs())[0].id;
    expect(await first("SELECT status FROM preservation_intake_runs WHERE run_id = ?", runId)).toEqual({ status: "dispatched" });
    expect(await first("SELECT status, token_revoked_at AS revoked FROM pipeline_runs WHERE id = ?", runId)).toEqual({ status: "pending", revoked: null });
    const line = lines.find((l) => l.includes(runId));
    expect(line).toBeDefined();
    expect(line).toMatch(/the hold could not be read before the dispatch \(Error\)/);
    expect(line).toMatch(/the claim could not be taken back \(Error\)/);
  });
});

/** A D1 binding that runs `before` once, just before its `n`th batch (counting from 1). */
function beforeNthBatchD1(n: number, before: () => Promise<void>): D1Database {
  let seen = 0;
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          seen++;
          if (seen === n) await before();
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe("a claim the hold stops before anything is sent", () => {
  const claimRows = async () =>
    [await count("pipeline_runs"), await count("pipeline_run_chunks"), await count("preservation_intake_runs"), await count("preservation_volume_holders")];
  /** The next tick, with the hold off and its table in place, starts the run as its first attempt. */
  async function startsAsFirstAttempt() {
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    expect(await all("SELECT attempt, status FROM preservation_intake_runs")).toEqual([{ attempt: 1, status: "dispatched" }]);
  }

  it("is taken back when the first hold read after the claim fails, and the read's error is thrown", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    // After the claim's batch, the hold table goes, so the next read of the hold fails.
    const tick = { ...deps(), db: drizzle(hookedD1(() => env.DB.exec("DROP TABLE preservation_hold").then(() => undefined))) };
    try {
      await expect(runPreservationIntakeTick(tick)).rejects.toThrow(/preservation_hold/);
    } finally {
      await env.DB.prepare(PRESERVATION_HOLD_DDL).run();
    }
    expect(sent).toHaveLength(0);
    expect(await claimRows()).toEqual([0, 0, 0, 0]);
    await startsAsFirstAttempt();
  });

  it("is taken back, and the tick held, when the hold is set before a failed spec store's batch", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    const failingStore = { putSpec: async () => { throw new Error("spec store down"); }, presignGet: async () => "https://spec.test/x" };
    // The claim is the first batch; the spec store's failure batch is the second.
    const tick = { ...deps(), specStore: failingStore, db: drizzle(beforeNthBatchD1(2, () => setHold(true))) };
    expect(await runPreservationIntakeTick(tick)).toMatchObject({ held: true, started: 0 });
    expect(sent).toHaveLength(0);
    expect(await claimRows()).toEqual([0, 0, 0, 0]);
    await setHold(false);
    await startsAsFirstAttempt();
  });

  it("is taken back, and the tick held, when the hold is set while a token that cannot be minted is fetched", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    const dispatch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const refused = withTokenExchange(dispatch, { status: 500 });
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (/access_tokens/.test(String(input))) await setHold(true);
      return refused(input, init);
    }) as typeof fetch;
    expect(await runPreservationIntakeTick({ ...deps(), fetchImpl })).toMatchObject({ held: true, started: 0 });
    expect(sent).toHaveLength(0);
    expect(await claimRows()).toEqual([0, 0, 0, 0]);
    await setHold(false);
    clearGitHubAppCaches();
    await startsAsFirstAttempt();
  });
});

describe("a whole hold cycle between an operation's start and its write", () => {
  it("makes a volume callback write nothing and answer 503; the report is taken when sent again", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    const before = await written(spec.run_id);
    const res = await post(spec, reportFor(spec), spec.callback.token, `${spec.run_id}:report`, claimBeforeBatchD1(cycleHold));
    expect([res.status, res.json]).toEqual([503, { error: "preservation_held" }]);
    expect(await written(spec.run_id)).toEqual(before);
    expect((await post(spec, reportFor(spec))).status).toBe(200);
  });

  it("makes a chunk report and an expired token's closure write nothing and answer 503", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    const before = await written(spec.run_id);
    const chunk = await completeChunkVia(spec.run_id, spec.callback.token, claimBeforeBatchD1(cycleHold));
    expect([chunk.status, chunk.json]).toEqual([503, { error: "preservation_held" }]);
    expect(await written(spec.run_id)).toEqual(before);
    clock += INTAKE_TOKEN_MS + 1;
    const expired = await post(spec, reportFor(spec), spec.callback.token, `${spec.run_id}:report`, claimBeforeBatchD1(cycleHold));
    expect([expired.status, expired.json]).toEqual([503, { error: "preservation_held" }]);
    expect(await written(spec.run_id)).toEqual(before);
  });

  it("makes a claim write nothing; the tick ends held, counts no decline, and the next tick starts the run", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    const raced = { ...deps(), db: drizzle(beforeBatchWithD1("INSERT INTO pipeline_runs", cycleHold)) };
    expect(await runPreservationIntakeTick(raced)).toMatchObject({ held: true, started: 0, declined: 0 });
    expect([await count("pipeline_runs"), await count("preservation_intake_runs"), sent.length]).toEqual([0, 0, 0]);
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
  });

  it("stops a dispatch whose token was fetched across the cycle, and takes the claim back", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    const dispatch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const exchange = withTokenExchange(dispatch);
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (/access_tokens/.test(String(input))) await cycleHold();
      return exchange(input, init);
    }) as typeof fetch;
    expect(await runPreservationIntakeTick({ ...deps(), fetchImpl })).toMatchObject({ held: true, started: 0 });
    expect(sent).toHaveLength(0);
    expect([await count("pipeline_runs"), await count("preservation_intake_runs")]).toEqual([0, 0]);
    expect((await runPreservationIntakeTick(deps())).started).toBe(1);
    expect(await all("SELECT attempt FROM preservation_intake_runs")).toEqual([{ attempt: 1 }]);
  });
});

describe("the tick's own records while the hold is set", () => {
  it("does not mark a delivery considered: the tick ends held, and the next tick marks it", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    expect((await post(v1, reportFor(v1))).status).toBe(200);
    clock += 60_000;
    // The same captures again: the delivery is declined as unchanged, and marked considered.
    await deliver([{ record: 1, name: "p1" }]);
    const raced = { ...deps(), db: drizzle(beforeBatchWithD1("SET preservation_considered_at", () => setHold(true))) };
    expect(await runPreservationIntakeTick(raced)).toMatchObject({ held: true, considered: 0 });
    const marked = () => first<{ n: number }>("SELECT COUNT(*) AS n FROM capture_deliveries WHERE preservation_considered_reason = 'unchanged'");
    expect((await marked()).n).toBe(0);
    await setHold(false);
    expect((await runPreservationIntakeTick(deps())).considered).toBe(1);
    expect((await marked()).n).toBe(1);
  });

  it("records no copy-retry decline: the tick ends held, and the next tick records it", async () => {
    await seedUnstartableCopies(1, 1_000_000_000);
    clock += 1;
    const recorded = async () =>
      (await first<{ n: number }>("SELECT COUNT(*) AS n FROM preservation_intake_runs WHERE json_extract(error, '$.copy_retry_declined') IS NOT NULL")).n;
    const raced = { ...deps(), db: drizzle(beforeBatchWithD1("copy_retry_declined", () => setHold(true))) };
    expect(await runPreservationIntakeTick(raced)).toMatchObject({ held: true, declined: 0 });
    expect(await recorded()).toBe(0);
    await setHold(false);
    expect((await runPreservationIntakeTick(deps())).declined).toBe(1);
    expect(await recorded()).toBe(1);
  });
});

describe("a Worker that runs before migration 0147", () => {
  it("refuses: with no hold table, a tick and a preservation callback fail, and write nothing", async () => {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const spec = await specOf((await runs())[0].id);
    const before = await written(spec.run_id);
    await env.DB.exec("DROP TABLE preservation_hold");
    try {
      await expect(runPreservationIntakeTick(deps())).rejects.toThrow(/preservation_hold/);
      await expect(post(spec, reportFor(spec))).rejects.toThrow(/preservation_hold/);
      expect(await written(spec.run_id)).toEqual(before);
      expect(await count("pipeline_runs")).toBe(1);
    } finally {
      await env.DB.prepare(PRESERVATION_HOLD_DDL).run();
    }
  });
});

/**
 * `n` versions 1 of objects of one volume in `federationId`, each with a full run that reported `second_copy_failed`
 * `age` ms ago and whose stored spec is `base` with the object's own id: a spec that validates.
 */
async function seedCopiesWithSpecs(n: number, age: number, federationId: string, base: PreserveVolumeSpec) {
  const volumeId = await anotherVolume("co-ahr-not-f001");
  const deliveryId = crypto.randomUUID();
  await insertRow("capture_deliveries", {
    tenant_id: DEFAULT_TEST_TENANT_ID, id: deliveryId, route: "file", scanner_id: null, reference_code: "f1", pipeline_volume_id: volumeId,
    body_sha256: digest(`body ${deliveryId}`), state: "registered", problems: "[]", answer_status: 200, answer_body: "{}", records: "[]",
    openings: 0, rejected_records: 0, received_at: clock, seq: ++seq, preservation_considered_at: clock, preservation_considered_reason: "seeded",
    preservation_considered_revision: 0,
  });
  const statements: D1PreparedStatement[] = [];
  for (let k = 0; k < n; k++) {
    const runId = `fed-${k}`;
    const ocflId = `co-ahr/fed-${k}`;
    const at = clock - age + k;
    const spec = withObjectId(base, ocflId);
    await env.SPEC_BUCKET.put(`specs/${runId}.json`, JSON.stringify(spec));
    statements.push(
      env.DB.prepare(
        "INSERT INTO pipeline_runs (id, tenant_id, federation_id, user_id, kind, purpose, status, runner_image, script_version, arch, " +
          "max_review_frac, spec_key, spec_sha256, spec_url_expires_at, chunk_count, volume_count, volumes_reported, callback_token_hash, " +
          "token_expires_at, token_revoked_at, created_at) VALUES (?, ?, ?, NULL, 'preserve_volume', NULL, 'completed', ?, 'v1.6.0', 'x64', 1, ?, ?, ?, 1, 1, 0, ?, ?, ?, ?)",
      ).bind(runId, DEFAULT_TEST_TENANT_ID, federationId, `ghcr.io/test/runner@sha256:${digest("image")}`, `specs/${runId}.json`,
        digest(`spec ${runId}`), at, digest(`token ${runId}`), at + 1, at, at),
      env.DB.prepare(
        "INSERT INTO preservation_objects (id, federation_id, tenant_id, ocfl_id, reference_code, unit_kind, head_version, inventory_sha256, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, 'tomo', 1, ?, ?, ?)",
      ).bind(`object-fed-${k}`, federationId, DEFAULT_TEST_TENANT_ID, ocflId, `f-${k}`, digest(`inventory f${k}`), at, at),
      env.DB.prepare(
        "INSERT INTO preservation_versions (tenant_id, object_id, number, created, message, user_name, file_count, byte_count, inventory_sha256, recorded_at) " +
          "VALUES (?, ?, 1, '2026-07-20T00:00:00Z', 'Seeded', 'Neogranadina', 1, 10, ?, ?)",
      ).bind(DEFAULT_TEST_TENANT_ID, `object-fed-${k}`, digest(`inventory f${k}`), at),
      env.DB.prepare(
        "INSERT INTO preservation_intake_runs (tenant_id, run_id, federation_id, pipeline_volume_id, delivery_id, ocfl_id, version, copy_only, attempt, " +
          "qc_revision, spec_sha256, masters_set_sha256, expect, status, reported_at, created_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, 1, 0, 1, 0, ?, ?, '{}', 'second_copy_failed', ?, ?)",
      ).bind(DEFAULT_TEST_TENANT_ID, runId, federationId, volumeId, deliveryId, ocflId, digest(`spec ${runId}`), digest(`masters f${k}`), at, at),
    );
  }
  for (let k = 0; k < statements.length; k += 90) await env.DB.batch(statements.slice(k, k + 90));
}

describe("a federation whose secret prefix gives runner secret names the runner reserves", () => {
  /** The second federation, with preservation on, its second copy on Dropbox and the secret prefix `prefix`. */
  const enableSecond = (prefix: string) =>
    env.DB.prepare(
      "UPDATE federations SET preservation_enabled = 1, preservation_bucket = 'test-preservation-second', preservation_endpoint = ?, " +
        "preservation_second_copy_type = 'dropbox', preservation_second_copy_root = 'Second Root', preservation_secret_prefix = ? WHERE id = ?",
    ).bind(TEST_DELIVERY_ENDPOINT, prefix, SECOND_TEST_FEDERATION_ID).run();
  /** The first federation's v1, whose second copy failed: a copy retry that can start. */
  async function failedSecondCopy(): Promise<PreserveVolumeSpec> {
    await deliver([{ record: 1, name: "p1" }]);
    await runPreservationIntakeTick(deps());
    const v1 = await specOf((await runs())[0].id);
    expect((await post(v1, secondCopyFailed(v1))).status).toBe(200);
    return v1;
  }
  const secondFederationRuns = async () =>
    (await first<{ n: number }>("SELECT COUNT(*) AS n FROM preservation_intake_runs WHERE federation_id = ? AND copy_only = 1", SECOND_TEST_FEDERATION_ID)).n;
  const declinesRecorded = async () =>
    (await first<{ n: number }>("SELECT COUNT(*) AS n FROM preservation_intake_runs WHERE json_extract(error, '$.copy_retry_declined') IS NOT NULL")).n;

  it("is left out of the tick's copy retries at its first refusal, so a later federation's retry starts in the same tick", { timeout: 120_000 }, async () => {
    await enableSecond("GITHUB_ARCHIVE");
    const v1 = await failedSecondCopy();
    // More than both of a tick's passes read, every one older than the first federation's version.
    await seedCopiesWithSpecs(2 * INTAKE_CANDIDATE_PAGE * INTAKE_CANDIDATE_PAGES + 1, 1_000_000_000, SECOND_TEST_FEDERATION_ID, v1);
    clock += COPY_RETRY_GAPS_MS[0];
    expect(await runPreservationIntakeTick(deps())).toMatchObject({ copyRetries: 1, declined: 1 });
    const retry = await specOf((await runs()).at(-1)!.id);
    expect([retry.volumes[0].copy_only, retry.volumes[0].object.id]).toEqual([true, OCFL_ID]);
    expect([await secondFederationRuns(), await declinesRecorded()]).toEqual([0, 0]);
  });

  it("has its versions tried again once the prefix is corrected", { timeout: 60_000 }, async () => {
    await enableSecond("RUNNER_ARCHIVE");
    const v1 = await failedSecondCopy();
    await seedCopiesWithSpecs(INTAKE_CANDIDATE_PAGE + 1, 1_000_000_000, SECOND_TEST_FEDERATION_ID, v1);
    clock += COPY_RETRY_GAPS_MS[0];
    expect((await runPreservationIntakeTick(deps())).declined).toBe(1);
    expect([await secondFederationRuns(), await declinesRecorded()]).toEqual([0, 0]);
    await enableSecond("PRESERVATION_SECOND");
    clock += 60_000;
    expect((await runPreservationIntakeTick(deps())).copyRetries).toBeGreaterThanOrEqual(1);
    expect(await secondFederationRuns()).toBe(1);
    const run = await first<{ id: string }>("SELECT run_id AS id FROM preservation_intake_runs WHERE federation_id = ? AND copy_only = 1", SECOND_TEST_FEDERATION_ID);
    const retry = await specOf(run.id);
    expect(retry.volumes[0].secrets.dropbox_token).toBe("PRESERVATION_SECOND_DROPBOX_TOKEN");
    expect(retry.volumes[0].object.id).toBe("co-ahr/fed-0");
  });

  it("declines only the version when the version's own spec is the cause", async () => {
    const v1 = await failedSecondCopy();
    // A stored spec whose object id is not the version's: the copy path disagrees, for this version alone.
    await enableSecond("PRESERVATION_SECOND");
    await seedCopiesWithSpecs(2, 1_000_000_000, SECOND_TEST_FEDERATION_ID, v1);
    await env.SPEC_BUCKET.put("specs/fed-0.json", JSON.stringify(withObjectId(v1, "co-ahr/elsewhere")));
    clock += COPY_RETRY_GAPS_MS[0];
    // fed-0 is declined alone and nothing is recorded; fed-1 of the same federation still starts, and so does the
    // first federation's version.
    expect(await runPreservationIntakeTick(deps())).toMatchObject({ copyRetries: 2, declined: 1 });
    expect([await secondFederationRuns(), await declinesRecorded()]).toEqual([1, 0]);
    const run = await first<{ ocfl: string }>("SELECT ocfl_id AS ocfl FROM preservation_intake_runs WHERE federation_id = ? AND copy_only = 1", SECOND_TEST_FEDERATION_ID);
    expect(run.ocfl).toBe("co-ahr/fed-1");
  });
});

// @version v0.12.0
