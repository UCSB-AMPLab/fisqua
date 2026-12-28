/**
 * Cataloguing queries — filing a query as a task
 *
 * This module deals with filing a reading or name-form query: from the
 * app, when someone raises one on a passage of a field, and from the
 * command line that files a list of them (`fisqua queries file`).
 * `fileQuery` checks the query and files it through the envelope
 * (`fileTask`), with its `query_tasks` row in the filing's batch, so
 * the task and its payload are written together or not at all.
 *
 * Before anything is written it:
 *
 *   0. finds every target's record and asks the kind's `mayFile` for the
 *      person filing, before any value is compared, so a refusal says
 *      nothing of what a field holds;
 *   1. parses the payload with its kind's schema (`parseQueryPayload`);
 *      a payload out of shape is refused with its problems (`payload`);
 *   2. works out the area from the targets (`queryAreaOf`); a query
 *      that mixes descriptions with people or places is refused
 *      (`mixed_areas`), and so is one whose area is not the one the
 *      caller asked for (`area`). The kind is `<area>.<queryKind>`;
 *   3. reads every target as it stands (`readTargets` with `check`): a
 *      field a query may not name, a record not found, a value that has
 *      changed since the filer read it (`value_changed`, with the
 *      field's current text and the target's position), and a passage
 *      that does not occur exactly once are refused;
 *   4. checks the crops against their manifests and the images'
 *      `info.json` (`../iiif-crops.server.ts`) and stores them as the
 *      check gives them back, with the level, size and tile grid it
 *      read; a crop the check refuses refuses the filing (`crops`). The
 *      check is injected, so tests read fixtures and never reach the
 *      network; without one, crops are read over HTTP.
 *
 * The filing's batch holds, for every target, a guard that its field
 * still has the value read: a field edited while the crops were checked
 * refuses the filing whole, as `value_changed` with its current text.
 *
 * A query that cites images is refused (`images_changing`) while the
 * volume they are of is having its pages changed by a publication: until
 * the manifests of its descriptions have been written again, the images
 * and canvas numbers a filer reads in them are the old ones, and nothing
 * would move them later. The batch asks it, over the changes under way
 * and those finished since the filing began, so one that starts or ends
 * while the crops are checked is met too (`imagesSettledSql`).
 *
 * The subject is the first target's record. The task lands in the
 * project's backlog, unassigned, unless the caller assigns it. Who may
 * file is the kind's `mayFile`; a program files with no actor, under the
 * label the origin gives ("Fisqua (bot)").
 *
 * @version v0.12.0
 */

import type { BatchItem } from "drizzle-orm/batch";
import { queryTasks } from "../../db/schema";
import { queryAreaOf, type DecisionArea } from "../decisions/queries/area";
import { parseQueryPayload, type QueryPayload, type QueryTarget } from "../decisions/queries/schemas";
import { cropCheck as httpCropCheck, fetchJsonOverHttp, type CropCheck } from "../iiif-crops.server";
import { fileTask, type EnvelopeContext, type TaskOrigin, type TaskRefusal } from "../tasks/envelope.server";
import type { TaskPerson } from "../tasks/contract";
import type { QueryTaskKind } from "../tasks/kinds/query.server";
import { readTargets, type TargetRead } from "./targets.server";
import { sql, type SQL } from "drizzle-orm";
import { composeBatchGuard, isBatchGuardError } from "../batch-guard.server";
import { kindOf, TASK_KINDS } from "../tasks/registry.server";
import { mayFile } from "../tasks/policy";

export type QueryFilingRefusal =
  | { ok: false; reason: "payload" | "crops"; problems: string[] }
  | { ok: false; reason: "mixed_areas" | "area"; problems: string[] }
  | { ok: false; reason: "field" | "not_found" | "passage" | "passage_words"; problems: string[]; target: number }
  | { ok: false; reason: "value_changed"; problems: string[]; target: number; currentValue: string }
  | { ok: false; reason: "images_changing"; problems: string[] }
  | { ok: false; reason: TaskRefusal };

export type QueryFiling = { ok: true; taskId: string; kind: string; notes: string[] } | QueryFilingRefusal;

export interface FileQueryInput {
  queryKind: QueryTaskKind;
  /** When given, the area the query must be in. */
  area?: DecisionArea;
  projectId: string;
  payload: unknown;
  origin: TaskOrigin;
  originUserId?: string | null;
  assignTo?: TaskPerson;
  /** The crop check; crops are read over HTTP without one. */
  cropCheck?: CropCheck;
}

