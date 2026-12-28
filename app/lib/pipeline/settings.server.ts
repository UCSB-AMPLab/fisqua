/**
 * Media Pipeline — a Collection's Settings and its Sample
 *
 * This module deals with the settings captured volumes are processed
 * with, and with the sample that shows they are right. A steward gives
 * settings to a description at any level, and they apply to every
 * captured volume below it, except the volumes with settings of their
 * own at a nearer level.
 *
 *   - `saveLevelSettings` writes the next version of a level's settings
 *     and points the captured volumes below it at the nearest level that
 *     has settings, in one batch. A version is never changed. Published
 *     volumes keep the settings they were made with, which their run
 *     records; the pointer is what the volume took when it was written,
 *     and what a volume takes now is always worked out from the hierarchy
 *     (`./settings-sql`). A save that changes nothing is refused as
 *     `unchanged`, since a new version needs a new sample, and one that
 *     would change the settings of a volume being published as
 *     `publishing`, since its images would go out under the old ones.
 *   - The sample of a version is a list of volumes, kept for each version
 *     of the runner. `reserveSample` adds volumes, up to the limit, and
 *     `removeFromSample` takes one out while another remains.
 *   - `passSample` passes the version for the runner version now in use,
 *     once each volume of the sample was processed with both and its page
 *     check ended in `accepted`; then every checked volume waiting for the
 *     pass becomes ready.
 *   - `becomeReadyStatement` is the one way a volume with a capture
 *     delivery becomes `ready`: the last check of its last run accepted
 *     its pages, the settings that run applied have a pass for its runner
 *     version, and they are still the volume's settings. The end of a
 *     check, a pass and the sweep run it (`./page-check.server`).
 *
 * Settings are three questions: bound volumes (`platen` `v`) or flat
 * sheets (`none`); a dark or a light background; and what the material
 * is. Only manuscripts and photographs (`tonal`) are accepted: print is
 * refused as `print_unavailable`.
 *
 * @version v0.12.0
 */
import { sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { Tenant, User } from "../../context";
import { pipelineVolumes } from "../../db/schema";
import type { PipelineBackground } from "../validation/enums";
import { requireMediaPipelineAccess } from "./access.server";
import { rawBatchItem } from "./callback.server";
import { runHoldsVolumesSql } from "./run-state.server";
import { stewardAuditStatement } from "./steward-audit.server";
import {
  atOrBelowSql,
  capturedSql,
  checkEndedSql,
  gatePassedSql,
  latestCheckIdSql,
  nearestScopeSql,
  nothingLeftSql,
  settingsCurrentSql,
  takesLevelSql,
} from "./settings-sql";

export { capturedSql, checkEndedSql, gatePassedSql, latestCheckIdSql, nearestScopeSql, settingsCurrentSql };

/** The most volumes a sample holds. */
export const SAMPLE_LIMIT = 16;
const TONE_PRESET = "default";

type Db = DrizzleD1Database<any>;
type Batch = [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]];

export interface SettingsDeps {
  db: Db;
  now: () => number;
  newId: () => string;
  /** The runner version now in use, as `PIPELINE_SCRIPT_VERSION` has it. */
  scriptVersion: string;
}

export interface LevelSettings {
  descriptionId: string;
  bound: boolean;
  background: PipelineBackground;
  material: "tonal" | "print";
}

export type SaveSettingsResult =
  | { ok: true; declarationId: string; volumes: number }
  | { ok: false; reason: "not_found" | "print_unavailable" | "invalid" | "unchanged" | "publishing" };

const latestVersion = (tenantId: string, descriptionId: string) =>
  sql`(SELECT MAX(version) FROM pipeline_recipe_declarations WHERE tenant_id = ${tenantId} AND scope_description_id = ${descriptionId})`;

