/**
 * Tests — the author columns stay out of the published authority files
 *
 * This suite pins that `created_by` and `updated_by` on entities and
 * places (migration 0137) never reach what Zasqua publishes. Zasqua
 * reads `entities.json` and `places.json`, shaped by `formatEntity` and
 * `formatPlace`, and the canonical CSV's authority blocks, whose
 * columns are `ENTITY_COLUMNS` and `PLACE_COLUMNS`. The columns name
 * the people who catalogue, which is internal to the workspace. The
 * formatters are given rows that carry both stamps, so a formatter that
 * spreads the row it reads would fail here.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect } from "vitest";
import { formatEntity } from "../../app/lib/export/entities.server";
import { formatPlace } from "../../app/lib/export/places.server";
import { ENTITY_COLUMNS, PLACE_COLUMNS } from "../../app/lib/export/canonical-csv.server";

const AUTHOR = /created_?by|updated_?by/i;

const entityRow = {
  id: "ent-001",
  entityCode: "ne-000001",
  displayName: "Juan de la Cruz",
  sortName: "Cruz, Juan de la",
  surname: "Cruz",
  givenName: "Juan",
  entityType: "person",
  honorific: null,
  primaryFunction: null,
  nameVariants: "[]",
  datesOfExistence: null,
  dateStart: null,
  dateEnd: null,
  history: null,
  functions: null,
  dbeId: null,
  sources: null,
  mergedInto: null,
  wikidataId: null,
  viafId: null,
  createdAt: 1700000000,
  updatedAt: 1700000000,
};

const placeRow = {
  id: "place-001",
  placeCode: "nl-000001",
  label: "Honda",
  displayName: "Honda",
  placeType: "city",
  nameVariants: "[]",
  parentId: null,
  latitude: null,
  longitude: null,
  coordinatePrecision: null,
  fclass: null,
  mergedInto: null,
  tgnId: null,
  hgisId: null,
  whgId: null,
  createdAt: 1700000000,
  updatedAt: 1700000000,
};

describe("author columns in the published files", () => {
  it("formatEntity, formatPlace and the canonical CSV columns carry no author column", () => {
    const e = formatEntity({ ...entityRow, createdBy: "u-1", updatedBy: "u-1" } as any);
    const p = formatPlace({ ...placeRow, createdBy: "u-1", updatedBy: "u-1" } as any);
    for (const out of [e, p]) expect(Object.keys(out).filter((k) => AUTHOR.test(k))).toEqual([]);
    for (const out of [e, p]) expect(Object.values(out)).not.toContain("u-1");
    expect([...ENTITY_COLUMNS, ...PLACE_COLUMNS].filter((c) => AUTHOR.test(c))).toEqual([]);
  });
});

// @version v0.10.0
