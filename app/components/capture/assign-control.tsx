/**
 * AssignControl — giving a volume's review to a person
 *
 * This control opens a list of the people a volume's review can be given
 * to, the archive's staff first and then the federation's, and posts the
 * one chosen as `{ reviewerId }` to the route it is given. The Capture QC
 * queue uses it for the capture review and Volumes for the page check. A
 * refusal is said under the button.
 *
 * @version v0.12.0
 */
import { useId, useState } from "react";
import { useFetcher } from "react-router";
import { useTranslation } from "react-i18next";
import { ChevronDown } from "lucide-react";
import type { ReviewerCandidates } from "../../lib/capture/screens.server";
import { accessRefusalKey } from "../../lib/access-refusal";

export function AssignControl({
  action,
  current,
  candidates,
}: {
  /** The route that gives the task to a person, from `{ reviewerId }`. */
  action: string;
  current: string | null;
  candidates: ReviewerCandidates;
}) {
  const { t } = useTranslation("capture");
  const { t: tc } = useTranslation("common");
  const fetcher = useFetcher<{ reviewerId?: string | null; error?: string }>();
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState(current ?? "");
  const busy = fetcher.state !== "idle";
  const failed = fetcher.state === "idle" && fetcher.data !== undefined && fetcher.data.error !== undefined;
  const selectId = useId();

  const failure = failed ? <p className="text-xs text-madder-deep">{t(accessRefusalKey(fetcher.data?.error) ?? "queue.assign_failed")}</p> : null;

  if (!open) {
    const opener = current ? (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="text-[13px] font-semibold text-stone-600 hover:text-indigo hover:underline"
      >
        {t("queue.reassign")}
      </button>
    ) : (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex items-center gap-1.5 rounded-md border border-stone-200 bg-white px-4 py-2 text-sm font-semibold text-indigo hover:bg-stone-50"
      >
        {t("queue.assign")}
        <ChevronDown className="h-4 w-4" aria-hidden="true" />
      </button>
    );
    return (
      <div className="flex flex-col items-end gap-1">
        {opener}
        {failure}
      </div>
    );
  }

  const submit = () => {
    if (!choice) return;
    fetcher.submit(
      { reviewerId: choice },
      { method: "post", action, encType: "application/json" },
    );
    setOpen(false);
  };

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-2">
        <label htmlFor={selectId} className="sr-only">
          {t("queue.reviewer_label")}
        </label>
        <select
          id={selectId}
          value={choice}
          onChange={(e) => setChoice(e.target.value)}
          className="w-[220px] rounded-md border border-stone-200 bg-white px-3 py-2 text-sm focus:border-indigo focus:ring-1 focus:ring-indigo"
        >
          <option value="">{t("queue.choose_reviewer")}</option>
          {candidates.staff.length > 0 ? (
            <optgroup label={t("queue.group_staff")}>
              {candidates.staff.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </optgroup>
          ) : null}
          {candidates.federation.length > 0 && candidates.federationName ? (
            <optgroup label={candidates.federationName}>
              {candidates.federation.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </optgroup>
          ) : null}
        </select>
        <button
          type="button"
          onClick={submit}
          disabled={!choice || busy}
          className="rounded-md bg-indigo px-4 py-2 text-sm font-semibold text-parchment hover:bg-indigo-deep disabled:cursor-not-allowed disabled:opacity-30"
        >
          {t("queue.assign")}
        </button>
        <button
          type="button"
          onClick={() => setOpen(false)}
          className="text-[13px] font-semibold text-stone-600 hover:text-indigo hover:underline"
        >
          {tc("button.cancel")}
        </button>
      </div>
      {failure}
    </div>
  );
}

// @version v0.12.0
