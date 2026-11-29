/**
 * Cataloguing queries — payload and ruling schemas
 *
 * This module deals with the shape of a cataloguing query: what its
 * filer gives (the payload) and what its ruler decides (the ruling
 * payload), for the three kinds of query the decisions queue holds
 * besides authority proposals and duplicate pairs. It is pure: no D1,
 * no clock, no request. The app's ruling forms, the command line that
 * files queries and the change files that cite rulings all read the
 * same definitions from here.
 *
 * A query names its TARGETS: the record and field the doubt sits in,
 * with the field's value as the filer read it (`currentValue`) and,
 * when the doubt is one phrase inside a longer field, that phrase
 * (`passage`). Without a passage the target is the whole field. A
 * record (description, entity, place) is named by its id and reference
 * code; a description's link to a person (`entity-link`) by the
 * description's reference code, the entity's code and the link's role,
 * as the authorities change file names it, and its one field is
 * `name_as_recorded`. The
 * command line checks, when it files, that `currentValue` is still the
 * field's value and that the passage occurs in it exactly once; this
 * module checks only what can be checked without the catalogue.
 *
 * The EVIDENCE keeps three things apart: the HTR lines, the crops of
 * the image (stored as IIIF regions, never as image files), and the
 * filer's own reading. A crop as the filer gives it (`cropSchema`) may
 * carry the pixel size of the image its box was measured on (`frame`);
 * as the filing stores it (`storedCropSchema`) it also carries what the
 * filing read from the image service's `info.json`: the compliance
 * level, the image's size and its tile grid, which the pages read in
 * place of `info.json`, and, when the filing scaled the box from its
 * frame, the box as measured (`frameRegion`). The RECOMMENDATION, the filer's proposed
 * ruling, is kept apart from all three.
 *
 * The kinds:
 *
 *   `reading`              one passage or field of one record or link.
 *                          A reading of a description's date targets
 *                          its `date_expression`, `date_start` and
 *                          `date_end` together, the expression first;
 *                          any other reading has one target. Ruled
 *                          `keep-uncertain` (the passage's exact
 *                          public text, `[?]` included), `omit` (the
 *                          passage without the name, possibly empty),
 *                          `read-as` (the passage as read) or
 *                          `not-settled` (a required note on what to
 *                          do instead). A date ruling kept uncertain
 *                          or read as something also gives the date's
 *                          start, end and certainty, each bound a year,
 *                          month or day of the calendar or none, the
 *                          start not after the end, as the descriptions
 *                          planner checks a new date (`../../date-bounds.ts`).
 *   `name-form`            one name written different ways across
 *                          records. Ruled with the chosen form, the
 *                          variants it replaces, and the targets it
 *                          applies to: all of them, or the ones listed.
 *   `authority-structure`  one person's record to split, or two to
 *                          join. Ruled `split`, `join` or `keep`, with
 *                          the records involved and the evidence for
 *                          each side: a split's evidence for at least
 *                          two sides, a join's for each record it
 *                          joins, all of one type.
 *
 * `queryPayloadSchema(kind)` and `rulingPayloadSchema(kind)` give each
 * kind's schema; `parseQueryPayload` and `parseRulingPayload` run them
 * and add the checks that need both the kind and the payload:
 * `rulingFitsQuery` refuses a date ruling without its dates, a ruling
 * of dates on a query that is not about a date, a name-form ruling
 * whose `appliesTo` names a target the query does not have (in a group
 * ruling, one that names none of the query's own), and an
 * authority-structure ruling whose records are not distinct, not drawn
 * from the query's targets with their codes, or, for `keep`, not all of
 * them.
 *
 * @version v0.10.0
 */

import { z } from "zod";
import { QUERY_KINDS, type QueryKind, type QueryRuling } from "../../../db/schema";
import { isCalendarDate, startAfterEnd } from "../../date-bounds";

/** The records a target may name by id. */
export const RECORD_TYPES = ["description", "entity", "place"] as const;
/** A description's link to a person, named by the description's code, the entity's code and the role. */
export const ENTITY_LINK = "entity-link" as const;
/** Everything a target may name. */
export const TARGET_RECORD_TYPES = [...RECORD_TYPES, ENTITY_LINK] as const;
export type TargetRecordType = (typeof TARGET_RECORD_TYPES)[number];

/** The outcomes each kind may be ruled with. */
export const KIND_OUTCOMES = {
  reading: ["keep-uncertain", "omit", "read-as", "not-settled"],
  "name-form": ["name-form"],
  "authority-structure": ["split", "join", "keep"],
} as const satisfies Record<QueryKind, readonly QueryRuling[]>;

