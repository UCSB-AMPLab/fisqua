/**
 * Description Workflow State Machine
 *
 * This module deals with an entry's own description status —
 * `unassigned` (not started) `→ in_progress → described → approved`,
 * then `promoted` once promoted — and the one move that is not a
 * task's: a lead's direct override between the first four. Everyday
 * moves are the entry's description task's
 * (`./tasks/kinds/description.server.ts`): submitting the
 * description, approving it or sending it back, each moving the status
 * through the kind's hooks. Review is a phase of that task, not a
 * status of the entry.
 *
 * It also holds the description field registry the editor's payload
 * builder and the server's autosave share, the fields a submission
 * requires, and the status badge styles
 * and label keys. The functions exported here are pure.
 *
 * @version v0.12.0
 */

import type { WorkflowRole } from "./workflow";
import type { ResourceTypeEs } from "./validation/enums";

/**
 * An entry's description status. `promoted` is set when Fisqua creates
 * the entry's catalogue description from it; no transition leads out of
 * it, and the editor shows the entry read-only.
 */
export type DescriptionStatus = "unassigned" | "in_progress" | "described" | "approved" | "promoted";

/**
 * The description-form fields an autosave may carry. This is the
 * SINGLE registry for the client payload builder and the server's
 * write allowlist — the two surfaces used to declare it separately,
 * and a field present on one side but not the other saves silently
 * into nowhere (the title-field incident: the editor's save pill
 * cycled while `entries.title` never changed). Pure and client-safe;
 * `description.server.ts` re-exports both names for server callers.
 */
export type DescriptionFields = {
  title?: string | null;
  translatedTitle?: string | null;
  resourceType?: ResourceTypeEs | null;
  dateExpression?: string | null;
  dateStart?: string | null;
  dateEnd?: string | null;
  extent?: string | null;
  scopeContent?: string | null;
  language?: string | null;
  descriptionNotes?: string | null;
  internalNotes?: string | null;
};

/**
 * Column keys the description autosave is allowed to touch, on both
 * sides of the wire. Listed explicitly (rather than derived from
 * `Object.keys` on an incoming payload) so the server writer cannot
 * be coaxed into writing arbitrary columns by a caller that smuggles
 * extra keys in. The `satisfies` clause pins the tuple to the type:
 * adding a field to one without the other fails the compile.
 */
export const DESCRIPTION_FIELD_KEYS = [
  "title",
  "translatedTitle",
  "resourceType",
  "dateExpression",
  "dateStart",
  "dateEnd",
  "extent",
  "scopeContent",
  "language",
  "descriptionNotes",
  "internalNotes",
] as const satisfies ReadonlyArray<keyof DescriptionFields>;

// The satisfies clause above only pins tuple ⊆ type. This alias pins
// the other direction: a field added to DescriptionFields but missing
// from the tuple makes the Exclude non-never and fails the compile.
type _AssertNever<T extends never> = T;
export type _AllDescriptionFieldsListed = _AssertNever<
  Exclude<keyof DescriptionFields, (typeof DESCRIPTION_FIELD_KEYS)[number]>
>;

/** The fields a description cannot be submitted without, which the form marks and `descriptionErrors` checks. */
export const SUBMIT_REQUIRED_FIELDS = [
  "title",
  "resourceType",
  "dateExpression",
  "scopeContent",
  "language",
  "extent",
] as const satisfies ReadonlyArray<keyof DescriptionFields>;

// Who describes and reviews an entry lives on its description task;
// the task's moves drive the entry's status through the description
// kind's hooks. What stays here is a lead's direct override between the
// four statuses. A cataloguer or a reviewer has no direct move.
const DESC_STATUSES: readonly DescriptionStatus[] = ["unassigned", "in_progress", "described", "approved"];
const DESC_TRANSITIONS: Record<WorkflowRole, Partial<Record<DescriptionStatus, DescriptionStatus[]>>> = {
  cataloguer: {},
  reviewer: {},
  lead: Object.fromEntries(DESC_STATUSES.map((from) => [from, DESC_STATUSES.filter((to) => to !== from)])),
};

/**
 * Get the list of valid target description statuses for a given current
 * status and role.
 */
export function getValidDescriptionTransitions(
  currentStatus: DescriptionStatus,
  role: WorkflowRole
): DescriptionStatus[] {
  return DESC_TRANSITIONS[role]?.[currentStatus] ?? [];
}

/**
 * Check whether a specific description status transition is valid for a
 * given role.
 */
export function canDescriptionTransition(
  currentStatus: DescriptionStatus,
  targetStatus: DescriptionStatus,
  role: WorkflowRole
): boolean {
  return getValidDescriptionTransitions(currentStatus, role).includes(targetStatus);
}

/**
 * Description status styles -- distinct colour palette from segmentation.
 * Each status maps to Tailwind bg and text classes using Figma design tokens.
 */
export const DESCRIPTION_STATUS_STYLES: Record<
  DescriptionStatus,
  { bg: string; text: string }
> = {
  unassigned: { bg: "bg-[#E7E5E4]", text: "text-[#78716C]" },
  in_progress: { bg: "bg-[#F5E6C7]", text: "text-[#8B5E14]" },
  described: { bg: "bg-[#E1ECDF]", text: "text-[#3E5C45]" },
  approved: { bg: "bg-[#DCEAE6]", text: "text-[#3E7A6E]" },
  promoted: { bg: "bg-[#E4E6F0]", text: "text-[#3B4A7A]" },
};

/**
 * i18n label keys for description statuses. Use with t(`description:status.${key}`).
 */
export const DESCRIPTION_STATUS_LABELS: Record<DescriptionStatus, string> = {
  unassigned: "status.unassigned",
  in_progress: "status.in_progress",
  described: "status.described",
  approved: "status.approved",
  promoted: "status.promoted",
};

// @version v0.12.0