/** Gives a level its next version of settings (module header). */
export async function saveLevelSettings(deps: SettingsDeps, tenant: Tenant, user: User, input: LevelSettings): Promise<SaveSettingsResult> {
  const { db } = deps;
  await requireMediaPipelineAccess(db, tenant, user);
  if (input.material === "print") return { ok: false, reason: "print_unavailable" };
  if (input.material !== "tonal" || (input.background !== "dark" && input.background !== "light") || typeof input.bound !== "boolean") {
    return { ok: false, reason: "invalid" };
  }
  const t = tenant.id;
  const level = await db.get<{ id: string }>(sql`SELECT id FROM descriptions WHERE id = ${input.descriptionId} AND tenant_id = ${t}`);
  if (!level) return { ok: false, reason: "not_found" };

  const now = deps.now();
  const id = deps.newId();
  const platen = input.bound ? "v" : "none";
  const landed = sql`EXISTS (SELECT 1 FROM pipeline_recipe_declarations WHERE id = ${id} AND tenant_id = ${t})`;
  const volumeDescription = sql`${pipelineVolumes.descriptionId}`;
  const same = sql`EXISTS (SELECT 1 FROM pipeline_recipe_declarations
    WHERE tenant_id = ${t} AND scope_description_id = ${level.id} AND version = ${latestVersion(t, level.id)}
      AND platen = ${platen} AND background = ${input.background} AND output_class = 'tonal' AND ocr = 0 AND advanced_params = '{}')`;
  // A volume being published goes out with the settings it was claimed with.
  const publishing = sql`EXISTS (SELECT 1 FROM pipeline_publications p JOIN pipeline_volumes v ON v.id = p.pipeline_volume_id AND v.tenant_id = p.tenant_id
    WHERE p.tenant_id = ${t} AND p.status IN ('claimed','copying') AND ${capturedSql(t, sql`v.id`)} AND ${takesLevelSql(t, sql`v.description_id`, sql`${level.id}`)})`;
  await db.batch([
    // The version is worked out as it is written, so two saves at once
    // give two versions.
    rawBatchItem(
      db,
      sql`INSERT INTO pipeline_recipe_declarations
          (id, tenant_id, scope_description_id, version, platen, background, output_class, ocr, ocr_lang, tone_preset, advanced_params, created_by, created_at)
        SELECT ${id}, ${t}, ${level.id}, COALESCE(${latestVersion(t, level.id)}, 0) + 1, ${platen}, ${input.background}, 'tonal', 0, NULL, ${TONE_PRESET}, '{}', ${user.id}, ${now}
        FROM descriptions l WHERE l.id = ${level.id} AND l.tenant_id = ${t} AND NOT ${same} AND NOT ${publishing}`,
    ),
    rawBatchItem(
      db,
      sql`UPDATE pipeline_volumes SET recipe_scope_description_id = ${nearestScopeSql(t, volumeDescription)}
        WHERE tenant_id = ${t} AND kind = 'volume_run' AND ${landed}
          AND ${capturedSql(t, sql`${pipelineVolumes.id}`)}
          AND ${atOrBelowSql(t, volumeDescription, sql`${level.id}`)}`,
    ),
    stewardAuditStatement(db, {
      id: deps.newId(), tenantId: t, user, kind: "pipeline_settings", objectId: id, step: "saved", now, landed,
      details: { descriptionId: level.id, platen, background: input.background, outputClass: "tonal" },
    }),
  ] as Batch);

  const written = await db.get<{ n: number }>(sql`SELECT
    (SELECT COUNT(*) FROM pipeline_volumes v WHERE v.tenant_id = ${t} AND v.kind = 'volume_run' AND ${capturedSql(t, sql`v.id`)}
      AND ${takesLevelSql(t, sql`v.description_id`, sql`${level.id}`)}) AS n
    WHERE ${landed}`);
  if (!written) {
    const why = await db.get<{ same: number }>(sql`SELECT ${same} AS same`);
    return { ok: false, reason: Number(why?.same) === 1 ? "unchanged" : "publishing" };
  }
  return { ok: true, declarationId: id, volumes: Number(written.n) };
}

// ---------------------------------------------------------------------------
// The sample
// ---------------------------------------------------------------------------

export interface SampleKey {
  tenantId: string;
  declarationId: string;
  scriptVersion: string;
}

const inSample = (k: SampleKey) =>
  sql`sv.declaration_id = ${k.declarationId} AND sv.script_version = ${k.scriptVersion} AND sv.removed_at IS NULL`;

/** The volumes now in a sample. */
export async function readSample(db: Db, key: SampleKey): Promise<string[]> {
  const found = await db.all<{ id: string }>(sql`SELECT sv.pipeline_volume_id AS id FROM pipeline_sample_volumes sv WHERE sv.tenant_id = ${key.tenantId} AND ${inSample(key)} ORDER BY sv.added_at, sv.pipeline_volume_id`);
  return found.map((r) => r.id);
}

/**
 * Adds volumes to a sample, all of them or, when they would take it past
 * the limit, none. A volume taken out earlier is put back. Returns those
 * the call added, or null when the sample has no room for them.
 */
export async function reserveSample(db: Db, key: SampleKey, volumeIds: string[], userId: string, now: number): Promise<string[] | null> {
  const before = new Set(await readSample(db, key));
  const added = volumeIds.filter((id) => !before.has(id));
  if (added.length === 0) return [];
  const list = JSON.stringify(added);
  await db.run(sql`INSERT INTO pipeline_sample_volumes (tenant_id, declaration_id, script_version, pipeline_volume_id, added_by, added_at)
    SELECT ${key.tenantId}, ${key.declarationId}, ${key.scriptVersion}, j.value, ${userId}, ${now} FROM json_each(${list}) j
    WHERE (SELECT COUNT(*) FROM pipeline_sample_volumes sv WHERE sv.tenant_id = ${key.tenantId} AND ${inSample(key)} AND sv.pipeline_volume_id NOT IN (SELECT value FROM json_each(${list}))) + ${added.length} <= ${SAMPLE_LIMIT}
    ON CONFLICT (declaration_id, script_version, pipeline_volume_id) DO UPDATE SET
      added_by = excluded.added_by, added_at = excluded.added_at, removed_by = NULL, removed_at = NULL
      WHERE pipeline_sample_volumes.removed_at IS NOT NULL`);
  const after = new Set(await readSample(db, key));
  return added.every((id) => after.has(id)) ? added : null;
}

