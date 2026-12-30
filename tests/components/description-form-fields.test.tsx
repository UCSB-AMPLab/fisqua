/**
 * Tests — fields of the description form, rendered
 *
 * This suite renders `DescriptionForm` to static markup and pins:
 *
 *   - an empty genre list, however it is stored, is shown as every other
 *     empty field is, and edited as an empty input; a list with values
 *     is shown and edited as stored;
 *   - every standard's form has an input for the date's certainty;
 *   - no form has two inputs of one name, since the edit action reads
 *     one value per field;
 *   - a quoted guidance text ends with its full stop inside the closing
 *     mark in English and after it in Spanish.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import resources from "../../app/locales";
import { DescriptionForm } from "../../app/components/descriptions/description-form";
import { quote } from "../../app/components/descriptions/field-guidance";
import type { Standard } from "../../app/lib/standards/types";

async function render(standard: Standard, isEditing: boolean, columns: Record<string, unknown> = {}, lng = "en") {
  const i18n = i18next.createInstance();
  await i18n.init({ lng, resources: resources as any, interpolation: { escapeValue: false } });
  const description = { id: "d-1", descriptionLevel: "fonds", repositoryId: "r-1", childCount: 0, ...columns };
  const Stub = createRoutesStub([
    {
      path: "/",
      Component: () => (
        <DescriptionForm
          description={description}
          isEditing={isEditing}
          repositories={[{ id: "r-1", name: "Test repository" }]}
          allowedLevels={["fonds"]}
          standard={standard}
        />
      ),
    },
  ]);
  return renderToStaticMarkup(<I18nextProvider i18n={i18n}><Stub initialEntries={["/"]} /></I18nextProvider>);
}

const STANDARDS: Standard[] = ["isadg", "dacs", "rad"];
const shownGenre = (html: string) => html.match(/>Genre<\/span><p[^>]*>([^<]*)<\/p>/)?.[1];
const genreInput = (html: string) => html.match(/<input[^>]*name="genre"[^>]*>/)?.[0].match(/value="([^"]*)"/)?.[1];

describe("the genre list", () => {
  it.each(["[]", "[ ]", "", null])("is an empty field when it holds nothing (%j)", async (genre) => {
    expect(shownGenre(await render("isadg", false, { genre }))).toBe("—");
    expect(genreInput(await render("isadg", true, { genre }))).toBe("");
  });

  it("is shown and edited as stored when it holds values", async () => {
    const genre = '["actas","cartas"]';
    const escaped = genre.replaceAll('"', "&quot;");
    expect(shownGenre(await render("isadg", false, { genre }))).toBe(escaped);
    expect(genreInput(await render("isadg", true, { genre }))).toBe(escaped);
  });
});

describe("the edit form of every standard", () => {
  it.each(STANDARDS)("shows and edits the date's certainty (%s)", async (standard) => {
    const html = await render(standard, true, { dateCertainty: "approximate" });
    expect(html).toMatch(/<input[^>]*name="dateCertainty"[^>]*value="approximate"/);
  });

  it.each(STANDARDS)("has one input for each field (%s)", async (standard) => {
    const html = await render(standard, true);
    // The digital checkbox is posted with a hidden marker of its name.
    const names = [...html.matchAll(/<(?:input|textarea|select)[^>]*?\sname="([^"]+)"/g)].map((m) => m[1]).filter((n) => n !== "hasDigital");
    expect(names.length).toBeGreaterThan(20);
    expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
  });
});

describe("a quoted guidance text", () => {
  it("ends with the full stop where the language puts it", async () => {
    expect(quote("To name the unit.", "en")).toBe("“To name the unit.”");
    expect(quote("Denominar la unidad.", "es")).toBe("“Denominar la unidad”.");
    expect(quote("Denominar la unidad", "es-CO")).toBe("“Denominar la unidad”");
    expect(quote("Denominar...", "es")).toBe("“Denominar...”");
    expect(await render("isadg", false, {}, "es")).toContain("“Denominar la unidad de descripción”.");
    expect(await render("isadg", false, {}, "en")).toContain(".”");
  });
});

// @version v0.12.0
