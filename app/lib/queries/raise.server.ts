/**
 * Cataloguing queries — raising a query from a passage
 *
 * This module deals with what the "Raise a query" dialog reads and
 * writes, behind `/api/queries/raise`, kept here so the route module
 * imports no server module outside its loader and action.
 *
 * `loadRaise` answers the dialog as it opens on a passage selected in a
 * field of a record: the record's reference code, the field's label key
 * and its value as it stands, the area (records for a description,
 * authorities for a person or place), and the projects the query can be
 * filed into. Those are the projects that hold the record's volume (the
 * volume of the description or of its nearest ancestor that has one);
 * for a record with no volume, every open project of the workspace. A
 * volunteer is offered only the projects of their own tasks that cover
 * the record for work: they may raise a query on nothing else. With
 * `canvases`, it also reads the record's manifest and lists its
 * canvases, each with its image service, for marking a box on an image
 * (`manifestCanvases`).
 *
 * `raiseQuery` refuses a project the dialog would not offer this person
 * for this record (`project_not_offered`), and builds, for a passage
 * selected in a date field (`date_expression`, `date_start`,
 * `date_end`), the date query of the description: the three fields
 * together, the expression first, the passage kept only when it is in
 * the expression, each with the value the dialog read (`dateValues`).
 * It files the query through `fileQuery`: the record, field
 * and passage the dialog was opened with, the value it read, the boxes
 * marked (crops, measured on the image as shown, so each carries the
 * size it was measured on as its `frame` and the filing scales it), the
 * filer's reading and an optional recommendation. Filing refuses a
 * value changed since it was read with the field's current text, and a
 * passage that does not occur exactly once; the dialog shows both.
 *
 * The manifest is read through an injected `fetchJson`, so tests never
 * reach the network.
 *
 * @version v0.12.0
 */

import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import { ACCESS_REFUSAL_STATUS } from "../access-refusal";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { RouterContextProvider } from "react-router";
import { tenantContext, userContext, type Tenant } from "../../context";
import { descriptions, entities, places, projects, projectVolumes, taskRecords, tasks } from "../../db/schema";
import { hasCapability, requireWorkSystem, withFederationCapabilities } from "../tenant";
import { loadTaskActor } from "../tasks/actor.server";
import { HELD_TASK_STATES } from "../tasks/types";
import { TASK_KINDS } from "../tasks/registry.server";
import { isConfinedVolunteer } from "../volunteer.server";
import { canvasImageServices, presentationVersion } from "../iiif.server";
import { fetchJsonOverHttp, type FetchJson, type CropCheck } from "../iiif-crops.server";
import { fileQuery } from "./file.server";
import { fieldKey, fieldLabelKey } from "./targets.server";
import { DATE_FIELDS } from "../decisions/queries/schemas";

type Ctx = Readonly<RouterContextProvider> & { cloudflare: { env: Env } };

export type RaiseRecordType = "description" | "entity" | "place";
const RECORD_TYPES: readonly RaiseRecordType[] = ["description", "entity", "place"];

export interface RaiseCanvas {
  id: string;
  label: string;
  width: number;
  height: number;
  imageServiceId: string;
  serviceVersion: 2 | 3;
  level: 0 | 1 | 2 | null;
}

/** The canvases of a version 3 manifest that have an image service of a known version. */
export function manifestCanvases(manifest: unknown): RaiseCanvas[] {
  if (presentationVersion(manifest) !== 3) return [];
  const items = (manifest as { items?: unknown }).items;
  if (!Array.isArray(items)) return [];
  const out: RaiseCanvas[] = [];
  for (const [i, c] of items.entries()) {
    if (!c || typeof c !== "object" || typeof (c as any).id !== "string") continue;
    const service = (canvasImageServices(manifest, (c as any).id) ?? []).find((s) => s.version !== null);
    if (!service) continue;
    const label = (c as any).label;
    out.push({
      id: (c as any).id,
      label: label?.none?.[0] ?? label?.es?.[0] ?? label?.en?.[0] ?? String(i + 1),
      width: Number((c as any).width) || 0,
      height: Number((c as any).height) || 0,
      imageServiceId: service.id,
      serviceVersion: service.version as 2 | 3,
      level: service.level,
    });
  }
  return out;
}

interface RaiseRecord {
  type: RaiseRecordType;
  id: string;
  referenceCode: string;
  manifestUrl: string | null;
  row: Record<string, unknown>;
}

