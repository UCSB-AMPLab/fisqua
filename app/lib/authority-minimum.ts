/**
 * The minimum for a new authority record
 *
 * This module deals with what every new person, family, corporate body
 * or place must carry, whoever makes it: an admin in the new-record
 * forms, a steward approving a member's proposal, or a member filing one
 * from the description editor's picker. Imports and the records made
 * before this rule are left to stewardship. One path makes records
 * without it: the sibling of a split, whose links are the ones the split
 * moves to it, so it needs no cited description of its own.
 *
 * Every new record has the name as it should appear, its type, and a
 * cited description (or, proposed from the project description editor,
 * a cited entry) with the name as written there and the record's role
 * in it (`citedSchema`). Beyond that:
 *
 *   - a person: surname, given names, and the office or function as the
 *     description states it;
 *   - a family or a corporate body: nothing more. Dates for people,
 *     families and corporate bodies are not asked for: Fisqua derives
 *     "fl." dates from the cited description (`flDates`);
 *   - a place: its type and either coordinates (latitude, longitude,
 *     precision, and the radius of uncertainty in metres if there is
 *     one) or, by exception, with `coordinatesUnknown`, where it is in
 *     words. A radius goes with any precision but "exact", which has
 *     none.
 *
 * `recordMinimum` takes either, told apart by `type`. Each schema
 * reports a missing field under the field's own name, so a form shows
 * the message beside it.
 *
 * `sortNameOf` gives the sort form when none is typed: "Surname, Given
 * names" for a person, the name itself otherwise.
 *
 * Pure: no D1, no clock.
 *
 * @version v0.12.0
 */

import { z } from "zod/v4";
import { COORDINATE_PRECISIONS, PLACE_TYPES } from "./validation/enums";

/** The largest radius of uncertainty taken, in metres. */
export const MAX_UNCERTAINTY_M = 500_000;

const text = (max: number) => z.string().trim().max(max);

/**
 * The cited record: a description, or, for a proposal filed from the
 * project description editor, an entry not yet made a description
 * (`entryId`); exactly one of the two. With it, the name as written there
 * and the record's role in it. A citation with neither is reported under
 * `descriptionId`, the field the forms show.
 */
export const citedSchema = z
  .object({
    descriptionId: z.string().trim().min(1).optional(),
    entryId: z.string().trim().min(1).optional(),
    nameAsWritten: text(500).min(1),
    role: z.string().trim().min(1),
  })
  .superRefine((c, issue) => {
    if ((c.descriptionId === undefined) === (c.entryId === undefined)) issue.addIssue({ code: "custom", message: "required", path: ["descriptionId"] });
  });
export type CitedDescription = z.infer<typeof citedSchema>;

const variants = z.array(text(500).min(1)).max(50).default([]);

export const entityMinimum = z
  .object({
    type: z.enum(["person", "family", "corporate"]),
    name: text(500).min(1),
    sortName: text(500).optional(),
    surname: text(200).optional(),
    givenName: text(200).optional(),
    office: text(300).optional(),
    variants,
    cited: citedSchema,
  })
  .superRefine((r, issue) => {
    if (r.type !== "person") return;
    for (const field of ["surname", "givenName", "office"] as const) {
      if (!r[field]) issue.addIssue({ code: "custom", message: "required", path: [field] });
    }
  });
export type EntityMinimum = z.infer<typeof entityMinimum>;

export const placeMinimum = z
  .object({
    type: z.literal("place"),
    name: text(255).min(1),
    placeType: z.enum(PLACE_TYPES),
    variants,
    coordinatesUnknown: z.boolean().default(false),
    latitude: z.number().min(-90).max(90).nullable().optional(),
    longitude: z.number().min(-180).max(180).nullable().optional(),
    precision: z.enum(COORDINATE_PRECISIONS).nullable().optional(),
    uncertaintyM: z.number().positive().max(MAX_UNCERTAINTY_M).nullable().optional(),
    locationText: text(1000).nullable().optional(),
    cited: citedSchema,
  })
  .superRefine((r, issue) => {
    const need = (path: string) => issue.addIssue({ code: "custom", message: "required", path: [path] });
    if (r.coordinatesUnknown) {
      if (!r.locationText) need("locationText");
      if (r.latitude != null || r.longitude != null) issue.addIssue({ code: "custom", message: "coordinates_marked_unknown", path: ["latitude"] });
      return;
    }
    if (r.latitude == null) need("latitude");
    if (r.longitude == null) need("longitude");
    if (!r.precision) need("precision");
    if (r.precision === "exact" && r.uncertaintyM != null) issue.addIssue({ code: "custom", message: "exact_has_no_radius", path: ["uncertaintyM"] });
  });
export type PlaceMinimum = z.infer<typeof placeMinimum>;

/** A new record of either kind, told apart by `type`. */
export const recordMinimum = z.union([entityMinimum, placeMinimum]);
export type RecordMinimum = z.infer<typeof recordMinimum>;

export const isPlaceMinimum = (r: RecordMinimum): r is PlaceMinimum => r.type === "place";

/** The sort form: as typed, else "Surname, Given names" for a person, else the name. */
export function sortNameOf(r: Pick<EntityMinimum, "type" | "name" | "sortName" | "surname" | "givenName">): string {
  if (r.sortName) return r.sortName;
  if (r.type === "person" && r.surname && r.givenName) return `${r.surname}, ${r.givenName}`;
  return r.name;
}

/** The year a date bound of the form `YYYY[-MM[-DD]]` names, or null. */
const yearOf = (v: string | null | undefined): string | null => {
  const m = v ? /^(\d{4})/.exec(v.trim()) : null;
  return m ? m[1] : null;
};

/**
 * The "fl." dates a description's own dates give: "fl. 1733–1779" for a
 * range of years, "fl. 1733" for one year, with the years as the start
 * and end; null when the description has no dates.
 */
export function flDates(d: { dateStart: string | null; dateEnd: string | null }): { datesOfExistence: string; dateStart: string; dateEnd: string } | null {
  const start = yearOf(d.dateStart) ?? yearOf(d.dateEnd);
  const end = yearOf(d.dateEnd) ?? start;
  if (!start || !end) return null;
  const [a, b] = start <= end ? [start, end] : [end, start];
  return { datesOfExistence: a === b ? `fl. ${a}` : `fl. ${a}–${b}`, dateStart: a, dateEnd: b };
}

/**
 * The flattened field errors of a failed parse, by the field's own name
 * (`cited.role` for a cited description's field), for a form.
 */
export function minimumErrors(error: z.ZodError): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const key = issue.path.join(".") || "_";
    (out[key] ??= []).push(issue.message);
  }
  return out;
}

// @version v0.12.0
