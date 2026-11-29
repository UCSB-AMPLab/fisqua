/**
 * EAD3 Builder Unit Tests
 *
 * This suite carries structural assertions on the string output of `buildEad3` plus the
 * `getEadProfile` registry's contract. These tests are deliberately
 * structural (string `toContain` / regex match) rather than full RNG
 * validation — the RNG validation suite lives at
 * `tests/export/ead/schema-validation.test.ts` and runs under the
 * Node pool because xmllint-wasm reads `node:fs`. The builder's
 * contract is that it produces structurally-shaped EAD3; the
 * validator's contract is that the output validates against the
 * official EAD3 RNG.
 *
 * The fixture (`tests/export/ead/fixtures.ts`) exercises:
 *   - Four description levels (fonds, series, file, item) so per-level
 *     emission is covered.
 *   - XML-special characters in title and scopeContent so the
 *     XML-escape mitigation runs on every test.
 *   - A null `dateExpression` row for null-safety.
 *   - Two `legacyIds` providers ("ca", "django") so the primary +
 *     secondary unitid emission scheme is exercised end-to-end.
 *
 * The description-notes block covers the three notes migration 0136
 * restored: the archivist's note as `<processinfo>`, related units of
 * description as `<relatedmaterial>` and the publication note as
 * `<bibliography>`, each at `<archdesc>` and at `<c>` level, through
 * both entry points. Administrative/biographical history is `<bioghist>`
 * under every profile, at `<archdesc>` and `<c>`.
 *
 * @version v0.10.0
 */

import { describe, it, expect } from "vitest";
import { buildEad3ForSet } from "../../../app/lib/export/ead/builder";
import { buildEad3 } from "../../../app/lib/export/ead/builder";
import { ISADG_EAD_PROFILE } from "../../../app/lib/export/ead/profiles/isadg";
import { DACS_EAD_PROFILE } from "../../../app/lib/export/ead/profiles/dacs";
import { RAD_EAD_PROFILE } from "../../../app/lib/export/ead/profiles/rad";
import { getEadProfile } from "../../../app/lib/export/ead/profiles/registry";
import { sampleFondsRows, sampleRepositoryById } from "./fixtures";

const CREATE_DATE = "2026-05-04T10:00:00Z";

