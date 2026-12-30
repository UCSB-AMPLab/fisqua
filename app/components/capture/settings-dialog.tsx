/**
 * SettingsDialog — giving a level of the archive its settings
 *
 * This dialog asks which level the settings are for and three questions
 * about its volumes: whether they are bound, whether they were captured
 * on a dark or a light background, and what the material is (print is
 * shown and not offered). Under them it says how many volumes take the
 * settings, how many of those were processed with others and have to be
 * processed again, and that a new sample is needed. It opens with the
 * level's present settings, or with nothing chosen, and stays open with
 * the reason when the server refuses.
 *
 * @version v0.12.0
 */
import { useEffect, useState } from "react";
import { useFetcher } from "react-router";
import { useTranslation } from "react-i18next";
import type { CollectionsAnswer } from "../../lib/pipeline/collections.server";
import { DialogCancelButton, DialogConfirmButton, HandlistDialogShell } from "../handlists/handlist-dialog-shell";

export interface SettingsChoice {
  id: string;
  title: string;
  code: string;
  volumes: number;
  again: number;
}

export interface SettingsDialogProps {
  provenance: string;
  /** The levels the settings can be for; the first is chosen. */
  choices: SettingsChoice[];
  present: { bound: boolean; background: "dark" | "light" } | null;
  onClose: () => void;
}

const REASONS = ["not_found", "unchanged", "publishing"];

export function SettingsDialog({ provenance, choices, present, onClose }: SettingsDialogProps) {
  const { t } = useTranslation("capture");
  const fetcher = useFetcher<CollectionsAnswer>();
  const [level, setLevel] = useState(choices[0]?.id ?? "");
  const [bound, setBound] = useState(present ? (present.bound ? "yes" : "no") : "");
  const [background, setBackground] = useState<string>(present?.background ?? "");
  const [material, setMaterial] = useState(present ? "tonal" : "");
  const choice = choices.find((c) => c.id === level);
  const busy = fetcher.state !== "idle";
  const saved = fetcher.state === "idle" && fetcher.data?.ok === true;
  const refused = fetcher.state === "idle" && fetcher.data?.ok === false ? fetcher.data.reason ?? "" : null;
  useEffect(() => {
    if (saved) onClose();
  }, [saved, onClose]);

  const question = (name: string, value: string, set: (v: string) => void, options: Array<[string, string, boolean?]>) => (
    <fieldset className="mt-4">
      <legend className="text-sm font-semibold text-indigo">{t(`collections.ask.${name}`)}</legend>
      {options.map(([v, key, off]) => (
        <label key={v} className={`mt-1.5 flex items-center gap-2 text-sm ${off ? "text-stone-400" : "text-stone-700"}`}>
          <input
            type="radio"
            name={name}
            value={v}
            checked={value === v}
            disabled={off || busy}
            onChange={() => set(v)}
            className="border-stone-400 text-indigo focus:ring-indigo"
          />
          {t(`collections.${key}`)}
        </label>
      ))}
    </fieldset>
  );

  return (
    <HandlistDialogShell
      provenance={provenance}
      title={t("collections.dialog_title")}
      titleId="settings-dialog-title"
      onDismiss={onClose}
      footer={
        <>
          <DialogCancelButton label={t("cancel")} onClick={onClose} />
          <DialogConfirmButton
            label={t("collections.save")}
            disabled={busy || !level || !bound || !background || !material}
            onClick={() => void fetcher.submit({ _action: "save", descriptionId: level, bound, background, material }, { method: "post", action: "/admin/capture/collections" })}
          />
        </>
      }
    >
      <label className="mt-4 block text-sm font-semibold text-indigo">
        {t("collections.level")}
        <select
          name="level"
          value={level}
          disabled={busy}
          onChange={(e) => setLevel(e.target.value)}
          className="mt-1.5 block h-11 w-full rounded-lg border border-stone-300 bg-white px-3 text-sm font-normal text-stone-700"
        >
          {choices.map((c) => (
            <option key={c.id} value={c.id}>
              {`${c.code} · ${c.title}`}
            </option>
          ))}
        </select>
      </label>
      {question("bound", bound, setBound, [["yes", "bound"], ["no", "flat"]])}
      {question("background", background, setBackground, [["dark", "dark"], ["light", "light"]])}
      {question("material", material, setMaterial, [["tonal", "tonal"], ["print", "print_unavailable", true]])}
      {choice ? (
        <p className="mt-4 text-sm leading-relaxed text-stone-700">
          {t("collections.affects", { count: choice.volumes })}{" "}
          {choice.again > 0 ? `${t("collections.affects_again", { count: choice.again })} ` : ""}
          {t("collections.needs_sample")}
        </p>
      ) : null}
      {refused !== null ? (
        <p role="alert" className="mt-3 text-sm text-madder-deep">
          {t(`collections.refused.${REASONS.includes(refused) ? refused : "failed"}`)}
        </p>
      ) : null}
    </HandlistDialogShell>
  );
}

// @version v0.12.0
