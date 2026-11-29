/**
 * Changelog Server Helpers
 *
 * This module deals with the field-level diff the description, entity,
 * place and repository editors record. `computeDiff` gives, for the
 * fields an edit writes, the ones whose value changes, as
 * `{ field: { old, new } }`. The editors put that diff in an `update`
 * row of the `changelog` journal, composed in the batch of the save
 * (`stewardship.server.ts`, which re-exports `computeDiff`), so the row
 * and the write land together. The row powers the per-record history
 * panel and lets a bad edit be read back long after it landed.
 *
 * @version v0.10.0
 */

/**
 * Compute a field-level diff between two records.
 * Returns null if no fields changed; otherwise returns
 * { fieldName: { old: value, new: value } } for each changed field.
 */
export function computeDiff(
  original: Record<string, unknown>,
  updated: Record<string, unknown>
): Record<string, { old: unknown; new: unknown }> | null {
  const diff: Record<string, { old: unknown; new: unknown }> = {};
  for (const key of Object.keys(updated)) {
    if (JSON.stringify(original[key]) !== JSON.stringify(updated[key])) {
      diff[key] = { old: original[key], new: updated[key] };
    }
  }
  return Object.keys(diff).length > 0 ? diff : null;
}

// @version v0.10.0
