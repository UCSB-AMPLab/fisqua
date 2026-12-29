/**
 * Media Pipeline — Settings and Checks, the SQL Conditions
 *
 * This module deals with the conditions several statements share about a
 * volume's processing settings and its page check. Each is a fragment
 * for a larger statement, so a rule is written once and read the same
 * way by the start of a run, the callback, the screens and publication.
 * The module imports nothing from the server, since the registration
 * command renders `nearestScopeSql` as text.
 *
 *   - `nearestScopeSql`: the description whose settings a volume takes:
 *     the nearest from the volume's own upwards that has settings, and
 *     the volume's own when none has. Levels are walked by `parent_id`
 *     as the hierarchy is now, so a volume whose description was moved
 *     takes the settings of its new place; the scope stored on the volume
 *     (`recipe_scope_description_id`) decides nothing for a captured one.
 *   - `takesLevelSql`: whether a level's settings are, or would be, those
 *     of a description: no level nearer to it has any.
 *   - `moveChangesPublishingSql`: whether a move of a description would
 *     change the settings of a volume that is being published.
 *   - `settingsCurrentSql`: whether the settings a run applied to a
 *     captured volume are still the ones it would take now: the
 *     declaration is of the volume's present scope, and the latest there.
 *   - `capturedSql`: whether a volume came through a capture delivery.
 *   - `ifCapturedSql`: a condition that only a captured volume must meet.
 *   - `latestCheckIdSql`: the last page check of one run of a volume.
 *     A new capture asked for and withdrawn gives a run a second check,
 *     and the last one decides. Changes marked on a published volume
 *     (origin `change`) are not a check of the run.
 *   - `gatePassedSql`: whether the settings a run applied have a pass for
 *     the runner version that ran it.
 *   - `nothingLeftSql`: whether a captured volume has all it needs to be
 *     published besides its flags' verdicts: the last check of its last
 *     run accepted, a pass for that run's settings, and those settings
 *     still its own.
 *   - `onlyNewRunSql`: whether a volume's accepted pages wait for a pass
 *     that they can get only through a new run. Their settings have no
 *     pass for the runner version that made them, and either another
 *     version is in use now or the volume is not in the sample, so that
 *     the sample may have no volume that can be passed.
 *
 * The tenant is an id, or a column of the outer statement for one that
 * reads across tenants. Arguments that name a column of the outer
 * statement must be written with their table (`pipeline_volumes.id`),
 * because the fragments have tables of their own; their aliases all
 * begin with `sq_`.
 *
 * @version v0.12.0
 */
import { sql, type SQL } from "drizzle-orm";

/** The most levels walked upwards, so a loop in the hierarchy ends. */
const MAX_LEVELS = 40;

/** The levels above and including a description, nearest first, as `sq_up(id, parent_id, n)`. */
const levelsSql = (tenantId: string | SQL, descriptionId: SQL): SQL => sql`WITH RECURSIVE sq_up(id, parent_id, n) AS (
    SELECT sq_d.id, sq_d.parent_id, 0 FROM descriptions sq_d WHERE sq_d.id = ${descriptionId} AND sq_d.tenant_id = ${tenantId}
    UNION ALL
    SELECT sq_p.id, sq_p.parent_id, sq_up.n + 1 FROM sq_up JOIN descriptions sq_p ON sq_p.id = sq_up.parent_id
    WHERE sq_p.tenant_id = ${tenantId} AND sq_up.n < ${sql.raw(String(MAX_LEVELS))})`;

/** The nearest description from `descriptionId` upwards that has settings, or NULL. */
const declaredScopeSql = (tenantId: string | SQL, descriptionId: SQL): SQL => sql`(${levelsSql(tenantId, descriptionId)}
    SELECT sq_up.id FROM sq_up
    WHERE EXISTS (SELECT 1 FROM pipeline_recipe_declarations sq_r WHERE sq_r.tenant_id = ${tenantId} AND sq_r.scope_description_id = sq_up.id)
    ORDER BY sq_up.n LIMIT 1)`;