async function readRecord(db: DrizzleD1Database<any>, tenant: Tenant, type: RaiseRecordType, id: string): Promise<RaiseRecord | null> {
  if (type === "description") {
    const row = await db.select().from(descriptions).where(and(eq(descriptions.id, id), eq(descriptions.tenantId, tenant.id))).get();
    return row ? { type, id, referenceCode: row.referenceCode, manifestUrl: row.iiifManifestUrl ?? null, row } : null;
  }
  const table = type === "entity" ? entities : places;
  const row = (await db.select().from(table).where(and(eq(table.id, id), eq(table.federationId, tenant.federationId))).get()) as Record<string, any> | undefined;
  if (!row || (row.tenantId !== null && row.tenantId !== tenant.id) || row.mergedInto) return null;
  return { type, id, referenceCode: String((type === "entity" ? row.entityCode : row.placeCode) ?? ""), manifestUrl: null, row };
}

/** The projects a query on the record can be filed into, as the module header says. */
async function raiseProjects(db: DrizzleD1Database<any>, tenant: Tenant, record: RaiseRecord, volunteerId: string | null): Promise<{ id: string; name: string }[]> {
  if (volunteerId) {
    return db
      .selectDistinct({ id: projects.id, name: projects.name })
      .from(taskRecords)
      .innerJoin(tasks, eq(tasks.id, taskRecords.taskId))
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(
        and(
          eq(taskRecords.recordType, record.type),
          eq(taskRecords.recordId, record.id),
          eq(taskRecords.access, "work"),
          eq(tasks.tenantId, tenant.id),
          eq(tasks.assigneeId, volunteerId),
          inArray(tasks.state, [...HELD_TASK_STATES]),
          isNull(projects.archivedAt),
        ),
      )
      .all();
  }
  if (record.type === "description") {
    // The record's volume: the description itself or its nearest ancestor with one.
    const vol = await db.all<{ id: string }>(sql`
      WITH RECURSIVE up(id, parent_id, depth) AS (
        SELECT id, parent_id, 0 FROM descriptions WHERE id = ${record.id} AND tenant_id = ${tenant.id}
        UNION ALL
        SELECT d.id, d.parent_id, up.depth + 1 FROM descriptions d JOIN up ON d.id = up.parent_id
        WHERE d.tenant_id = ${tenant.id} AND up.depth < 30
      )
      SELECT v.id AS id FROM up JOIN volumes v ON v.description_id = up.id AND v.tenant_id = ${tenant.id} ORDER BY up.depth LIMIT 1`);
    const volumeId = vol.length > 0 ? (Array.isArray(vol[0]) ? (vol[0] as unknown as string[])[0] : vol[0].id) : null;
    const holding = volumeId
      ? await db
          .selectDistinct({ id: projects.id, name: projects.name })
          .from(projectVolumes)
          .innerJoin(projects, eq(projects.id, projectVolumes.projectId))
          .where(and(eq(projectVolumes.volumeId, volumeId), eq(projects.tenantId, tenant.id), isNull(projects.archivedAt)))
          .orderBy(projects.name)
          .all()
      : [];
    if (holding.length > 0) return holding;
  }
  return db
    .select({ id: projects.id, name: projects.name })
    .from(projects)
    .where(and(eq(projects.tenantId, tenant.id), isNull(projects.archivedAt)))
    .orderBy(projects.name)
    .all();
}

async function context(c: Ctx) {
  const db = drizzle(c.cloudflare.env.DB);
  const user = c.get(userContext);
  const tenant = await withFederationCapabilities(db, c.get(tenantContext));
  requireWorkSystem(tenant);
  const confined = await isConfinedVolunteer(db, c);
  return { db, user, tenant, confined };
}

function recordParam(type: string | null, id: string | null): { type: RaiseRecordType; id: string } {
  if (!type || !id || !(RECORD_TYPES as readonly string[]).includes(type)) throw new Response("Bad Request", { status: 400 });
  return { type: type as RaiseRecordType, id };
}

