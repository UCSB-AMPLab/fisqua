/**
 * Tests — a place's radius of uncertainty and written location in the export
 *
 * Pins that the two place fields of migration 0153 reach the export:
 * `formatPlace` writes `uncertainty_m` and `location_text` into
 * `places.json` (null when a place has none), and the canonical CSV's
 * and the JSON export's place block carry `placeUncertaintyM` and
 * `placeLocationText` beside the coordinate precision.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { formatPlace } from "../../app/lib/export/places.server";
import { PLACE_COLUMNS } from "../../app/lib/export/canonical-csv.server";

const row = {
  id: "pl-1",
  placeCode: "nl-000001",
  label: "Honda",
  displayName: "Honda",
  placeType: "town",
  fclass: null,
  nameVariants: "[]",
  latitude: 5.2,
  longitude: -74.73,
  coordinatePrecision: "approximate",
  tgnId: null,
  hgisId: null,
  whgId: null,
};

describe("a place's uncertainty and written location in the export", () => {
  it("writes the radius and the written location into places.json", () => {
    expect(formatPlace({ ...row, uncertaintyM: 2500, locationText: null })).toMatchObject({ uncertainty_m: 2500, location_text: null, coordinate_precision: "approximate" });
    expect(formatPlace({ ...row, latitude: null, longitude: null, coordinatePrecision: null, uncertaintyM: null, locationText: "On the old road to Marinilla" })).toMatchObject({
      uncertainty_m: null,
      location_text: "On the old road to Marinilla",
    });
    expect(formatPlace(row)).toMatchObject({ uncertainty_m: null, location_text: null });
  });

  it("carries both in the canonical CSV and JSON place block, after the precision", () => {
    const i = PLACE_COLUMNS.indexOf("placeCoordinatePrecision");
    expect(PLACE_COLUMNS.slice(i, i + 3)).toEqual(["placeCoordinatePrecision", "placeUncertaintyM", "placeLocationText"]);
  });
});

// @version v0.12.0