/** The description whose settings apply to one at `descriptionId` (module header). */
export function nearestScopeSql(tenantId: string | SQL, descriptionId: SQL): SQL {
  return sql`COALESCE(${declaredScopeSql(tenantId, descriptionId)}, ${descriptionId})`;
}

/**
 * Whether moving `descriptionId` from one parent to another would change
 * the settings of a captured volume that is being published: the volume
 * takes them from above the description, and the nearest level with
 * settings is not the same from the two parents.
 */
export function moveChangesPublishingSql(tenantId: string, descriptionId: string, fromParentId: string | null, toParentId: string): SQL {
  return sql`(${declaredScopeSql(tenantId, sql`${fromParentId}`)} IS NOT ${declaredScopeSql(tenantId, sql`${toParentId}`)}
    AND NOT EXISTS (SELECT 1 FROM pipeline_recipe_declarations sq_own WHERE sq_own.tenant_id = ${tenantId} AND sq_own.scope_description_id = ${descriptionId})
    AND EXISTS (SELECT 1 FROM pipeline_publications sq_pb JOIN pipeline_volumes sq_pv ON sq_pv.id = sq_pb.pipeline_volume_id AND sq_pv.tenant_id = sq_pb.tenant_id
      WHERE sq_pb.tenant_id = ${tenantId} AND sq_pb.status IN ('claimed','copying') AND ${capturedSql(tenantId, sql`sq_pv.id`)}
        AND ${takesLevelSql(tenantId, sql`sq_pv.description_id`, sql`${descriptionId}`)}))`;
}

/** Whether `levelId` is the description at `descriptionId` or one above it. */
export function atOrBelowSql(tenantId: string | SQL, descriptionId: SQL, levelId: SQL): SQL {
  return sql`EXISTS (${levelsSql(tenantId, descriptionId)} SELECT 1 FROM sq_up WHERE sq_up.id = ${levelId})`;
}

/** Whether the settings of `levelId` are, or would be, the ones of the description at `descriptionId` (module header). */
export function takesLevelSql(tenantId: string | SQL, descriptionId: SQL, levelId: SQL): SQL {
  return sql`EXISTS (${levelsSql(tenantId, descriptionId)} SELECT 1 FROM sq_up WHERE sq_up.id = ${levelId}
    AND NOT EXISTS (SELECT 1 FROM sq_up sq_near JOIN pipeline_recipe_declarations sq_r ON sq_r.tenant_id = ${tenantId} AND sq_r.scope_description_id = sq_near.id
      WHERE sq_near.n < sq_up.n))`;
}

/** Whether the volume at `volumeId` has a capture delivery registered. */
export function capturedSql(tenantId: string | SQL, volumeId: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM capture_deliveries sq_cd WHERE sq_cd.tenant_id = ${tenantId} AND sq_cd.pipeline_volume_id = ${volumeId} AND sq_cd.state = 'registered')`;
}

/** `condition`, for a volume with a capture delivery; a volume without one meets it as it is. */
export function ifCapturedSql(tenantId: string | SQL, volumeId: SQL, condition: SQL): SQL {
  return sql`(NOT ${capturedSql(tenantId, volumeId)} OR ${condition})`;
}

/** Whether the settings run `runId` applied to volume `volumeId` are the ones it would take now. */
export function settingsCurrentSql(tenantId: string | SQL, volumeId: SQL, runId: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM pipeline_run_volumes sq_rv
    JOIN pipeline_volumes sq_v ON sq_v.id = sq_rv.pipeline_volume_id AND sq_v.tenant_id = sq_rv.tenant_id
    JOIN pipeline_recipe_declarations sq_r ON sq_r.id = sq_rv.declaration_id AND sq_r.tenant_id = sq_rv.tenant_id
    WHERE sq_rv.tenant_id = ${tenantId} AND sq_rv.run_id = ${runId} AND sq_rv.pipeline_volume_id = ${volumeId}
      AND sq_r.scope_description_id = ${nearestScopeSql(tenantId, sql`sq_v.description_id`)}
      AND sq_r.version = (SELECT MAX(sq_m.version) FROM pipeline_recipe_declarations sq_m WHERE sq_m.tenant_id = sq_r.tenant_id AND sq_m.scope_description_id = sq_r.scope_description_id))`;
}

