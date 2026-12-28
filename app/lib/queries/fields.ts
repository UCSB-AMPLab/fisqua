/**
 * Cataloguing queries — the fields a query may name
 *
 * This module deals with which fields of a record a reading or
 * name-form query may ask about, in a form the pages can import: a
 * description's text fields, by the keys the editor uses
 * (`DESCRIPTION_QUERY_KEYS`), and the name and note fields of people
 * and places, by column. `isQueryField` says whether a field, named by
 * its column or by the editor's key, may hold a query, so a page marks
 * only those for raising one. `targets.server.ts` reads the same lists
 * when it reads a query's targets.
 *
 * @version v0.12.0
 */

export const DESCRIPTION_QUERY_KEYS = [
  "title", "localIdentifier", "translatedTitle", "uniformTitle", "dateExpression", "dateStart", "dateEnd", "dateCertainty",
  "extent", "dimensions", "medium", "provenance", "scopeContent", "arrangement", "accessConditions", "reproductionConditions",
  "language", "locationOfOriginals", "locationOfCopies", "relatedMaterials", "publicationNote", "findingAids", "notes",
  "processingInfo", "imprint", "editionStatement", "seriesStatement", "volumeNumber", "issueNumber", "pages", "sectionTitle",
  "publicationTitle", "adminBiogHistory", "acquisitionInfo", "preferredCitation", "systemOfArrangement",
  "physicalCharacteristics", "creatorDisplay",
] as const;

export const ENTITY_QUERY_FIELDS = [
  "display_name", "sort_name", "surname", "given_name", "honorific", "name_variants", "dates_of_existence", "history", "notes",
] as const;
export const PLACE_QUERY_FIELDS = ["label", "display_name", "name_variants", "notes"] as const;

/** A column (`scope_content`) from an editor's key (`scopeContent`); a column is given back as it is. */
export const columnOf = (field: string) => field.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
/** An editor's key (`scopeContent`) from a column (`scope_content`). */
export const keyOf = (column: string) => column.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/** Whether a query may name the field, given by its column or the editor's key. */
export function isQueryField(recordType: "description" | "entity" | "place", field: string): boolean {
  const column = columnOf(field);
  if (recordType === "description") return (DESCRIPTION_QUERY_KEYS as readonly string[]).includes(keyOf(column));
  return ((recordType === "entity" ? ENTITY_QUERY_FIELDS : PLACE_QUERY_FIELDS) as readonly string[]).includes(column);
}

// @version v0.12.0
