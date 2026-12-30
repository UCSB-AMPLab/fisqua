/**
 * "Propose a change" window
 *
 * This window is where a person who cannot change a shared record
 * proposes a change to it from the record's page: the fields a change
 * may touch, prefilled with the record as read (the name forms, the
 * variants, one per line, the dates, the history and notes of a person
 * or body; a place's name forms, type, variants, coordinates, precision,
 * radius of uncertainty and written location), the reference code of
 * the description that supports the change, and a note for the steward.
 * Only the fields changed are sent, with the version read, so a steward
 * applies the change only to the record as the proposer saw it.
 *
 * The version sent is the one the fields were filled from
 * (`useFormVersion`), not the page's latest. The window posts to the
 * page's own action with the intent `propose_change`; reopened for a
 * change a steward sent back (`resend`), it is prefilled with the
 * change as it stands and posts `resubmit_change` with the task.
 *
 * @version v0.12.0
 */

import { useEffect, useState } from "react";
import { RadiusKmInput } from "./radius-km-input";
import { useFetcher } from "react-router";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { COORDINATE_PRECISIONS, PLACE_TYPES } from "~/lib/validation/enums";
import { accessRefusalKey } from "~/lib/access-refusal";
import { useFormVersion } from "~/lib/use-form-version";

const input = "w-full rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo";
const label = "mb-1 block text-xs font-medium text-indigo";

const ENTITY_TEXT = ["displayName", "sortName", "surname", "givenName", "primaryFunction", "datesOfExistence"] as const;
const ENTITY_LONG = ["history", "notes"] as const;
const PLACE_TEXT = ["label", "displayName"] as const;

type Answer = { ok: boolean; reason?: string; error?: string };

