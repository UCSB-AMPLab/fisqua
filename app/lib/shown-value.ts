/**
 * Shown Value — A Control's Choice and the Baseline It Posts
 *
 * This module deals with a form control whose save is guarded by the
 * value the page showed: the role checkboxes and the standing choice on
 * a person's user page, and the Set standing popover on the Team page.
 * The form posts that shown value as a baseline beside the viewer's
 * choice, and the write lands only while the stored value is still the
 * baseline. The choice and the baseline must come from the same loader
 * value: if a revalidation brought a new baseline while the viewer's
 * old choice stayed on screen, a save would post the new baseline
 * beside a choice made against the old one, and overwrite someone
 * else's change without being refused.
 *
 * `reconcileShown` is the rule: while the loader gives the same value,
 * the viewer's unsaved choice stands; when it gives another, the choice
 * is dropped and the control shows the new value. `useShownValue` holds
 * that state in a component and returns the value shown, the baseline,
 * and a setter. `reconcileChoice` and `useShownChoice` do the same for a
 * control whose choices differ from the baseline's values (the standing
 * radios post `federation_default` or `unset` as the baseline while
 * showing Cataloguer or no standing): a new baseline resets the choice
 * to the one it implies, and `standingFormKey` makes the person part of
 * the baseline. It imports nothing from the server.
 *
 * @version v0.12.0
 */
import { useState } from "react";

/**
 * A control's state: `shown`, the value the loader gave, which the form
 * posts as the baseline the action checks; and `value`, what the
 * control shows. Both come from the same render.
 */
export interface ShownState<T> {
  shown: T;
  value: T;
}

/** The state to render with `shown` from the loader (module header). */
export function reconcileShown<T>(state: ShownState<T>, shown: T): ShownState<T> {
  return Object.is(state.shown, shown) ? state : { shown, value: shown };
}

/** `reconcileShown` as component state: the value shown, the baseline, and a setter. */
export function useShownValue<T>(shown: T): [T, T, (value: T) => void] {
  const [state, setState] = useState<ShownState<T>>({ shown, value: shown });
  const current = reconcileShown(state, shown);
  // Adjusting state while rendering: React renders again at once with
  // the reconciled state, before anything reaches the screen.
  if (current !== state) setState(current);
  return [current.value, current.shown, (value) => setState({ shown: current.shown, value })];
}

/**
 * The key a standing form reconciles on: the person and the baseline.
 * Moving from one person to another with the same stored standing is a
 * new baseline too, so an unsaved choice made on the first does not
 * survive onto the second.
 */
export function standingFormKey(personId: string, shown: string): string {
  return `${personId}\u0000${shown}`;
}

/** `reconcileShown` for a choice whose values differ from the baseline's. */
export function reconcileChoice<S, C>(
  state: { shown: S; value: C },
  shown: S,
  implied: C,
): { shown: S; value: C } {
  return Object.is(state.shown, shown) ? state : { shown, value: implied };
}

/** `reconcileChoice` as component state: the choice shown, the baseline, and a setter. */
export function useShownChoice<S, C>(shown: S, implied: C): [C, S, (value: C) => void] {
  const [state, setState] = useState<{ shown: S; value: C }>({ shown, value: implied });
  const current = reconcileChoice(state, shown, implied);
  if (current !== state) setState(current);
  return [current.value, current.shown, (value) => setState({ shown: current.shown, value })];
}

// @version v0.12.0