/** The mark a reading kept uncertain carries in its public text. */
export const UNCERTAIN_MARK = "[?]";

/** The fields of a description a date query carries besides `date_expression`. */
export const DATE_COMPANION_FIELDS = ["date_start", "date_end"] as const;
/** A description's date fields: a reading of any of them targets all three together. */
export const DATE_FIELDS = ["date_expression", ...DATE_COMPANION_FIELDS] as const;

const nonEmpty = z.string().trim().min(1);
const id = nonEmpty.max(200);

const valueFields = {
  passage: z.string().min(1).max(2000).optional(),
  currentValue: z.string().max(100_000),
  priorValue: z.string().max(100_000).optional(),
};

export const recordTargetSchema = z.strictObject({
  recordType: z.enum(RECORD_TYPES),
  id,
  referenceCode: nonEmpty.max(200),
  field: nonEmpty.max(100),
  ...valueFields,
});

/**
 * A description's link to a person (`description_entities`), as the
 * authorities change file names one: the description's reference code,
 * the entity's code and the link's role. Its one field is
 * `name_as_recorded`.
 */
export const linkTargetSchema = z.strictObject({
  recordType: z.literal(ENTITY_LINK),
  referenceCode: nonEmpty.max(200),
  entityCode: nonEmpty.max(200),
  role: nonEmpty.max(100),
  field: z.literal("name_as_recorded"),
  ...valueFields,
});

export const targetSchema = z.discriminatedUnion("recordType", [recordTargetSchema, linkTargetSchema]);
export type RecordTarget = z.infer<typeof recordTargetSchema>;
export type LinkTarget = z.infer<typeof linkTargetSchema>;
export type QueryTarget = RecordTarget | LinkTarget;

const lineRange = z
  .strictObject({ from: z.int().min(1), to: z.int().min(1) })
  .refine((r) => r.from <= r.to, { message: "a line range runs from a line to the same or a later one" });

export const htrEvidenceSchema = z.strictObject({
  canvasId: nonEmpty.max(2000),
  /** The number in the image's file name, as shown to the ruler. */
  imageNumber: z.int().min(0),
  lines: lineRange,
  text: z.string().max(20_000),
});

/** The largest image side, in pixels, a crop may name: far past any page image. */
const MAX_PIXELS = 1_000_000;
const pixel = z.int().min(0).max(MAX_PIXELS);
const extent = z.int().min(1).max(MAX_PIXELS);
const regionSchema = z.strictObject({ x: pixel, y: pixel, w: extent, h: extent });
const pixelSize = z.strictObject({ width: extent, height: extent });

/**
 * The fields the filing reads from the image service's `info.json` and
 * stores with a crop, so that a page shows it without reading
 * `info.json` (`../../iiif-region.ts`): the compliance level, the
 * image's size and its tile grid (empty when the service lists none),
 * at most 20 grid entries of at most 20 scale factors each. Every
 * pixel number is bounded (`MAX_PIXELS`), so none is an unsafe integer.
 */
const storedFields = {
  level: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  imageSize: pixelSize,
  tiles: z
    .array(z.strictObject({ width: extent, height: extent, scaleFactors: z.array(z.int().min(1).max(4096)).min(1).max(20) }))
    .max(20),
};

const cropFields = {
  manifestUrl: z.url({ protocol: /^https?$/ }),
  canvasId: nonEmpty.max(2000),
  imageServiceId: z.url({ protocol: /^https?$/ }),
  serviceVersion: z.union([z.literal(2), z.literal(3)]),
  /** In the image's pixels, as an IIIF region is. */
  region: regionSchema,
  /**
   * The pixel size of the image the box was measured on, when that was
   * not the IIIF image itself; the filing scales the region to the IIIF
   * image's pixels.
   */
  frame: pixelSize.optional(),
  /** The box as measured on the frame, kept by the filing when it scaled the region. */
  frameRegion: regionSchema.optional(),
  lines: lineRange.optional(),
  label: nonEmpty.max(300),
};

/** A crop as the filer gives it; the stored fields are optional, and the filing replaces them. */
export const cropSchema = z.strictObject({
  ...cropFields,
  level: storedFields.level.optional(),
  imageSize: storedFields.imageSize.optional(),
  tiles: storedFields.tiles.optional(),
});
export type QueryCrop = z.infer<typeof cropSchema>;

