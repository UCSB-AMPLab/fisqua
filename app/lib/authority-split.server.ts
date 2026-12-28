/**
 * Authority split — dividing one person or place record into two
 *
 * This module deals with the split of an entity or a place record: the
 * original keeps its id under a new name and the fields assigned to it,
 * a sibling record is made with the fields and the linked descriptions
 * assigned to it, and the ledger records the split. The split pages
 * (`/admin/entities/:id/split`, `/admin/places/:id/split`) and the split
 * task (`./tasks/kinds/duplicate.server.ts`) compose it here, so a split
 * a person makes on the page and one a task applies write the same rows.
 *
 *   - `splitInputFromForm` reads what the split page posts: the reason,
 *     the two names, a choice per field (original, both or new; an
 *     external identifier goes to exactly one side), the links to move
 *     and the version the page read.
 *   - `checkSplitInput` checks that input against the record as it is:
 *     lists of links that parsed, a reason, two distinct names, every
 *     field assigned, no external identifier on both sides. It returns
 *     the refusal or null.
 *   - `splitLinksKnown` checks that every link the input names is the
 *     record's in the acting workspace; a split task's submission is
 *     refused before review when one is not.
 *   - `composeSplit` runs the gate (`./pair-merge.server.ts`'s
 *     `AuthorityGate`), reads the record, checks the input, keeps only the
 *     links the record holds in the acting workspace (refusing the split
 *     as changed when any link chosen is no longer the record's), makes the sibling's
 *     code, and returns the batch's items with `diagnose`, which says after
 *     a failed batch whether the record changed since it was read.
 *
 * Links from entries in the project description editor that the split
 * names (`entryLinkIds`) go to the sibling too, in the batch. Each must be
 * the record's and belong to the acting workspace when the split is
 * composed; an id that is not is refused (`generic`). In the batch, the
 * move runs only on links still the record's in that workspace, and a
 * guard refuses the split as changed when fewer moved than were named
 * (`SPLIT_ENTRY_LINKS_STALE`), so the ledger row's detail, which lists
 * them, names only links that moved. A moved link loses its
 * `proposal_task_id`, so the description creation's fingerprint covers
 * it again. They are not journalled.
 *
 * The sibling inherits the original's ownership, so both halves of a
 * shared record stay shared and both halves of an owned one stay owned.
 * An entity's sibling gets a copy of the original's function rows
 * (`copiedEntityFunctions`) and its primary function, whose term is
 * recounted in the batch (`composeTermCounts`). The batch opens with a guard that the
 * original is unmerged and at the version read (for an entity, with the
 * function rows read; for a place, with every link chosen still on it),
 * so a save, merge or unlink that lands in between fails it whole. The
 * original takes a version past the one read (`nextVersion`). Every row
 * is journalled in the batch: the sibling's `create`, the original's
 * `update` and an `unlink` and `link` per moved link; a split a task
 * applies names the task and its approver on each (`journal`), with the
 * doer as their author, and the ledger row's detail names the task.
 *
 * A place's "coordinates" choice moves where the place is as one unit:
 * latitude, longitude, precision, the radius of uncertainty and the
 * written location go to the same side. The sibling is not held to the
 * cited-description part of the minimum for new records: its links are
 * the ones the split moves to it.
 *
 * @version v0.12.0
 */

import { composeBatchGuard, isBatchGuardError } from "./batch-guard.server";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { Tenant } from "../context";
import { descriptionEntities, descriptionPlaces, descriptions, entities, entryEntities, entryPlaces, places } from "../db/schema";
import { authorityScope, type AuthorityRecordType } from "./authority-ownership.server";
import { logAuthorityOperation } from "./authority-operations.server";
import { composeEntityCreate, composePlaceCreate } from "./authority-create.server";
import { generateUniqueCode, noPrefixAsNull, resolveAuthorityCodePrefix } from "./codes.server";
import { copiedEntityFunctions, entitiesAsReadGuard, entitiesStillAsRead, nextVersion, readEntityFunctionRows } from "./entity-functions.server";
import { computeDiff, composeGuardedJournalEntry } from "./stewardship.server";
import { composeLinksMove, LINKS_NOT_ON_RECORD } from "./link-writes.server";
import { formatIsoDateTime } from "./format";
import { requireGate, type AuthorityGate, type TaskJournalTags } from "./pair-merge.server";
import { composeTermCounts } from "./function-term.server";
import { provenanceLine } from "./provenance-line";