describe("buildEad3 — common structural invariants", () => {
  it("emits XML declaration + <ead> root with EAD3 namespace", () => {
    const xml = buildEad3(sampleFondsRows, sampleRepositoryById, ISADG_EAD_PROFILE, CREATE_DATE);
    expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(xml).toContain('<ead xmlns="http://ead3.archivists.org/schema/"');
  });

  it("emits exactly one <archdesc>", () => {
    const xml = buildEad3(sampleFondsRows, sampleRepositoryById, ISADG_EAD_PROFILE, CREATE_DATE);
    const matches = xml.match(/<archdesc\b/g) ?? [];
    expect(matches.length).toBe(1);
  });

  it("places <did> as the first child of <archdesc> (universal EAD3 ordering)", () => {
    const xml = buildEad3(sampleFondsRows, sampleRepositoryById, ISADG_EAD_PROFILE, CREATE_DATE);
    // The first opening tag inside <archdesc ...> must be <did>.
    const archdescMatch = xml.match(/<archdesc[^>]*>\s*<([a-z]+)/);
    expect(archdescMatch?.[1]).toBe("did");
  });

  it("escapes XML-special chars in titles", () => {
    const xml = buildEad3(sampleFondsRows, sampleRepositoryById, ISADG_EAD_PROFILE, CREATE_DATE);
    expect(xml).toContain("&lt;colonial period&gt;");
    expect(xml).not.toContain("Rionegro <colonial period>");
  });

  it("escapes ampersands in scopeContent", () => {
    const xml = buildEad3(sampleFondsRows, sampleRepositoryById, ISADG_EAD_PROFILE, CREATE_DATE);
    expect(xml).toContain("Documentos administrativos &amp; judiciales");
    expect(xml).not.toContain("Documentos administrativos & judiciales");
  });

  it("emits primary <unitid> from referenceCode + secondary <unitid localtype='<provider>'> per legacyIds (Open Question 2)", () => {
    const xml = buildEad3(sampleFondsRows, sampleRepositoryById, ISADG_EAD_PROFILE, CREATE_DATE);
    // Primary unitid: no @localtype, value = referenceCode.
    expect(xml).toContain("<unitid>co-ahr-gob</unitid>");
    // Secondary unitids: @localtype = provider, value = legacy id
    // (stringified). EAD3 uses `localtype` (not EAD2002's `type`) —
    // The attribute name follows EAD3's RNG grammar.
    expect(xml).toContain('<unitid localtype="ca">12345</unitid>');
    expect(xml).toContain('<unitid localtype="django">gob_001</unitid>');
  });

  it("omits <unitdate> when dateExpression is null (Pitfall 4)", () => {
    const xml = buildEad3(sampleFondsRows, sampleRepositoryById, ISADG_EAD_PROFILE, CREATE_DATE);
    // No empty <unitdate></unitdate> or self-closing form should appear
    // for the file-level row whose dateExpression is null.
    expect(xml).not.toMatch(/<unitdate>\s*<\/unitdate>/);
    expect(xml).not.toContain("<unitdate/>");
    expect(xml).not.toContain("<unitdate />");
  });

  it("emits one <c> per non-fonds row with the row's level attribute", () => {
    const xml = buildEad3(sampleFondsRows, sampleRepositoryById, ISADG_EAD_PROFILE, CREATE_DATE);
    expect(xml).toContain('<c level="series"');
    expect(xml).toContain('<c level="file"');
    expect(xml).toContain('<c level="item"');
    // No <c level="fonds"> — the fonds row drives <archdesc>, not <c>.
    expect(xml).not.toContain('<c level="fonds"');
  });

  it("renders <repository> with the repo display name", () => {
    const xml = buildEad3(sampleFondsRows, sampleRepositoryById, ISADG_EAD_PROFILE, CREATE_DATE);
    expect(xml).toContain("Archivo Histórico de Rionegro");
  });

  it("balances <ead> open and close tags", () => {
    const xml = buildEad3(sampleFondsRows, sampleRepositoryById, ISADG_EAD_PROFILE, CREATE_DATE);
    expect((xml.match(/<ead\b/g) ?? []).length).toBe(1);
    expect((xml.match(/<\/ead>/g) ?? []).length).toBe(1);
  });

  it("returns empty string when fondsRows is empty", () => {
    const xml = buildEad3([], sampleRepositoryById, ISADG_EAD_PROFILE, CREATE_DATE);
    expect(xml).toBe("");
  });

  it("throws when no fonds-level row is present", () => {
    const noFondsRows = sampleFondsRows.filter((r) => r.descriptionLevel !== "fonds");
    expect(() =>
      buildEad3(noFondsRows, sampleRepositoryById, ISADG_EAD_PROFILE, CREATE_DATE),
    ).toThrow(/no root row/i);
  });
});

