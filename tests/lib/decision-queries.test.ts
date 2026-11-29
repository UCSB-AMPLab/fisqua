/**
 * Tests — cataloguing query schemas and areas
 *
 * This suite pins `app/lib/decisions/queries/schemas.ts` and
 * `app/lib/decisions/queries/area.ts`, the pure modules kept for the
 * task system's query kinds:
 *
 *   - each kind's payload: targets, the passage inside a field, a
 *     description's link to a person named by its codes and role, the
 *     date query's expression, start and end together, crops and HTR
 *     lines in their shapes, the recommendation kept to the kind's
 *     outcomes, unknown keys refused;
 *   - a crop's optional frame and the fields the filing stores with it
 *     (the service's level, the image's size, its tile grid), optional
 *     as the filer gives a crop and required as it is stored;
 *   - a ruling's date bounds, checked as the descriptions planner checks
 *     a new date: years, months or days of the calendar, the start not
 *     after the end;
 *   - each kind's ruling: the four reading outcomes and what each
 *     needs, the `[?]` mark, a date ruling's dates, name-form's
 *     `appliesTo` against the query's own targets (and in a group), the
 *     split, join and keep of an authority's structure, their records
 *     drawn, distinct, from the query's targets, a join's of one type
 *     with the evidence for each;
 *   - the area: descriptions are records, people and places are
 *     authorities, and so is a link's `name_as_recorded`; a mixed
 *     name-form query is refused, the earlier kinds
 *     are authorities.
 *
 * Reference codes, names and values are synthetic.
 *
 * @version v0.10.0
 */
import { describe, it, expect } from "vitest";
import {
  cropSchema,
  nameFormTargets,
  parseQueryPayload,
  storedCropSchema,
  parseRulingPayload,
  type NameFormRuling,
  type QueryPayload,
} from "../../app/lib/decisions/queries/schemas";
import { decisionAreaOf, queryAreaOf } from "../../app/lib/decisions/queries/area";

const SCOPE = "Pleito de don Pedro de Ejemplana [?] y su mujer sobre unas tierras.";

const descriptionTarget = (over: Record<string, unknown> = {}) => ({
  recordType: "description",
  id: "d-1",
  referenceCode: "zz-test-001-d001",
  field: "scope_content",
  passage: "Ejemplana [?]",
  currentValue: SCOPE,
  ...over,
});

const entityTarget = (over: Record<string, unknown> = {}) => ({
  recordType: "entity",
  id: "e-1",
  referenceCode: "zz-ne-0001",
  field: "display_name",
  currentValue: "Pedro de Ejemplana",
  ...over,
});

const linkTarget = (over: Record<string, unknown> = {}) => ({
  recordType: "entity-link",
  referenceCode: "zz-test-001-d001",
  entityCode: "zz-ne-0001",
  role: "plaintiff",
  field: "name_as_recorded",
  currentValue: "Pedro de Exemplana",
  ...over,
});

const crop = (over: Record<string, unknown> = {}) => ({
  manifestUrl: "https://manifests.example.org/zz/manifest.json",
  canvasId: "https://manifests.example.org/zz/canvas/67",
  imageServiceId: "https://images.example.org/iiif/zz-0067",
  serviceVersion: 3,
  region: { x: 120, y: 840, w: 1400, h: 96 },
  lines: { from: 8, to: 8 },
  label: "img 67, l. 8",
  ...over,
});

function payload(kind: "reading" | "name-form" | "authority-structure", raw: unknown): QueryPayload {
  const parsed = parseQueryPayload(kind, raw);
  if (!parsed.ok) throw new Error(parsed.problems.join("; "));
  return parsed.value;
}

