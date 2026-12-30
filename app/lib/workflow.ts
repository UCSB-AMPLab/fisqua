/**
 * Volume Status Workflow State Machine
 *
 * This module deals with the volume's own segmentation status —
 * `unstarted → in_progress → segmented → approved` — and the one move
 * that is not a task's: a lead's direct override between any two of
 * them, from the volume's manage page (`transitionVolumeStatus` in
 * `./workflow.server.ts`). Everyday moves are the volume's segmentation
 * task's (`./tasks/kinds/segmentation.server.ts`): starting work,
 * submitting it, approving it or sending it back, each moving the
 * status through the kind's hooks. Review is a phase of that task, not
 * a status of the volume.
 *
 * The functions exported here are pure — no DB reads, no React, no
 * side effects — so the manage page and the action that writes the new
 * status agree on the answer. The description-side analogue lives in
 * `./description-workflow.ts`.
 *
 * @version v0.12.0
 */

import type { VolumeStatus } from "./validation/enums";

// VolumeStatus is derived from the canonical `VOLUME_STATUSES` array
// (app/lib/validation/enums.ts). Imported locally for the state machine
// below and re-exported so the many modules that import `VolumeStatus`
// from here keep working.
export type { VolumeStatus };

// The roles the state machine knows. A project membership is `lead` or
// `member`; a member's workflow roles come from their standing in the
// workspace (`heldWorkflowRoles` in `./people.ts`), until tasks replace
// volume and entry assignment.
export type WorkflowRole = "lead" | "cataloguer" | "reviewer";

// Workflow-role precedence, highest first.
export const WORKFLOW_ROLE_PRECEDENCE = [
  "lead",
  "reviewer",
  "cataloguer",
] as const satisfies readonly WorkflowRole[];

/**
 * The highest of the workflow roles a person holds, or null when they
 * hold none. Pure and client-safe; the server-side permission helpers
 * re-export it.
 */
export function highestProjectRole(
  roles: readonly WorkflowRole[],
): WorkflowRole | null {
  return WORKFLOW_ROLE_PRECEDENCE.find((r) => roles.includes(r)) ?? null;
}

// Who does and reviews a volume's segmentation lives on its task; the
// task's moves drive the volume's status through the segmentation
// kind's hooks. What stays here is a lead's direct override between the
// four statuses, from the volume's manage page. A cataloguer or a
// reviewer has no direct move.
const STATUSES: readonly VolumeStatus[] = ["unstarted", "in_progress", "segmented", "approved"];
const TRANSITIONS: Record<WorkflowRole, Partial<Record<VolumeStatus, VolumeStatus[]>>> = {
  cataloguer: {},
  reviewer: {},
  lead: Object.fromEntries(STATUSES.map((from) => [from, STATUSES.filter((to) => to !== from)])),
};

/**
 * Get the list of valid target statuses for a given current status and role.
 */
export function getValidTransitions(
  currentStatus: VolumeStatus,
  role: WorkflowRole
): VolumeStatus[] {
  return TRANSITIONS[role]?.[currentStatus] ?? [];
}

/**
 * Check whether a specific status transition is valid for a given role.
 */
export function canTransition(
  currentStatus: VolumeStatus,
  targetStatus: VolumeStatus,
  role: WorkflowRole
): boolean {
  return getValidTransitions(currentStatus, role).includes(targetStatus);
}

// @version v0.12.0
