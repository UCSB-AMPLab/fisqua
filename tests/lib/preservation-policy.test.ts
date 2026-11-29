/**
 * Tests — the preservation policy
 *
 * This suite pins `app/lib/preservation/policy.ts`, the schema of a
 * federation's `preservation_policy` and its defaults:
 *
 *   - the defaults are the 3-2-1 baseline with the canonical role
 *     canonical, validation at ingest and comparison at every transfer,
 *     an annual check of canonical and offsite copies, a quarterly check
 *     of local copies and a quarterly cross-location spot-check, no
 *     default cadence for offline copies, and a Dropbox cadence under 180
 *     days;
 *   - the schema accepts the defaults, and a NULL column reads as them;
 *   - it refuses a Dropbox cadence of 180 days or more, a cadence that is
 *     not a whole number of days, a policy without a Dropbox cadence,
 *     fewer copies or location types than one, more
 *     location types than copies, and an unknown field;
 *   - a stored policy that does not parse is refused, not replaced by the
 *     defaults.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect } from "vitest";
import {
  DEFAULT_PRESERVATION_POLICY,
  DROPBOX_MAX_CADENCE_DAYS,
  PreservationPolicySchema,
  readPreservationPolicy,
} from "../../app/lib/preservation/policy";

const withPolicy = (patch: Record<string, unknown>) => ({ ...DEFAULT_PRESERVATION_POLICY, ...patch });

describe("preservation policy", () => {
  it("has the baseline defaults", () => {
    expect(DEFAULT_PRESERVATION_POLICY).toEqual({
      minCopies: 3,
      minLocationTypes: 2,
      canonicalRole: "canonical",
      validateAtIngest: true,
      compareAtTransfer: true,
      cadenceDays: { canonical: 365, offsite: 365, local: 90, offline: null },
      spotCheckDays: 90,
      locationCadenceDays: { dropbox: 90 },
    });
    expect(DROPBOX_MAX_CADENCE_DAYS).toBe(180);
  });

  it("accepts the defaults", () => {
    expect(PreservationPolicySchema.parse(DEFAULT_PRESERVATION_POLICY)).toEqual(DEFAULT_PRESERVATION_POLICY);
  });

  it("reads a NULL column as the defaults", () => {
    expect(readPreservationPolicy(null)).toEqual(DEFAULT_PRESERVATION_POLICY);
  });

  it("reads a stored policy", () => {
    const stored = withPolicy({ minCopies: 2, locationCadenceDays: { dropbox: 179 } });
    expect(readPreservationPolicy(JSON.stringify(stored))).toEqual(stored);
  });

  it("refuses a Dropbox cadence of 180 days or more", () => {
    for (const days of [180, 181, 365]) {
      expect(PreservationPolicySchema.safeParse(withPolicy({ locationCadenceDays: { dropbox: days } })).success).toBe(false);
    }
    expect(PreservationPolicySchema.safeParse(withPolicy({ locationCadenceDays: { dropbox: 179 } })).success).toBe(true);
  });

  it("refuses a policy without a Dropbox cadence", () => {
    // A Dropbox copy always has its own cadence, so no role's cadence
    // (a year for an offsite copy) can apply to it.
    expect(PreservationPolicySchema.safeParse(withPolicy({ locationCadenceDays: {} })).success).toBe(false);
  });

  it("refuses cadences that are not whole positive days", () => {
    for (const bad of [0, -1, 1.5]) {
      expect(
        PreservationPolicySchema.safeParse(withPolicy({ cadenceDays: { ...DEFAULT_PRESERVATION_POLICY.cadenceDays, local: bad } })).success,
      ).toBe(false);
    }
    expect(PreservationPolicySchema.safeParse(withPolicy({ spotCheckDays: 0 })).success).toBe(false);
  });

  it("refuses impossible copy counts and an unknown role or field", () => {
    expect(PreservationPolicySchema.safeParse(withPolicy({ minCopies: 0 })).success).toBe(false);
    expect(PreservationPolicySchema.safeParse(withPolicy({ minLocationTypes: 0 })).success).toBe(false);
    expect(PreservationPolicySchema.safeParse(withPolicy({ minCopies: 1, minLocationTypes: 2 })).success).toBe(false);
    expect(PreservationPolicySchema.safeParse(withPolicy({ canonicalRole: "working" })).success).toBe(false);
    expect(PreservationPolicySchema.safeParse(withPolicy({ retentionYears: 10 })).success).toBe(false);
  });

  it("refuses a stored policy that does not parse", () => {
    expect(() => readPreservationPolicy("{")).toThrow();
    expect(() => readPreservationPolicy(JSON.stringify(withPolicy({ locationCadenceDays: { dropbox: 200 } })))).toThrow();
  });
});

// @version v0.10.0