describe("query payloads", () => {
  it("takes a reading of a passage inside a scope note, with its evidence and recommendation", () => {
    const parsed = parseQueryPayload("reading", {
      targets: [descriptionTarget()],
      evidence: {
        htr: [{ canvasId: "https://manifests.example.org/zz/canvas/67", imageNumber: 67, lines: { from: 6, to: 11 }, text: "pedro de exemplana" }],
        crops: [crop(), crop({ serviceVersion: 2, lines: undefined })],
      },
      filerReading: "p.o de exenplana (img 67)",
      recommendation: { ruling: "keep-uncertain", text: "Ejemplana [?]", note: "the form is not settled on the image" },
      groupKey: "ejemplana",
    });
    expect(parsed.ok).toBe(true);
  });

  it("defaults the evidence to nothing and takes a whole-field target without a passage", () => {
    const parsed = parseQueryPayload("reading", { targets: [descriptionTarget({ passage: undefined })] });
    expect(parsed).toMatchObject({ ok: true, value: { evidence: {} } });
  });

  it("takes a date query on date_expression with its start and end, and nothing else as a second target", () => {
    const date = descriptionTarget({ field: "date_expression", passage: undefined, currentValue: "1578" });
    const start = descriptionTarget({ field: "date_start", passage: undefined, currentValue: "1578-01-01" });
    const end = descriptionTarget({ field: "date_end", passage: undefined, currentValue: "1578-12-31" });
    expect(parseQueryPayload("reading", { targets: [date, start, end] }).ok).toBe(true);
    expect(parseQueryPayload("reading", { targets: [date, end, start] }).ok).toBe(true);
    const twoFields = parseQueryPayload("reading", { targets: [descriptionTarget(), descriptionTarget({ field: "title", passage: undefined })] });
    expect(twoFields.ok).toBe(false);
    const otherRecord = parseQueryPayload("reading", { targets: [date, descriptionTarget({ id: "d-2", field: "date_start", passage: undefined })] });
    expect(otherRecord.ok).toBe(false);
    const twice = parseQueryPayload("reading", {
      targets: [date, descriptionTarget({ field: "date_start", passage: undefined }), descriptionTarget({ field: "date_start", passage: undefined })],
    });
    expect(twice.ok).toBe(false);
  });

  it("refuses a date reading that does not target the expression, start and end together", () => {
    const date = descriptionTarget({ field: "date_expression", passage: undefined, currentValue: "1578" });
    const start = descriptionTarget({ field: "date_start", passage: undefined, currentValue: "1578-01-01" });
    const end = descriptionTarget({ field: "date_end", passage: undefined, currentValue: "1578-12-31" });
    for (const targets of [[date], [date, start], [date, end], [start], [end], [start, end], [start, date, end]]) {
      const parsed = parseQueryPayload("reading", { targets });
      expect(parsed.ok, targets.map((t) => t.field).join(",")).toBe(false);
    }
  });

  it("takes a description's link to a person, by codes and role, in reading and name-form queries", () => {
    expect(parseQueryPayload("reading", { targets: [linkTarget({ passage: "Exemplana" })] }).ok).toBe(true);
    expect(parseQueryPayload("name-form", {
      targets: [linkTarget(), linkTarget({ referenceCode: "zz-test-001-d002" }), entityTarget({ field: "display_name" })],
    }).ok).toBe(true);
    // A link's field is name_as_recorded, and a link has no id of its own in a target.
    expect(parseQueryPayload("reading", { targets: [linkTarget({ field: "role_note" })] }).ok).toBe(false);
    expect(parseQueryPayload("reading", { targets: [linkTarget({ id: "de-1" })] }).ok).toBe(false);
    expect(parseQueryPayload("reading", { targets: [linkTarget({ role: "" })] }).ok).toBe(false);
    expect(parseQueryPayload("name-form", { targets: [linkTarget(), linkTarget()] }).ok).toBe(false);
    expect(parseQueryPayload("authority-structure", { targets: [linkTarget()] }).ok).toBe(false);
  });

  it("refuses unknown keys, an empty target list, a bad crop and a recommendation of another kind's outcome", () => {
    const problems = (raw: unknown) => {
      const parsed = parseQueryPayload("reading", raw);
      return parsed.ok ? [] : parsed.problems;
    };
    expect(problems({ targets: [descriptionTarget()], extra: 1 })).not.toEqual([]);
    expect(problems({ targets: [] })).not.toEqual([]);
    expect(problems({ targets: [descriptionTarget({ recordType: "volume" })] })).not.toEqual([]);
    expect(problems({ targets: [descriptionTarget()], evidence: { crops: [crop({ serviceVersion: 4 })] } })).not.toEqual([]);
    expect(problems({ targets: [descriptionTarget()], evidence: { crops: [crop({ region: { x: 0, y: 0, w: 0, h: 10 } })] } })).not.toEqual([]);
    expect(problems({ targets: [descriptionTarget()], evidence: { crops: [crop({ lines: { from: 9, to: 8 } })] } })).not.toEqual([]);
    expect(problems({ targets: [descriptionTarget()], evidence: { crops: [crop({ manifestUrl: "ftp://x" })] } })).not.toEqual([]);
    expect(problems({ targets: [descriptionTarget()], recommendation: { ruling: "join", note: "x" } })).not.toEqual([]);
    expect(problems({ targets: [descriptionTarget()], recommendation: { ruling: "omit" } })).not.toEqual([]);
  });

  it("takes a crop's frame and stored fields as optional, and requires the stored fields of a stored crop", () => {
    const stored = {
      level: 0,
      imageSize: { width: 3284, height: 4079 },
      tiles: [{ width: 512, height: 512, scaleFactors: [1, 2, 4] }],
    };
    expect(cropSchema.safeParse(crop({ frame: { width: 1642, height: 2040 } })).success).toBe(true);
    expect(cropSchema.safeParse(crop(stored)).success).toBe(true);
    expect(cropSchema.safeParse(crop({ frame: { width: 0, height: 2040 } })).success).toBe(false);
    expect(cropSchema.safeParse(crop({ level: 3 })).success).toBe(false);
    expect(storedCropSchema.safeParse(crop()).success).toBe(false);
    expect(storedCropSchema.safeParse(crop(stored)).success).toBe(true);
    expect(storedCropSchema.safeParse(crop({ ...stored, frameRegion: { x: 60, y: 420, w: 700, h: 48 }, frame: { width: 1642, height: 2040 } })).success)
      .toBe(true);
    expect(storedCropSchema.safeParse(crop({ ...stored, tiles: [{ width: 512, height: 512, scaleFactors: [] }] })).success).toBe(false);
    expect(storedCropSchema.safeParse(crop({ ...stored, imageSize: { width: 2 ** 60, height: 4079 } })).success).toBe(false);
    expect(storedCropSchema.safeParse(crop({ ...stored, region: { x: 0, y: 0, w: 1_000_001, h: 10 } })).success).toBe(false);
    expect(storedCropSchema.safeParse(crop({ ...stored, tiles: [{ width: 512, height: 512, scaleFactors: [8192] }] })).success).toBe(false);
  });

  it("takes a name-form query across records and refuses a target listed twice", () => {
    expect(parseQueryPayload("name-form", {
      targets: [descriptionTarget({ passage: "Ejemplana" }), descriptionTarget({ id: "d-2", field: "title", passage: "Exemplana" })],
    }).ok).toBe(true);
    expect(parseQueryPayload("name-form", { targets: [descriptionTarget(), descriptionTarget()] }).ok).toBe(false);
  });

  it("takes people and places in an authority-structure query, never descriptions", () => {
    expect(parseQueryPayload("authority-structure", { targets: [entityTarget(), entityTarget({ id: "e-2" })] }).ok).toBe(true);
    expect(parseQueryPayload("authority-structure", { targets: [descriptionTarget()] }).ok).toBe(false);
  });
});

