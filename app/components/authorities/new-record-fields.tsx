/**
 * The fields of a new record
 *
 * This component renders the part of a new-record form that says what
 * the record is (`authority-minimum.ts`): its type, when the form offers
 * more than one; the name as it should appear; for a person, surname,
 * given names and office or function; for a place, its type and where it
 * is (`PlaceLocationPicker`); and, when the form gives one, the sort
 * form. The proposal window and the page of a heading share it, beside
 * the cited description (`CitedDescriptionFields`).
 *
 * The fields post as `proposalFromForm` reads them. Errors are shown
 * under each field, from the keys the server returns without `record.`.
 *
 * @version v0.12.0
 */
import { useTranslation } from "react-i18next";
import { PLACE_TYPES } from "~/lib/validation/enums";
import { PlaceLocationPicker } from "./place-location-picker";

const input = "w-full rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo";
const label = "mb-1 block text-xs font-medium text-indigo";

export type NewRecordType = "person" | "family" | "corporate" | "place";

export function NewRecordFields({
  types,
  type,
  onType,
  initialName,
  initial,
  sortName,
  errors,
  maptilerKey,
}: {
  /** The types the form offers; one alone is not asked. */
  types: readonly NewRecordType[];
  type: string;
  onType: (type: string) => void;
  initialName: string;
  /** What the fields hold when the form is opened again on a record. */
  initial?: Record<string, unknown>;
  /** The sort form to start with; the field is shown only when it is given. */
  sortName?: string;
  errors?: Record<string, string[] | undefined>;
  maptilerKey: string | null;
}) {
  const { t } = useTranslation(["proposals", "places"]);
  const text = (k: string) => (typeof initial?.[k] === "string" ? (initial[k] as string) : "");
  const missing = (key: string) => errors?.[key]?.[0] && <p className="mt-1 text-xs text-madder">{t("required")}</p>;
  const star = <span className="text-madder"> *</span>;
  return (
    <>
      <input type="hidden" name="recordType" value={type} />
      {types.length > 1 && (
        <div>
          <label htmlFor="proposal-type" className={label}>
            {t("type")}
          </label>
          <select id="proposal-type" value={type} onChange={(e) => onType(e.target.value)} className={input}>
            {types.map((k) => (
              <option key={k} value={k}>
                {t(k === "corporate" ? "body" : k)}
              </option>
            ))}
          </select>
        </div>
      )}

      <div>
        <label htmlFor="proposal-name" className={label}>
          {t("name")}
          {star}
        </label>
        <input id="proposal-name" name="name" defaultValue={text("name") || initialName} aria-required="true" className={`${input} font-serif`} />
        {missing("name")}
      </div>

      {type === "person" && (
        <div className="grid grid-cols-2 gap-4">
          <div>
            <label htmlFor="proposal-surname" className={label}>
              {t("surname")}
              {star}
            </label>
            <input id="proposal-surname" name="surname" defaultValue={text("surname")} className={input} />
            {missing("surname")}
          </div>
          <div>
            <label htmlFor="proposal-given" className={label}>
              {t("givenName")}
              {star}
            </label>
            <input id="proposal-given" name="givenName" defaultValue={text("givenName")} className={input} />
            {missing("givenName")}
          </div>
          <div className="col-span-2">
            <label htmlFor="proposal-office" className={label}>
              {t("office")}
              {star}
            </label>
            <input id="proposal-office" name="office" defaultValue={text("office")} className={input} />
            <p className="mt-1 text-xs text-stone-500">{t("officeHint")}</p>
            {missing("office")}
          </div>
        </div>
      )}

      {sortName !== undefined && type !== "place" && (
        <div>
          <label htmlFor="proposal-sort-name" className={label}>
            {t("sortName")}
          </label>
          <input id="proposal-sort-name" name="sortName" defaultValue={text("sortName") || sortName} className={input} />
        </div>
      )}

      {type === "place" && (
        <>
          <div>
            <label htmlFor="proposal-place-type" className={label}>
              {t("placeType")}
              {star}
            </label>
            <select id="proposal-place-type" name="placeType" defaultValue={text("placeType")} className={input}>
              <option value="" />
              {PLACE_TYPES.map((p) => (
                <option key={p} value={p}>
                  {t(`places:${p}`)}
                </option>
              ))}
            </select>
            {missing("placeType")}
          </div>
          <PlaceLocationPicker maptilerKey={maptilerKey} errors={errors as Record<string, string[]> | undefined} initial={initial} />
        </>
      )}
    </>
  );
}

// @version v0.12.0
