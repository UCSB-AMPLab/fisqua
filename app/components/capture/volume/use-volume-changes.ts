/**
 * Volume page — sending what is asked of a published volume
 *
 * This hook posts to the volume's changes route: a change marked on a
 * page or taken away, the changes discarded, and the changes sent. Each
 * request names the run whose pages are on screen, the list of changes
 * and its revision. Once the
 * server has answered, with a refusal too, the page is read again, so
 * that it shows what the server holds. When no answer comes from the
 * server nothing is read, since a failed read would replace the page.
 *
 * `refused` is the text key of the last refusal, and `notStarted` the one
 * of a send whose run did not start.
 *
 * @version v0.12.0
 */
import { useState } from "react";
import { useRevalidator } from "react-router";
import type { ProcessRefusal } from "../../../lib/pipeline/process.server";
import { volumeAddress, type VolumeView } from "../../../lib/capture/volume-page";
import type { CaptureQcReason } from "../../../lib/validation/enums";
import type { PageChange } from "../../../lib/pipeline/volume-changes.server";

const REFUSALS: readonly string[] = [
  "not_published", "run_open", "other_version", "no_delivery", "registered_from_file", "under_review", "changed", "unknown_page", "not_offered", "reason_required", "note_required",
  "cataloguing_volume_differs", "pages_differ", "notes_too_long", "opening_notes_too_long",
];
export const refusalText = (reason: string | undefined) => `volume.refused.${reason && REFUSALS.includes(reason) ? reason : "failed"}`;

export type ChangeRequest =
  | { action: "mark"; pageKey: string; change: PageChange | null; reason?: CaptureQcReason | null; note?: string | null }
  | { action: "discard" }
  | { action: "send" };

export function useVolumeChanges(volumeId: string, changes: Pick<VolumeView["changes"], "runId" | "listId" | "revision">) {
  const { revalidate } = useRevalidator();
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [notStarted, setNotStarted] = useState<string | null>(null);

  /** Whether the server did what was asked. */
  const send = async (request: ChangeRequest): Promise<boolean> => {
    setBusy(true);
    setRefused(null);
    setNotStarted(null);
    type Reply = { ok: boolean; reason?: string; notStarted?: ProcessRefusal | null };
    let out = null as Reply | null;
    try {
      const res = await fetch(`${volumeAddress(volumeId)}/changes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...request, runId: changes.runId, listId: changes.listId, revision: changes.revision }),
      });
      const body = (await res.json()) as Reply | null;
      if (typeof body?.ok === "boolean") out = body;
    } catch {
      out = null;
    }
    if (out?.ok !== true) setRefused(refusalText(out?.reason));
    else if (out.notStarted) setNotStarted(`volumes.process_refused.${out.notStarted}`);
    if (out !== null) await revalidate();
    setBusy(false);
    return out?.ok === true;
  };
  return { busy, refused, notStarted, send, clear: () => setRefused(null) };
}

export type VolumeChanges = ReturnType<typeof useVolumeChanges>;

// @version v0.12.0