describe("buildEad3 — per-standard profile divergence", () => {
  it("DACS places <bioghist> under <archdesc> when adminBiogHistory is populated (context placement)", () => {
    const fondsWithBiog = sampleFondsRows.map((r, i) =>
      i === 0 ? { ...r, adminBiogHistory: "Biographical history of the Gobernación" } : r,
    );
    const xml = buildEad3(fondsWithBiog, sampleRepositoryById, DACS_EAD_PROFILE, CREATE_DATE);
    expect(xml).toContain("<bioghist>");
    expect(xml).toContain("Biographical history of the Gobernación");
    // DACS context placement: <bioghist> appears before <scopecontent> in
    // the universal EAD3 element order.
    const bioghistIdx = xml.indexOf("<bioghist>");
    const scopeIdx = xml.indexOf("<scopecontent>");
    expect(bioghistIdx).toBeGreaterThan(-1);
    expect(scopeIdx).toBeGreaterThan(bioghistIdx);
  });

  // ISAD(G) 3.2.2 puts administrative/biographical history in the
  // context area, as DACS and RAD do, so every profile writes <bioghist>.
  // These two tests replace ones that expected ISAD(G) to write it as
  // <notestmt> under <archdesc>, which the EAD3 RNG allows only inside
  // <control><filedesc>.
  for (const profile of [ISADG_EAD_PROFILE, DACS_EAD_PROFILE, RAD_EAD_PROFILE]) {
    it(`${profile.standard}: writes admin/biog history as <bioghist> at <archdesc> and <c>, never <notestmt>`, () => {
      const rows = sampleFondsRows.map((r, i) =>
        i <= 1 ? { ...r, adminBiogHistory: `Historia & <${i}>` } : r,
      );
      const xml = buildEad3(rows, sampleRepositoryById, profile, CREATE_DATE);
      expect(archdescOwn(xml)).toContain("    <bioghist>\n      <p>Historia &amp; &lt;0&gt;</p>\n    </bioghist>\n");
      const c = componentFor(xml, "co-ahr-gob-s1");
      expect(c).toContain("        <bioghist>\n          <p>Historia &amp; &lt;1&gt;</p>\n        </bioghist>\n");
      // <bioghist> follows <did> and precedes <scopecontent> in the <c>.
      expect(c.indexOf("<bioghist>")).toBeGreaterThan(c.indexOf("</did>"));
      expect(xml).not.toContain("<notestmt>");
    });
  }

  it("ISADG omits <bioghist> and <notestmt> when adminBiogHistory is null", () => {
    const xml = buildEad3(sampleFondsRows, sampleRepositoryById, ISADG_EAD_PROFILE, CREATE_DATE);
    expect(xml).not.toContain("<bioghist>");
    expect(xml).not.toContain("<notestmt>");
  });

  it("DACS includes <prefercite> when preferredCitation is populated", () => {
    const fondsWithCite = sampleFondsRows.map((r, i) =>
      i === 0 ? { ...r, preferredCitation: "Cite as: Gobernación de Rionegro, AHR." } : r,
    );
    const xml = buildEad3(fondsWithCite, sampleRepositoryById, DACS_EAD_PROFILE, CREATE_DATE);
    expect(xml).toContain("<prefercite>");
    expect(xml).toContain("Cite as: Gobernación de Rionegro");
  });

  it("ISADG omits <prefercite> even when preferredCitation is populated (not part of ISAD(G))", () => {
    const fondsWithCite = sampleFondsRows.map((r, i) =>
      i === 0 ? { ...r, preferredCitation: "Cite as: ..." } : r,
    );
    const xml = buildEad3(fondsWithCite, sampleRepositoryById, ISADG_EAD_PROFILE, CREATE_DATE);
    expect(xml).not.toContain("<prefercite>");
  });

  it("RAD includes <arrangement> when systemOfArrangement is populated", () => {
    const fondsWithArr = sampleFondsRows.map((r, i) =>
      i === 0 ? { ...r, systemOfArrangement: "Arranged chronologically by year" } : r,
    );
    const xml = buildEad3(fondsWithArr, sampleRepositoryById, RAD_EAD_PROFILE, CREATE_DATE);
    expect(xml).toContain("<arrangement>");
    expect(xml).toContain("Arranged chronologically by year");
  });

  it("DACS omits <arrangement> from systemOfArrangement (profile gates it OFF; standard arrangement column would handle it)", () => {
    const fondsWithArr = sampleFondsRows.map((r, i) =>
      i === 0 ? { ...r, systemOfArrangement: "DACS-only arrangement narrative" } : r,
    );
    const xml = buildEad3(fondsWithArr, sampleRepositoryById, DACS_EAD_PROFILE, CREATE_DATE);
    expect(xml).not.toContain("DACS-only arrangement narrative");
  });

  it("emits <acqinfo> for all three profiles when acquisitionInfo is populated", () => {
    const fondsWithAcq = sampleFondsRows.map((r, i) =>
      i === 0 ? { ...r, acquisitionInfo: "Donated by the Gobernación in 1950" } : r,
    );
    for (const profile of [ISADG_EAD_PROFILE, DACS_EAD_PROFILE, RAD_EAD_PROFILE]) {
      const xml = buildEad3(fondsWithAcq, sampleRepositoryById, profile, CREATE_DATE);
      expect(xml).toContain("<acqinfo>");
      expect(xml).toContain("Donated by the Gobernación in 1950");
    }
  });
});

