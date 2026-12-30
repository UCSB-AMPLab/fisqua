/**
 * Flag QC Dialog
 *
 * This dialog deals with letting a cataloguer or reviewer raise a QC flag
 * (a page flag) against a page. Its problems and note are the shared
 * problem card capture QC uses too (`QcProblemCard`, compact), with every
 * problem of the shared vocabulary; the note is required for Other and
 * for a problem the flag stores as Other (`flagNoteRequired`). It submits through a React Router fetcher so the viewer
 * keeps state while the request lands.
 *
 * @version v0.12.0
 */
import { useState, useEffect } from "react";
import { useFetcher } from "react-router";
import { useTranslation } from "react-i18next";
import { Flag, X } from "lucide-react";
import { QcProblemCard, canRecordProblem } from "../qc/qc-problem-card";
import { flagNoteRequired, type QcProblem } from "../../lib/qc-problems";

export type FlagQcDialogProps = {
  open: boolean;
  onClose: () => void;
  volumeId: string;
  pageId: string;
  pagePosition: number;
  /**
 * (): when the dialog is opened from a
 * callsite that pre-selects a different page than `pageId`, the
 * caller may pass `initialPageId` so the dialog targets that page
 * instead. Optional; omitted callers get earlier.
 */
  initialPageId?: string;
  onCreated?: (flagId: string) => void;
  onError?: (message: string) => void;
};

type CreateOk = { ok: true; flagId: string };
type CreateErr = { error: string };
type CreateResponse = CreateOk | CreateErr;

function isOk(data: unknown): data is CreateOk {
  return (
 typeof data === "object" &&
 data !== null &&
 "ok" in data &&
 (data as { ok: unknown }).ok === true &&
 "flagId" in data
  );
}

function isErr(data: unknown): data is CreateErr {
  return (
 typeof data === "object" &&
 data !== null &&
 "error" in data &&
 typeof (data as { error: unknown }).error === "string"
  );
}

/**
 * Pure helper: build the submit payload for the flag POST. Returns
 * the flat object the fetcher will ship to /api/qc-flags. Cleanup
 * 2026-04-18: the `regionCommentId` / `region` arms were dropped
 * along with the "Vincular a región" affordance, so the payload is
 * back to the pre-Task-2b shape.
 */
export function buildFlagSubmitPayload(args: {
  volumeId: string;
  pageId: string;
  problem: QcProblem;
  description: string;
}): Record<string, unknown> {
  return {
 volumeId: args.volumeId,
 pageId: args.pageId,
 problem: args.problem,
 description: args.description.trim(),
  };
}

export function FlagQcDialog({
  open,
  onClose,
  volumeId,
  pageId,
  pagePosition,
  initialPageId,
  onCreated,
  onError,
}: FlagQcDialogProps) {
  const { t } = useTranslation(["qc_flags"]);
  const fetcher = useFetcher<CreateResponse>();

  const [problem, setProblem] = useState<QcProblem | null>(null);
  const [description, setDescription] = useState("");

  // The active page id: prefer `initialPageId` (when the caller pre-
  // selects a different page than `pageId`) but fall back to the
  // authoritative `pageId` prop.
  const activePageId = initialPageId ?? pageId;

  // A note is required for Other, and for a problem a flag stores as Other.
  const isValid = canRecordProblem(problem, description, flagNoteRequired);
  const submitting = fetcher.state !== "idle";

  // Fire onCreated / onError exactly once when a fetcher response resolves.
  useEffect(() => {
 if (fetcher.state !== "idle" || !fetcher.data) return;
 if (isOk(fetcher.data)) {
 onCreated?.(fetcher.data.flagId);
 setProblem(null);
 setDescription("");
 onClose();
 } else if (isErr(fetcher.data)) {
 onError?.(fetcher.data.error);
 }
 // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetcher.state, fetcher.data]);

  function handleSubmit() {
 if (!isValid || submitting) return;
 const payload = buildFlagSubmitPayload({
 volumeId,
 pageId: activePageId,
 problem: problem!,
 description,
 });
 fetcher.submit(payload as Record<string, string>, {
 method: "POST",
 action: "/api/qc-flags",
 encType: "application/json",
 });
  }

  function handleClose() {
 if (submitting) return;
 setProblem(null);
 setDescription("");
 onClose();
  }

  if (!open) return null;

  return (
 <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
 <div className="max-h-[90vh] w-full max-w-[560px] overflow-y-auto rounded-xl bg-white shadow-lg">
 {/* Header */}
 <div className="flex items-start gap-3 p-6 pb-4">
 <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-rose-100">
 <Flag className="h-5 w-5 text-rose-600" />
 </div>
 <div className="flex-1">
 <p className="font-sans text-xs font-semibold uppercase tracking-wide text-stone-500">
 {t("qc_flags:pageFlag")}
 </p>
 <h2 className="font-display text-2xl font-semibold text-stone-800">
 {t("qc_flags:dialog.title")}
 </h2>
 <p className="text-sm text-stone-500">
 {t("qc_flags:dialog.subtitle")}
 </p>
 <p className="mt-1 text-xs font-medium text-stone-600">
 {t("qc_flags:dialog.page_label", { position: pagePosition })}
 </p>
 </div>
 <button
 onClick={handleClose}
 disabled={submitting}
 aria-label={t("qc_flags:dialog.cancel")}
 className="text-stone-400 hover:text-stone-600 disabled:opacity-50"
 >
 <X className="h-5 w-5" />
 </button>
 </div>

 <div className="space-y-5 p-6 pt-4">
 <QcProblemCard
 compact
 noteRequiredFor={flagNoteRequired}
 value={problem}
 onChange={setProblem}
 note={description}
 onNoteChange={setDescription}
 />

 {/* Actions */}
 <div className="flex gap-3">
 <button
 onClick={handleClose}
 disabled={submitting}
 className="flex-1 rounded-md border border-stone-200 px-4 py-2 text-sm font-medium text-stone-700 hover:bg-stone-50 disabled:opacity-50"
 >
 {t("qc_flags:dialog.cancel")}
 </button>
 <button
 onClick={handleSubmit}
 disabled={!isValid || submitting}
 className="flex-1 rounded-md bg-madder-deep px-4 py-2 text-sm font-medium text-white hover:bg-madder-deep disabled:opacity-50"
 >
 {t("qc_flags:dialog.submit")}
 </button>
 </div>
 </div>
 </div>
 </div>
  );
}

// @version v0.12.0
