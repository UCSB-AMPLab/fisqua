/**
 * The message of a merge refused for its entry links
 *
 * This module deals with how a page shows a merge that Fisqua refused
 * because of the entries linked to the two records
 * (`entry-link-merge.server.ts`): the record merged into itself, entries
 * in workspaces where the record merged into is not available, two links on one
 * entry with different details, or links changed since the page
 * read them. Each of the two merge workbenches answers such a refusal as
 * `entry_link_refusal` with the refusal's code and detail, and shows it
 * with `entryLinkRefusalMessage`, in the `authorities` namespace. A
 * collision names its entry only when the person may open it, and is
 * otherwise counted. A duplicate task's approval carries the same detail
 * as its refusal's `detail`, after `entry_links:`
 * (`entryLinkRefusalFromDetail`).
 *
 * Kept out of the `.server` module so the pages can import it.
 *
 * @version v0.12.0
 */

export interface EntryLinkRefusalDetail {
  code: "self_merge" | "not_visible" | "collision" | "changed";
  count?: number;
  entryTitle?: string | null;
  role?: string;
}

type T = (key: string, options?: Record<string, unknown>) => string;

/** The refusal's message; `roleLabel` gives the role's label. */
export function entryLinkRefusalMessage(t: T, refusal: EntryLinkRefusalDetail, roleLabel: (code: string) => string = (c) => c): string {
  switch (refusal.code) {
    case "self_merge":
      return t("authorities:entryLinkMergeSelf");
    case "not_visible":
      return t("authorities:entryLinkMergeNotVisible", { count: refusal.count ?? 0 });
    case "collision":
      // An entry the person cannot open is counted, never named.
      if (refusal.entryTitle === undefined) return t("authorities:entryLinkMergeCollisionHidden", { count: refusal.count ?? 1 });
      return t("authorities:entryLinkMergeCollision", { title: refusal.entryTitle ?? "", role: refusal.role ? roleLabel(refusal.role) : "" });
    default:
      return t("authorities:entryLinkMergeChanged");
  }
}

/** The refusal a task's `link_collision` detail carries, or null for another collision. */
export function entryLinkRefusalFromDetail(detail: string | undefined): EntryLinkRefusalDetail | null {
  if (!detail?.startsWith(ENTRY_LINK_DETAIL)) return null;
  try {
    const v = JSON.parse(detail.slice(ENTRY_LINK_DETAIL.length));
    return v && typeof v === "object" && typeof v.code === "string" ? (v as EntryLinkRefusalDetail) : null;
  } catch {
    return null;
  }
}

/** The prefix of a task refusal's detail that carries an entry link refusal. */
export const ENTRY_LINK_DETAIL = "entry_links:";

// @version v0.12.0