// ---------------------------------------------------------------------------
// Description notes: <relatedmaterial>, <bibliography>, <processinfo>
// ---------------------------------------------------------------------------

const NOTES = {
  relatedMaterials: "Ver también AHR & <Notaría>",
  publicationNote: "Publicado en Revista & <Boletín>",
  processingInfo: "Descrito por el archivo & <equipo>",
};

const TWO_PARAGRAPHS = "Primer párrafo.\n\nSegundo párrafo.";

/** The sample rows with `notes` merged into the row at `index`. */
function rowsWithNotes(index: number, notes: Record<string, string | null>) {
  return sampleFondsRows.map((r, i) => (i === index ? { ...r, ...notes } : r));
}

/** The `<archdesc>` body up to `<dsc>`: its own children, not its components'. */
function archdescOwn(xml: string): string {
  const start = xml.indexOf("<archdesc");
  const dsc = xml.indexOf("<dsc>");
  return xml.slice(start, dsc === -1 ? xml.indexOf("</archdesc>") : dsc);
}

/** The first `<c>` block whose `<did>` carries `referenceCode`. */
function componentFor(xml: string, referenceCode: string): string {
  const at = xml.indexOf(`<unitid>${referenceCode}</unitid>`);
  const start = xml.lastIndexOf("<c ", at);
  const end = xml.indexOf("</c>", at);
  return xml.slice(start, end);
}

const ELEMENTS = [
  ["relatedMaterials", "relatedmaterial", "Ver también AHR &amp; &lt;Notaría&gt;"],
  ["publicationNote", "bibliography", "Publicado en Revista &amp; &lt;Boletín&gt;"],
  ["processingInfo", "processinfo", "Descrito por el archivo &amp; &lt;equipo&gt;"],
] as const;