describe("query rulings", () => {
  const reading = payload("reading", { targets: [descriptionTarget()] });
  const dated = payload("reading", {
    targets: [
      descriptionTarget({ field: "date_expression", passage: undefined, currentValue: "1578" }),
      descriptionTarget({ field: "date_start", passage: undefined, currentValue: "1578-01-01" }),
      descriptionTarget({ field: "date_end", passage: undefined, currentValue: "1578-12-31" }),
    ],
  });
  const rule = (p: QueryPayload, raw: unknown, kind: "reading" | "name-form" | "authority-structure" = "reading", group = false) => {
    const parsed = parseRulingPayload(kind, p, raw, { group });
    return parsed.ok ? [] : parsed.problems;
  };

  it("takes the four reading outcomes with what each needs", () => {
    expect(rule(reading, { outcome: "keep-uncertain", text: "Ejemplana [?]" })).toEqual([]);
    expect(rule(reading, { outcome: "omit", text: "" })).toEqual([]);
    expect(rule(reading, { outcome: "read-as", text: "Exemplana" })).toEqual([]);
    expect(rule(reading, { outcome: "not-settled", note: "date it by the legible acts" })).toEqual([]);
  });

  it("refuses a kept-uncertain text without the mark, a not-settled without its note, and an outcome of another kind", () => {
    expect(rule(reading, { outcome: "keep-uncertain", text: "Ejemplana" })).not.toEqual([]);
    expect(rule(reading, { outcome: "not-settled", note: " " })).not.toEqual([]);
    expect(rule(reading, { outcome: "not-settled" })).not.toEqual([]);
    expect(rule(reading, { outcome: "split", records: [] })).not.toEqual([]);
  });

  it("needs the date on a date query kept uncertain or read as something, and refuses one elsewhere", () => {
    const date = { dateStart: "1578-01-01", dateEnd: "1578-12-31", dateCertainty: "probable" };
    expect(rule(dated, { outcome: "read-as", text: "1578" })).not.toEqual([]);
    expect(rule(dated, { outcome: "read-as", text: "1578", date })).toEqual([]);
    expect(rule(dated, { outcome: "keep-uncertain", text: "1578 [?]", date })).toEqual([]);
    expect(rule(dated, { outcome: "not-settled", note: "date it by the acts" })).toEqual([]);
    expect(rule(reading, { outcome: "read-as", text: "Exemplana", date })).not.toEqual([]);
  });

  it("takes a ruling's date bounds only as dates of the calendar, the start not after the end", () => {
    const date = (dateStart: string | null, dateEnd: string | null) => ({
      outcome: "read-as", text: "1578", date: { dateStart, dateEnd, dateCertainty: "probable" },
    });
    // Years, months and days, Julian leap years before 1583, and open bounds.
    for (const [start, end] of [["1578", "1578"], ["1578-06", "1578-06"], ["1578-02-01", "1578"], ["1580-02-29", null], [null, "1600-02-29"],
      [null, null], ["1578", "1578-12-31"]] as const) {
      expect(rule(dated, date(start, end)), `${start}..${end}`).toEqual([]);
    }
    for (const [start, end] of [["1578-02-30", null], [null, "1578-13"], ["1700-02-29", null], ["15780", null], ["", null], ["1578-1-5", null],
      ["1579", "1578"], ["1578-07", "1578-06-30"], ["1578-12-31", "1578-12-30"]] as const) {
      expect(rule(dated, date(start, end)), `${start}..${end}`).not.toEqual([]);
    }
  });

  it("rules a name form for all targets or a subset of the query's own", () => {
    const names = payload("name-form", {
      targets: [descriptionTarget({ passage: "Ejemplana" }), descriptionTarget({ id: "d-2", field: "title", passage: "Exemplana" })],
    });
    const subset = [{ recordType: "description", id: "d-2", field: "title" }];
    expect(rule(names, { outcome: "name-form", form: "Ejemplana", variants: ["Exemplana"], appliesTo: "all" }, "name-form")).toEqual([]);
    expect(rule(names, { outcome: "name-form", form: "Ejemplana", variants: ["Exemplana"], appliesTo: subset }, "name-form")).toEqual([]);
    const foreign = [{ recordType: "description", id: "d-9", field: "title" }];
    expect(rule(names, { outcome: "name-form", form: "Ejemplana", variants: ["Exemplana"], appliesTo: foreign }, "name-form")).not.toEqual([]);
    expect(rule(names, { outcome: "name-form", form: "Ejemplana", variants: ["Exemplana"], appliesTo: [...subset, ...foreign] }, "name-form", true)).toEqual([]);
    expect(rule(names, { outcome: "name-form", form: "Ejemplana", variants: ["Exemplana"], appliesTo: foreign }, "name-form", true)).not.toEqual([]);
    expect(rule(names, { outcome: "name-form", form: "Ejemplana", variants: ["Ejemplana"], appliesTo: "all" }, "name-form")).not.toEqual([]);
    expect(rule(names, { outcome: "name-form", form: "Ejemplana", variants: [], appliesTo: "all" }, "name-form")).not.toEqual([]);
    const ruling = { outcome: "name-form", form: "Ejemplana", variants: ["Exemplana"], appliesTo: subset } as NameFormRuling;
    expect(nameFormTargets(names, ruling).map((t) => ("id" in t ? t.id : null))).toEqual(["d-2"]);
    expect(nameFormTargets(names, { ...ruling, appliesTo: "all" })).toHaveLength(2);
  });

  it("names a link in appliesTo by its codes and role", () => {
    const names = payload("name-form", { targets: [linkTarget(), linkTarget({ referenceCode: "zz-test-001-d002" })] });
    const link = { recordType: "entity-link", referenceCode: "zz-test-001-d002", entityCode: "zz-ne-0001", role: "plaintiff", field: "name_as_recorded" };
    const r = { outcome: "name-form", form: "Pedro de Ejemplana", variants: ["Pedro de Exemplana"], appliesTo: [link] };
    expect(rule(names, r, "name-form")).toEqual([]);
    expect(nameFormTargets(names, r as NameFormRuling).map((t) => t.referenceCode)).toEqual(["zz-test-001-d002"]);
    expect(rule(names, { ...r, appliesTo: [{ ...link, role: "defendant" }] }, "name-form")).not.toEqual([]);
  });

  it("rules an authority's structure: a split of one record, a join of two or more, or keep", () => {
    const structure = payload("authority-structure", { targets: [entityTarget(), entityTarget({ id: "e-2", referenceCode: "zz-ne-0002" })] });
    const rec = (id: string) => ({ recordType: "entity", id, referenceCode: `zz-ne-000${id.slice(-1)}` });
    const sides = [{ label: "the encomendero", evidence: "acts of 1570" }, { label: "his son", evidence: "acts of 1601" }];
    expect(rule(structure, { outcome: "split", records: [rec("e-1")], sides }, "authority-structure")).toEqual([]);
    expect(rule(structure, { outcome: "split", records: [rec("e-1")], sides: sides.slice(0, 1) }, "authority-structure")).not.toEqual([]);
    expect(rule(structure, { outcome: "join", records: [rec("e-1"), rec("e-2")], sides }, "authority-structure")).toEqual([]);
    expect(rule(structure, { outcome: "join", records: [rec("e-1")] }, "authority-structure")).not.toEqual([]);
    expect(rule(structure, { outcome: "keep", records: [rec("e-1"), rec("e-2")] }, "authority-structure")).toEqual([]);
  });

  it("draws an authority-structure ruling's records, distinct, from the query's own targets", () => {
    const structure = payload("authority-structure", {
      targets: [entityTarget(), entityTarget({ id: "e-2", referenceCode: "zz-ne-0002" }), entityTarget({ field: "sort_name", currentValue: "Ejemplana, Pedro de" })],
    });
    const rec = (id: string, over: Record<string, unknown> = {}) => ({ recordType: "entity", id, referenceCode: `zz-ne-000${id.slice(-1)}`, ...over });
    const sides = [{ label: "one", evidence: "acts of 1570" }, { label: "two", evidence: "acts of 1601" }];
    // Not among the targets: another id, another code, another record type.
    expect(rule(structure, { outcome: "join", records: [rec("e-1"), rec("e-9")] }, "authority-structure")).not.toEqual([]);
    expect(rule(structure, { outcome: "join", records: [rec("e-1"), rec("e-2", { referenceCode: "zz-ne-0099" })] }, "authority-structure")).not.toEqual([]);
    expect(rule(structure, { outcome: "split", records: [rec("e-1", { recordType: "place" })], sides }, "authority-structure")).not.toEqual([]);
    expect(rule(structure, { outcome: "join", records: [rec("e-1"), rec("e-2")], sides }, "authority-structure")).toEqual([]);
    // Distinct.
    expect(rule(structure, { outcome: "join", records: [rec("e-1"), rec("e-1")] }, "authority-structure")).not.toEqual([]);
    // Keep names the query's records, all of them, each once.
    expect(rule(structure, { outcome: "keep", records: [rec("e-1")] }, "authority-structure")).not.toEqual([]);
    expect(rule(structure, { outcome: "keep", records: [rec("e-2"), rec("e-1")] }, "authority-structure")).toEqual([]);
    expect(rule(structure, { outcome: "split", records: [rec("e-2")], sides }, "authority-structure")).toEqual([]);
  });

  it("joins records of one type only, with the evidence for each record it joins", () => {
    const structure = payload("authority-structure", {
      targets: [entityTarget(), entityTarget({ id: "e-2", referenceCode: "zz-ne-0002" }),
        entityTarget({ recordType: "place", id: "p-1", referenceCode: "zz-nl-0001", field: "label", currentValue: "Ejemplana" })],
    });
    const e = (id: string) => ({ recordType: "entity", id, referenceCode: `zz-ne-000${id.slice(-1)}` });
    const place = { recordType: "place", id: "p-1", referenceCode: "zz-nl-0001" };
    const side = (label: string) => ({ label, evidence: `acts naming ${label}` });
    expect(rule(structure, { outcome: "join", records: [e("e-1"), e("e-2")], sides: [side("a"), side("b")] }, "authority-structure")).toEqual([]);
    // An entity and a place are never one record.
    expect(rule(structure, { outcome: "join", records: [e("e-1"), place], sides: [side("a"), side("b")] }, "authority-structure")).not.toEqual([]);
    // One evidence entry per joined record, none empty.
    expect(rule(structure, { outcome: "join", records: [e("e-1"), e("e-2")] }, "authority-structure")).not.toEqual([]);
    expect(rule(structure, { outcome: "join", records: [e("e-1"), e("e-2")], sides: [side("a")] }, "authority-structure")).not.toEqual([]);
    expect(rule(structure, { outcome: "join", records: [e("e-1"), e("e-2")], sides: [side("a"), { label: "b", evidence: " " }] }, "authority-structure"))
      .not.toEqual([]);
  });
});

