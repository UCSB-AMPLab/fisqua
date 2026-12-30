/**
 * Place location picker
 *
 * This component renders where a new place is, for the new-place form
 * and the record proposal window: a search bar, a map with a pin fixed
 * at its centre (`CoordinateMapEditor` in centre mode), the latitude and
 * longitude typed, the precision, and the radius of uncertainty, typed
 * in kilometres and posted in metres (`./radius-km-input.tsx`), drawn as
 * a circle on the map. Setting a radius makes an unset
 * or exact precision approximate, and choosing exact clears the radius
 * (`../admin/map-centre.ts`). By exception, "Coordinates not known"
 * hides the map and asks where the place is, in words.
 *
 * Without a map key the map is left out and the coordinates are typed.
 * The values post as `latitude`, `longitude`, `coordinatePrecision`,
 * `uncertaintyM`, `coordinatesUnknown` and `locationText`.
 *
 * @version v0.12.0
 */

import { useState } from "react";
import { RadiusKmInput } from "./radius-km-input";
import { useTranslation } from "react-i18next";
import { CoordinateMapEditor } from "~/components/admin/place-maps";
import { GeocodeSearch } from "~/components/admin/geocode-search";
import { precisionAfterRadius, radiusAfterPrecision } from "~/components/admin/map-centre";
import { COORDINATE_PRECISIONS } from "~/lib/validation/enums";
import { coordinateFormValues } from "~/lib/radius";

export function PlaceLocationPicker({
  maptilerKey,
  errors,
  initial,
}: {
  maptilerKey: string | null;
  errors?: Record<string, string[] | undefined>;
  /** Where a proposal sent back put the place, to correct it. */
  initial?: Record<string, unknown>;
}) {
  const { t } = useTranslation(["proposals", "places"]);
  const n = (v: unknown) => (typeof v === "number" ? v : null);
  const [lat, setLat] = useState<number | null>(n(initial?.latitude));
  const [lng, setLng] = useState<number | null>(n(initial?.longitude));
  const [precision, setPrecision] = useState<string | null>(typeof initial?.precision === "string" ? initial.precision : null);
  const [radius, setRadius] = useState<number | null>(n(initial?.uncertaintyM));
  const [unknown, setUnknown] = useState(initial?.coordinatesUnknown === true);
  const [flyTo, setFlyTo] = useState<{ lat: number; lng: number; token: number } | null>(null);
  const err = (key: string) => errors?.[key]?.[0];
  const input = "w-full rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo";
  const setPoint = (a: number, b: number) => {
    setLat(a);
    setLng(b);
    setPrecision((p) => p ?? "approximate");
  };
  const num = (v: string) => (v.trim() === "" || isNaN(Number(v)) ? null : Number(v));

  const posted = coordinateFormValues(lat, lng, radius);
  return (
    <div className="space-y-4">
      <input type="hidden" name="latitude" value={unknown ? "" : posted.latitude} />
      <input type="hidden" name="longitude" value={unknown ? "" : posted.longitude} />
      <input type="hidden" name="coordinatePrecision" value={unknown ? "" : (precision ?? "")} />
      <input type="hidden" name="uncertaintyM" value={unknown ? "" : posted.uncertaintyM} />
      <input type="hidden" name="coordinatesUnknown" value={unknown ? "1" : ""} />

      {!unknown && (
        <>
          {maptilerKey && (
            <>
              <GeocodeSearch
                maptilerKey={maptilerKey}
                onPick={(r) => setFlyTo((prev) => ({ lat: r.lat, lng: r.lng, token: (prev?.token ?? 0) + 1 }))}
                t={(k, o) => t(`places:${k}`, o)}
              />
              <CoordinateMapEditor mode="centre" lat={lat} lng={lng} radiusM={radius} onChange={setPoint} maptilerKey={maptilerKey} flyTo={flyTo} t={(k, o) => t(k, o)} />
            </>
          )}
          <div className="grid grid-cols-2 gap-4">
            <label className="block text-xs font-medium text-indigo">
              {t("places:field.latitude")}
              <input type="number" step="any" value={lat ?? ""} onChange={(e) => setLat(num(e.target.value))} className={`${input} mt-1 font-mono`} />
              {err("latitude") && <span className="mt-1 block text-xs text-madder">{t("required")}</span>}
            </label>
            <label className="block text-xs font-medium text-indigo">
              {t("places:field.longitude")}
              <input type="number" step="any" value={lng ?? ""} onChange={(e) => setLng(num(e.target.value))} className={`${input} mt-1 font-mono`} />
              {err("longitude") && <span className="mt-1 block text-xs text-madder">{t("required")}</span>}
            </label>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <label className="block text-xs font-medium text-indigo">
              {t("places:field.coordinatePrecision")}
              <select
                value={precision ?? ""}
                onChange={(e) => {
                  const p = e.target.value || null;
                  setPrecision(p);
                  setRadius((r) => radiusAfterPrecision(p, r));
                }}
                className={`${input} mt-1`}
              >
                <option value="" />
                {COORDINATE_PRECISIONS.map((p) => (
                  <option key={p} value={p}>
                    {t(`places:precision${p[0].toUpperCase()}${p.slice(1)}`)}
                  </option>
                ))}
              </select>
              {err("precision") && <span className="mt-1 block text-xs text-madder">{t("required")}</span>}
            </label>
            <label className="block text-xs font-medium text-indigo">
              {t("radius")}
              <RadiusKmInput
                metres={radius}
                disabled={precision === "exact"}
                onChange={(r) => {
                  setRadius(r);
                  setPrecision((p) => precisionAfterRadius(r, p));
                }}
                className={`${input} mt-1 font-mono disabled:bg-stone-50`}
              />
              {err("uncertaintyM") && <span className="mt-1 block text-xs text-madder">{t("radiusExact")}</span>}
            </label>
          </div>
        </>
      )}

      <label className="flex items-center gap-2 text-sm text-stone-700">
        <input type="checkbox" checked={unknown} onChange={(e) => setUnknown(e.target.checked)} className="accent-indigo" />
        {t("coordinatesUnknown")}
      </label>
      {unknown && (
        <label className="block text-xs font-medium text-indigo">
          {t("locationText")}
          <textarea name="locationText" rows={2} defaultValue={typeof initial?.locationText === "string" ? initial.locationText : ""} className={`${input} mt-1`} />
          <span className="mt-1 block text-xs font-normal text-stone-500">{t("locationTextHint")}</span>
          {err("locationText") && <span className="mt-1 block text-xs text-madder">{t("required")}</span>}
        </label>
      )}
    </div>
  );
}

// @version v0.12.0
