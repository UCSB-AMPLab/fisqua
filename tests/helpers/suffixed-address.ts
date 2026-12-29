/**
 * Test helper — the reads that say whose a suffixed manifest address is
 *
 * `SUFFIX_CHECK` matches the three statements of `ownSuffixed`
 * (`app/lib/manifest-address.ts`): the descriptions that have the code,
 * and the descriptions and the volumes in cataloguing that name the
 * address. A suite counts them in what `recordingD1` recorded, to pin
 * that an address made from the code itself takes none.
 *
 * @version v0.12.0
 */
export const SUFFIX_CHECK = /FROM (descriptions|volumes) n\b|FROM descriptions WHERE reference_code IN \(SELECT value FROM json_each/;

// @version v0.12.0
