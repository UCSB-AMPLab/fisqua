/**
 * Which submission's result a page's banner shows
 *
 * This module deals with a page whose forms submit through more than one
 * channel (fetchers and the route's own form) to one shared failure
 * banner. Each submission takes the next number on the page (`begin`);
 * a result counts only when it belongs to the latest submission
 * (`settle`), so a slower, earlier submission that finishes after a
 * later one, or in the same render, never replaces the later one's
 * result. `clear` drops the shown result and the claim of any
 * submission still waiting, as when the page moves to another page of
 * results.
 *
 * `settleOutcome` is the pure rule; `useLatestSubmission` holds it for a
 * component.
 *
 * @version v0.12.0
 */

import { useCallback, useRef, useState } from "react";

/** The page's latest submission number and whether its result failed. */
export interface SubmissionOutcome {
  latest: number;
  failed: boolean;
}

/** The outcome once a new submission starts: it is the latest, with no result yet. */
export function beginOutcome(outcome: SubmissionOutcome): SubmissionOutcome {
  return { latest: outcome.latest + 1, failed: false };
}

/** The outcome after submission `seq` answers `ok`: unchanged unless `seq` is the latest. */
export function settleOutcome(outcome: SubmissionOutcome, seq: number, ok: boolean): SubmissionOutcome {
  if (seq !== outcome.latest) return outcome;
  return { latest: outcome.latest, failed: !ok };
}

/** A component's latest submission: `begin` before each submission, `settle` with its number on its result. */
export function useLatestSubmission(initiallyFailed = false) {
  const outcome = useRef<SubmissionOutcome>({ latest: 0, failed: initiallyFailed });
  const [failed, setFailed] = useState(initiallyFailed);
  const begin = useCallback(() => {
    outcome.current = beginOutcome(outcome.current);
    setFailed(false);
    return outcome.current.latest;
  }, []);
  const settle = useCallback((seq: number, ok: boolean) => {
    outcome.current = settleOutcome(outcome.current, seq, ok);
    setFailed(outcome.current.failed);
  }, []);
  const clear = useCallback(() => {
    outcome.current = { latest: outcome.current.latest + 1, failed: false };
    setFailed(false);
  }, []);
  return { begin, settle, clear, failed };
}

// @version v0.12.0