/**
 * Takes back volumes `reserveSample` added for a run that did not start.
 * One that another steward's run holds by now stays in the sample.
 */
export async function releaseSample(db: Db, key: SampleKey, volumeIds: string[], userId: string, addedAt: number): Promise<void> {
  if (volumeIds.length === 0) return;
  await db.run(sql`DELETE FROM pipeline_sample_volumes
    WHERE tenant_id = ${key.tenantId} AND declaration_id = ${key.declarationId} AND script_version = ${key.scriptVersion}
      AND added_by = ${userId} AND added_at = ${addedAt}
      AND pipeline_volume_id IN (SELECT value FROM json_each(${JSON.stringify(volumeIds)}))
      AND NOT EXISTS (SELECT 1 FROM pipeline_volumes v JOIN pipeline_runs r ON r.id = v.held_by_run_id AND r.tenant_id = v.tenant_id
        WHERE v.tenant_id = ${key.tenantId} AND v.id = pipeline_sample_volumes.pipeline_volume_id AND (${runHoldsVolumesSql(addedAt)}))`);
}

export type RemoveFromSampleResult = { ok: true } | { ok: false; reason: "last_volume" | "not_found" };

/** Takes a volume out of the sample, while another remains. */
export async function removeFromSample(
  deps: SettingsDeps,
  tenant: Tenant,
  user: User,
  input: { declarationId: string; volumeId: string },
): Promise<RemoveFromSampleResult> {
  const { db } = deps;
  await requireMediaPipelineAccess(db, tenant, user);
  const key: SampleKey = { tenantId: tenant.id, declarationId: input.declarationId, scriptVersion: deps.scriptVersion };
  const now = deps.now();
  const target = sql`declaration_id = ${key.declarationId} AND script_version = ${key.scriptVersion} AND pipeline_volume_id = ${input.volumeId}`;
  const before = await readSample(db, key);
  if (!before.includes(input.volumeId)) return { ok: false, reason: "not_found" };
  await db.batch([
    rawBatchItem(
      db,
      sql`UPDATE pipeline_sample_volumes SET removed_by = ${user.id}, removed_at = ${now}
        WHERE tenant_id = ${key.tenantId} AND ${target} AND removed_at IS NULL
          AND EXISTS (SELECT 1 FROM pipeline_sample_volumes sv WHERE sv.tenant_id = ${key.tenantId} AND ${inSample(key)} AND sv.pipeline_volume_id <> ${input.volumeId})`,
    ),
    stewardAuditStatement(db, {
      id: deps.newId(), tenantId: tenant.id, user, kind: "pipeline_sample", objectId: input.declarationId, step: "volume_removed", now,
      details: { volumeId: input.volumeId, scriptVersion: key.scriptVersion },
      landed: sql`EXISTS (SELECT 1 FROM pipeline_sample_volumes WHERE tenant_id = ${key.tenantId} AND ${target} AND removed_by = ${user.id} AND removed_at = ${now})`,
    }),
  ] as Batch);
  return (await readSample(db, key)).includes(input.volumeId) ? { ok: false, reason: "last_volume" } : { ok: true };
}

/** Whether sample row `sv` was processed with the sample's settings and runner, and its pages accepted. */
export const sampleCheckedSql = (tenantId: string) => sql`EXISTS (
  SELECT 1 FROM pipeline_volumes pv
  JOIN pipeline_run_volumes rv ON rv.tenant_id = pv.tenant_id AND rv.run_id = pv.last_run_id AND rv.pipeline_volume_id = pv.id
  JOIN pipeline_runs r ON r.id = rv.run_id AND r.tenant_id = rv.tenant_id
  WHERE pv.id = sv.pipeline_volume_id AND pv.tenant_id = ${tenantId} AND pv.state IN ('prepared','ready','published')
    AND rv.declaration_id = sv.declaration_id AND r.script_version = sv.script_version
    AND ${checkEndedSql(tenantId, sql`pv.id`, sql`pv.last_run_id`, "accepted")})`;

export type PassSampleResult = { ok: true } | { ok: false; reason: "empty" | "not_checked" | "changed" };

