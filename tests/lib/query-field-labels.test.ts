/**
 * Tests — the names of the fields a query may name
 *
 * This suite pins that every field a reading or name-form query may
 * name, on a description, a person, a place or a person's link to a
 * description, has a label key (`fieldLabelKey`) that resolves in the
 * English and Spanish bundles, so the raise-query window and the query
 * task page show the field's name and never a raw key.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import i18next from "i18next";
import resources from "../../app/locales";
import { DESCRIPTION_QUERY_FIELDS, ENTITY_QUERY_FIELDS, PLACE_QUERY_FIELDS, fieldLabelKey } from "../../app/lib/queries/targets.server";
import { ENTITY_LINK } from "../../app/lib/decisions/queries/schemas";

const targets = [
  ...DESCRIPTION_QUERY_FIELDS.map((field) => ({ recordType: "description" as const, field })),
  ...ENTITY_QUERY_FIELDS.map((field) => ({ recordType: "entity" as const, field })),
  ...PLACE_QUERY_FIELDS.map((field) => ({ recordType: "place" as const, field })),
  { recordType: ENTITY_LINK, field: "name_as_recorded" },
];

describe("query field labels", () => {
  for (const lng of ["en", "es"] as const) {
    it(`resolves every field's label in ${lng}`, async () => {
      const i18n = i18next.createInstance();
      await i18n.init({ resources, lng, fallbackLng: false, defaultNS: "queries", interpolation: { escapeValue: false } });
      const missing = targets.filter((t) => !i18n.exists(fieldLabelKey(t as any))).map((t) => `${t.recordType}.${t.field} → ${fieldLabelKey(t as any)}`);
      expect(missing).toEqual([]);
      expect(i18n.t(fieldLabelKey({ recordType: "description", field: "title" }))).toBe(lng === "en" ? "Title" : "Título");
    });
  }
});

// @version v0.12.0
