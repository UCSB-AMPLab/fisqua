/**
 * Preservation — the Federation's Policy
 *
 * This module deals with a federation's preservation policy: what the
 * registry counts an OCFL object's copies against, and how often each
 * copy must be checked. The policy is stored as a JSON object in
 * `federations.preservation_policy` (migration 0130); a NULL column
 * means the defaults below. The fixity ledger (`./ledger.ts`) computes a
 * copy's next check from it, and shows an object below policy when its
 * present copies fall short of it.
 *
 *   - `minCopies` and `minLocationTypes`: how many copies an object must
 *     have, at how many distinct location types. The default is the
 *     3-2-1 baseline: three copies at two kinds of location, one of them
 *     offsite. The baseline is policy, not schema: a federation meets it
 *     with any mix of the location types the registry takes.
 *   - `canonicalRole`: the copy role the registry treats as canonical.
 *   - `validateAtIngest` and `compareAtTransfer`: a full validation of a
 *     new object or version, and a comparison against its inventory at
 *     every transfer.
 *   - `cadenceDays`: the days between checks of a copy, by its role.
 *     Canonical and offsite copies get a full verification every year,
 *     local copies every quarter. Offline copies (deep archive, physical
 *     media) cannot be re-read casually, so they have no default; null
 *     means the federation has set none, and the ledger schedules no
 *     check for them until it does.
 *   - `spotCheckDays`: the days between cross-location spot-checks,
 *     quarterly by default.
 *   - `locationCadenceDays`: cadences by location type, which take
 *     precedence over the role's. A Dropbox copy must have one, and it
 *     must be under 180 days.
 *
 * `readPreservationPolicy` parses the stored column and refuses a value
 * that does not parse, rather than replacing it with the defaults.
 *
 * @version v0.12.0
 */

import { z } from "zod";
import { PRESERVATION_COPY_ROLES } from "../../db/schema";

/** A Dropbox copy's cadence must be under this many days. */
export const DROPBOX_MAX_CADENCE_DAYS = 180;

const Days = z.number().int().positive();

export const PreservationPolicySchema = z
  .object({
    minCopies: z.number().int().min(1),
    minLocationTypes: z.number().int().min(1),
    canonicalRole: z.enum(PRESERVATION_COPY_ROLES),
    validateAtIngest: z.boolean(),
    compareAtTransfer: z.boolean(),
    cadenceDays: z
      .object({
        canonical: Days.nullable(),
        offsite: Days.nullable(),
        local: Days.nullable(),
        offline: Days.nullable(),
      })
      .strict(),
    spotCheckDays: Days,
    locationCadenceDays: z
      .object({
        dropbox: Days.max(DROPBOX_MAX_CADENCE_DAYS - 1, {
          message: `A Dropbox copy must be checked at least every ${DROPBOX_MAX_CADENCE_DAYS - 1} days`,
        }),
        b2: Days.optional(),
        nas: Days.optional(),
        glacier: Days.optional(),
        "ucsb-storage": Days.optional(),
        "physical-media": Days.optional(),
        other: Days.optional(),
      })
      .strict(),
  })
  .strict()
  .refine((p) => p.minLocationTypes <= p.minCopies, {
    message: "minLocationTypes cannot be more than minCopies",
    path: ["minLocationTypes"],
  });

export type PreservationPolicy = z.infer<typeof PreservationPolicySchema>;

export const DEFAULT_PRESERVATION_POLICY: PreservationPolicy = {
  minCopies: 3,
  minLocationTypes: 2,
  canonicalRole: "canonical",
  validateAtIngest: true,
  compareAtTransfer: true,
  cadenceDays: { canonical: 365, offsite: 365, local: 90, offline: null },
  spotCheckDays: 90,
  locationCadenceDays: { dropbox: 90 },
};

/**
 * The federation's policy from its stored column: the defaults when the
 * column is NULL, the parsed policy otherwise. Throws when the stored
 * value is not JSON or does not pass the schema.
 */
export function readPreservationPolicy(stored: string | null): PreservationPolicy {
  if (stored === null) return DEFAULT_PRESERVATION_POLICY;
  return PreservationPolicySchema.parse(JSON.parse(stored));
}

/** The federation's policy, or null when the stored value cannot be read, which is written to the log. */
export function tryPreservationPolicy(federationId: string, stored: string | null): PreservationPolicy | null {
  try {
    return readPreservationPolicy(stored);
  } catch (err) {
    console.error(`preservation policy of federation ${federationId} does not parse (${err instanceof Error ? err.name : "error"})`);
    return null;
  }
}

// @version v0.12.0
