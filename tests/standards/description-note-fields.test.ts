/**
 * Tests — processing information, publication note and related materials
 *
 * This suite pins the three text statements a description carries
 * besides its allied-materials fields: `processingInfo`,
 * `publicationNote` and `relatedMaterials`. Each is a nullable text
 * column that every write, import and export path carries the way it
 * carries `locationOfCopies`:
 *
 *   - the description validators accept text and null for each;
 *   - each standard's profile declares each field in the standard's
 *     own area, under the standard's own label, never required;
 *   - an import binds a CSV column to each, through the canonical
 *     template and, for ISAD(G), through the AtoM starter;
 *   - the published JSON carries related materials, the publication
 *     note and the archivist's note under the keys the Zasqua data
 *     contract names, and the canonical CSV carries all three as
 *     columns.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import {
  descriptionSchema,
  updateDescriptionSchema,
} from "../../app/lib/validation/description";
import { ISADG_CONFIG } from "../../app/lib/standards/isadg";
import { DACS_CONFIG } from "../../app/lib/standards/dacs";
import { RAD_CONFIG } from "../../app/lib/standards/rad";
import type { StandardConfig, Standard } from "../../app/lib/standards/types";
import { allowedTargetFields } from "../../app/lib/import/target-fields";
import {
  generateCanonicalBindings,
  generateCanonicalHeaders,
} from "../../app/lib/import/canonical-template";
import { getStarterDefinition } from "../../app/lib/import/starters";
import { parseProfileBindings } from "../../app/lib/import/profile-schema";
import { parseCsv } from "../../app/lib/import/csv";
import { validate } from "../../app/lib/import/validate";
import { canonicalCsvHeaders } from "../../app/lib/export/canonical-csv.server";
import { formatDescription } from "../../app/lib/export/descriptions.server";
import en from "../../app/locales/en/descriptions";
import es from "../../app/locales/es/descriptions";

const COLUMNS = ["processingInfo", "publicationNote", "relatedMaterials"] as const;
const STANDARDS: Standard[] = ["isadg", "dacs", "rad"];

/** The label a standard shows for a column: its override, else the bare key. */
function label(bundle: any, column: string, standard: Standard): string {
  return bundle.fields[`${column}.${standard}`] ?? bundle.fields[column];
}

/** Where a column sits in a profile: section id, index in the section, and the field. */
function locate(config: StandardConfig, column: string) {
  for (const section of config.sections) {
    const index = section.fields.findIndex((f) => f.column === column);
    if (index >= 0) return { section: section.id, index, field: section.fields[index], fields: section.fields };
  }
  return undefined;
}

function baseRecord() {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    repositoryId: "00000000-0000-4000-8000-000000000002",
    descriptionLevel: "item" as const,
    referenceCode: "TEST-1",
    title: "Test title",
    createdAt: 1700000000,
    updatedAt: 1700000000,
  };
}

describe("validation", () => {
  for (const column of COLUMNS) {
    it(`accepts text, null and absence for ${column}`, () => {
      expect(descriptionSchema.safeParse({ ...baseRecord(), [column]: "Test text" }).success).toBe(true);
      expect(descriptionSchema.safeParse({ ...baseRecord(), [column]: null }).success).toBe(true);
      expect(descriptionSchema.safeParse(baseRecord()).success).toBe(true);
      expect(
        updateDescriptionSchema.safeParse({ id: baseRecord().id, [column]: null }).success,
      ).toBe(true);
      const parsed = descriptionSchema.parse({ ...baseRecord(), [column]: "Test text" });
      expect((parsed as Record<string, unknown>)[column]).toBe("Test text");
    });
  }
});

