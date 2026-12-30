/**
 * Volunteers — who counts as one for the shell
 *
 * This module deals with telling a volunteer apart where the shell
 * narrows what a person sees and opens. A volunteer here is someone
 * whose standing in the workspace is Volunteer and who holds nothing
 * else that gives work of its own: no workspace or super admin flag, no
 * cataloguing, records, authorities, imports or digitization admin flag,
 * no user management, no federation grant, no membership in the
 * workspace's own active federation,
 * no capture worker flag, and no platform admin flag. A capture QC
 * review given to them is a task like any other and leaves them a
 * volunteer. Such a person is
 * given their tasks, never takes them, and sees only My work, the
 * subjects of their own tasks and their settings. Someone who holds any
 * of those flags keeps the shell those flags give, whatever their
 * standing.
 *
 * It holds nothing server-only, so the sidebar reads it with the facts
 * the layout loader passes, as the confinement middleware
 * (`./volunteer.server.ts`) reads it with the same facts
 * (`loadVolunteerFacts`).
 *
 * @version v0.12.0
 */
import type { Standing } from "./validation/enums";

export interface VolunteerFlags {
  standing: Standing | null;
  isAdmin: boolean;
  isSuperAdmin: boolean;
  isCollabAdmin: boolean;
  isUserManager: boolean;
  isRecordsAdmin: boolean;
  isAuthoritiesAdmin: boolean;
  isImportsAdmin: boolean;
  isDigitizationAdmin?: boolean;
  worksInEveryArea?: boolean;
  isCaptureWorker?: boolean;
  /** A steward or staff membership in the request workspace's own, active federation. */
  hasFederationMembership?: boolean;
  isPlatformAdmin?: boolean;
}

export function isVolunteerOnly(user: VolunteerFlags): boolean {
  return (
    user.standing === "volunteer" &&
    !user.isAdmin &&
    !user.isSuperAdmin &&
    !user.isCollabAdmin &&
    !user.isUserManager &&
    !user.isRecordsAdmin &&
    !user.isAuthoritiesAdmin &&
    !user.isImportsAdmin &&
    !user.isDigitizationAdmin &&
    !user.worksInEveryArea &&
    !user.isCaptureWorker &&
    !user.hasFederationMembership &&
    !user.isPlatformAdmin
  );
}

// @version v0.12.0