export type SplitChoice = "original" | "both" | "new";

/** What a split is asked to do. */
export interface SplitInput {
  reason: string;
  nameA: string;
  nameB: string;
  choices: Record<string, SplitChoice>;
  linkIds: string[];
  /** The record's links from entries in the project description editor that go to the new record. */
  entryLinkIds?: string[];
  /** The record's version the split was planned on; absent, any. */
  updatedAt?: number | null;
  /** Split even when the record was saved since `updatedAt`. */
  force?: boolean;
  /** Set when the form posted a list of links that is not a list of ids; the split is refused. */
  malformed?: boolean;
}

/** The guard code of a split whose named entry links did not all move. */
const SPLIT_ENTRY_LINKS_STALE = "split_entry_links_stale";

export type SplitRefusal =
  | { error: "reason" | "names" | "unassigned" | "invalid_choice" | "no_code_prefix" | "generic" }
  | { error: "conflict"; modifiedAt: number };

/**
 * The page's form as a `SplitInput`, each link once. Unparseable choices
 * read as none; a list of links that is not a JSON list of ids (it does
 * not parse, is not a list, or holds anything but non-empty strings) is
 * marked `malformed`, and the split is refused, never read as no links.
 */
export function splitInputFromForm(form: FormData): SplitInput {
  let malformed = false;
  const json = (key: string, fallback: unknown) => {
    const raw = form.get(key);
    if (raw === null || raw === "") return fallback;
    try {
      return JSON.parse(String(raw));
    } catch {
      return Symbol.for("malformed");
    }
  };
  const ids = (value: unknown): string[] => {
    if (!Array.isArray(value) || !value.every((l) => typeof l === "string" && l.trim() !== "")) {
      malformed = true;
      return [];
    }
    return [...new Set(value as string[])];
  };
  const choices = json("choices", {});
  const linkIds = ids(json("linkIds", []));
  const entryLinkIds = ids(json("entryLinkIds", []));
  const updatedAt = form.get("_updatedAt");
  return {
    reason: ((form.get("reason") as string) ?? "").trim(),
    nameA: ((form.get("nameA") as string) ?? "").trim(),
    nameB: ((form.get("nameB") as string) ?? "").trim(),
    choices: choices && typeof choices === "object" && !Array.isArray(choices) ? choices : {},
    linkIds,
    entryLinkIds,
    updatedAt: typeof updatedAt === "string" && updatedAt !== "" && Number.isFinite(Number(updatedAt)) ? Number(updatedAt) : null,
    force: form.get("_force") === "true",
    ...(malformed ? { malformed: true } : {}),
  };
}

/**
 * Whether every link a split names is the record's, in the acting
 * workspace: its links from descriptions of the workspace (`linkIds`)
 * and from the workspace's entries (`entryLinkIds`). A split task's
 * submission is refused before review when one is not.
 */
export async function splitLinksKnown(db: DrizzleD1Database<any>, tenantId: string, recordType: AuthorityRecordType, recordId: string, input: Pick<SplitInput, "linkIds" | "entryLinkIds">): Promise<boolean> {
  const entity = recordType === "entity";
  const links = sql.raw(entity ? "description_entities" : "description_places");
  const entryLinks = sql.raw(entity ? "entry_entities" : "entry_places");
  const column = sql.raw(entity ? "entity_id" : "place_id");
  const linkIds = input.linkIds ?? [];
  const entryLinkIds = input.entryLinkIds ?? [];
  const row = await db.get<{ links: number; entry_links: number }>(sql`
    SELECT
      (SELECT count(*) FROM ${links} l JOIN descriptions d ON d.id = l.description_id
        WHERE l.id IN (SELECT value FROM json_each(${JSON.stringify(linkIds)})) AND l.${column} = ${recordId} AND d.tenant_id = ${tenantId}) AS links,
      (SELECT count(*) FROM ${entryLinks} l
        WHERE l.id IN (SELECT value FROM json_each(${JSON.stringify(entryLinkIds)})) AND l.${column} = ${recordId} AND l.tenant_id = ${tenantId}) AS entry_links`);
  return Number(row?.links ?? 0) === new Set(linkIds).size && Number(row?.entry_links ?? 0) === new Set(entryLinkIds).size;
}

