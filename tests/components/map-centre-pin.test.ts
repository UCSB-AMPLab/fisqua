/**
 * Tests — the map picker's centre pin and radius
 *
 * Pins the pure parts of the centre-pin mode of the place map picker
 * (`app/components/admin/map-centre.ts`), against a stub map with no
 * WebGL, in the pure-contract pattern of the map readiness suite:
 *
 *   - the point is the map's centre, read when the map stops moving, so
 *     a search pick or a typed coordinate that moves the map sets it;
 *   - a typed coordinate or a search pick moves the centre;
 *   - a radius is drawn as a closed circle of the radius in metres
 *     around the point; setting one makes an unset or exact precision
 *     approximate, and choosing exact clears it.
 *
 * @version v0.12.0
 */
import { describe, it, expect } from "vitest";
import { bindCentrePin, circlePolygon, moveCentreTo, precisionAfterRadius, radiusAfterPrecision } from "../../app/components/admin/map-centre";

function stubMap(center = { lat: 6.15, lng: -75.37 }) {
  const handlers: Record<string, Array<() => void>> = {};
  const map = {
    center,
    jumps: [] as Array<{ center: [number, number] }>,
    getCenter: () => map.center,
    on: (type: string, h: () => void) => {
      (handlers[type] ??= []).push(h);
    },
    off: (type: string, h: () => void) => {
      handlers[type] = (handlers[type] ?? []).filter((x) => x !== h);
    },
    jumpTo: (opts: { center: [number, number] }) => {
      map.jumps.push(opts);
      map.center = { lng: opts.center[0], lat: opts.center[1] };
      for (const h of handlers.moveend ?? []) h();
    },
    fire: (type: string) => {
      for (const h of handlers[type] ?? []) h();
    },
  };
  return map;
}

describe("the centre pin", () => {
  it("sets the point from the centre when the map stops moving, rounded to six places", () => {
    const map = stubMap();
    const points: Array<[number, number]> = [];
    const unbind = bindCentrePin(map, (lat, lng) => points.push([lat, lng]));
    map.center = { lat: 6.1234567891, lng: -75.9876543219 };
    map.fire("moveend");
    expect(points).toEqual([[6.123457, -75.987654]]);
    unbind();
    map.fire("moveend");
    expect(points).toHaveLength(1);
  });

  it("moves the centre to a search pick or a typed coordinate, which then sets the point", () => {
    const map = stubMap();
    const points: Array<[number, number]> = [];
    bindCentrePin(map, (lat, lng) => points.push([lat, lng]));
    moveCentreTo(map, 5.2, -74.73);
    expect(map.jumps).toEqual([{ center: [-74.73, 5.2] }]);
    expect(points).toEqual([[5.2, -74.73]]);
    // A coordinate already at the centre does not move the map again.
    moveCentreTo(map, 5.2, -74.73);
    expect(map.jumps).toHaveLength(1);
  });
});

describe("the radius", () => {
  it("draws a closed circle of the radius in metres around the point", () => {
    const f = circlePolygon(0, 0, 1000, 32);
    const ring = f.geometry.coordinates[0];
    expect(ring).toHaveLength(33);
    expect(ring[0]).toEqual(ring[32]);
    // 1000 m north of the equator is about 0.009 degrees of latitude.
    const maxLat = Math.max(...ring.map((p) => p[1]));
    expect(maxLat).toBeCloseTo(0.008993, 5);
  });

  it("makes an unset or exact precision approximate when a radius is set, and exact clears the radius", () => {
    expect(precisionAfterRadius(2000, null)).toBe("approximate");
    expect(precisionAfterRadius(2000, "exact")).toBe("approximate");
    expect(precisionAfterRadius(2000, "uncertain")).toBe("uncertain");
    expect(precisionAfterRadius(null, "exact")).toBe("exact");
    expect(radiusAfterPrecision("exact", 2000)).toBeNull();
    expect(radiusAfterPrecision("approximate", 2000)).toBe(2000);
  });
});

// @version v0.12.0
