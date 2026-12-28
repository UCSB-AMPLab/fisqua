/**
 * Tests — the radius of uncertainty in kilometres
 *
 * This suite pins `app/lib/radius.ts`: kilometres typed become metres
 * (point or comma, shifted three places, never rounded; an empty field
 * is "empty"; unreadable, non-positive or over-500 input is "invalid"),
 * a stored radius goes back to the input as the kilometres typed, and the display reads "within 1 km" under 1 km, one
 * decimal without a trailing ".0" under 10 km, and whole kilometres
 * from 10 km, in English and Spanish. A posted radius in metres and a
 * posted coordinate are read as plain decimals only (`invalid` and
 * `12abc` are refused, never read as a removal or as 12), and a number
 * in scientific notation is written out digit for digit.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { parseDecimal, parseRadiusKm, parseRadiusMetres, plainDecimal, radiusDisplay, radiusKmInput } from "../../app/lib/radius";

describe("the radius in kilometres", () => {
  it("reads kilometres typed as metres without rounding, and refuses what is not a radius", () => {
    const ok = (metres: number) => ({ kind: "ok", metres });
    expect(parseRadiusKm("1.5")).toEqual(ok(1500));
    expect(parseRadiusKm("1,5")).toEqual(ok(1500));
    expect(parseRadiusKm("0.3")).toEqual(ok(300));
    expect(parseRadiusKm("120")).toEqual(ok(120_000));
    expect(parseRadiusKm("500")).toEqual(ok(500_000));
    expect(parseRadiusKm("0.0004")).toEqual(ok(0.4));
    expect(parseRadiusKm("0.0015")).toEqual(ok(1.5));
    expect(parseRadiusKm(".25")).toEqual(ok(250));
    for (const raw of ["", "  "]) expect(parseRadiusKm(raw)).toEqual({ kind: "empty" });
    for (const raw of ["abc", "0", "-1", "-2", "600", "500.0004", "1.2.3", "1e3", "Infinity"]) expect(parseRadiusKm(raw)).toEqual({ kind: "invalid" });
  });

  it("reads a posted radius in metres and a posted coordinate as plain decimals only", () => {
    expect(parseRadiusMetres("1500")).toEqual({ kind: "ok", metres: 1500 });
    expect(parseRadiusMetres("0.0001")).toEqual({ kind: "ok", metres: 0.0001 });
    expect(parseRadiusMetres("")).toEqual({ kind: "empty" });
    for (const raw of ["invalid", "12abc", "1e3", "0", "-5", "500001", "1.2.3", "Infinity"]) expect(parseRadiusMetres(raw)).toEqual({ kind: "invalid" });
    expect(parseDecimal("6.2442")).toBe(6.2442);
    expect(parseDecimal("-75.5812")).toBe(-75.5812);
    expect(parseDecimal(".5")).toBe(0.5);
    for (const raw of ["", "invalid", "12abc", "1e3", "-", "1.2.3", "0x10"]) expect(parseDecimal(raw)).toBeNull();
  });

  it("writes a number in scientific notation out digit for digit, never rounded", () => {
    expect(plainDecimal(1e-7)).toBe("0.0000001");
    expect(plainDecimal(1.25e-7)).toBe("0.000000125");
    expect(plainDecimal(1.234567891234e-9)).toBe("0.000000001234567891234");
    expect(plainDecimal(1500)).toBe("1500");
    expect(plainDecimal(1e21)).toBe("1000000000000000000000");
    expect(plainDecimal(-1e-7)).toBe("-0.0000001");
    expect(plainDecimal(-75.5812)).toBe("-75.5812");
    // A stored radius below a micrometre reads back exactly, where twelve decimals would round it.
    expect(radiusKmInput(1.234567891234e-9)).toBe("0.000000000001234567891234");
    expect(parseRadiusKm(radiusKmInput(1.25e-7))).toEqual({ kind: "ok", metres: 1.25e-7 });
  });

  it("gives a stored radius back as the kilometres typed", () => {
    expect(radiusKmInput(1500)).toBe("1.5");
    expect(radiusKmInput(2000)).toBe("2");
    expect(radiusKmInput(300)).toBe("0.3");
    expect(radiusKmInput(9950)).toBe("9.95");
    expect(radiusKmInput(0.4)).toBe("0.0004");
    expect(radiusKmInput(1.5)).toBe("0.0015");
    expect(radiusKmInput(null)).toBe("");
    for (const km of ["0.3", "1", "1.5", "2", "9.95", "10", "120", "0.0004", "0.0015", "499.9999"]) {
      const parsed = parseRadiusKm(km);
      expect(parsed.kind === "ok" ? radiusKmInput(parsed.metres) : null).toBe(km);
    }
  });

  it("shows a radius as within 1 km, one decimal under 10 km, and whole kilometres from 10 km", () => {
    const shown = (km: number, locale = "en") => radiusDisplay(km * 1000, locale);
    expect(shown(0.3)).toEqual({ key: "radiusWithinOne" });
    expect(shown(1)).toEqual({ key: "radiusValue", km: "1" });
    expect(shown(1.5)).toEqual({ key: "radiusValue", km: "1.5" });
    expect(shown(2.0)).toEqual({ key: "radiusValue", km: "2" });
    expect(shown(9.95)).toEqual({ key: "radiusValue", km: "10" });
    expect(shown(10)).toEqual({ key: "radiusValue", km: "10" });
    expect(shown(120)).toEqual({ key: "radiusValue", km: "120" });
    expect(shown(1.5, "es")).toEqual({ key: "radiusValue", km: "1,5" });
    expect(shown(12.4, "es")).toEqual({ key: "radiusValue", km: "12" });
  });
});

// @version v0.12.0