const VALUE_CHANGED = "query_value_changed";
const IMAGES_CHANGING = "query_images_changing";

/** An address up to its last slash. */
const folderOf = (url: string) => url.slice(0, url.lastIndexOf("/") + 1);
const folderSql = (column: string) => sql.raw(`rtrim(${column}, replace(${column}, '/', ''))`);

/**
 * SQL true unless a volume's pages are being changed, or have been since
 * `since`, and the query cites its images: the description asked about,
 * or the manifest cited, is the volume's or one made from its entries,
 * or a canvas cited is under the address of the volume's images, as they
 * are or as the change found them. Each list is in the statement once,
 * since the command line writes the values into the statement's text.
 */
function imagesSettledSql(tenantId: string, payload: QueryPayload, descriptionIds: string[], since: number): SQL {
  const cited = [...(payload.evidence.crops ?? []).map((c) => folderOf(c.manifestUrl)), ...(payload.evidence.htr ?? []).map((h) => folderOf(folderOf(h.canvasId).slice(0, -1)))];
  const isCited = (id: string, url: string) => sql`(${sql.raw(id)} IN (SELECT id FROM asked) OR ${folderSql(url)} IN (SELECT folder FROM cited))`;
  return sql`NOT EXISTS (WITH asked(id) AS (SELECT value FROM json_each(${JSON.stringify([...new Set(descriptionIds)])})),
      cited(folder) AS (SELECT value FROM json_each(${JSON.stringify([...new Set(cited)])}))
    SELECT 1 FROM volume_page_changes c JOIN volumes v ON v.id = c.volume_id AND v.tenant_id = c.tenant_id
    WHERE c.tenant_id = ${tenantId} AND (c.state = 'manifests' OR c.finished_at >= ${since})
      AND (${isCited("v.description_id", "v.manifest_url")}
        OR EXISTS (SELECT 1 FROM volume_pages g WHERE g.tenant_id = c.tenant_id AND g.volume_id = c.volume_id AND ${folderSql("g.image_url")} IN (SELECT folder FROM cited))
        OR EXISTS (SELECT 1 FROM pipeline_publications b JOIN json_each(b.previous_image_roots) r
          WHERE b.id = c.publication_id AND b.tenant_id = c.tenant_id AND r.value || '/' IN (SELECT folder FROM cited))
        OR EXISTS (SELECT 1 FROM entries e JOIN descriptions d ON d.id = e.promoted_description_id AND d.tenant_id = c.tenant_id
          WHERE e.volume_id = c.volume_id AND e.tenant_id = c.tenant_id AND ${isCited("d.id", "COALESCE(d.iiif_manifest_url, '')")})))`;
}

/** The refusal for the first target whose value is not the one read, or whose passage does not occur once; null when all hold. */
async function checkValues(c: EnvelopeContext, payload: QueryPayload): Promise<QueryFilingRefusal | null> {
  const reads = await readTargets(c.db, c.tenant, payload.targets, { check: true });
  for (const [i, r] of reads.entries()) {
    if (r.ok) continue;
    if (r.reason === "value_changed") return { ok: false, reason: "value_changed", problems: [r.problem], target: i, currentValue: r.currentValue };
    return { ok: false, reason: r.reason, problems: [r.problem], target: i };
  }
  return null;
}

/** SQL true while the target's field still holds the value the filer read (so its passage still occurs once). */
function valueHeldSql(tenantId: string, t: QueryTarget, read: TargetRead): SQL {
  if (!read.ok) return sql`0`;
  const column = sql.identifier(t.field);
  const value = sql`IFNULL(CAST(${column} AS TEXT), '') = ${t.currentValue}`;
  switch (read.record.type) {
    case "description":
      return sql`EXISTS (SELECT 1 FROM descriptions WHERE id = ${read.record.id} AND tenant_id = ${tenantId} AND ${value})`;
    case "entity":
      return sql`EXISTS (SELECT 1 FROM entities WHERE id = ${read.record.id} AND ${value})`;
    case "place":
      return sql`EXISTS (SELECT 1 FROM places WHERE id = ${read.record.id} AND ${value})`;
    default:
      return sql`EXISTS (SELECT 1 FROM description_entities WHERE id = ${read.record.id} AND ${value})`;
  }
}