/** A crop as the filing stores it, with what it read from `info.json`. */
export const storedCropSchema = z.strictObject({ ...cropFields, ...storedFields });
export type StoredCrop = z.infer<typeof storedCropSchema>;

const evidenceSchema = z.strictObject({
  htr: z.array(htrEvidenceSchema).max(50).optional(),
  crops: z.array(cropSchema).max(50).optional(),
});

function commonPayload<K extends QueryKind>(kind: K) {
  const outcomes = KIND_OUTCOMES[kind] as unknown as [QueryRuling, ...QueryRuling[]];
  return {
    evidence: evidenceSchema.default({}),
    filerReading: z.string().max(20_000).optional(),
    recommendation: z
      .strictObject({ ruling: z.enum(outcomes), text: z.string().max(100_000).optional(), note: nonEmpty.max(20_000) })
      .optional(),
    groupKey: nonEmpty.max(200).optional(),
    supersedes: id.optional(),
  };
}

const isDateTarget = (t: QueryTarget) => t.recordType === "description" && (DATE_FIELDS as readonly string[]).includes(t.field);

const readingPayloadSchema = z
  .strictObject({ targets: z.array(targetSchema).min(1).max(3), ...commonPayload("reading") })
  .superRefine((p, ctx) => {
    const [first, ...rest] = p.targets;
    // A reading of a description's date targets its expression, start and
    // end together, the expression first; any other reading has one target.
    if (!p.targets.some(isDateTarget)) {
      if (rest.length > 0) {
        ctx.addIssue({ code: "custom", path: ["targets"], message: "a reading query has one target, unless it is a description's date" });
      }
      return;
    }
    const fields = rest.map((t) => t.field);
    const dateQuery =
      first.recordType === "description" &&
      first.field === "date_expression" &&
      rest.length === DATE_COMPANION_FIELDS.length &&
      rest.every((t) => t.recordType === "description" && t.id === first.id && t.passage === undefined) &&
      DATE_COMPANION_FIELDS.every((f) => fields.includes(f));
    if (!dateQuery) {
      ctx.addIssue({
        code: "custom",
        path: ["targets"],
        message: "a reading of a description's date targets its date_expression, then its date_start and date_end, together",
      });
    }
  });

const nameFormPayloadSchema = z
  .strictObject({ targets: z.array(targetSchema).min(1).max(200), ...commonPayload("name-form") })
  .superRefine((p, ctx) => {
    const keys = p.targets.map(targetKey);
    if (new Set(keys).size !== keys.length) {
      ctx.addIssue({ code: "custom", path: ["targets"], message: "a target is listed twice" });
    }
  });

const authorityStructurePayloadSchema = z
  .strictObject({ targets: z.array(targetSchema).min(1).max(20), ...commonPayload("authority-structure") })
  .superRefine((p, ctx) => {
    if (p.targets.some((t) => t.recordType !== "entity" && t.recordType !== "place")) {
      ctx.addIssue({ code: "custom", path: ["targets"], message: "an authority-structure query names people or places, not descriptions or links" });
    }
  });

export type ReadingPayload = z.infer<typeof readingPayloadSchema>;
export type NameFormPayload = z.infer<typeof nameFormPayloadSchema>;
export type AuthorityStructurePayload = z.infer<typeof authorityStructurePayloadSchema>;
export type QueryPayload = ReadingPayload | NameFormPayload | AuthorityStructurePayload;

/** What names a target: a record by type and id, or a link by its codes and role; and the field. */
export type TargetName =
  | { recordType: (typeof RECORD_TYPES)[number]; id: string; field: string }
  | { recordType: typeof ENTITY_LINK; referenceCode: string; entityCode: string; role: string; field: string };

/** A target's identity within a query. */
export function targetKey(t: TargetName): string {
  return t.recordType === ENTITY_LINK
    ? JSON.stringify([t.recordType, t.referenceCode, t.entityCode, t.role, t.field])
    : JSON.stringify([t.recordType, t.id, t.field]);
}

// ---------------------------------------------------------------------------
// Rulings
// ---------------------------------------------------------------------------

// A bound as the descriptions planner takes a new date: a year, month or
// day of the calendar (`isCalendarDate`), or none; the start not after
// the end (`startAfterEnd`).
const dateBound = z
  .string()
  .refine(isCalendarDate, { message: "a date bound is a year, month or day of the calendar (YYYY, YYYY-MM or YYYY-MM-DD)" })
  .nullable();

