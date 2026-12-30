/**
 * The radius of uncertainty in kilometres
 *
 * This module deals with how a place's radius of uncertainty is typed
 * and shown. Fisqua stores it in metres (`places.uncertainty_m`, a REAL,
 * at most 500,000); people type and read it in kilometres.
 *
 *   - `parseRadiusKm` reads what a person typed, with a point or a comma
 *     as the decimal mark. The kilometres must be a positive number no
 *     larger than `MAX_RADIUS_KM`; the metres are the same digits with
 *     the decimal point moved three places, so 0.0004 km is 0.4 m and
 *     nothing is rounded. The answer is `empty` for a blank field,
 *     `invalid` for anything that is not such a number, and `ok` with
 *     the metres otherwise. A form shows `invalid` as a field error and
 *     keeps the stored radius; only `empty` removes it.
 *   - `parseRadiusMetres` reads a radius in metres as a form posts it:
 *     a plain decimal, positive and at most 500,000. Anything else,
 *     scientific notation and trailing text included, is `invalid`.
 *   - `parseDecimal` reads a coordinate as a form posts it: a plain
 *     decimal, with an optional sign; null for anything else, so a
 *     server never takes `12abc` as 12 or a mistyped value as a removal.
 *   - `plainDecimal` writes a number as a plain decimal string, signed,
 *     with scientific notation expanded digit for digit (never rounded);
 *     a form that posts a radius or a coordinate from a number writes it
 *     so, through `coordinateFormValues`, which posts a number that is
 *     not finite (`1e309` read by a number input) as `invalid`, so the
 *     server answers a field error and never takes it as a removal. The
 *     place editor posts from its inputs (`CoordinateInput`,
 *     `RadiusKmInput`).
 *   - `radiusKmInput` gives a stored radius as the input shows it, the
 *     metres with the decimal point moved back, so a radius typed and
 *     saved reads back as typed.
 *   - `radiusDisplay` gives a stored radius as every page shows it: under
 *     1 km, "within 1 km" (`radiusWithinOne`); under 10 km, one decimal,
 *     without a trailing ".0"; from 10 km, whole kilometres
 *     (`radiusValue` with `km`), in the reader's locale.
 *
 * @version v0.12.0
 */

/** The largest radius a place may have, in kilometres. */
export const MAX_RADIUS_KM = 500;

export type ParsedRadius = { kind: "empty" } | { kind: "invalid" } | { kind: "ok"; metres: number };

const DECIMAL = /^(\d*)(?:\.(\d*))?$/;

/** A plain decimal string with its point moved `places` to the right (negative: left). */
function shiftDecimal(text: string, places: number): string {
  const m = DECIMAL.exec(text);
  if (!m) return "NaN";
  let digits = (m[1] ?? "") + (m[2] ?? "");
  let point = (m[1] ?? "").length + places;
  if (point < 0) {
    digits = "0".repeat(-point) + digits;
    point = 0;
  }
  if (point > digits.length) digits = digits + "0".repeat(point - digits.length);
  const whole = digits.slice(0, point).replace(/^0+(?=\d)/, "") || "0";
  const fraction = digits.slice(point).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

/** Kilometres typed, read as metres (module header). */
export function parseRadiusKm(raw: string): ParsedRadius {
  const text = raw.trim().replace(",", ".");
  if (text === "") return { kind: "empty" };
  if (!DECIMAL.test(text) || !/\d/.test(text)) return { kind: "invalid" };
  const km = Number(text);
  if (!Number.isFinite(km) || km <= 0 || km > MAX_RADIUS_KM) return { kind: "invalid" };
  return { kind: "ok", metres: Number(shiftDecimal(text, 3)) };
}

/** A radius in metres as a form posts it (module header). */
export function parseRadiusMetres(raw: string): ParsedRadius {
  const text = raw.trim();
  if (text === "") return { kind: "empty" };
  if (!DECIMAL.test(text) || !/\d/.test(text)) return { kind: "invalid" };
  const metres = Number(text);
  if (!Number.isFinite(metres) || metres <= 0 || metres > MAX_RADIUS_KM * 1000) return { kind: "invalid" };
  return { kind: "ok", metres };
}

/** A coordinate as a form posts it; null when it is not a plain decimal (module header). */
export function parseDecimal(raw: string): number | null {
  const m = /^([-+]?)(\d*(?:\.\d*)?)$/.exec(raw.trim());
  if (!m || !/\d/.test(m[2])) return null;
  const n = Number(`${m[1]}${m[2]}`);
  return Number.isFinite(n) ? n : null;
}

/** A number as a plain decimal string, signed, scientific notation expanded (module header). */
export function plainDecimal(n: number): string {
  if (n < 0) return `-${plainDecimal(-n)}`;
  const text = String(n);
  const e = /^(\d+(?:\.\d+)?)e([-+]\d+)$/.exec(text);
  return e ? shiftDecimal(e[1], Number(e[2])) : text;
}

/** The coordinate fields a place form posts, each a plain decimal, blank, or `invalid` (module header). */
export function coordinateFormValues(latitude: number | null, longitude: number | null, radiusMetres: number | null): { latitude: string; longitude: string; uncertaintyM: string } {
  const v = (n: number | null) => (n == null ? "" : Number.isFinite(n) ? plainDecimal(n) : "invalid");
  return { latitude: v(latitude), longitude: v(longitude), uncertaintyM: v(radiusMetres) };
}

/** A stored radius in metres as the kilometre input shows it. */
export function radiusKmInput(metres: number | null | undefined): string {
  if (metres == null || !Number.isFinite(metres) || metres < 0) return "";
  return shiftDecimal(plainDecimal(metres), -3);
}

/** The key and value a page shows for a stored radius in metres. */
export function radiusDisplay(metres: number, locale: string): { key: "radiusWithinOne" } | { key: "radiusValue"; km: string } {
  const km = metres / 1000;
  if (km < 1) return { key: "radiusWithinOne" };
  const rounded = km < 10 ? Math.round(km * 10) / 10 : Math.round(km);
  return { key: "radiusValue", km: new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(rounded) };
}

// @version v0.12.0
