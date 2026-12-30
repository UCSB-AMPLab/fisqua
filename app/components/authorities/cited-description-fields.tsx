/**
 * Cited description fields
 *
 * This component renders the part of a new-record form that names the
 * description the record is cited from: the description's reference
 * code (or, when the form is opened from a description, the description
 * itself, fixed), the name as written there, and the record's role in
 * it, chosen from the federation's approved roles. Every new person,
 * family, corporate body or place carries one (`authority-minimum.ts`).
 *
 * The fields post as `citedReference` (or `citedDescriptionId` when the
 * description is fixed, or `citedEntryId` when the form was opened from
 * an entry in the project description editor, `fixedIsEntry`),
 * `citedNameAsWritten` and `citedRole`. For a link to a record that
 * exists (`forLink`) the name may be left out, and so may a description
 * that is not fixed. `missing` is a description cited before that no
 * longer exists: the fields say so and post its id, which the server
 * refuses, until another code is written or `onRemove` is used. `kept` is
 * the id of the description an earlier answer cited, given while its code
 * is as it was: it is posted with the code, and the server takes the id,
 * so another description that has the code now is not cited in its place.
 * Errors are
 * shown under each field from the keys the server returns.
 *
 * @version v0.12.0
 */

import { useTranslation } from "react-i18next";
import type { RoleOption, RoleOptionGroup } from "~/lib/role-options";

export function CitedDescriptionFields({
  roleGroups,
  roleOptions,
  fixed,
  fixedIsEntry = false,
  errors,
  defaultNameAsWritten,
  defaultRole,
  defaultReference,
  forLink = false,
  missing = null,
  kept = null,
}: {
  /** The entity roles in groups, for a person, family or corporate body. */
  roleGroups?: RoleOptionGroup[];
  /** The place roles, for a place. */
  roleOptions?: RoleOption[];
  /** The description the form was opened from, fixed. */
  fixed?: { id: string; label: string } | null;
  /** Whether `fixed` is an entry (the project description editor), posted as `citedEntryId`. */
  fixedIsEntry?: boolean;
  errors?: Record<string, string[] | undefined>;
  defaultNameAsWritten?: string;
  defaultRole?: string;
  /** The reference code to start with, when the description is not fixed. */
  defaultReference?: string;
  /** The fields of a link to an existing record (module header). */
  forLink?: boolean;
  /** The description cited that no longer exists; `onRemove` when it can be left out (module header). */
  missing?: { id: string; onRemove?: () => void } | null;
  /** The id of the description cited before, while its code is unchanged (module header). */
  kept?: string | null;
}) {
  const { t } = useTranslation(["proposals", "headings"]);
  const err = (key: string) => errors?.[key]?.[0];
  const input = "w-full rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo";
  return (
    <fieldset className="space-y-4">
      <legend className="mb-1 text-xs font-medium text-indigo">{fixedIsEntry ? t("citedEntry") : t("cited")}</legend>
      {fixed ? (
        <div>
          <input type="hidden" name={fixedIsEntry ? "citedEntryId" : "citedDescriptionId"} value={fixed.id} />
          <p className="font-serif text-sm text-stone-700">{fixed.label}</p>
        </div>
      ) : (
        <div>
          {missing && (
            <div className="mb-3">
              <input type="hidden" name="citedDescriptionId" value={missing.id} />
              <p className="font-sans text-13 text-madder-deep">
                {t("headings:citedMissing")} {t(missing.onRemove ? "headings:citedReplaceOrRemove" : "headings:citedReplace")}
              </p>
              {missing.onRemove && (
                <button type="button" className="mt-1 font-sans text-13 font-semibold text-indigo hover:underline" onClick={missing.onRemove}>
                  {t("headings:citedRemove")}
                </button>
              )}
            </div>
          )}
          {kept && !missing && <input type="hidden" name="citedDescriptionId" value={kept} />}
          <label htmlFor="citedReference" className="mb-1 block text-xs font-medium text-indigo">
            {t("citedReference")}
            {!forLink && <span className="text-madder"> *</span>}
          </label>
          <input id="citedReference" name="citedReference" type="text" defaultValue={defaultReference} aria-required={!forLink} className={`${input} font-mono`} />
          {forLink && <p className="mt-1 text-xs text-stone-500">{t("headings:citedOptional")}</p>}
          {err("cited.descriptionId") && !missing && <p className="mt-1 text-xs text-madder">{t("citedNotFound")}</p>}
        </div>
      )}
      <div>
        <label htmlFor="citedNameAsWritten" className="mb-1 block text-xs font-medium text-indigo">
          {t("nameAsWritten")}
          {!forLink && <span className="text-madder"> *</span>}
        </label>
        <input id="citedNameAsWritten" name="citedNameAsWritten" type="text" aria-required={!forLink} defaultValue={defaultNameAsWritten} className={input} />
        {err("cited.nameAsWritten") && <p className="mt-1 text-xs text-madder">{t("required")}</p>}
      </div>
      <div>
        <label htmlFor="citedRole" className="mb-1 block text-xs font-medium text-indigo">
          {t("role")}
          {(!forLink || fixed) && <span className="text-madder"> *</span>}
        </label>
        <select id="citedRole" name="citedRole" aria-required={!forLink || Boolean(fixed)} defaultValue={defaultRole ?? ""} className={input}>
          <option value="" />
          {roleGroups?.map((g) =>
            g.label ? (
              <optgroup key={g.key ?? "none"} label={g.label}>
                {g.options.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </optgroup>
            ) : (
              g.options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))
            ),
          )}
          {roleOptions?.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        {err("cited.role") && <p className="mt-1 text-xs text-madder">{t("required")}</p>}
      </div>
    </fieldset>
  );
}

// @version v0.12.0
