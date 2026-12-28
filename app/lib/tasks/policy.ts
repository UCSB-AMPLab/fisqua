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
 *     Reviewer is not a federation steward, or the kind would not apply
 *     the answer on the doer's own say (`applies`, from the contract's
 *     `mayApply`: a merge by a Reviewer without the authorities role, for
 *     instance). Whenever review is required
 *     on federation scope, the reviewer is "a steward of the federation",
 *     the pool.
 *   - `mayAssign` is the lead of the task's project (a steward counts,
 *     through `leadOf`), a workspace admin, or the admin of the kind's
 *     module area.
 *   - `mayTake` is anyone but a volunteer: experts pick up work from a
 *     backlog themselves; volunteers are given theirs.
 *     `mayTakeNow` asks it of one task, with its state and its kind.
 *   - `mayGiveTo` lets a volunteer be given a kind only with the
 *     workspace's volunteers switch on and a kind that allows volunteers.
 *     `volunteerSwitchedOff` is the same test on its own: a volunteer
 *     with the switch off may do no task work, and their tasks give
 *     them no access, until someone releases or reassigns them.
 *   - `standingReviews` says whose standing lets them review at all: not
 *     someone with none, nor a volunteer with the switch off, even a
 *     Lead or the person named (`TaskActor.reviewsNothing`).
 *   - `mayReview` never lets the doer review their own task. A kind
 *     that says who else reviews its work (`mayReviewKind`) lets them
 *     review it whoever is named, outside the stewards' pool. With a
 *     named reviewer, only that person reviews; with the steward pool,
 *     any steward; with neither, any Reviewer or steward, or a Lead of
 *     the task's project (`mayClaimUnnamed`), who then becomes the
 *     named reviewer. A Lead's own work still goes to review unless
 *     they hold the Reviewer standing (`decideReview`).
 *   - `mayApplyHeld` is the kind's `mayApply` asked of a task in review,
 *     for the result it holds.
 *   - `mayFile`: a program filing (no actor) is always allowed;
 *     otherwise the kind's own `mayFile` when it has one, else
 *     `mayAssign`. A kind's own may read the database (whether a
 *     volunteer's tasks cover the records), so the envelope passes it
 *     the database and awaits it; the rest of this module reads none.
 *
 * @version v0.12.0
 */

import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { Tenant } from "../../context";
import type { TaskRow } from "../../db/schema";
import { hasCapability, type FederationCapabilities } from "../tenant";
import type { ReviewScope, SubjectFacts, TaskActor, TaskKindContract, TaskPerson } from "./contract";
import type { Standing, TaskModule, TaskReviewerPool } from "./types";

export function decideReview(doer: TaskActor, scope: ReviewScope, applies = true): { required: boolean; pool: TaskReviewerPool | null } {
  const required = !applies || doer.standing !== "reviewer" || (scope === "federation" && !doer.isSteward);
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

/** Whether someone of the standing can review anything in the workspace: with none, or as a volunteer it does not take, nobody can. */
export function standingReviews(tenant: Tenant & FederationCapabilities, standing: Standing | null): boolean {
  return standing !== null && !volunteerSwitchedOff(tenant, { standing });
}

export function mayGiveTo(tenant: Tenant & FederationCapabilities, contract: TaskKindContract<any>, person: TaskPerson): boolean {
  if (person.standing !== "volunteer") return true;
  return !volunteerSwitchedOff(tenant, person) && contract.volunteers;
}

/** Whether the person may take the task for themself now: it waits in a backlog, and they are given its kind. */
export function mayTakeNow(tenant: Tenant & FederationCapabilities, contract: TaskKindContract<any>, actor: TaskActor, task: Pick<TaskRow, "state">): boolean {
  return task.state === "backlog" && mayTake(actor) && mayGiveTo(tenant, contract, actor);
}

export function mayReview(
  actor: TaskActor,
  task: Pick<TaskRow, "assigneeId" | "reviewerId" | "reviewerPool" | "projectId">,
  contract?: Pick<TaskKindContract<any>, "mayReviewKind" | "closedToVolunteers">,
): boolean {
  if (actor.reviewsNothing || task.assigneeId === actor.userId) return false;
  if (contract?.closedToVolunteers && actor.standing === "volunteer") return false;
  // A kind may let the people who may apply it review it, whoever is named, but never the stewards' pool.
  if (task.reviewerPool === null && contract?.mayReviewKind?.(actor)) return true;
  if (task.reviewerId !== null) return task.reviewerId === actor.userId;
  if (task.reviewerPool === "federation_stewards") return actor.isSteward;
  return mayClaimUnnamed(actor, task.projectId);
}

/** Who may review, and so claim, work with no named reviewer and no pool in `projectId`. */
export function mayClaimUnnamed(actor: TaskActor, projectId: string): boolean {
  return !actor.reviewsNothing && (actor.standing === "reviewer" || actor.isSteward || actor.leadOf.has(projectId));
}

/**
 * Whether `actor` may have the result a task in review holds applied, as
 * its approver (`mayApply`). A kind says so from the result and from who
 * reviews it, so nothing is read: work for the stewards is on shared
 * records, and the rest is on the workspace's own. A caller that has
 * read the result's scope (`heldScopes`) gives it.
 */
export function mayApplyHeld(
  actor: TaskActor,
  task: Pick<TaskRow, "subjectType" | "subjectId" | "stewardRequired" | "result">,
  contract: Pick<TaskKindContract<any>, "mayApply">,
  scope: ReviewScope = task.stewardRequired ? "federation" : "workspace",
): boolean {
  if (!contract.mayApply) return true;
  const facts: SubjectFacts = { ref: { type: task.subjectType, id: task.subjectId }, scope, volumeDescriptionId: null, records: [], label: "" };
  return contract.mayApply(actor, facts, task.result === null ? null : JSON.parse(task.result));
}

export function mayFile(
  actor: TaskActor | null,
  contract: TaskKindContract<any>,
  facts: SubjectFacts,
  task: { projectId: string },
  ctx?: { db: DrizzleD1Database<any>; tenant: Tenant & FederationCapabilities },
): boolean | Promise<boolean> {
  if (actor === null) return true;
  if (!contract.mayFile) return mayAssign(actor, { projectId: task.projectId, module: contract.module });
  // The envelope always passes the database; a pure caller may leave it out for a kind that reads none.
  return contract.mayFile(actor, facts, ctx as NonNullable<typeof ctx>);
}

// @version v0.12.0