/** The id of the last page check of run `runId` over volume `volumeId`, or NULL. */
export function latestCheckIdSql(tenantId: string | SQL, volumeId: SQL, runId: SQL): SQL {
  return sql`(SELECT sq_c.id FROM pipeline_page_checks sq_c WHERE sq_c.tenant_id = ${tenantId} AND sq_c.pipeline_volume_id = ${volumeId} AND sq_c.run_id = ${runId} AND sq_c.origin = 'run' ORDER BY sq_c.created_at DESC, sq_c.rowid DESC LIMIT 1)`;
}

/** Whether that last check is finished with `outcome`. */
export function checkEndedSql(tenantId: string | SQL, volumeId: SQL, runId: SQL, outcome: "accepted" | "process_again" | "recapture"): SQL {
  return sql`EXISTS (SELECT 1 FROM pipeline_page_checks sq_e WHERE sq_e.tenant_id = ${tenantId} AND sq_e.outcome = ${outcome} AND sq_e.superseded_at IS NULL AND sq_e.id = ${latestCheckIdSql(tenantId, volumeId, runId)})`;
}

/** Whether the settings run `runId` applied to volume `volumeId` have a pass for the runner that ran it. */
export function gatePassedSql(tenantId: string | SQL, volumeId: SQL, runId: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM pipeline_run_volumes sq_g
    JOIN pipeline_runs sq_gr ON sq_gr.id = sq_g.run_id AND sq_gr.tenant_id = sq_g.tenant_id
    JOIN pipeline_gate_passes sq_gp ON sq_gp.tenant_id = sq_g.tenant_id AND sq_gp.declaration_id = sq_g.declaration_id AND sq_gp.script_version = sq_gr.script_version
    WHERE sq_g.tenant_id = ${tenantId} AND sq_g.run_id = ${runId} AND sq_g.pipeline_volume_id = ${volumeId})`;
}

/** Whether a captured volume lacks nothing for publication but its flags' verdicts (module header). */
export function nothingLeftSql(tenantId: string | SQL, volumeId: SQL, runId: SQL): SQL {
  return sql`(${capturedSql(tenantId, volumeId)} AND ${checkEndedSql(tenantId, volumeId, runId, "accepted")}
    AND ${gatePassedSql(tenantId, volumeId, runId)} AND ${settingsCurrentSql(tenantId, volumeId, runId)})`;
}

/** Whether the volume's accepted pages can get a pass only through a new run, with `scriptVersion` in use (module header). */
export function onlyNewRunSql(tenantId: string | SQL, volumeId: SQL, runId: SQL, scriptVersion: string): SQL {
  return sql`(${checkEndedSql(tenantId, volumeId, runId, "accepted")} AND NOT ${gatePassedSql(tenantId, volumeId, runId)}
    AND EXISTS (SELECT 1 FROM pipeline_runs sq_rr
      JOIN pipeline_run_volumes sq_rn ON sq_rn.tenant_id = sq_rr.tenant_id AND sq_rn.run_id = sq_rr.id AND sq_rn.pipeline_volume_id = ${volumeId}
      WHERE sq_rr.tenant_id = ${tenantId} AND sq_rr.id = ${runId}
        AND (${scriptVersion} NOT IN ('', sq_rr.script_version)
          OR NOT EXISTS (SELECT 1 FROM pipeline_sample_volumes sq_sv WHERE sq_sv.tenant_id = ${tenantId} AND sq_sv.pipeline_volume_id = ${volumeId}
            AND sq_sv.declaration_id = sq_rn.declaration_id AND sq_sv.script_version = sq_rr.script_version AND sq_sv.removed_at IS NULL))))`;
}

// @version v0.12.0