const variantsOf = (json: string | null): string[] => {
  try {
    const v = JSON.parse(json || "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

/** The fields a split assigns, by record type: three-way fields (and one row per name variant) and one-side identifiers. */
const FIELDS: Record<AuthorityRecordType, { three: string[]; twoSided: string[] }> = {
  entity: { three: ["datesOfExistence", "history"], twoSided: ["wikidataId", "viafId", "dbeId"] },
  place: { three: ["coordinates"], twoSided: ["tgnId", "hgisId", "whgId"] },
};

/**
 * Whether `input` is a split of a record holding `nameVariants`: the
 * refusal, or null. Every field must be assigned, against the rows the
 * page renders: a missing key would otherwise empty the original's field.
 */
export function checkSplitInput(recordType: AuthorityRecordType, nameVariants: string | null, input: SplitInput): SplitRefusal | null {
  if (input.malformed) return { error: "generic" };
  if (!input.reason) return { error: "reason" };
  if (!input.nameA || !input.nameB || input.nameA === input.nameB) return { error: "names" };
  const fields = FIELDS[recordType];
  const three = [...fields.three, ...variantsOf(nameVariants).map((_, i) => `variant:${i}`)];
  for (const key of three) {
    const c = input.choices[key];
    if (c !== "original" && c !== "both" && c !== "new") return { error: "unassigned" };
  }
  for (const key of fields.twoSided) {
    const c = input.choices[key];
    if (c === "both") return { error: "invalid_choice" };
    if (c !== "original" && c !== "new") return { error: "unassigned" };
  }
  return null;
}

export interface SplitComposition {
  items: BatchItem<"sqlite">[];
  /** The sibling's id. */
  newId: string;
  /** After a failed batch: the conflict when the record changed since it was read, else null and the error stands. */
  diagnose(err: unknown): Promise<SplitRefusal | null>;
}

/**
 * The split of `sourceId` as `input` asks, for one batch. Throws the
 * gate's `Response` for a record the gate refuses; returns a refusal for
 * input that does not fit the record, or a record merged away or saved
 * since `input.updatedAt`.
 */
export async function composeSplit(
  db: DrizzleD1Database<any>,
  c: {
    tenant: Tenant;
    gate: AuthorityGate;
    recordType: AuthorityRecordType;
    sourceId: string;
    input: SplitInput;
    now: number;
    timeZone?: string;
    journal?: TaskJournalTags;
  },
): Promise<({ ok: true } & SplitComposition) | ({ ok: false } & SplitRefusal)> {
  const { tenant, recordType, sourceId: id, input, now } = c;
  // A split rewrites the source and mints a sibling from it, so the
  // source's ownership governs the whole operation.
  await requireGate(db, c.gate, tenant, recordType, [id]);
  const userId = c.journal?.userId ?? (c.gate.kind === "user" ? c.gate.user.id : c.gate.actor.userId);
  const tags = { taskId: c.journal?.taskId ?? null, reviewedBy: c.journal?.reviewedBy ?? null };
  const journal = { userId, now, ...tags };
  // The entry links chosen move with the split; only the acting workspace's, and only the record's, move.
  const entryLinkIds = input.entryLinkIds ?? [];
  const entryLinksJson = JSON.stringify(entryLinkIds);
  if (entryLinkIds.length > 0) {
    const raw = recordType === "entity" ? sql.raw("entry_entities") : sql.raw("entry_places");
    const column = recordType === "entity" ? sql.raw("entity_id") : sql.raw("place_id");
    const found = await db.get<{ n: number }>(
      sql`SELECT count(*) AS n FROM ${raw} WHERE id IN (SELECT value FROM json_each(${entryLinksJson})) AND ${column} = ${id} AND tenant_id = ${tenant.id}`,
    );
    if (Number(found?.n ?? 0) !== entryLinkIds.length) return { ok: false, error: "generic" };
  }
  // Every named entry link moved, or the split is refused as changed.
  const entryLinksMoved = composeBatchGuard(db, sql`changes() = ${entryLinkIds.length}`, SPLIT_ENTRY_LINKS_STALE);
  // The provenance line's date is the acting member's calendar day.
  const day = formatIsoDateTime(now, c.timeZone).slice(0, 10);
  const detailOf = (movedLinks: number) => ({
    reason: input.reason,
    choices: input.choices,
    movedLinks,
    ...(entryLinkIds.length > 0 ? { movedEntryLinks: entryLinkIds } : {}),
    nameA: input.nameA,
    nameB: input.nameB,
    ...(c.journal ? { taskId: c.journal.taskId } : {}),
  });

  if (recordType === "entity") {
    const source = await db
      .select()
      .from(entities)
      .where(and(authorityScope(entities, tenant.federationId, tenant.id), eq(entities.id, id)))
      .get();
    if (!source) return { ok: false, error: "generic" };
    const early = checkSplitInput("entity", source.nameVariants, { ...input, choices: {} });
    if (early && (early.error === "reason" || early.error === "names")) return { ok: false, ...early };
    if (!input.force && input.updatedAt != null && source.updatedAt !== input.updatedAt) {
      return { ok: false, error: "conflict", modifiedAt: source.updatedAt };
    }
    // A record merged away is not split: its functions and links live on its survivor.
    if (source.mergedInto !== null) return { ok: false, error: "conflict", modifiedAt: source.updatedAt };
    const refusal = checkSplitInput("entity", source.nameVariants, input);
    if (refusal) return { ok: false, ...refusal };

    const { choices } = input;
    const toNew = (key: string) => choices[key] === "new" || choices[key] === "both";
    const toOrig = (key: string) => choices[key] === "original" || choices[key] === "both";
    const origVariants: string[] = [];
    const newVariants: string[] = [];
    variantsOf(source.nameVariants).forEach((v, i) => {
      if (toOrig(`variant:${i}`)) origVariants.push(v);
      if (toNew(`variant:${i}`)) newVariants.push(v);
    });

    // Each link must belong to the record being split, and to a
    // description of the acting workspace; any other id is skipped.
    const verifiedLinkIds =
      input.linkIds.length === 0
        ? []
        : (
            await db
              .select({ id: descriptionEntities.id })
              .from(descriptionEntities)
              .where(
                and(
                  // One JSON parameter, however many links are selected.
                  sql`${descriptionEntities.id} IN (SELECT value FROM json_each(${JSON.stringify(input.linkIds)}))`,
                  eq(descriptionEntities.entityId, id),
                  inArray(descriptionEntities.descriptionId, db.select({ id: descriptions.id }).from(descriptions).where(eq(descriptions.tenantId, tenant.id))),
                ),
              )
              .all()
          ).map((r) => r.id);
    // Every link chosen must still be the record's: a split never moves fewer than were approved.
    if (verifiedLinkIds.length !== new Set(input.linkIds).size) return { ok: false, error: "conflict", modifiedAt: source.updatedAt };

    // The sibling inherits the source's ownership, and with it the agency whose mark goes on its code.
    const prefix = await resolveAuthorityCodePrefix(db, "entity", tenant.federationId, source.tenantId).catch(noPrefixAsNull);
    if (prefix === null) return { ok: false, error: "no_code_prefix" };
    const newCode = await generateUniqueCode(
      db,
      prefix,
      entities,
      entities.entityCode,
    );
    const newId = crypto.randomUUID();
    const sourceFunctions = await readEntityFunctionRows(db, id);
    const asRead = [{ id, version: source.updatedAt, unmerged: true, functionIds: sourceFunctions.map((r) => r.id) }];
    const splitFromNote = provenanceLine("Split from", source.displayName, source.entityCode, day);
    const splitIntoNote = provenanceLine("Split into", input.nameB, newCode, day);
    const originalFields = {
      displayName: input.nameA,
      nameVariants: JSON.stringify(origVariants),
      datesOfExistence: toOrig("datesOfExistence") ? source.datesOfExistence : null,
      dateStart: toOrig("datesOfExistence") ? source.dateStart : null,
      dateEnd: toOrig("datesOfExistence") ? source.dateEnd : null,
      history: toOrig("history") ? source.history : null,
      wikidataId: choices.wikidataId === "original" ? source.wikidataId : null,
      viafId: choices.viafId === "original" ? source.viafId : null,
      dbeId: choices.dbeId === "original" ? source.dbeId : null,
      sources: source.sources ? `${source.sources}\n${splitIntoNote}` : splitIntoNote,
    };
    const originalWhere = and(authorityScope(entities, tenant.federationId, tenant.id), eq(entities.id, id), eq(entities.updatedAt, source.updatedAt))!;
    const originalDiff = computeDiff(source as unknown as Record<string, unknown>, originalFields);
    const items: BatchItem<"sqlite">[] = [
      entitiesAsReadGuard(db, asRead),
      ...composeEntityCreate(
        db,
        {
          federationId: tenant.federationId,
          tenantId: source.tenantId,
          id: newId,
          entityCode: newCode,
          displayName: input.nameB,
          sortName: source.sortName,
          surname: source.surname,
          givenName: source.givenName,
          entityType: source.entityType,
          honorific: source.honorific,
          primaryFunction: source.primaryFunction,
          primaryFunctionId: source.primaryFunctionId,
          nameVariants: JSON.stringify(newVariants),
          datesOfExistence: toNew("datesOfExistence") ? source.datesOfExistence : null,
          dateStart: toNew("datesOfExistence") ? source.dateStart : null,
          dateEnd: toNew("datesOfExistence") ? source.dateEnd : null,
          history: toNew("history") ? source.history : null,
          sources: splitFromNote,
          mergedInto: null,
          wikidataId: choices.wikidataId === "new" ? source.wikidataId : null,
          viafId: choices.viafId === "new" ? source.viafId : null,
          dbeId: choices.dbeId === "new" ? source.dbeId : null,
          createdAt: now,
          updatedAt: now,
        },
        journal,
      ),
      ...copiedEntityFunctions(db, newId, sourceFunctions, now),
      ...(originalDiff
        ? [
            composeGuardedJournalEntry(
              db,
              { recordId: id, recordType: "entity", userId, kind: "update", diff: originalDiff, note: input.reason, now, ...tags },
              sql`EXISTS (SELECT 1 FROM ${entities} WHERE ${originalWhere})`,
            ),
          ]
        : []),
      db
        .update(entities)
        .set({ ...originalFields, updatedBy: userId, updatedAt: nextVersion(source.updatedAt, now) })
        .where(originalWhere),
      // The new record inherits the office, so its term counts one more,
      // read as the batch runs (function-term.server.ts).
      ...composeTermCounts(db, tenant.federationId, [source.primaryFunctionId], now),
      ...composeLinksMove(db, { junction: "entity", ids: verifiedLinkIds, fromId: id, toId: newId }, journal),
      ...(entryLinkIds.length > 0
        ? [
            db
              .update(entryEntities)
              .set({ entityId: newId, proposalTaskId: null })
              .where(and(eq(entryEntities.entityId, id), eq(entryEntities.tenantId, tenant.id), sql`${entryEntities.id} IN (SELECT value FROM json_each(${entryLinksJson}))`)),
            entryLinksMoved,
          ]
        : []),
      logAuthorityOperation(db, {
        federationId: tenant.federationId,
        recordType: "entity",
        operation: "split",
        sourceId: id,
        targetId: newId,
        userId,
        detail: detailOf(verifiedLinkIds.length),
      }),
    ];
    return {
      ok: true,
      items,
      newId,
      async diagnose(err) {
        if (isBatchGuardError(err, SPLIT_ENTRY_LINKS_STALE) || isBatchGuardError(err, LINKS_NOT_ON_RECORD)) {
          const current = await db.select({ updatedAt: entities.updatedAt }).from(entities).where(eq(entities.id, id)).get();
          return { error: "conflict", modifiedAt: current?.updatedAt ?? source.updatedAt };
        }
        if (await entitiesStillAsRead(db, asRead)) return null;
        const current = await db.select({ updatedAt: entities.updatedAt }).from(entities).where(eq(entities.id, id)).get();
        return { error: "conflict", modifiedAt: current?.updatedAt ?? source.updatedAt };
      },
    };
  }

  const source = await db
    .select()
    .from(places)
    .where(and(authorityScope(places, tenant.federationId, tenant.id), eq(places.id, id)))
    .get();
  if (!source) return { ok: false, error: "generic" };
  const early = checkSplitInput("place", source.nameVariants, { ...input, choices: {} });
  if (early && (early.error === "reason" || early.error === "names")) return { ok: false, ...early };
  if (!input.force && input.updatedAt != null && source.updatedAt !== input.updatedAt) {
    return { ok: false, error: "conflict", modifiedAt: source.updatedAt };
  }
  // A record merged away is not split: its links live on its survivor.
  if (source.mergedInto !== null) return { ok: false, error: "conflict", modifiedAt: source.updatedAt };
  const refusal = checkSplitInput("place", source.nameVariants, input);
  if (refusal) return { ok: false, ...refusal };

  const { choices } = input;
  const toNew = (key: string) => choices[key] === "new" || choices[key] === "both";
  const toOrig = (key: string) => choices[key] === "original" || choices[key] === "both";
  const origVariants: string[] = [];
  const newVariants: string[] = [];
  variantsOf(source.nameVariants).forEach((v, i) => {
    if (toOrig(`variant:${i}`)) origVariants.push(v);
    if (toNew(`variant:${i}`)) newVariants.push(v);
  });
  const verifiedLinkIds =
    input.linkIds.length === 0
      ? []
      : (
          await db
            .select({ id: descriptionPlaces.id })
            .from(descriptionPlaces)
            .where(
              and(
                sql`${descriptionPlaces.id} IN (SELECT value FROM json_each(${JSON.stringify(input.linkIds)}))`,
                eq(descriptionPlaces.placeId, id),
                inArray(descriptionPlaces.descriptionId, db.select({ id: descriptions.id }).from(descriptions).where(eq(descriptions.tenantId, tenant.id))),
              ),
            )
            .all()
        ).map((r) => r.id);
  if (verifiedLinkIds.length !== new Set(input.linkIds).size) return { ok: false, error: "conflict", modifiedAt: source.updatedAt };
  const prefix = await resolveAuthorityCodePrefix(db, "place", tenant.federationId, source.tenantId).catch(noPrefixAsNull);
  if (prefix === null) return { ok: false, error: "no_code_prefix" };
  const newCode = await generateUniqueCode(
    db,
    prefix,
    places,
    places.placeCode,
  );
  const newId = crypto.randomUUID();
  // The batch runs only while the original is unmerged and at the version
  // read, and each link chosen still points at it; the link ids go as one
  // JSON parameter.
  const unmergedAtVersion = sql`EXISTS (SELECT 1 FROM ${places} WHERE ${places.id} = ${id} AND ${places.updatedAt} = ${source.updatedAt} AND ${places.mergedInto} IS NULL)`;
  const linksStillOnPlace = sql`NOT EXISTS (
    SELECT 1 FROM json_each(${JSON.stringify(verifiedLinkIds)}) r
    WHERE NOT EXISTS (
      SELECT 1 FROM ${descriptionPlaces}
      WHERE ${descriptionPlaces.id} = r.value AND ${descriptionPlaces.placeId} = ${id}
    )
  )`;
  const stillAsRead = sql`${unmergedAtVersion} AND ${linksStillOnPlace}`;
  const originalFields = {
    label: input.nameA,
    displayName: input.nameA,
    nameVariants: JSON.stringify(origVariants),
    latitude: toOrig("coordinates") ? source.latitude : null,
    longitude: toOrig("coordinates") ? source.longitude : null,
    coordinatePrecision: toOrig("coordinates") ? source.coordinatePrecision : null,
    uncertaintyM: toOrig("coordinates") ? source.uncertaintyM : null,
    locationText: toOrig("coordinates") ? source.locationText : null,
    tgnId: choices.tgnId === "original" ? source.tgnId : null,
    hgisId: choices.hgisId === "original" ? source.hgisId : null,
    whgId: choices.whgId === "original" ? source.whgId : null,
  };
  const originalWhere = and(authorityScope(places, tenant.federationId, tenant.id), eq(places.id, id), eq(places.updatedAt, source.updatedAt))!;
  const originalDiff = computeDiff(source as unknown as Record<string, unknown>, originalFields);
  const items: BatchItem<"sqlite">[] = [
    db
      .select({ asRead: sql<number>`CASE WHEN ${stillAsRead} THEN 1 ELSE json('the place or its links changed since they were read') END` })
      .from(sql`(SELECT 1)`),
    ...composePlaceCreate(
      db,
      {
        federationId: tenant.federationId,
        tenantId: source.tenantId,
        id: newId,
        placeCode: newCode,
        label: input.nameB,
        displayName: input.nameB,
        placeType: source.placeType,
        nameVariants: JSON.stringify(newVariants),
        parentId: source.parentId,
        latitude: toNew("coordinates") ? source.latitude : null,
        longitude: toNew("coordinates") ? source.longitude : null,
        coordinatePrecision: toNew("coordinates") ? source.coordinatePrecision : null,
        uncertaintyM: toNew("coordinates") ? source.uncertaintyM : null,
        locationText: toNew("coordinates") ? source.locationText : null,
        mergedInto: null,
        tgnId: choices.tgnId === "new" ? source.tgnId : null,
        hgisId: choices.hgisId === "new" ? source.hgisId : null,
        whgId: choices.whgId === "new" ? source.whgId : null,
        createdAt: now,
        updatedAt: now,
      },
      journal,
    ),
    ...(originalDiff
      ? [
          composeGuardedJournalEntry(
            db,
            { recordId: id, recordType: "place", userId, kind: "update", diff: originalDiff, note: input.reason, now, ...tags },
            sql`EXISTS (SELECT 1 FROM ${places} WHERE ${originalWhere})`,
          ),
        ]
      : []),
    db
      .update(places)
      .set({ ...originalFields, updatedBy: userId, updatedAt: nextVersion(source.updatedAt, now) })
      .where(originalWhere),
    ...composeLinksMove(db, { junction: "place", ids: verifiedLinkIds, fromId: id, toId: newId }, journal),
    ...(entryLinkIds.length > 0
      ? [
          db
            .update(entryPlaces)
            .set({ placeId: newId, proposalTaskId: null })
            .where(and(eq(entryPlaces.placeId, id), eq(entryPlaces.tenantId, tenant.id), sql`${entryPlaces.id} IN (SELECT value FROM json_each(${entryLinksJson}))`)),
          entryLinksMoved,
        ]
      : []),
    logAuthorityOperation(db, {
      federationId: tenant.federationId,
      recordType: "place",
      operation: "split",
      sourceId: id,
      targetId: newId,
      userId,
      detail: detailOf(verifiedLinkIds.length),
    }),
  ];
  return {
    ok: true,
    items,
    newId,
    async diagnose(err) {
      if (isBatchGuardError(err, SPLIT_ENTRY_LINKS_STALE)) {
        const current = await db.select({ updatedAt: places.updatedAt }).from(places).where(eq(places.id, id)).get();
        return { error: "conflict", modifiedAt: current?.updatedAt ?? source.updatedAt };
      }
      const check = await db.select({ asRead: sql<number>`CASE WHEN ${stillAsRead} THEN 1 ELSE 0 END` }).from(sql`(SELECT 1)`).get();
      if (check?.asRead === 1) return null;
      const current = await db.select({ updatedAt: places.updatedAt }).from(places).where(eq(places.id, id)).get();
      return { error: "conflict", modifiedAt: current?.updatedAt ?? source.updatedAt };
    },
  };
}

// @version v0.12.0
