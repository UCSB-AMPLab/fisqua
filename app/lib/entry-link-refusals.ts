/**
 * Refusals of a move on an entry's links
 *
 * The codes the project description editor's link moves answer with
 * when Fisqua refuses one (`entry-links-action.server.ts`), shared with
 * the linkers, which show each under its message
 * (`entry_link_error_<code>`, `descriptions_admin` namespace):
 *
 *   - `link_changed`: the link changed or was removed after the page read it;
 *   - `duplicate_link`: the entry already links the record with that role;
 *   - `role_refused`: the federation's list does not approve the role;
 *   - `task_changed`: the task was released, reassigned or submitted;
 *   - `entry_changed`: the entry was submitted, approved or given its
 *     description;
 *   - `record_merged`: the record was merged away, or is no longer
 *     available in the workspace, since the person chose it;
 *   - `not_allowed`: the person may not edit the entry's links.
 *
 * Kept out of the `.server` module so the linkers can import it.
 *
 * @version v0.12.0
 */

export const ENTRY_LINK_REFUSALS = ["link_changed", "duplicate_link", "role_refused", "task_changed", "entry_changed", "record_merged", "not_allowed"] as const;
export type EntryLinkRefusal = (typeof ENTRY_LINK_REFUSALS)[number];

export function isEntryLinkRefusal(code: unknown): code is EntryLinkRefusal {
  return typeof code === "string" && (ENTRY_LINK_REFUSALS as readonly string[]).includes(code);
}

// @version v0.12.0
