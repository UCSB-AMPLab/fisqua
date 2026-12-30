/**
 * Refusals for Access That Changed — their codes, statuses and messages
 *
 * This module deals with the two answers a write gives when the access
 * it was allowed on is no longer there as it is saved
 * (`./privilege-guards.server.ts`): `access_changed` when it was the
 * access of the person saving, a 403, and `person_access_changed` when
 * it was that of the person they give work to or name as reviewer, a
 * 409. Nothing is saved in either case.
 *
 * `accessRefusalKey` gives the message of a refusal to the screens,
 * which word every other reason themselves, and null for any other.
 *
 * @version v0.12.0
 */

export const ACCESS_CHANGED = "access_changed";
export const PERSON_ACCESS_CHANGED = "person_access_changed";
export type AccessRefusal = typeof ACCESS_CHANGED | typeof PERSON_ACCESS_CHANGED;

export const ACCESS_REFUSAL_STATUS: Record<AccessRefusal, number> = { [ACCESS_CHANGED]: 403, [PERSON_ACCESS_CHANGED]: 409 };

/** The message of a refusal for access that changed, or null for any other reason. */
export function accessRefusalKey(reason: string | null | undefined): "common:access_changed" | "common:person_access_changed" | null {
  if (reason === ACCESS_CHANGED) return "common:access_changed";
  return reason === PERSON_ACCESS_CHANGED ? "common:person_access_changed" : null;
}

// @version v0.12.0