const rulingDate = z
  .strictObject({ dateStart: dateBound, dateEnd: dateBound, dateCertainty: z.string().max(20).nullable() })
  .refine((d) => !(d.dateStart && d.dateEnd && startAfterEnd(d.dateStart, d.dateEnd)), {
    message: "the date's start is after its end",
    path: ["dateEnd"],
  });

const readingRulingSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("keep-uncertain"),
    text: z.string().max(100_000).refine((t) => t.includes(UNCERTAIN_MARK), { message: `the text keeps the mark ${UNCERTAIN_MARK}` }),
    date: rulingDate.optional(),
  }),
  z.strictObject({ outcome: z.literal("omit"), text: z.string().max(100_000) }),
  z.strictObject({ outcome: z.literal("read-as"), text: z.string().max(100_000), date: rulingDate.optional() }),
  z.strictObject({ outcome: z.literal("not-settled"), note: nonEmpty.max(20_000) }),
]);

const targetRef = z.discriminatedUnion("recordType", [
  z.strictObject({ recordType: z.enum(RECORD_TYPES), id, field: nonEmpty.max(100) }),
  z.strictObject({
    recordType: z.literal(ENTITY_LINK),
    referenceCode: nonEmpty.max(200),
    entityCode: nonEmpty.max(200),
    role: nonEmpty.max(100),
    field: z.literal("name_as_recorded"),
  }),
]);

const nameFormRulingSchema = z.strictObject({
  outcome: z.literal("name-form"),
  form: nonEmpty.max(2000),
  variants: z.array(nonEmpty.max(2000)).min(1).max(50),
  appliesTo: z.union([z.literal("all"), z.array(targetRef).min(1).max(200)]),
}).superRefine((r, ctx) => {
  if (r.variants.includes(r.form)) ctx.addIssue({ code: "custom", path: ["variants"], message: "the chosen form is not one of the variants it replaces" });
});

const recordRef = z.strictObject({ recordType: z.enum(["entity", "place"]), id, referenceCode: nonEmpty.max(200) });

const authorityStructureRulingSchema = z.strictObject({
  outcome: z.enum(["split", "join", "keep"]),
  records: z.array(recordRef).min(1).max(20),
  /** The evidence for each side: one entry per record a split yields, or per record a join takes in. */
  sides: z.array(z.strictObject({ label: nonEmpty.max(300), evidence: nonEmpty.max(20_000) })).max(20).default([]),
}).superRefine((r, ctx) => {
  if (r.outcome === "join" && r.records.length < 2) ctx.addIssue({ code: "custom", path: ["records"], message: "a join names at least two records" });
  if (r.outcome === "split" && r.records.length !== 1) ctx.addIssue({ code: "custom", path: ["records"], message: "a split names the one record it splits" });
  if (r.outcome === "split" && r.sides.length < 2) ctx.addIssue({ code: "custom", path: ["sides"], message: "a split gives the evidence for at least two sides" });
  if (r.outcome === "join" && r.sides.length !== r.records.length) {
    ctx.addIssue({ code: "custom", path: ["sides"], message: "a join gives the evidence for each record it joins, one entry per record" });
  }
  if (r.outcome === "join" && new Set(r.records.map((x) => x.recordType)).size > 1) {
    ctx.addIssue({ code: "custom", path: ["records"], message: "a join names records of one type: people or places, not both" });
  }
});

export type ReadingRuling = z.infer<typeof readingRulingSchema>;
export type NameFormRuling = z.infer<typeof nameFormRulingSchema>;
export type AuthorityStructureRuling = z.infer<typeof authorityStructureRulingSchema>;
export type RulingPayload = ReadingRuling | NameFormRuling | AuthorityStructureRuling;

const PAYLOAD_SCHEMAS = {
  reading: readingPayloadSchema,
  "name-form": nameFormPayloadSchema,
  "authority-structure": authorityStructurePayloadSchema,
} as const;

const RULING_SCHEMAS = {
  reading: readingRulingSchema,
  "name-form": nameFormRulingSchema,
  "authority-structure": authorityStructureRulingSchema,
} as const;

export function isQueryKind(kind: string): kind is QueryKind {
  return (QUERY_KINDS as readonly string[]).includes(kind);
}

export function queryPayloadSchema(kind: QueryKind) {
  return PAYLOAD_SCHEMAS[kind];
}

export function rulingPayloadSchema(kind: QueryKind) {
  return RULING_SCHEMAS[kind];
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; problems: string[] };

