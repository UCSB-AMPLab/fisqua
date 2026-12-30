/**
 * Which correction a record or description page keeps open
 *
 * This module deals with the correction windows of the entity, place
 * and description pages: a proposer opens one on a proposal sent back
 * to them, and it stays open only while that proposal is sent back.
 * `sentBackCorrection` is the rule: the selected proposal, found in the
 * page's list, while its state is `sent_back`; null otherwise.
 * `useCorrectionSelection` holds the selection and clears it once the
 * proposal leaves that state or the list, so a successful resubmission,
 * whose reload lists the task in review, closes the window. The page
 * keys the window by the task and its `writeId`, so a later send-back of
 * the same task opens a fresh draft.
 *
 * @version v0.12.0
 */
import { useEffect, useState } from "react";

/** The selected proposal while it is sent back; null otherwise (module header). */
export function sentBackCorrection<T extends { taskId: string; state: string }>(list: readonly T[] | null | undefined, taskId: string | null): T | null {
  if (!taskId) return null;
  const found = list?.find((p) => p.taskId === taskId);
  return found && found.state === "sent_back" ? found : null;
}

/** The open correction and the setter of its selection; the selection clears once the proposal is no longer sent back. */
export function useCorrectionSelection<T extends { taskId: string; state: string }>(list: readonly T[] | null | undefined): [T | null, (taskId: string | null) => void] {
  const [selected, setSelected] = useState<string | null>(null);
  const open = sentBackCorrection(list, selected);
  useEffect(() => {
    if (selected && !open) setSelected(null);
  }, [selected, open]);
  return [open, setSelected];
}

// @version v0.12.0