describe("standards profiles", () => {
  it("ISAD(G): related units and publication note in the allied area after copies, archivist's note in description control", () => {
    const related = locate(ISADG_CONFIG, "relatedMaterials");
    const publication = locate(ISADG_CONFIG, "publicationNote");
    const processing = locate(ISADG_CONFIG, "processingInfo");
    expect(related?.section).toBe("allied");
    expect(publication?.section).toBe("allied");
    expect(processing?.section).toBe("description_control");
    expect(related?.field.guidance).toBe("3.5.3");
    expect(publication?.field.guidance).toBe("3.5.4");
    expect(processing?.field.guidance).toBe("3.7.1");
    const allied = related!.fields.map((f) => f.column);
    expect(allied.indexOf("locationOfCopies")).toBeLessThan(allied.indexOf("relatedMaterials"));
    expect(allied.indexOf("relatedMaterials")).toBeLessThan(allied.indexOf("publicationNote"));
    expect(label(en, "relatedMaterials", "isadg")).toBe("Related units of description");
    expect(label(en, "publicationNote", "isadg")).toBe("Publication note");
    expect(label(en, "processingInfo", "isadg")).toBe("Archivist's note");
    expect(label(es, "relatedMaterials", "isadg")).toBe("Unidades de descripción relacionadas");
    expect(label(es, "publicationNote", "isadg")).toBe("Nota de publicaciones");
    expect(label(es, "processingInfo", "isadg")).toBe("Nota del archivista");
  });

  it("DACS: 6.3 and 6.4 in Related Materials after 6.2, 7.1.8 in Notes after 7.1.5", () => {
    const related = locate(DACS_CONFIG, "relatedMaterials");
    const publication = locate(DACS_CONFIG, "publicationNote");
    const processing = locate(DACS_CONFIG, "processingInfo");
    expect(related?.section).toBe("related_materials");
    expect(publication?.section).toBe("related_materials");
    expect(processing?.section).toBe("notes");
    expect(related?.field.guidance).toBe("6.3");
    expect(publication?.field.guidance).toBe("6.4");
    expect(processing?.field.guidance).toBe("7.1.8");
    const area = related!.fields.map((f) => f.column);
    expect(area.indexOf("locationOfCopies")).toBeLessThan(area.indexOf("relatedMaterials"));
    expect(area.indexOf("relatedMaterials")).toBeLessThan(area.indexOf("publicationNote"));
    const notes = processing!.fields.map((f) => f.column);
    expect(notes.indexOf("preferredCitation")).toBeLessThan(notes.indexOf("processingInfo"));
    expect(DACS_CONFIG.sections.map((s) => s.id)).not.toContain("description_control");
    expect(label(en, "relatedMaterials", "dacs")).toBe("Related archival materials");
    expect(label(en, "publicationNote", "dacs")).toBe("Publication note");
    expect(label(en, "processingInfo", "dacs")).toBe("Processing information");
    expect(label(es, "processingInfo", "dacs")).toBe("Información sobre el procesamiento");
  });

  it("RAD: related groups of records (1.8B20) in the notes area before the general note; the other two carry no RAD element", () => {
    const related = locate(RAD_CONFIG, "relatedMaterials");
    const publication = locate(RAD_CONFIG, "publicationNote");
    const processing = locate(RAD_CONFIG, "processingInfo");
    expect(related?.section).toBe("notes");
    expect(publication?.section).toBe("notes");
    expect(processing?.section).toBe("description_control");
    expect(related?.field.guidance).toBe("1.8B20");
    expect(publication?.field.guidance).toBeUndefined();
    expect(processing?.field.guidance).toBeUndefined();
    const notes = related!.fields.map((f) => f.column);
    expect(notes.indexOf("relatedMaterials")).toBeLessThan(notes.indexOf("notes"));
    expect(label(en, "relatedMaterials", "rad")).toBe("Related groups of records");
  });

  it("no standard requires any of the three at any level", () => {
    for (const config of [ISADG_CONFIG, DACS_CONFIG, RAD_CONFIG]) {
      for (const column of COLUMNS) {
        const found = locate(config, column);
        expect(found, `${config.standard} declares ${column}`).toBeDefined();
        expect(found!.field.requiredAt).toEqual([]);
        expect(found!.field.primitive).toBe("textarea");
      }
    }
  });
});