export async function loadRaise(request: Request, c: Ctx, deps: { fetchJson?: FetchJson } = {}) {
  const { db, user, tenant, confined } = await context(c);
  const url = new URL(request.url);
  const ref = recordParam(url.searchParams.get("type"), url.searchParams.get("id"));
  const field = url.searchParams.get("field") ?? "";
  if (ref.type !== "description" && !hasCapability(tenant, "authorities")) throw new Response("Not Found", { status: 404 });
  const record = await readRecord(db, tenant, ref.type, ref.id);
  if (!record) throw new Response("Not Found", { status: 404 });
  const key = fieldKey({ recordType: ref.type, field });
  if (key === null) throw new Response("Bad Request", { status: 400 });
  const projectList = await raiseProjects(db, tenant, record, confined ? user.id : null);
  if (confined && projectList.length === 0) throw new Response("Not Found", { status: 404 });
  let canvases: RaiseCanvas[] | null = null;
  if (url.searchParams.get("canvases") === "1" && record.manifestUrl) {
    try {
      canvases = manifestCanvases(await (deps.fetchJson ?? fetchJsonOverHttp)(record.manifestUrl));
    } catch {
      canvases = [];
    }
  }
  const value = record.row[key];
  const text = (v: unknown) => (v === null || v === undefined ? "" : String(v));
  // For a date field, the date's three fields, which a date query names together.
  const dateValues =
    ref.type === "description" && (DATE_FIELDS as readonly string[]).includes(field)
      ? { date_expression: text(record.row.dateExpression), date_start: text(record.row.dateStart), date_end: text(record.row.dateEnd) }
      : null;
  return {
    dateValues,
    record: { type: record.type, id: record.id, referenceCode: record.referenceCode, manifestUrl: record.manifestUrl },
    field,
    fieldLabelKey: fieldLabelKey({ recordType: ref.type, field }),
    value: value === null || value === undefined ? "" : String(value),
    area: ref.type === "description" ? ("records" as const) : ("authorities" as const),
    projects: projectList,
    canvases,
  };
}

export type RaiseOptions = Awaited<ReturnType<typeof loadRaise>>;

const REFUSAL_STATUS: Record<string, number> = { ...ACCESS_REFUSAL_STATUS, value_changed: 409, changed: 409, images_changing: 409, not_allowed: 403, project_not_found: 404, subject_not_found: 404 };

export async function raiseQuery(request: Request, c: Ctx, deps: { cropCheck?: CropCheck } = {}): Promise<Response> {
  const { db, user, tenant, confined } = await context(c);
  let body: any;
  try {
    body = await request.json();
  } catch {
    return Response.json({ ok: false, reason: "payload" }, { status: 400 });
  }
  const ref = recordParam(body?.record?.type ?? null, body?.record?.id ?? null);
  const record = await readRecord(db, tenant, ref.type, ref.id);
  if (!record) return Response.json({ ok: false, reason: "not_found" }, { status: 404 });
  // Only a project the dialog offers this person for this record.
  const offered = await raiseProjects(db, tenant, record, confined ? user.id : null);
  if (!offered.some((p) => p.id === String(body.projectId ?? ""))) return Response.json({ ok: false, reason: "project_not_offered" }, { status: 403 });
  const queryKind = body.queryKind === "name-form" ? "name-form" : "reading";
  const passage = typeof body.passage === "string" && body.passage.length > 0 ? body.passage : undefined;
  const field = String(body.field ?? "");
  const base = { recordType: ref.type, id: ref.id, referenceCode: record.referenceCode };
  // A passage in a date field asks about the description's date: its expression, start and end together.
  const dated = ref.type === "description" && (DATE_FIELDS as readonly string[]).includes(field);
  const dateValues = (body.dateValues ?? {}) as Record<string, unknown>;
  const dateValue = (f: string) => String(f === field ? (body.currentValue ?? "") : (dateValues[f] ?? ""));
  const targets = dated
    ? DATE_FIELDS.map((f) => ({ ...base, field: f, ...(f === "date_expression" && field === f && passage ? { passage } : {}), currentValue: dateValue(f) }))
    : [{ ...base, field, passage, currentValue: String(body.currentValue ?? "") }];
  const recommendation =
    body.recommendation && typeof body.recommendation.ruling === "string"
      ? { ruling: body.recommendation.ruling, text: body.recommendation.text || undefined, note: body.recommendation.note }
      : undefined;
  const payload = {
    targets,
    evidence: Array.isArray(body.crops) && body.crops.length > 0 ? { crops: body.crops } : {},
    filerReading: typeof body.filerReading === "string" && body.filerReading.trim() ? body.filerReading : undefined,
    recommendation,
  };
  const actor = await loadTaskActor(db, tenant, user);
  const out = await fileQuery(
    { db, tenant, actor, now: Date.now(), kinds: TASK_KINDS },
    { queryKind, projectId: String(body.projectId ?? ""), payload, origin: { kind: "person" }, cropCheck: deps.cropCheck },
  );
  if (!out.ok) {
    const { ok: _ok, reason, ...rest } = out as { ok: false; reason: string } & Record<string, unknown>;
    return Response.json({ ok: false, reason, ...rest }, { status: REFUSAL_STATUS[reason] ?? 400 });
  }
  return Response.json({ ok: true, taskId: out.taskId });
}

// @version v0.12.0