function problemsOf(error: z.ZodError): string[] {
  return error.issues.map((i) => (i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message));
}

/** A query's payload, checked against its kind's schema. */
export function parseQueryPayload(kind: QueryKind, raw: unknown): Parsed<QueryPayload> {
  const result = PAYLOAD_SCHEMAS[kind].safeParse(raw);
  return result.success ? { ok: true, value: result.data } : { ok: false, problems: problemsOf(result.error) };
}

/** Whether the query is about a description's date. */
export function isDateQuery(payload: Pick<QueryPayload, "targets">): boolean {
  const first = payload.targets[0];
  return first?.recordType === "description" && first.field === "date_expression";
}

/**
 * The problems that keep a ruling from fitting its query; none when it
 * fits. In a group ruling (`group`) a name-form `appliesTo` may list the
 * targets of other queries of the group, and needs only one of this
 * query's own.
 */
export function rulingFitsQuery(kind: QueryKind, payload: QueryPayload, ruling: RulingPayload, opts: { group?: boolean } = {}): string[] {
  if (kind === "reading") {
    const r = ruling as ReadingRuling;
    const dated = isDateQuery(payload);
    const carriesDate = "date" in r && r.date !== undefined;
    if (dated && (r.outcome === "keep-uncertain" || r.outcome === "read-as") && !carriesDate) {
      return ["a date ruling kept uncertain or read as something gives dateStart, dateEnd and dateCertainty"];
    }
    if (!dated && carriesDate) return ["only a ruling on a date_expression query gives a date"];
    return [];
  }
  if (kind === "name-form") {
    const r = ruling as NameFormRuling;
    if (r.appliesTo === "all") return [];
    const own = new Set(payload.targets.map(targetKey));
    if (opts.group) return r.appliesTo.some((t) => own.has(targetKey(t))) ? [] : ["appliesTo names none of the query's targets"];
    return r.appliesTo.filter((t) => !own.has(targetKey(t))).map((t) => `appliesTo names ${targetKey(t)}, which is not a target of the query`);
  }
  return structureFits(payload, ruling as AuthorityStructureRuling);
}

/**
 * An authority-structure ruling's records are distinct and drawn from the
 * query's targets (the same record type, id and reference code); a
 * `keep` names every record of the query.
 */
function structureFits(payload: QueryPayload, r: AuthorityStructureRuling): string[] {
  const recordKey = (t: { recordType: string; id: string }) => `${t.recordType}:${t.id}`;
  const own = new Map<string, string>();
  for (const t of payload.targets) if (t.recordType === "entity" || t.recordType === "place") own.set(recordKey(t), t.referenceCode);
  const problems: string[] = [];
  const named = r.records.map(recordKey);
  if (new Set(named).size !== named.length) problems.push("the ruling names a record twice");
  for (const rec of r.records) {
    const code = own.get(recordKey(rec));
    if (code === undefined) problems.push(`the ruling names ${rec.recordType} ${rec.id}, which is not a target of the query`);
    else if (code !== rec.referenceCode) problems.push(`the ruling gives ${rec.recordType} ${rec.id} the code ${rec.referenceCode}, not ${code}`);
  }
  if (r.outcome === "keep" && (new Set(named).size !== own.size || [...own.keys()].some((k) => !named.includes(k)))) {
    problems.push("a keep names every record of the query");
  }
  return problems;
}

/** A ruling payload, checked against its kind's schema and against the query it rules. */
export function parseRulingPayload(
  kind: QueryKind,
  payload: QueryPayload,
  raw: unknown,
  opts: { group?: boolean } = {},
): Parsed<RulingPayload> {
  const result = RULING_SCHEMAS[kind].safeParse(raw);
  if (!result.success) return { ok: false, problems: problemsOf(result.error) };
  const misfit = rulingFitsQuery(kind, payload, result.data, opts);
  return misfit.length === 0 ? { ok: true, value: result.data } : { ok: false, problems: misfit };
}

/**
 * The targets a name-form ruling applies to among `payload`'s own: all
 * of them, or the ones it lists. In a group ruling, each query's own
 * targets are read this way.
 */
export function nameFormTargets(payload: Pick<QueryPayload, "targets">, ruling: NameFormRuling): QueryTarget[] {
  if (ruling.appliesTo === "all") return payload.targets;
  const wanted = new Set(ruling.appliesTo.map(targetKey));
  return payload.targets.filter((t) => wanted.has(targetKey(t)));
}

// @version v0.10.0
