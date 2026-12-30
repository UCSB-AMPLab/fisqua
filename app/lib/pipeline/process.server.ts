/**
 * Media Pipeline — Processing and Restricting Volumes from the Screens
 *
 * This module deals with the two things a steward does to volumes before
 * their pages are checked: sending them to be processed, and flagging one
 * as restricted.
 *
 * `processVolumes` takes the captured volumes a steward selected, works
 * out for each whether it can be processed, and starts the runs. The
 * answer has one line for each volume, in the order asked. It:
 *
 *   1. leaves out the volumes it cannot take, each with its reason
 *      (`ProcessRefusal`);
 *   2. groups the rest by their settings, since a sample shows only that
 *      one version of settings is right. A group whose settings have a
 *      pass for the present runner starts as a wave. Any other starts as
 *      a sample, and its volumes join the sample first, as many as it has
 *      room for;
 *   3. returns the volumes that were processed before to `received`. A
 *      volume in `prepared` or `ready` is processed again only when its
 *      page check ended in `process_again`, its settings are no longer
 *      the ones it was processed with, or its pages were accepted but
 *      their settings can get a pass only through a new run: the runner
 *      was replaced, or the volume is not in the sample. A volume in
 *      `received`, as one is when its new run was refused after this
 *      step, is processed whatever its last check says. Its
 *      `reopened_at` is not changed, so the scanner's requests for it are
 *      refused as before;
 *   4. starts one run for each group, with `maxReviewFrac` 1: how many
 *      pages are flagged says nothing about whether to go on, and a
 *      person looks at every page.
 *
 * A run is started only with the settings its volumes were grouped by:
 * one whose settings changed in between, or that another request took
 * out of the sample, is refused as `changed`, and the places taken in the
 * sample are given back.
 *
 * `startSampledRunAction` is the body of the media route that starts a
 * run of volumes named one by one. It holds the captured volumes of a
 * sample run to the same rule: they join the sample of their settings,
 * and a run they have no room for is refused, as is one with a captured
 * volume whose settings were first saved after its sample was read.
 *
 * A start that refuses the run because of some of its volumes is tried
 * again without them. One request starts at most `MAX_GROUPS` runs, so
 * that it stays under the number of queries one invocation may make; the
 * volumes of any further group are answered `later`, and the steward
 * sends them again.
 *
 * Two stewards who send the same volume start one run: the second claim
 * finds the volume held and is refused as `running`.
 *
 * `setRestricted` sets or clears a volume's restricted flag, except on a
 * published volume, on one that is being published and on one a run
 * holds.
 *
 * @version v0.12.0
 */
import { sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { drizzle } from "drizzle-orm/d1";
import { z } from "zod";
import { pipelineVolumes } from "../../db/schema";
import type { Tenant, User } from "../../context";
import { captureQcPendingSql } from "../capture/hold.server";
import { requireMediaPipelineAccess } from "./access.server";
import { rawBatchItem } from "./callback.server";
import { DEFAULT_RUN_CONFIG, startPipelineRun, startRunAction, StartRunRefusal, type PipelineDispatchEnv, type StartRunDeps, type StartRunInput } from "./dispatch.server";
import { manifestResolver } from "./manifest-inputs";
import { expireRun, runHoldsVolumesSql } from "./run-state.server";
import {
  capturedSql,
  checkEndedSql,
  nearestScopeSql,
  readSample,
  releaseSample,
  reserveSample,
  SAMPLE_LIMIT,
  settingsCurrentSql,
  type SampleKey,
  type SettingsDeps,
} from "./settings.server";
import { gatePassedSql, onlyNewRunSql } from "./settings-sql";
import { getPipelineSpecStore } from "./store.server";
import { stewardAuditStatement } from "./steward-audit.server";

/** The most volumes one request names. */
export const MAX_PROCESS_VOLUMES = 500;
/** The most runs one request starts (module header). */
export const MAX_GROUPS = 8;
/** How many times one group's start is tried, leaving out refused volumes each time. */
const MAX_ATTEMPTS = 3;

export type ProcessRefusal =
  | "no_settings"
  | "sample_full"
  | "not_approved"
  | "restricted"
  | "running"
  | "nothing_to_do"
  | "published"
  | "changed"
  | "later"
  | "full_image_unsupported"
  | "not_started";

export type ProcessResult = { volumeId: string; ok: true; runId: string } | { volumeId: string; ok: false; reason: ProcessRefusal };

interface Candidate {
  id: string;
  state: string;
  last_run_id: string | null;
  restricted: number;
  captured: number;
  held: number;
  qc_pending: number;
  declaration_id: string | null;
  passed: number;
  outdated: number;
  again: number;
}

/** Why a volume cannot be processed, or null. */
function refusalOf(v: Candidate | undefined): ProcessRefusal | null {
  if (v === undefined) return "changed";
  if (v.state === "published") return "published";
  if (Number(v.captured) !== 1) return "nothing_to_do";
  if (Number(v.restricted) !== 0) return "restricted";
  if (Number(v.held) === 1) return "running";
  if (Number(v.qc_pending) === 1) return "not_approved";
  if (v.declaration_id === null) return "no_settings";
  if (v.state !== "received" && Number(v.again) !== 1 && Number(v.outdated) !== 1) return "nothing_to_do";
  return null;
}

/** What a refused start says of each of the group's volumes. */
function refusalFrom(err: StartRunRefusal): ProcessRefusal {
  switch (err.code) {
    case "capture_qc_pending":
      return "not_approved";
    case "restricted_material":
      return "restricted";
    case "volume_in_open_run":
      return "running";
    case "regeneration_not_supported":
      return "published";
    case "no_declaration":
      return "no_settings";
    case "full_image_unsupported":
      return "full_image_unsupported";
    case "volume_state":
    case "volume_not_found":
    case "volume_pages_changed":
    case "settings_changed":
    case "gate_not_passed":
      return "changed";
    default:
      return "not_started";
  }
}

/** The volumes a refusal names, among those of the group; empty when it names none. */
function namedIn(err: StartRunRefusal, group: Array<{ id: string; code: string }>): string[] {
  const d = err.detail as Record<string, unknown>;
  const ids = new Set<string>(Array.isArray(d.volume_ids) ? (d.volume_ids as string[]) : []);
  if (typeof d.volume_id === "string") ids.add(d.volume_id);
  if (Array.isArray(d.volumes)) for (const v of d.volumes as Array<{ id?: string }>) if (v.id) ids.add(v.id);
  const codes = new Set<string>(Array.isArray(d.reference_codes) ? (d.reference_codes as string[]) : []);
  return group.filter((v) => ids.has(v.id) || codes.has(v.code)).map((v) => v.id);
}

/** What the processing screens' routes need, from the environment. */
export function processDepsFor(env: Env): StartRunDeps & SettingsDeps {
  return {
    db: drizzle(env.DB),
    env: env as PipelineDispatchEnv,
    // Built at the first write, so a missing setting is a refusal.
    specStore: {
      putSpec: (key, json) => getPipelineSpecStore(env).putSpec(key, json),
      presignGet: (key, expiresAt, now) => getPipelineSpecStore(env).presignGet(key, expiresAt, now),
    },
    fetchImpl: (input, init) => fetch(input, init),
    manifestResolverFor: manifestResolver,
    config: DEFAULT_RUN_CONFIG,
    now: () => Date.now(),
    newId: () => crypto.randomUUID(),
    scriptVersion: (env as PipelineDispatchEnv).PIPELINE_SCRIPT_VERSION ?? "",
  };
}

const processBody = z.object({ volumeIds: z.array(z.string().min(1).max(200)).min(1).max(5000) }).strict();
const restrictedBody = z.object({ restricted: z.boolean() }).strict();

/** The request's JSON when it fits `schema`, else null. */
export async function readJsonBody<T>(request: Request, schema: z.ZodType<T>): Promise<T | null> {
  try {
    const parsed = schema.safeParse(await request.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The processing route's action: `{ results }`, one for each volume asked for. */
export async function processVolumesAction(deps: StartRunDeps, request: Request, tenant: Tenant, user: User): Promise<Response> {
  await requireMediaPipelineAccess(deps.db, tenant, user);
  const body = await readJsonBody(request, processBody);
  if (body === null) return Response.json({ error: "invalid_request" }, { status: 400 });
  return Response.json({ results: await processVolumes(deps, tenant, user, body) });
}

/** The restriction route's action. */
export async function setRestrictedAction(deps: StartRunDeps, request: Request, volumeId: string, tenant: Tenant, user: User): Promise<Response> {
  await requireMediaPipelineAccess(deps.db, tenant, user);
  const body = await readJsonBody(request, restrictedBody);
  if (body === null) return Response.json({ error: "invalid_request" }, { status: 400 });
  const result = await setRestricted(deps, tenant, user, { volumeId, restricted: body.restricted });
  return Response.json(result, { status: result.ok ? 200 : result.reason === "not_found" ? 404 : 409 });
}

export async function processVolumes(
  deps: StartRunDeps,
  tenant: Tenant,
  user: User,
  input: { volumeIds: string[] },
): Promise<ProcessResult[]> {
  const { db } = deps;
  await requireMediaPipelineAccess(db, tenant, user);
  const t = tenant.id;
  const scriptVersion = deps.env.PIPELINE_SCRIPT_VERSION ?? "";
  const ids = [...new Set(input.volumeIds)].slice(0, MAX_PROCESS_VOLUMES);
  const results = new Map<string, ProcessResult>();
  const refuse = (id: string, reason: ProcessRefusal) => void results.set(id, { volumeId: id, ok: false, reason });
  for (const id of input.volumeIds.slice(MAX_PROCESS_VOLUMES)) if (!ids.includes(id)) refuse(id, "later");
  // A run whose token has run out holds nothing.
  await expireRun(db, { tenantId: t }, deps.now());

  // 1. What each volume is and what it would take.
  const list = JSON.stringify(ids);
  const now = deps.now();
  const vId = sql`v.id`;
  const vRun = sql`v.last_run_id`;
  const read = await db.all<Candidate & { code: string }>(sql`SELECT v.id, v.reference_code AS code, v.state, v.last_run_id, v.restricted,
      ${capturedSql(t, vId)} AS captured,
      EXISTS (SELECT 1 FROM pipeline_runs r WHERE r.id = v.held_by_run_id AND r.tenant_id = v.tenant_id AND (${runHoldsVolumesSql(now)})) AS held,
      d.id AS declaration_id,
      EXISTS (SELECT 1 FROM pipeline_gate_passes g WHERE g.tenant_id = ${t} AND g.declaration_id = d.id AND g.script_version = ${scriptVersion}) AS passed,
      NOT ${settingsCurrentSql(t, vId, vRun)} AS outdated,
      (${checkEndedSql(t, vId, vRun, "process_again")} OR ${onlyNewRunSql(t, vId, vRun, scriptVersion)}) AS again
    FROM (SELECT pv.*, ${nearestScopeSql(t, sql`pv.description_id`)} AS scope FROM pipeline_volumes pv
      WHERE pv.tenant_id = ${t} AND pv.id IN (SELECT value FROM json_each(${list}))) v
    LEFT JOIN pipeline_recipe_declarations d ON d.tenant_id = v.tenant_id AND d.scope_description_id = v.scope
      AND d.version = (SELECT MAX(m.version) FROM pipeline_recipe_declarations m WHERE m.tenant_id = v.tenant_id AND m.scope_description_id = v.scope)`);
  const pending = new Set(
    (await db.all<{ id: string }>(sql`SELECT pipeline_volumes.id AS id FROM pipeline_volumes
      WHERE pipeline_volumes.tenant_id = ${t} AND pipeline_volumes.id IN (SELECT value FROM json_each(${list})) AND ${captureQcPendingSql()}`)).map((r) => r.id),
  );
  const byId = new Map(read.map((v) => [v.id, { ...v, qc_pending: pending.has(v.id) ? 1 : 0 }]));

  // 2. The groups, in the order their first volume was asked for.
  const groups = new Map<string, { wave: boolean; volumes: Array<{ id: string; code: string; again: boolean; run: string | null }> }>();
  for (const id of ids) {
    const v = byId.get(id);
    const refused = refusalOf(v);
    if (refused !== null || v === undefined) {
      refuse(id, refused ?? "changed");
      continue;
    }
    const key = v.declaration_id as string;
    const group = groups.get(key) ?? { wave: Number(v.passed) === 1, volumes: [] };
    group.volumes.push({ id, code: v.code, again: v.state !== "received", run: v.last_run_id });
    groups.set(key, group);
  }

  let started = 0;
  for (const [declarationId, group] of groups) {
    if (started >= MAX_GROUPS) {
      for (const v of group.volumes) refuse(v.id, "later");
      continue;
    }
    started += 1;
    let volumes = group.volumes;
    const key: SampleKey = { tenantId: t, declarationId, scriptVersion };
    let reserved: string[] = [];
    const reservedAt = deps.now();
    if (!group.wave) {
      const present = new Set(await readSample(db, key));
      let room = SAMPLE_LIMIT - present.size;
      volumes = volumes.filter((v) => {
        if (present.has(v.id)) return true;
        if (room > 0) {
          room -= 1;
          return true;
        }
        refuse(v.id, "sample_full");
        return false;
      });
      if (volumes.length === 0) continue;
      const added = await reserveSample(db, key, volumes.map((v) => v.id), user.id, reservedAt);
      if (added === null) {
        for (const v of volumes) refuse(v.id, "sample_full");
        continue;
      }
      reserved = added;
    }

    // 3. Volumes processed before go back to received.
    const again = JSON.stringify(volumes.filter((v) => v.again).map((v) => v.id));
    if (again !== "[]") {
      const id = sql`${pipelineVolumes.id}`;
      const run = sql`${pipelineVolumes.lastRunId}`;
      // A volume accepted outside this sample has just joined it: the run
      // is the one read above, made with the settings and runner of the sample.
      const joining = JSON.stringify(volumes.filter((v) => reserved.includes(v.id)).map((v) => ({ id: v.id, run: v.run })));
      const joined = sql`(EXISTS (SELECT 1 FROM json_each(${joining}) j
          JOIN pipeline_run_volumes jv ON jv.tenant_id = ${t} AND jv.pipeline_volume_id = ${id} AND jv.run_id = ${run} AND jv.declaration_id = ${declarationId}
          JOIN pipeline_runs jr ON jr.tenant_id = ${t} AND jr.id = jv.run_id AND jr.script_version = ${scriptVersion}
          WHERE json_extract(j.value, '$.id') = ${id} AND json_extract(j.value, '$.run') = ${run})
        AND ${checkEndedSql(t, id, run, "accepted")} AND NOT ${gatePassedSql(t, id, run)})`;
      await db.run(sql`UPDATE pipeline_volumes SET state = 'received', updated_at = ${deps.now()}
        WHERE tenant_id = ${t} AND id IN (SELECT value FROM json_each(${again})) AND state IN ('prepared','ready')
          AND (${checkEndedSql(t, id, run, "process_again")} OR NOT ${settingsCurrentSql(t, id, run)} OR ${onlyNewRunSql(t, id, run, scriptVersion)} OR ${joined})
          AND NOT EXISTS (SELECT 1 FROM pipeline_publications p WHERE p.tenant_id = ${t} AND p.pipeline_volume_id = pipeline_volumes.id AND p.status IN ('claimed','copying'))`);
    }

    // 4. The run, without the volumes a refusal names.
    const left = new Map(volumes.map((v) => [v.id, v]));
    for (let attempt = 1; left.size > 0; attempt += 1) {
      try {
        const { runId } = await startPipelineRun(deps, {
          tenant,
          user,
          pipelineVolumeIds: [...left.keys()],
          kind: "volume_run",
          purpose: group.wave ? "wave" : "sample",
          maxReviewFrac: 1,
          declarationOf: new Map([...left.keys()].map((id) => [id, declarationId])),
        });
        await db.batch([
          stewardAuditStatement(db, {
            id: deps.newId(), tenantId: t, user, kind: "pipeline_volume", objectId: runId, step: "processed", now: deps.now(),
            details: { runId, volumes: left.size, declarationId, purpose: group.wave ? "wave" : "sample" },
          }),
        ] as [BatchItem<"sqlite">]);
        for (const id of left.keys()) results.set(id, { volumeId: id, ok: true, runId });
        break;
      } catch (err) {
        const refusal = err instanceof StartRunRefusal ? err : null;
        if (refusal === null) console.error(`processing: the run of ${left.size} volumes did not start (tenant ${t})`, (err as Error)?.name);
        else if (refusalFrom(refusal) === "not_started") console.error(`processing: a run was refused (tenant ${t}): ${refusal.code}`);
        const reason = refusal === null ? "not_started" : refusalFrom(refusal);
        const named = refusal === null ? [] : namedIn(refusal, [...left.values()]);
        const out = named.length > 0 && named.length < left.size && attempt < MAX_ATTEMPTS ? named : [...left.keys()];
        for (const id of out) {
          refuse(id, reason);
          left.delete(id);
        }
      }
    }
    await releaseSample(
      db,
      key,
      reserved.filter((id) => !left.has(id)),
      user.id,
      reservedAt,
    );
  }
  return [...new Set(input.volumeIds)].map((id) => results.get(id) ?? { volumeId: id, ok: false, reason: "changed" });
}

/** Starts a run; the captured volumes of a sample run join the sample of their settings first (module header). */
export async function startSampledRun(deps: StartRunDeps, input: StartRunInput): Promise<{ runId: string; chunkCount: number }> {
  if (input.purpose !== "sample" || input.kind !== "volume_run") return startPipelineRun(deps, input);
  const { db } = deps;
  const t = input.tenant.id;
  const taking = await db.all<{ id: string; declaration_id: string }>(sql`SELECT v.id, d.id AS declaration_id
    FROM (SELECT pv.id, pv.tenant_id, ${nearestScopeSql(t, sql`pv.description_id`)} AS scope FROM pipeline_volumes pv
      WHERE pv.tenant_id = ${t} AND pv.id IN (SELECT value FROM json_each(${JSON.stringify(input.pipelineVolumeIds)})) AND ${capturedSql(t, sql`pv.id`)}) v
    JOIN pipeline_recipe_declarations d ON d.tenant_id = v.tenant_id AND d.scope_description_id = v.scope
      AND d.version = (SELECT MAX(m.version) FROM pipeline_recipe_declarations m WHERE m.tenant_id = v.tenant_id AND m.scope_description_id = v.scope)`);
  const byDeclaration = new Map<string, string[]>();
  for (const v of taking) byDeclaration.set(v.declaration_id, [...(byDeclaration.get(v.declaration_id) ?? []), v.id]);
  const reservedAt = deps.now();
  const reserved: Array<{ key: SampleKey; ids: string[] }> = [];
  try {
    for (const [declarationId, ids] of byDeclaration) {
      const key: SampleKey = { tenantId: t, declarationId, scriptVersion: deps.env.PIPELINE_SCRIPT_VERSION ?? "" };
      const added = await reserveSample(db, key, ids, input.user.id, reservedAt);
      if (added === null) throw new StartRunRefusal("run_too_large", { limit: "sample_volumes", max: SAMPLE_LIMIT });
      reserved.push({ key, ids: added });
    }
    return await startPipelineRun(deps, { ...input, declarationOf: new Map(taking.map((v) => [v.id, v.declaration_id])) });
  } catch (err) {
    for (const r of reserved) await releaseSample(db, r.key, r.ids, input.user.id, reservedAt);
    throw err;
  }
}

/** The media route's action (module header). */
export const startSampledRunAction = (deps: StartRunDeps, request: Request, tenant: Tenant, user: User): Promise<Response> =>
  startRunAction(deps, request, tenant, user, startSampledRun);

export type SetRestrictedResult = { ok: true } | { ok: false; reason: "published" | "running" | "not_found" };

/** Sets or clears a volume's restricted flag (module header). */
export async function setRestricted(
  deps: Pick<StartRunDeps, "db" | "now" | "newId">,
  tenant: Tenant,
  user: User,
  input: { volumeId: string; restricted: boolean },
): Promise<SetRestrictedResult> {
  const { db } = deps;
  await requireMediaPipelineAccess(db, tenant, user);
  const t = tenant.id;
  const now = deps.now();
  const flag = input.restricted ? 1 : 0;
  const publishing = sql`EXISTS (SELECT 1 FROM pipeline_publications p WHERE p.tenant_id = ${t} AND p.pipeline_volume_id = pipeline_volumes.id AND p.status IN ('claimed','copying'))`;
  const held = sql`EXISTS (SELECT 1 FROM pipeline_runs r WHERE r.id = pipeline_volumes.held_by_run_id AND r.tenant_id = ${t} AND (${runHoldsVolumesSql(now)}))`;
  const auditId = deps.newId();
  // The audit row is written first, while the conditions of the change
  // still hold, and the change is made only where it was written.
  await db.batch([
    stewardAuditStatement(db, {
      id: auditId, tenantId: t, user, kind: "pipeline_volume", objectId: input.volumeId, step: input.restricted ? "restricted" : "unrestricted", now,
      landed: sql`EXISTS (SELECT 1 FROM pipeline_volumes WHERE tenant_id = ${t} AND id = ${input.volumeId} AND state <> 'published' AND restricted <> ${flag} AND NOT ${publishing} AND NOT ${held})`,
    }),
    rawBatchItem(
      db,
      sql`UPDATE pipeline_volumes SET restricted = ${flag}, updated_at = ${now}
        WHERE tenant_id = ${t} AND id = ${input.volumeId} AND EXISTS (SELECT 1 FROM audit_log a WHERE a.id = ${auditId})`,
    ),
  ] as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  const after = await db.get<{ state: string; restricted: number; publishing: number }>(
    sql`SELECT state, restricted, ${publishing} AS publishing FROM pipeline_volumes WHERE tenant_id = ${t} AND id = ${input.volumeId}`,
  );
  if (!after) return { ok: false, reason: "not_found" };
  if (Number(after.restricted) === flag) return { ok: true };
  return { ok: false, reason: after.state === "published" || Number(after.publishing) === 1 ? "published" : "running" };
}

// @version v0.12.0