describe("query areas", () => {
  it("puts descriptions in records and people and places in authorities", () => {
    expect(queryAreaOf("reading", [descriptionTarget()] as never)).toEqual({ ok: true, area: "records" });
    expect(queryAreaOf("reading", [entityTarget()] as never)).toEqual({ ok: true, area: "authorities" });
    expect(queryAreaOf("name-form", [entityTarget(), entityTarget({ recordType: "place", id: "p-1" })] as never)).toEqual({
      ok: true,
      area: "authorities",
    });
    expect(queryAreaOf("authority-structure", [entityTarget()] as never)).toEqual({ ok: true, area: "authorities" });
  });

  it("refuses a name-form query that mixes descriptions with people or places", () => {
    const mixed = queryAreaOf("name-form", [descriptionTarget(), entityTarget()] as never);
    expect(mixed.ok).toBe(false);
  });

  it("puts a description's link to a person in authorities, and refuses it beside a description's own fields", () => {
    expect(queryAreaOf("name-form", [linkTarget(), entityTarget()] as never)).toEqual({ ok: true, area: "authorities" });
    expect(queryAreaOf("reading", [linkTarget()] as never)).toEqual({ ok: true, area: "authorities" });
    expect(queryAreaOf("name-form", [linkTarget(), descriptionTarget()] as never).ok).toBe(false);
    expect(decisionAreaOf("name-form", JSON.stringify({ targets: [linkTarget()] }))).toBe("authorities");
  });

  it("refuses an authority-structure query on a description", () => {
    expect(queryAreaOf("authority-structure", [descriptionTarget()] as never).ok).toBe(false);
  });

  it("works out a stored decision's area from its kind and payload", () => {
    expect(decisionAreaOf("authority-proposal", "{}")).toBe("authorities");
    expect(decisionAreaOf("duplicate-pair", "{}")).toBe("authorities");
    expect(decisionAreaOf("reading", JSON.stringify({ targets: [descriptionTarget()] }))).toBe("records");
    expect(decisionAreaOf("name-form", JSON.stringify({ targets: [entityTarget()] }))).toBe("authorities");
    expect(decisionAreaOf("reading", "not json")).toBeNull();
    expect(decisionAreaOf("name-form", JSON.stringify({ targets: [descriptionTarget(), entityTarget()] }))).toBeNull();
  });
});

// @version v0.10.0
