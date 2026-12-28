/**
 * Media Pipeline — the Levels with Settings, for the Collections Screen
 *
 * This module deals with what Collections shows: the levels of the
 * archive whose settings the captured volumes below them take, and the
 * captured volumes that have none.
 *
 *   - `cards` has one for each level with settings and a captured volume
 *     at or below it: the volumes that take them, which leaves out those
 *     with settings at a nearer level, and their pages; the three
 *     settings; the sample of the runner version now in use, with whether
 *     each volume in it has been checked; when the settings were passed
 *     for that version; and whether they were passed for another one, so
 *     that a new runner is why they need a sample again.
 *   - `levels` has the levels that could be given settings of their own:
 *     every description at or above a captured volume that has none. Each
 *     names the level whose settings its volumes take now, and says how
 *     many unpublished volumes would take the new ones and how many of
 *     those have been processed and would have to be processed again.
 *   - `unset` counts the captured volumes no level gives settings to.
 *
 * `collectionsAction` is the body of the screen's action: saving a
 * level's settings, passing a sample, and taking a volume out of one.
 * The rules are in `./settings.server`, which refuses anyone but a
 * steward of the lead federation with a 403.
 *
 * @version v0.12.0
 */
import { sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { Tenant, User } from "../../context";
import type { PipelineBackground } from "../validation/enums";
import { passSample, removeFromSample, sampleCheckedSql, saveLevelSettings, type SettingsDeps } from "./settings.server";
import { capturedSql } from "./settings-sql";

/** The most levels read above a volume, as `./settings-sql` has it. */
const MAX_LEVELS = 40;

/** The unpublished volumes new settings would reach, and those of them already processed. */
export interface Affected {
  volumes: number;
  again: number;
}

export interface CollectionCard {
  descriptionId: string;
  title: string;
  code: string;
  volumes: number;
  pages: number;
  declarationId: string;
  bound: boolean;
  background: PipelineBackground;
  material: "tonal" | "print";
  sample: Array<{ id: string; code: string; checked: boolean }>;
  /** When these settings were passed for the runner now in use. */
  passedAt: number | null;
  /** They were passed for another version of the runner, and not for this one. */
  newRunner: boolean;
  affected: Affected;
}

export interface CollectionLevel extends Affected {
  id: string;
  title: string;
  code: string;
  /** The level whose settings its volumes take now; null for none. */
  under: string | null;
}

export interface Collections {
  cards: CollectionCard[];
  levels: CollectionLevel[];
  unset: { volumes: number; pages: number };
}

interface VolumeRow {
  id: string;
  state: string;
  pages: number;
}

export async function loadCollections(db: DrizzleD1Database<any>, tenantId: string, scriptVersion: string): Promise<Collections> {
  const t = tenantId;
  const volumes = await db.all<VolumeRow>(sql`SELECT v.id, v.state, v.expected_count AS pages
    FROM pipeline_volumes v WHERE v.tenant_id = ${t} AND v.kind = 'volume_run' AND ${capturedSql(t, sql`v.id`)}`);
  const settings = await db.all<{
    scope: string; id: string; platen: string; background: PipelineBackground; output_class: string; title: string | null; code: string; passed_at: number | null; other: number;
  }>(sql`SELECT d.scope_description_id AS scope, d.id, d.platen, d.background, d.output_class, s.title, s.reference_code AS code,
      (SELECT g.passed_at FROM pipeline_gate_passes g WHERE g.tenant_id = ${t} AND g.declaration_id = d.id AND g.script_version = ${scriptVersion}) AS passed_at,
      EXISTS (SELECT 1 FROM pipeline_gate_passes o WHERE o.tenant_id = ${t} AND o.declaration_id = d.id AND o.script_version <> ${scriptVersion}) AS other
    FROM pipeline_recipe_declarations d JOIN descriptions s ON s.id = d.scope_description_id AND s.tenant_id = ${t}
    WHERE d.tenant_id = ${t} AND d.version = (SELECT MAX(m.version) FROM pipeline_recipe_declarations m
      WHERE m.tenant_id = ${t} AND m.scope_description_id = d.scope_description_id)`);
  // Every level at or above each captured volume, nearest first.
  const chainRows = await db.all<{ volume_id: string; id: string; title: string | null; code: string }>(sql`WITH RECURSIVE up(volume_id, id, parent_id, title, code, n) AS (
      SELECT v.id, d.id, d.parent_id, d.title, d.reference_code, 0 FROM pipeline_volumes v JOIN descriptions d ON d.id = v.description_id AND d.tenant_id = ${t}
      WHERE v.tenant_id = ${t} AND v.kind = 'volume_run' AND ${capturedSql(t, sql`v.id`)}
      UNION ALL
      SELECT up.volume_id, p.id, p.parent_id, p.title, p.reference_code, up.n + 1 FROM up JOIN descriptions p ON p.id = up.parent_id
      WHERE p.tenant_id = ${t} AND up.n < ${sql.raw(String(MAX_LEVELS))})
    SELECT volume_id, id, title, code FROM up ORDER BY volume_id, n`);
  const sampleRows = await db.all<{ declaration_id: string; id: string; code: string; checked: number }>(sql`SELECT sv.declaration_id, v.id, v.reference_code AS code, ${sampleCheckedSql(t)} AS checked
    FROM pipeline_sample_volumes sv JOIN pipeline_volumes v ON v.id = sv.pipeline_volume_id AND v.tenant_id = ${t}
    WHERE sv.tenant_id = ${t} AND sv.script_version = ${scriptVersion} AND sv.removed_at IS NULL
      AND sv.declaration_id IN (SELECT value FROM json_each(${JSON.stringify(settings.map((s) => s.id))}))
    ORDER BY sv.added_at, v.reference_code`);

  const withSettings = new Set(settings.map((s) => s.scope));
  const name = (title: string | null, code: string) => title?.trim() || code;
  const again = (v: VolumeRow) => v.state === "prepared" || v.state === "ready";
  const chains = new Map<string, string[]>();
  const levels = new Map<string, CollectionLevel>();
  for (const r of chainRows) {
    chains.set(r.volume_id, [...(chains.get(r.volume_id) ?? []), r.id]);
    if (!withSettings.has(r.id) && !levels.has(r.id)) levels.set(r.id, { id: r.id, title: name(r.title, r.code), code: r.code, under: null, volumes: 0, again: 0 });
  }
  /** The level whose settings each volume takes. */
  const scopeOf = new Map<string, string>();
  for (const v of volumes) {
    const chain = chains.get(v.id) ?? [];
    const nearest = chain.findIndex((id) => withSettings.has(id));
    if (nearest !== -1) scopeOf.set(v.id, chain[nearest]);
    // A level nearer than the settings the volume takes would replace them.
    chain.forEach((id, i) => {
      const level = levels.get(id);
      if (!level) return;
      level.under = chain.slice(i).find((above) => withSettings.has(above)) ?? null;
      if ((nearest !== -1 && nearest < i) || v.state === "published") return;
      level.volumes += 1;
      if (again(v)) level.again += 1;
    });
  }

  const taking = (scope: string) => volumes.filter((v) => scopeOf.get(v.id) === scope);
  const pagesOf = (list: VolumeRow[]) => list.reduce((n, v) => n + Number(v.pages), 0);
  const above = new Set(chainRows.map((r) => r.id));
  const cards = settings.filter((s) => above.has(s.scope)).map((s): CollectionCard => {
    const own = taking(s.scope);
    const unpublished = own.filter((v) => v.state !== "published");
    return {
      descriptionId: s.scope,
      title: name(s.title, s.code),
      code: s.code,
      volumes: own.length,
      pages: pagesOf(own),
      declarationId: s.id,
      bound: s.platen === "v",
      background: s.background,
      material: s.output_class === "tonal" ? "tonal" : "print",
      sample: sampleRows.filter((r) => r.declaration_id === s.id).map((r) => ({ id: r.id, code: r.code, checked: Number(r.checked) === 1 })),
      passedAt: s.passed_at === null ? null : Number(s.passed_at),
      newRunner: s.passed_at === null && Number(s.other) === 1,
      affected: { volumes: unpublished.length, again: unpublished.filter(again).length },
    };
  });
  const none = volumes.filter((v) => !scopeOf.has(v.id));
  const byCode = (a: { code: string }, b: { code: string }) => a.code.localeCompare(b.code);
  return {
    cards: cards.sort(byCode),
    levels: [...levels.values()].filter((l) => l.volumes > 0).sort(byCode),
    unset: { volumes: none.length, pages: pagesOf(none) },
  };
}

export type CollectionsAnswer = { ok: boolean; intent: string; reason?: string };

/** The screen's action (module header). */
export async function collectionsAction(deps: SettingsDeps, tenant: Tenant, user: User, form: FormData): Promise<CollectionsAnswer> {
  const text = (name: string) => {
    const value = form.get(name);
    return typeof value === "string" ? value : "";
  };
  const intent = text("_action");
  const declarationId = text("declarationId");
  const answer = (r: { ok: boolean; reason?: string }): CollectionsAnswer => (r.ok ? { ok: true, intent } : { ok: false, intent, reason: r.reason });
  switch (intent) {
    case "save": {
      const bound = text("bound");
      const background = text("background");
      const material = text("material");
      if ((bound !== "yes" && bound !== "no") || (background !== "dark" && background !== "light") || (material !== "tonal" && material !== "print")) {
        return { ok: false, intent, reason: "invalid" };
      }
      return answer(await saveLevelSettings(deps, tenant, user, { descriptionId: text("descriptionId"), bound: bound === "yes", background, material }));
    }
    case "pass":
      return answer(await passSample(deps, tenant, user, { declarationId }));
    case "remove":
      return answer(await removeFromSample(deps, tenant, user, { declarationId, volumeId: text("volumeId") }));
    default:
      return { ok: false, intent, reason: "invalid" };
  }
}

// @version v0.12.0
