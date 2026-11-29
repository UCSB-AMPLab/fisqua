/**
 * Import Revert — the fence on a reverted run's descriptions
 *
 * This module deals with one condition: whether an import revert that has
 * not completed still holds a run that created a description. A
 * revert holds its target from the moment it is minted
 * (`stewardship_runs.reverted_by_run_id`) until it finishes, fails or is
 * refused, when it lets the target go (`failRevertRun`). While it holds
 * it, it may delete the descriptions the target created, so nothing may
 * anchor a cataloguing volume to them: `addVolumeToProject` writes a
 * volume's anchor behind `descriptionNotRevertLockedSql`, in the same
 * batch, and migration 0139's trigger, for a worker older than the
 * anchor, leaves such a volume unanchored.
 *
 * @version v0.10.0
 */
import { sql, type SQL } from "drizzle-orm";

/**
 * True while no import revert that has not completed holds a run that
 * created `descriptionId` (pending, running, or errored with its target
 * still stamped): the fence a volume's anchor is written behind,
 * so that a revert that holds its target cannot be overtaken by a volume
 * anchored to a description it is about to delete.
 */
export function descriptionNotRevertLockedSql(descriptionId: SQL | string): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM changelog c
    JOIN stewardship_runs t ON t.id = c.run_id
    JOIN stewardship_runs r ON r.id = t.reverted_by_run_id
    WHERE c.record_id = ${descriptionId} AND c.record_type = 'description' AND c.kind = 'create'
      AND r.status != 'complete'
  )`;
}

// @version v0.10.0