/**
 * Passes a version of settings for the runner version now in use (module
 * header). `changed` is a version that is no longer its level's latest.
 */
export async function passSample(
  deps: SettingsDeps,
  tenant: Tenant,
  user: User,
  input: { declarationId: string; note?: string | null },
): Promise<PassSampleResult> {
  const { db } = deps;
  await requireMediaPipelineAccess(db, tenant, user);
  const t = tenant.id;
  const key: SampleKey = { tenantId: t, declarationId: input.declarationId, scriptVersion: deps.scriptVersion };
  const now = deps.now();
  const id = deps.newId();
  const note = input.note?.trim() ? input.note.trim().slice(0, 2000) : null;
  const latest = sql`EXISTS (SELECT 1 FROM pipeline_recipe_declarations d WHERE d.id = ${key.declarationId} AND d.tenant_id = ${t}
    AND d.version = (SELECT MAX(m.version) FROM pipeline_recipe_declarations m WHERE m.tenant_id = d.tenant_id AND m.scope_description_id = d.scope_description_id))`;
  const some = sql`EXISTS (SELECT 1 FROM pipeline_sample_volumes sv WHERE sv.tenant_id = ${key.tenantId} AND ${inSample(key)})`;
  const unchecked = sql`EXISTS (SELECT 1 FROM pipeline_sample_volumes sv WHERE sv.tenant_id = ${key.tenantId} AND ${inSample(key)} AND NOT ${sampleCheckedSql(t)})`;
  await db.batch([
    rawBatchItem(
      db,
      sql`INSERT OR IGNORE INTO pipeline_gate_passes (id, tenant_id, declaration_id, script_version, sample_run_id, passed_by, passed_at, note)
        SELECT ${id}, ${t}, ${key.declarationId}, ${key.scriptVersion},
          (SELECT pv.last_run_id FROM pipeline_sample_volumes sv JOIN pipeline_volumes pv ON pv.id = sv.pipeline_volume_id AND pv.tenant_id = sv.tenant_id
           JOIN pipeline_runs r ON r.id = pv.last_run_id AND r.tenant_id = pv.tenant_id
           WHERE sv.tenant_id = ${key.tenantId} AND ${inSample(key)} ORDER BY r.created_at DESC LIMIT 1),
          ${user.id}, ${now}, ${note}
        WHERE ${latest} AND ${some} AND NOT ${unchecked}`,
    ),
    becomeReadyStatement(db, { tenantId: t, declarationId: key.declarationId, now }),
    stewardAuditStatement(db, {
      id: deps.newId(), tenantId: t, user, kind: "pipeline_sample", objectId: key.declarationId, step: "passed", now,
      details: { scriptVersion: key.scriptVersion },
      landed: sql`EXISTS (SELECT 1 FROM pipeline_gate_passes WHERE id = ${id} AND tenant_id = ${t})`,
    }),
  ] as Batch);
  const after = await db.get<{ passed: number; latest: number; some: number }>(sql`SELECT
    EXISTS (SELECT 1 FROM pipeline_gate_passes WHERE tenant_id = ${t} AND declaration_id = ${key.declarationId} AND script_version = ${key.scriptVersion}) AS passed,
    ${latest} AS latest, ${some} AS some`);
  if (Number(after?.passed) === 1) return { ok: true };
  if (Number(after?.latest) !== 1) return { ok: false, reason: "changed" };
  return { ok: false, reason: Number(after?.some) === 1 ? "not_checked" : "empty" };
}

// ---------------------------------------------------------------------------
// Ready
// ---------------------------------------------------------------------------

/**
 * Moves captured volumes from `prepared` to `ready` where nothing is left
 * to do before publication (module header): one volume, or every volume
 * whose last run applied `declarationId`.
 */
export function becomeReadyStatement(
  db: Db,
  args: { tenantId: string; volumeId?: string; declarationId?: string; now: number },
): BatchItem<"sqlite"> {
  const t = args.tenantId;
  const volume = sql`${pipelineVolumes.id}`;
  const run = sql`${pipelineVolumes.lastRunId}`;
  const only = args.volumeId === undefined ? sql`1` : sql`id = ${args.volumeId}`;
  const applied =
    args.declarationId === undefined
      ? sql`1`
      : sql`EXISTS (SELECT 1 FROM pipeline_run_volumes ar WHERE ar.tenant_id = ${t} AND ar.run_id = ${run} AND ar.pipeline_volume_id = ${volume} AND ar.declaration_id = ${args.declarationId})`;
  return rawBatchItem(
    db,
    sql`UPDATE pipeline_volumes SET state = 'ready', updated_at = ${args.now}
      WHERE tenant_id = ${t} AND ${only} AND state = 'prepared' AND open_review_count = 0
        AND ${applied} AND ${nothingLeftSql(t, volume, run)}`,
  );
}

// @version v0.12.0
