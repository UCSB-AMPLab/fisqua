/**
 * MakeTaskMenu — "Make a task" on a person's or place's page
 *
 * This component is the record page's "Make a task" action, beside the
 * page's other header actions. It offers the two authority-record tasks:
 * "Split this record…", which files a split task on the record, and
 * "Merge with another record…", which asks for the other record's code
 * and files a possible-duplicate task on the two. Either is filed
 * unassigned in the workspace's standing project, through the Possible
 * duplicates tab's action (`fileFromRecord`), and the menu then links to
 * the task. It shows only with the work system and authorities on.
 *
 * @version v0.12.0
 */

import { useState } from "react";
import { Link, useFetcher } from "react-router";
import { useTranslation } from "react-i18next";

type Filed = { ok: true; taskId: string } | { ok: false; reason: string };

export function MakeTaskMenu({ recordKind, recordId, enabled }: { recordKind: "entities" | "places"; recordId: string; enabled: boolean }) {
  const { t } = useTranslation(["decisions", "authorities", "queries"]);
  const fetcher = useFetcher<Filed>();
  const [open, setOpen] = useState(false);
  const [pairing, setPairing] = useState(false);
  const [code, setCode] = useState("");
  if (!enabled) return null;
  const file = (fields: Record<string, string>) =>
    fetcher.submit({ _action: "fileFromRecord", recordKind, recordId, ...fields }, { method: "post", action: "/admin/decisions/duplicates" });
  const done = fetcher.data;
  return (
    <div className="relative">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="inline-flex h-[42px] items-center rounded-lg border border-stone-300 bg-white px-4 font-sans text-15 font-semibold text-indigo hover:border-stone-400 hover:bg-stone-50"
      >
        {t("decisions:makeATask")}
      </button>
      {open && (
        <div className="absolute right-0 z-20 mt-1 w-80 rounded-lg border border-stone-200 bg-white p-3 shadow-lg">
          {done?.ok ? (
            <Link to={`/tareas/${done.taskId}`} className="font-sans text-sm font-semibold text-indigo hover:underline">
              {t("decisions:openTask")}
            </Link>
          ) : (
            <>
              <button type="button" disabled={fetcher.state !== "idle"} onClick={() => file({ kind: "split" })} className="block w-full rounded-md px-2 py-2 text-left font-sans text-sm text-indigo hover:bg-stone-50">
                {t("authorities:makeATaskSplit")}
              </button>
              <button type="button" onClick={() => setPairing(true)} className="block w-full rounded-md px-2 py-2 text-left font-sans text-sm text-indigo hover:bg-stone-50">
                {t("authorities:makeATaskMerge")}
              </button>
              {pairing && (
                <div className="mt-2 border-t border-stone-200 pt-2">
                  <label className="block font-sans text-xs font-semibold uppercase tracking-[0.06em] text-stone-500">
                    {t("authorities:makeATaskOtherCode")}
                    <input value={code} onChange={(e) => setCode(e.target.value)} className="mt-1 block w-full rounded-md border border-stone-300 px-2 py-1.5 font-mono text-sm normal-case tracking-normal text-stone-800" />
                  </label>
                  <button
                    type="button"
                    disabled={fetcher.state !== "idle" || code.trim() === ""}
                    onClick={() => file({ kind: "pair", otherCode: code.trim() })}
                    className="mt-2 inline-flex h-10 items-center rounded-lg bg-indigo px-4 font-sans text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:opacity-30"
                  >
                    {t("decisions:makeATask")}
                  </button>
                </div>
              )}
              {done && !done.ok && (
                <p className="mt-2 font-sans text-13 text-stone-800">
                  {done.reason === "no_such_record" ? t("authorities:makeATaskNoRecord") : done.reason === "subject_has_task" ? t("authorities:makeATaskHasTask") : t("queries:error_failed")}
                </p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

// @version v0.12.0
