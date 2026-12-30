/**
 * Cataloguing queries — reading a query's targets as they stand
 *
 * This module deals with finding, in the catalogue, the records and
 * fields a reading or name-form query names, and with checking them at
 * filing. A target names a record (a description, a person or a place)
 * by its id and reference code, or a description's link to a person
 * (`entity-link`) by the description's reference code, the person's
 * code and the link's role; and a field of it, with the field's value
 * as the filer read it and, when the doubt is a phrase inside the
 * field, that phrase.
 *
 * `readTargets` reads every target of a query in a few reads that do
 * not grow with the number of targets beyond chunking (at most `CHUNK`
 * ids bound per statement, well under D1's 100), all the fields of one
 * record in the same statement: descriptions, people and places by id,
 * and links by their descriptions' reference codes. For each target it gives the record it names (for a link, its
 * `description_entities` row), whether that record is shared in the
 * federation (a person or place with no workspace), its reference code,
 * the field's value as it stands now, the record's version (`updated_at`;
 * a link has none), the description it belongs to, if any, and for a
 * link the person it points at, how many bytes the record's texts take,
 * and for a link how many its whole row takes in the journal, where a
 * change to it is kept as the row before and the row after; or why it
 * gives none:
 *
 *   - `field`: the field is not one a query may name (`./fields.ts`):
 *     a description's text fields, the name and note fields of people
 *     and places; `name_as_recorded` only through a link;
 *   - `not_found`: the record is not one this workspace may see (a
 *     description of the workspace; a person or place of its federation,
 *     its own or shared), it has been merged, its reference code is not
 *     the one given, or the link's codes and role name no link or more
 *     than one.
 *
 * With `check`, the filing's checks are made too:
 *
 *   - `value_changed`: the field's value is not the `currentValue` the
 *     filer read (a stored NULL reads as empty); the current text comes
 *     back so the filer can see it;
 *   - `passage`: the passage, when given, does not occur in the value
 *     exactly once;
 *   - `passage_words`: the passage occurs once but starts or ends
 *     mid-word (`onWordBoundaries`).
 *
 * `fieldLabelKey` gives the i18n key of a field's name as the record's
 * own pages name it, for the query pages.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import { and, eq, getTableColumns, inArray } from "drizzle-orm";
import type { Tenant } from "../../context";
import { descriptionEntities, descriptions, entities, places } from "../../db/schema";
import { ENTITY_LINK, type QueryTarget } from "../decisions/queries/schemas";
import { DESCRIPTION_QUERY_KEYS, ENTITY_QUERY_FIELDS, PLACE_QUERY_FIELDS } from "./fields";
import { onWordBoundaries } from "./passage";

export { ENTITY_QUERY_FIELDS, PLACE_QUERY_FIELDS };

/** At most this many ids are bound in one read. */
export const CHUNK = 50;

const COLUMNS = getTableColumns(descriptions) as Record<string, { name: string }>;

/** A description's fields a query may name, by column, with the key the row is read by. */
const DESCRIPTION_FIELDS = new Map<string, string>(DESCRIPTION_QUERY_KEYS.map((key) => [COLUMNS[key].name, key]));
export const DESCRIPTION_QUERY_FIELDS: readonly string[] = [...DESCRIPTION_FIELDS.keys()];

const camel = (column: string) => column.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/** The key a record row is read by for a target's field, or null when a query may not name it. */
export function fieldKey(t: Pick<QueryTarget, "recordType" | "field">): string | null {
  if (t.recordType === ENTITY_LINK) return t.field === "name_as_recorded" ? "nameAsRecorded" : null;
  if (t.recordType === "description") return DESCRIPTION_FIELDS.get(t.field) ?? null;
  const fields: readonly string[] = t.recordType === "entity" ? ENTITY_QUERY_FIELDS : PLACE_QUERY_FIELDS;
  return fields.includes(t.field) ? camel(t.field) : null;
}

/** The i18n key of a field's name, as the record's own pages name it. */
export function fieldLabelKey(t: Pick<QueryTarget, "recordType" | "field">): string {
  if (t.recordType === ENTITY_LINK) return "entities:name_as_recorded_label";
  if (t.recordType === "description") return `descriptions_admin:fields.${DESCRIPTION_FIELDS.get(t.field) ?? camel(t.field)}`;
  return `${t.recordType === "entity" ? "entities" : "places"}:field.${camel(t.field)}`;
}

/** How many times `passage` occurs in `value`, overlaps included. */
export function occurrences(value: string, passage: string): number {
  let n = 0;
  for (let i = value.indexOf(passage); i !== -1; i = value.indexOf(passage, i + 1)) n++;
  return n;
}

export type TargetRecordRef = { type: "description" | "entity" | "place" | "entity-link"; id: string };

export type TargetRead =
  | { ok: true; record: TargetRecordRef; shared: boolean; referenceCode: string; value: string; version: number | null; descriptionId: string | null; entityId: string | null; rowBytes: number; journalBytes?: number }
  | { ok: false; reason: "field" | "not_found" | "passage" | "passage_words"; problem: string }
  | { ok: false; reason: "value_changed"; problem: string; currentValue: string };

const text = (v: unknown) => (v === null || v === undefined ? "" : String(v));

const utf8 = (s: string) => new TextEncoder().encode(s).length;

/** The bytes of a row's texts. */
export const textBytes = (row: Record<string, unknown>) => Object.values(row).reduce<number>((n, v) => n + (typeof v === "string" ? utf8(v) : 0), 0);