export function ProposeChangeWindow({
  recordType,
  record,
  onClose,
  resend,
  fixedCited,
}: {
  recordType: "entity" | "place";
  record: Record<string, unknown> & { updatedAt: number };
  onClose: () => void;
  /** A change sent back, reopened for its proposer: its task and the changes as they stand. */
  resend?: { taskId: string; writeId: string; changes: Record<string, unknown> };
  /** The description the window was opened from, cited without asking. */
  fixedCited?: { id: string; label: string };
}) {
  const { t } = useTranslation(["proposals", recordType === "entity" ? "entities" : "places", "places"]);
  const fetcher = useFetcher<Answer>();
  // The task version the draft was opened on: it never follows the page's
  // reloads, so a newer token is never paired with this draft. The page
  // opens a fresh window (a new key) when the task's version changes.
  const [openedWriteId] = useState(resend?.writeId ?? null);
  // The version the fields were filled from: it does not follow the
  // page's reloads, which would let these older values pass as current.
  const version = useFormVersion(`${String(record.id)}:propose-change`, record.updatedAt, fetcher.data);
  const changed = resend?.changes ?? {};
  const variantsOf = (): string => {
    if (Array.isArray(changed.nameVariants)) return (changed.nameVariants as string[]).join("\n");
    try {
      const v = JSON.parse(String(record.nameVariants ?? "[]"));
      return Array.isArray(v) ? v.join("\n") : "";
    } catch {
      return "";
    }
  };
  const [variants, setVariants] = useState(variantsOf());
  const ns = recordType === "entity" ? "entities" : "places";
  const value = (k: string) => {
    const v = k in changed ? changed[k] : record[k];
    return v == null ? "" : String(v);
  };
  const refused = fetcher.data && !fetcher.data.ok ? (fetcher.data.reason ?? "generic") : null;

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.ok) onClose();
  }, [fetcher.state, fetcher.data, onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 px-4 py-10" role="dialog" aria-modal="true" aria-labelledby="change-title">
      <div className="w-full max-w-xl rounded-lg bg-white p-6 shadow-lg">
        <div className="flex items-start justify-between gap-4">
          <h2 id="change-title" className="font-serif text-xl font-semibold text-indigo">
            {resend ? t("correctTitle") : t("proposeChange")}
          </h2>
          <button type="button" onClick={onClose} aria-label={t("cancel")} className="text-stone-400 hover:text-stone-600">
            <X className="h-5 w-5" />
          </button>
        </div>
        <p className="mt-2 font-serif text-15 text-stone-600">{t("proposeChangeIntro")}</p>

        <fetcher.Form method="post" className="mt-5 space-y-4">
          <input type="hidden" name="_action" value={resend ? "resubmit_change" : "propose_change"} />
          {resend && <input type="hidden" name="taskId" value={resend.taskId} />}
          {resend && <input type="hidden" name="writeId" value={openedWriteId ?? ""} />}
          <input type="hidden" name="baseUpdatedAt" value={String(version)} />
          <input
            type="hidden"
            name="nameVariants"
            value={JSON.stringify(
              variants
                .split("\n")
                .map((v) => v.trim())
                .filter(Boolean),
            )}
          />

          {(recordType === "entity" ? ENTITY_TEXT : PLACE_TEXT).map((k) => (
            <div key={k}>
              <label htmlFor={`change-${k}`} className={label}>
                {t(`${ns}:field.${k}`)}
              </label>
              <input id={`change-${k}`} name={k} defaultValue={value(k)} className={input} />
            </div>
          ))}

          {recordType === "place" && (
            <>
              <div>
                <label htmlFor="change-placeType" className={label}>
                  {t("places:field.placeType")}
                </label>
                <select id="change-placeType" name="placeType" defaultValue={value("placeType")} className={input}>
                  <option value="" />
                  {PLACE_TYPES.map((p) => (
                    <option key={p} value={p}>
                      {t(`places:${p}`)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-4">
                {(["latitude", "longitude"] as const).map((k) => (
                  <div key={k}>
                    <label htmlFor={`change-${k}`} className={label}>
                      {t(`places:field.${k}`)}
                    </label>
                    <input id={`change-${k}`} name={k} type="number" step="any" defaultValue={value(k)} className={`${input} font-mono`} />
                  </div>
                ))}
                <div>
                  <label htmlFor="change-precision" className={label}>
                    {t("places:field.coordinatePrecision")}
                  </label>
                  <select id="change-precision" name="coordinatePrecision" defaultValue={value("coordinatePrecision")} className={input}>
                    <option value="" />
                    {COORDINATE_PRECISIONS.map((p) => (
                      <option key={p} value={p}>
                        {t(`places:precision${p[0].toUpperCase()}${p.slice(1)}`)}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="change-radius" className={label}>
                    {t("radius")}
                  </label>
                  <RadiusKmInput id="change-radius" name="uncertaintyM" metres={value("uncertaintyM") === "" ? null : Number(value("uncertaintyM"))} className={`${input} font-mono`} />
                </div>
              </div>
              <div>
                <label htmlFor="change-location" className={label}>
                  {t("locationText")}
                </label>
                <textarea id="change-location" name="locationText" rows={2} defaultValue={value("locationText")} className={input} />
              </div>
            </>
          )}

          <div>
            <label htmlFor="change-variants" className={label}>
              {t("variants")}
            </label>
            <textarea id="change-variants" rows={3} value={variants} onChange={(e) => setVariants(e.target.value)} className={input} />
            <p className="mt-1 text-xs text-stone-500">{t("variantsHint")}</p>
          </div>

          {recordType === "entity" &&
            ENTITY_LONG.map((k) => (
              <div key={k}>
                <label htmlFor={`change-${k}`} className={label}>
                  {t(`entities:field.${k}`)}
                </label>
                <textarea id={`change-${k}`} name={k} rows={3} defaultValue={value(k)} className={input} />
              </div>
            ))}

          {fixedCited ? (
            <div>
              <input type="hidden" name="citedDescriptionId" value={fixedCited.id} />
              <p className={label}>{t("cited")}</p>
              <p className="font-serif text-sm text-stone-700">{fixedCited.label}</p>
            </div>
          ) : (
            <div>
              <label htmlFor="change-cited" className={label}>
                {t("citedReference")}
                <span className="text-madder"> *</span>
              </label>
              <input id="change-cited" name="citedReference" className={`${input} font-mono`} />
            </div>
          )}

          <div>
            <label htmlFor="change-note" className={label}>
              {t("note")}
            </label>
            <textarea id="change-note" name="note" rows={3} className={input} />
          </div>

          <p className="font-sans text-13 text-stone-500">{t("stewardsLine")}</p>
          {refused && <p className="text-sm text-madder">{t(accessRefusalKey(refused) ?? `refused.${refused}`, { defaultValue: t("refused.generic") })}</p>}

          <div className="flex justify-end gap-3">
            <button type="button" onClick={onClose} className="rounded-md border border-stone-200 px-4 py-2 text-sm font-semibold text-stone-700 hover:bg-stone-50">
              {t("cancel")}
            </button>
            <button type="submit" disabled={fetcher.state !== "idle"} className="rounded-md bg-indigo px-4 py-2 text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:opacity-40">
              {t("send")}
            </button>
          </div>
        </fetcher.Form>
      </div>
    </div>
  );
}

// @version v0.12.0