/** Checks a query and files it as a task, as the module header says. */
export async function fileQuery(c: EnvelopeContext, input: FileQueryInput): Promise<QueryFiling> {
  const parsed = parseQueryPayload(input.queryKind, input.payload);
  if (!parsed.ok) return { ok: false, reason: "payload", problems: parsed.problems };
  const payload = parsed.value;

  const area = queryAreaOf(input.queryKind, payload.targets);
  if (!area.ok) return { ok: false, reason: "mixed_areas", problems: [area.problem] };
  if (input.area && input.area !== area.area) return { ok: false, reason: "area", problems: [`the targets are in the ${area.area} area, not ${input.area}`] };

  // Who may file comes first: a refusal says nothing of what the fields hold.
  const found = await readTargets(c.db, c.tenant, payload.targets);
  for (const [i, r] of found.entries()) {
    if (!r.ok) return { ok: false, reason: r.reason === "value_changed" ? "not_found" : r.reason, problems: [r.problem], target: i };
  }
  const subject = (found[0] as Extract<(typeof found)[number], { ok: true }>).record;
  const contract = kindOf(`${area.area}.${input.queryKind}`, c.kinds ?? TASK_KINDS);
  if (!contract) return { ok: false, reason: "unknown_kind" };
  const facts = await contract.readSubject(c.db, c.tenant, subject, { payload });
  if (!facts) return { ok: false, reason: "subject_not_found" };
  if (!(await mayFile(c.actor, contract, facts, { projectId: input.projectId }, { db: c.db, tenant: c.tenant }))) return { ok: false, reason: "not_allowed" };

  const checked = await checkValues(c, payload);
  if (checked) return checked;
  const reads = await readTargets(c.db, c.tenant, payload.targets);
  const first = reads[0];
  if (!first.ok) throw new Error("unreachable");

  let stored: QueryPayload = payload;
  const notes: string[] = [];
  const crops = payload.evidence.crops ?? [];
  if (crops.length > 0) {
    const check = input.cropCheck ?? httpCropCheck(fetchJsonOverHttp);
    const checked = await check(crops, first.referenceCode);
    if (checked.problems.length > 0) return { ok: false, reason: "crops", problems: checked.problems };
    stored = { ...payload, evidence: { ...payload.evidence, crops: checked.crops } } as QueryPayload;
    notes.push(...checked.notes);
  }

  const kind = `${area.area}.${input.queryKind}`;
  const id = crypto.randomUUID();
  const row: BatchItem<"sqlite"> = c.db.insert(queryTasks).values({
    taskId: id,
    tenantId: c.tenant.id,
    queryKind: input.queryKind,
    area: area.area,
    payload: JSON.stringify(stored),
    groupKey: stored.groupKey ?? null,
    createdAt: c.now,
  });
  // The values read are held at write time: an edit since they were checked refuses the filing whole.
  const guards = payload.targets.map((t, i) => composeBatchGuard(c.db, valueHeldSql(c.tenant.id, t, reads[i]), VALUE_CHANGED));
  if (crops.length > 0 || (payload.evidence.htr ?? []).length > 0) {
    const asked = reads.flatMap((r) => (r.ok && r.record.type === "description" ? [r.record.id] : []));
    guards.push(composeBatchGuard(c.db, imagesSettledSql(c.tenant.id, payload, asked, c.now), IMAGES_CHANGING));
  }
  let out: Awaited<ReturnType<typeof fileTask>>;
  try {
    out = await fileTask(c, {
      kind,
      projectId: input.projectId,
      subject: first.record,
      origin: input.origin,
      originUserId: input.originUserId,
      assignTo: input.assignTo,
      id,
      payload: stored,
      also: [...guards, row],
    });
  } catch (e) {
    if (isBatchGuardError(e, IMAGES_CHANGING)) return { ok: false, reason: "images_changing", problems: ["the images of the volume are being updated; file the query again in a few minutes"] };
    if (!isBatchGuardError(e, VALUE_CHANGED)) throw e;
    return (await checkValues(c, payload)) ?? { ok: false, reason: "changed" };
  }
  if (!out.ok) return { ok: false, reason: out.reason };
  return { ok: true, taskId: out.taskId, kind, notes };
}

// @version v0.12.0
