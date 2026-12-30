/**
 * The place map picker's centre pin and radius
 *
 * This module deals with the parts of the place map picker that need no
 * map library: in the centre-pin mode of `CoordinateMapEditor`
 * (`./place-maps.tsx`), a pin is fixed at the middle of the map and the
 * point is wherever the map's centre is when it stops moving
 * (`bindCentrePin`), so dragging the map, a search pick and a typed
 * coordinate (`moveCentreTo`) all set the point the same way.
 *
 * The uncertainty of a place is a radius in metres, drawn on the map as
 * a circle around the point (`circlePolygon`, a GeoJSON polygon on the
 * sphere's mean radius). A radius set makes an unset or "exact"
 * precision "approximate" (`precisionAfterRadius`), and choosing
 * "exact" clears the radius (`radiusAfterPrecision`); "approximate",
 * "centroid" and "uncertain" keep it.
 *
 * Pure: no D1, no clock, no DOM.
 *
 * @version v0.12.0
 */

/** The map calls the centre pin needs, as MapLibre's map has them. */
export interface CentreMap {
  getCenter(): { lat: number; lng: number };
  on(type: "moveend", listener: () => void): unknown;
  off(type: "moveend", listener: () => void): unknown;
  jumpTo(opts: { center: [number, number] }): unknown;
}

const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

/** Calls `onChange` with the centre, rounded to six places, each time the map stops moving; returns the unbinding. */
export function bindCentrePin(map: CentreMap, onChange: (lat: number, lng: number) => void): () => void {
  const listener = () => {
    const c = map.getCenter();
    onChange(round6(c.lat), round6(c.lng));
  };
  map.on("moveend", listener);
  return () => {
    map.off("moveend", listener);
  };
}

/** Moves the map's centre to the point, unless it is there already. */
export function moveCentreTo(map: CentreMap, lat: number, lng: number): void {
  const c = map.getCenter();
  if (round6(c.lat) === round6(lat) && round6(c.lng) === round6(lng)) return;
  map.jumpTo({ center: [lng, lat] });
}

const EARTH_RADIUS_M = 6_371_008.8;

/** A closed circle of `metres` around the point, as a GeoJSON polygon of `steps` sides. */
export function circlePolygon(lat: number, lng: number, metres: number, steps = 64) {
  const d = metres / EARTH_RADIUS_M;
  const φ1 = (lat * Math.PI) / 180;
  const λ1 = (lng * Math.PI) / 180;
  const ring: Array<[number, number]> = [];
  for (let i = 0; i < steps; i += 1) {
    const θ = (2 * Math.PI * i) / steps;
    const φ2 = Math.asin(Math.sin(φ1) * Math.cos(d) + Math.cos(φ1) * Math.sin(d) * Math.cos(θ));
    const λ2 = λ1 + Math.atan2(Math.sin(θ) * Math.sin(d) * Math.cos(φ1), Math.cos(d) - Math.sin(φ1) * Math.sin(φ2));
    ring.push([(λ2 * 180) / Math.PI, (φ2 * 180) / Math.PI]);
  }
  ring.push(ring[0]);
  return { type: "Feature" as const, properties: {}, geometry: { type: "Polygon" as const, coordinates: [ring] } };
}

/** The precision once a radius is set: an unset or exact one becomes approximate. */
export function precisionAfterRadius(radius: number | null, precision: string | null): string | null {
  if (radius == null) return precision;
  return !precision || precision === "exact" ? "approximate" : precision;
}

/** The radius once a precision is chosen: exact has none. */
export function radiusAfterPrecision(precision: string | null, radius: number | null): number | null {
  return precision === "exact" ? null : radius;
}

// @version v0.12.0