describe("import", () => {
  it("each column is a bind target and a canonical template header for every standard", () => {
    for (const standard of STANDARDS) {
      for (const column of COLUMNS) {
        expect(allowedTargetFields(standard)).toContain(column);
        expect(generateCanonicalHeaders(standard)).toContain(column);
      }
    }
  });

  it("a filled canonical template lands each value on the record", () => {
    for (const standard of STANDARDS) {
      const bindings = parseProfileBindings(generateCanonicalBindings(standard));
      if (!bindings.success) throw new Error("canonical bindings invalid");
      const headers = generateCanonicalHeaders(standard);
      const values: Record<string, string> = {
        referenceCode: "TEST-1",
        title: "Test title",
        descriptionLevel: "item",
        dateExpression: "1850",
        extent: "1 test unit",
        processingInfo: "Test processing",
        publicationNote: "Test publication",
        relatedMaterials: "Test related",
      };
      const csv = headers.join(",") + "\r\n" + headers.map((h) => values[h] ?? "").join(",") + "\r\n";
      const parsed = parseCsv(csv);
      const result = validate({
        standard,
        bindings: bindings.data,
        headers: parsed.headers,
        rows: parsed.rows,
        existingReferenceCodes: new Set(),
        updateExisting: false,
      });
      expect(result.verdicts[0].verdict, standard).toBe("create");
      const record = result.verdicts[0].record!;
      expect(record.processingInfo).toBe("Test processing");
      expect(record.publicationNote).toBe("Test publication");
      expect(record.relatedMaterials).toBe("Test related");
    }
  });

  it("the AtoM ISAD(G) starter binds its archivist's note, related units and publication note columns", () => {
    const bindings = getStarterDefinition("atom-isadg-csv")!.bindings;
    const targetOf = (source: string) => bindings.filter((b) => b.source === source).map((b) => b.target);
    expect(targetOf("archivistNote")).toEqual(["processingInfo"]);
    expect(targetOf("relatedUnitsOfDescription")).toEqual(["relatedMaterials"]);
    expect(targetOf("publicationNote")).toEqual(["publicationNote"]);
  });
});

describe("export", () => {
  function row(overrides: Record<string, unknown> = {}) {
    return {
      id: "d-1",
      parentId: null,
      childCount: 0,
      descriptionLevel: "item",
      referenceCode: "TEST-1",
      localIdentifier: null,
      title: "Test title",
      dateExpression: null,
      dateStart: null,
      dateCertainty: null,
      hasDigital: false,
      iiifManifestUrl: null,
      scopeContent: null,
      ocrText: null,
      extent: null,
      arrangement: null,
      accessConditions: null,
      reproductionConditions: null,
      language: null,
      locationOfOriginals: null,
      locationOfCopies: null,
      findingAids: null,
      relatedMaterials: null,
      publicationNote: null,
      processingInfo: null,
      notes: null,
      imprint: null,
      editionStatement: null,
      seriesStatement: null,
      uniformTitle: null,
      sectionTitle: null,
      pages: null,
      creatorDisplay: null,
      placeDisplay: null,
      ...overrides,
    };
  }

  it("the published JSON carries related materials and the archivist's note under the contract's keys", () => {
    const out = formatDescription(
      row({ relatedMaterials: "Test related", processingInfo: "Test processing" }),
      { code: "TEST", country: null },
      null,
      [],
    );
    expect(out.related_materials).toBe("Test related");
    expect(out.archivist_note).toBe("Test processing");
  });

  it("the published JSON writes an empty related materials as null and leaves out an empty archivist's note", () => {
    for (const processingInfo of [null, ""]) {
      const out = formatDescription(row({ processingInfo }), { code: "TEST", country: null }, null, []);
      expect(out.related_materials).toBeNull();
      expect("archivist_note" in out).toBe(false);
    }
  });

  it("the published JSON writes the publication note as stored, and null when empty", () => {
    expect(formatDescription(row({ publicationNote: "Test publication" }), { code: "TEST", country: null }, null, []).publication_note).toBe("Test publication");
    for (const publicationNote of [null, ""]) {
      expect(formatDescription(row({ publicationNote }), { code: "TEST", country: null }, null, []).publication_note).toBeNull();
    }
  });

  it("the published JSON writes a filled archivist's note as a string", () => {
    const out = formatDescription(row({ processingInfo: "Test processing" }), { code: "TEST", country: null }, null, []);
    expect(typeof out.archivist_note).toBe("string");
    expect(out.archivist_note).toBe("Test processing");
  });

  it("the canonical CSV carries all three columns for every standard", () => {
    for (const standard of STANDARDS) {
      const headers = canonicalCsvHeaders(standard, { descriptions: true, authorities: false });
      for (const column of COLUMNS) expect(headers).toContain(column);
    }
  });
});
