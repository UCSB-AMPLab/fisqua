/**
 * Record proposal window
 *
 * This window is where a person proposes a new shared record from the
 * description editor's authority picker, when no record matches the name
 * they typed. It says that a steward reviews each new record, and holds
 * the minimum every new record carries (`authority-minimum.ts`): the
 * type, the name as it should appear, and for a person, surname, given
 * names and office or function; for a place, its type and where it is
 * (`NewRecordFields`); the cited description, fixed to the one
 * being edited (or, from the project description editor, the entry
 * being described, `citesEntry`), with the name as written there and the
 * role; and a note
 * for the steward. It names who reviews ("the federation's stewards").
 *
 * The window posts to the page's own action with the intent
 * `propose_record`; the page closes it once the proposal is filed, and
 * the description then shows the name with «Por aprobar». Reopened for a
 * proposal a steward sent back (`resend`), it is prefilled with the
 * proposal as it stands and posts `resubmit_proposal` with the task.
 *
 * @version v0.12.0
 */

import { useEffect, useState } from "react";
import { useFetcher } from "react-router";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import type { RolePickers } from "~/lib/role-options";
import { accessRefusalKey } from "~/lib/access-refusal";
import { CitedDescriptionFields } from "./cited-description-fields";
import { NewRecordFields } from "./new-record-fields";

const input = "w-full rounded-lg border border-stone-200 px-3 py-2 text-sm text-stone-700 focus:border-indigo focus:outline-none focus:ring-1 focus:ring-indigo";
const label = "mb-1 block text-xs font-medium text-indigo";

type ProposalAnswer = { ok: boolean; reason?: string; errors?: Record<string, string[]> };

export function ProposalWindow({
  recordType,
  initialName,
  description,
  citesEntry = false,
  roles,
  maptilerKey,
  onClose,
  resend,
}: {
  recordType: "entity" | "place";
  initialName: string;
  description: { id: string; label: string };
  /** Whether `description` is an entry, opened from the project description editor. */
  citesEntry?: boolean;
  roles: RolePickers;
  maptilerKey: string | null;
  onClose: () => void;
  /** A proposal sent back, reopened for its proposer to correct and resend. */
  resend?: { taskId: string; writeId: string; record: Record<string, unknown> };
}) {
  const { t } = useTranslation("proposals");
  const fetcher = useFetcher<ProposalAnswer>();
  // The task version the draft was opened on: it never follows the page's
  // reloads, so a newer token is never paired with this draft. The page
  // opens a fresh window (a new key) when the task's version changes.
  const [openedWriteId] = useState(resend?.writeId ?? null);
  const prior = resend?.record ?? {};
  const priorCited = (prior.cited ?? {}) as { nameAsWritten?: string; role?: string };
  const [type, setType] = useState(typeof prior.type === "string" ? (prior.type as string) : recordType === "place" ? "place" : "person");
  const errors = fetcher.data && !fetcher.data.ok ? fetcher.data.errors : undefined;
  const refused = fetcher.data && !fetcher.data.ok && !fetcher.data.errors ? fetcher.data.reason : null;

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.ok) onClose();
  }, [fetcher.state, fetcher.data, onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 px-4 py-10" role="dialog" aria-modal="true" aria-labelledby="proposal-title">
      <div className="w-full max-w-xl rounded-lg bg-white p-6 shadow-lg">
        <div className="flex items-start justify-between gap-4">
          <h2 id="proposal-title" className="font-serif text-xl font-semibold text-indigo">
            {resend ? t("correctTitle") : t("proposeTitle")}
          </h2>
          <button type="button" onClick={onClose} aria-label={t("cancel")} className="text-stone-400 hover:text-stone-600">
            <X className="h-5 w-5" />
          </button>
        </div>
        <p className="mt-2 font-serif text-15 text-stone-600">{t("proposeIntro")}</p>

        <fetcher.Form method="post" className="mt-5 space-y-4">
          <input type="hidden" name="_action" value={resend ? "resubmit_proposal" : "propose_record"} />
          {resend && <input type="hidden" name="taskId" value={resend.taskId} />}
          {resend && <input type="hidden" name="writeId" value={openedWriteId ?? ""} />}

          <NewRecordFields
            types={recordType === "place" ? ["place"] : ["person", "family", "corporate"]}
            type={type}
            onType={setType}
            initialName={initialName}
            initial={resend ? prior : undefined}
            errors={prefixed(errors)}
            maptilerKey={maptilerKey}
          />

          <CitedDescriptionFields
            fixed={description}
            fixedIsEntry={citesEntry}
            defaultNameAsWritten={priorCited.nameAsWritten || initialName}
            defaultRole={priorCited.role}
            roleGroups={recordType === "entity" ? roles.entityGroups : undefined}
            roleOptions={recordType === "place" ? roles.placeOptions : undefined}
            errors={prefixed(errors)}
          />

          <div>
            <label htmlFor="proposal-note" className={label}>
              {t("note")}
            </label>
            <textarea id="proposal-note" name="note" rows={3} className={input} />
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

/** The server's errors keyed under `record.` as the field components read them, without the prefix. */
function prefixed(errors: Record<string, string[]> | undefined): Record<string, string[]> | undefined {
  if (!errors) return undefined;
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(errors)) out[k.replace(/^record\./, "")] = v;
  return out;
}

// @version v0.12.0
