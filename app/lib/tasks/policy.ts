/**
 * Task envelope — who reviews, assigns, takes and files
 *
 * This module deals with the rules of the task envelope that depend only
 * on the people involved, the workspace's switches and the kind of task.
 * Every function is pure: it reads no database, so the envelope
 * (`./envelope.server.ts`) calls it with what it has already read, and
 * tests call it with actors built by hand.
 *
 *   - `decideReview` says whether a doer's work goes to review, and to
 *     whom. A Volunteer's and a Cataloguer's always do. A Reviewer's own
 *     work goes in without review, unless it is on a shared record or
 *     another workspace's material (scope `"federation"`) and the
 *     Reviewer is not a federation steward. Whenever review is required
 *     on federation scope, the reviewer is "a steward of the federation",
 *     the pool.
 *   - `mayAssign` is the lead of the task's project (a steward counts,
 *     through `leadOf`), a workspace admin, or the admin of the kind's
 *     module area.
 *   - `mayTake` is anyone but a volunteer: experts pick up work from a
 *     backlog themselves; volunteers are given theirs.
 *   - `mayGiveTo` lets a volunteer be given a kind only with the
 *     workspace's volunteers switch on and a kind that allows volunteers.
 *     `volunteerSwitchedOff` is the same test on its own: a volunteer
 *     with the switch off may do no task work, and their tasks give
 *     them no access, until someone releases or reassigns them.
 *   - `mayReview` never lets the doer review their own task. With a
 *     named reviewer, only that person reviews; with the steward pool,
 *     any steward; with neither, any Reviewer or steward, who then
 *     becomes the named reviewer.
 *   - `mayFile`: a program filing (no actor) is always allowed;
 *     otherwise the kind's own `mayFile` when it has one, else
 *     `mayAssign`.
 *
 * @version v0.10.0
 */

import type { Tenant } from "../../context";
import type { TaskRow } from "../../db/schema";
import { hasCapability, type FederationCapabilities } from "../tenant";
import type { ReviewScope, SubjectFacts, TaskActor, TaskKindContract, TaskPerson } from "./contract";
import type { TaskModule, TaskReviewerPool } from "./types";

export function decideReview(doer: TaskActor, scope: ReviewScope): { required: boolean; pool: TaskReviewerPool | null } {
  const required = doer.standing !== "reviewer" || (scope === "federation" && !doer.isSteward);
  return { required, pool: required && scope === "federation" ? "federation_stewards" : null };
}

export function mayAssign(actor: TaskActor, task: { projectId: string; module: TaskModule }): boolean {
  return actor.leadOf.has(task.projectId) || actor.isWorkspaceAdmin || actor.areaAdmin.has(task.module);
}

export function mayTake(actor: TaskActor): boolean {
  return actor.standing !== "volunteer";
}

/** Whether the person is a volunteer on a workspace whose volunteers switch is off, and so may do no task work. */
export function volunteerSwitchedOff(tenant: Tenant & FederationCapabilities, person: Pick<TaskPerson, "standing">): boolean {
  return person.standing === "volunteer" && !hasCapability(tenant, "volunteers");
}

export function mayGiveTo(tenant: Tenant & FederationCapabilities, contract: TaskKindContract<any>, person: TaskPerson): boolean {
  if (person.standing !== "volunteer") return true;
  return !volunteerSwitchedOff(tenant, person) && contract.volunteers;
}

export function mayReview(actor: TaskActor, task: Pick<TaskRow, "assigneeId" | "reviewerId" | "reviewerPool">): boolean {
  if (task.assigneeId === actor.userId) return false;
  if (task.reviewerId !== null) return task.reviewerId === actor.userId;
  if (task.reviewerPool === "federation_stewards") return actor.isSteward;
  return actor.standing === "reviewer" || actor.isSteward;
}

export function mayFile(actor: TaskActor | null, contract: TaskKindContract<any>, facts: SubjectFacts, task: { projectId: string }): boolean {
  if (actor === null) return true;
  return contract.mayFile ? contract.mayFile(actor, facts) : mayAssign(actor, { projectId: task.projectId, module: contract.module });
}

// @version v0.10.0