describe("buildEad3 — description notes", () => {
  for (const profile of [ISADG_EAD_PROFILE, DACS_EAD_PROFILE, RAD_EAD_PROFILE]) {
    for (const [, element, escaped] of ELEMENTS) {
      it(`${profile.standard}: emits <${element}> at <archdesc> level, escaped, wrapped in <p>`, () => {
        const xml = buildEad3(rowsWithNotes(0, NOTES), sampleRepositoryById, profile, CREATE_DATE);
        const own = archdescOwn(xml);
        expect(own).toContain(`    <${element}>\n      <p>${escaped}</p>\n    </${element}>\n`);
        expect(xml).not.toContain("<Notaría>");
        // Not inside <did>.
        const did = own.slice(own.indexOf("<did>"), own.indexOf("</did>"));
        expect(did).not.toContain(`<${element}>`);
      });

      it(`${profile.standard}: emits <${element}> at <c> level, escaped, wrapped in <p>`, () => {
        const xml = buildEad3(rowsWithNotes(1, NOTES), sampleRepositoryById, profile, CREATE_DATE);
        expect(archdescOwn(xml)).not.toContain(`<${element}>`);
        const c = componentFor(xml, "co-ahr-gob-s1");
        expect(c).toContain(`        <${element}>\n          <p>${escaped}</p>\n        </${element}>\n`);
        const did = c.slice(c.indexOf("<did>"), c.indexOf("</did>"));
        expect(did).not.toContain(`<${element}>`);
      });
    }
  }

  it("keeps a two-paragraph note in one <p>, as every neighbouring note does", () => {
    const xml = buildEad3(
      rowsWithNotes(0, {
        relatedMaterials: TWO_PARAGRAPHS,
        publicationNote: TWO_PARAGRAPHS,
        processingInfo: TWO_PARAGRAPHS,
        scopeContent: TWO_PARAGRAPHS,
      }),
      sampleRepositoryById,
      ISADG_EAD_PROFILE,
      CREATE_DATE,
    );
    for (const element of ["scopecontent", "relatedmaterial", "bibliography", "processinfo"]) {
      expect(xml).toContain(`<${element}>\n      <p>${TWO_PARAGRAPHS}</p>\n    </${element}>`);
    }
  });

  it("emits no element for a null or empty note, at either level", () => {
    for (const value of [null, ""]) {
      const empty = { relatedMaterials: value, publicationNote: value, processingInfo: value };
      for (const index of [0, 1]) {
        const xml = buildEad3(rowsWithNotes(index, empty), sampleRepositoryById, DACS_EAD_PROFILE, CREATE_DATE);
        for (const [, element] of ELEMENTS) expect(xml).not.toContain(`<${element}`);
      }
    }
    // And the sample rows, which carry none of the three fields.
    const xml = buildEad3(sampleFondsRows, sampleRepositoryById, RAD_EAD_PROFILE, CREATE_DATE);
    for (const [, element] of ELEMENTS) expect(xml).not.toContain(`<${element}`);
  });

  it("orders the notes after <phystech> and before <dsc> in <archdesc>", () => {
    const xml = buildEad3(
      rowsWithNotes(0, {
        ...NOTES,
        acquisitionInfo: "Donación",
        physicalCharacteristics: "Papel",
        adminBiogHistory: "Historia",
      }),
      sampleRepositoryById,
      ISADG_EAD_PROFILE,
      CREATE_DATE,
    );
    const positions = ["</did>", "<bioghist>", "<scopecontent>", "<accessrestrict>", "<acqinfo>",
      "<phystech>", "<relatedmaterial>", "<bibliography>", "<processinfo>", "<dsc>"]
      .map((tag) => xml.indexOf(tag));
    expect(positions.every((p) => p > -1)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it("orders the notes after <scopecontent> in a <c>", () => {
    const xml = buildEad3(
      rowsWithNotes(1, { ...NOTES, scopeContent: "Alcance" }),
      sampleRepositoryById,
      DACS_EAD_PROFILE,
      CREATE_DATE,
    );
    const c = componentFor(xml, "co-ahr-gob-s1");
    const positions = ["</did>", "<scopecontent>", "<relatedmaterial>", "<bibliography>", "<processinfo>"]
      .map((tag) => c.indexOf(tag));
    expect(positions.every((p) => p > -1)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });
});

describe("buildEad3ForSet — description notes", () => {
  const SET_OPTIONS = { recordId: "export-1", scopeTitle: "Export", agencyName: "AHR" };

  it("emits the three notes at <archdesc> for a single root and in a nested <c>", () => {
    const rows = [
      { ...sampleFondsRows[0], ...NOTES },
      { ...sampleFondsRows[1], parentReferenceCode: "co-ahr-gob", ...NOTES },
    ];
    const xml = buildEad3ForSet(rows, sampleRepositoryById, RAD_EAD_PROFILE, CREATE_DATE, SET_OPTIONS);
    const own = archdescOwn(xml);
    const c = componentFor(xml, "co-ahr-gob-s1");
    for (const [, element, escaped] of ELEMENTS) {
      expect(own).toContain(`    <${element}>\n      <p>${escaped}</p>\n    </${element}>\n`);
      expect(c).toContain(`<${element}>\n          <p>${escaped}</p>\n        </${element}>\n`);
    }
  });

  it("emits the notes in each root <c> under the synthesised wrapper, and none when empty", () => {
    const rows = [
      { ...sampleFondsRows[0], ...NOTES },
      { ...sampleFondsRows[1], parentReferenceCode: null },
    ];
    const xml = buildEad3ForSet(rows, sampleRepositoryById, ISADG_EAD_PROFILE, CREATE_DATE, SET_OPTIONS);
    expect(archdescOwn(xml)).not.toContain("<processinfo>");
    const first = componentFor(xml, "co-ahr-gob");
    const second = componentFor(xml, "co-ahr-gob-s1");
    for (const [, element, escaped] of ELEMENTS) {
      expect(first).toContain(`<p>${escaped}</p>`);
      expect(first).toContain(`<${element}>`);
      expect(second).not.toContain(`<${element}>`);
    }
  });
});

describe("getEadProfile (registry)", () => {
  it("returns the right profile for known standards", () => {
    expect(getEadProfile("isadg").standard).toBe("isadg");
    expect(getEadProfile("dacs").standard).toBe("dacs");
    expect(getEadProfile("rad").standard).toBe("rad");
  });

  it("throws on unknown standard with the documented error shape", () => {
    expect(() => getEadProfile("xyz" as never)).toThrow(
      "Unknown descriptive standard: xyz",
    );
  });
});

/* @version v0.10.0 */