async function chunked<T>(ids: readonly string[], read: (part: string[]) => Promise<T[]>): Promise<T[]> {
  const all = [...new Set(ids)];
  const out: T[] = [];
  for (let i = 0; i < all.length; i += CHUNK) out.push(...(await read(all.slice(i, i + CHUNK))));
  return out;
}

/** Reads every target as the module header says; one result per target, in order. */
export async function readTargets(
  db: DrizzleD1Database<any>,
  tenant: Pick<Tenant, "id" | "federationId">,
  targets: readonly QueryTarget[],
  opts: { check?: boolean } = {},
): Promise<TargetRead[]> {
  const ids = (type: string) => targets.flatMap((t) => (t.recordType !== ENTITY_LINK && t.recordType === type ? [t.id] : []));
  const descRows = await chunked(ids("description"), (part) =>
    db.select().from(descriptions).where(and(eq(descriptions.tenantId, tenant.id), inArray(descriptions.id, part))).all(),
  );
  const entityRows = await chunked(ids("entity"), (part) =>
    db.select().from(entities).where(and(eq(entities.federationId, tenant.federationId), inArray(entities.id, part))).all(),
  );
  const placeRows = await chunked(ids("place"), (part) =>
    db.select().from(places).where(and(eq(places.federationId, tenant.federationId), inArray(places.id, part))).all(),
  );
  const linkCodes = targets.flatMap((t) => (t.recordType === ENTITY_LINK ? [t.referenceCode] : []));
  const linkRows = await chunked(linkCodes, (part) =>
    db
      .select({
        link: descriptionEntities,
        referenceCode: descriptions.referenceCode,
        entityCode: entities.entityCode,
        mergedInto: entities.mergedInto,
      })
      .from(descriptionEntities)
      .innerJoin(descriptions, eq(descriptions.id, descriptionEntities.descriptionId))
      .innerJoin(entities, eq(entities.id, descriptionEntities.entityId))
      .where(and(eq(descriptions.tenantId, tenant.id), eq(entities.federationId, tenant.federationId), inArray(descriptions.referenceCode, part)))
      .all(),
  );
  const byId = <T extends { id: string }>(rows: T[]) => new Map(rows.map((r) => [r.id, r]));
  const desc = byId(descRows);
  const ents = byId(entityRows);
  const plcs = byId(placeRows);

  const sizes = new Map<object, number>();
  const sizeOf = (row: Record<string, unknown>) => {
    const known = sizes.get(row) ?? textBytes(row);
    sizes.set(row, known);
    return known;
  };

  return targets.map((t): TargetRead => {
    const key = fieldKey(t);
    if (key === null) return { ok: false, reason: "field", problem: `${t.field} is not a field a query may name here` };
    let found: Omit<Extract<TargetRead, { ok: true }>, "ok">;
    if (t.recordType === ENTITY_LINK) {
      const matches = linkRows.filter((r) => r.referenceCode === t.referenceCode && r.entityCode === t.entityCode && r.link.role === t.role);
      const named = `the link of ${t.entityCode} as ${t.role} in ${t.referenceCode}`;
      if (matches.length !== 1) return { ok: false, reason: "not_found", problem: matches.length === 0 ? `no ${named} in this workspace` : `${named} names ${matches.length} links` };
      const [m] = matches;
      if (text(m.mergedInto) !== "") return { ok: false, reason: "not_found", problem: `${t.entityCode} has been merged` };
      found = { record: { type: ENTITY_LINK, id: m.link.id }, shared: false, referenceCode: t.referenceCode, value: text(m.link.nameAsRecorded), version: null, descriptionId: m.link.descriptionId, entityId: m.link.entityId, rowBytes: sizeOf(m.link), journalBytes: utf8(JSON.stringify(m.link)) };
    } else {
      const row = (t.recordType === "description" ? desc : t.recordType === "entity" ? ents : plcs).get(t.id) as Record<string, unknown> | undefined;
      const visible = row && (t.recordType === "description" || row.tenantId === null || row.tenantId === tenant.id);
      if (!row || !visible) return { ok: false, reason: "not_found", problem: `no ${t.recordType} ${t.id} in this workspace` };
      if (t.recordType !== "description" && text(row.mergedInto) !== "") return { ok: false, reason: "not_found", problem: `${t.recordType} ${t.id} has been merged` };
      const code = text(t.recordType === "description" ? row.referenceCode : t.recordType === "entity" ? row.entityCode : row.placeCode);
      if (code !== t.referenceCode) return { ok: false, reason: "not_found", problem: `${t.recordType} ${t.id} has the reference code ${code}, not ${t.referenceCode}` };
      found = { record: { type: t.recordType, id: t.id }, shared: t.recordType !== "description" && row.tenantId === null, referenceCode: code, value: text(row[key]), version: row.updatedAt as number, descriptionId: t.recordType === "description" ? t.id : null, entityId: null, rowBytes: sizeOf(row) };
    }
    if (opts.check) {
      if (found.value !== t.currentValue) {
        return { ok: false, reason: "value_changed", problem: `${t.referenceCode} ${t.field} has changed since it was read`, currentValue: found.value };
      }
      if (t.passage !== undefined) {
        const n = occurrences(found.value, t.passage);
        if (n !== 1) {
          return {
            ok: false,
            reason: "passage",
            problem: n === 0 ? `the passage does not occur in ${t.referenceCode} ${t.field}` : `the passage occurs ${n} times in ${t.referenceCode} ${t.field}; quote enough to find it once`,
          };
        }
        if (!onWordBoundaries(found.value, t.passage)) {
          return { ok: false, reason: "passage_words", problem: `the passage starts or ends mid-word in ${t.referenceCode} ${t.field}; quote whole words` };
        }
      }
    }
    return { ok: true, ...found };
  });
}

// @version v0.12.0
